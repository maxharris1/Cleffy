import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ROOT = process.cwd();

const SYNC_STATES = ['synced', 'syncing', 'offline', 'retrying', 'error', 'waiting'] as const;
const EXPORT_STATES = ['idle', 'exporting', 'downloading'] as const;

const TITLE_ROW = ['back', 'title', 'Share'];
const ACTION_ROW = ['sync', 'Full screen', 'History', 'Notes', 'Export'];
const TAPPABLE = ['back', 'title', 'Share', 'Full screen', 'History', 'Notes', 'Export'];

interface Box {
    name: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
}

interface Layout {
    viewport: number;
    scrollWidth: number;
    coarse: boolean;
    boxes: Box[];
    misses: Record<string, string[]>;
}

const rowsOf = (boxes: Box[]) => {
    const rows: Box[][] = [];
    for (const box of [...boxes].sort((a, b) => a.top + a.bottom - (b.top + b.bottom))) {
        const row = rows.find((r) => r.some((other) => box.top < other.bottom && box.bottom > other.top));
        if (row) {
            row.push(box);
        } else {
            rows.push([box]);
        }
    }
    return rows.map((row) => row.sort((a, b) => a.left - b.left).map((box) => box.name));
};

const overlaps = (boxes: Box[]) =>
    boxes.flatMap((a, i) =>
        boxes
            .slice(i + 1)
            .filter(
                (b) =>
                    a.left < b.right - 0.5 &&
                    b.left < a.right - 0.5 &&
                    a.top < b.bottom - 0.5 &&
                    b.top < a.bottom - 0.5,
            )
            .map((b) => `${a.name} overlaps ${b.name}`),
    );

/**
 * The owner's viewer header on a phone, alone on the score, laid out in a real
 * Chromium with the app's CSS and fonts. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/viewerHeaderPhoneLayout.test.ts
 */
describe.skipIf(!CHROMIUM)('the owner’s viewer header on a phone, in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: false,
            root: ROOT,
            cacheDir: resolve(ROOT, 'node_modules/.vite-viewer-header-phone'),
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
        options: { sync?: string; exporting?: string; touch?: boolean; people?: number } = {},
    ) => {
        const page = await browser!.newPage({
            viewport: { width, height: 844 },
            hasTouch: options.touch,
            isMobile: options.touch,
        });
        try {
            const query = new URLSearchParams({
                count: String(options.people ?? 0),
                source: '0',
                sync: options.sync ?? 'synced',
            });
            await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/viewerHeader.html?${query}`);
            await page.getByRole('button', { name: 'Share' }).waitFor();
            await page.evaluate(() => document.fonts.ready);
            return await page.evaluate(
                ({ exporting, tappable }): Layout => {
                    const header = document.querySelector('header')!;
                    const buttons = [...header.querySelectorAll('button')];
                    const exportButton = buttons.find((b) => b.title.startsWith('Export'))!;
                    if (exporting !== 'idle') {
                        const labels = [...exportButton.querySelectorAll('.swap-label > *')];
                        labels.forEach((label) => label.removeAttribute('data-swap-active'));
                        labels[exporting === 'exporting' ? 1 : 2]!.setAttribute('data-swap-active', 'true');
                    }
                    const controls: Record<string, Element> = {
                        back: header.querySelector('a[aria-label="Back to library"]')!,
                        title: header.querySelector('button[aria-expanded]')!,
                        Share: buttons.find((b) => b.textContent === 'Share')!,
                        sync: header.querySelector('[data-sync-dot]')!.parentElement!.parentElement!,
                        'Full screen': header.querySelector('button[aria-label="Full screen"]')!,
                        History: buttons.find((b) => b.textContent?.trim() === 'History')!,
                        Notes: buttons.find((b) => b.textContent === 'Notes')!,
                        Export: exportButton,
                    };
                    const boxes = Object.entries(controls).map(([name, el]) => {
                        const { left, right, top, bottom } = el.getBoundingClientRect();
                        return { name, left, right, top, bottom };
                    });
                    const misses: Record<string, string[]> = {};
                    const size = 44;
                    const steps = 8;
                    for (const name of tappable) {
                        const target = controls[name]!;
                        const { left, top, width, height } = target.getBoundingClientRect();
                        const cx = left + width / 2;
                        const cy = top + height / 2;
                        misses[name] = [];
                        for (let i = 0; i < steps; i++) {
                            for (let j = 0; j < steps; j++) {
                                const x = cx - size / 2 + ((i + 0.5) * size) / steps;
                                const y = cy - size / 2 + ((j + 0.5) * size) / steps;
                                const inBox = x >= left && x <= left + width && y >= top && y <= top + height;
                                const hit = document.elementFromPoint(x, y);
                                if (!inBox && (!hit || !target.contains(hit))) {
                                    misses[name].push(
                                        `(${(x - cx).toFixed(0)}, ${(y - cy).toFixed(0)}) -> ${hit?.textContent?.trim() || hit?.tagName || 'nothing'}`,
                                    );
                                }
                            }
                        }
                    }
                    return {
                        viewport: innerWidth,
                        scrollWidth: document.documentElement.scrollWidth,
                        coarse: matchMedia('(pointer: coarse)').matches,
                        boxes,
                        misses,
                    };
                },
                { exporting: options.exporting ?? 'idle', tappable: TAPPABLE },
            );
        } finally {
            await page.close();
        }
    };

    const expectContained = ({ viewport, scrollWidth, boxes }: Layout) => {
        expect(overlaps(boxes)).toEqual([]);
        expect(boxes.filter((b) => b.left < 0 || b.right > viewport).map((b) => b.name)).toEqual([]);
        expect(scrollWidth).toBeLessThanOrEqual(viewport);
    };

    describe.each([
        ['a mouse', false],
        ['touch', true],
    ])('at 390px, by %s', (_pointer, touch) => {
        it.each(SYNC_STATES)(
            'takes two rows while %s: back, title and Share, then the sync status, Full screen, History, Notes and Export',
            async (sync) => {
                const result = await layout(390, { sync, touch });
                expect(rowsOf(result.boxes)).toEqual([TITLE_ROW, ACTION_ROW]);
                expectContained(result);
            },
            30_000,
        );

        it.each(EXPORT_STATES)(
            'keeps every control apart and on-screen with Export %s',
            async (exporting) => {
                const result = await layout(390, { sync: 'retrying', exporting, touch });
                expect(rowsOf(result.boxes)[0]).toEqual(TITLE_ROW);
                expectContained(result);
            },
            30_000,
        );
    });

    it.each(SYNC_STATES)(
        'keeps every control apart and on-screen at 320px while %s',
        async (sync) => {
            for (const exporting of EXPORT_STATES) {
                expectContained(await layout(320, { sync, exporting, touch: true }));
            }
        },
        30_000,
    );

    it.each([1, 3])(
        'keeps every control apart and on-screen at 390px with %i people present',
        async (people) => {
            expectContained(await layout(390, { people, touch: true }));
        },
        30_000,
    );

    it.each([
        [390, 'idle'],
        [390, 'downloading'],
        [320, 'idle'],
        [320, 'downloading'],
    ] as const)(
        'gives every control at %ipx a 44x44 touch target of its own, with Export %s',
        async (width, exporting) => {
            const { coarse, misses } = await layout(width, { sync: 'error', exporting, touch: true });
            expect(coarse).toBe(true);
            expect(Object.entries(misses).filter(([, m]) => m.length > 0)).toEqual([]);
        },
        30_000,
    );
});
