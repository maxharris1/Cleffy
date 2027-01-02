import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import { Component, createRef, lazy, StrictMode, Suspense, useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PIANO_ANCHORS } from '@/features/playback/pianoSampler';
import { PlaybackEngine, type AudioContextLike, type LoopRegion } from '@/features/playback/PlaybackEngine';
import { buildTempoMap, measureEndTick, measureStartTick, tickAtSeconds } from '@/features/playback/scoreTime';
import { setLocalPiano } from '@/features/playback/studio/localPiano';
import {
    PitchHandReadout,
    Studio,
    type StudioGuideProps,
    type StudioGuideRenderer,
    type StudioProps,
} from '@/features/playback/studio/Studio';
import { studioPitchRange, studioSnapshotAt, type StudioKeyEvent } from '@/features/playback/studio/timeline';
import { LOADING_VALUE, PdfContext } from '@/features/viewer/pdf/pdfContext';
import { useViewerStore, type PlaybackStatus } from '@/state/store';
import { HAND_LH, HAND_RH, type ScoreData, type ScoreNote } from '@/types/scoreData';

vi.mock('@/features/playback/PlaybackEngine', () => ({ PlaybackEngine: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ getDocument: vi.fn(), RenderingCancelledException: class extends Error {} }));

const studio = (props: Partial<StudioProps> = {}) => (
    <Studio score={tinyScore} title="Study" getEngine={() => null} onClose={vi.fn()} {...props} />
);

const LazyStudio = lazy(() => import('@/features/playback/studio/Studio').then((m) => ({ default: m.Studio })));

const inViewer = (props: Partial<StudioProps> = {}) => (
    <PdfContext.Provider value={LOADING_VALUE}>{studio(props)}</PdfContext.Provider>
);

const positionAt = (tick: number) => ({ tick, seconds: tick / 960, bpm: 120 });

const engineAt = (tick: number, loop: LoopRegion | null = null, audibleFromTick = loop?.startTick ?? 0) => {
    let current = tick;
    const getPositionTicks = vi.fn(() => current);
    const engine = {
        getPositionTicks,
        getPosition: () => positionAt(getPositionTicks()),
        getLoop: () => loop,
        getAudibleFromTick: () => audibleFromTick,
    } as unknown as PlaybackEngine;
    return {
        getPositionTicks,
        setTick: (next: number) => {
            current = next;
        },
        engine,
    };
};

const hand = (name: 'Left' | 'Right') => screen.getByRole('group', { name: `${name} hand guide` });

const pitches = (name: 'Left' | 'Right') =>
    within(hand(name))
        .getAllByRole('definition')
        .map((row) => row.textContent);

const back = () => screen.getByRole('button', { name: 'Back to score' });

const seekRail = () => screen.getByRole('slider', { name: 'Seek position' });

const guideArea = () => document.querySelector('[data-studio-guide]');

const shownStripPage = () => document.querySelector('canvas[data-strip-page]')?.getAttribute('data-strip-page');

const PAGE = { width: 600, height: 800 };

const TWO_PAGES = {
    doc: {
        getPage: async () => ({
            getViewport: () => PAGE,
            render: () => ({ promise: Promise.resolve(), cancel: () => undefined }),
        }),
    } as unknown as PDFDocumentProxy,
    pageSizes: [PAGE, PAGE],
    status: 'ready' as const,
    error: null,
};

const unplaced = (...indexes: number[]): ScoreData => ({
    ...tinyScore,
    measures: tinyScore.measures.map((measure, i) =>
        indexes.includes(i) ? { ...measure, page: -1, sys: -1 } : measure,
    ),
});

const staticPage = () => screen.queryByText('Static page');

const headerStatuses = () => within(screen.getByRole('banner')).getAllByRole('status');

class HostBoundary extends Component<{ children: ReactNode }> {
    state = { crashed: false };
    static getDerivedStateFromError() {
        return { crashed: true };
    }
    render() {
        return this.state.crashed ? <p>Host crashed</p> : this.props.children;
    }
}

const inHost = (props: Partial<StudioProps>) => (
    <HostBoundary>
        <Suspense fallback={null}>
            <PdfContext.Provider value={TWO_PAGES}>{studio(props)}</PdfContext.Provider>
        </Suspense>
    </HostBoundary>
);

const stubReducedMotion = (matches: boolean) => {
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: matches && query === '(prefers-reduced-motion: reduce)',
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }));
    return (next: boolean) =>
        act(async () => {
            matches = next;
            listeners.forEach((listener) => listener());
        });
};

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
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setLocalPiano(null);
});

describe('Studio', () => {
    it('follows one engine position in the guide, PDF strip and seek rail using the supplied document', async () => {
        const { engine, getPositionTicks } = engineAt(2400);
        const page = { width: 600, height: 800 };
        const getPage = vi.fn(async () => ({
            getViewport: () => page,
            render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        }));
        const doc = { getPage } as unknown as PDFDocumentProxy;
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        stubReducedMotion(true);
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
            expect(staticPage()).toBeNull();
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

    it('reads out each hand by default, without drawing an instrument', () => {
        const { engine, getPositionTicks } = engineAt(480);
        const { container } = render(inViewer({ getEngine: () => engine }));
        expect(pitches('Right')).toEqual(['E5 G5', 'F5']);
        expect(pitches('Left')).toEqual(['C3', '—']);

        getPositionTicks.mockReturnValue(8160);
        act(() => vi.advanceTimersToNextFrame());
        expect(pitches('Right')).toEqual(['C6', 'B5 A5 G5']);
        expect(pitches('Left')).toEqual(['C2', '—']);

        const guide = container.querySelector('[data-studio-guide]')!;
        expect(guide).toContainElement(screen.getByRole('region', { name: 'Pitch and hand guide' }));
        expect(guide.querySelectorAll('canvas, svg, img')).toHaveLength(0);
    });

    it('reads out the pickup after a seek to before the loop, and drops its tails inside the loop', async () => {
        const { PlaybackEngine: RealEngine } = await vi.importActual<{ PlaybackEngine: typeof PlaybackEngine }>(
            '@/features/playback/PlaybackEngine',
        );
        const engine = new RealEngine({ score: tinyScore, bpm: 96, onStatus: vi.fn() });
        engine.setLoop({ startTick: 4320, endTick: 8160 });
        engine.seek(4800);
        render(inViewer({ getEngine: () => engine }));
        expect(pitches('Right')).toEqual(['—', 'D5']);
        expect(pitches('Left')).toEqual(['C3', 'F2']);

        engine.seek(0);
        act(() => vi.advanceTimersToNextFrame());
        expect(pitches('Right')).toEqual(['C5', 'E5 G5 F5']);
        expect(pitches('Left')).toEqual(['—', 'C3']);
    });

    it('gives the guide area to a supplied renderer', () => {
        const { container } = render(inViewer({ guide: () => <p>Supplied guide</p> }));
        expect(container.querySelector('[data-studio-guide]')).toHaveTextContent(/^Supplied guide$/);
    });

    it('keeps the pitches of a muted hand in the guide', () => {
        const { engine } = engineAt(1440);
        render(inViewer({ getEngine: () => engine }));
        for (const [name, now, next] of [
            ['Left', 'C3', 'G2'],
            ['Right', 'F5', 'A5'],
        ] as const) {
            expect(within(hand(name)).queryByText('Muted')).toBeNull();
            fireEvent.click(screen.getByRole('button', { name: `Mute ${name.toLowerCase()} hand` }));
            expect(within(hand(name)).getByText('Muted')).toBeVisible();
            expect(pitches(name)).toEqual([now, next]);
        }
    });

    it('sorts a chord, drops unisons and stops at four upcoming notes', () => {
        const event = (pitch: number, startTick: number): StudioKeyEvent => ({
            noteIndex: 0,
            pitch,
            hand: 0,
            startTick,
            endTick: startTick + 480,
        });
        const snapshot = {
            ...studioSnapshotAt(tinyScore, 0, 0),
            active: [event(67, 0), event(61, 0), event(67, 0)],
            upcoming: [event(72, 960), event(64, 480), event(60, 480), event(60, 480), event(60, 960), event(74, 1440)],
        };
        render(
            <PitchHandReadout
                snapshot={snapshot}
                elapsedSeconds={0}
                bpm={120}
                pitchRange={null}
                muteRH={false}
                muteLH={false}
                reducedMotion={false}
            />,
        );
        expect(pitches('Right')).toEqual(['C#4 G4', 'C4 E4 C4 C5']);
        expect(pitches('Left')).toEqual(['—', '—']);
    });

    it('stops the frame loop and its store and Escape listeners on unmount', () => {
        const { engine, getPositionTicks } = engineAt(480);
        const onClose = vi.fn();
        const request = vi.spyOn(window, 'requestAnimationFrame');
        const cancel = vi.spyOn(window, 'cancelAnimationFrame');
        const listeners = new Set<unknown>();
        const { subscribe } = useViewerStore;
        vi.spyOn(useViewerStore, 'subscribe').mockImplementation((listener) => {
            const unsubscribe = subscribe(listener);
            listeners.add(listener);
            return () => {
                unsubscribe();
                listeners.delete(listener);
            };
        });
        useViewerStore.getState().setPlaybackStatus('playing');
        const view = render(inViewer({ getEngine: () => engine, onClose }));
        act(() => vi.advanceTimersToNextFrame());
        act(() => vi.advanceTimersToNextFrame());
        expect(request).toHaveBeenCalledTimes(3);
        expect(listeners.size).toBe(1);
        const pending = request.mock.results.at(-1)!.value;

        view.unmount();
        expect(cancel).toHaveBeenCalledWith(pending);
        expect(listeners.size).toBe(0);
        request.mockClear();
        getPositionTicks.mockClear();

        const store = useViewerStore.getState();
        store.setPlaybackStatus('paused');
        store.setPlaybackStatus('playing');
        store.setLoopRange({ a: 0, b: 1 });
        useViewerStore.setState((state) => ({ playheadEpoch: state.playheadEpoch + 1 }));
        vi.advanceTimersToNextFrame();
        fireEvent.keyDown(window, { key: 'Escape' });
        expect(request).not.toHaveBeenCalled();
        expect(getPositionTicks).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('does not restart the frame loop when a frame itself unmounts Studio', () => {
        const { engine } = engineAt(480);
        const request = vi.spyOn(window, 'requestAnimationFrame');
        useViewerStore.getState().setPlaybackStatus('playing');
        const view = render(inViewer({ getEngine: () => engine }));
        const unsubscribe = useViewerStore.subscribe((state, prev) => {
            if (state.currentMeasureIndex !== prev.currentMeasureIndex) view.unmount();
        });
        request.mockClear();
        vi.advanceTimersToNextFrame();
        unsubscribe();
        expect(screen.queryByRole('region', { name: 'Studio' })).toBeNull();
        expect(request).not.toHaveBeenCalled();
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

    it('gives a test guide the whole-score pitch range before the first note', () => {
        const score: ScoreData = {
            ...tinyScore,
            notes: [
                { t: 0, d: 480, p: 60, h: HAND_RH },
                { t: 0, d: 480, p: 64, h: HAND_RH },
                { t: 0, d: 480, p: 48, h: HAND_LH },
                { t: 480, d: 480, p: 67, h: HAND_RH },
                { t: 8160, d: 480, p: 21, h: HAND_LH },
                { t: 9600, d: 480, p: 108, h: HAND_RH },
            ],
        };
        const before = structuredClone(score);
        const { engine } = engineAt(0);
        const guide = vi.fn((_props: StudioGuideProps) => null);

        render(inViewer({ score, getEngine: () => engine, guide }));

        const first = guide.mock.calls[0]?.[0];
        expect(first?.pitchRange).toEqual({ lowest: 21, highest: 108 });
        expect(first?.snapshot.active.map((event) => event.pitch)).not.toContain(21);
        expect(first?.snapshot.active.map((event) => event.pitch)).not.toContain(108);
        expect(first?.snapshot.upcoming.map((event) => event.pitch)).not.toContain(21);
        expect(first?.snapshot.upcoming.map((event) => event.pitch)).not.toContain(108);
        expect(first?.snapshot).toEqual(studioSnapshotAt(score, 0, score.ticksPerQuarter * 4, null, 0));
        expect(score).toEqual(before);
    });

    it('keeps the guide range across seeks, loops, repeats and hand mutes and recomputes it for a new score', () => {
        const repeatedBar = {
            n: 1,
            srcIndex: 0,
            tick: 0,
            dTicks: 1920,
            page: 0,
            sys: 0,
            x0: 0.08,
            x1: 0.5,
        };
        const score: ScoreData = {
            ...tinyScore,
            version: 3,
            measures: [
                repeatedBar,
                { ...repeatedBar, tick: 1920 },
                { ...repeatedBar, n: 2, srcIndex: 1, tick: 3840, x0: 0.5, x1: 0.92 },
                { ...repeatedBar, n: 3, srcIndex: 2, tick: 5760, sys: 1, x0: 0.08, x1: 0.5 },
                { ...repeatedBar, n: 4, srcIndex: 3, tick: 7680, sys: 1, x0: 0.5, x1: 0.92 },
            ],
            notes: [
                { t: 0, d: 480, p: 60, h: HAND_RH },
                { t: 0, d: 480, p: 48, h: HAND_LH },
                { t: 480, d: 480, p: 21, h: HAND_LH },
                { t: 1920, d: 480, p: 64, h: HAND_RH },
                { t: 3840, d: 480, p: 67, h: HAND_RH },
                { t: 8160, d: 480, p: 108, h: HAND_RH },
            ],
            totalTicks: 9600,
        };
        let tick = 0;
        let loop: LoopRegion | null = null;
        let audibleFrom = 0;
        const engine = {
            getPosition: () => positionAt(tick),
            getLoop: () => loop,
            getAudibleFromTick: () => audibleFrom,
        } as unknown as PlaybackEngine;
        const guide = vi.fn((_props: StudioGuideProps) => null);

        const view = render(inViewer({ score, getEngine: () => engine, guide }));
        const initialRange = guide.mock.calls[0]?.[0].pitchRange;
        expect(initialRange).toEqual({ lowest: 21, highest: 108 });

        tick = 2400;
        act(() => vi.advanceTimersToNextFrame());
        expect(guide.mock.lastCall?.[0].snapshot).toMatchObject({ performedIndex: 1, printedIndex: 0 });
        expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);

        tick = 480;
        act(() => {
            useViewerStore.setState((state) => ({ playheadEpoch: state.playheadEpoch + 1 }));
            vi.advanceTimersToNextFrame();
        });
        expect(guide.mock.lastCall?.[0].snapshot).toMatchObject({ performedIndex: 0, printedIndex: 0 });
        expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);

        loop = { startTick: 1920, endTick: 5760 };
        audibleFrom = 1920;
        tick = 2400;
        act(() => {
            useViewerStore.getState().setLoopRange({ a: 1, b: 2 });
            vi.advanceTimersToNextFrame();
        });
        const loopedSnapshot = guide.mock.lastCall?.[0].snapshot;
        expect([...(loopedSnapshot?.active ?? []), ...(loopedSnapshot?.upcoming ?? [])].map((e) => e.pitch)).toEqual([
            67,
        ]);
        expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);

        tick = 1920;
        act(() => {
            useViewerStore.setState((state) => ({ playheadEpoch: state.playheadEpoch + 1 }));
            vi.advanceTimersToNextFrame();
        });
        expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);

        fireEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
        fireEvent.click(screen.getByRole('button', { name: 'Mute right hand' }));
        act(() => vi.advanceTimersToNextFrame());
        expect(guide.mock.lastCall?.[0]).toMatchObject({ muteLH: true, muteRH: true });
        expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);

        const replacement: ScoreData = {
            ...tinyScore,
            notes: [
                { t: 0, d: 480, p: 30, h: HAND_LH },
                { t: 480, d: 480, p: 90, h: HAND_RH },
            ],
        };
        view.rerender(inViewer({ score: replacement, getEngine: () => engine, guide }));
        expect(guide.mock.lastCall?.[0].pitchRange).toEqual({ lowest: 30, highest: 90 });

        view.rerender(inViewer({ score: { ...tinyScore, notes: [] }, getEngine: () => engine, guide }));
        expect(guide.mock.lastCall?.[0].pitchRange).toBeNull();
    });

    it('builds the range inside the existing note index with 20,000 notes', () => {
        const count = 20_000;
        const notes: ScoreNote[] = Array.from({ length: count }, (_, i) => ({
            t: i * 480,
            d: 480,
            p: i === 15_000 ? 21 : i === 18_001 ? 108 : 60,
            h: i % 2 === 0 ? HAND_LH : HAND_RH,
        }));
        const countReads = () => {
            let reads = 0;
            const proxy = new Proxy(notes, {
                get(target, key, receiver) {
                    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
                    return Reflect.get(target, key, receiver);
                },
            });
            return {
                proxy,
                get reads() {
                    return reads;
                },
                reset: () => {
                    reads = 0;
                },
            };
        };

        const base: Omit<ScoreData, 'notes'> = {
            ...tinyScore,
            totalTicks: count * 480,
        };
        const baseline = countReads();
        const baselineScore: ScoreData = { ...base, notes: baseline.proxy };
        studioSnapshotAt(baselineScore, 0, baselineScore.ticksPerQuarter * 4, null, 0);
        const snapshotMountReads = baseline.reads;

        const mounted = countReads();
        const score: ScoreData = { ...base, notes: mounted.proxy };
        let tick = 0;
        const engine = {
            getPosition: () => positionAt(tick),
            getLoop: () => null,
            getAudibleFromTick: () => 0,
        } as unknown as PlaybackEngine;
        const guide = vi.fn((_props: StudioGuideProps) => null);

        render(inViewer({ score, getEngine: () => engine, guide }));

        const initialRange = guide.mock.calls[0]?.[0].pitchRange;
        expect(initialRange).toEqual({ lowest: 21, highest: 108 });
        expect(mounted.reads).toBeGreaterThanOrEqual(count);
        expect(mounted.reads - snapshotMountReads).toBeLessThanOrEqual(1);

        act(() => useViewerStore.getState().setPlaybackStatus('playing'));
        let totalFrameReads = 0;
        for (let step = 1; step <= 16; step++) {
            mounted.reset();
            tick = step * 480;
            act(() => vi.advanceTimersToNextFrame());
            const frameReads = mounted.reads;
            expect(frameReads).toBeLessThan(150);
            totalFrameReads += frameReads;
            expect(guide.mock.lastCall?.[0].snapshot.tick).toBe(tick);
            expect(guide.mock.lastCall?.[0].pitchRange).toBe(initialRange);
        }
        expect(totalFrameReads).toBeLessThan(count / 10);
    });

    describe('passing elapsed time and practice BPM to the guide', () => {
        const START = 0.08;
        const score: ScoreData = {
            ...tinyScore,
            defaultBpm: 120,
            timeSignatures: [{ tick: 0, num: 4, den: 4 }],
            totalTicks: 3840,
            holds: [{ tick: 960, beats: 3 }],
            notes: [0, 960, 1440].map((t) => ({ t, d: 240, p: 60, h: t === 0 ? HAND_LH : HAND_RH })),
            measures: [
                { n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0.1, x1: 0.5 },
                { n: 2, tick: 1920, dTicks: 1920, page: 0, sys: 0, x0: 0.5, x1: 0.9 },
            ],
        };

        const silentAudio = () => {
            const starts: number[] = [];
            const param = () => ({ value: 1, setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() });
            const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), stop: vi.fn(), onended: null });
            const ctx = {
                currentTime: 0,
                sampleRate: 48000,
                state: 'running',
                destination: {},
                createGain: () => ({ ...node(), gain: param() }),
                createBufferSource: () => ({
                    ...node(),
                    buffer: null,
                    playbackRate: param(),
                    start: (when = 0) => starts.push(when),
                }),
                createOscillator: () => ({ ...node(), frequency: param(), start: vi.fn() }),
                decodeAudioData: async () => ({}) as AudioBuffer,
                resume: async () => undefined,
                close: async () => undefined,
            } satisfies AudioContextLike;
            return { ctx, starts };
        };

        const teardown: Array<() => void> = [];

        beforeEach(() => {
            vi.useFakeTimers({
                toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval'],
            });
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
            useViewerStore.getState().setBpm(120);
        });

        afterEach(() => {
            cleanup();
            teardown.splice(0).forEach((undo) => undo());
        });

        const realEngine = async () => {
            const { PlaybackEngine: RealEngine } = await vi.importActual<{ PlaybackEngine: typeof PlaybackEngine }>(
                '@/features/playback/PlaybackEngine',
            );
            const { ctx, starts } = silentAudio();
            const store = useViewerStore.getState();
            const engine = new RealEngine({
                score,
                bpm: 120,
                onStatus: store.setPlaybackStatus,
                onPositionJump: store.notePlayheadJump,
                createContext: () => ctx,
                loadBuffers: async () =>
                    new Map(
                        PIANO_ANCHORS.map((midi) => [
                            midi,
                            { buffer: {} as AudioBuffer, onsetSec: 0, attackLagSec: 0 },
                        ]),
                    ),
            });
            const unsubscribe = useViewerStore.subscribe((state, prev) => {
                if (state.bpm !== prev.bpm) engine.setBpm(state.bpm);
                if (state.loopRange !== prev.loopRange) {
                    engine.setLoop(
                        state.loopRange && {
                            startTick: measureStartTick(score.measures, state.loopRange.a),
                            endTick: measureEndTick(score.measures, state.loopRange.b),
                        },
                    );
                }
            });
            teardown.push(unsubscribe, () => engine.destroy());

            const play = () => act(async () => engine.play());
            const frame = () => act(async () => vi.advanceTimersToNextFrame());
            const frameAt = async (time: number) => {
                while (time - ctx.currentTime > 1 / 60) {
                    ctx.currentTime += 1 / 60;
                    await frame();
                }
                ctx.currentTime = time;
                await frame();
            };
            return { engine, ctx, starts, play, frame, frameAt };
        };

        const spyGuide = () => vi.fn((_props: StudioGuideProps) => null);
        type GuideSpy = ReturnType<typeof spyGuide>;

        const open = async (guide: GuideSpy, engine: PlaybackEngine | null, onClose = vi.fn()) => {
            const view = render(inHost({ score, guide, getEngine: () => engine, onClose }));
            await act(async () => undefined);
            return view;
        };

        const latest = (guide: GuideSpy) => guide.mock.lastCall![0];

        const sampled = (tick: number, elapsedSeconds: number, bpm: number) =>
            expect.objectContaining({
                snapshot: expect.objectContaining({ tick: expect.closeTo(tick, 6) }),
                elapsedSeconds: expect.closeTo(elapsedSeconds, 6),
                bpm,
            });

        const expectAllCoherent = (guide: GuideSpy) => {
            for (const [{ snapshot, elapsedSeconds, bpm }] of guide.mock.calls) {
                const map = buildTempoMap(score, bpm / 120, bpm);
                expect(tickAtSeconds(map, elapsedSeconds)).toBeCloseTo(snapshot.tick, 4);
            }
        };

        const setBpm = (bpm: number) => act(() => useViewerStore.getState().setBpm(bpm));
        const mute = (name: 'left' | 'right') =>
            fireEvent.click(screen.getByRole('button', { name: `Mute ${name} hand` }));
        const playheadX = () =>
            parseFloat(document.querySelector<HTMLElement>('[data-strip-playhead]')!.style.left) / 100;

        it('tells two frames of one hold apart while the strip stays on the held beat', async () => {
            const { engine, play, frame, frameAt } = await realEngine();
            const guide = spyGuide();
            await open(guide, engine);
            await play();
            for (const seconds of [1.125, 2.375]) {
                await frameAt(START + seconds);
                expect(latest(guide)).toEqual(sampled(960, seconds, 120));
                expect(latest(guide).snapshot).toEqual(studioSnapshotAt(score, 960, 1920));
                expect(playheadX()).toBeCloseTo(latest(guide).snapshot.pageAnchor!.x);
            }

            const request = vi.spyOn(window, 'requestAnimationFrame');
            await frame();
            expect(request).toHaveBeenCalledTimes(1);
            expectAllCoherent(guide);
        });

        it.each([
            { place: 'on a normal beat', tick: 480, seconds: 0.5 },
            { place: 'halfway through a hold', tick: 960, seconds: 1.75 },
        ])('keeps the prior sample through a mute render after a tempo change $place', async ({ tick, seconds }) => {
            stubReducedMotion(true);
            const { engine, play, frame, frameAt } = await realEngine();
            const guide = spyGuide();
            await open(guide, engine);
            await play();
            await frameAt(START + seconds);
            const prior = latest(guide);
            expect(prior).toEqual(sampled(tick, seconds, 120));

            guide.mockClear();
            setBpm(60);
            mute('left');
            mute('right');
            expect(engine.getBpm()).toBe(60);
            expect(latest(guide)).toEqual({ ...prior, muteLH: true, muteRH: true });
            expect(latest(guide).snapshot).toBe(prior.snapshot);

            await frame();
            expect(latest(guide)).toEqual(sampled(tick, seconds * 2, 60));
            expect(latest(guide)).toMatchObject({ muteLH: true, muteRH: true, reducedMotion: true });
            expectAllCoherent(guide);
        });

        it('rests at zero with the practice BPM while there is no engine', async () => {
            const guide = spyGuide();
            await open(guide, null);
            act(() => vi.advanceTimersToNextFrame());
            expect(latest(guide)).toEqual(sampled(0, 0, 120));

            setBpm(60);
            mute('left');
            expect(latest(guide)).toEqual(sampled(0, 0, 120));
            act(() => vi.advanceTimersToNextFrame());
            expect(latest(guide)).toEqual(sampled(0, 0, 60));
        });

        it('refreshes once for a tempo change at rest, then stops scheduling', async () => {
            const { engine, frame } = await realEngine();
            engine.seek(960);
            const guide = spyGuide();
            await open(guide, engine);
            await frame();
            expect(latest(guide)).toEqual(sampled(960, 1, 120));

            const request = vi.spyOn(window, 'requestAnimationFrame');
            const getPosition = vi.spyOn(engine, 'getPosition');
            guide.mockClear();
            setBpm(60);
            for (let i = 0; i < 5; i++) await frame();
            expect(guide.mock.calls).toEqual([[sampled(960, 2, 60), undefined]]);
            expect(request).toHaveBeenCalledTimes(1);
            expect(getPosition).toHaveBeenCalledTimes(1);
        });

        it('reopens on a half-finished hold after a slowdown and plays only what remains', async () => {
            const { engine, ctx, starts, play, frame, frameAt } = await realEngine();
            const first = spyGuide();
            const view = await open(
                first,
                engine,
                vi.fn(() => view.unmount()),
            );
            await play();
            await frameAt(START + 1.75);
            act(() => engine.pause());
            expect(latest(first)).toEqual(sampled(960, 1.75, 120));
            setBpm(60);
            await frame();
            expect(latest(first)).toEqual(sampled(960, 3.5, 60));
            fireEvent.click(back());
            expect(screen.queryByRole('region', { name: 'Studio' })).toBeNull();

            const reopened = spyGuide();
            await open(reopened, engine);
            expect(reopened.mock.calls[0]?.[0]).toEqual(sampled(960, 3.5, 60));

            ctx.currentTime = 10;
            starts.length = 0;
            await play();
            await frameAt(10 + START + 1.49);
            expect(latest(reopened)).toEqual(sampled(960, 4.99, 60));
            await frameAt(10 + START + 1.55);
            expect(latest(reopened)).toEqual(sampled(984, 5.05, 60));
            await frameAt(10 + START + 2.5);
            expect(starts.at(-1)).toBeCloseTo(10 + START + 2.5, 6);
            expectAllCoherent(first);
            expectAllCoherent(reopened);
        });

        it('keeps the elapsed fraction and the next attack in time through a live slowdown', async () => {
            const { engine, starts, play, frame, frameAt } = await realEngine();
            const guide = spyGuide();
            await open(guide, engine);
            await play();
            await frameAt(START + 1.75);
            setBpm(60);
            await frame();
            expect(latest(guide)).toEqual(sampled(960, 3.5, 60));
            await frameAt(START + 1.75 + 2.5);
            expect(latest(guide)).toEqual(sampled(1440, 6, 60));
            expect(starts).toEqual([0, 1, 4.25].map((at) => expect.closeTo(START + at, 6)));
            expectAllCoherent(guide);
        });

        it('restarts the hold on a seek and the clock on a loop return', async () => {
            const { engine, starts, play, frame, frameAt } = await realEngine();
            const guide = spyGuide();
            await open(guide, engine);
            act(() => useViewerStore.getState().setLoopRange({ a: 0, b: 0 }));
            await play();
            await frameAt(START + 3.4);
            expect(latest(guide)).toEqual(sampled(1824, 3.4, 120));
            await frameAt(START + 3.6);
            expect(latest(guide)).toEqual(sampled(96, 0.1, 120));
            await frameAt(START + 3.5 + 1.75);
            expect(latest(guide)).toEqual(sampled(960, 1.75, 120));
            expect(starts).toEqual([0, 1, 3, 3.5, 4.5].map((at) => expect.closeTo(START + at, 6)));

            act(() => engine.seek(960));
            await frame();
            expect(latest(guide)).toEqual(sampled(960, 1, 120));
            expectAllCoherent(guide);
        });
    });

    describe('with an optional guide that is not ready', () => {
        beforeEach(() => {
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
        });

        const moveTo = async (position: ReturnType<typeof engineAt>['getPositionTicks'], tick: number) => {
            position.mockReturnValue(tick);
            await act(async () => vi.advanceTimersToNextFrame());
        };

        it('stays usable while a lazy guide is pending, then hands the guide the latest props', async () => {
            const { engine, getPositionTicks } = engineAt(480);
            const transport = { play: vi.fn(), pause: vi.fn(), seek: vi.fn() };
            const pending = Promise.withResolvers<{ default: StudioGuideRenderer }>();
            const guide = vi.fn((_props: StudioGuideProps) => <p>Loaded guide</p>);
            stubReducedMotion(true);
            act(() => useViewerStore.getState().setPlaybackStatus('playing'));
            render(inHost({ getEngine: () => Object.assign(engine, transport), guide: lazy(() => pending.promise) }));
            await act(async () => undefined);

            expect(back()).toHaveFocus();
            expect(guideArea()).toContainElement(screen.getByRole('region', { name: 'Pitch and hand guide' }));
            expect(pitches('Right')).toEqual(['E5 G5', 'F5']);
            expect(shownStripPage()).toBe('0');
            expect(seekRail()).toHaveValue('480');

            fireEvent.change(seekRail(), { target: { value: '8160' } });
            expect(transport.seek.mock.calls).toEqual([[8160]]);
            await moveTo(getPositionTicks, 8160);
            fireEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
            expect(pitches('Right')).toEqual(['C6', 'B5 A5 G5']);
            expect(within(hand('Left')).getByText('Muted')).toBeVisible();
            expect(shownStripPage()).toBe('1');
            expect(back()).toHaveFocus();

            const rail = seekRail();
            const pause = screen.getByRole('button', { name: 'Pause' });
            await act(async () => pending.resolve({ default: guide }));
            expect(guideArea()).toHaveTextContent(/^Loaded guide$/);
            expect(guide.mock.lastCall?.[0]).toEqual({
                snapshot: studioSnapshotAt(tinyScore, 8160, 1920, null),
                elapsedSeconds: 8.5,
                bpm: 120,
                pitchRange: studioPitchRange(tinyScore),
                muteLH: true,
                muteRH: false,
                reducedMotion: true,
            });
            expect(seekRail()).toBe(rail);
            expect(screen.getByRole('button', { name: 'Pause' })).toBe(pause);
            expect(back()).toHaveFocus();
            expect(transport.play).not.toHaveBeenCalled();
            expect(transport.pause).not.toHaveBeenCalled();
            expect(transport.seek).toHaveBeenCalledTimes(1);
            expect(PlaybackEngine).not.toHaveBeenCalled();
        });

        const failure = () => {
            throw new Error('Synthetic guide failure');
        };

        it.each<[string, () => StudioGuideRenderer]>([
            ['its import rejects', () => lazy(async () => failure())],
            ['it throws on mount', () => failure],
            [
                'it throws on a later frame',
                () =>
                    ({ snapshot }) =>
                        snapshot.tick > 480 ? failure() : <p>Healthy</p>,
            ],
        ])('follows the same engine in the readout when %s', async (_case, makeGuide) => {
            const { engine, getPositionTicks } = engineAt(480);
            const pause = vi.fn();
            const onClose = vi.fn();
            const returnFocusTo = createRef<HTMLButtonElement>();
            act(() => useViewerStore.getState().setPlaybackStatus('playing'));
            const view = render(
                inHost({
                    getEngine: () => Object.assign(engine, { pause }),
                    guide: makeGuide(),
                    onClose,
                    returnFocusTo,
                }),
            );
            await act(async () => undefined);

            await moveTo(getPositionTicks, 6240);
            expect(screen.queryByText('Host crashed')).toBeNull();
            expect(back()).toHaveFocus();
            expect(pitches('Right')).toEqual(['D5', '—']);
            expect(shownStripPage()).toBe('0');

            await moveTo(getPositionTicks, 8160);
            expect(pitches('Right')).toEqual(['C6', 'B5 A5 G5']);
            expect(shownStripPage()).toBe('1');
            expect(seekRail()).toHaveValue('8160');

            fireEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
            expect(within(hand('Left')).getByText('Muted')).toBeVisible();
            fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
            expect(pause).toHaveBeenCalledTimes(1);

            fireEvent.keyDown(back(), { key: 'Escape' });
            expect(onClose).toHaveBeenCalledTimes(1);
            view.rerender(<button ref={returnFocusTo}>Studio</button>);
            expect(returnFocusTo.current).toHaveFocus();
        });

        it('leaves a failed guide alone until it gets a new renderer or a new Studio', async () => {
            const { engine, getPositionTicks } = engineAt(480);
            const getEngine = () => engine;
            let broken = true;
            const flaky = vi.fn((_props: StudioGuideProps) => (broken ? failure() : <p>Recovered guide</p>));
            act(() => useViewerStore.getState().setPlaybackStatus('playing'));
            const view = render(inHost({ getEngine, guide: flaky }));
            expect(pitches('Right')).toEqual(['E5 G5', 'F5']);

            broken = false;
            flaky.mockClear();
            for (const tick of [1440, 2400, 4800]) {
                await moveTo(getPositionTicks, tick);
            }
            expect(pitches('Left')).toEqual(['C3', 'F2']);
            expect(flaky).not.toHaveBeenCalled();

            view.rerender(inHost({ getEngine, guide: () => <p>Fresh guide</p> }));
            expect(guideArea()).toHaveTextContent(/^Fresh guide$/);
            view.rerender(inHost({ getEngine, guide: () => failure() }));
            expect(guideArea()).toContainElement(screen.getByRole('region', { name: 'Pitch and hand guide' }));

            broken = true;
            view.rerender(inHost({ getEngine, guide: flaky }));
            expect(hand('Left')).toBeVisible();
            view.unmount();
            broken = false;
            render(inHost({ getEngine, guide: flaky }));
            expect(guideArea()).toHaveTextContent(/^Recovered guide$/);
        });
    });

    describe('when the score page stops following', () => {
        beforeEach(() => {
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        });

        const marks = () => document.querySelectorAll('[data-strip-playhead], [data-strip-highlight]').length;

        it('says so once per unplaced stretch and clears when the page is found again', async () => {
            const { engine, getPositionTicks } = engineAt(2400);
            act(() => useViewerStore.getState().setPlaybackStatus('playing'));
            render(inHost({ score: unplaced(3, 4), getEngine: () => engine }));
            await act(async () => undefined);
            const status = headerStatuses()[0]!;
            expect(status).toHaveAttribute('aria-live', 'polite');
            expect(status).toBeEmptyDOMElement();
            const onChange = vi.fn();
            const observer = new MutationObserver(onChange);
            observer.observe(status, { childList: true, characterData: true, subtree: true });

            const visit = async (tick: number) => {
                onChange.mockClear();
                getPositionTicks.mockReturnValue(tick);
                await act(async () => vi.advanceTimersToNextFrame());
                expect(seekRail()).toHaveValue(String(tick));
                expect(headerStatuses()).toEqual([status]);
                expect(back()).toHaveFocus();
                return {
                    cue: status.textContent,
                    announcements: onChange.mock.calls.length,
                    page: shownStripPage(),
                    marked: marks() > 0,
                };
            };
            const message = 'Static page. The page cannot follow playback here.';
            const placed = { cue: '', marked: true };
            const missing = { cue: message, marked: false };

            expect(await visit(2400)).toEqual({ ...placed, announcements: 0, page: '0' });
            expect(await visit(4320)).toEqual({ ...missing, announcements: 1, page: '0' });
            expect(await visit(4321)).toEqual({ ...missing, announcements: 0, page: '0' });
            expect(await visit(4800)).toEqual({ ...missing, announcements: 0, page: '0' });
            expect(await visit(6240)).toEqual({ ...missing, announcements: 0, page: '0' });
            expect(await visit(8160)).toEqual({ ...placed, announcements: 1, page: '1' });
            expect(await visit(6240)).toEqual({ ...missing, announcements: 1, page: '1' });
            expect(await visit(4320)).toEqual({ ...missing, announcements: 0, page: '1' });
            expect(await visit(480)).toEqual({ ...placed, announcements: 1, page: '0' });
            observer.disconnect();
        });

        it('shows the cue over the first page when the score has no page geometry', async () => {
            const { engine } = engineAt(8160);
            render(inHost({ score: { ...tinyScore, systems: [] }, getEngine: () => engine }));
            await act(async () => undefined);
            expect(staticPage()).toBeVisible();
            expect(shownStripPage()).toBe('0');
            expect(marks()).toBe(0);
        });

        it('shows no cue when there is no current measure', async () => {
            render(inHost({ score: { ...tinyScore, measures: [] } }));
            await act(async () => undefined);
            expect(headerStatuses()[0]).toBeEmptyDOMElement();
        });

        it('leaves the warning, the PDF error and the transport working beside the cue', () => {
            const { engine } = engineAt(4320);
            const transport = { play: vi.fn(), seek: vi.fn() };
            render(
                <PdfContext.Provider value={{ ...LOADING_VALUE, status: 'error', error: 'Synthetic PDF error' }}>
                    {studio({
                        score: unplaced(3),
                        getEngine: () => Object.assign(engine, transport),
                        warning: 'Synthetic warning',
                    })}
                </PdfContext.Provider>,
            );
            expect(staticPage()).toBeVisible();
            expect(screen.getByRole('alert')).toHaveTextContent('Synthetic PDF error');
            expect(screen.getByText('Synthetic warning')).toBeVisible();
            fireEvent.click(screen.getByRole('button', { name: 'Play' }));
            expect(transport.play).toHaveBeenCalledTimes(1);
            fireEvent.click(screen.getByRole('button', { name: 'Next measure' }));
            expect(transport.seek.mock.calls).toEqual([[6240]]);
        });
    });

    describe('with a local piano', () => {
        beforeEach(() => {
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        });

        const lazyStudio = (props: Partial<StudioProps>) => (
            <HostBoundary>
                <Suspense fallback={null}>
                    <PdfContext.Provider value={TWO_PAGES}>
                        <LazyStudio
                            score={tinyScore}
                            title="Study"
                            getEngine={() => null}
                            onClose={vi.fn()}
                            {...props}
                        />
                    </PdfContext.Provider>
                </Suspense>
            </HostBoundary>
        );

        const openStudio = async (props: Partial<StudioProps> = {}) => {
            const view = render(lazyStudio(props));
            await screen.findByRole('region', { name: 'Studio' });
            return view;
        };

        const lazyPiano = (name = 'Fake piano') => {
            const Fake = vi.fn(({ snapshot }: StudioGuideProps) => (
                <div role="region" aria-label={name}>
                    {snapshot.tick}
                </div>
            ));
            const load = vi.fn(async () => ({ default: Fake as StudioGuideRenderer }));
            return { Fake, load, guide: lazy(load) };
        };

        const fakePiano = () => {
            const fake = lazyPiano();
            setLocalPiano(fake.guide);
            return fake;
        };

        const toggle = () => screen.getByRole('button', { name: 'Piano' });
        const press = () => act(async () => fireEvent.click(toggle()));
        const piano = () => screen.queryByRole('region', { name: 'Fake piano' });
        const hands = () => screen.queryByRole('region', { name: 'Pitch and hand guide' });
        const setStatus = (status: PlaybackStatus) =>
            act(async () => useViewerStore.getState().setPlaybackStatus(status));
        const announcement = () => headerStatuses().at(-1)!;

        const expectHands = () => {
            expect(guideArea()).toContainElement(hands());
            expect(piano()).toBeNull();
            expect(toggle()).toHaveAttribute('aria-pressed', 'false');
            expect(toggle()).toHaveTextContent(/^Piano$/);
            expect(announcement()).toBeEmptyDOMElement();
        };

        it('loads at rest on request, stays through playback and gives the hands back at once', async () => {
            const { engine, getPositionTicks } = engineAt(2400);
            const transport = { play: vi.fn(), pause: vi.fn(), seek: vi.fn() };
            const { Fake, load } = fakePiano();
            const view = await openStudio({ getEngine: () => Object.assign(engine, transport) });
            expectHands();
            expect(load).not.toHaveBeenCalled();

            const rail = seekRail();
            const muteLeft = screen.getByRole('button', { name: 'Mute left hand' });
            fireEvent.click(muteLeft);
            toggle().focus();
            await press();
            expect(piano()).toHaveTextContent(/^2400$/);
            expect(hands()).toBeNull();
            expect(toggle()).toHaveAttribute('aria-pressed', 'true');
            expect(Fake.mock.lastCall?.[0]).toEqual({
                snapshot: studioSnapshotAt(tinyScore, 2400, 1920, null),
                elapsedSeconds: 2.5,
                bpm: 120,
                pitchRange: studioPitchRange(tinyScore),
                muteLH: true,
                muteRH: false,
                reducedMotion: false,
            });

            act(() => vi.runOnlyPendingTimers());
            const request = vi.spyOn(window, 'requestAnimationFrame');
            await setStatus('playing');
            for (const tick of [4800, 8160]) {
                request.mockClear();
                getPositionTicks.mockReturnValue(tick);
                await act(async () => vi.advanceTimersToNextFrame());
                expect(piano()).toHaveTextContent(String(tick));
                expect(seekRail()).toHaveValue(String(tick));
                expect(request).toHaveBeenCalledTimes(1);
            }

            await press();
            expectHands();
            expect(toggle()).toHaveFocus();
            expect(useViewerStore.getState().playbackStatus).toBe('playing');
            expect(seekRail()).toBe(rail);
            expect(screen.getByRole('button', { name: 'Mute left hand' })).toBe(muteLeft);
            expect(muteLeft).toHaveAttribute('aria-pressed', 'true');
            for (const control of Object.values(transport)) expect(control).not.toHaveBeenCalled();
            expect(PlaybackEngine).not.toHaveBeenCalled();

            await setStatus('paused');
            await press();
            expect(piano()).toBeVisible();
            view.unmount();
            await openStudio();
            expectHands();
        });

        it.each(['loading', 'counting', 'playing'] as const)(
            'waits for a pause while %s, and a second press cancels',
            async (status) => {
                const { engine, getPositionTicks } = engineAt(480);
                const { load } = fakePiano();
                await openStudio({ getEngine: () => engine });
                await setStatus(status);

                await press();
                expect(toggle()).toHaveTextContent(/^Piano on pause$/);
                expect(toggle()).toHaveAttribute('aria-pressed', 'true');
                expect(announcement()).toHaveTextContent(/press piano again to cancel/i);
                expect(announcement()).toHaveAttribute('aria-live', 'polite');
                expect(hands()).toBeVisible();

                await press();
                expectHands();
                await setStatus('paused');
                expectHands();
                expect(load).not.toHaveBeenCalled();

                await setStatus(status);
                await press();
                getPositionTicks.mockReturnValue(8160);
                await act(async () => vi.advanceTimersToNextFrame());
                expect(hands()).toBeVisible();
                expect(load).not.toHaveBeenCalled();
                await setStatus('paused');
                expect(piano()).toHaveTextContent(/^8160$/);
                expect(toggle()).toHaveTextContent(/^Piano$/);
                expect(toggle()).toHaveAttribute('aria-pressed', 'true');
                expect(announcement()).toBeEmptyDOMElement();
                expect(load).toHaveBeenCalledTimes(1);
            },
        );

        it('keeps the title, Back to score and a queued piano usable beside the static page cue', async () => {
            const { engine, getPositionTicks } = engineAt(2400);
            const onClose = vi.fn();
            fakePiano();
            await openStudio({ score: unplaced(3), getEngine: () => engine, onClose });
            await setStatus('playing');
            const header = screen.getByRole('banner');
            const slots = [...header.children];
            const moveTo = async (tick: number) => {
                getPositionTicks.mockReturnValue(tick);
                await act(async () => vi.advanceTimersToNextFrame());
            };

            for (const label of ['Piano', 'Piano on pause', 'Piano']) {
                expect(toggle()).toHaveTextContent(label);
                expect(toggle()).toHaveAttribute('aria-pressed', String(label !== 'Piano'));
                await moveTo(2400);
                expect(staticPage()).toBeNull();
                const announced = announcement().textContent;
                await moveTo(4320);
                expect(staticPage()).toBeVisible();
                expect(announcement().textContent).toBe(announced);
                expect(screen.getByRole('heading', { name: 'Study' })).toBeInTheDocument();
                expect([...header.children]).toEqual(slots);
                await press();
            }
            fireEvent.click(back());
            expect(onClose).toHaveBeenCalledTimes(1);
        });

        it('shows the static page cue under reduced motion, without a piano toggle', async () => {
            stubReducedMotion(true);
            fakePiano();
            const { engine } = engineAt(4320);
            await openStudio({ score: unplaced(3), getEngine: () => engine });
            expect(staticPage()).toBeVisible();
            expect(screen.queryByRole('button', { name: 'Piano' })).toBeNull();
        });

        it('shows the hands while the piano is suspended and lets the pianist back out', async () => {
            const pending = Promise.withResolvers<{ default: StudioGuideRenderer }>();
            setLocalPiano(lazy(() => pending.promise));
            await openStudio();
            await press();
            expect(hands()).toBeVisible();
            expect(toggle()).toHaveAttribute('aria-pressed', 'true');

            await press();
            expectHands();
            await act(async () => pending.resolve({ default: () => <div role="region" aria-label="Fake piano" /> }));
            expectHands();
            await press();
            expect(piano()).toBeVisible();
        });

        it.each(['loading', 'counting', 'playing'] as const)(
            'keeps a pending piano queued when playback resumes to %s, then mounts it at the next pause',
            async (status) => {
                const mountedAt: PlaybackStatus[] = [];
                const Fake = () => {
                    useLayoutEffect(() => {
                        mountedAt.push(useViewerStore.getState().playbackStatus);
                    }, []);
                    return <div role="region" aria-label="Fake piano" />;
                };
                const pending = Promise.withResolvers<{ default: StudioGuideRenderer }>();
                setLocalPiano(lazy(() => pending.promise));
                await openStudio();
                await setStatus('playing');
                await press();
                await setStatus('paused');
                expect(hands()).toBeVisible();
                expect(toggle()).toHaveTextContent(/^Piano$/);

                await setStatus(status);
                expect(toggle()).toHaveTextContent(/^Piano on pause$/);
                expect(announcement()).toHaveTextContent(/press piano again to cancel/i);
                await act(async () => pending.resolve({ default: Fake }));
                expect(hands()).toBeVisible();
                expect(piano()).toBeNull();
                expect(mountedAt).toEqual([]);

                await setStatus('paused');
                expect(piano()).toBeVisible();
                await setStatus(status);
                expect(piano()).toBeVisible();
                expect(toggle()).toHaveTextContent(/^Piano$/);
                expect(mountedAt).toEqual(['paused']);
            },
        );

        const failure = () => {
            throw new Error('Synthetic piano failure');
        };

        it.each<[string, () => StudioGuideRenderer]>([
            ['its import rejects', () => lazy(async () => failure())],
            ['it throws on mount', () => failure],
            [
                'it throws on a later frame',
                () =>
                    ({ snapshot }) =>
                        snapshot.tick > 480 ? failure() : null,
            ],
        ])('returns to the hands and releases the toggle when %s', async (_case, makePiano) => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const { engine, getPositionTicks } = engineAt(480);
            setLocalPiano(makePiano());
            await openStudio({ getEngine: () => engine });
            await press();
            await setStatus('playing');
            getPositionTicks.mockReturnValue(8160);
            await act(async () => vi.advanceTimersToNextFrame());
            expectHands();
            expect(pitches('Right')).toEqual(['C6', 'B5 A5 G5']);
            expect(screen.queryByText('Host crashed')).toBeNull();
            expect(useViewerStore.getState().playbackStatus).toBe('playing');
        });

        const unavailable: [string, () => Partial<StudioProps>][] = [
            [
                'reduced motion is on',
                () => {
                    stubReducedMotion(true);
                    return {};
                },
            ],
            ['a guide is supplied', () => ({ guide: PitchHandReadout })],
            [
                'the build is not for development',
                () => {
                    vi.stubEnv('DEV', false);
                    return {};
                },
            ],
        ];

        const expectNoToggle = () => {
            expect(guideArea()).toContainElement(hands());
            expect(piano()).toBeNull();
            expect(screen.queryByRole('button', { name: 'Piano' })).toBeNull();
            expect(headerStatuses()).toHaveLength(1);
        };

        it.each([
            [
                'no piano is installed',
                () => {
                    setLocalPiano(null);
                    return {};
                },
            ],
            ...unavailable,
        ])('offers no toggle when %s', async (_case, arrange) => {
            const { load } = fakePiano();
            await openStudio(arrange());
            expectNoToggle();
            expect(load).not.toHaveBeenCalled();
        });

        it.each(unavailable)('ignores both a host piano and an installed one when %s', async (_case, arrange) => {
            const installed = fakePiano();
            const offered = lazyPiano();
            await openStudio({ ...arrange(), piano: offered.guide });
            expectNoToggle();
            expect(installed.load).not.toHaveBeenCalled();
            expect(offered.load).not.toHaveBeenCalled();
        });

        it('drops an open piano when reduced motion turns on at rest', async () => {
            const setReducedMotion = stubReducedMotion(false);
            fakePiano();
            await openStudio();
            await press();
            act(() => vi.runOnlyPendingTimers());
            expect(piano()).toBeVisible();

            await setReducedMotion(true);
            expect(hands()).toBeVisible();
            expect(piano()).toBeNull();
            expect(screen.queryByRole('button', { name: 'Piano' })).toBeNull();

            await setReducedMotion(false);
            expectHands();
        });

        it.each<[string, PlaybackStatus]>([
            ['queued', 'playing'],
            ['pending', 'paused'],
        ])('drops a %s piano when reduced motion turns on', async (_case, status) => {
            const setReducedMotion = stubReducedMotion(false);
            const pending = Promise.withResolvers<{ default: StudioGuideRenderer }>();
            const Fake = vi.fn(() => <div role="region" aria-label="Fake piano" />);
            setLocalPiano(lazy(() => pending.promise));
            await openStudio();
            await setStatus(status);
            await press();

            await setReducedMotion(true);
            expect(screen.queryByRole('button', { name: 'Piano' })).toBeNull();
            await act(async () => pending.resolve({ default: Fake }));
            await setStatus('paused');
            await setReducedMotion(false);
            expectHands();
            expect(Fake).not.toHaveBeenCalled();
        });

        describe('offered by the host', () => {
            const openStrict = async (props: Partial<StudioProps>) => {
                const transport = { play: vi.fn(), pause: vi.fn(), seek: vi.fn() };
                const engine = Object.assign(engineAt(2400).engine, transport);
                const host = (next: Partial<StudioProps>) => (
                    <StrictMode>{lazyStudio({ getEngine: () => engine, ...next })}</StrictMode>
                );
                const { rerender } = render(host(props));
                await screen.findByRole('region', { name: 'Studio' });
                return { transport, change: (next: Partial<StudioProps>) => act(async () => rerender(host(next))) };
            };

            it('uses the installed piano when the host says nothing, and loads it only on request', async () => {
                const { load } = fakePiano();
                await openStrict({});
                expectHands();
                expect(load).not.toHaveBeenCalled();
                await press();
                expect(piano()).toBeVisible();
            });

            it('takes a late offer over an explicit none, and asks again after a queued withdrawal', async () => {
                const installed = fakePiano();
                const { load, guide } = lazyPiano();
                const { change } = await openStrict({ piano: null });
                expectNoToggle();

                await change({ piano: guide });
                expectHands();
                await setStatus('playing');
                await press();
                expect(toggle()).toHaveTextContent(/^Piano on pause$/);

                await change({ piano: null });
                expectNoToggle();
                await setStatus('paused');
                expectNoToggle();

                await change({ piano: guide });
                expectHands();
                await setStatus('playing');
                await setStatus('paused');
                expectHands();
                expect(load).not.toHaveBeenCalled();

                await press();
                expect(piano()).toBeVisible();
                expect(load).toHaveBeenCalledTimes(1);
                expect(installed.load).not.toHaveBeenCalled();
            });

            it('never mounts a piano that resolves after it was withdrawn', async () => {
                const pending = Promise.withResolvers<{ default: StudioGuideRenderer }>();
                const { Fake } = lazyPiano();
                const guide = lazy(() => pending.promise);
                const { change } = await openStrict({ piano: guide });
                await press();
                expect(toggle()).toHaveAttribute('aria-pressed', 'true');

                await change({ piano: null });
                await act(async () => pending.resolve({ default: Fake }));
                expectNoToggle();
                await change({ piano: guide });
                expectHands();
                expect(Fake).not.toHaveBeenCalled();
            });

            it.each([
                ['renderer', 'open'],
                ['renderer', 'queued'],
                ['score', 'open'],
                ['score', 'queued'],
            ])('asks again when the %s is replaced while the piano is %s', async (replaced, choice) => {
                const first = lazyPiano('First piano');
                const next = replaced === 'renderer' ? lazyPiano() : first;
                const { transport, change } = await openStrict({ piano: first.guide });
                const rail = seekRail();
                fireEvent.click(screen.getByRole('button', { name: 'Mute left hand' }));
                await setStatus(choice === 'open' ? 'paused' : 'playing');
                await press();
                await setStatus('playing');
                expect(toggle()).toHaveTextContent(choice === 'open' ? /^Piano$/ : /^Piano on pause$/);
                expect(screen.queryAllByRole('region', { name: 'First piano' })).toHaveLength(
                    choice === 'open' ? 1 : 0,
                );
                first.load.mockClear();

                await change({ piano: next.guide, score: replaced === 'score' ? unplaced(3) : tinyScore });
                expectHands();
                expect(useViewerStore.getState().playbackStatus).toBe('playing');
                expect(seekRail()).toBe(rail);
                expect(seekRail()).toHaveValue(replaced === 'score' ? '0' : '2400');
                expect(screen.getByRole('button', { name: 'Mute left hand' })).toHaveAttribute('aria-pressed', 'true');
                await setStatus('paused');
                expectHands();
                expect(next.load).not.toHaveBeenCalled();
                for (const control of Object.values(transport)) expect(control).not.toHaveBeenCalled();
                expect(PlaybackEngine).not.toHaveBeenCalled();

                await press();
                expect(
                    screen.getByRole('region', { name: replaced === 'renderer' ? 'Fake piano' : 'First piano' }),
                ).toBeVisible();
            });

            it('gives way to an explicit guide and asks again once the guide is gone', async () => {
                const { guide } = lazyPiano();
                const { change } = await openStrict({ piano: guide });
                await press();
                expect(piano()).toBeVisible();

                await change({ piano: guide, guide: () => <p>Supplied guide</p> });
                expect(guideArea()).toHaveTextContent(/^Supplied guide$/);
                expect(screen.queryByRole('button', { name: 'Piano' })).toBeNull();
                await change({ piano: guide });
                expectHands();
            });

            it('falls back to the hands when its import fails, and can offer another', async () => {
                vi.spyOn(console, 'error').mockImplementation(() => undefined);
                const { change } = await openStrict({ piano: lazy(async () => failure()) });
                await press();
                expectHands();
                expect(screen.queryByText('Host crashed')).toBeNull();

                await change({ piano: lazyPiano().guide });
                expectHands();
                await press();
                expect(piano()).toBeVisible();
            });
        });
    });

    describe('on pause between animation frames', () => {
        const chordBoundaryScore: ScoreData = {
            ...tinyScore,
            notes: [
                { t: 480, d: 480, p: 65, h: HAND_RH },
                { t: 480, d: 480, p: 45, h: HAND_LH },
                { t: 960, d: 240, p: 76, h: HAND_RH },
                { t: 960, d: 240, p: 48, h: HAND_LH },
            ],
        };

        it.each([
            {
                name: 'an ordinary chord transition',
                heldTick: 990,
                right: ['E5', '—'],
                left: ['C3', '—'],
            },
            {
                name: 'a move within the same chord',
                heldTick: 940,
                right: ['F4', 'E5'],
                left: ['A2', 'C3'],
            },
            {
                name: 'a stationary pause',
                heldTick: 900,
                right: ['F4', 'E5'],
                left: ['A2', 'C3'],
            },
        ])('shows the held hands and seek position immediately after pause on $name', ({ heldTick, right, left }) => {
            const { engine, setTick } = engineAt(900);
            useViewerStore.getState().setPlaybackStatus('playing');
            render(inViewer({ score: chordBoundaryScore, getEngine: () => engine }));
            act(() => vi.advanceTimersToNextFrame());

            expect(pitches('Right')).toEqual(['F4', 'E5']);
            expect(pitches('Left')).toEqual(['A2', 'C3']);
            expect(seekRail()).toHaveValue('900');

            act(() => {
                setTick(heldTick);
                useViewerStore.getState().setPlaybackStatus('paused');
            });

            expect(pitches('Right')).toEqual(right);
            expect(pitches('Left')).toEqual(left);
            expect(seekRail()).toHaveValue(String(heldTick));

            act(() => vi.advanceTimersToNextFrame());

            expect(pitches('Right')).toEqual(right);
            expect(pitches('Left')).toEqual(left);
            expect(seekRail()).toHaveValue(String(heldTick));
        });

        it.each([
            {
                name: 'a fractional tick',
                startTick: 900,
                heldTick: 990.5,
                loop: null as LoopRegion | null,
                loopRange: null as { a: number; b: number } | null,
                expectedPage: '0',
            },
            {
                name: 'a backwards loop wrap',
                startTick: 8100,
                heldTick: 4380,
                loop: { startTick: 4320, endTick: 8160 },
                loopRange: { a: 3, b: 4 },
                expectedPage: '0',
            },
            {
                name: 'a page boundary',
                startTick: 8100,
                heldTick: 8220,
                loop: null as LoopRegion | null,
                loopRange: null as { a: number; b: number } | null,
                expectedPage: '1',
            },
        ])(
            'commits the held snapshot from the first paused layout effect under StrictMode across $name',
            async ({ startTick, heldTick, loop, loopRange, expectedPage }) => {
                vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
                const audibleFrom = loop?.startTick ?? 0;
                const { engine, getPositionTicks, setTick } = engineAt(startTick, loop, audibleFrom);
                const actions = { play: vi.fn(), pause: vi.fn(), seek: vi.fn(), stop: vi.fn() };
                const liveEngine = Object.assign(engine, actions);
                const commits: Array<{
                    status: PlaybackStatus;
                    snapshot: StudioGuideProps['snapshot'];
                    elapsedSeconds: number;
                    stripPage: string | null | undefined;
                }> = [];

                const ProbeGuide: StudioGuideRenderer = ({ snapshot, elapsedSeconds }) => {
                    useLayoutEffect(() => {
                        commits.push({
                            status: useViewerStore.getState().playbackStatus,
                            snapshot,
                            elapsedSeconds,
                            stripPage: shownStripPage(),
                        });
                    });
                    return null;
                };

                if (loopRange) {
                    useViewerStore.getState().setLoopRange(loopRange);
                }
                useViewerStore.getState().setPlaybackStatus('playing');
                const view = render(
                    <StrictMode>
                        <PdfContext.Provider value={TWO_PAGES}>
                            {studio({ getEngine: () => liveEngine, guide: ProbeGuide })}
                        </PdfContext.Provider>
                    </StrictMode>,
                );
                await act(async () => undefined);
                await act(async () => vi.advanceTimersToNextFrame());
                expect(commits.some((entry) => entry.status === 'playing' && entry.snapshot.tick === startTick)).toBe(
                    true,
                );

                const request = vi.spyOn(window, 'requestAnimationFrame');
                const cancel = vi.spyOn(window, 'cancelAnimationFrame');
                const timeout = vi.spyOn(window, 'setTimeout');
                const interval = vi.spyOn(window, 'setInterval');
                getPositionTicks.mockClear();

                await act(async () => {
                    setTick(heldTick);
                    useViewerStore.getState().setPlaybackStatus('paused');
                });

                const expected = studioSnapshotAt(
                    tinyScore,
                    heldTick,
                    tinyScore.ticksPerQuarter * 4,
                    loop,
                    audibleFrom,
                );
                const pausedCommits = () => commits.filter((entry) => entry.status === 'paused');

                expect(pausedCommits().length).toBeGreaterThanOrEqual(1);
                for (const entry of pausedCommits()) {
                    expect(entry.snapshot).toEqual(expected);
                    expect(entry.elapsedSeconds).toBe(heldTick / 960);
                    expect(entry.stripPage).toBe(expectedPage);
                }
                expect(seekRail()).toHaveValue(String(Math.round(heldTick)));
                expect(getPositionTicks.mock.calls.length).toBeLessThanOrEqual(2);
                expect(request).not.toHaveBeenCalled();
                expect(cancel).not.toHaveBeenCalled();
                expect(timeout).not.toHaveBeenCalled();
                expect(interval).not.toHaveBeenCalled();
                for (const fn of Object.values(actions)) {
                    expect(fn).not.toHaveBeenCalled();
                }

                await act(async () => vi.advanceTimersToNextFrame());
                expect(getPositionTicks.mock.calls.length).toBeLessThanOrEqual(3);
                expect(request).not.toHaveBeenCalled();
                for (const entry of pausedCommits()) {
                    expect(entry.snapshot).toEqual(expected);
                    expect(entry.elapsedSeconds).toBe(heldTick / 960);
                    expect(entry.stripPage).toBe(expectedPage);
                }
                expect(seekRail()).toHaveValue(String(Math.round(heldTick)));

                getPositionTicks.mockClear();
                for (let frame = 0; frame < 5; frame++) {
                    await act(async () => vi.advanceTimersToNextFrame());
                }
                expect(getPositionTicks).not.toHaveBeenCalled();
                expect(request).not.toHaveBeenCalled();
                expect(timeout).not.toHaveBeenCalled();
                expect(interval).not.toHaveBeenCalled();
                for (const fn of Object.values(actions)) {
                    expect(fn).not.toHaveBeenCalled();
                }

                view.unmount();
                getPositionTicks.mockClear();
                request.mockClear();
                act(() => {
                    useViewerStore.getState().setPlaybackStatus('playing');
                    useViewerStore.getState().setPlaybackStatus('paused');
                    vi.advanceTimersToNextFrame();
                });
                expect(getPositionTicks).not.toHaveBeenCalled();
                expect(request).not.toHaveBeenCalled();
            },
        );
    });

    describe('when a newer score replaces the open one', () => {
        const replacement: ScoreData = {
            ...tinyScore,
            notes: [
                { t: 0, d: 480, p: 62, h: HAND_RH },
                { t: 0, d: 480, p: 38, h: HAND_LH },
                { t: 480, d: 1920, p: 65, h: HAND_RH },
                { t: 480, d: 1920, p: 41, h: HAND_LH },
                { t: 2400, d: 1920, p: 69, h: HAND_RH },
            ],
            measures: tinyScore.measures.map((measure, i) => (i === 0 ? { ...measure, x0: 0.12 } : measure)),
            systems: tinyScore.systems.map((system, i) => (i === 0 ? { ...system, y0: 0.06, y1: 0.2 } : system)),
        };
        const lookahead = tinyScore.ticksPerQuarter * 4;
        const opening = studioSnapshotAt(replacement, 0, lookahead, null, 0);

        const nextFrame = () => act(async () => vi.advanceTimersToNextFrame());

        const expectStripAt = (snapshot: StudioGuideProps['snapshot']) => {
            const { pageIndex, systemIndex, x } = snapshot.pageAnchor!;
            expect(shownStripPage()).toBe(String(pageIndex));
            const playhead = document.querySelector<HTMLElement>('[data-strip-playhead]')!;
            expect(parseFloat(playhead.style.left)).toBeCloseTo(x * 100);
            expect(parseFloat(playhead.style.top)).toBeCloseTo(replacement.systems[systemIndex]!.y0 * 100);
            const highlight = document.querySelector<HTMLElement>('[data-strip-highlight]')!;
            const { x0 } = replacement.measures[snapshot.performedIndex]!;
            expect(parseFloat(highlight.style.left)).toBeCloseTo(x0 * 100);
        };

        const openAt5760 = async (status: PlaybackStatus, props: Partial<StudioProps> = {}) => {
            const old = engineAt(5760);
            let engine = old.engine;
            const getEngine = () => engine;
            useViewerStore.getState().setPlaybackStatus(status);
            const view = render(inHost({ getEngine, ...props }));
            await nextFrame();
            expect(seekRail()).toHaveValue('5760');
            expect(screen.getByText('m. 3 / 8')).toBeVisible();
            old.getPositionTicks.mockClear();
            return {
                old,
                replace: () => view.rerender(inHost({ getEngine, ...props, score: replacement })),
                setEngine: (next: PlaybackEngine) => {
                    engine = next;
                },
            };
        };

        beforeEach(() => {
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        });

        it.each([
            { name: 'at rest', from: 'paused', to: 'paused' },
            { name: 'during playback', from: 'playing', to: 'playing' },
            { name: 'in the same render as a pause', from: 'playing', to: 'paused' },
        ] as const)(
            'opens on its first bar at once, without reading the outgoing engine, $name',
            async ({ from, to }) => {
                const guide = vi.fn((_props: StudioGuideProps) => null);
                const { old, replace } = await openAt5760(from, { guide });
                expect(guide.mock.lastCall?.[0].snapshot.active.map(({ pitch }) => pitch).sort()).toEqual([48, 81]);
                guide.mockClear();

                act(() => {
                    useViewerStore.getState().setPlaybackStatus(to);
                    replace();
                });

                expect(guide).toHaveBeenCalled();
                for (const [props] of guide.mock.calls) {
                    expect(props.snapshot).toEqual(opening);
                    expect(props.elapsedSeconds).toBe(0);
                    expect(props.pitchRange).toEqual({ lowest: 38, highest: 69 });
                }
                expect(opening.tick).toBe(0);
                expect(opening.active.map(({ pitch }) => pitch).sort()).toEqual([38, 62]);
                expectStripAt(opening);
                expect(seekRail()).toHaveValue('0');
                expect(screen.getByText('m. 0 / 8')).toBeVisible();
                expect(old.getPositionTicks).not.toHaveBeenCalled();
            },
        );

        it('gives an open piano back to the hands on the opening pitches', async () => {
            const Piano = vi.fn((_props: StudioGuideProps) => <p>Fake piano</p>);
            setLocalPiano(Piano);
            const { old, replace } = await openAt5760('paused');
            const toggle = screen.getByRole('button', { name: 'Piano' });
            fireEvent.click(toggle);
            expect(screen.getByText('Fake piano')).toBeVisible();
            Piano.mockClear();
            old.getPositionTicks.mockClear();

            replace();

            expect(toggle).toHaveAttribute('aria-pressed', 'false');
            expect(Piano).not.toHaveBeenCalled();
            expect(pitches('Right')).toEqual(['D4', 'F4']);
            expect(pitches('Left')).toEqual(['D2', 'F2']);
            expect(old.getPositionTicks).not.toHaveBeenCalled();
        });

        it('follows the new engine through playback and seeks on a single frame loop', async () => {
            const guide = vi.fn((_props: StudioGuideProps) => null);
            const { old, replace, setEngine } = await openAt5760('playing', { guide });
            const store = useViewerStore.getState();
            guide.mockClear();
            replace();
            const fresh = engineAt(0);
            act(() => {
                store.resetPlayback();
                setEngine(fresh.engine);
            });
            await nextFrame();

            const request = vi.spyOn(window, 'requestAnimationFrame');
            const expectAt = (tick: number) => {
                const snapshot = studioSnapshotAt(replacement, tick, lookahead, null, 0);
                expect(guide.mock.lastCall?.[0].snapshot).toEqual(snapshot);
                expectStripAt(snapshot);
                expect(seekRail()).toHaveValue(String(tick));
                expect(useViewerStore.getState().currentMeasureIndex).toBe(snapshot.performedIndex);
            };
            act(() => store.setPlaybackStatus('playing'));
            expect(request).toHaveBeenCalledTimes(1);
            for (const tick of [240, 960, 2880, 8400]) {
                fresh.setTick(tick);
                request.mockClear();
                await nextFrame();
                expectAt(tick);
                expect(request).toHaveBeenCalledTimes(1);
            }

            act(() => store.setPlaybackStatus('paused'));
            await nextFrame();
            request.mockClear();
            fresh.setTick(4800);
            act(() => store.notePlayheadJump());
            await nextFrame();
            expectAt(4800);
            expect(request).toHaveBeenCalledTimes(1);
            await nextFrame();
            expect(request).toHaveBeenCalledTimes(1);

            expect(guide.mock.calls.map(([props]) => props.snapshot.tick)).not.toContain(5760);
            expect(old.getPositionTicks).not.toHaveBeenCalled();
        });
    });
});
