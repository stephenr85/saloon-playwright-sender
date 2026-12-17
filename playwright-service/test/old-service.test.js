/**
 * The sender against a copy of the service as it was before the guard (test/fixtures/service-a0dfb05.js). With
 * block_private_hosts the sender must throw, and the page's server must hear nothing; without it, the same old
 * service does open the page (the control, so the silence means something).
 *
 * It runs PHP: `php` on PATH, or PHP_BINARY, with the package's vendor/ installed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { startServer, freePort, sleep } = require('./helpers');

const PHP = process.env.PHP_BINARY || 'php';
const SEND = path.join(__dirname, 'fixtures', 'send-guarded.php');

let oldService;
let serviceUrl;
let page;
let profile;

test.before(async () => {
    page = await startServer({ host: '127.0.0.1' });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'old-service-profile-'));

    const port = await freePort();
    serviceUrl = `http://127.0.0.1:${port}`;
    oldService = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'service-a0dfb05.js')], {
        env: { ...process.env, PORT: String(port), PLAYWRIGHT_HEADLESS: 'true', PLAYWRIGHT_USER_DATA_DIR: profile },
        stdio: 'ignore',
    });

    for (let i = 0; i < 60; i++) {
        try {
            if ((await fetch(`${serviceUrl}/health`)).ok) {
                return;
            }
        } catch {
            // still starting
        }
        await sleep(500);
    }

    throw new Error('the old service did not start');
});

test.after(async () => {
    oldService?.kill('SIGTERM');
    await sleep(500);
    oldService?.kill('SIGKILL');
    await page.close();
    fs.rmSync(profile, { recursive: true, force: true });
});

// Asynchronous on purpose: the page server runs in this process, and a synchronous child would stall it.
async function send(guarded) {
    const { stdout } = await promisify(execFile)(PHP, [SEND, serviceUrl, page.url('/menu'), guarded ? '1' : '0'], {
        env: { ...process.env, XDEBUG_MODE: 'off' },
        encoding: 'utf8',
    });

    return JSON.parse(stdout.trim().split('\n').pop());
}

test('against the old service the guarded sender throws, and the page server hears nothing', async () => {
    const outcome = await send(true);

    assert.equal(outcome.threw, 'Rushing\\SaloonPlaywright\\Exceptions\\GuardedNavigationFailed', JSON.stringify(outcome));
    assert.match(outcome.message, /no \/navigate-guarded endpoint/);
    assert.equal(page.connections, 0, 'the old service opened the page');
});

test('control: without the option the old service does open the page', async () => {
    const outcome = await send(false);

    assert.equal(outcome.threw, null, JSON.stringify(outcome));
    assert.equal(outcome.status, 200);
    assert.ok(page.connections > 0);
});
