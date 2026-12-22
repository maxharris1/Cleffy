import { chromiumPath } from '#qa/chromium';
import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The account menu, opened in Chromium on the paper surface. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/accountMenuLayout.test.ts
 */

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();

const LEGAL = [
    { label: 'Privacy', href: '/privacy' },
    { label: 'Terms', href: '/terms' },
    { label: 'Refunds', href: '/refunds' },
    { label: 'Copyright', href: '/copyright' },
];

const ITEMS = ['Account', 'Help & support', 'Sign out', ...LEGAL.map(({ label }) => label)];

describe.skipIf(!CHROMIUM)('the account menu’s legal links in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: false,
            root: ROOT,
            cacheDir: resolve(ROOT, 'node_modules/.vite-account-menu'),
            logLevel: 'error',
            plugins: [react(), tailwindcss()],
            resolve: { alias: { '@': resolve(ROOT, 'src') } },
            server: { host: '127.0.0.1', port: 0, hmr: false },
            define: {
                'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:1'),
                'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('anon'),
            },
        });
        await server.listen();
        browser = await chromium.launch({ executablePath: CHROMIUM });
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
        await server?.close();
    });

    const openMenu = async (width: number, touch: boolean) => {
        const page = await browser!.newPage({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
        try {
            await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/accountMenu.html`);
            await page.addStyleTag({
                content: '*,*::before,*::after{animation:none!important;transition:none!important}',
            });
            const trigger = page.getByRole('button', { name: 'Account menu (Ada Teacher)' });
            await page.getByRole('menu').waitFor({ state: 'detached' });
            await page.waitForFunction(() => document.fonts.status === 'loaded');
            if (touch) {
                await trigger.tap();
            } else {
                await trigger.click();
            }
            await page.getByRole('menuitem', { name: 'Copyright' }).waitFor();
            return await page.evaluate(
                (labels) => {
                    const menu = document.querySelector('[role="menu"]')!;
                    const box = (node: Element) => {
                        const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
                        return { left, top, right, bottom, width, height };
                    };
                    const items = [...menu.querySelectorAll('[role="menuitem"]')];
                    return {
                        coarse: matchMedia('(pointer: coarse)').matches,
                        viewport: { width: innerWidth, height: innerHeight },
                        menu: box(menu),
                        items: items.map((item) => item.textContent),
                        links: labels.map((label) => {
                            const link = items.find((item) => item.textContent === label)!;
                            const style = getComputedStyle(link);
                            return {
                                label,
                                href: link.getAttribute('href'),
                                fontSize: style.fontSize,
                                color: style.color,
                                ...box(link),
                            };
                        }),
                    };
                },
                LEGAL.map(({ label }) => label),
            );
        } finally {
            await page.close();
        }
    };

    // The first page also waits for the cold dev server to compile the app.
    it.each([1440, 1024])(
        'sets the four legal links on one line with a mouse at %i px',
        async (width) => {
            const { coarse, items, links } = await openMenu(width, false);

            expect(coarse).toBe(false);
            expect(items).toEqual(ITEMS);
            expect(links.map(({ label, href }) => ({ label, href }))).toEqual(LEGAL);
            expect(new Set(links.map(({ top }) => top)).size, JSON.stringify(links)).toBe(1);
            const lefts = links.map(({ left }) => left);
            expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
            expect(new Set(links.map(({ fontSize, color }) => `${fontSize} ${color}`))).toEqual(
                new Set(['12px rgb(107, 99, 93)']),
            );
        },
        20_000,
    );

    it.each([390, 320])(
        'gives each legal link a 44 px square and keeps the menu on screen with a coarse pointer at %i px',
        async (width) => {
            const { coarse, viewport, menu, items, links } = await openMenu(width, true);

            expect(coarse).toBe(true);
            expect(items).toEqual(ITEMS);
            expect(menu.left).toBeGreaterThanOrEqual(0);
            expect(menu.right).toBeLessThanOrEqual(viewport.width);
            expect(menu.bottom).toBeLessThanOrEqual(viewport.height);
            for (const link of links) {
                expect(link.width, link.label).toBeGreaterThanOrEqual(44);
                expect(link.height, link.label).toBeGreaterThanOrEqual(44);
                expect(link.left, link.label).toBeGreaterThanOrEqual(menu.left);
                expect(link.right, link.label).toBeLessThanOrEqual(menu.right);
            }
        },
        20_000,
    );
});
