import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import { createRef, StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { Studio, type StudioGuideProps, type StudioProps } from '@/features/playback/studio/Studio';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import { LOADING_VALUE, PdfContext } from '@/features/viewer/pdf/pdfContext';
import { useViewerStore } from '@/state/store';

vi.mock('@/features/playback/PlaybackEngine', () => ({ PlaybackEngine: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ getDocument: vi.fn(), RenderingCancelledException: class extends Error {} }));

const studio = (props: Partial<StudioProps> = {}) => (
    <Studio score={tinyScore} title="Study" getEngine={() => null} onClose={vi.fn()} {...props} />
);

const back = () => screen.getByRole('button', { name: 'Back to score' });

beforeEach(() => {
    useViewerStore.getState().resetPlayback();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(private readonly notify: ResizeObserverCallback) {}
            observe() {
                const contentRect = new DOMRect(0, 0, 900, 300);
                this.notify([{ contentRect } as ResizeObserverEntry], this as unknown as ResizeObserver);
            }
            disconnect() {}
        },
    );
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Studio', () => {
    it('follows one engine position in the guide, PDF strip and seek rail using the supplied document', async () => {
        const getPositionTicks = vi.fn(() => 2400);
        const engine = { getPositionTicks, getLoop: () => null } as unknown as PlaybackEngine;
        const page = { width: 600, height: 800 };
        const getPage = vi.fn(async () => ({
            getViewport: () => page,
            render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        }));
        const doc = { getPage } as unknown as PDFDocumentProxy;
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const guide = vi.fn((_props: StudioGuideProps) => null);
        const { container } = render(
            <PdfContext.Provider value={{ doc, pageSizes: [page, page], status: 'ready', error: null }}>
                {studio({ getEngine: () => engine, guide })}
            </PdfContext.Provider>,
        );
        await act(async () => undefined);

        const checkPosition = (tick: number) => {
            const snapshot = studioSnapshotAt(tinyScore, tick, 1920, null);
            expect(guide.mock.lastCall?.[0].snapshot).toEqual(snapshot);
            expect(
                container.querySelector(`canvas[data-strip-page="${snapshot.pageAnchor!.pageIndex}"]`),
            ).toBeVisible();
            const line = container.querySelector<HTMLElement>('[data-strip-playhead]');
            expect(parseFloat(line!.style.left)).toBeCloseTo(snapshot.pageAnchor!.x * 100);
            expect(screen.getByRole('slider', { name: 'Seek position' })).toHaveValue(String(tick));
        };
        checkPosition(2400);
        fireEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
        expect(guide.mock.lastCall?.[0]).toMatchObject({ muteLH: true, muteRH: false, reducedMotion: true });

        getPositionTicks.mockReturnValue(6240);
        act(() => vi.advanceTimersToNextFrame());
        checkPosition(6240);
        getPositionTicks.mockReturnValue(8160);
        act(() => useViewerStore.getState().setPlaybackStatus('playing'));
        await act(async () => vi.advanceTimersToNextFrame());
        checkPosition(8160);
        expect(getPage.mock.calls).toEqual([[1], [2]]);
        expect(PlaybackEngine).not.toHaveBeenCalled();
        expect(getDocument).not.toHaveBeenCalled();
    });

    it('leaves out the guide area when no renderer is installed', () => {
        const { container } = render(<PdfContext.Provider value={LOADING_VALUE}>{studio()}</PdfContext.Provider>);
        expect(container.querySelector('[data-studio-guide]')).toBeNull();
    });

    it('respects a handled Escape and returns focus to a remounted trigger on Escape', () => {
        const returnFocusTo = createRef<HTMLButtonElement>();
        const onClose = vi.fn();
        const view = render(
            <PdfContext.Provider value={LOADING_VALUE}>{studio({ onClose, returnFocusTo })}</PdfContext.Provider>,
        );
        const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        handled.preventDefault();
        fireEvent(back(), handled);
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.keyDown(back(), { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
        view.rerender(<button ref={returnFocusTo}>Studio</button>);
        expect(returnFocusTo.current).toHaveFocus();
    });

    it('focuses Back to score on entry and restores the previous focus on click', () => {
        const onClose = vi.fn();
        const host = (open: boolean) => (
            <StrictMode>
                <button>Studio</button>
                <PdfContext.Provider value={LOADING_VALUE}>{open && studio({ onClose })}</PdfContext.Provider>
            </StrictMode>
        );
        const view = render(host(false));
        const trigger = screen.getByRole('button', { name: 'Studio' });
        trigger.focus();
        view.rerender(host(true));
        expect(back()).toHaveFocus();
        fireEvent.click(back());
        expect(onClose).toHaveBeenCalledTimes(1);
        view.rerender(host(false));
        expect(trigger).toHaveFocus();
    });

    it('leaves focus alone on incidental unmount', () => {
        const returnFocusTo = createRef<HTMLButtonElement>();
        render(<button ref={returnFocusTo}>Studio</button>);
        const view = render(
            <PdfContext.Provider value={LOADING_VALUE}>{studio({ returnFocusTo })}</PdfContext.Provider>,
        );
        view.unmount();
        expect(returnFocusTo.current).not.toHaveFocus();
    });
});
