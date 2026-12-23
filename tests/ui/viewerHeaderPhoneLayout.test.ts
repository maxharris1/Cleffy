import { chromiumPath } from '#qa/chromium';
import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();

const SYNC_STATES = ['synced', 'syncing', 'offline', 'retrying', 'error', 'waiting'] as const;
const EXPORT_STATES = ['idle', 'exporting', 'downloading'] as const;

const TITLE_ROW = ['back', 'title', 'Share'];
const ACTION_ROW = ['sync', 'Full screen', 'History', 'Notes', 'Export'];
const CONTROLS = [...TITLE_ROW, ...ACTION_ROW];
const TOUCH = { size: 44, steps: 12 };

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
    unmeasured: string[];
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

const offscreen = ({ viewport, boxes }: Layout) =>
    boxes.filter((b) => b.left < 0 || b.right > viewport).map((b) => b.name);

const missed = ({ misses }: Layout) =>
    Object.entries(misses)
        .filter(([, m]) => m.length > 0)
        .map(([name]) => name);

const markHeader = (exporting: string) => {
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
    for (const chip of header.querySelectorAll('[aria-label$="collaborators viewing"] > button')) {
        controls[`chip ${chip.getAttribute('aria-label')}`] = chip;
    }
    header.setAttribute('data-measure-scope', '');
    for (const [name, el] of Object.entries(controls)) {
        el.setAttribute('data-measure', name);
    }
};

const measure = ({ size, steps }: { size: number; steps: number }): Layout => {
    const tappable = 'a[href], button, [role="button"]';
    const marked = [...document.querySelectorAll('[data-measure]')];
    const boxes = marked.map((el) => {
        const { left, right, top, bottom } = el.getBoundingClientRect();
        return { name: el.getAttribute('data-measure')!, left, right, top, bottom };
    });
    const unmeasured = [...document.querySelector('[data-measure-scope]')!.querySelectorAll(tappable)]
        .filter((el) => !el.closest('[data-measure]'))
        .map((el) => el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName);
    const misses: Record<string, string[]> = {};
    const reach = size / 2 - 0.5;
    for (const target of marked.filter((el) => el.matches(tappable))) {
        const name = target.getAttribute('data-measure')!;
        const { left, top, width, height } = target.getBoundingClientRect();
        const cx = left + width / 2;
        const cy = top + height / 2;
        const style = getComputedStyle(target);
        const radius = Math.min(parseFloat(style.borderTopLeftRadius) || 0, width / 2, height / 2);
        const roundedOff = (x: number, y: number) => {
            const ox = Math.max(left + radius - x, x - (left + width - radius), 0);
            const oy = Math.max(top + radius - y, y - (top + height - radius), 0);
            const inBox = x >= left && x <= left + width && y >= top && y <= top + height;
            return inBox && ox > 0 && oy > 0 && Math.hypot(ox, oy) > radius;
        };
        misses[name] = [];
        for (let i = 0; i < steps; i++) {
            for (let j = 0; j < steps; j++) {
                const dx = -reach + (2 * reach * i) / (steps - 1);
                const dy = -reach + (2 * reach * j) / (steps - 1);
                const x = cx + dx;
                const y = cy + dy;
                const hit = document.elementFromPoint(x, y);
                if ((!hit || !target.contains(hit)) && !roundedOff(x, y)) {
                    misses[name].push(
                        `(${dx.toFixed(0)}, ${dy.toFixed(0)}) -> ${hit?.getAttribute('data-measure') || hit?.textContent?.trim() || hit?.tagName || 'nothing'}`,
                    );
                }
            }
        }
    }
    return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        coarse: matchMedia('(pointer: coarse)').matches,
        boxes,
        misses,
        unmeasured,
    };
};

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
            await page.evaluate(markHeader, options.exporting ?? 'idle');
            return await page.evaluate(measure, TOUCH);
        } finally {
            await page.close();
        }
    };

    const expectContained = (result: Layout) => {
        expect(result.unmeasured).toEqual([]);
        expect(overlaps(result.boxes)).toEqual([]);
        expect(offscreen(result)).toEqual([]);
        expect(result.scrollWidth).toBeLessThanOrEqual(result.viewport);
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

    it.each([
        [1, 1],
        [3, 2],
    ])(
        'keeps every control and each of the %i people’s %i chips apart, on-screen and 44x44 to the touch at 390px',
        async (people, chips) => {
            const result = await layout(390, { people, touch: true });
            expect(result.boxes.map((b) => b.name).filter((name) => name.startsWith('chip '))).toHaveLength(chips);
            expect(result.boxes).toHaveLength(CONTROLS.length + chips);
            expectContained(result);
            expect(Object.fromEntries(missed(result).map((n) => [n, result.misses[n]]))).toEqual({});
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
            const result = await layout(width, { sync: 'error', exporting, touch: true });
            expect(result.coarse).toBe(true);
            expect(Object.keys(result.misses).sort()).toEqual(CONTROLS.filter((name) => name !== 'sync').sort());
            expect(Object.fromEntries(missed(result).map((n) => [n, result.misses[n]]))).toEqual({});
        },
        30_000,
    );

    it('catches a target smaller than 44px, an occluded one, an overlapping chip and a control it does not measure', async () => {
        const page = await browser!.newPage({ viewport: { width: 390, height: 300 }, hasTouch: true, isMobile: true });
        try {
            await page.setContent(`
                <style>
                    body { margin: 0; }
                    button, div.cover { position: absolute; box-sizing: border-box; margin: 0; border: 0; padding: 0; }
                </style>
                <header data-measure-scope>
                    <button data-measure="small" style="left: 10px; top: 10px; width: 40px; height: 40px">s</button>
                    <button data-measure="covered" style="left: 80px; top: 10px; width: 44px; height: 44px">c</button>
                    <div class="cover" style="left: 70px; top: 0; width: 64px; height: 64px; background: red"></div>
                    <button data-measure="roomy" style="left: 300px; top: 10px; width: 44px; height: 44px; border-radius: 10px">r</button>
                    <button data-measure="small round" style="left: 300px; top: 120px; width: 40px; height: 40px; border-radius: 10px">o</button>
                    <button data-measure="Notes" style="left: 190px; top: 46px; width: 44px; height: 44px">N</button>
                    <button data-measure="chip Riley" style="left: 190px; top: 46px; width: 44px; height: 44px">R</button>
                    <button style="left: 10px; top: 200px; width: 44px; height: 44px">stray</button>
                </header>
            `);
            const result = await page.evaluate(measure, TOUCH);
            expect(missed(result)).toEqual(['small', 'covered', 'small round', 'Notes']);
            expect(result.misses.covered).toHaveLength(TOUCH.steps * TOUCH.steps);
            expect(overlaps(result.boxes)).toEqual(['Notes overlaps chip Riley']);
            expect(result.unmeasured).toEqual(['stray']);
        } finally {
            await page.close();
        }
    });

    it('catches a control and a presence chip past the right edge of a 390px mobile viewport, and the page scrolling sideways', async () => {
        const page = await browser!.newPage({ viewport: { width: 390, height: 300 }, hasTouch: true, isMobile: true });
        try {
            await page.setContent(`<!doctype html>
                <html>
                <head>
                    <meta name="viewport" content="width=device-width">
                    <style>
                        body { margin: 0; }
                        button { position: absolute; box-sizing: border-box; margin: 0; border: 0; padding: 0; }
                    </style>
                </head>
                <body>
                    <header data-measure-scope>
                        <button data-measure="Share" style="left: 10px; top: 10px; width: 44px; height: 44px">S</button>
                        <button data-measure="Export" style="left: 360px; top: 10px; width: 44px; height: 44px">E</button>
                        <div aria-label="1 collaborators viewing">
                            <button aria-label="Riley" data-measure="chip Riley" style="left: 464px; top: 10px; width: 80px; height: 44px">R</button>
                        </div>
                    </header>
                </body>
                </html>
            `);
            const result = await page.evaluate(measure, TOUCH);
            expect(result.viewport).toBe(390);
            expect(offscreen(result)).toEqual(['Export', 'chip Riley']);
            expect(result.scrollWidth).toBeGreaterThan(result.viewport);
        } finally {
            await page.close();
        }
    });
});
