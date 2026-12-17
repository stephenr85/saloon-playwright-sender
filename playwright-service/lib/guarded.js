const { GuardProxy } = require('./guard-proxy');
const { LAUNCH_ARGS, CONTEXT_OPTIONS, navigatePage } = require('./navigate');

/**
 * WebRTC may then use only TCP through the proxy, which judges it like any other connection: no UDP leaves the
 * browser for a STUN or TURN server, and no host candidate is gathered.
 */
const WEBRTC_POLICY_ARG = '--force-webrtc-ip-handling-policy=disable_non_proxied_udp';

/**
 * Chromium sends `localhost`, loopback and link-local addresses around a proxy unless the bypass list removes
 * them (`<-loopback>`). Playwright adds this itself unless PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is
 * set; the guard sets it itself.
 */
const PROXY_BYPASS = '<-loopback>';

class GuardError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GuardError';
    }
}

/**
 * The browser for guarded requests: a second browser, launched on first use, without the saved profile. Chrome
 * first, then Chromium, headed or headless as the shared one is.
 */
class GuardedBrowser {
    /**
     * @param {{chromium: import('playwright').BrowserType, headless?: boolean}} options
     */
    constructor({ chromium, headless = process.env.PLAYWRIGHT_HEADLESS === 'true' }) {
        this.chromium = chromium;
        this.headless = headless;
        this.launching = null;
    }

    get() {
        if (!this.launching) {
            this.launching = this.launch().then((browser) => {
                browser.on('disconnected', () => {
                    this.launching = null;
                });

                return browser;
            }, (err) => {
                this.launching = null;
                throw err;
            });
        }

        return this.launching;
    }

    async launch() {
        const options = { headless: this.headless, args: [...LAUNCH_ARGS, WEBRTC_POLICY_ARG] };

        try {
            return await this.chromium.launch({ ...options, channel: 'chrome' });
        } catch {
            return await this.chromium.launch(options);
        }
    }

    async close() {
        const launching = this.launching;
        this.launching = null;

        if (launching) {
            const browser = await launching.catch(() => null);
            await browser?.close();
        }
    }
}

/** Refuse a first address that is not http or https, before anything is opened. */
function assertNavigableUrl(url) {
    let parsed;

    try {
        parsed = new URL(url);
    } catch {
        throw new GuardError('refused: the url is not a valid URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new GuardError(`refused: ${parsed.protocol} is not http or https`);
    }
}

/**
 * One guarded request. It gets its own proxy listener and its own browser context, and both are closed, with every
 * page, popup and socket, before the answer is returned. If either cannot start, the request fails.
 *
 * @param {GuardedBrowser} guardedBrowser
 * @param {{url: string, headers?: object, mode?: string, script?: string|null, challengeScript?: string|null}} request
 * @param {object} [testOptions] Only the tests pass these; the HTTP route passes none.
 * @param {object} [testOptions.proxy] Options for the GuardProxy constructor (`publicForTest`, `resolve`, `port`).
 * @param {(proxy: GuardProxy) => void} [testOptions.onProxy] Sees the proxy once it listens.
 * @param {boolean} [testOptions.forceRefetch] Makes body mode refetch, as an evicted body would.
 * @param {boolean} [testOptions.ignoreHTTPSErrors] Lets the tests serve https with a throwaway certificate.
 * @returns {Promise<{status: number, headers: object, html: string|null, body: string|null, final_url: string, blocked: number}>}
 */
async function navigateGuarded(guardedBrowser, request, testOptions = {}) {
    assertNavigableUrl(request.url);

    const proxy = new GuardProxy(testOptions.proxy ?? {});
    await proxy.listen();
    testOptions.onProxy?.(proxy);

    let context = null;

    try {
        const browser = await guardedBrowser.get();
        context = await browser.newContext({
            ...CONTEXT_OPTIONS,
            proxy: { server: proxy.url, bypass: PROXY_BYPASS },
            serviceWorkers: 'block',
            ...(testOptions.ignoreHTTPSErrors ? { ignoreHTTPSErrors: true } : {}),
        });

        const result = await navigatePage(context, request, { forceRefetch: testOptions.forceRefetch === true });

        await context.close();
        context = null;
        await proxy.close();

        return {
            status: result.status,
            headers: result.headers,
            html: result.html,
            body: result.body,
            final_url: result.finalUrl,
            blocked: proxy.blocked,
        };
    } finally {
        if (context) {
            await context.close().catch(() => {});
        }

        await proxy.close();
    }
}

module.exports = { GuardedBrowser, GuardError, navigateGuarded, assertNavigableUrl, WEBRTC_POLICY_ARG, PROXY_BYPASS };
