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

const MAX_BODY_BUFFER_BYTES = Number(process.env.MAX_BODY_BUFFER_BYTES || 100 * 1024 * 1024);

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

/**
 * The raw body of the final response, read before any further page work. Chrome drops large bodies from
 * its inspector cache (and a solved challenge leaves a stand-in response with no body), so those are
 * fetched again through the page's own browser context, which shares the page's cookies, challenge
 * clearance and, for a guarded request, its proxy. A refetch reports its own status and headers, so a
 * throttled retry is never passed off as a success.
 *
 * `forceRefetch` is for the tests only: it skips the first read, as an evicted body would.
 */
async function readBody(context, response, url, headers, forceRefetch = false) {
    if (!forceRefetch && typeof response.text === 'function') {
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

/**
 * Open the URL in a new page of the given context and read what the caller asked for. `finalUrl` is the page's
 * address when the work is done, read in Node.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {{url: string, headers?: object, mode?: string, script?: string|null, challengeScript?: string|null}} request
 * @param {{forceRefetch?: boolean}} [testOptions]
 */
async function navigatePage(context, { url, headers = {}, mode = 'html', script = null, challengeScript = null }, testOptions = {}) {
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
        const read = mode === 'body' && response
            ? await readBody(context, response, url, headers, testOptions.forceRefetch === true)
            : null;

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
        const finalUrl = page.url();

        return { status, headers: responseHeaders, html, body, finalUrl };
    } finally {
        await page.close();
    }
}

module.exports = { LAUNCH_ARGS, CONTEXT_OPTIONS, MAX_BODY_BUFFER_BYTES, keepLargeBodies, readBody, navigatePage };
