// A copy of the service as it was at a0dfb05, before /navigate-guarded: the old-service test runs it to show that
// the sender refuses to fall back when the guarded endpoint is missing. Do not change it.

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

/**
 * The raw body of the final response, read before any further page work. Chrome drops large bodies from
 * its inspector cache (and a solved challenge leaves a stand-in response with no body), so those are
 * fetched again through the browser context, which shares the page's cookies and challenge clearance.
 * A refetch reports its own status and headers, so a throttled retry is never passed off as a success.
 */
/**
 * Chrome keeps only ~10 MB of response bodies for the inspector, so a large JSON listing can be gone by
 * the time it is read. Raise the limits for this page (Chromium only; other engines skip it).
 */
async function keepLargeBodies(page) {
    try {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Network.enable', {
            maxTotalBufferSize: MAX_BODY_BUFFER_BYTES * 2,
            maxResourceBufferSize: MAX_BODY_BUFFER_BYTES,
        });
    } catch {
        // Not Chromium: readBody() falls back to refetching.
    }
}

async function readBody(response, url, headers) {
    if (typeof response.text === 'function') {
        try {
            return { body: await response.text() };
        } catch (err) {
            if (!/evicted|No resource with given identifier|Network\.getResponseBody/i.test(err.message)) {
                throw err;
            }
        }
    }

    const refetch = await context.request.get(url, { headers });
    const refetchHeaders = {};
    for (const { name, value } of refetch.headersArray()) {
        (refetchHeaders[name] ??= []).push(value);
    }

    return { body: await refetch.text(), status: refetch.status(), headers: refetchHeaders };
}

async function navigatePage(url, headers, mode, script, challengeScript) {
    const page = await context.newPage();
    const waitUntil = process.env.PLAYWRIGHT_WAIT_UNTIL || 'load';

    try {
        if (Object.keys(headers).length > 0) {
            await page.setExtraHTTPHeaders(headers);
        }

        if (mode === 'body') {
            await keepLargeBodies(page);
        }

        let response = await page.goto(url, { waitUntil });

        if (response && response.status() === 429) {
            if (challengeScript) {
                // Run the caller-supplied challenge script on the blocked page.
                // Intentional: script originates from PHP application code, not user input.
                // The service must not be exposed beyond localhost.
                const fn = new Function('page', `return (async () => { ${challengeScript} })()`);
                await fn(page);

                // After a successful drag DataDome removes the challenge overlay.
                // Wait a moment for the page to settle, then check whether the
                // challenge container is still present.
                await page.waitForTimeout(2000);
                try {
                    await page.waitForLoadState(waitUntil, { timeout: 10000 });
                } catch {
                    // already loaded
                }

                const stillBlocked = await page.$('.captcha-main, #DATADOME-CHALLENGE iframe')
                    .then(el => !!el)
                    .catch(() => false);

                if (!stillBlocked) {
                    response = { status: () => 200, headers: () => ({}) };
                }
                // If challenge is still present keep 429 so the DTO returns null gracefully.
            } else {
                // No challenge script — passive wait and retry.
                await page.waitForTimeout(4000);
                response = await page.goto(url, { waitUntil });
            }
        }

        // Read the raw body before any further page work: Chrome evicts large response bodies from its
        // inspector cache, after which response.text() fails.
        const read = mode === 'body' && response ? await readBody(response, url, headers) : null;

        if (script) {
            // Intentional: script originates from PHP application code, not user input.
            // The service must not be exposed beyond localhost.
            const fn = new Function('page', `return (async () => { ${script} })()`);
            await fn(page);
        }

        const status = read?.status ?? (response ? response.status() : 200);
        const responseHeaders = read?.headers ?? (response ? response.headers() : {});
        const body = read?.body ?? null;
        const html = mode === 'html' ? await page.content() : null;

        return { status, headers: responseHeaders, html, body };
    } finally {
        await page.close();
    }
}

app.post('/navigate', async (req, res) => {
    const { url, method = 'GET', headers = {}, mode = 'html', script = null, challenge_script = null } = req.body;

    if (!url) {
        return res.status(400).json({ error: 'url is required' });
    }

    try {
        const result = await navigatePage(url, headers, mode, script, challenge_script);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3000;
const MAX_BODY_BUFFER_BYTES = Number(process.env.MAX_BODY_BUFFER_BYTES || 100 * 1024 * 1024);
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
