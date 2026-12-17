const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GuardProxy } = require('./guard-proxy');
const { LAUNCH_ARGS, CONTEXT_OPTIONS, navigatePage } = require('./navigate');

/**
 * WebRTC may then use only TCP through the proxy, which judges it like any other connection: no UDP leaves the
 * browser for a STUN or TURN server, and no host candidate is gathered.
 *
 * The profile preference is what holds: Chrome ignores the --force-webrtc-ip-handling-policy switch, headless and
 * headed, and so does headed Chromium (measured with Chrome 147 and Chromium 147, 2026-12-17), while the preference
 * held in Chrome headless and headed and in every fresh context opened from it. So the guarded browser runs on a
 * temporary profile holding the preference.
 *
 * The switch stays for one case: when Chrome cannot launch, headless falls back to Playwright's headless shell,
 * which does honour the switch and in which the preference was not measured.
 */
const WEBRTC_POLICY = 'disable_non_proxied_udp';
const WEBRTC_POLICY_ARG = `--force-webrtc-ip-handling-policy=${WEBRTC_POLICY}`;
const WEBRTC_PREFERENCES = { webrtc: { ip_handling_policy: WEBRTC_POLICY } };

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
 * The browser for guarded requests: a second browser, launched on first use, on a temporary profile made for it (so
 * not the saved one) that holds the WebRTC preference; the profile is deleted when the browser closes. Chrome first,
 * then Chromium, headed or headless as the shared one is. Requests never use its default context: each gets a fresh
 * one from `browser.newContext`, which inherits the preference.
 */
class GuardedBrowser {
    /**
     * @param {object} options
     * @param {import('playwright').BrowserType} options.chromium
     * @param {boolean} [options.headless]
     * @param {Array<'chrome'|'chromium'>} [options.channels] Which browsers to try, in order. Only the tests pass
     *     it, to run on one of them alone; the service uses the default, Chrome then Playwright's Chromium.
     */
    constructor({ chromium, headless = process.env.PLAYWRIGHT_HEADLESS === 'true', channels = ['chrome', 'chromium'] }) {
        this.chromium = chromium;
        this.headless = headless;
        this.channels = channels;
        this.launching = null;
    }

    /** Which browser was launched and its version, e.g. `{channel: 'chrome', version: '147.0.7727.15'}`. */
    async describe() {
        await this.get();
        const launched = await this.launching;

        return { channel: launched.channel, version: launched.browser.version() };
    }

    /** @returns {Promise<import('playwright').Browser>} */
    get() {
        if (!this.launching) {
            const launching = this.launch().then((launched) => {
                launched.browser.on('disconnected', () => {
                    if (this.launching === launching) {
                        this.launching = null;
                    }
                    // A browser that went away by itself (a crash): its process may still be writing the profile
                    // for a moment. close() removes it itself once the process has exited.
                    if (!launched.closing) {
                        setTimeout(() => removeProfile(launched.profile), 2000).unref();
                    }
                });

                return launched;
            }, (err) => {
                if (this.launching === launching) {
                    this.launching = null;
                }
                throw err;
            });
            this.launching = launching;
        }

        return this.launching.then((launched) => launched.browser);
    }

    async launch() {
        const options = { headless: this.headless, args: [...LAUNCH_ARGS, WEBRTC_POLICY_ARG] };
        let lastError;

        for (const channel of this.channels) {
            const profile = makeProfile();

            try {
                const persistent = await this.chromium.launchPersistentContext(
                    profile,
                    channel === 'chrome' ? { ...options, channel } : options,
                );
                const browser = persistent.browser();

                if (!browser) {
                    await persistent.close();
                    throw new Error('the guarded browser gave no Browser to open fresh contexts in');
                }

                return { browser, profile, defaultContext: persistent, channel };
            } catch (err) {
                removeProfile(profile);
                lastError = err;
            }
        }

        throw lastError ?? new Error('the guarded browser has no channel to launch');
    }

    /**
     * The contexts open for requests: every context of the browser but the persistent launch's own default one,
     * which no request uses. For the tests, which check that none outlives its request.
     */
    async requestContexts() {
        const launched = await this.get().then(() => this.launching);

        return launched.browser.contexts().filter((context) => context !== launched.defaultContext);
    }

    async close() {
        const launching = this.launching;
        this.launching = null;

        if (launching) {
            const launched = await launching.catch(() => null);

            if (launched) {
                // Closing the persistent context waits for the browser process to exit, so the profile is free.
                launched.closing = true;
                await launched.defaultContext.close();
                removeProfile(launched.profile);
            }
        }
    }
}

function makeProfile() {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-guarded-'));
    fs.mkdirSync(path.join(profile, 'Default'));
    fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify(WEBRTC_PREFERENCES));

    return profile;
}

/**
 * Never throws: it runs from a 'disconnected' handler, where Chrome may still be writing into the profile, and an
 * exception there would take the service down. A profile that cannot go is left in the temp directory and said so.
 */
function removeProfile(profile) {
    try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
        console.error(`guarded browser: could not remove its temporary profile ${profile}: ${err.message}`);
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

module.exports = { GuardedBrowser, GuardError, navigateGuarded, assertNavigableUrl, WEBRTC_POLICY_ARG, WEBRTC_PREFERENCES, PROXY_BYPASS };
