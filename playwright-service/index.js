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

const SOLVE_SLIDER = process.env.PLAYWRIGHT_SOLVE_SLIDER === 'true';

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

    // headless: false passes fingerprint checks that headless Chromium fails.
    // Set PLAYWRIGHT_HEADLESS=true for CI (pair with xvfb-run).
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
 * Attempt to solve a DataDome-style slider challenge.
 *
 * DataDome renders a PWA captcha that contains a horizontal slider the user
 * must drag all the way to the right. We wait for the handle to appear, then
 * perform a human-like drag with eased movement and micro-jitter.
 *
 * Returns true if the drag completed without error; the caller still needs to
 * check whether the real page loaded afterwards.
 */
async function trySliderSolve(page) {
    // DataDome slider handle selectors (most-specific first).
    const HANDLE_SELECTORS = [
        '.dd-captcha-slider-btn',
        '[class*="captcha"][class*="slider"][class*="btn"]',
        '[class*="slider-btn"]',
        '[role="slider"]',
    ];

    // Wait up to 12 s for the challenge component to render.
    let handle = null;
    for (const sel of HANDLE_SELECTORS) {
        try {
            handle = await page.waitForSelector(sel, { timeout: 12000 });
            if (handle) break;
        } catch {
            // try next selector
        }
    }

    if (!handle) return false;

    const handleBox = await handle.boundingBox();
    if (!handleBox) return false;

    // Find the track so we know how far to drag.
    const TRACK_SELECTORS = [
        '.dd-captcha-slider-bar',
        '[class*="captcha"][class*="slider"][class*="bar"]',
        '[class*="slider-bar"]',
        '[class*="slider-track"]',
    ];

    let trackBox = null;
    for (const sel of TRACK_SELECTORS) {
        const track = await page.$(sel);
        if (track) {
            trackBox = await track.boundingBox();
            if (trackBox) break;
        }
    }

    const startX = handleBox.x + handleBox.width / 2;
    const startY = handleBox.y + handleBox.height / 2;
    const endX = trackBox
        ? trackBox.x + trackBox.width - handleBox.width / 2
        : startX + 280;

    // Ease-in-out drag with slight vertical jitter to mimic human movement.
    await page.mouse.move(startX, startY, { steps: 3 });
    await page.mouse.down();

    const STEPS = 40;
    for (let i = 1; i <= STEPS; i++) {
        const t = i / STEPS;
        // Cubic ease-in-out
        const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const x = startX + (endX - startX) * eased;
        const jitter = (Math.random() - 0.5) * 2;
        await page.mouse.move(x, startY + jitter);
        await page.waitForTimeout(8 + Math.random() * 18);
    }

    await page.mouse.up();
    return true;
}

async function navigatePage(url, headers, mode, script) {
    const page = await context.newPage();
    const waitUntil = process.env.PLAYWRIGHT_WAIT_UNTIL || 'load';

    try {
        if (Object.keys(headers).length > 0) {
            await page.setExtraHTTPHeaders(headers);
        }

        let response = await page.goto(url, { waitUntil });

        if (response && response.status() === 429) {
            if (SOLVE_SLIDER) {
                const solved = await trySliderSolve(page);
                if (solved) {
                    // After the drag the page should navigate to the real content.
                    try {
                        await page.waitForNavigation({ waitUntil, timeout: 15000 });
                        response = await page.waitForResponse(r => r.url() === url || r.url().startsWith(url), { timeout: 5000 }).catch(() => response);
                    } catch {
                        // waitForNavigation may time out if we're already on the right page
                    }
                    const freshStatus = await page.evaluate(() => document.readyState);
                    if (freshStatus === 'complete') {
                        response = { status: () => 200, headers: () => ({}) };
                    }
                }
            } else {
                // Give the challenge JS a moment then retry once.
                await page.waitForTimeout(4000);
                response = await page.goto(url, { waitUntil });
            }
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
