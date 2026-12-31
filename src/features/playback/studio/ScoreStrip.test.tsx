import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { RenderingCancelledException, type PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { ScoreStrip, type ScoreStripProps } from '@/features/playback/studio/ScoreStrip';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import { PdfContext, type PdfContextValue } from '@/features/viewer/pdf/pdfContext';
import type { ScoreData } from '@/types/scoreData';

const PAGE = { width: 600, height: 800 };
const WIDE_BOX = { width: 1200, height: 900 };
const SHORT_BOX = { width: 1200, height: 230 };

let box = WIDE_BOX;
const disconnect = vi.fn();
const drawImage = vi.fn();

class FakeResizeObserver {
    constructor(private readonly notify: ResizeObserverCallback) {}
    observe() {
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

const fakePdf = () => {
    const rasters: Raster[] = [];
    const doc = {
        getPage: async (pageNumber: number) => ({
            getViewport: ({ scale }: { scale: number }) => ({ width: PAGE.width * scale, height: PAGE.height * scale }),
            render: ({ canvas }: { canvas: HTMLCanvasElement }) => {
                const { promise, resolve, reject } = Promise.withResolvers<void>();
                rasters.push({
                    pageNumber,
                    canvas,
                    cancel: vi.fn(() => reject(new RenderingCancelledException('cancelled', 0))),
                    finish: () => act(async () => resolve()),
                    fail: (error) => act(async () => reject(error)),
                });
                return { promise, cancel: rasters.at(-1)!.cancel };
            },
        }),
    } as unknown as PDFDocumentProxy;
    const value: PdfContextValue = { doc, pageSizes: [PAGE, PAGE], status: 'ready', error: null };
    return { rasters, value };
};

const at = (tick: number, score: ScoreData = tinyScore) => ({ score, snapshot: studioSnapshotAt(score, tick, 960) });

const mount = async (pdf: PdfContextValue, props: ScoreStripProps) => {
    const strip = (next: ScoreStripProps) => (
        <PdfContext.Provider value={pdf}>
            <ScoreStrip {...next} />
        </PdfContext.Provider>
    );
    const view = render(strip(props));
    await act(async () => undefined);
    const find = (selector: string) => view.container.querySelector<HTMLElement>(selector);
    return {
        ...view,
        find,
        show: (next: ScoreStripProps) => act(async () => view.rerender(strip(next))),
        canvas: () => view.container.querySelector<HTMLCanvasElement>('canvas')!,
        sheet: () => view.container.querySelector('canvas')!.parentElement!,
    };
};

const percent = (element: HTMLElement | null, side: 'left' | 'top' | 'width' | 'height') => {
    expect(element?.style[side]).toMatch(/%$/);
    return parseFloat(element!.style[side]) / 100;
};

const unanchored: ScoreData = {
    ...tinyScore,
    measures: tinyScore.measures.map((measure) => ({ ...measure, page: -1, sys: -1 })),
};

beforeEach(() => {
    box = WIDE_BOX;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage,
    } as unknown as CanvasRenderingContext2D);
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
        const shift = parseFloat(/translateY\((.+)%\)/.exec(view.sheet().style.transform)![1]!) / 100;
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
        await view.show(at(8160));
        const canvas = view.canvas();
        expect(canvas.width).toBe(1200);
        view.unmount();
        await act(async () => undefined);
        expect(rasters[1]!.cancel).toHaveBeenCalledTimes(1);
        for (const freed of [canvas, ...rasters.map((raster) => raster.canvas)]) {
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
});
