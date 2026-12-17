/**
 * The service's routes. `/navigate` is what it was; `/navigate-guarded` has no test seam, so through it loopback is
 * refused like any other non-public address.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const { createApp } = require('../lib/app');
const { GuardedBrowser } = require('../lib/guarded');
const { startServer } = require('./helpers');

chromium.use(StealthPlugin());

let shared;
let sharedBrowser;
let guardedBrowser;
let service;
let serviceUrl;
let fixture;
let pagesOpened = 0;

test.before(async () => {
    fixture = await startServer({ host: '127.0.0.1' });

    sharedBrowser = await chromium.launch({ headless: true });
    shared = await sharedBrowser.newContext();
    shared.on('page', () => { pagesOpened++; });

    guardedBrowser = new GuardedBrowser({ chromium, headless: true });
    const app = createApp({ sharedContext: () => shared, guardedBrowser });
    await new Promise((resolve) => {
        service = app.listen(0, '127.0.0.1', resolve);
    });
    serviceUrl = `http://127.0.0.1:${service.address().port}`;
});

test.after(async () => {
    await new Promise((resolve) => service.close(resolve));
    await guardedBrowser.close();
    await sharedBrowser.close();
    await fixture.close();
});

const post = (path, body) => fetch(`${serviceUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
});

test('/navigate is unchanged: the shared context, no proxy, the same answer', async () => {
    const response = await post('/navigate', { url: fixture.url('/'), method: 'GET', headers: {}, mode: 'html' });
    const answer = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(answer), ['status', 'headers', 'html', 'body']);
    assert.equal(answer.status, 200);
    assert.match(answer.html, /fixture 127\.0\.0\.1/);
    assert.equal(answer.body, null);
    assert.equal(pagesOpened, 1, 'the page did not open in the shared context');
    assert.equal(guardedBrowser.launching, null, 'the guarded browser was launched for /navigate');
});

test('/navigate-guarded refuses loopback, with no seam to say otherwise', async () => {
    const connectionsBefore = fixture.connections;
    const response = await post('/navigate-guarded', { url: fixture.url('/'), method: 'GET', headers: {}, mode: 'html' });
    const answer = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(answer).sort(), ['blocked', 'body', 'final_url', 'headers', 'html', 'status']);
    assert.equal(answer.status, 403);
    assert.ok(answer.blocked >= 1);
    assert.equal(fixture.connections, connectionsBefore, 'the fixture heard the guarded browser');
    assert.equal(pagesOpened, 1, 'the guarded request used the shared context');
});

test('/navigate-guarded answers 400 to a URL that is not http or https', async () => {
    const response = await post('/navigate-guarded', { url: 'file:///etc/passwd', mode: 'html' });

    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /not http or https/);
});

test('/navigate-guarded answers 400 without a url', async () => {
    assert.equal((await post('/navigate-guarded', { mode: 'html' })).status, 400);
});
