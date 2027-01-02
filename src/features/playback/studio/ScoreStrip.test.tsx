import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { RenderingCancelledException, type PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { ScoreStrip, type ScoreStripProps } from '@/features/playback/studio/ScoreStrip';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import { PdfContext, type PdfContextValue } from '@/features/viewer/pdf/pdfContext';
import type { ScoreData } from '@/types/scoreData';

const PAGE = { width: 600, height: 800 };
const WIDE_PAGE = { width: 600, height: 166 };
const WIDE_BOX = { width: 1200, height: 900 };
const HIGH_DENSITY_BOX = { width: 1728, height: 500 };
const SHORT_BOX = { width: 1200, height: 230 };
const PHONE_BOX = { width: 366, height: 540 };
const LOW_BOX = { width: 366, height: 300 };
const MAX_PREPARED_PIXELS = 3_145_728;

let box = WIDE_BOX;
const disconnect = vi.fn();
const pageDrawnOn = new WeakMap<HTMLCanvasElement, { doc: PDFDocumentProxy; pageNumber: number }>();
const bitmapOn = (canvas: HTMLCanvasElement) => (canvas.width > 0 ? pageDrawnOn.get(canvas) : undefined);
const pixelsOn = (canvas: HTMLCanvasElement) => bitmapOn(canvas)?.pageNumber;
const drawImage = vi.fn((target: HTMLCanvasElement, source: HTMLCanvasElement) => {
    const bitmap = bitmapOn(source);
    if (bitmap === undefined) {
        pageDrawnOn.delete(target);
    } else {
        pageDrawnOn.set(target, bitmap);
    }
    return { page: bitmap?.pageNumber, width: source.width };
});
const paints = () => drawImage.mock.results.map(({ value }) => value);
let resize: (size: typeof box) => Promise<void>;

class FakeResizeObserver {
    constructor(private readonly notify: ResizeObserverCallback) {}
    observe() {
        resize = (size) => {
            box = size;
            return act(async () => this.report());
        };
        this.report();
    }
    private report() {
        this.notify([{ contentRect: box } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect = disconnect;
}

interface Raster {
    pageNumber: number;
    canvas: HTMLCanvasElement;
    cancel: ReturnType<typeof vi.fn>;
    finish: () => Promise<void>;
    fail: (error: Error) => Promise<void>;
}

const fakePdf = (realHeights: Record<number, number> = {}, page = PAGE) => {
    const rasters: Raster[] = [];
    const doc: PDFDocumentProxy = {
        getPage: async (pageNumber: number) => ({
            getViewport: ({ scale }: { scale: number }) => ({
                width: page.width * scale,
                height: (realHeights[pageNumber] ?? page.height) * scale,
            }),
            render: ({ canvas }: { canvas: HTMLCanvasElement }) => {
                const { promise, resolve, reject } = Promise.withResolvers<void>();
                rasters.push({
                    pageNumber,
                    canvas,
                    cancel: vi.fn(() => reject(new RenderingCancelledException('cancelled', 0))),
                    finish: () =>
                        act(async () => {
                            pageDrawnOn.set(canvas, { doc, pageNumber });
                            resolve();
                        }),
                    fail: (error) => act(async () => reject(error)),
                });
                return { promise, cancel: rasters.at(-1)!.cancel };
            },
        }),
    } as unknown as PDFDocumentProxy;
    const value: PdfContextValue = { doc, pageSizes: [page, page, page], status: 'ready', error: null };
    return { rasters, value };
};

const at = (tick: number, score: ScoreData = tinyScore) => ({ score, snapshot: studioSnapshotAt(score, tick, 960) });

const mount = async (pdf: PdfContextValue, props: ScoreStripProps, { reactStrictMode = false } = {}) => {
    const strip = (next: ScoreStripProps, value = pdf) => (
        <PdfContext.Provider value={value}>
            <ScoreStrip {...next} />
        </PdfContext.Provider>
    );
    const view = render(strip(props), { reactStrictMode });
    await act(async () => undefined);
    const find = (selector: string) => view.container.querySelector<HTMLElement>(selector);
    return {
        ...view,
        find,
        showNow: (next: ScoreStripProps, value?: PdfContextValue) => view.rerender(strip(next, value)),
        show: (next: ScoreStripProps, value?: PdfContextValue) => act(async () => view.rerender(strip(next, value))),
        canvas: () => view.container.querySelector<HTMLCanvasElement>('canvas')!,
        sheet: () => view.container.querySelector('canvas')!.parentElement!,
    };
};

const percent = (element: HTMLElement | null, side: 'left' | 'top' | 'width' | 'height') => {
    expect(element?.style[side]).toMatch(/%$/);
    return parseFloat(element!.style[side]) / 100;
};

const shiftOf = (sheet: HTMLElement) => parseFloat(/translateY\((.+)%\)/.exec(sheet.style.transform)![1]!) / 100;

const unanchored: ScoreData = {
    ...tinyScore,
    measures: tinyScore.measures.map((measure) => ({ ...measure, page: -1, sys: -1 })),
};

const repeatsToPage1: ScoreData = {
    ...tinyScore,
    totalTicks: 14400,
    measures: [...tinyScore.measures, { ...tinyScore.measures[0]!, tick: 13920, srcIndex: 0 }],
};

const skipsPage2: ScoreData = {
    ...tinyScore,
    measures: tinyScore.measures.map((measure) => (measure.page === 1 ? { ...measure, page: 2 } : measure)),
    systems: tinyScore.systems.map((system) => (system.page === 1 ? { ...system, page: 2 } : system)),
};

const threePages: ScoreData = {
    ...tinyScore,
    totalTicks: 15360,
    measures: [...tinyScore.measures, { ...tinyScore.measures[5]!, n: 9, tick: 13920, page: 2, sys: 4 }],
    systems: [...tinyScore.systems, { page: 2, y0: 0.1, y1: 0.28 }],
};

const onOnePage = (...extents: [number, number][]): ScoreData => ({
    ...tinyScore,
    totalTicks: extents.length * 1920,
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    systems: extents.map(([y0, y1]) => ({ page: 0, y0, y1 })),
    measures: extents.map((_, i) => ({
        n: i + 1,
        tick: i * 1920,
        dTicks: 1920,
        page: 0,
        sys: i,
        x0: 0.1,
        x1: 0.9,
        sl: [{ x: 0.15, t: 0 }],
    })),
    notes: [],
});

const fiveLines = onOnePage([0.015, 0.12], [0.235, 0.29], [0.302, 0.352], [0.422, 0.55], [0.697, 0.914]);

const size = ({ width, height }: HTMLCanvasElement): [number, number] => [width, height];

beforeEach(() => {
    box = WIDE_BOX;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
        return { drawImage: (source: HTMLCanvasElement) => drawImage(this, source) } as never;
    });
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    disconnect.mockClear();
    drawImage.mockClear();
});

describe('ScoreStrip', () => {
    it('turns from page 1 to page 2 on the shared document and marks the measure there', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        await rasters[0]!.finish();
        expect(view.canvas().dataset.stripPage).toBe('0');
        expect(view.canvas().width).toBe(1200);
        expect(view.canvas()).toBeVisible();

        await view.show(at(8160 + 720));
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2]);
        expect(view.canvas().dataset.stripPage).toBe('1');
        expect(view.canvas()).not.toBeVisible();
        await rasters[1]!.finish();
        expect(view.canvas()).toBeVisible();

        const playhead = view.find('[data-strip-playhead]');
        expect(percent(playhead, 'left')).toBeCloseTo(0.29);
        expect(percent(playhead, 'top')).toBeCloseTo(0.1);
        expect(percent(playhead, 'height')).toBeCloseTo(0.18);
        const highlight = view.find('[data-strip-highlight]');
        expect(percent(highlight, 'left')).toBeCloseTo(0.08);
        expect(percent(highlight, 'width')).toBeCloseTo(0.42);
        expect(percent(highlight, 'top')).toBeCloseTo(0.1);
        expect(percent(highlight, 'height')).toBeCloseTo(0.18);
    });

    it.each([
        ['wide', WIDE_BOX, 1200],
        ['short', SHORT_BOX, 750],
    ])('fits the whole system inside a %s box', async (_name, size, pageWidth) => {
        box = size;
        const view = await mount(fakePdf().value, at(4320));
        const frame = view.sheet().parentElement!;
        expect(parseFloat(frame.style.width)).toBeCloseTo(pageWidth);
        expect(parseFloat(frame.style.height)).toBeLessThanOrEqual(size.height + 0.01);

        const pageHeight = parseFloat(view.sheet().style.height);
        const shift = shiftOf(view.sheet());
        expect((0.4 + shift) * pageHeight).toBeGreaterThanOrEqual(0);
        expect((0.58 + shift) * pageHeight).toBeLessThanOrEqual(parseFloat(frame.style.height));
    });

    it('moves between systems of unequal height on one page without drawing the page again', async () => {
        box = SHORT_BOX;
        const uneven: ScoreData = {
            ...tinyScore,
            systems: tinyScore.systems.map((system, i) => (i === 1 ? { ...system, y1: 0.7 } : system)),
        };
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0, uneven));
        await rasters[0]!.finish();
        const before = view.sheet().style.transform;
        await view.show(at(4320, uneven));
        expect(view.sheet().style.transform).not.toBe(before);
        expect(rasters).toHaveLength(1);
    });

    it('draws no playhead or highlight without a page anchor', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(8160, unanchored));
        await rasters[0]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(view.canvas().dataset.stripPage).toBe('0');
        expect(view.find('[data-strip-playhead]')).toBeNull();
        expect(view.find('[data-strip-highlight]')).toBeNull();
    });

    it('holds the last anchored system through a bar with no anchor', async () => {
        const gap: ScoreData = {
            ...tinyScore,
            measures: tinyScore.measures.map((measure, i) => (i === 6 ? { ...measure, page: -1, sys: -1 } : measure)),
        };
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(8160, gap));
        await rasters[0]!.finish();
        await view.show(at(9600, gap));
        expect(view.canvas().dataset.stripPage).toBe('1');
        expect(view.find('[data-strip-playhead]')).toBeNull();
        expect(view.find('[data-strip-highlight]')).toBeNull();
        expect(rasters).toHaveLength(1);
    });

    it('brackets only the looped bars printed on the page shown', async () => {
        const view = await mount(fakePdf().value, { ...at(6240), loopRange: { a: 4, b: 5 } });
        const bars = view.container.querySelectorAll<HTMLElement>('[data-strip-loop]');
        expect([...bars].map((bar) => bar.dataset.stripLoop)).toEqual(['4']);
    });

    it('seeks to the tapped bar, on the pass being played', async () => {
        const repeated: ScoreData = {
            ...tinyScore,
            totalTicks: 15360,
            measures: [...tinyScore.measures, { ...tinyScore.measures[8]!, tick: 13920, srcIndex: 8 }],
        };
        const onSeek = vi.fn();
        const tap = (view: Awaited<ReturnType<typeof mount>>, nx: number, ny: number) => {
            vi.spyOn(view.sheet(), 'getBoundingClientRect').mockReturnValue(new DOMRect(10, -400, 1200, 1600));
            fireEvent.click(view.canvas(), { clientX: 10 + nx * 1200, clientY: -400 + ny * 1600 });
        };
        const view = await mount(fakePdf().value, { ...at(12480, repeated), onSeek });
        tap(view, 0.3, 0.5);
        tap(view, 0.7, 0.5);
        await view.show({ ...at(13440, repeated), onSeek });
        tap(view, 0.7, 0.5);
        await view.show({ ...at(14000, repeated), onSeek });
        tap(view, 0.7, 0.5);
        tap(view, 0.7, 0.35);
        expect(onSeek.mock.calls).toEqual([[11040], [12480], [12480], [13920]]);

        await view.show({ ...at(0, unanchored), onSeek });
        tap(view, 0.3, 0.2);
        expect(onSeek).toHaveBeenCalledTimes(4);
    });

    describe.each([
        ['narrow', PHONE_BOX, 366],
        ['wide', WIDE_BOX, 1200],
    ])('on a %s sheet', (_name, size, width) => {
        it.each([
            ['right', 4320, [0.17], [0.5], [4320, 6240, 6240]],
            ['left', 6240, [0.17, 0.5], [0.6], [4320, 4320, 6240]],
        ])(
            'seeks a tap on a shared barline to the %s bar when only it prints a note there',
            async (_side, tick, leftColumns, rightColumns, seeks) => {
                box = size;
                const columns = new Map([
                    [3, leftColumns],
                    [4, rightColumns],
                ]);
                const score: ScoreData = {
                    ...tinyScore,
                    measures: tinyScore.measures.map((measure, i) => ({
                        ...measure,
                        sl: columns.get(i)?.map((x, slot) => ({ t: slot * 480, x })),
                    })),
                };
                const onSeek = vi.fn();
                const view = await mount(fakePdf().value, { ...at(tick, score), onSeek });
                const height = (width * PAGE.height) / PAGE.width;
                vi.spyOn(view.sheet(), 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 0, width, height));
                const barline = 16 + width / 2;
                for (const clientX of [barline - 1, barline, barline + 1]) {
                    fireEvent.click(view.canvas(), { clientX, clientY: 0.49 * height });
                }
                expect(onSeek.mock.calls.flat()).toEqual(seeks);
            },
        );
    });

    it('glides between systems but snaps on a page turn and under reduced motion', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        expect(view.sheet()).toHaveClass('transition-none');
        await rasters[0]!.finish();
        expect(view.sheet()).toHaveClass('transition-transform');
        await view.show({ ...at(0), reducedMotion: true });
        expect(view.sheet()).toHaveClass('transition-none');
        await view.show(at(8160));
        expect(view.sheet()).toHaveClass('transition-none');
        await rasters[1]!.finish();
        expect(view.sheet()).toHaveClass('transition-transform');

        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        await view.show(at(8200));
        expect(view.sheet()).toHaveClass('transition-none');
    });

    it('cancels a raster the next page replaces, without a warning', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        const stale = rasters[0]!;
        await view.show(at(8160));
        expect(stale.cancel).toHaveBeenCalledTimes(1);
        expect(stale.canvas.width).toBe(0);
        expect(drawImage).not.toHaveBeenCalled();
        await rasters[1]!.finish();
        expect(drawImage).toHaveBeenCalledTimes(1);
        expect(view.canvas()).toBeVisible();
        expect(warn).not.toHaveBeenCalled();
    });

    it('cancels the raster and frees every canvas when it unmounts', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        await rasters[0]!.finish();
        const firstPage = view.canvas();
        expect(firstPage.width).toBe(1200);
        await view.show(at(8160));
        const secondPage = view.canvas();
        view.unmount();
        await act(async () => undefined);
        expect(rasters[1]!.cancel).toHaveBeenCalledTimes(1);
        for (const freed of [firstPage, secondPage, ...rasters.map((raster) => raster.canvas)]) {
            expect([freed.width, freed.height]).toEqual([0, 0]);
        }
        expect(disconnect).toHaveBeenCalledTimes(1);
    });

    it('frees a canvas that only appeared once the document loaded', async () => {
        const { rasters, value } = fakePdf();
        const props = at(0);
        const strip = (pdf: PdfContextValue) => (
            <PdfContext.Provider value={pdf}>
                <ScoreStrip {...props} />
            </PdfContext.Provider>
        );
        const view = render(strip({ doc: null, pageSizes: [], status: 'loading', error: null }));
        await act(async () => view.rerender(strip(value)));
        await rasters[0]!.finish();
        const canvas = view.container.querySelector('canvas')!;
        expect(canvas.width).toBe(1200);
        view.unmount();
        expect([canvas.width, canvas.height]).toEqual([0, 0]);
    });

    it('says so when a page cannot be drawn', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        await rasters[0]!.fail(new Error('unreadable page'));
        expect(view.getByRole('alert')).toHaveTextContent("couldn't render");
    });

    describe.each([
        ['ordinary mode', false],
        ['StrictMode', true],
    ])('in %s', (_mode, reactStrictMode) => {
        const loopRange = { a: 3, b: 5 };

        it.each([
            ['forward', at(6240), at(8160), 1, 2],
            ['back through a repeat', at(12480, repeatsToPage1), at(13920, repeatsToPage1), 2, 1],
            ['past a skipped page', at(6240, skipsPage2), at(8160, skipsPage2), 1, 3],
            ['around a loop', { ...at(8160), loopRange }, { ...at(4320), loopRange }, 2, 1],
        ])('shows the prepared page at the first paint of a turn %s', async (_name, before, after, from, to) => {
            const { rasters, value } = fakePdf();
            const view = await mount(value, before, { reactStrictMode });
            await rasters[0]!.finish();
            await rasters[1]?.finish();
            expect(pixelsOn(view.canvas())).toBe(from);
            expect(view.canvas().dataset.stripPage).toBe(String(from - 1));
            const oldSheet = view.sheet();
            const oldCanvas = view.canvas();

            view.showNow(after);
            expect(view.canvas()).toBeVisible();
            expect(size(view.canvas())).toEqual([1200, 1600]);
            expect(pixelsOn(view.canvas())).toBe(to);
            expect(view.canvas().dataset.stripPage).toBe(String(to - 1));
            expect(view.sheet()).not.toBe(oldSheet);
            expect(size(oldCanvas)).toEqual([0, 0]);
            expect(rasters.map((raster) => raster.pageNumber)).toEqual([from, to]);
        });

        it('shows each prepared page at the first paint of a turn there and back', async () => {
            const { rasters, value } = fakePdf();
            const onPage1 = { ...at(6240), loopRange: { a: 4, b: 5 } };
            const onPage2 = { ...at(8160), loopRange: { a: 4, b: 5 } };
            const view = await mount(value, onPage1, { reactStrictMode });
            await rasters[0]!.finish();
            await rasters[1]!.finish();
            const replaced = [view.canvas()];

            view.showNow(onPage2);
            expect(view.canvas()).toBeVisible();
            expect(size(view.canvas())).toEqual([1200, 1600]);
            expect(pixelsOn(view.canvas())).toBe(2);
            replaced.push(view.canvas());
            await act(async () => undefined);
            await rasters[2]!.finish();

            view.showNow(onPage1);
            expect(view.canvas()).toBeVisible();
            expect(size(view.canvas())).toEqual([1200, 1600]);
            expect(pixelsOn(view.canvas())).toBe(1);
            expect(replaced.map(size)).toEqual([
                [0, 0],
                [0, 0],
            ]);
            expect(rasters.map((raster) => raster.pageNumber).slice(0, 3)).toEqual([1, 2, 1]);
        });

        it.each([
            ['the strip has no room', () => resize({ width: 0, height: 0 })],
            [
                'the document closes',
                (view: Awaited<ReturnType<typeof mount>>) =>
                    view.show(at(8160), { doc: null, pageSizes: [], status: 'loading', error: null }),
            ],
            ['it unmounts', async (view: Awaited<ReturnType<typeof mount>>) => view.unmount()],
        ])('frees every canvas after a prepared turn when %s', async (_name, lose) => {
            const { rasters, value } = fakePdf();
            const view = await mount(value, at(6240), { reactStrictMode });
            await rasters[0]!.finish();
            await rasters[1]!.finish();
            const firstPage = view.canvas();
            await view.show(at(8160));
            const secondPage = view.canvas();
            expect(size(secondPage)).toEqual([1200, 1600]);

            await lose(view);
            await act(async () => undefined);
            expect(view.container.querySelector('canvas')).toBeNull();
            for (const freed of [firstPage, secondPage, ...rasters.map((raster) => raster.canvas)]) {
                expect(size(freed)).toEqual([0, 0]);
            }
        });
    });

    it('finishes a page still being prepared when the turn comes, without starting over', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        expect(rasters[1]!.cancel).not.toHaveBeenCalled();
        await rasters[1]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(rasters).toHaveLength(2);
    });

    it.each(['before', 'after'])('draws the page on demand when its preparation fails %s the turn', async (when) => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        if (when === 'before') {
            await rasters[1]!.fail(new Error('preparation failed'));
            expect(view.queryByRole('alert')).toBeNull();
            await view.show(at(6300));
            expect(rasters).toHaveLength(2);
            expect(view.canvas()).toBeVisible();
            await view.show(at(8160));
        } else {
            await view.show(at(8160));
            await rasters[1]!.fail(new Error('preparation failed'));
        }
        expect(view.queryByRole('alert')).toBeNull();
        expect(view.canvas()).not.toBeVisible();
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2, 2]);

        await rasters[2]!.finish();
        expect(view.queryByRole('alert')).toBeNull();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(rasters).toHaveLength(3);
    });

    it('reports a page whose preparation failed only when drawing it on demand fails too', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.fail(new Error('unreadable page'));
        await view.show(at(8160));
        expect(view.queryByRole('alert')).toBeNull();
        await rasters[2]!.fail(new Error('unreadable page'));
        expect(view.getByRole('alert')).toHaveTextContent("Page 2 couldn't render");
        expect(view.canvas()).not.toBeVisible();
        expect(rasters).toHaveLength(3);
    });

    it('prepares the page again at the new size after a resize', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.finish();
        await resize({ width: 900, height: 900 });
        expect(view.canvas()).toBeVisible();
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);
        await rasters[2]!.finish();
        await rasters[3]!.finish();
        view.showNow(at(8160));
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual([900, 1200]);
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2, 1, 2]);
    });

    it.each([
        [
            'the current bar has no anchor',
            at(6240, { ...tinyScore, measures: tinyScore.measures.with(4, unanchored.measures[4]!) }),
            WIDE_BOX,
        ],
        [
            'the next bar has no anchor',
            at(6240, { ...tinyScore, measures: tinyScore.measures.with(5, unanchored.measures[5]!) }),
            WIDE_BOX,
        ],
        ['the next bar is on the same page', at(4320), WIDE_BOX],
        ['the score ends', at(12480), WIDE_BOX],
        ['the next page is over the pixel budget', at(6240), { width: 1542, height: 900 }],
    ])('prepares nothing when %s', async (_name, props, size) => {
        box = size;
        const { rasters, value } = fakePdf();
        await mount(value, props);
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(1);
    });

    it('prepares a page of exactly the pixel budget', async () => {
        box = { width: 1536, height: 900 };
        const { rasters, value } = fakePdf();
        await mount(value, at(6240));
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(2);
        expect(rasters[1]!.canvas.width * rasters[1]!.canvas.height).toBe(3_145_728);
    });

    it.each([
        ['prepares', 'rounds down to the pixel budget', 800.3, 2048, 2],
        ['does not prepare', 'is one row over the pixel budget', 800.4, 2049, 1],
        ['does not prepare', 'is twice the pixel budget', 1600, 4096, 1],
    ])(
        '%s a page whose real size %s when the document listed it smaller',
        async (_verb, _size, realHeight, rows, drawsBeforeTurn) => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            box = { width: 1536, height: 900 };
            const { rasters, value } = fakePdf({ 2: realHeight });
            const view = await mount(value, at(6240));
            await rasters[0]!.finish();
            expect(rasters).toHaveLength(drawsBeforeTurn);

            await view.show(at(8160));
            expect(rasters).toHaveLength(2);
            await rasters[1]!.finish();
            expect(view.canvas()).toBeVisible();
            expect(pixelsOn(view.canvas())).toBe(2);
            expect(size(view.canvas())).toEqual([1536, rows]);
            expect(rasters).toHaveLength(2);
            expect(warn).not.toHaveBeenCalled();
        },
    );

    it('draws an over-budget page on demand when the turn comes before its real size is known', async () => {
        box = { width: 1536, height: 900 };
        const { rasters, value } = fakePdf({ 2: 1600 });
        const page2 = await value.doc!.getPage(2);
        const lookup = Promise.withResolvers<typeof page2>();
        const view = await mount(value, at(6240));
        vi.spyOn(value.doc!, 'getPage').mockReturnValue(lookup.promise);
        await rasters[0]!.finish();
        await view.show(at(8160));
        expect(rasters).toHaveLength(1);
        await act(async () => lookup.resolve(page2));
        await rasters[1]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(size(view.canvas())).toEqual([1536, 4096]);
        expect(rasters).toHaveLength(2);
    });

    it('drops a prepared page when a loop or seek changes the next bar', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await view.show({ ...at(6240), loopRange: { a: 3, b: 4 } });
        expect(rasters[1]!.cancel).toHaveBeenCalledTimes(1);
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);

        await view.show(at(6240));
        await rasters[2]!.finish();
        await view.show(at(4320));
        expect(size(rasters[2]!.canvas)).toEqual([0, 0]);
        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        await rasters[3]!.finish();
        expect(pixelsOn(view.canvas())).toBe(2);
    });

    it.each([
        ['on the same page', 6240, 1],
        ['while turning the page', 8160, 2],
    ])('never shows a page prepared from the old document when a new one opens %s', async (_when, tick, page) => {
        const old = fakePdf();
        const opened = fakePdf();
        const view = await mount(old.value, at(6240));
        await old.rasters[0]!.finish();
        await old.rasters[1]!.finish();

        view.showNow(at(tick), opened.value);
        expect(view.canvas()).not.toBeVisible();
        expect(bitmapOn(view.canvas())).toBeUndefined();
        expect(size(old.rasters[1]!.canvas)).toEqual([0, 0]);
        await act(async () => undefined);
        await opened.rasters[0]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(bitmapOn(view.canvas())).toEqual({ doc: opened.value.doc, pageNumber: page });

        await opened.rasters[1]?.finish();
        view.showNow(at(8160), opened.value);
        expect(view.canvas()).toBeVisible();
        expect(bitmapOn(view.canvas())).toEqual({ doc: opened.value.doc, pageNumber: 2 });
        expect(old.rasters).toHaveLength(2);
    });

    it('draws the page on demand when the turn comes before a resize has settled', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.finish();
        await resize({ width: 900, height: 900 });
        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);
        expect(rasters[2]!.cancel).toHaveBeenCalledTimes(1);

        await rasters[3]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(size(view.canvas())).toEqual([900, 1200]);
        expect(paints()).toEqual([
            { page: 1, width: 1200 },
            { page: 2, width: 900 },
        ]);
        expect(warn).not.toHaveBeenCalled();
    });

    it('draws the page on demand when the screen density changed since it was prepared', async () => {
        vi.stubGlobal('devicePixelRatio', 1);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.finish();
        vi.stubGlobal('devicePixelRatio', 2);
        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);

        await rasters[2]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(paints()).toEqual([
            { page: 1, width: 1200 },
            { page: 2, width: 2400 },
        ]);
    });

    it('draws the last page sought when seeks outrun the drawing', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240, threePages));
        await rasters[0]!.finish();
        await rasters[1]!.finish();
        await view.show(at(13920, threePages));
        expect(view.canvas()).not.toBeVisible();
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);
        await view.show(at(8160, threePages));
        expect(view.canvas()).not.toBeVisible();
        expect(rasters[2]!.cancel).toHaveBeenCalledTimes(1);

        await rasters[3]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2, 3, 2]);
        expect(paints().map(({ page }) => page)).toEqual([1, 2]);
        expect(view.queryByRole('alert')).toBeNull();
        expect(warn).not.toHaveBeenCalled();
    });

    it('ignores a cancelled preparation that finishes after its page is drawn again', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240, threePages));
        await rasters[0]!.finish();
        const stale = rasters[1]!;
        stale.cancel.mockImplementation(() => undefined);
        await view.show(at(13920, threePages));
        await view.show(at(8160, threePages));
        expect(stale.cancel).toHaveBeenCalledTimes(1);
        await stale.finish();
        expect(view.canvas()).not.toBeVisible();

        await rasters[3]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(paints().map(({ page }) => page)).toEqual([1, 2]);
    });

    it.each(['resolves', 'rejects'])('ignores a cancelled page lookup that %s late', async (outcome) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const page2 = await value.doc!.getPage(2);
        const lookup = Promise.withResolvers<typeof page2>();
        const view = await mount(value, at(6240, threePages));
        vi.spyOn(value.doc!, 'getPage').mockReturnValueOnce(lookup.promise);
        await rasters[0]!.finish();
        await view.show(at(13920, threePages));
        await view.show(at(8160, threePages));
        await act(async () => (outcome === 'resolves' ? lookup.resolve(page2) : lookup.reject(new Error('closed'))));
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 3, 2]);
        expect(view.canvas()).not.toBeVisible();
        expect(view.queryByRole('alert')).toBeNull();

        await rasters[2]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(warn).not.toHaveBeenCalled();
    });

    it('draws the page on demand after a seek cancelled its preparation, without a warning', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await view.show(at(4320));
        expect(rasters[1]!.cancel).toHaveBeenCalledTimes(1);
        expect(size(rasters[1]!.canvas)).toEqual([0, 0]);
        expect(pixelsOn(view.canvas())).toBe(1);
        expect(view.canvas()).toBeVisible();
        expect(view.queryByRole('alert')).toBeNull();

        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        await rasters[2]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(paints().map(({ page }) => page)).toEqual([1, 2]);
        expect(view.queryByRole('alert')).toBeNull();
        expect(warn).not.toHaveBeenCalled();
    });

    it('holds one prepared page at most and frees everything when it unmounts', async () => {
        const { rasters, value } = fakePdf();
        const loopRange = { a: 4, b: 5 };
        const view = await mount(value, { ...at(6240), loopRange });
        const canvases = new Set<HTMLCanvasElement>();
        for (let turn = 1; turn <= 12; turn++) {
            const settles = turn % 4 !== 0;
            for (let raster = rasters.at(-1)!; settles; raster = rasters.at(-1)!) {
                await raster.finish();
                if (raster === rasters.at(-1)) {
                    break;
                }
            }
            canvases.add(view.canvas());
            view.showNow({ ...at(turn % 2 ? 8160 : 6240), loopRange });
            await act(async () => undefined);
            if (settles) {
                expect(view.canvas()).toBeVisible();
                expect(pixelsOn(view.canvas())).toBe(turn % 2 ? 2 : 1);
            }
            expect(rasters.filter(({ canvas }) => canvas.width > 0).length).toBeLessThanOrEqual(1);
        }
        expect(rasters.length).toBeGreaterThan(10);
        canvases.add(view.canvas());
        const outstanding = rasters.at(-1)!;
        expect(outstanding.cancel).not.toHaveBeenCalled();

        view.unmount();
        await act(async () => undefined);
        expect(outstanding.cancel).toHaveBeenCalledTimes(1);
        for (const freed of [...canvases, ...rasters.map((raster) => raster.canvas)]) {
            expect(size(freed)).toEqual([0, 0]);
        }
    });
});

describe('bounded high-density preview', () => {
    const overlayStyle = (element: HTMLElement | null) => ({
        left: element?.style.left,
        top: element?.style.top,
        width: element?.style.width,
        height: element?.style.height,
    });

    const sheetGeometry = (view: Awaited<ReturnType<typeof mount>>) => ({
        width: view.sheet().style.width,
        height: view.sheet().style.height,
        transform: view.sheet().style.transform,
        highlight: overlayStyle(view.find('[data-strip-highlight]')),
        playhead: overlayStyle(view.find('[data-strip-playhead]')),
    });

    describe.each([
        ['ordinary mode', false],
        ['StrictMode', true],
    ])('in %s', (_mode, reactStrictMode) => {
        const loopRange = { a: 3, b: 5 };

        it.each([
            ['forward', at(6240), at(8160), 1, 2],
            ['around a loop', { ...at(8160), loopRange }, { ...at(4320), loopRange }, 2, 1],
        ])(
            'paints a bounded preview at the first commit of a turn %s and upgrades with identical bar geometry',
            async (_name, before, after, from, to) => {
                box = HIGH_DENSITY_BOX;
                vi.stubGlobal('devicePixelRatio', 2);
                const { rasters, value } = fakePdf({}, WIDE_PAGE);
                const view = await mount(value, before, { reactStrictMode });
                await rasters[0]!.finish();
                expect(rasters).toHaveLength(2);
                const [previewWidth, previewHeight] = size(rasters[1]!.canvas);
                expect(previewWidth * previewHeight).toBeLessThanOrEqual(MAX_PREPARED_PIXELS);
                expect(previewWidth).toBeGreaterThanOrEqual(1728);
                expect(previewHeight).toBeGreaterThanOrEqual(478);
                expect([previewWidth, previewHeight]).not.toEqual([3456, 956]);

                await rasters[1]!.finish();
                expect(pixelsOn(view.canvas())).toBe(from);
                expect(size(view.canvas())).toEqual([3456, 956]);
                const oldSheet = view.sheet();
                const oldCanvas = view.canvas();

                view.showNow(after);
                expect(view.canvas()).toBeVisible();
                expect(pixelsOn(view.canvas())).toBe(to);
                expect(view.canvas().dataset.stripPage).toBe(String(to - 1));
                expect(size(view.canvas())).toEqual([previewWidth, previewHeight]);
                expect(view.sheet()).not.toBe(oldSheet);
                expect(size(oldCanvas)).toEqual([0, 0]);

                await act(async () => undefined);
                expect(rasters.map((raster) => raster.pageNumber)).toEqual([from, to, to]);
                expect(size(rasters[1]!.canvas)).toEqual([0, 0]);
                expect(size(rasters[2]!.canvas)).toEqual([3456, 956]);

                const sheet = view.sheet();
                const geometryBefore = sheetGeometry(view);
                await rasters[2]!.finish();
                expect(view.canvas()).toBeVisible();
                expect(pixelsOn(view.canvas())).toBe(to);
                expect(size(view.canvas())).toEqual([3456, 956]);
                expect(view.sheet()).toBe(sheet);
                expect(sheetGeometry(view)).toEqual(geometryBefore);
            },
        );
    });

    it('keeps the preview visible without an alert when the full-resolution upgrade fails', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        box = HIGH_DENSITY_BOX;
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf({}, WIDE_PAGE);
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        const previewDims = size(rasters[1]!.canvas);
        await rasters[1]!.finish();

        view.showNow(at(8160));
        await act(async () => undefined);
        await rasters[2]!.fail(new Error('upgrade failed'));

        expect(warn).toHaveBeenCalledTimes(1);
        expect(view.queryByRole('alert')).toBeNull();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual(previewDims);
        expect(rasters).toHaveLength(3);
    });

    it('prepares a dpr-2 page of exactly the pixel budget at full density with no extra render', async () => {
        box = { width: 768, height: 900 };
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(2);
        expect(size(rasters[1]!.canvas)).toEqual([1536, 2048]);
        expect(rasters[1]!.canvas.width * rasters[1]!.canvas.height).toBe(MAX_PREPARED_PIXELS);
        await rasters[1]!.finish();

        view.showNow(at(8160));
        await act(async () => undefined);
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual([1536, 2048]);
        expect(rasters).toHaveLength(2);
    });

    it('prepares nothing at dpr 2 when the next page is over budget even at 1x CSS pixels', async () => {
        box = { width: 1542, height: 900 };
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(1);

        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2]);
        await rasters[1]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
    });

    it('shrinks a speculative draw to a fitting preview when the real page is taller than listed', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        box = { width: 768, height: 900 };
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf({ 2: 900 });
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(2);
        const [previewWidth, previewHeight] = size(rasters[1]!.canvas);
        expect(previewWidth * previewHeight).toBeLessThanOrEqual(MAX_PREPARED_PIXELS);
        expect(previewWidth).toBeGreaterThanOrEqual(768);
        expect(previewHeight).toBeGreaterThanOrEqual(1152);
        expect(previewWidth).toBeLessThan(1536);
        expect(previewHeight).toBeLessThan(2304);
        await rasters[1]!.finish();

        view.showNow(at(8160));
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual([previewWidth, previewHeight]);

        await act(async () => undefined);
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2, 2]);
        expect(size(rasters[2]!.canvas)).toEqual([1536, 2304]);
        await rasters[2]!.finish();
        expect(size(view.canvas())).toEqual([1536, 2304]);
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(warn).not.toHaveBeenCalled();
    });

    it('skips preparation at dpr 2 when the real page exceeds the budget even at 1x CSS pixels', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        box = { width: 768, height: 900 };
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf({ 2: 3500 });
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        expect(rasters).toHaveLength(1);

        await view.show(at(8160));
        expect(view.canvas()).not.toBeVisible();
        expect(rasters.map((raster) => raster.pageNumber)).toEqual([1, 2]);
        expect(size(rasters[1]!.canvas)).toEqual([1536, 8960]);
        await rasters[1]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(warn).not.toHaveBeenCalled();
    });

    it('keeps already-eligible pages at exact full resolution with no extra render after a turn', async () => {
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.finish();

        view.showNow(at(8160));
        await act(async () => undefined);
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual([1200, 1600]);
        expect(rasters).toHaveLength(2);
    });

    it('holds at most one bounded preview across repeated high-density turns and frees everything on unmount', async () => {
        box = HIGH_DENSITY_BOX;
        vi.stubGlobal('devicePixelRatio', 2);
        const { rasters, value } = fakePdf({}, WIDE_PAGE);
        const loopRange = { a: 4, b: 5 };
        const view = await mount(value, { ...at(6240), loopRange });
        const canvases = new Set<HTMLCanvasElement>();
        for (let turn = 1; turn <= 12; turn++) {
            const settles = turn % 4 !== 0;
            for (let raster = rasters.at(-1)!; settles; raster = rasters.at(-1)!) {
                await raster.finish();
                if (raster === rasters.at(-1)) {
                    break;
                }
            }
            canvases.add(view.canvas());
            view.showNow({ ...at(turn % 2 ? 8160 : 6240), loopRange });
            await act(async () => undefined);
            if (settles) {
                expect(view.canvas()).toBeVisible();
                expect(pixelsOn(view.canvas())).toBe(turn % 2 ? 2 : 1);
                const [w, h] = size(view.canvas());
                expect(w * h).toBeLessThanOrEqual(MAX_PREPARED_PIXELS);
                expect(w).toBeGreaterThanOrEqual(1728);
                expect(h).toBeGreaterThanOrEqual(478);
            }
            expect(rasters.filter(({ canvas }) => canvas.width > 0).length).toBeLessThanOrEqual(1);
        }
        expect(rasters.length).toBeGreaterThan(18);
        canvases.add(view.canvas());
        const outstanding = rasters.at(-1)!;
        expect(outstanding.cancel).not.toHaveBeenCalled();

        view.unmount();
        await act(async () => undefined);
        expect(outstanding.cancel).toHaveBeenCalledTimes(1);
        for (const freed of [...canvases, ...rasters.map((raster) => raster.canvas)]) {
            expect(size(freed)).toEqual([0, 0]);
        }
    });

    describe('races and recovery', () => {
        const FULL = [3456, 956];
        const RESIZED = { width: 1700, height: 500 };
        const RESIZED_FULL = [3396, 939];

        const mountHighDensity = async (props = at(6240), options?: { reactStrictMode?: boolean }) => {
            box = HIGH_DENSITY_BOX;
            vi.stubGlobal('devicePixelRatio', 2);
            const { rasters, value } = fakePdf({}, WIDE_PAGE);
            const view = await mount(value, props, options);
            await rasters[0]!.finish();
            expect(rasters).toHaveLength(2);
            return { rasters, view, preview: rasters[1]! };
        };
        type View = Awaited<ReturnType<typeof mountHighDensity>>['view'];

        const expectShown = (view: View, page: number, dims: number[]) => {
            expect(view.canvas()).toBeVisible();
            expect(view.canvas().dataset.stripPage).toBe(String(page - 1));
            expect(pixelsOn(view.canvas())).toBe(page);
            expect(size(view.canvas())).toEqual(dims);
        };

        const expectBlank = (view: View, page: number) => {
            expect(view.canvas()).not.toBeVisible();
            expect(view.canvas().dataset.stripPage).toBe(String(page - 1));
            expect(bitmapOn(view.canvas())).toBeUndefined();
        };

        const finishesLate = (raster: Raster) => raster.cancel.mockImplementation(() => undefined);

        const pagesOf = (rasters: Raster[]) => rasters.map((raster) => raster.pageNumber);

        it.each(['before', 'after'])('drops a preview when a seek comes %s it settles', async (when) => {
            const { rasters, view, preview } = await mountHighDensity();
            if (when === 'after') {
                await preview.finish();
            }
            await view.show(at(4320));
            expect(preview.cancel).toHaveBeenCalledTimes(1);
            expect(size(preview.canvas)).toEqual([0, 0]);
            expectShown(view, 1, FULL);

            view.showNow(at(8160));
            expectBlank(view, 2);
            await act(async () => undefined);
            expect(pagesOf(rasters)).toEqual([1, 2, 2]);
            expect(size(rasters[2]!.canvas)).toEqual(FULL);
            await rasters[2]!.finish();
            expectShown(view, 2, FULL);
        });

        it('drops a settled preview when the strip is resized before the turn', async () => {
            const { rasters, view, preview } = await mountHighDensity();
            await preview.finish();
            await resize(RESIZED);
            expect(size(preview.canvas)).toEqual([0, 0]);

            view.showNow(at(8160));
            expectBlank(view, 2);
            await act(async () => undefined);
            expect(pagesOf(rasters)).toEqual([1, 2, 1, 2]);
            expect(size(rasters[3]!.canvas)).toEqual(RESIZED_FULL);
            await rasters[3]!.finish();
            expectShown(view, 2, RESIZED_FULL);
        });

        it('drops a settled preview when the screen density changes before the turn', async () => {
            const { rasters, view, preview } = await mountHighDensity();
            await preview.finish();
            vi.stubGlobal('devicePixelRatio', 1);

            view.showNow(at(8160));
            expectBlank(view, 2);
            await act(async () => undefined);
            expect(size(preview.canvas)).toEqual([0, 0]);
            expect(pagesOf(rasters)).toEqual([1, 2, 2]);
            expect(size(rasters[2]!.canvas)).toEqual([1728, 478]);
            await rasters[2]!.finish();
            expectShown(view, 2, [1728, 478]);
        });

        it.each(['settled', 'pending'])('never shows a %s preview of a replaced document', async (state) => {
            const { rasters, view, preview } = await mountHighDensity();
            finishesLate(preview);
            if (state === 'settled') {
                await preview.finish();
            }
            const opened = fakePdf({}, WIDE_PAGE);

            view.showNow(at(8160), opened.value);
            expectBlank(view, 2);
            await act(async () => undefined);
            expect(size(preview.canvas)).toEqual([0, 0]);
            if (state === 'pending') {
                expect(preview.cancel).toHaveBeenCalledTimes(1);
                await preview.finish();
                expectBlank(view, 2);
            }

            expect(pagesOf(opened.rasters)).toEqual([2]);
            expect(size(opened.rasters[0]!.canvas)).toEqual(FULL);
            await opened.rasters[0]!.finish();
            expectShown(view, 2, FULL);
            expect(bitmapOn(view.canvas())).toEqual({ doc: opened.value.doc, pageNumber: 2 });
            expect(rasters).toHaveLength(2);
        });

        it('ignores a preview cancelled by a seek that finishes late', async () => {
            const { rasters, view, preview } = await mountHighDensity();
            finishesLate(preview);
            await view.show(at(4320));
            expect(preview.cancel).toHaveBeenCalledTimes(1);
            await preview.finish();
            expectShown(view, 1, FULL);
            expect(rasters).toHaveLength(2);
        });

        it('ignores a preview cancelled by the turn that finishes late', async () => {
            const { rasters, view, preview } = await mountHighDensity();
            finishesLate(preview);
            await view.show(at(8160));
            expect(preview.cancel).toHaveBeenCalledTimes(1);
            await preview.finish();
            expectBlank(view, 2);
            await rasters[2]!.finish();
            expectShown(view, 2, FULL);
            expect(rasters).toHaveLength(3);
        });

        it('ignores an upgrade cancelled by seeking back that finishes late', async () => {
            const { rasters, view, preview } = await mountHighDensity();
            await preview.finish();
            await view.show(at(8160));
            const upgrade = rasters[2]!;
            finishesLate(upgrade);

            await view.show(at(6240));
            expect(upgrade.cancel).toHaveBeenCalledTimes(1);
            expectBlank(view, 1);
            await upgrade.finish();
            expectBlank(view, 1);
            expect(pagesOf(rasters)).toEqual([1, 2, 2, 1]);
            await rasters[3]!.finish();
            expectShown(view, 1, FULL);
        });

        it.each([
            ['ordinary mode', false],
            ['StrictMode', true],
        ])('draws the page on demand when the turn outruns its preview in %s', async (_mode, reactStrictMode) => {
            const { rasters, view, preview } = await mountHighDensity(at(6240), { reactStrictMode });
            await view.show(at(8160));
            expectBlank(view, 2);
            expect(preview.cancel).toHaveBeenCalledTimes(1);
            expect(size(preview.canvas)).toEqual([0, 0]);
            expect(size(rasters[2]!.canvas)).toEqual(FULL);

            await rasters[2]!.finish();
            expectShown(view, 2, FULL);
            expect(pagesOf(rasters)).toEqual([1, 2, 2]);
        });

        it('draws the page on demand, without an alert, when its preview failed', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            const { rasters, view, preview } = await mountHighDensity();
            await preview.fail(new Error('preview failed'));
            expect(view.queryByRole('alert')).toBeNull();
            expectShown(view, 1, FULL);
            await view.show(at(6300));
            expect(rasters).toHaveLength(2);

            await view.show(at(8160));
            expectBlank(view, 2);
            expect(view.queryByRole('alert')).toBeNull();
            expect(pagesOf(rasters)).toEqual([1, 2, 2]);
            expect(size(rasters[2]!.canvas)).toEqual(FULL);
            await rasters[2]!.finish();
            expectShown(view, 2, FULL);
            expect(view.queryByRole('alert')).toBeNull();
        });

        it.each(['finished', 'failed', 'still pending'])(
            'reports a failed full draw after a resize with the preview upgrade %s',
            async (upgrade) => {
                vi.spyOn(console, 'warn').mockImplementation(() => undefined);
                const { rasters, view, preview } = await mountHighDensity();
                await preview.finish();
                await view.show(at(8160));
                if (upgrade === 'finished') {
                    await rasters[2]!.finish();
                } else if (upgrade === 'failed') {
                    await rasters[2]!.fail(new Error('upgrade failed'));
                }
                expect(view.canvas()).toBeVisible();
                expect(view.queryByRole('alert')).toBeNull();

                await resize(RESIZED);
                expect(pagesOf(rasters)).toEqual([1, 2, 2, 2]);
                expect(size(rasters[3]!.canvas)).toEqual(RESIZED_FULL);
                await rasters[3]!.fail(new Error('unreadable page'));
                for (const tick of [8160, 8200]) {
                    await view.show(at(tick));
                    expectBlank(view, 2);
                    expect(size(view.canvas())).toEqual([0, 0]);
                    expect(view.getByRole('alert')).toHaveTextContent("Page 2 couldn't render");
                }
                expect(rasters).toHaveLength(4);
            },
        );

        it('reports a failed full draw of the page sought after a promoted preview', async () => {
            vi.spyOn(console, 'warn').mockImplementation(() => undefined);
            const { rasters, view, preview } = await mountHighDensity();
            await preview.finish();
            await view.show(at(8160));
            expect(pixelsOn(view.canvas())).toBe(2);

            await view.show(at(6240));
            await rasters[3]!.fail(new Error('unreadable page'));
            expectBlank(view, 1);
            expect(size(view.canvas())).toEqual([0, 0]);
            expect(view.getByRole('alert')).toHaveTextContent("Page 1 couldn't render");
            expect(pagesOf(rasters)).toEqual([1, 2, 2, 1]);
        });
    });
});

describe('whole page', () => {
    it.each([
        ['fits exactly', { width: 366, height: 488 }, 366, 488, 0, 366],
        ['fits but for roundoff', { width: 367, height: (367 * 800) / 600 }, 367, 489.3333, 0, 366],
        ['fits with height to spare', PHONE_BOX, 366, 488, 0, 366],
        ['is just too tall', { width: 366, height: 487.9 }, 366, 112.24, -0.375, 366],
        ['is too tall for a low strip', SHORT_BOX, 750, 230, -0.375, 750],
    ])('keeps the note size when the page %s', async (_name, size, pageWidth, frameHeight, shift, rasterWidth) => {
        box = size;
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(4320));
        await rasters[0]!.finish();
        const frame = view.sheet().parentElement!;
        expect(parseFloat(frame.style.width)).toBeCloseTo(pageWidth);
        expect(parseFloat(frame.style.height)).toBeCloseTo(frameHeight);
        expect(parseFloat(view.sheet().style.height)).toBeCloseTo((pageWidth * 800) / 600);
        expect(shiftOf(view.sheet())).toBeCloseTo(shift);
        expect(view.canvas().width).toBe(rasterWidth);
    });

    it('keeps unequal lines still and every mark on its printed bar', async () => {
        box = PHONE_BOX;
        const unequal: ScoreData = {
            ...tinyScore,
            systems: tinyScore.systems.with(0, { page: 0, y0: 0.05, y1: 0.2 }).with(1, { page: 0, y0: 0.3, y1: 0.75 }),
        };
        const { rasters, value } = fakePdf();
        const loopRange = { a: 2, b: 3 };
        const view = await mount(value, { ...at(0, unequal), loopRange });
        await rasters[0]!.finish();
        const boxOf = (selector: string) =>
            (['left', 'top', 'width', 'height'] as const).map((side) =>
                Number(percent(view.find(selector), side).toFixed(6)),
            );
        expect(shiftOf(view.sheet())).toBeCloseTo(0);
        expect(boxOf('[data-strip-highlight]')).toEqual([0.08, 0.05, 0.16, 0.15]);

        await view.show({ ...at(4320, unequal), loopRange });
        expect(shiftOf(view.sheet())).toBeCloseTo(0);
        expect(boxOf('[data-strip-highlight]')).toEqual([0.08, 0.3, 0.42, 0.45]);
        expect(boxOf('[data-strip-loop="2"]')).toEqual([0.58, 0.05, 0.34, 0.15]);
        expect(boxOf('[data-strip-loop="3"]')).toEqual([0.08, 0.3, 0.42, 0.45]);
        const playhead = view.find('[data-strip-playhead]');
        expect(percent(playhead, 'top')).toBeCloseTo(0.3);
        expect(percent(playhead, 'height')).toBeCloseTo(0.45);
        expect(rasters).toHaveLength(1);
    });

    it('turns from a page shown whole to a prepared page that has to be cropped', async () => {
        box = LOW_BOX;
        const { rasters, value } = fakePdf({ 1: 400 });
        const pdf = { ...value, pageSizes: [{ width: 600, height: 400 }, PAGE] };
        const view = await mount(pdf, at(6240));
        await rasters[0]!.finish();
        await rasters[1]!.finish();
        expect(shiftOf(view.sheet())).toBeCloseTo(0);
        expect(view.sheet().parentElement!.style.height).toBe(view.sheet().style.height);

        view.showNow(at(8160));
        expect(view.canvas()).toBeVisible();
        expect(pixelsOn(view.canvas())).toBe(2);
        expect(size(view.canvas())).toEqual([366, 488]);
        expect(shiftOf(view.sheet())).toBeCloseTo(-0.075);
        expect(parseFloat(view.sheet().parentElement!.style.height)).toBeCloseTo(112.24);
        expect(rasters).toHaveLength(2);
    });

    it('seeks to the tapped bar on either line', async () => {
        box = PHONE_BOX;
        const onSeek = vi.fn();
        const view = await mount(fakePdf().value, { ...at(0), onSeek });
        vi.spyOn(view.sheet(), 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 366, 488));
        for (const ny of [0.5, 0.2]) {
            fireEvent.click(view.canvas(), { clientX: 10 + 0.1 * 366, clientY: 20 + ny * 488 });
        }
        expect(onSeek.mock.calls).toEqual([[4320], [0]]);
    });

    it('marks no bar without a page anchor', async () => {
        box = PHONE_BOX;
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(8160, unanchored));
        await rasters[0]!.finish();
        expect(view.canvas()).toBeVisible();
        expect(shiftOf(view.sheet())).toBeCloseTo(0);
        expect(view.sheet().parentElement!.style.height).toBe(view.sheet().style.height);
        expect(view.find('[data-strip-playhead]')).toBeNull();
        expect(view.find('[data-strip-highlight]')).toBeNull();
    });

    it('says so when the page cannot be drawn', async () => {
        box = PHONE_BOX;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(0));
        await rasters[0]!.fail(new Error('unreadable page'));
        expect(view.getByRole('alert')).toHaveTextContent("Page 1 couldn't render");
        expect(view.canvas()).not.toBeVisible();
    });
});

describe('same-page line changes', () => {
    let animations: Animation[] = [];

    beforeEach(() => {
        animations = [];
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        Element.prototype.getAnimations = () => animations;
    });

    afterEach(() => {
        Reflect.deleteProperty(Element.prototype, 'getAnimations');
    });

    const open = async (score: ScoreData, line: number, props: Partial<ScoreStripProps> = {}) => {
        const { rasters, value } = fakePdf();
        const onLine = (n: number, ticksIn = 0) => ({ ...at((n - 1) * 1920 + ticksIn, score), ...props });
        const view = await mount(value, onLine(line));
        await rasters[0]!.finish();
        return {
            rasters,
            sheet: view.sheet,
            tickTo: (n: number, ticksIn: number) => view.showNow(onLine(n, ticksIn)),
            settle: () => fireEvent.transitionEnd(view.sheet()),
            moveTo: (n: number) => {
                const before = view.sheet().style.transform;
                view.showNow(onLine(n));
                expect(view.sheet().style.transform).not.toBe(before);
                return view.sheet().classList.contains('transition-none') ? 'snap' : 'glide';
            },
        };
    };

    it.each([
        [1, 2, 'snap'],
        [2, 3, 'glide'],
        [3, 2, 'glide'],
        [3, 4, 'snap'],
        [4, 5, 'snap'],
        [5, 2, 'snap'],
        [2, 1, 'snap'],
    ])('from line %i to line %i: %s', async (from, to, motion) => {
        const strip = await open(fiveLines, from);
        expect(strip.moveTo(to)).toBe(motion);
    });

    it.each([
        ['ends on the bottom edge', 'glide', 1, 2, onOnePage([0.05, 0.14], [0.16, 0.25], [0.4, 0.6])],
        ['ends just below the bottom edge', 'snap', 1, 2, onOnePage([0.05, 0.14], [0.16, 0.2501], [0.4, 0.6])],
        ['starts on the top edge', 'glide', 2, 1, onOnePage([0.05, 0.09], [0.1, 0.2], [0.69, 0.84])],
        ['starts just above the top edge', 'snap', 2, 1, onOnePage([0.0499, 0.09], [0.1, 0.2], [0.69, 0.84])],
    ])('to a line that %s of the strip: %s', async (_, motion, from, to, score) => {
        const strip = await open(score, from);
        expect(strip.moveTo(to)).toBe(motion);
    });

    it('decides each move of a walk on its own and never draws the page again', async () => {
        const strip = await open(fiveLines, 1);
        const walk = [2, 3, 2, 3, 4, 5, 2, 1].map((line) => {
            const motion = strip.moveTo(line);
            strip.settle();
            return motion;
        });
        expect(walk).toEqual(['snap', 'glide', 'glide', 'glide', 'snap', 'snap', 'snap', 'snap']);
        expect(strip.rasters).toHaveLength(1);
    });

    it.each([
        [1, 'snap'],
        [2, 'glide'],
    ])('a seek to line %i while line 2 glides to line 3: %s', async (line, motion) => {
        const strip = await open(fiveLines, 2);
        expect(strip.moveTo(3)).toBe('glide');
        expect(strip.moveTo(line)).toBe(motion);
    });

    const staggered = onOnePage([0.1, 0.3], [0.2, 0.3], [0.31, 0.36]);

    it('counts the offsets of a glide until it ends', async () => {
        const interrupted = await open(staggered, 1);
        expect(interrupted.moveTo(2)).toBe('glide');
        expect(interrupted.moveTo(3)).toBe('snap');
        cleanup();

        const settled = await open(staggered, 1);
        expect(settled.moveTo(2)).toBe('glide');
        settled.settle();
        expect(settled.moveTo(3)).toBe('glide');
    });

    it('ignores the end of an earlier glide that arrives during the next one', async () => {
        const strip = await open(staggered, 1);
        expect(strip.moveTo(2)).toBe('glide');
        animations = [{} as Animation];
        strip.settle();
        expect(strip.moveTo(3)).toBe('snap');
    });

    it('snaps mid-glide to a line that shares the sheet offset but starts above the strip', async () => {
        const strip = await open(onOnePage([0.01, 0.03], [0.11, 0.13], [0.13, 0.33]), 3);
        expect(strip.moveTo(2)).toBe('glide');
        strip.tickTo(1, 0);
        expect(strip.sheet()).toHaveClass('transition-none');
    });

    it('stays snapped through the ticks that follow a snap', async () => {
        const strip = await open(fiveLines, 1);
        expect(strip.moveTo(2)).toBe('snap');
        strip.tickTo(2, 10);
        expect(strip.sheet()).toHaveClass('transition-none');
    });

    it('keeps the easing of a glide and drops it under reduced motion', async () => {
        const moving = await open(fiveLines, 2);
        moving.moveTo(3);
        expect(moving.sheet()).toHaveClass('transition-transform', 'duration-200', 'ease-out');
        cleanup();

        const asked = await open(fiveLines, 2, { reducedMotion: true });
        expect(asked.moveTo(3)).toBe('snap');
        cleanup();

        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const system = await open(fiveLines, 2);
        expect(system.moveTo(3)).toBe('snap');
    });

    it.each([
        ['normal motion', false, 'glide'],
        ['reduced motion', true, 'snap'],
    ])('snaps between cropped and whole when resized mid-move with %s', async (_, reducedMotion, motion) => {
        box = LOW_BOX;
        const strip = await open(fiveLines, 2, { reducedMotion });
        expect(strip.moveTo(3)).toBe(motion);
        const cropped = shiftOf(strip.sheet());
        expect(cropped).toBeCloseTo(-0.1935);

        for (const whole of [PHONE_BOX, { width: 366, height: 600 }]) {
            await resize(whole);
            expect(strip.sheet()).toHaveClass('transition-none');
            expect(shiftOf(strip.sheet())).toBeCloseTo(0);
        }

        await resize(LOW_BOX);
        expect(strip.sheet()).toHaveClass('transition-none');
        expect(shiftOf(strip.sheet())).toBe(cropped);
        expect(strip.moveTo(2)).toBe(motion);
    });

    it('judges the first move after a resize by the new crop when the sheet offset stayed at the top', async () => {
        box = PHONE_BOX;
        const strip = await open(onOnePage([0.05, 0.14], [0.16, 0.25], [0.4, 0.6]), 1);
        await resize(LOW_BOX);
        expect(shiftOf(strip.sheet())).toBeCloseTo(0);
        expect(strip.moveTo(2)).toBe('glide');
    });

    it('snaps to a replacement score instead of gliding from the old one', async () => {
        const replacement = structuredClone(fiveLines);
        const { rasters, value } = fakePdf();
        const view = await mount(value, at(2 * 1920, fiveLines));
        await rasters[0]!.finish();

        view.showNow(at(1920, replacement));
        expect(view.sheet()).toHaveClass('transition-none');
        const replaced = view.sheet().style.transform;

        view.showNow(at(2 * 1920, replacement));
        expect(view.sheet()).toHaveClass('transition-transform');
        cleanup();

        const fresh = await mount(value, at(1920, replacement));
        expect(replaced).toBe(fresh.sheet().style.transform);
    });

    it('reads no layout on ticks or line changes', async () => {
        const strip = await open(fiveLines, 1);
        const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect');
        const styles = vi.spyOn(window, 'getComputedStyle');
        for (const line of [1, 2, 3, 4, 5]) {
            for (const ticksIn of [0, 480, 960]) {
                strip.tickTo(line, ticksIn);
            }
        }
        const reads = [rects.mock.calls.length, styles.mock.calls.length];
        expect(reads).toEqual([0, 0]);
    });
});
