import { chromiumPath } from '#qa/chromium';
import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();

const TITLE = 'Johann Sebastian Bach — Brandenburg Concerto No. 5 in D major, BWV 1050: Allegro';

/**
 * The owner's viewer header with the whole action cluster and a long title,
 * laid out in a real Chromium with the app's CSS and fonts. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/copySwitcherPillCrowdedHeader.test.ts
 */
describe.skipIf(!CHROMIUM)('the copy pill in a crowded viewer header, in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: false,
            root: ROOT,
            cacheDir: resolve(ROOT, 'node_modules/.vite-copy-pill-crowded'),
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

    const measure = async (width: number, copy: string) => {
        const page = await browser!.newPage({ viewport: { width, height: 768 } });
        try {
            const query = new URLSearchParams({ count: '2', source: '1', copy, title: TITLE });
            query.append('name', 'Alexandra Montgomery');
            query.append('name', 'Benjamin Thompson');
            await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/viewerHeader.html?${query}`);
            await page.getByRole('button', { name: 'Share' }).waitFor();
            await page.evaluate(() => document.fonts.ready);
            return await page.evaluate(() => {
                const pill = document.querySelector<HTMLElement>('button[aria-label^="Whose copy"]')!;
                const box = pill.getBoundingClientRect();
                const style = getComputedStyle(pill);
                const visible = [...pill.children].filter((el) => el.getBoundingClientRect().width > 0);
                return {
                    inner: {
                        left: box.left + parseFloat(style.borderLeftWidth),
                        right: box.right - parseFloat(style.borderRightWidth),
                    },
                    first: visible[0]!.getBoundingClientRect().left,
                    chevron: visible.at(-1)!.getBoundingClientRect().right,
                    viewport: window.innerWidth,
                };
            });
        } finally {
            await page.close();
        }
    };

    describe.each([640, 768, 1024, 1280])('at %ipx', (width) => {
        it.each(['student', 'group', 'original'])(
            'keeps the %s pill’s icons inside its border',
            async (copy) => {
                const { inner, first, chevron, viewport } = await measure(width, copy);
                expect(first).toBeGreaterThanOrEqual(inner.left);
                expect(chevron).toBeLessThanOrEqual(inner.right);
                expect(inner.right).toBeLessThanOrEqual(viewport);
            },
            30_000,
        );
    });
});
