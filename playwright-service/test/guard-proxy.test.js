const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { GuardProxy } = require('../lib/guard-proxy');
const { startServer, freePort } = require('./helpers');

/** Send one plain request through the proxy, as a browser does: absolute URI, fresh connection. */
function viaProxy(proxy, url) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'GET', path: url, agent: false }, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

/** Open a CONNECT tunnel and report the proxy's status line. */
function connectVia(proxy, authority) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(proxy.port, '127.0.0.1', () => {
            socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
        });
        let data = '';
        socket.on('data', (chunk) => {
            data += chunk;
            if (data.includes('\r\n\r\n')) {
                socket.destroy();
                resolve(data.split('\r\n')[0]);
            }
        });
        socket.on('error', reject);
        socket.on('close', () => resolve(data.split('\r\n')[0]));
    });
}

test('the publicForTest seam takes one loopback address and nothing else', () => {
    assert.throws(() => new GuardProxy({ publicForTest: '10.0.0.1' }));
    assert.throws(() => new GuardProxy({ publicForTest: 'localhost' }));
    assert.doesNotThrow(() => new GuardProxy({ publicForTest: '::1' }));
});

test('a proxy without the seam refuses loopback, and the server hears nothing', async (t) => {
    const server = await startServer({ host: '127.0.0.1' });
    const proxy = await new GuardProxy().listen();
    t.after(() => Promise.all([server.close(), proxy.close()]));

    const plain = await viaProxy(proxy, server.url('/'));
    const tunnel = await connectVia(proxy, `127.0.0.1:${server.port}`);

    assert.equal(plain.status, 403);
    assert.match(tunnel, / 403 /);
    assert.equal(proxy.blocked, 2);
    assert.deepEqual(proxy.outbound, []);
    assert.equal(server.connections, 0);
});

test('a name is resolved once per connection, and the proxy connects to the address it checked', async (t) => {
    const allowed = await startServer({ host: '127.0.0.1' });
    const refused = await startServer({ host: '::1', port: allowed.port });
    const answers = [['127.0.0.1'], ['::1']];
    const lookups = [];
    const proxy = await new GuardProxy({
        publicForTest: '127.0.0.1',
        resolve: async (host) => {
            lookups.push(host);

            return answers.shift() ?? ['::1'];
        },
    }).listen();
    t.after(() => Promise.all([allowed.close(), refused.close(), proxy.close()]));

    const first = await viaProxy(proxy, `http://rebind.test:${allowed.port}/first`);
    const second = await viaProxy(proxy, `http://rebind.test:${allowed.port}/second`);

    assert.equal(first.status, 200);
    assert.equal(second.status, 403);
    assert.deepEqual(lookups, ['rebind.test', 'rebind.test']);
    assert.deepEqual(proxy.outbound, [{ address: '127.0.0.1', port: allowed.port }]);
    assert.deepEqual(allowed.hits, ['/first']);
    assert.equal(refused.connections, 0);
    assert.equal(proxy.blocked, 1);
});

test('a name with one refused address among public ones is refused', async (t) => {
    const allowed = await startServer({ host: '127.0.0.1' });
    const proxy = await new GuardProxy({
        publicForTest: '127.0.0.1',
        resolve: async () => ['127.0.0.1', '10.0.0.1'],
    }).listen();
    t.after(() => Promise.all([allowed.close(), proxy.close()]));

    const answer = await viaProxy(proxy, `http://mixed.test:${allowed.port}/`);

    assert.equal(answer.status, 403);
    assert.equal(allowed.connections, 0);
    assert.equal(proxy.blocked, 1);
});

test('a name that does not resolve is refused', async (t) => {
    const proxy = await new GuardProxy({ resolve: async () => { throw new Error('ENOTFOUND'); } }).listen();
    t.after(() => proxy.close());

    assert.equal((await viaProxy(proxy, 'http://nowhere.test/')).status, 403);
    assert.equal(proxy.blocked, 1);
});

test('a proxy whose port is taken fails to listen', async (t) => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise((resolve) => holder.listen(port, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => holder.close(resolve)));

    await assert.rejects(new GuardProxy({ port }).listen(), /EADDRINUSE/);
});

test('close() ends open tunnels', async (t) => {
    const allowed = await startServer({ host: '127.0.0.1' });
    const proxy = await new GuardProxy({ publicForTest: '127.0.0.1' }).listen();
    t.after(() => allowed.close());

    const socket = net.connect(proxy.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(`CONNECT 127.0.0.1:${allowed.port} HTTP/1.1\r\n\r\n`);
    await new Promise((resolve) => socket.once('data', resolve));

    const closed = new Promise((resolve) => socket.once('close', resolve));
    await proxy.close();
    await closed;

    assert.equal(proxy.sockets.size, 0);
});
