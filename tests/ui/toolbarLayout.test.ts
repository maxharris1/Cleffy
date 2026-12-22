import { chromiumPath } from '#qa/chromium';
import { resolve } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();

const TOOLS = ['Pen', 'Highlighter', 'Eraser', 'Text note'] as const;

const VIEWPORTS: ReadonlyArray<[string, { width: number; height: number }, boolean]> = [
    ['a 390 px phone', { width: 390, height: 800 }, true],
    ['a 1024 px coarse-pointer tablet', { width: 1024, height: 768 }, true],
    ['a 1280 px desktop', { width: 1280, height: 800 }, false],
    ['a 1440 px desktop', { width: 1440, height: 900 }, false],
];

const LANDMARKS = ['Undo', 'Redo', 'Color #1f2937', 'Color #9333ea'];

describe.skipIf(!CHROMIUM)('the Toolbar layout in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: false,
            root: ROOT,
            cacheDir: resolve(ROOT, 'node_modules/.vite-toolbar-layout'),
            logLevel: 'error',
            plugins: [react(), tailwindcss()],
            resolve: { alias: { '@': resolve(ROOT, 'src') } },
            server: { host: '127.0.0.1', port: 0, hmr: false },
        });
        await server.listen();
        browser = await chromium.launch({ executablePath: CHROMIUM });
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
        await server?.close();
    });

    const open = async (viewport: { width: number; height: number }, coarse: boolean, fontSize = 16) => {
        const context = await browser!.newContext({ viewport, hasTouch: coarse });
        const page = await context.newPage();
        if (fontSize !== 16) {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Page.setFontSizes', { fontSizes: { standard: fontSize, fixed: fontSize } });
        }
        await page.goto(`${server!.resolvedUrls!.local[0]}tests/ui/fixtures/toolbarFirstTouch.html`);
        await page.getByRole('button', { name: 'Undo', exact: true }).waitFor();
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(coarse);
        expect(await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(
            fontSize,
        );
        if (coarse) {
            await page.getByRole('button', { name: 'Finger draws', exact: true }).click();
        }
        return page;
    };

    const layout = (page: Page) =>
        page.evaluate((names) => {
            const box = (el: Element) => {
                const r = el.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height };
            };
            const control = (name: string) =>
                document.querySelector(`button[aria-label="${name}"]`) as HTMLElement | null;
            const row = control('Undo')!.parentElement!;
            return {
                row: box(row),
                ...Object.fromEntries(
                    names.map((name) => {
                        const el = control(name);
                        return [name, el && el.offsetParent ? box(el) : null];
                    }),
                ),
            };
        }, LANDMARKS);

    const holdPen = async (page: Page) => {
        const pen = page.getByRole('button', { name: 'Pen', exact: true });
        if ((await pen.getAttribute('aria-pressed')) !== 'true') {
            await pen.click();
        }
        await expect.poll(() => pen.getAttribute('aria-pressed')).toBe('true');
    };

    const centre = async (page: Page, name: string) => {
        const box = (await page.getByRole('button', { name, exact: true }).boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };

    it.each(TOOLS)(
        'gives the %s in hand #4338ca text on #e9e8fb',
        async (tool) => {
            const page = await open({ width: 1440, height: 900 }, false);
            try {
                const button = page.getByRole('button', { name: tool, exact: true });
                if ((await button.getAttribute('aria-pressed')) !== 'true') {
                    await button.click();
                }
                await expect.poll(() => button.getAttribute('aria-pressed')).toBe('true');
                const style = await button.evaluate((el) => {
                    const s = getComputedStyle(el);
                    return { color: s.color, background: s.backgroundColor };
                });
                expect(style).toEqual({ color: 'rgb(67, 56, 202)', background: 'rgb(233, 232, 251)' });
            } finally {
                await page.context().close();
            }
        },
        20_000,
    );

    describe.each(VIEWPORTS)('on %s', (_, viewport, coarse) => {
        it.each(TOOLS)(
            'keeps the row and every control in place as the %s is picked up and put down',
            async (tool) => {
                const page = await open(viewport, coarse);
                try {
                    const button = page.getByRole('button', { name: tool, exact: true });
                    const before = await layout(page);
                    const pressed = await button.getAttribute('aria-pressed');
                    await button.click();
                    await expect.poll(() => button.getAttribute('aria-pressed')).not.toBe(pressed);
                    const after = await layout(page);
                    await button.click();
                    await expect.poll(() => button.getAttribute('aria-pressed')).toBe(pressed);
                    expect(after).toEqual(before);
                    expect(await layout(page)).toEqual(before);
                } finally {
                    await page.context().close();
                }
            },
            20_000,
        );
    });

    describe('on a 1024 px coarse-pointer tablet', () => {
        it('gives every inline swatch and size dot a 44 px target no neighbour overlaps', async () => {
            const page = await open({ width: 1024, height: 768 }, true);
            try {
                await holdPen(page);
                const overlaps = await page.evaluate(() => {
                    const buttons = Array.from(
                        document.querySelectorAll<HTMLButtonElement>(
                            'button[aria-label^="Color #"], button[aria-label^="Pen size "]',
                        ),
                    ).filter((b) => b.offsetParent);
                    const misses: string[] = [];
                    for (const button of buttons) {
                        const r = button.getBoundingClientRect();
                        const cx = r.x + r.width / 2;
                        const cy = r.y + r.height / 2;
                        for (let dx = -21; dx <= 21; dx += 3) {
                            for (let dy = -21; dy <= 21; dy += 3) {
                                const hit = document.elementFromPoint(cx + dx, cy + dy)?.closest('button') ?? null;
                                const onAxis = dx === 0 || dy === 0;
                                if (onAxis ? hit !== button : hit !== null && hit !== button) {
                                    misses.push(
                                        `${button.getAttribute('aria-label')} at (${dx},${dy}) hit ${hit?.getAttribute('aria-label') ?? 'nothing'}`,
                                    );
                                }
                            }
                        }
                    }
                    return { count: buttons.length, misses };
                });
                expect(overlaps.count).toBe(10);
                expect(overlaps.misses).toEqual([]);
            } finally {
                await page.context().close();
            }
        }, 20_000);

        it('selects the swatch a tap lands on, just off its centre', async () => {
            const page = await open({ width: 1024, height: 768 }, true);
            try {
                await holdPen(page);
                await page.getByRole('button', { name: 'Color #9333ea', exact: true }).click();
                const black = await centre(page, 'Color #1f2937');
                await page.touchscreen.tap(black.x + 19, black.y);
                await expect
                    .poll(() =>
                        page.getByRole('button', { name: 'Color #1f2937', exact: true }).getAttribute('aria-pressed'),
                    )
                    .toBe('true');
            } finally {
                await page.context().close();
            }
        }, 20_000);
    });

    describe.each([12, 14, 16])('at a %i px browser default font size', (fontSize) => {
        const targets = (page: Page, selector: string) =>
            page.evaluate((selector) => {
                const hitHeight = (el: Element) =>
                    Math.max(
                        el.getBoundingClientRect().height,
                        ...(['::before', '::after'] as const).map((pseudo) => {
                            const s = getComputedStyle(el, pseudo);
                            return s.content === 'none' ? 0 : parseFloat(s.height) || 0;
                        }),
                    );
                const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).filter(
                    (b) => b.offsetParent,
                );
                const small: string[] = [];
                const misses: string[] = [];
                for (const button of buttons) {
                    const name = button.getAttribute('aria-label') ?? button.textContent ?? '';
                    button.scrollIntoView({ block: 'nearest', inline: 'center' });
                    const r = button.getBoundingClientRect();
                    const size = { width: r.width, height: hitHeight(button) };
                    if (size.width < 44 - 0.01 || size.height < 44 - 0.01) {
                        small.push(`${name} is ${size.width} x ${size.height}`);
                    }
                    const cx = r.x + r.width / 2;
                    const cy = r.y + r.height / 2;
                    const offsets = [-21.5, -21, -18, -15, -12, -9, -6, -3, 0, 3, 6, 9, 12, 15, 18, 21, 21.5];
                    for (const dx of offsets) {
                        for (const dy of offsets) {
                            const hit = document.elementFromPoint(cx + dx, cy + dy)?.closest('button') ?? null;
                            const onAxis = dx === 0 || dy === 0;
                            if (onAxis ? hit !== button : hit !== null && hit !== button) {
                                misses.push(
                                    `${name} at (${dx},${dy}) hit ${hit?.getAttribute('aria-label') ?? 'nothing'}`,
                                );
                            }
                        }
                    }
                }
                return { names: buttons.map((b) => b.getAttribute('aria-label')), small, misses };
            }, selector);

        const ROW = '[data-ui-overlay] button:not([data-toolbar-popup] button)';
        const POPOVER = '[data-toolbar-popup] button';

        describe.each([
            ['a 320 px phone', { width: 320, height: 844 }],
            ['a 390 px phone', { width: 390, height: 800 }],
            ['a 1024 px coarse-pointer tablet', { width: 1024, height: 800 }],
        ])('on %s', (_, viewport) => {
            it('gives every toolbar control a 44 px touch target no neighbour overlaps', async () => {
                const page = await open(viewport, true, fontSize);
                try {
                    await holdPen(page);
                    const row = await targets(page, ROW);
                    expect(row.names).toEqual(
                        expect.arrayContaining(['Finger scrolls', 'Finger draws', ...TOOLS, 'Undo', 'Redo']),
                    );
                    expect(row.small).toEqual([]);
                    expect(row.misses).toEqual([]);
                    const style = page.locator('button[aria-controls], button[aria-expanded]');
                    if (await style.isVisible()) {
                        await style.click();
                        await page
                            .locator('[data-toolbar-popup]')
                            .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
                        const popover = await targets(page, POPOVER);
                        expect(popover.names).toEqual(
                            expect.arrayContaining(['Color #1f2937', 'Color #9333ea', 'Pen size Medium']),
                        );
                        expect(popover.small).toEqual([]);
                        expect(popover.misses).toEqual([]);
                    } else {
                        expect(row.names).toEqual(expect.arrayContaining(['Color #1f2937', 'Pen size Medium']));
                    }
                } finally {
                    await page.context().close();
                }
            }, 30_000);
        });

        it.each([
            ['right of', 21, 0],
            ['below', 0, 21],
        ])(
            'on a 1024 px coarse-pointer tablet, selects black on a tap 21 px %s its centre',
            async (_, dx, dy) => {
                const page = await open({ width: 1024, height: 800 }, true, fontSize);
                try {
                    await holdPen(page);
                    await page.getByRole('button', { name: 'Color #9333ea', exact: true }).click();
                    const black = await centre(page, 'Color #1f2937');
                    await page.touchscreen.tap(black.x + dx, black.y + dy);
                    await expect
                        .poll(() =>
                            page
                                .getByRole('button', { name: 'Color #1f2937', exact: true })
                                .getAttribute('aria-pressed'),
                        )
                        .toBe('true');
                } finally {
                    await page.context().close();
                }
            },
            20_000,
        );

        it.each([
            ['right of', 21, 0],
            ['below', 0, 21],
            ['left of', -21, 0],
            ['above', 0, -21],
        ])(
            'on a 320 px phone, selects black in the style popover on a tap 21 px %s its centre',
            async (_, dx, dy) => {
                const page = await open({ width: 320, height: 844 }, true, fontSize);
                try {
                    await holdPen(page);
                    await page.locator('button[aria-expanded]').click();
                    const popover = page.locator('[data-toolbar-popup]');
                    await popover.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
                    await popover.getByRole('button', { name: 'Color #dc2626', exact: true }).click();
                    const black = popover.getByRole('button', { name: 'Color #1f2937', exact: true });
                    await expect.poll(() => black.getAttribute('aria-pressed')).toBe('false');
                    const box = (await black.boundingBox())!;
                    await page.touchscreen.tap(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
                    await expect.poll(() => black.getAttribute('aria-pressed')).toBe('true');
                } finally {
                    await page.context().close();
                }
            },
            20_000,
        );

        it.each([
            ['a 320 px phone', { width: 320, height: 844 }],
            ['a 390 px phone', { width: 390, height: 800 }],
        ])(
            'on %s, fades each clipped edge of the row by 24 px as it scrolls',
            async (_, viewport) => {
                const page = await open(viewport, true, fontSize);
                try {
                    await holdPen(page);
                    const fadesAt = (position: 'start' | 'middle' | 'end') =>
                        page.evaluate(async (position) => {
                            const row = document.querySelector('button[aria-label="Undo"]')!.parentElement!;
                            const max = row.scrollWidth - row.clientWidth;
                            row.scrollLeft = position === 'start' ? 0 : position === 'end' ? max : max / 2;
                            row.dispatchEvent(new Event('scroll'));
                            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
                            return {
                                overflows: max > 0,
                                fades: Array.from(document.querySelectorAll<HTMLElement>('[data-scroll-fade]')).map(
                                    (fade) => ({
                                        edge: fade.dataset.scrollFade,
                                        width: fade.getBoundingClientRect().width,
                                        pointerEvents: getComputedStyle(fade).pointerEvents,
                                    }),
                                ),
                            };
                        }, position);
                    const expected = {
                        start: ['end'],
                        middle: ['start', 'end'],
                        end: ['start'],
                    } as const;
                    for (const position of ['start', 'middle', 'end'] as const) {
                        const { overflows, fades } = await fadesAt(position);
                        expect(overflows).toBe(true);
                        expect(fades).toEqual(
                            expected[position].map((edge) => ({ edge, width: 24, pointerEvents: 'none' })),
                        );
                    }
                } finally {
                    await page.context().close();
                }
            },
            20_000,
        );
    });
});
