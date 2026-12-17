const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns');
const { isPublicAddress, sameAddress, unbracket } = require('./public-address');

/** The system resolver: every address the name has, in the order the system gives them. */
async function systemResolve(host) {
    const answers = await dns.promises.lookup(host, { all: true, verbatim: true });

    return answers.map((answer) => answer.address);
}

const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'upgrade',
]);

/**
 * A forward proxy for one guarded request. The guarded browser context sends every request through it: plain
 * `http` as absolute-URI requests, everything else (`https`, WebSockets, WebRTC over TCP) as `CONNECT`.
 *
 * For each request and each tunnel it resolves the host itself, refuses unless every address it got is public,
 * and connects to the address it checked, never to the name again, so a second lookup cannot answer differently.
 * `blocked` counts the refusals; `outbound` lists every connection it opened.
 */
class GuardProxy {
    /**
     * @param {object} [options]
     * @param {(host: string) => Promise<string[]>} [options.resolve] How a name becomes addresses. Tests pass a fake.
     * @param {string|null} [options.publicForTest] One loopback address (`127.0.0.1` or `::1`) to count as public.
     *   Only the tests pass it, to stand a fixture server where a public host would be; nothing in the service does.
     * @param {number} [options.port] The port to listen on; 0 (the default) takes a free one.
     */
    constructor({ resolve = systemResolve, publicForTest = null, port = 0 } = {}) {
        if (publicForTest !== null && !['127.0.0.1', '::1'].includes(publicForTest)) {
            throw new Error('publicForTest names one loopback address: 127.0.0.1 or ::1');
        }

        this.resolve = resolve;
        this.publicForTest = publicForTest;
        this.requestedPort = port;
        this.blocked = 0;
        this.outbound = [];
        this.closed = false;
        this.sockets = new Set();

        this.server = http.createServer((req, res) => this.onRequest(req, res));
        this.server.on('connect', (req, socket, head) => this.onConnect(req, socket, head));
        this.server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
        this.server.on('connection', (socket) => this.track(socket));
        this.server.on('clientError', (_err, socket) => socket.destroy());
    }

    /** Listen on 127.0.0.1. Rejects if the port cannot be had, so the guarded request fails closed. */
    listen() {
        return new Promise((resolve, reject) => {
            const onError = (err) => reject(err);
            this.server.once('error', onError);
            this.server.listen(this.requestedPort, '127.0.0.1', () => {
                this.server.off('error', onError);
                resolve(this);
            });
        });
    }

    get port() {
        return this.server.address()?.port;
    }

    get url() {
        return `http://127.0.0.1:${this.port}`;
    }

    /** Close the listener and every socket it holds, in both directions. */
    async close() {
        if (this.closed) {
            return;
        }

        this.closed = true;

        for (const socket of this.sockets) {
            socket.destroy();
        }

        this.sockets.clear();
        await new Promise((resolve) => this.server.close(() => resolve()));
    }

    track(socket) {
        if (this.closed) {
            socket.destroy();

            return socket;
        }

        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));

        return socket;
    }

    isAllowed(address) {
        if (this.publicForTest !== null && sameAddress(address, this.publicForTest)) {
            return true;
        }

        return isPublicAddress(address);
    }

    /**
     * The address to connect to for a host, or null when the host is refused (and counted). A literal address is
     * judged as it is; a name is resolved once, and every address it has must be allowed.
     */
    async check(host) {
        const literal = unbracket(host);
        let addresses = [];

        if (net.isIP(literal)) {
            addresses = [literal];
        } else if (typeof literal === 'string' && literal !== '') {
            try {
                addresses = await this.resolve(literal);
            } catch {
                addresses = [];
            }
        }

        if (this.closed || addresses.length === 0 || !addresses.every((address) => this.isAllowed(address))) {
            this.blocked++;

            return null;
        }

        return addresses[0];
    }

    /** A plain `http` request, sent to the proxy with an absolute URI. */
    async onRequest(req, res) {
        let target;

        try {
            target = new URL(req.url);
        } catch {
            target = null;
        }

        if (!target || target.protocol !== 'http:') {
            res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' });
            res.end('the guard proxy forwards absolute http URLs only');

            return;
        }

        const port = Number(target.port || 80);
        const address = port > 0 ? await this.check(target.hostname) : null;

        if (address === null) {
            if (!port) {
                this.blocked++;
            }

            res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
            res.end('refused by the guard proxy: not a public address');

            return;
        }

        const headers = {};
        for (const [name, value] of Object.entries(req.headers)) {
            if (!HOP_BY_HOP.has(name)) {
                headers[name] = value;
            }
        }

        this.outbound.push({ address, port });

        const upstream = http.request({
            host: address,
            port,
            method: req.method,
            path: `${target.pathname}${target.search}`,
            headers,
            setHost: false,
            agent: false,
        });

        upstream.on('socket', (socket) => this.track(socket));
        upstream.on('response', (response) => {
            const rawHeaders = [];
            for (let i = 0; i < response.rawHeaders.length; i += 2) {
                const name = response.rawHeaders[i];
                if (!HOP_BY_HOP.has(name.toLowerCase())) {
                    rawHeaders.push(name, response.rawHeaders[i + 1]);
                }
            }

            res.writeHead(response.statusCode, response.statusMessage, rawHeaders);
            response.pipe(res);
        });
        upstream.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
            }

            res.end();
        });

        req.pipe(upstream);
    }

    /** A tunnel: `https`, a WebSocket, or WebRTC over TCP. */
    async onConnect(req, clientSocket, head) {
        this.track(clientSocket);
        clientSocket.on('error', () => clientSocket.destroy());

        const { hostname, port } = parseAuthority(req.url);
        const address = port > 0 ? await this.check(hostname) : null;

        if (address === null) {
            if (!(port > 0)) {
                this.blocked++;
            }

            clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

            return;
        }

        this.connectTo(address, port, clientSocket, (upstream) => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length > 0) {
                upstream.write(head);
            }
        });
    }

    /** A WebSocket handshake sent to the proxy as a plain request, should a browser do that instead of `CONNECT`. */
    async onUpgrade(req, clientSocket, head) {
        this.track(clientSocket);
        clientSocket.on('error', () => clientSocket.destroy());

        let target;
        try {
            target = new URL(req.url);
        } catch {
            target = null;
        }

        const port = target ? Number(target.port || 80) : 0;
        const address = target && target.protocol === 'http:' && port > 0 ? await this.check(target.hostname) : null;

        if (address === null) {
            if (!target || target.protocol !== 'http:' || !(port > 0)) {
                this.blocked++;
            }

            clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

            return;
        }

        this.connectTo(address, port, clientSocket, (upstream) => {
            const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
                if (!/^proxy-/i.test(req.rawHeaders[i])) {
                    lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
                }
            }

            upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
            if (head.length > 0) {
                upstream.write(head);
            }
        });
    }

    connectTo(address, port, clientSocket, onConnected) {
        this.outbound.push({ address, port });

        const upstream = this.track(net.connect({ host: address, port }));
        let connected = false;

        upstream.once('connect', () => {
            connected = true;
            onConnected(upstream);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => {
            if (!connected && clientSocket.writable) {
                clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            } else {
                clientSocket.destroy();
            }
        });
        clientSocket.on('close', () => upstream.destroy());
    }
}

/** `host:port` or `[v6]:port`, as a `CONNECT` names its target. */
function parseAuthority(authority) {
    const match = /^(\[[^\]]+\]|[^:[\]]+):(\d+)$/.exec(authority ?? '');

    if (!match) {
        return { hostname: null, port: 0 };
    }

    const port = Number(match[2]);

    return { hostname: unbracket(match[1]), port: port > 0 && port < 65536 ? port : 0 };
}

module.exports = { GuardProxy, systemResolve, parseAuthority };
