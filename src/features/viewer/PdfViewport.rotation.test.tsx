import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { playheadRect } from '@/features/playback/PlayheadController';
import { computeDocumentLayout, SM_BREAKPOINT } from '@/features/viewer/geometry';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';

const LANDSCAPE_PAGES = Array.from({ length: 6 }, () => ({ width: 792, height: 612 }));
const MIXED_LETTER_PAGES = [
    { width: 612, height: 792 },
    ...Array.from({ length: 5 }, () => ({ width: 792, height: 612 })),
];
let pageSizes = LANDSCAPE_PAGES;

vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes, status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({
    PageView: ({ pageIndex }: { pageIndex: number }) => <canvas data-testid={`page-${pageIndex}`} />,
}));

const viewport = { width: 390, height: 620 };
let wideToolbarHeight = 54;
const resizeCallbacks: ResizeObserverCallback[] = [];

const resizeTo = (width: number, height: number) => {
    viewport.width = width;
    viewport.height = height;
    act(() => {
        for (const cb of resizeCallbacks) {
            cb([], {} as ResizeObserver);
        }
    });
};

const pageBounds = (index: number) => {
    const { view } = useViewerStore.getState();
    const page = computeDocumentLayout(pageSizes, viewport.width < SM_BREAKPOINT ? 1 : 2, false).layouts[index]!;
    return {
        top: page.top * view.scale - view.scrollY,
        bottom: (page.top + page.height) * view.scale - view.scrollY,
    };
};

const expectPageInScoreArea = (index: number) => {
    const { top, bottom } = pageBounds(index);
    expect(bottom).toBeGreaterThan(0);
    expect(top).toBeLessThan(viewport.height);
};

beforeEach(() => {
    pageSizes = LANDSCAPE_PAGES;
    viewport.width = 390;
    viewport.height = 620;
    wideToolbarHeight = 54;
    resizeCallbacks.length = 0;
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(cb: ResizeObserverCallback) {
                resizeCallbacks.push(cb);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => viewport.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewport.height);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.className.includes('h-[var(--safe-bottom)]')) {
            return DOMRect.fromRect({ x: 0, y: viewport.height, width: viewport.width, height: 0 });
        }
        if (this.hasAttribute('data-ui-overlay') && this.querySelector('button[aria-label="Pen"]') !== null) {
            return viewport.width < SM_BREAKPOINT
                ? DOMRect.fromRect({ x: 0, y: viewport.height - 12 - 54, width: viewport.width, height: 54 })
                : DOMRect.fromRect({ x: 0, y: 12, width: viewport.width, height: wideToolbarHeight });
        }
        return DOMRect.fromRect({ x: 0, y: 0, ...viewport });
    });
    useViewerStore.setState({ pageColumns: 2, spreadCover: false });
    useViewerStore.getState().resetView({ scale: 1, scrollX: 0, scrollY: 0 });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('PdfViewport during a transient empty measurement', () => {
    it('waits for real dimensions on first mount', async () => {
        viewport.height = 0;
        render(<PdfViewport docId="initially-hidden" readOnly />);
        expect(screen.queryByTestId('page-0')).toBeNull();
        resizeTo(390, 620);
        expect(await screen.findByTestId('page-0')).toBeVisible();
    });

    it('retains the painted canvas across empty sizes and handles the next real resize', async () => {
        render(<PdfViewport docId="transient-resize" readOnly />);
        const first = await screen.findByTestId('page-0');
        const initial = useViewerStore.getState().view;
        for (const [width, height] of [
            [0, 620],
            [390, 0],
            [0, 0],
            [390, 620],
        ] as const) {
            resizeTo(width, height);
            expect(screen.getByTestId('page-0')).toBe(first);
            expect(useViewerStore.getState().view).toEqual(initial);
        }
        resizeTo(844, 320);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(initial.scale));
        expectPageInScoreArea(0);
    });
});

describe('PdfViewport rotating a phone into two pages', () => {
    it('keeps the page being read in the score area', async () => {
        render(<PdfViewport docId="doc-rotate-two-pages" readOnly />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 2 / 6'));

        resizeTo(844, 320);

        await waitFor(() => expectPageInScoreArea(1));
    });

    it('keeps the page being read in the score area rotating back to one page', async () => {
        viewport.width = 844;
        viewport.height = 320;
        render(<PdfViewport docId="doc-rotate-one-page" readOnly />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expectPageInScoreArea(4));

        resizeTo(390, 620);

        await waitFor(() => expectPageInScoreArea(4));
    });

    it('keeps the page being read in the score area in the editable viewer', async () => {
        pageSizes = MIXED_LETTER_PAGES;
        render(<PdfViewport docId="doc-rotate-editable-two-pages" />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 2 / 6'));

        resizeTo(844, 320);

        await waitFor(() => {
            expectPageInScoreArea(1);
            expect(pageBounds(1).top).toBeGreaterThan(0);
        });
    });

    it('keeps the page being read in the score area rotating back to one page in the editable viewer', async () => {
        pageSizes = MIXED_LETTER_PAGES;
        viewport.width = 844;
        viewport.height = 320;
        render(<PdfViewport docId="doc-rotate-editable-one-page" />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 3 / 6'));

        resizeTo(390, 620);

        await waitFor(() => expectPageInScoreArea(2));
    });

    it('keeps the current page across a round-trip rotation in the editable viewer', async () => {
        pageSizes = MIXED_LETTER_PAGES;
        render(<PdfViewport docId="doc-rotate-editable-round-trip" />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 2 / 6'));

        resizeTo(844, 320);
        await waitFor(() => {
            expectPageInScoreArea(1);
            expect(pageBounds(1).top).toBeGreaterThan(0);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 3 / 6'));

        resizeTo(390, 620);
        await waitFor(() => expectPageInScoreArea(2));
    });

    it('reflects steady-state noticeInset changes before rotating in the editable viewer', async () => {
        pageSizes = MIXED_LETTER_PAGES;
        const { rerender } = render(<PdfViewport docId="doc-rotate-editable-notice" noticeInset={0} />);
        await waitFor(() => expect(useViewerStore.getState().view.scale).not.toBe(1));

        rerender(<PdfViewport docId="doc-rotate-editable-notice" noticeInset={280} />);
        fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
        await waitFor(() => expect(screen.getByText(/^p\. \d+ \/ 6$/)).toHaveTextContent('p. 3 / 6'));

        resizeTo(844, 320);

        await waitFor(() => {
            expectPageInScoreArea(2);
            expect(pageBounds(2).top).toBeGreaterThan(0);
        });
    });
});

describe('PdfViewport rotating a phone while playing', () => {
    const TICK = 480;
    const COVERED_TOP = 120;

    afterEach(() => useViewerStore.getState().resetPlayback());

    const rotateWhilePlaying = () => {
        const frames = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        let now = 10_000;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            nextId += 1;
            frames.set(nextId, callback);
            return nextId;
        });
        vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const advance = (ms: number) => {
            now += ms;
            act(() => {
                const due = [...frames.values()];
                frames.clear();
                due.forEach((callback) => callback(now));
            });
        };
        const playback = {
            score: tinyScore,
            getEngine: () => ({ getPositionTicks: () => TICK }) as unknown as PlaybackEngine,
        };
        const viewer = (noticeInset: number) => (
            <PdfViewport docId="doc-rotate-playing" noticeInset={noticeInset} playback={playback} />
        );
        const { rerender } = render(viewer(0));
        advance(0);
        act(() => useViewerStore.getState().setPlaybackStatus('playing'));
        advance(10_000);
        resizeTo(844, 320);
        advance(16);
        return { advance, showNotice: (inset: number) => rerender(viewer(inset)) };
    };

    const systemTop = () => {
        const rect = playheadRect(tinyScore, TICK)!;
        const { top, bottom } = pageBounds(rect.pageIndex);
        return top + rect.y0 * (bottom - top);
    };

    it('leaves the music in place when a notice arrives on the next frame', () => {
        const { advance, showNotice } = rotateWhilePlaying();
        const { view } = useViewerStore.getState();
        expect(systemTop()).toBeLessThan(COVERED_TOP);
        showNotice(COVERED_TOP);
        advance(16);
        advance(400);
        expect(useViewerStore.getState().view).toEqual(view);
    });

    it('moves the music clear of a toolbar that wraps on the next frame', () => {
        const { advance } = rotateWhilePlaying();
        expect(systemTop()).toBeLessThan(COVERED_TOP);
        wideToolbarHeight = COVERED_TOP - 12;
        resizeTo(844, 320);
        advance(16);
        advance(400);
        expect(systemTop()).toBeGreaterThanOrEqual(COVERED_TOP);
    });
});
