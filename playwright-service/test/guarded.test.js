/**
 * The guarded navigation, against a real browser and local fixture servers.
 *
 * Loopback stands in for both sides. The proxy's `publicForTest` seam names the one loopback address that counts
 * as public in a test (only the test passes it); the other loopback address, and every literal the ticket names,
 * stays refused. Each refusal is proved by the refused server's own connection count: it heard nothing.
 *
 * GUARD_HEADED=1 runs the guarded browser headed (the WebRTC case is run that way as well). GUARD_CHANNEL=chrome or
 * GUARD_CHANNEL=chromium runs it on that browser alone, with no fallback (the default is the service's own: Chrome,
 * then Chromium). Both are read here, by the test, and passed to the constructor; the service reads neither.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const { GuardedBrowser, GuardError, navigateGuarded } = require('../lib/guarded');
const { isPublicAddress } = require('../lib/public-address');
const { systemResolve } = require('../lib/guard-proxy');
const { startServer, startUdp, startTcp, makeCertificate, freePort } = require('./helpers');

/**
 * The proxy's connections to addresses that are not public. The browser's own background traffic (Chrome talks to
 * Google's public servers on its own) goes through the context's proxy too, so a test cannot ask for no connection
 * at all; it asks for none to anywhere the guard exists to keep the page from.
 */
const nonPublicOutbound = (proxy) => proxy.outbound.filter((o) => !isPublicAddress(o.address));

chromium.use(StealthPlugin());

const headed = process.env.GUARD_HEADED === '1';
const channel = process.env.GUARD_CHANNEL ?? null;
if (channel !== null && channel !== 'chrome' && channel !== 'chromium') {
    throw new Error(`GUARD_CHANNEL must be chrome or chromium, not ${channel}`);
}
const guardedBrowser = new GuardedBrowser({ chromium, headless: !headed, ...(channel ? { channels: [channel] } : {}) });
const display = headed ? 'headed' : 'headless';
let browserLabel = 'not launched';

const PUBLIC4 = { proxy: { publicForTest: '127.0.0.1' } };
const PUBLIC6 = { proxy: { publicForTest: '::1' } };

const fx = {};
const refetchCounts = new Map();

/** The pages the allowed fixture serves. `target` is where a page tries to reach. */
function router(req, res) {
    const url = new URL(req.url, 'http://fixture');
    const target = url.searchParams.get('target') ?? '';
    const html = (body) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><head><title>fixture</title></head><body>${body}</body></html>`);
    };
    const js = JSON.stringify(target);

    switch (url.pathname) {
        case '/':
            return html('<p id="marker">allowed fixture</p>');
        case '/json':
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end('{"menu":["tea"]}');
        case '/redirect':
            res.writeHead(302, { location: target });
            return res.end();
        case '/fetch':
            return html(`<script>fetch(${js}).catch(() => {});</script>`);
        case '/img':
            return html(`<img src=${JSON.stringify(target)}>`);
        case '/iframe':
            return html(`<iframe src=${JSON.stringify(target)}></iframe>`);
        case '/websocket':
            return html(`<script>try { new WebSocket(${js}); } catch (e) {}</script>`);
        case '/popup':
            return html(`<button id="open" onclick='window.open(${js})'>open</button>`);
        case '/late':
            // A popup that connects well after the request that opened it has answered.
            return html(`<script>setTimeout(() => { fetch(${js}).catch(() => {}); fetch('/late-hit').catch(() => {}); }, 1500);</script>`);
        case '/late-hit':
            return html('late');
        case '/refetch-redirect': {
            // The first request is answered; any later one (readBody's refetch) is sent to the target.
            const id = url.searchParams.get('id');
            const count = (refetchCounts.get(id) ?? 0) + 1;
            refetchCounts.set(id, count);
            if (count === 1) {
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end('{"first":true}');
            }
            res.writeHead(302, { location: target });
            return res.end();
        }
        case '/forged':
            res.writeHead(200, {
                'content-type': 'text/html',
                'x-playwright-final-url': 'https://forged.example/',
                'x-playwright-blocked': '0',
            });
            return res.end('<!doctype html><script>history.replaceState(null, "", "/forged?moved=1");</script>');
        case '/webrtc': {
            const udp = url.searchParams.get('udp');
            const tcp = url.searchParams.get('tcp');
            const host = url.searchParams.get('host');
            return html(`<script>
                window.__candidates = [];
                (async () => {
                    const pc = new RTCPeerConnection({ iceServers: [
                        { urls: 'stun:${host}:${udp}' },
                        { urls: ['turn:${host}:${udp}?transport=udp', 'turn:${host}:${tcp}?transport=tcp'], username: 'u', credential: 'p' },
                    ] });
                    pc.onicecandidate = (e) => {
                        if (e.candidate) { window.__candidates.push(e.candidate.candidate); } else { window.__gathered = true; }
                    };
                    pc.createDataChannel('probe');
                    await pc.setLocalDescription(await pc.createOffer());
                })();
            </script>`);
        }
        case '/rebind-page':
            return html(`<script>fetch('/again').catch(() => {});</script>`);
        default:
            res.writeHead(404);
            return res.end();
    }
}

test.before(async () => {
    const tls = makeCertificate();

    // The allowed side: a fixture on each loopback address (which one is "public" is the test's choice).
    fx.allowed4 = await startServer({ host: '127.0.0.1', handler: router });
    fx.allowed6 = await startServer({ host: '::1', handler: router });
    fx.allowedTls4 = await startServer({ host: '127.0.0.1', tls, handler: router });

    // The refused side: one server on both loopback addresses at one port, so `localhost` reaches it either way.
    fx.lo4 = await startServer({ host: '127.0.0.1', handler: router });
    fx.lo6 = await startServer({ host: '::1', port: fx.lo4.port, handler: router });
    fx.tls6 = await startServer({ host: '::1', tls });
});

test.after(async () => {
    await guardedBrowser.close();
    await Promise.all(Object.values(fx).map((server) => server.close()));
});

test('the guarded browser is the one asked for', async () => {
    const { channel: launched, version } = await guardedBrowser.describe();
    browserLabel = `${launched} ${version}, ${display}`;
    console.log(`guarded browser: ${browserLabel}${channel ? '' : ' (the default order: chrome, then chromium)'}`);

    if (channel) {
        assert.equal(launched, channel);
    }
});

/** Run a guarded request, keeping the proxy for inspection. */
async function guarded(request, testOptions = PUBLIC4) {
    let proxy = null;
    const run = navigateGuarded(guardedBrowser, request, { ...testOptions, onProxy: (p) => { proxy = p; } });
    const outcome = await run.then((result) => ({ result }), (error) => ({ error }));

    return { ...outcome, proxy };
}

/** Nothing outlives a request: the guarded browser holds no context afterwards. */
async function assertNoContextLeft() {
    assert.equal((await guardedBrowser.requestContexts()).length, 0, 'a guarded context outlived its request');
}

function assertSilent(...servers) {
    for (const server of servers) {
        assert.equal(server.connections, 0, `${server.origin} heard a connection`);
    }
}

// ---------------------------------------------------------------------------
// What is allowed still works
// ---------------------------------------------------------------------------

for (const mode of ['html', 'body']) {
    test(`a guarded request to the allowed fixture succeeds over http (${mode})`, async () => {
        const url = fx.allowed4.url(mode === 'html' ? '/' : '/json');
        const { result, error } = await guarded({ url, mode });

        assert.equal(error, undefined);
        assert.equal(result.status, 200);
        assert.equal(result.final_url, url);
        assert.equal(typeof result.blocked, 'number');
        if (mode === 'html') {
            assert.match(result.html, /allowed fixture/);
            assert.equal(result.body, null);
        } else {
            assert.equal(result.body, '{"menu":["tea"]}');
            assert.equal(result.html, null);
        }
        await assertNoContextLeft();
    });

    test(`a guarded request to the allowed fixture succeeds over https (${mode})`, async () => {
        const url = fx.allowedTls4.url(mode === 'html' ? '/' : '/json');
        const { result, error, proxy } = await guarded({ url, mode }, { ...PUBLIC4, ignoreHTTPSErrors: true });

        assert.equal(error, undefined);
        assert.equal(result.status, 200);
        assert.equal(result.final_url, url);
        if (mode === 'html') {
            assert.match(result.html, /allowed fixture/);
        } else {
            assert.equal(result.body, '{"menu":["tea"]}');
        }
        assert.ok(proxy.outbound.some((o) => o.port === fx.allowedTls4.port), 'the https request went through the proxy');
        await assertNoContextLeft();
    });
}

// ---------------------------------------------------------------------------
// The first address
// ---------------------------------------------------------------------------

test('a URL that is not http or https is refused before anything opens', async () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)', 'ftp://example.com/', 'chrome://version', 'not a url']) {
        const { error, proxy } = await guarded({ url, mode: 'html' });

        assert.ok(error instanceof GuardError, `${url}: ${error}`);
        assert.equal(proxy, null, `${url}: a proxy was started`);
    }
    await assertNoContextLeft();
});

test('a proxy that cannot start ends the request in an error, and nothing is opened', async (t) => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise((resolve) => holder.listen(port, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => holder.close(resolve)));

    const hitsBefore = fx.allowed4.hits.length;
    const { error } = await guarded({ url: fx.allowed4.url('/'), mode: 'html' }, { proxy: { publicForTest: '127.0.0.1', port } });

    assert.match(String(error), /EADDRINUSE/);
    assert.equal(fx.allowed4.hits.length, hitsBefore);
    await assertNoContextLeft();
});

// ---------------------------------------------------------------------------
// Refused addresses, top level
// ---------------------------------------------------------------------------

const literals = [
    // [host in the URL, which loopback counts as public, the servers that must hear nothing]
    ['localhost', '127.0.0.1', () => [fx.lo4, fx.lo6]],
    ['127.0.0.1', '::1', () => [fx.lo4]],
    ['[::1]', '127.0.0.1', () => [fx.lo6]],
    ['169.254.169.254', '127.0.0.1', () => []],
    ['10.0.0.1', '127.0.0.1', () => []],
    ['[::ffff:127.0.0.1]', '127.0.0.1', () => [fx.lo4, fx.lo6]],
];

for (const [host, publicForTest, servers] of literals) {
    test(`a request to ${host} is refused and no connection is made`, async () => {
        const { result, error, proxy } = await guarded(
            { url: `http://${host}:${fx.lo4.port}/`, mode: 'html' },
            { proxy: { publicForTest } },
        );

        assert.equal(error, undefined);
        assert.equal(result.status, 403);
        assert.ok(result.blocked >= 1);
        assert.deepEqual(nonPublicOutbound(proxy), [], 'the proxy opened a connection to a non-public address');
        assertSilent(...servers());
        await assertNoContextLeft();
    });
}

test('the explicit bypass holds when Playwright would not add it (PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK)', async (t) => {
    process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK = '1';
    t.after(() => { delete process.env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK; });

    for (const host of ['[::1]', 'localhost']) {
        const { result, error } = await guarded({ url: `http://${host}:${fx.lo6.port}/`, mode: 'html' });

        assert.equal(error, undefined);
        assert.equal(result.status, 403, host);
    }
    assertSilent(fx.lo6);
    await assertNoContextLeft();
});

test('https to a refused address is a refused CONNECT, and the server hears nothing', async () => {
    const { error, proxy } = await guarded({ url: fx.tls6.url('/'), mode: 'html' }, { ...PUBLIC4, ignoreHTTPSErrors: true });

    assert.ok(error, 'the navigation should fail');
    assert.ok(proxy.blocked >= 1);
    assert.deepEqual(nonPublicOutbound(proxy), []);
    assertSilent(fx.tls6);
    await assertNoContextLeft();
});

test('a page that redirects to a refused address does not reach it', async () => {
    const url = fx.allowed4.url(`/redirect?target=${encodeURIComponent(fx.lo6.url('/'))}`);
    const { result, error } = await guarded({ url, mode: 'html' });

    assert.equal(error, undefined);
    assert.equal(result.status, 403);
    assert.ok(result.blocked >= 1);
    assertSilent(fx.lo6);
    await assertNoContextLeft();
});

// ---------------------------------------------------------------------------
// The page's own requests
// ---------------------------------------------------------------------------

const subrequests = [
    ['fetch', () => fx.lo6.url('/'), null],
    ['img', () => fx.lo6.url('/i.png'), null],
    ['iframe', () => fx.lo6.url('/'), null],
    ['websocket', () => `ws://[::1]:${fx.lo6.port}/`, null],
    ['popup', () => fx.lo6.url('/'), "await page.click('#open');"],
    ['fetch (https)', () => fx.tls6.url('/'), null],
];

for (const [kind, target, action] of subrequests) {
    test(`a page's ${kind} to a refused address does not reach it`, async () => {
        const path = kind.split(' ')[0];
        const url = fx.allowed4.url(`/${path}?target=${encodeURIComponent(target())}`);
        const { result, error } = await guarded({ url, mode: 'html', script: `${action ?? ''} await page.waitForTimeout(1000);` });

        assert.equal(error, undefined);
        assert.equal(result.status, 200);
        assert.ok(result.blocked >= 1, `blocked ${result.blocked}`);
        assertSilent(fx.lo6, fx.tls6);
        assert.equal(fx.lo6.upgrades, 0);
        await assertNoContextLeft();
    });
}

test('a popup that connects late reaches neither the next request nor its count', async () => {
    const lateTarget = encodeURIComponent(fx.allowed4.url(`/late?target=${encodeURIComponent(fx.lo6.url('/'))}`));
    const first = await guarded({
        url: fx.allowed4.url(`/popup?target=${lateTarget}`),
        mode: 'html',
        script: "await page.click('#open'); await page.waitForTimeout(300);",
    });
    assert.equal(first.error, undefined);
    await assertNoContextLeft();

    const second = await guarded({ url: fx.allowed4.url('/'), mode: 'html', script: 'await page.waitForTimeout(2500);' });

    assert.equal(second.error, undefined);
    assert.equal(second.result.blocked, 0);
    assert.ok(!fx.allowed4.hits.includes('/late-hit'), 'the popup outlived its request');
    assertSilent(fx.lo6);
    await assertNoContextLeft();
});

test('a name whose second lookup answers differently is refused on the second', async () => {
    const answers = [['127.0.0.1']];
    const lookups = [];
    const hitsBefore = fx.lo4.hits.length;
    const { result, error, proxy } = await guarded(
        { url: `http://rebind.test:${fx.lo4.port}/rebind-page`, mode: 'html', script: 'await page.waitForTimeout(800);' },
        {
            proxy: {
                publicForTest: '127.0.0.1',
                // Only the test's own name is faked: the browser's background traffic still resolves for real.
                resolve: async (host) => {
                    if (host !== 'rebind.test') {
                        return systemResolve(host);
                    }
                    lookups.push(host);
                    return answers.shift() ?? ['::1'];
                },
            },
        },
    );

    assert.equal(error, undefined);
    assert.equal(result.status, 200);
    assert.ok(lookups.length >= 2, `lookups: ${lookups}`);
    assert.ok(result.blocked >= 1);
    assert.deepEqual(fx.lo4.hits.slice(hitsBefore), ['/rebind-page']);
    assert.deepEqual(nonPublicOutbound(proxy).filter((o) => o.address !== '127.0.0.1'), [], JSON.stringify(proxy.outbound));
    assertSilent(fx.lo6);
    await assertNoContextLeft();
});

// ---------------------------------------------------------------------------
// readBody's refetch
// ---------------------------------------------------------------------------

test("readBody's forced refetch goes through the guarded context", async () => {
    const hitsBefore = fx.allowed4.hits.filter((h) => h === '/json').length;
    const { result, error, proxy } = await guarded({ url: fx.allowed4.url('/json'), mode: 'body' }, { ...PUBLIC4, forceRefetch: true });

    assert.equal(error, undefined);
    assert.equal(result.body, '{"menu":["tea"]}');
    assert.equal(fx.allowed4.hits.filter((h) => h === '/json').length - hitsBefore, 2, 'the refetch did not happen');
    assert.ok(proxy.outbound.filter((o) => o.port === fx.allowed4.port).length >= 2, 'the refetch did not go through the proxy');
    await assertNoContextLeft();
});

test("readBody's forced refetch, redirected to a refused address, does not reach it", async () => {
    const url = fx.allowed4.url(`/refetch-redirect?id=r1&target=${encodeURIComponent(fx.lo6.url('/'))}`);
    const { result, error, proxy } = await guarded({ url, mode: 'body' }, { ...PUBLIC4, forceRefetch: true });

    assert.equal(refetchCounts.get('r1'), 2, 'the refetch did not happen');
    assert.ok(proxy.blocked >= 1);
    if (!error) {
        assert.notEqual(result.body, '{"first":true}');
    }
    assertSilent(fx.lo6);
    await assertNoContextLeft();
});

// ---------------------------------------------------------------------------
// What comes back
// ---------------------------------------------------------------------------

test('final_url and blocked come from Node, whatever the page server sends', async () => {
    const { result, error } = await guarded({ url: fx.allowed4.url('/forged'), mode: 'html' });

    assert.equal(error, undefined);
    assert.equal(result.final_url, fx.allowed4.url('/forged?moved=1'));
    assert.equal(result.blocked, 0);
    // The page's own headers pass through as headers; the sender overwrites these two (the PHP tests hold that).
    assert.equal(result.headers['x-playwright-final-url'], 'https://forged.example/');
});

// ---------------------------------------------------------------------------
// WebRTC
// ---------------------------------------------------------------------------

async function webrtcProbe(run, host) {
    const udp = await startUdp(host);
    const tcp = await startTcp(host);
    try {
        const outcome = await run(udp.port, tcp.port);
        // Late STUN retransmits would land here.
        await new Promise((resolve) => setTimeout(resolve, 1000));

        return { ...outcome, datagrams: udp.datagrams, connections: tcp.connections };
    } finally {
        await Promise.all([udp.close(), tcp.close()]);
    }
}

const gatherScript = `
    await page.waitForFunction(() => window.__gathered === true, null, { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const candidates = await page.evaluate(() => window.__candidates);
    await page.evaluate((c) => { document.body.dataset.candidates = JSON.stringify(c); }, candidates);
`;

test(`WebRTC: the STUN and TURN servers hear nothing from a guarded page (${channel ?? 'default channel'}, ${display})`, async () => {
    // The listeners are on 127.0.0.1, which this test does not count as public; the page is on ::1, which it does.
    const probe = await webrtcProbe(async (udpPort, tcpPort) => {
        const url = fx.allowed6.url(`/webrtc?host=127.0.0.1&udp=${udpPort}&tcp=${tcpPort}`);
        return guarded({ url, mode: 'html', script: gatherScript }, PUBLIC6);
    }, '127.0.0.1');

    assert.equal(probe.error, undefined);
    const candidates = JSON.parse(/data-candidates="([^"]*)"/.exec(probe.result.html)?.[1]?.replace(/&quot;/g, '"') ?? '[]');
    console.log(`guarded WebRTC (${browserLabel}): candidates ${JSON.stringify(candidates)}, ` +
        `udp datagrams ${probe.datagrams}, tcp connections ${probe.connections}, blocked ${probe.result.blocked}`);

    assert.equal(probe.datagrams, 0, 'the UDP listener heard the browser');
    assert.equal(probe.connections, 0, 'the TCP listener heard the browser');
    assert.ok(!candidates.some((c) => / typ (host|srflx|relay) /.test(c) && / udp /i.test(c)), `UDP candidates: ${candidates}`);
    await assertNoContextLeft();
});

test('WebRTC control: without the guard the same page does reach the listeners (so the probe can hear)', async (t) => {
    // The same browser as the guarded one, without the guard.
    const plain = await chromium.launch({ headless: !headed, ...(channel === 'chromium' ? {} : { channel: 'chrome' }) });
    t.after(() => plain.close());

    const probe = await webrtcProbe(async (udpPort, tcpPort) => {
        const context = await plain.newContext();
        const page = await context.newPage();
        await page.goto(fx.allowed6.url(`/webrtc?host=127.0.0.1&udp=${udpPort}&tcp=${tcpPort}`));
        await page.waitForFunction(() => window.__gathered === true, null, { timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(1500);
        const candidates = await page.evaluate(() => window.__candidates);
        await context.close();
        return { candidates };
    }, '127.0.0.1');

    console.log(`unguarded WebRTC control (${channel ?? 'chrome'}, ${display}): candidates ${JSON.stringify(probe.candidates)}, ` +
        `udp datagrams ${probe.datagrams}, tcp connections ${probe.connections}`);
    assert.ok(probe.datagrams > 0 || probe.connections > 0, 'the control heard nothing: the probe cannot tell');
});
