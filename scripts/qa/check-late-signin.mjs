import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

const evidence = process.env.CLEFFY_QA_EVIDENCE_DIR ?? '/tmp/cleffy-qa-evidence/late-signin';
const viewport = { width: 390, height: 844 };
const api = 'http://127.0.0.1:54321';
const email = 'qa-phone@cleffy.test';
const start = Date.UTC(2026, 0, 1);
const recoveryTitle = "Sign-in didn't complete";

async function holdEmailSignIn(context, origin) {
    let lookup;
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (url.origin !== api) return route.abort();
        if (url.pathname === '/auth/v1/user') {
            lookup = route;
            return;
        }
        if (url.pathname === '/rest/v1/rpc/library_bootstrap') {
            return route.fulfill({
                json: { documents: [], entitlements: { tier: 'free', limits: { cloud_scores: 3 } } },
            });
        }
        if (url.pathname.startsWith('/rest/v1/')) return route.fulfill({ json: [] });
        return route.abort();
    });
    return async () => {
        assert.ok(lookup);
        await lookup.fulfill({
            json: {
                id: '00000000-0000-4000-8000-000000000001',
                email,
                is_anonymous: false,
                app_metadata: { provider: 'email' },
                user_metadata: {},
            },
        });
    };
}

async function settle(locator) {
    await locator.waitFor({ state: 'visible' });
    await locator.page().waitForFunction(
        (element) => {
            for (let node = element; node; node = node.parentElement) {
                if (window.getComputedStyle(node).opacity !== '1') return false;
            }
            return true;
        },
        await locator.elementHandle(),
        { polling: 50 },
    );
}

function observe(page) {
    return page.evaluate((start) => {
        const indicators = document.querySelectorAll(
            '[role="progressbar"], [aria-busy="true"], [class*="animate-spin"], [class*="animate-loading-pulse"]',
        );
        return {
            ms: Date.now() - start,
            path: window.location.pathname,
            width: window.innerWidth,
            height: window.innerHeight,
            documentWidth: document.documentElement.scrollWidth,
            loading: [...indicators].some((node) => node.checkVisibility()),
        };
    }, start);
}

async function drive(browser, origin, scenario, completionMs) {
    const late = scenario === 'late';
    const dir = join(evidence, scenario);
    mkdirSync(dir, { recursive: true });
    const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const account = page.getByRole('button', { name: `Account menu (${email})`, exact: true });
    const pending = page.getByRole('heading', { name: 'Signing you in…' });
    const recovery = page.getByRole('heading', { name: recoveryTitle });
    const back = page.getByRole('link', { name: 'Back to log in' });
    const screenshot = (name) =>
        page.screenshot({
            path: join(dir, name + '.png'),
            mask: [page.getByRole('button', { name: /^Account menu/ }), page.getByText(email)],
        });
    const result = { scenario, pass: false };
    let step = 'start callback';
    try {
        const completeSignIn = await holdEmailSignIn(context, origin);
        await page.clock.install({ time: start - 60_000 });
        await page.clock.pauseAt(start);
        await page.goto(
            origin +
                '/auth/callback#access_token=synthetic&refresh_token=synthetic&expires_in=3600&token_type=bearer&type=magiclink',
        );
        await settle(pending);
        await page.evaluate((title) => {
            window.recoveryAt = null;
            new window.MutationObserver(() => {
                if (document.querySelector('h1')?.textContent === title) window.recoveryAt ??= Date.now();
            }).observe(document.body, { subtree: true, childList: true, characterData: true });
        }, recoveryTitle);

        step = 'pending sign-in';
        await page.clock.runFor(late ? 7999 : completionMs);
        assert.ok(await pending.isVisible());
        if (late) {
            step = 'recovery at 8000 ms';
            await page.clock.runFor(1);
            await settle(recovery);
            await settle(back);
            const href = await back.getAttribute('href');
            assert.equal(href, '/login');
            result.backPath = href;
        }
        result.before = await observe(page);
        assert.deepEqual(result.before, {
            path: '/auth/callback',
            ms: late ? 8000 : completionMs,
            ...viewport,
            documentWidth: viewport.width,
            loading: !late,
        });
        await screenshot('before');
        if (late) {
            await page.clock.runFor(completionMs - 8000);
            assert.ok(await recovery.isVisible());
        }

        step = 'complete local sign-in';
        await completeSignIn();
        await page.waitForFunction(() => !window.location.hash, null, { polling: 50 });
        await page.clock.runFor(0);
        for (const name of ['after', 'later']) {
            step = name === 'after' ? 'reach Library' : 'stay in Library for 15 seconds';
            if (name === 'later') await page.clock.runFor(15_000);
            await page.waitForURL((url) => url.pathname === '/library');
            await settle(page.getByRole('heading', { name: 'Library', exact: true }));
            await settle(account);
            await settle(page.getByRole('heading', { name: 'No scores yet' }));
            await account.tap({ trial: true });
            assert.equal(await pending.or(recovery).or(back).count(), 0);
            result[name] = await observe(page);
            assert.deepEqual(result[name], {
                path: '/library',
                ms: completionMs + (name === 'later' ? 15_000 : 0),
                ...viewport,
                documentWidth: viewport.width,
                loading: false,
            });
            await screenshot(name);
        }
        step = 'recovery timing';
        result.recoveryMs = await page.evaluate(
            (start) => (window.recoveryAt === null ? null : window.recoveryAt - start),
            start,
        );
        assert.equal(result.recoveryMs, late ? 8000 : null);
        result.pass = true;
    } catch (error) {
        result.error = `${step} (${error.name})`;
        result.failure = await observe(page).catch(() => null);
        await screenshot('failure').catch(() => {});
        process.exitCode = 1;
    } finally {
        writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
        console.log(JSON.stringify(result));
        await context.close();
    }
}

const outDir = mkdtempSync(join(tmpdir(), 'late-signin-build-'));
const config = {
    configFile: false,
    envFile: false,
    plugins: [react(), tailwindcss()],
    resolve: { alias: { '@': resolve('src') } },
    define: {
        __SENTRY_DSN__: '""',
        __APP_RELEASE__: '""',
        'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(api),
        'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('synthetic-anon-key'),
    },
    build: { outDir, copyPublicDir: false, minify: false, reportCompressedSize: false },
    preview: { host: '127.0.0.1', port: 0 },
    logLevel: 'error',
};
let browser, server;
try {
    browser = await chromium.launch({ executablePath: process.env.CLEFFY_UI_CHROMIUM }).catch(() => {
        throw new Error(
            'BLOCKED. Install Playwright Chromium or set CLEFFY_UI_CHROMIUM to a working Chromium executable.',
        );
    });
    await build(config);
    server = await preview(config);
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    await drive(browser, origin, 'late', 8100);
    await drive(browser, origin, 'early', 7990);
    console.log('Evidence in ' + evidence);
} finally {
    await browser?.close();
    await server?.close();
    rmSync(outDir, { recursive: true, force: true });
}
