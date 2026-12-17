const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { LAUNCH_ARGS, CONTEXT_OPTIONS } = require('./lib/navigate');
const { GuardedBrowser } = require('./lib/guarded');
const { createApp } = require('./lib/app');

chromium.use(StealthPlugin());

const USER_DATA_DIR = process.env.PLAYWRIGHT_USER_DATA_DIR
    || path.join(os.homedir(), '.playwright-sender-profile');

let context;

async function initBrowser() {
    // Persistent context accumulates clearance cookies across restarts.
    // Prefers system Chrome (better bot-detection profile) over Chromium.
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });

    // headless: false (default) passes fingerprint checks that headless Chromium fails.
    // On a server with no display, run this headed browser under a virtual display: `xvfb-run -a node index.js`.
    // Set PLAYWRIGHT_HEADLESS=true to run headless (no display/xvfb needed, but more bot blocks).
    const headless = process.env.PLAYWRIGHT_HEADLESS === 'true';
    const launchOptions = { headless, args: LAUNCH_ARGS };

    try {
        context = await chromium.launchPersistentContext(USER_DATA_DIR, {
            ...launchOptions,
            channel: 'chrome',
            ...CONTEXT_OPTIONS,
        });
    } catch {
        context = await chromium.launchPersistentContext(USER_DATA_DIR, {
            ...launchOptions,
            ...CONTEXT_OPTIONS,
        });
    }
}

// The guarded browser is launched on the first guarded request, without the saved profile.
const guardedBrowser = new GuardedBrowser({ chromium });
const app = createApp({ sharedContext: () => context, guardedBrowser });

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

initBrowser().then(() => {
    app.listen(PORT, HOST, () => {
        console.log(`Playwright service listening on ${HOST}:${PORT}`);
    });
}).catch((err) => {
    console.error('Failed to launch browser:', err);
    process.exit(1);
});

process.on('SIGTERM', async () => {
    await Promise.allSettled([context?.close(), guardedBrowser.close()]);
    process.exit(0);
});
