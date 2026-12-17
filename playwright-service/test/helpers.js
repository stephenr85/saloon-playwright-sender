const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * A local fixture server. `connections` counts every TCP connection it accepted, so a test can say a refused
 * server heard nothing at all, not only that a page failed. `hits` lists the paths it answered.
 *
 * @param {{host: string, port?: number, tls?: {key: Buffer, cert: Buffer}, handler?: Function}} options
 */
async function startServer({ host, port = 0, tls = null, handler = null }) {
    const hits = [];
    const route = (req, res) => {
        hits.push(req.url);
        if (handler) {
            return handler(req, res);
        }

        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body><p id="marker">fixture ${host}</p></body></html>`);
    };

    const server = tls ? https.createServer(tls, route) : http.createServer(route);
    const sockets = new Set();
    const state = { connections: 0, upgrades: 0 };

    server.on('connection', (socket) => {
        state.connections++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('upgrade', (_req, socket) => {
        state.upgrades++;
        socket.destroy();
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });

    const actualPort = server.address().port;
    const hostInUrl = net.isIPv6(host) ? `[${host}]` : host;
    const origin = `${tls ? 'https' : 'http'}://${hostInUrl}:${actualPort}`;

    return {
        host,
        port: actualPort,
        origin,
        url: (p = '/') => `${origin}${p}`,
        hits,
        get connections() {
            return state.connections;
        },
        get upgrades() {
            return state.upgrades;
        },
        close: () => new Promise((resolve) => {
            for (const socket of sockets) {
                socket.destroy();
            }
            server.close(() => resolve());
        }),
    };
}

/** A UDP listener that counts every datagram it receives (a stand-in STUN/TURN server). */
async function startUdp(host) {
    const family = net.isIPv6(host) ? 'udp6' : 'udp4';
    const socket = dgram.createSocket(family);
    const state = { datagrams: 0 };
    socket.on('message', () => {
        state.datagrams++;
    });
    await new Promise((resolve) => socket.bind(0, host, resolve));

    return {
        port: socket.address().port,
        get datagrams() {
            return state.datagrams;
        },
        close: () => new Promise((resolve) => socket.close(resolve)),
    };
}

/** A bare TCP listener that counts connections (a stand-in TURN-over-TCP server). */
async function startTcp(host) {
    const sockets = new Set();
    const state = { connections: 0 };
    const server = net.createServer((socket) => {
        state.connections++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, host, resolve));

    return {
        port: server.address().port,
        get connections() {
            return state.connections;
        },
        close: () => new Promise((resolve) => {
            for (const socket of sockets) {
                socket.destroy();
            }
            server.close(() => resolve());
        }),
    };
}

/** A throwaway self-signed certificate for 127.0.0.1, ::1 and localhost, made with openssl. */
function makeCertificate() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cert-'));
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');

    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost',
        '-keyout', key, '-out', cert,
    ], { stdio: 'ignore' });

    const pair = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    fs.rmSync(dir, { recursive: true, force: true });

    return pair;
}

/** A free port on a host, released before it is returned. */
async function freePort(host = '127.0.0.1') {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, host, resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));

    return port;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { startServer, startUdp, startTcp, makeCertificate, freePort, sleep };
