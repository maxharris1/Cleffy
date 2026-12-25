import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { build, preview, type PreviewServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ROOT = process.cwd();

const WIDE_CAPS = ['WILLIAM MAXWELL WILSON', 'CHRISTOPHER WILLIAMSON', 'CAMELOT QUINCY MAXWELL'];
const NARROW_LETTERS = ['Liliana Lillian Miller', 'Jillian Lillian Miller'];
const SHORT = ['Riley Park', 'Casey Chan'];
const ENSEMBLE = Array.from({ length: 16 }, (_, i) => `MAXWELL WILLIAMSON  ${String(i).padStart(2, '0')}`);

const roster = (lead: string[], count: number) => [...lead, ...ENSEMBLE].slice(0, count);

const TOUCH = { size: 44, steps: 12 };

interface LayoutOptions {
    height?: number;
    touch?: boolean;
    source?: boolean;
    optional?: boolean;
    readOnlySeat?: boolean;
    smartImport?: boolean;
    measureTouch?: boolean;
}

interface TouchTarget {
    name: string;
    width: number;
    height: number;
    misses: string[];
}

interface PlayAlongTarget {
    width: number;
    height: number;
    leftHit: boolean;
    rightHit: boolean;
    minWidth: string;
    label: string;
}

interface Layout {
    header: number;
    shareOnTitleRow: boolean;
    shareGapRight: number;
    shareOnFirstRow: boolean;
    navRows: number;
    actions: string[];
    chips: string[];
    viewOnlyBadge: boolean;
    importLabel: string | null;
    focusOrder: string[];
    touchTargets: TouchTarget[];
    playAlong: PlayAlongTarget | null;
}

const isPresenceControl = (name: string) => /collaborators|, on page/.test(name);

/**
 * The owner's viewer header laid out in a real Chromium with the app's CSS and
 * fonts, with people whose names are 22 characters long. The fixture is bundled
 * once: the cases load it about 200 times, each in a fresh browser context with
 * a cold cache, and a dev server would send every source module each time.
 * Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/viewerHeaderPresenceLayout.test.ts
 */
describe.skipIf(!CHROMIUM)('the owner’s viewer header with an ensemble present, in Chromium', () => {
    let browser: Browser | undefined;
    let server: PreviewServer | undefined;
    let outDir: string | undefined;

    beforeAll(async () => {
        outDir = await mkdtemp(join(tmpdir(), 'viewer-header-presence-'));
        await build({
            configFile: false,
            root: ROOT,
            publicDir: false,
            logLevel: 'error',
            plugins: [react(), tailwindcss()],
            resolve: { alias: { '@': resolve(ROOT, 'src') } },
            define: {
                'import.meta.env.VITE_SUPABASE_URL': JSON.stringify('http://127.0.0.1:1'),
                'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('anon'),
            },
            build: {
                outDir,
                emptyOutDir: true,
                rollupOptions: { input: resolve(ROOT, 'tests/ui/fixtures/viewerHeader.html') },
            },
        });
        server = await preview({
            configFile: false,
            root: ROOT,
            logLevel: 'error',
            build: { outDir },
            preview: { host: '127.0.0.1', port: 0 },
        });
        browser = await chromium.launch({ executablePath: CHROMIUM });
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
        await server?.close();
        if (outDir) await rm(outDir, { recursive: true, force: true });
    });

    const layout = async (width: number, names: string[], options: LayoutOptions = {}) => {
        const page = await browser!.newPage({
            viewport: { width, height: options.height ?? 900 },
            hasTouch: options.touch,
            isMobile: options.touch,
        });
        try {
            const query = new URLSearchParams({
                count: String(names.length),
                source: options.source ? '1' : '0',
                optional: options.optional ? '1' : '0',
            });
            if (options.readOnlySeat) {
                query.set('readOnlySeat', '1');
            }
            if (options.smartImport) {
                query.set('smartImport', '1');
            }
            names.forEach((name) => query.append('name', name));
            await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/viewerHeader.html?${query}`);
            await page.getByRole('button', { name: 'Share' }).waitFor();
            await page.evaluate(() => document.fonts.ready);
            return await page.evaluate(
                ({ measureTouch, touch }): Layout => {
                    const box = (el: Element) => el.getBoundingClientRect();
                    const controlName = (el: Element) => el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '';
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
                    const visibleControls = [...document.querySelectorAll('header a[href], header button')].filter(
                        (el) => {
                            const rect = box(el);
                            return rect.width > 0 && rect.height > 0;
                        },
                    );
                    const importButton = document.querySelector<HTMLButtonElement>(
                        'header button[aria-label="Import marks"]',
                    );
                    const touchTargets: TouchTarget[] = [];
                    if (measureTouch) {
                        const reach = touch.size / 2 - 0.5;
                        for (const target of visibleControls) {
                            const { left, top, width: w, height: h } = box(target);
                            const cx = left + w / 2;
                            const cy = top + h / 2;
                            const style = getComputedStyle(target);
                            const radius = Math.min(parseFloat(style.borderTopLeftRadius) || 0, w / 2, h / 2);
                            const roundedOff = (x: number, y: number) => {
                                const ox = Math.max(left + radius - x, x - (left + w - radius), 0);
                                const oy = Math.max(top + radius - y, y - (top + h - radius), 0);
                                const inBox = x >= left && x <= left + w && y >= top && y <= top + h;
                                return inBox && ox > 0 && oy > 0 && Math.hypot(ox, oy) > radius;
                            };
                            const misses: string[] = [];
                            for (let i = 0; i < touch.steps; i++) {
                                for (let j = 0; j < touch.steps; j++) {
                                    const dx = -reach + (2 * reach * i) / (touch.steps - 1);
                                    const dy = -reach + (2 * reach * j) / (touch.steps - 1);
                                    const x = cx + dx;
                                    const y = cy + dy;
                                    const hit = document.elementFromPoint(x, y);
                                    if ((!hit || !target.contains(hit)) && !roundedOff(x, y)) {
                                        misses.push(
                                            `(${dx.toFixed(0)}, ${dy.toFixed(0)}) -> ${hit?.getAttribute('aria-label') || hit?.textContent?.trim() || hit?.tagName || 'nothing'}`,
                                        );
                                    }
                                }
                            }
                            touchTargets.push({ name: controlName(target), width: w, height: h, misses });
                        }
                    }
                    const playAlongButton = document.querySelector<HTMLButtonElement>(
                        'header button[aria-label="Play-along"]',
                    );
                    const playAlong = (button: HTMLButtonElement): PlayAlongTarget => {
                        const rect = box(button);
                        const cx = rect.left + rect.width / 2;
                        const cy = rect.top + rect.height / 2;
                        const reach = touch.size / 2 - 0.5;
                        const hits = (x: number) => document.elementFromPoint(x, cy)?.closest('button') === button;
                        return {
                            width: rect.width,
                            height: rect.height,
                            leftHit: hits(cx - reach),
                            rightHit: hits(cx + reach),
                            minWidth: getComputedStyle(button).minWidth,
                            label: button.innerText.trim(),
                        };
                    };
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
                        viewOnlyBadge: [...document.querySelectorAll('header span')].some(
                            (el) => el.textContent?.trim() === 'view only' && box(el).width > 0,
                        ),
                        importLabel: importButton ? importButton.innerText.trim() : null,
                        focusOrder: visibleControls.map(controlName),
                        touchTargets,
                        playAlong: playAlongButton ? playAlong(playAlongButton) : null,
                    };
                },
                { measureTouch: Boolean(options.measureTouch), touch: TOUCH },
            );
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
            const { header, navRows, shareOnFirstRow, shareGapRight, actions } = await layout(1024, names, {
                source: true,
                optional: true,
                touch,
                height: 768,
            });
            expect({ header, navRows, shareOnFirstRow, shareGapRight }).toEqual({
                header: expect.toSatisfy((h: number) => h <= 110, '<= 110px'),
                navRows: expect.toSatisfy((rows: number) => rows <= 2, '<= 2 rows'),
                shareOnFirstRow: true,
                shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
            });
            const action = (name: string) => !isPresenceControl(name);
            expect(actions.filter(action)).toEqual(desktop.actions.filter(action));
            expect(actions).toEqual(expect.arrayContaining(['Play-along', 'Notes', 'Source', 'Export', 'Share']));
        },
        30_000,
    );

    it.each([
        [1024, false],
        [1024, true],
        [1279, false],
        [1279, true],
    ])(
        'gives the icon-only Play-along a 44x44 hit area at %ix768 with 16 people and Not syncing (touch: %s)',
        async (width, touch) => {
            const { playAlong } = await layout(width, roster(WIDE_CAPS, 16), {
                source: true,
                optional: true,
                touch,
                height: 768,
            });
            expect(playAlong).toMatchObject({
                width: expect.toSatisfy((w: number) => w >= 44, '>= 44px wide'),
                height: expect.toSatisfy((h: number) => h >= 44, '>= 44px tall'),
                leftHit: true,
                rightHit: true,
            });
        },
        30_000,
    );

    it.each([
        [639, null],
        [1280, 'Play-along'],
    ])(
        'leaves Play-along at its own width at %ipx',
        async (width, label) => {
            const { playAlong } = await layout(width, roster(WIDE_CAPS, 16), { source: true, optional: true });
            expect(playAlong).not.toBeNull();
            expect(playAlong?.minWidth).not.toBe('44px');
            if (label) {
                expect(playAlong?.label).toBe(label);
            }
        },
        30_000,
    );

    describe('crowded header with read-only Academy seat badge and Smart Import', () => {
        const crowded = {
            source: true,
            optional: true,
            readOnlySeat: true,
            smartImport: true,
            height: 768,
        };

        it.each([
            ['a mouse', false],
            ['touch', true],
        ])(
            'keeps the header at 1024x768 to at most two rows and 110px with every action, by %s',
            async (_pointer, touch) => {
                const names = roster(WIDE_CAPS, 16);
                const desktop = await layout(1440, names, { ...crowded, touch });
                const result = await layout(1024, names, { ...crowded, touch });
                expect({
                    header: result.header,
                    navRows: result.navRows,
                    shareOnFirstRow: result.shareOnFirstRow,
                    shareGapRight: result.shareGapRight,
                    viewOnlyBadge: result.viewOnlyBadge,
                }).toEqual({
                    header: expect.toSatisfy((h: number) => h <= 110, '<= 110px'),
                    navRows: expect.toSatisfy((rows: number) => rows <= 2, '<= 2 rows'),
                    shareOnFirstRow: true,
                    shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
                    viewOnlyBadge: true,
                });
                const action = (name: string) => !isPresenceControl(name);
                expect(result.actions.filter(action)).toEqual(desktop.actions.filter(action));
                expect(result.actions).toEqual(
                    expect.arrayContaining([
                        'Full screen',
                        'Import marks',
                        'History',
                        'Notes',
                        'Play-along',
                        'Source',
                        'Export',
                        'Share',
                    ]),
                );
            },
            30_000,
        );

        it.each([
            ['a mouse', false],
            ['touch', true],
        ])(
            'keeps Share at the right end of the first row from 768px to 1279px, by %s',
            async (_pointer, touch) => {
                const names = roster(WIDE_CAPS, 16);
                for (const width of [768, 834, 1023, 1024, 1180, 1279]) {
                    const { shareOnFirstRow, shareGapRight } = await layout(width, names, { ...crowded, touch });
                    expect({ width, shareOnFirstRow, shareGapRight }).toEqual({
                        width,
                        shareOnFirstRow: true,
                        shareGapRight: expect.toSatisfy((gap: number) => gap <= 24, 'at the right edge'),
                    });
                }
            },
            60_000,
        );

        it.each([1024, 1279])(
            'keeps header touch targets at least 44x44 with no hit-grid misses at %ix768',
            async (width) => {
                const { touchTargets } = await layout(width, roster(WIDE_CAPS, 16), {
                    ...crowded,
                    touch: true,
                    measureTouch: true,
                });
                expect(touchTargets.map((target) => target.name)).toEqual(
                    expect.arrayContaining([
                        'Back to library',
                        'Sonata in C — Allegro',
                        'Full screen',
                        'Import marks',
                        'History',
                        'Notes',
                        'Play-along',
                        'Source',
                        'Export',
                        'Share',
                    ]),
                );
                const failures = touchTargets.filter(
                    (target) =>
                        target.width < 44 ||
                        (!isPresenceControl(target.name) && target.height < 44) ||
                        target.misses.length > 0,
                );
                expect(failures).toEqual([]);
            },
            30_000,
        );

        it('uses the compact Import label only below 640px and between 1024px and 1279px while preserving keyboard order and accessible names', async () => {
            const names = roster(WIDE_CAPS, 16);
            const expectedLabels: Array<[number, string]> = [
                [390, 'Import'],
                [768, 'Import marks'],
                [1023, 'Import marks'],
                [1024, 'Import'],
                [1279, 'Import'],
                [1280, 'Import marks'],
                [1440, 'Import marks'],
            ];
            let baselineOrder: string[] | null = null;
            for (const [width, expectedLabel] of expectedLabels) {
                const { importLabel, focusOrder } = await layout(width, names, crowded);
                expect({ width, importLabel }).toEqual({ width, importLabel: expectedLabel });
                const order = focusOrder.filter((name) => !isPresenceControl(name));
                if (baselineOrder === null) {
                    baselineOrder = order;
                    expect(order).toContain('Import marks');
                } else {
                    expect({ width, order }).toEqual({ width, order: baselineOrder });
                }
            }
        }, 60_000);
    });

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
