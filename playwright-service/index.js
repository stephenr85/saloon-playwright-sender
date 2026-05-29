const express = require('express');
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const os = require('os');
const path = require('path');
const fs = require('fs');

chromium.use(StealthPlugin());

const app = express();
app.use(express.json());

const USER_DATA_DIR = process.env.PLAYWRIGHT_USER_DATA_DIR
    || path.join(os.homedir(), '.playwright-sender-profile');

let context;

const LAUNCH_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
];

const CONTEXT_OPTIONS = {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
};

async function initBrowser() {
    // Persistent context accumulates Cloudflare clearance cookies across restarts.
    // Falls back to system Chrome when available (better bot-detection bypass),
    // then to the downloaded Chromium.
    fs.mkdirSync(USER_DATA_DIR, { recursive: true });

    // headless: false bypasses browser-fingerprint bot detection (Expedia "Bot or Not?").
    // On headless CI servers, set PLAYWRIGHT_HEADLESS=true and use xvfb-run.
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

async function navigatePage(url, headers, mode, script) {
    const page = await context.newPage();

    try {
        if (Object.keys(headers).length > 0) {
            await page.setExtraHTTPHeaders(headers);
        }

        const waitUntil = process.env.PLAYWRIGHT_WAIT_UNTIL || 'load';
        let response = await page.goto(url, { waitUntil });

        // Give the bot-detection challenge time to resolve then retry once.
        if (response && response.status() === 429) {
            await page.waitForTimeout(4000);
            response = await page.goto(url, { waitUntil });
        }

        if (script) {
            // Intentional: script originates from PHP application code, not user input.
            // The service must not be exposed beyond localhost.
            const fn = new Function('page', `return (async () => { ${script} })()`);
            await fn(page);
        }

        const status = response ? response.status() : 200;
        const responseHeaders = response ? response.headers() : {};
        const html = mode === 'html' ? await page.content() : null;
        const body = mode === 'body' && response ? await response.text() : null;

        return { status, headers: responseHeaders, html, body };
    } finally {
        await page.close();
    }
}

app.post('/navigate', async (req, res) => {
    const { url, method = 'GET', headers = {}, mode = 'html', script = null } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'url is required' });
    }

    try {
        const result = await navigatePage(url, headers, mode, script);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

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
    await context?.close();
    process.exit(0);
});
