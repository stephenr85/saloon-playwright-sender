const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json());

let browser;
let context;

async function initBrowser() {
    browser = await chromium.launch({ headless: process.env.HEADLESS !== '0' });
    context = await browser.newContext();
}

app.post('/navigate', async (req, res) => {
    const { url, method = 'GET', headers = {}, mode = 'html', script = null } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'url is required' });
    }

    try {
        const page = await context.newPage();

        if (Object.keys(headers).length > 0) {
            await page.setExtraHTTPHeaders(headers);
        }

        let response = await page.goto(url, { waitUntil: 'networkidle' });

        // A Cloudflare managed challenge answers first with a 403/503 interstitial, then reloads the URL once
        // the browser passes. Wait for that real response instead of returning the challenge page.
        if (response && response.headers()['cf-mitigated'] === 'challenge') {
            response = await page.waitForResponse(
                (r) => r.url() === response.url() && r.headers()['cf-mitigated'] !== 'challenge',
                { timeout: CHALLENGE_TIMEOUT_MS },
            );
            await page.waitForLoadState('networkidle');
        }

        if (script) {
            // Intentional: script originates from PHP application code, not user input.
            // The service must not be exposed beyond localhost.
            const fn = new Function('page', `return (async () => { ${script} })()`);
            await fn(page);
        }

        const status = response ? response.status() : 200;
        // headersArray() keeps repeated headers apart; headers() joins them with newlines, which PSR-7 rejects.
        const responseHeaders = {};
        for (const { name, value } of response ? await response.headersArray() : []) {
            (responseHeaders[name] ??= []).push(value);
        }
        const html = mode === 'html' ? await page.content() : null;
        const body = mode === 'body' && response ? await response.text() : null;

        await page.close();

        res.json({ status, headers: responseHeaders, html, body });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
const CHALLENGE_TIMEOUT_MS = Number(process.env.CHALLENGE_TIMEOUT_MS || 30000);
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
    await browser?.close();
    process.exit(0);
});
