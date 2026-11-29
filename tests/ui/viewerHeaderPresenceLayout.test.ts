import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ROOT = process.cwd();

const WIDE_CAPS = ['WILLIAM MAXWELL WILSON', 'CHRISTOPHER WILLIAMSON', 'CAMELOT QUINCY MAXWELL'];
const NARROW_LETTERS = ['Liliana Lillian Miller', 'Jillian Lillian Miller'];
const SHORT = ['Riley Park', 'Casey Chan'];
const ENSEMBLE = Array.from({ length: 16 }, (_, i) => `MAXWELL WILLIAMSON  ${String(i).padStart(2, '0')}`);

const roster = (lead: string[], count: number) => [...lead, ...ENSEMBLE].slice(0, count);

interface Layout {
    header: number;
    shareOnTitleRow: boolean;
    shareGapRight: number;
    shareOnFirstRow: boolean;
    navRows: number;
    actions: string[];
    chips: string[];
}

/**
 * The owner's viewer header laid out in a real Chromium with the app's CSS and
 * fonts, with people whose names are 22 characters long. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/viewerHeaderPresenceLayout.test.ts
 */
describe.skipIf(!CHROMIUM)('the owner’s viewer header with an ensemble present, in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: false,
            root: ROOT,
            cacheDir: resolve(ROOT, 'node_modules/.vite-viewer-header-presence'),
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

    const layout = async (
        width: number,
        names: string[],
        options: { touch?: boolean; source?: boolean; optional?: boolean } = {},
    ) => {
        const page = await browser!.newPage({
            viewport: { width, height: 900 },
            hasTouch: options.touch,
            isMobile: options.touch,
        });
        try {
            const query = new URLSearchParams({
                count: String(names.length),
                source: options.source ? '1' : '0',
                optional: options.optional ? '1' : '0',
            });
            names.forEach((name) => query.append('name', name));
            await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/viewerHeader.html?${query}`);
            await page.getByRole('button', { name: 'Share' }).waitFor();
            await page.evaluate(() => document.fonts.ready);
            return await page.evaluate((): Layout => {
                const box = (el: Element) => el.getBoundingClientRect();
                const title = box(document.querySelector('header button[aria-expanded]')!);
                const share = box(
                    [...document.querySelectorAll('header button')].find((b) => b.textContent === 'Share')!,
                );
                const group = document.querySelector('[aria-label$="collaborators viewing"]');
                const firstChip = box(group!.querySelector('button')!);
                const firstRow = firstChip.top < title.top ? firstChip : title;
                const shareCenter = (share.top + share.bottom) / 2;
                const rowCenters = [...document.querySelectorAll('header nav > *')]
                    .map(box)
                    .filter((r) => r.width > 0 && r.height > 0)
                    .map((r) => (r.top + r.bottom) / 2)
                    .sort((a, b) => a - b)
                    .filter((center, i, all) => i === 0 || center - all[i - 1]! > 12);
                return {
                    header: Math.round(box(document.querySelector('header')!).height),
                    shareOnTitleRow: share.top < title.bottom && share.bottom > title.top,
                    shareGapRight: Math.round(innerWidth - share.right),
                    shareOnFirstRow: shareCenter >= firstRow.top && shareCenter <= firstRow.bottom,
                    navRows: rowCenters.length,
                    actions: [...document.querySelectorAll('header button')]
                        .filter((b) => b.getBoundingClientRect().width > 0)
                        .map((b) => b.getAttribute('aria-label') ?? b.textContent ?? ''),
                    chips: group ? [...group.querySelectorAll('button')].map((b) => b.textContent ?? '') : [],
                };
            });
        } finally {
            await page.close();
        }
    };

    it.each([1, 3, 4, 16])(
        'keeps the header at 1440px to one 64px row with Share on it, with %i people named in wide capitals',
        async (count) => {
            const { header, shareOnTitleRow, chips } = await layout(1440, roster(WIDE_CAPS, count), { source: true });
            expect(chips).toHaveLength(Math.min(count, 4));
            expect({ header, shareOnTitleRow }).toEqual({ header: 64, shareOnTitleRow: true });
        },
        30_000,
    );

    describe.each([768, 834, 1023, 1024, 1180, 1279, 1280, 1366, 1439])('at %ipx', (width) => {
        it.each([
            [false, false],
            [false, true],
            [true, false],
            [true, true],
        ])(
            'keeps Share at the right end of the first row with 1, 3, 4 or 16 people (Source shown: %s, touch: %s)',
            async (source, touch) => {
                for (const count of [1, 3, 4, 16]) {
                    const { shareOnFirstRow, shareGapRight } = await layout(width, roster(WIDE_CAPS, count), {
                        source,
                        touch,
                    });
                    expect({ count, shareOnFirstRow, shareGapRight }).toEqual({
                        count,
                        shareOnFirstRow: true,
                        shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
                    });
                }
            },
            60_000,
        );
    });

    describe.each([1280, 1366, 1439])('at %ipx', (width) => {
        it.each([false, true])(
            'keeps the header to two rows at most, no taller than 110px, with 1, 3, 4 or 16 people (Source shown: %s)',
            async (source) => {
                for (const count of [1, 3, 4, 16]) {
                    const { header, navRows, shareOnFirstRow, shareGapRight } = await layout(
                        width,
                        roster(WIDE_CAPS, count),
                        { source },
                    );
                    expect({ count, header, navRows, shareOnFirstRow, shareGapRight }).toEqual({
                        count,
                        header: expect.toSatisfy((h: number) => h <= 110, '<= 110px'),
                        navRows: expect.toSatisfy((rows: number) => rows <= 2, '<= 2 rows'),
                        shareOnFirstRow: true,
                        shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
                    });
                }
            },
            60_000,
        );
    });

    it.each([
        [1, false],
        [4, false],
        [16, false],
        [1, true],
        [4, true],
        [16, true],
    ])(
        'keeps the header at 1024px to two rows at most, with Share at the right of the first, with %i people (touch: %s)',
        async (count, touch) => {
            const { header, navRows, shareOnFirstRow, shareGapRight, chips } = await layout(
                1024,
                roster(WIDE_CAPS, count),
                { source: true, touch },
            );
            expect(chips).toHaveLength(Math.min(count, 3));
            expect({ header, navRows, shareOnFirstRow, shareGapRight }).toEqual({
                header: expect.toSatisfy((h: number) => h <= 110, '<= 110px'),
                navRows: expect.toSatisfy((rows: number) => rows <= 2, '<= 2 rows'),
                shareOnFirstRow: true,
                shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
            });
        },
        30_000,
    );

    it.each([
        ['a mouse', false],
        ['touch', true],
    ])(
        'keeps the header at 1024px to two rows with every action, with 16 people, link viewers, Play-along and Not syncing, by %s',
        async (_pointer, touch) => {
            const names = roster(WIDE_CAPS, 16);
            const desktop = await layout(1440, names, { source: true, optional: true, touch });
            const { header, navRows, shareOnFirstRow, actions } = await layout(1024, names, {
                source: true,
                optional: true,
                touch,
            });
            expect({ header, navRows, shareOnFirstRow }).toEqual({
                header: expect.toSatisfy((h: number) => h <= 110, '<= 110px'),
                navRows: expect.toSatisfy((rows: number) => rows <= 2, '<= 2 rows'),
                shareOnFirstRow: true,
            });
            const action = (name: string) => !/collaborators|, on page/.test(name);
            expect(actions.filter(action)).toEqual(desktop.actions.filter(action));
            expect(actions).toEqual(expect.arrayContaining(['Play-along', 'Notes', 'Source', 'Export', 'Share']));
        },
        30_000,
    );

    describe.each([
        { kind: 'narrow letters', lead: NARROW_LETTERS, source: false },
        { kind: 'narrow letters', lead: NARROW_LETTERS, source: true },
        { kind: 'wide capitals', lead: WIDE_CAPS, source: false },
        { kind: 'wide capitals', lead: WIDE_CAPS, source: true },
        { kind: 'short names', lead: SHORT, source: false },
        { kind: 'short names', lead: SHORT, source: true },
    ])('at 390px, with the first names in $kind and Source shown: $source', ({ lead, source }) => {
        it.each([
            ['a mouse', false],
            ['touch', true],
        ])(
            'is no taller with 3, 4 or 16 people than with 2, by %s',
            async (_pointer, touch) => {
                const two = await layout(390, roster(lead, 2), { source, touch });
                for (const count of [3, 4, 16]) {
                    const crowd = await layout(390, roster(lead, count), { source, touch });
                    expect({ count, header: crowd.header }).toEqual({
                        count,
                        header: expect.toSatisfy((h: number) => h <= two.header, `<= ${two.header}px`),
                    });
                    expect(crowd.chips).toHaveLength(2);
                }
            },
            60_000,
        );
    });
});
