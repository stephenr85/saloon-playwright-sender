const express = require('express');
const { navigatePage } = require('./navigate');
const { navigateGuarded, GuardError } = require('./guarded');

/**
 * The service's routes.
 *
 * - `POST /navigate` opens the page in the shared, persistent context, as it always has.
 * - `POST /navigate-guarded` takes the same fields and opens the page in a fresh context of the guarded browser,
 *   whose every connection goes through a proxy that refuses non-public addresses. It answers with `final_url` and
 *   `blocked` as well. An older service has no such route and answers 404 without opening anything.
 *
 * @param {{sharedContext: () => import('playwright').BrowserContext, guardedBrowser: import('./guarded').GuardedBrowser}} deps
 */
function createApp({ sharedContext, guardedBrowser }) {
    const app = express();
    app.use(express.json());

    const readRequest = (body) => {
        const { url, headers = {}, mode = 'html', script = null, challenge_script: challengeScript = null } = body ?? {};

        return { url, headers, mode, script, challengeScript };
    };

    app.post('/navigate', async (req, res) => {
        const request = readRequest(req.body);

        if (!request.url) {
            return res.status(400).json({ error: 'url is required' });
        }

        try {
            const { status, headers, html, body } = await navigatePage(sharedContext(), request);
            res.json({ status, headers, html, body });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/navigate-guarded', async (req, res) => {
        const request = readRequest(req.body);

        if (!request.url) {
            return res.status(400).json({ error: 'url is required' });
        }

        try {
            res.json(await navigateGuarded(guardedBrowser, request));
        } catch (err) {
            res.status(err instanceof GuardError ? 400 : 500).json({ error: err.message });
        }
    });

    app.get('/health', (_req, res) => res.json({ ok: true }));

    return app;
}

module.exports = { createApp };
