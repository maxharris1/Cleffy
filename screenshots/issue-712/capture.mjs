import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const base = '4f579d40e8c40c00b28c49b34f91f7cc648599bd';
const head = '431d9b890dcbc3bad436e4e58182b526584853f1';
const root = process.cwd();
const dest = import.meta.dirname;
const define = {};
for (const plan of ['PERSONAL', 'TEACHER', 'ACADEMY']) {
    for (const interval of ['MONTHLY', 'ANNUAL']) {
        define['import.meta.env.VITE_STRIPE_PRICE_' + plan + '_' + interval] = JSON.stringify(
            'price_' + plan + interval,
        );
    }
}
async function capture(revision, label, browser) {
    const folder = join(dest, label);
    mkdirSync(folder, { recursive: true });
    const server = await createServer({
        configFile: false,
        envDir: false,
        define,
        resolve: { alias: { '@': resolve(root, 'src') } },
        plugins: [
            {
                name: 'load-at-commit',
                enforce: 'pre',
                load(id) {
                    const file = relative(root, id);
                    if (
                        [
                            'src/features/billing/PricingDialog.tsx',
                            'supabase/functions/_shared/billingTerms.ts',
                        ].includes(file)
                    ) {
                        return execFileSync('git', ['show', revision + ':' + file], { encoding: 'utf8' });
                    }
                },
            },
            react(),
            tailwindcss(),
        ],
        server: { host: '127.0.0.1', port: 0, hmr: false },
        optimizeDeps: { entries: ['screenshots/issue-712/index.html'] },
    });
    await server.listen();
    try {
        for (const width of [1280, 390]) {
            for (const state of ['eligible', 'ineligible', 'subscribed', 'roster', 'notice']) {
                const page = await browser.newPage({
                    viewport: { width, height: width === 390 ? 844 : 1200 },
                    locale: 'en-US',
                    timezoneId: 'America/New_York',
                });
                page.on('pageerror', (e) => console.error(e.message));
                page.setDefaultTimeout(15000);
                await page.clock.setFixedTime(new Date('2026-12-15T17:00:00Z'));
                await page.goto(server.resolvedUrls.local[0] + 'screenshots/issue-712/index.html?state=' + state);
                const roster = state === 'roster' || state === 'notice';
                const target = page.getByRole(roster ? 'main' : 'dialog');
                const button = (name) => page.getByRole('button', { name, exact: true });
                await target.waitFor();
                for (const interval of roster ? [''] : ['Monthly', 'Annual']) {
                    if (!roster) await button(interval).click();
                    const teacher = page.getByRole('heading', { name: /^Teacher/ }).locator('..');
                    const trial = label === 'after' && state === 'eligible';
                    const action = roster
                        ? 'See plans'
                        : state === 'subscribed'
                          ? 'Switch to Teacher'
                          : trial
                            ? 'Start 14-day free trial'
                            : 'Choose Teacher';
                    await button(action).waitFor();
                    await page.evaluate(async () => {
                        await document.fonts.ready;
                        await Promise.all(document.getAnimations().map((a) => a.finished));
                    });
                    if (!roster) {
                        if (width === 390)
                            await teacher.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
                        assert.equal(await page.getByText('14 days free', { exact: true }).count(), Number(trial));
                        assert.equal(await teacher.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
                    }
                    await button(action).evaluate((el) => {
                        for (let node = el; node; node = node.parentElement) {
                            if (getComputedStyle(node).opacity !== '1') throw new Error('Unsettled');
                        }
                    });
                    const file = [state, interval.toLowerCase(), width].filter(Boolean).join('-') + '.png';
                    const data = await target.screenshot({ path: join(folder, file), animations: 'disabled' });
                    if (label === 'after') {
                        const same = data.equals(readFileSync(join(dest, 'before', file)));
                        console.log(file, same ? 'identical' : 'changed');
                        assert.equal(same, !trial);
                    }
                }
                await page.close();
            }
        }
    } finally {
        await server.close();
    }
}
const browser = await chromium.launch({ executablePath: process.env.CLEFFY_UI_CHROMIUM });
try {
    await capture(base, 'before', browser);
    await capture(head, 'after', browser);
} finally {
    await browser.close();
}
