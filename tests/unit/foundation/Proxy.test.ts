import { mkdtemp, rm, writeFile } from 'fs/promises';
import { createServer, request, Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BranchContext } from '@/foundation/BranchContext';
import type { ForgeContext } from '@/foundation/ForgeContext';
import { Proxy, RoutingTable } from '@/foundation/Proxy';
import { FEAT_FORGE_GENERATED_SERVICES_FILE } from '@/lib/constants';

interface ProxyInternals {
    server: Server;
    routingTable: RoutingTable;
    buildRoutingTable(branchContexts: BranchContext[]): Promise<RoutingTable>;
    startServer(port: number): void;
}

const listening = (server: Server) =>
    new Promise<number>((resolve) => {
        const done = () => resolve((server.address() as AddressInfo).port);
        if (server.listening) done();
        else server.once('listening', done);
    });

describe('Proxy', () => {
    let tmpDir: string;
    let backend: Server;
    let backendPort: number;
    let proxy: Proxy;
    let internals: ProxyInternals;
    let proxyPort: number;

    beforeEach(async () => {
        // Backend echoing the path it receives, over HTTP and in the WebSocket handshake
        backend = createServer((req, res) => res.end(req.url));
        backend.on('upgrade', (req, socket) => {
            socket.end(
                `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Received-Path: ${req.url}\r\n\r\n`,
            );
        });
        backend.listen(0, 'localhost');
        backendPort = await listening(backend);

        tmpDir = await mkdtemp(path.join(tmpdir(), 'forge-proxy-'));
        const services = [
            { name: 'docs', type: 'http', path: '/docs/', port: backendPort },
            { name: 'app', type: 'http', port: backendPort },
        ];
        await writeFile(
            path.join(tmpDir, path.basename(FEAT_FORGE_GENERATED_SERVICES_FILE)),
            JSON.stringify({ _doNotEdit: '', generatedAt: new Date(), services }),
        );

        const branchContext = {
            branchName: 'feature/demo',
            branchNameSlug: 'feature-demo',
            getInPath: (file: string) => path.join(tmpDir, path.basename(file)),
        } as unknown as BranchContext;
        const context = { options: { proxy: { port: 8080 } } } as unknown as ForgeContext;

        proxy = new Proxy(context);
        internals = proxy as unknown as ProxyInternals;
        internals.routingTable = await internals.buildRoutingTable([branchContext]);
        internals.startServer(0);
        proxyPort = await listening(internals.server);
    });

    afterEach(async () => {
        proxy.stop();
        backend.close();
        await rm(tmpDir, { recursive: true, force: true });
    });

    const requestOptions = (service: string, requestPath: string) => ({
        host: 'localhost',
        port: proxyPort,
        path: requestPath,
        agent: false as const,
        headers: { Host: `feature-demo.${service}.localhost:8080` },
    });

    const httpPath = (service: string, requestPath: string) =>
        new Promise<string>((resolve, reject) => {
            request(requestOptions(service, requestPath), (res) => {
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => resolve(body));
            })
                .on('error', reject)
                .end();
        });

    const wsPath = (service: string, requestPath: string) =>
        new Promise<string>((resolve, reject) => {
            const options = requestOptions(service, requestPath);
            request({
                ...options,
                headers: {
                    ...options.headers,
                    Connection: 'Upgrade',
                    Upgrade: 'websocket',
                    'Sec-WebSocket-Version': '13',
                    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                },
            })
                .on('upgrade', (res, socket) => {
                    socket.destroy();
                    resolve(String(res.headers['x-received-path']));
                })
                .on('response', (res) => reject(new Error(`Unexpected response ${res.statusCode}`)))
                .on('error', reject)
                .end();
        });

    describe.each([
        { service: 'docs', label: 'with a path' },
        { service: 'app', label: 'without path' },
    ])('service $label', ({ service }) => {
        it.each(['/', '/docs/@vite/client?v=1', '/other'])('should relay HTTP requests on %s unchanged', async (requestPath) => {
            expect(await httpPath(service, requestPath)).toBe(requestPath);
        });

        it.each(['/', '/docs/?token=abc'])('should relay WebSocket upgrades on %s unchanged', async (requestPath) => {
            expect(await wsPath(service, requestPath)).toBe(requestPath);
        });
    });

    it('should keep the path in the displayed and health check URLs', () => {
        expect(internals.routingTable.get('feature-demo.docs')).toMatchObject({
            origin: `http://localhost:${backendPort}`,
            url: `http://localhost:${backendPort}/docs/`,
            proxyUrl: 'http://feature-demo.docs.localhost:8080/docs/',
            healthCheckUrl: `http://localhost:${backendPort}/docs/`,
        });
        expect(internals.routingTable.get('feature-demo.app')).toMatchObject({
            origin: `http://localhost:${backendPort}`,
            url: `http://localhost:${backendPort}`,
            proxyUrl: 'http://feature-demo.app.localhost:8080',
            healthCheckUrl: `http://localhost:${backendPort}/`,
        });
    });
});
