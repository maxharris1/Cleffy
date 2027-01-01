import '@/index.css';

import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { PlayheadController } from '@/features/playback/PlayheadController';
import { clampScroll, computeDocumentLayout, reanchorView } from '@/features/viewer/geometry';
import { useViewerStore } from '@/state/store';

interface Bounds {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

interface FirstDraw extends Bounds {
    tick: number;
    pageTwo: { width: number; height: number };
    draws: number;
}

interface Recording {
    before: Bounds;
    first?: FirstDraw;
    later?: Bounds;
}

declare global {
    interface Window {
        __pageCorrection?: Recording;
    }
}

const ESTIMATED_PAGE = { width: 792, height: 612 };
const CORRECTED_PAGE = { width: 612, height: 1008 };
const ESTIMATED_LAYOUT = computeDocumentLayout([ESTIMATED_PAGE, ESTIMATED_PAGE]);
const CORRECTED_LAYOUT = computeDocumentLayout([ESTIMATED_PAGE, CORRECTED_PAGE]);
const OBSCURED = { top: 60, bottom: 93 };
const SCALE = 2;
const START_TICK = tinyScore.measures[7]!.tick;
const CORRECTED_TICK = START_TICK + 12;
const LATER_TICK = START_TICK + 300;
const LATER_MS = 400;
const STAFF_RULES = 'repeating-linear-gradient(to bottom, transparent 0 15px, #d4d4d4 15px 16px)';

const pausesOnCorrection = new URLSearchParams(location.search).get('pause') === '1';

const viewportSize = () => ({ width: window.innerWidth, height: window.innerHeight });

const boundsOf = (el: HTMLElement): Bounds => {
    const { top, bottom, left, right } = el.getBoundingClientRect();
    return { top, bottom, left, right };
};

const describe = (label: string, { top, bottom, left, right }: Bounds) =>
    `${label}: top ${top.toFixed(1)}, bottom ${bottom.toFixed(1)}, left ${left.toFixed(1)}, right ${right.toFixed(1)}`;

const createEngine = () => {
    let corrected = false;
    let advancingSince: number | null = null;
    let draws = 0;
    let tick = START_TICK;
    return {
        getPositionTicks: () => {
            if (corrected) {
                draws += 1;
                const progress =
                    advancingSince === null ? 0 : Math.min(1, (performance.now() - advancingSince) / LATER_MS);
                tick = CORRECTED_TICK + progress * (LATER_TICK - CORRECTED_TICK);
            }
            return tick;
        },
        correct: () => {
            corrected = true;
        },
        advanceFrom: (time: number) => {
            advancingSince = time;
        },
        lastDraw: () => ({ tick, draws }),
    };
};

export const Fixture = () => {
    const [layout, setLayout] = useState(ESTIMATED_LAYOUT);
    const [recording, setRecording] = useState<Recording | null>(null);
    const [engine] = useState(createEngine);
    const layoutRef = useRef(layout);
    const wrapperRef = useRef<HTMLDivElement>(null);
    const highlightRef = useRef<HTMLDivElement>(null);
    const lineRef = useRef<HTMLDivElement>(null);
    const controllerRef = useRef<PlayheadController | null>(null);

    useEffect(() => {
        const store = useViewerStore.getState();
        const unsubscribe = useViewerStore.subscribe(({ view }) => {
            wrapperRef.current!.style.transform = `translate(${-view.scrollX}px, ${-view.scrollY}px) scale(${view.scale / SCALE})`;
        });
        store.setView({ scale: SCALE, scrollX: 0, scrollY: 0 });
        const controller = new PlayheadController({
            getEngine: () => engine as unknown as PlaybackEngine,
            getScore: () => tinyScore,
            lineEl: lineRef.current!,
            highlightEl: highlightRef.current!,
            getLayout: () => layoutRef.current,
            getRenderScale: () => SCALE,
            getViewportSize: viewportSize,
            getObscured: () => OBSCURED,
        });
        controllerRef.current = controller;
        store.setPlaybackStatus('playing');
        return () => {
            controller.destroy();
            unsubscribe();
            store.resetPlayback();
        };
    }, [engine]);

    const correctPage = () => {
        const line = lineRef.current!;
        const publish = (next: Recording) => {
            window.__pageCorrection = next;
            setRecording(next);
        };
        const before = boundsOf(line);
        const { view, setView, setPlaybackStatus } = useViewerStore.getState();
        const { width, height } = viewportSize();

        setView(
            clampScroll(
                reanchorView(view, layoutRef.current, CORRECTED_LAYOUT, width, height, OBSCURED),
                CORRECTED_LAYOUT,
                width,
                height,
                OBSCURED,
            ),
        );
        layoutRef.current = CORRECTED_LAYOUT;
        flushSync(() => {
            setLayout(CORRECTED_LAYOUT);
            publish({ before });
        });
        engine.correct();
        if (pausesOnCorrection) {
            setPlaybackStatus('paused');
        }
        controllerRef.current!.wake();

        // Frame callbacks run in request order, so this reads the line after the controller has drawn it.
        requestAnimationFrame((firstAt) => {
            const pageTwo = layoutRef.current.layouts[1]!;
            const first = {
                ...boundsOf(line),
                ...engine.lastDraw(),
                pageTwo: { width: pageTwo.width, height: pageTwo.height },
            };
            publish({ before, first });
            if (!pausesOnCorrection) {
                engine.advanceFrom(firstAt);
            }
            const recordLater = (now: number) => {
                if (now - firstAt < LATER_MS) {
                    requestAnimationFrame(recordLater);
                    return;
                }
                publish({ before, first, later: boundsOf(line) });
            };
            requestAnimationFrame(recordLater);
        });
    };

    return (
        <main className="fixed inset-0 overflow-hidden bg-neutral-200">
            <div
                ref={wrapperRef}
                className="absolute left-0 top-0"
                style={{
                    transformOrigin: '0 0',
                    width: layout.contentWidth * SCALE,
                    height: layout.contentHeight * SCALE,
                }}
            >
                {layout.layouts.map((page, index) => (
                    <div
                        key={index}
                        data-page-index={index}
                        className="absolute border border-neutral-500 bg-white"
                        style={{
                            top: page.top * SCALE,
                            left: page.left * SCALE,
                            width: page.width * SCALE,
                            height: page.height * SCALE,
                            backgroundImage: STAFF_RULES,
                        }}
                    />
                ))}
                <div
                    ref={highlightRef}
                    data-testid="measure-highlight"
                    className="pointer-events-none absolute left-0 top-0 rounded-[2px] bg-accent/10"
                    style={{ display: 'none' }}
                />
                <div
                    ref={lineRef}
                    data-testid="playhead-line"
                    className="pointer-events-none absolute left-0 top-0 w-[2px] rounded-full bg-accent/70"
                    style={{ display: 'none' }}
                />
            </div>
            <div
                data-testid="top-strip"
                className="fixed inset-x-0 top-0 flex items-center gap-2 border-b-2 border-neutral-800 bg-white/80 px-2"
                style={{ height: OBSCURED.top }}
            >
                <button
                    type="button"
                    disabled={recording !== null}
                    onClick={correctPage}
                    className="shrink-0 rounded border border-neutral-800 bg-white px-2 py-1 text-xs disabled:opacity-50"
                >
                    Correct page
                </button>
                <output data-testid="line-bounds" className="whitespace-pre text-[10px] leading-tight tabular-nums">
                    {recording
                        ? [
                              describe('Before', recording.before),
                              recording.first && describe('First draw', recording.first),
                              recording.later && describe(`+${LATER_MS} ms`, recording.later),
                          ]
                              .filter(Boolean)
                              .join('\n')
                        : 'Line bounds appear after the correction.'}
                </output>
            </div>
            <div
                data-testid="bottom-strip"
                className="fixed inset-x-0 bottom-0 border-t-2 border-neutral-800 bg-white/80"
                style={{ height: OBSCURED.bottom }}
            />
        </main>
    );
};

createRoot(document.getElementById('root')!).render(<Fixture />);
