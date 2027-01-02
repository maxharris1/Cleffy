// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlayheadController, playheadRect } from '@/features/playback/PlayheadController';
import { measureIndexAtPagePoint } from '@/features/playback/scoreTime';
import { clampScroll, computeDocumentLayout, fitPageWidthScale, reanchorView } from '@/features/viewer/geometry';
import type { DocumentLayout, ObscuredEdges } from '@/features/viewer/geometry';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';

describe('playheadRect', () => {
    it('sweeps linearly through a measure on the right system band', () => {
        // Middle of m1 (ticks 480–2400, x 0.24–0.58, system 0 on page 0).
        const rect = playheadRect(tinyScore, 480 + 960);
        expect(rect).not.toBeNull();
        expect(rect?.measureIndex).toBe(1);
        expect(rect?.pageIndex).toBe(0);
        expect(rect?.x).toBeCloseTo(0.24 + 0.5 * (0.58 - 0.24), 5);
        expect(rect?.y0).toBe(0.1);
        expect(rect?.y1).toBe(0.28);
    });

    it('crosses systems and pages with the measure map', () => {
        expect(playheadRect(tinyScore, 4320)?.pageIndex).toBe(0); // m3 → system 1
        expect(playheadRect(tinyScore, 4320)?.y0).toBe(0.4);
        expect(playheadRect(tinyScore, 8160)?.pageIndex).toBe(1); // m5 → page 1
        expect(playheadRect(tinyScore, 999999)?.measureIndex).toBe(8); // clamped to the last measure
    });

    it('hides on geometry-less measures', () => {
        const degraded = {
            ...tinyScore,
            measures: tinyScore.measures.map((m, i) => (i === 1 ? { ...m, sys: -1, page: -1 } : m)),
        };
        expect(playheadRect(degraded, 1000)).toBeNull();
        expect(playheadRect(degraded, 0)).not.toBeNull();
    });
});

describe('PlayheadController drawing', () => {
    const frames: FrameRequestCallback[] = [];
    const flushFrame = () => {
        const pending = frames.splice(0, frames.length);
        for (const callback of pending) {
            callback(0);
        }
    };

    const EMPTY_LAYOUT: DocumentLayout = { layouts: [], contentWidth: 0, contentHeight: 0 };
    const PAGED_LAYOUT = computeDocumentLayout([
        { width: 612, height: 792 },
        { width: 612, height: 792 },
    ]);

    const mount = (getLayout: () => DocumentLayout) => {
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        const lineEl = document.createElement('div');
        const highlightEl = document.createElement('div');
        const controller = new PlayheadController({
            // No engine yet: a freshly opened, never-played score sits at tick 0.
            getEngine: () => null,
            getScore: () => tinyScore,
            lineEl,
            highlightEl,
            getLayout,
            getRenderScale: () => 1,
            getViewportSize: () => ({ width: 800, height: 600 }),
        });
        return { controller, lineEl, highlightEl };
    };

    afterEach(() => {
        frames.length = 0;
        vi.unstubAllGlobals();
        useViewerStore.getState().resetPlayback();
    });

    it('shows the playhead and highlight on the opening measure without pressing play', () => {
        const { controller, lineEl, highlightEl } = mount(() => PAGED_LAYOUT);
        flushFrame();
        expect(lineEl.style.display).toBe('block');
        expect(highlightEl.style.display).toBe('block');
        expect(useViewerStore.getState().currentMeasureIndex).toBe(0);
        controller.destroy();
    });

    it('keeps retrying until the pages are measured (reopening a cached score)', () => {
        let layout = EMPTY_LAYOUT;
        const { controller, lineEl, highlightEl } = mount(() => layout);

        // The controller can start before the PDF has laid out: nothing to draw
        // on, and the tick never moves while paused.
        flushFrame();
        expect(lineEl.style.display).toBe('none');
        flushFrame();
        expect(lineEl.style.display).toBe('none');

        layout = PAGED_LAYOUT;
        flushFrame();
        expect(lineEl.style.display).toBe('block');
        expect(highlightEl.style.display).toBe('block');
        expect(Number.parseFloat(highlightEl.style.height)).toBeGreaterThan(0);
        controller.destroy();
    });
});

describe('PlayheadController follow scroll', () => {
    const frames: FrameRequestCallback[] = [];
    const flushFrame = () => {
        const pending = frames.splice(0, frames.length);
        for (const callback of pending) {
            callback(0);
        }
    };
    const LAYOUT = computeDocumentLayout([
        { width: 612, height: 792 },
        { width: 612, height: 792 },
    ]);
    const VIEWPORT = { width: 800, height: 600 };
    const LAST_TICK = 999999;

    /** Follow the measure at `tick` from the top of the score; returns the settled view. */
    const followTo = (tick: number, obscured?: ObscuredEdges) => {
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        useViewerStore.getState().setView({ scale: 1, scrollX: 0, scrollY: 0 });
        const controller = new PlayheadController({
            getEngine: () => ({ getPositionTicks: () => tick }) as unknown as PlaybackEngine,
            getScore: () => tinyScore,
            lineEl: document.createElement('div'),
            highlightEl: document.createElement('div'),
            getLayout: () => LAYOUT,
            getRenderScale: () => 1,
            getViewportSize: () => VIEWPORT,
            ...(obscured ? { getObscured: () => obscured } : {}),
        });
        flushFrame();
        now = 10_000;
        flushFrame();
        controller.destroy();
        return useViewerStore.getState().view;
    };

    afterEach(() => {
        frames.length = 0;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        useViewerStore.getState().resetPlayback();
        useViewerStore.getState().setView({ scale: 1, scrollX: 0, scrollY: 0 });
    });

    it('scrolls the last systems clear of a bottom toolbar, past the unobscured scroll limit', () => {
        const rect = playheadRect(tinyScore, LAST_TICK)!;
        const page = LAYOUT.layouts[rect.pageIndex]!;
        const systemTop = page.top + rect.y0 * page.height;
        const unobscuredMax = LAYOUT.contentHeight - VIEWPORT.height;

        // Without the toolbar the follow target is clamped at the end of the content.
        expect(followTo(LAST_TICK).scrollY).toBeCloseTo(unobscuredMax, 5);

        // A 200px phone toolbar lets the view scroll 200px further, and the
        // system lands near the top of the strip the toolbar leaves visible.
        const view = followTo(LAST_TICK, { top: 0, bottom: 200 });
        expect(view.scrollY).toBeGreaterThan(unobscuredMax);
        expect(systemTop - view.scrollY).toBeCloseTo(400 * 0.12, 5);
    });

    it('keeps the opening system below a top toolbar instead of snapping the view back to 0', () => {
        const rect = playheadRect(tinyScore, 0)!;
        const page = LAYOUT.layouts[rect.pageIndex]!;
        const systemTop = page.top + rect.y0 * page.height;
        const view = followTo(0, { top: 80, bottom: 0 });
        // Anchored below the toolbar: 80px + 12% of the 520px left visible,
        // which takes a negative scroll offset clampScroll allows only when told
        // about the toolbar.
        expect(view.scrollY).toBeLessThan(0);
        expect(systemTop - view.scrollY).toBeCloseTo(80 + 520 * 0.12, 5);
    });
});

describe('PlayheadController following', () => {
    const frames: FrameRequestCallback[] = [];
    const LAYOUT = computeDocumentLayout([
        { width: 612, height: 792 },
        { width: 612, height: 792 },
    ]);
    const PHONE_LANDSCAPE = { width: 896, height: 414 };
    const DESKTOP = { width: 1280, height: 800 };
    const RENDER_SCALE = 2;
    const LINE_WIDTH = 2;
    const store = useViewerStore.getState;
    const tickOf = (measure: number) => tinyScore.measures[measure]!.tick;
    const topOfSystem = (system: number, scale = 1) => {
        const { page, y0 } = tinyScore.systems[system]!;
        return (LAYOUT.layouts[page]!.top + y0 * LAYOUT.layouts[page]!.height) * scale;
    };

    interface Setup {
        measure: number;
        viewport?: { width: number; height: number };
        scale?: number;
        obscured?: ObscuredEdges;
        held?: boolean;
        score?: typeof tinyScore;
        layout?: DocumentLayout;
    }

    const open = ({
        measure,
        viewport = PHONE_LANDSCAPE,
        scale = 1,
        obscured = { top: 0, bottom: 0 },
        held = false,
        score = tinyScore,
        layout = LAYOUT,
    }: Setup) => {
        let now = 0;
        let tick = tickOf(measure);
        let renderScale = RENDER_SCALE;
        let toolbar = obscured;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        store().setView({ scale, scrollX: 0, scrollY: 0 });
        const lineEl = document.createElement('div');
        const highlightEl = document.createElement('div');
        const controller = new PlayheadController({
            getEngine: () => ({ getPositionTicks: () => tick }) as unknown as PlaybackEngine,
            getScore: () => score,
            lineEl,
            highlightEl,
            getLayout: () => layout,
            getRenderScale: () => renderScale,
            getViewportSize: () => viewport,
            getObscured: () => obscured,
            getToolbarEdges: () => toolbar,
            isViewHeld: () => held,
        });
        const advance = (ms: number, nextTick = tick) => {
            tick = nextTick;
            now += ms;
            for (const callback of frames.splice(0)) {
                callback(now);
            }
        };
        const settle = () => {
            advance(0);
            advance(10_000);
        };
        const onScreen = (el: HTMLElement, view = store().view) => {
            const [x, y] = el.style.transform.match(/-?[\d.]+(?=px)/g)!.map(Number) as [number, number];
            const toScreen = view.scale / renderScale;
            return {
                x: x * toScreen - view.scrollX,
                top: y * toScreen - view.scrollY,
                bottom: (y + Number.parseFloat(el.style.height)) * toScreen - view.scrollY,
            };
        };
        const lineShows = (view = store().view) => {
            const { x: left, top, bottom } = onScreen(lineEl, view);
            const right = left + (LINE_WIDTH * view.scale) / renderScale;
            return (
                left >= 0 &&
                right <= viewport.width &&
                top >= obscured.top &&
                bottom <= viewport.height - obscured.bottom
            );
        };
        const seek = (next: number, ms = 0) => {
            tick = next;
            store().notePlayheadJump();
            advance(ms);
        };
        const step = (next: number) => seek(tickOf(next));
        const zoom = (next: number, nextTick = tick) => {
            renderScale = next;
            controller.wake();
            advance(0, nextTick);
        };
        const setLayout = (next: DocumentLayout) => {
            layout = next;
        };
        const setToolbar = (next: ObscuredEdges) => {
            toolbar = next;
            obscured = next;
        };
        const setNotice = (top: number) => {
            obscured = { ...toolbar, top: Math.max(toolbar.top, top) };
        };
        const resizeLikePdfViewport = (next: { width: number; height: number }, edges = obscured, nextTick = tick) => {
            const { view } = store();
            const scale =
                (view.scale * fitPageWidthScale(layout, next.width)) / fitPageWidthScale(layout, viewport.width);
            const reframed = clampScroll(
                {
                    scale,
                    scrollX: ((view.scrollX + viewport.width / 2) / view.scale) * scale - next.width / 2,
                    scrollY: ((view.scrollY + viewport.height / 2) / view.scale) * scale - next.height / 2,
                },
                layout,
                next.width,
                next.height,
                edges,
            );
            store().setView(reframed);
            viewport = next;
            setToolbar(edges);
            const writes = watchScroll();
            zoom(scale, nextTick);
            return { reframed, writes };
        };
        settle();
        return {
            controller,
            lineEl,
            highlightEl,
            advance,
            settle,
            onScreen,
            lineShows,
            step,
            seek,
            zoom,
            setLayout,
            setToolbar,
            setNotice,
            resizeLikePdfViewport,
        };
    };

    afterEach(() => {
        frames.length = 0;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        store().resetPlayback();
        store().setView({ scale: 1, scrollX: 0, scrollY: 0 });
    });

    const originalSetView = store().setView;
    const watchScroll = () => {
        const writes = vi.fn(originalSetView);
        useViewerStore.setState({ setView: writes });
        return writes;
    };
    afterEach(() => useViewerStore.setState({ setView: originalSetView }));

    describe('a page remeasured while paused', () => {
        const page = { width: 612, height: 792 };
        const obscured = { top: 60, bottom: 93 };
        const paused = ({
            spread = false,
            scale = 1.6,
            estimated = { ...page, width: page.width * 2.25 },
            held = false,
        } = {}) => {
            const columns = spread ? 2 : 1;
            const width = spread ? 896 : 390;
            const height = 844;
            const estimate = computeDocumentLayout([page, estimated], columns);
            const actual = computeDocumentLayout([page, page], columns);
            store().setPlaybackStatus('paused');
            const player = open({ measure: 6, layout: estimate, viewport: { width, height }, obscured, scale, held });
            player.step(7);
            player.settle();
            expect(player.lineShows()).toBe(!held);

            const remeasure = (nextTick?: number) => {
                const centered = reanchorView(store().view, estimate, actual, width, height, obscured);
                const reanchored = clampScroll(centered, actual, width, height, obscured);
                store().setView(reanchored);
                const writes = watchScroll();
                player.setLayout(actual);
                player.zoom(reanchored.scale, nextTick);
                return { reanchored, writes };
            };
            return { ...player, remeasure };
        };
        const playing = (options: Parameters<typeof paused>[0] = {}) => {
            const player = paused(options);
            store().setPlaybackStatus('playing');
            player.advance(0);
            return player;
        };
        const withinBar = tickOf(7) + 12;

        describe.each([false, true])('reduced motion %s', (reduce) => {
            it.each([
                { name: 'portrait' },
                { name: 'spread', spread: true },
                { name: 'a tall line', scale: 2.05 },
                { name: 'a horizontal shift', estimated: { ...page, width: 200 } },
                { name: 'a height correction', scale: 3.6, estimated: { ...page, height: 360 } },
            ])('recovers on the first frame and stays visible for $name', ({ name, ...options }) => {
                vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                const player = paused(options);
                expect(frames).toHaveLength(0);
                const { reanchored } = player.remeasure();
                expect(player.lineShows(reanchored), name).toBe(false);
                expect(player.lineShows(), JSON.stringify(player.onScreen(player.lineEl))).toBe(true);
                const first = store().view;
                expect(first.scale).toBe(reanchored.scale);
                player.advance(400);
                expect(player.lineShows()).toBe(true);
                expect(store().view).toEqual(first);
                expect(frames).toHaveLength(0);
                player.controller.destroy();
            });
        });

        describe.each([false, true])('when the tick moves on the same frame, reduced motion %s', (reduce) => {
            describe.each([
                { name: 'portrait' },
                { name: 'spread', spread: true },
                { name: 'a tall line', scale: 2.05 },
            ])('$name', ({ name, ...options }) => {
                it.each(['advances', 'pauses'])(
                    'shows the line on the first frame and 400 ms later as it %s',
                    (then) => {
                        vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                        const player = playing(options);
                        if (then === 'pauses') {
                            store().setPlaybackStatus('paused');
                        }
                        const { reanchored } = player.remeasure(withinBar);
                        expect(player.lineShows(reanchored), name).toBe(false);
                        expect(player.lineShows(), JSON.stringify(player.onScreen(player.lineEl))).toBe(true);
                        expect(store().view.scale).toBe(reanchored.scale);
                        if (then === 'pauses') {
                            expect(frames).toHaveLength(0);
                        }
                        player.advance(400, then === 'pauses' ? withinBar : tickOf(7) + 300);
                        expect(player.lineShows()).toBe(true);
                        player.controller.destroy();
                    },
                );
            });
        });

        it('leaves a line that stays visible in place when the tick moves too', () => {
            const player = playing({ estimated: { ...page, width: page.width * 1.25 } });
            const { writes } = player.remeasure(withinBar);
            player.advance(400);
            expect(player.lineShows()).toBe(true);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it.each(['off', 'suspended', 'held', 'panned'] as const)(
            'does not scroll while %s as the tick moves',
            (mode) => {
                const player = playing({ held: mode === 'held' });
                if (mode === 'panned') {
                    player.controller.notifyUserGesture();
                    expect(store().followMode).toBe('suspended');
                } else if (mode !== 'held') {
                    store().setFollowMode(mode);
                }
                const { writes } = player.remeasure(withinBar);
                player.advance(400);
                expect(player.lineShows()).toBe(false);
                expect(writes).not.toHaveBeenCalled();
                player.controller.destroy();
            },
        );

        it('glides back on an explicit resume after a correction on a moving tick', () => {
            const player = playing();
            player.controller.notifyUserGesture();
            const { reanchored } = player.remeasure(withinBar);
            expect(player.lineShows()).toBe(false);
            store().setFollowMode('on');
            player.advance(0);
            expect(store().view).toEqual(reanchored);
            player.advance(400);
            expect(player.lineShows()).toBe(true);
            player.step(8);
            player.settle();
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('leaves a visible line outside the comfort band in place', () => {
            const player = paused({ estimated: { ...page, width: page.width * 1.25 } });
            const { writes } = player.remeasure();
            player.advance(400);
            expect(player.lineShows()).toBe(true);
            expect(player.onScreen(player.lineEl).top).toBeLessThan(obscured.top + 30);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it('respects a manual pan across measurement until following resumes', () => {
            const player = paused();
            player.controller.notifyUserGesture();
            store().setView({ ...store().view, scrollY: 0 });
            expect(store().followMode).toBe('on');
            const { writes } = player.remeasure();
            player.advance(400);
            expect(writes).not.toHaveBeenCalled();
            expect(player.lineShows()).toBe(false);
            store().setFollowMode('suspended');
            store().setFollowMode('on');
            player.settle();
            expect(player.lineShows()).toBe(true);
            player.step(8);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it.each(['seek', 'resume'])('recovers again after a manual pan and a %s', (action) => {
            const player = paused();
            player.controller.notifyUserGesture();
            store().setView({ ...store().view, scrollY: 0 });
            if (action === 'seek') {
                player.step(8);
            } else {
                store().setFollowMode('suspended');
                store().setFollowMode('on');
            }
            player.settle();
            expect(player.lineShows()).toBe(true);
            const { reanchored } = player.remeasure();
            expect(player.lineShows(reanchored)).toBe(false);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it.each(['off', 'suspended', 'held'] as const)('does not scroll while %s', (mode) => {
            const player = paused({ held: mode === 'held' });
            if (mode !== 'held') {
                store().setFollowMode(mode);
            }
            const { writes } = player.remeasure();
            player.advance(400);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it.each(['raster refresh', 'column switch'])('ignores a %s alone', (change) => {
            store().setPlaybackStatus('paused');
            const player = open({ measure: 7, scale: 2 });
            store().setView({ ...store().view, scrollY: 0 });
            expect(player.lineShows()).toBe(false);
            const writes = watchScroll();
            if (change === 'column switch') {
                player.setLayout(computeDocumentLayout([page, page], 2));
                player.controller.wake();
                player.advance(0);
            } else {
                player.zoom(3);
            }
            player.advance(400);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it.each([
            { change: 'raster refresh', columns: 1, renderScale: 3 },
            { change: 'column switch', columns: 2, renderScale: RENDER_SCALE },
        ] as const)('keeps the height of the view on a $change as the tick moves', ({ columns, renderScale }) => {
            store().setPlaybackStatus('paused');
            const player = open({ measure: 7, scale: 2 });
            store().setView({ ...store().view, scrollY: 0 });
            player.setLayout(computeDocumentLayout([page, page], columns));
            player.zoom(renderScale, withinBar);
            player.advance(400);
            expect(store().view.scrollY).toBe(0);
            expect(player.lineShows()).toBe(false);
            player.controller.destroy();
        });
    });

    describe('a viewport resized while playing', () => {
        const PORTRAIT = { width: 390, height: 844 };
        const LANDSCAPE = { width: 844, height: 390 };
        const PORTRAIT_EDGES = { top: 60, bottom: 93 };
        const LANDSCAPE_EDGES = { top: 48, bottom: 49 };
        const NO_EDGES = { top: 0, bottom: 0 };
        const START = tickOf(1);
        const rotation = { from: PORTRAIT, to: LANDSCAPE, edges: PORTRAIT_EDGES, nextEdges: LANDSCAPE_EDGES };

        const playing = ({ from = PORTRAIT, edges = PORTRAIT_EDGES, zoom = 1, held = false } = {}) => {
            store().setPlaybackStatus('paused');
            const scale = fitPageWidthScale(LAYOUT, from.width) * zoom;
            const player = open({ measure: 1, viewport: from, obscured: edges, scale, held });
            player.zoom(scale);
            const { top } = player.onScreen(player.lineEl);
            store().setView({ ...store().view, scrollY: store().view.scrollY + top - edges.top - 20 });
            store().setPlaybackStatus('playing');
            player.advance(0);
            return player;
        };

        describe.each([false, true])('reduced motion %s', (reduce) => {
            describe.each([
                { name: 'rotating a phone', ...rotation },
                {
                    name: 'shrinking a window',
                    from: DESKTOP,
                    to: { width: 980, height: 440 },
                    edges: NO_EDGES,
                    nextEdges: NO_EDGES,
                },
                {
                    name: 'shrinking only the height',
                    from: DESKTOP,
                    to: { width: 1280, height: 440 },
                    edges: NO_EDGES,
                    nextEdges: NO_EDGES,
                },
            ])('$name', ({ from, to, edges, nextEdges }) => {
                it.each([
                    { tick: 'advancing', by: 12 },
                    { tick: 'held', by: 0 },
                ])('shows the line on the next draw and after returning, tick $tick', ({ by }) => {
                    vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                    const player = playing({ from, edges });
                    expect(player.lineShows()).toBe(true);

                    const { reframed } = player.resizeLikePdfViewport(to, nextEdges, START + by);
                    expect(player.lineShows(reframed)).toBe(false);
                    expect(player.lineShows(), JSON.stringify(player.onScreen(player.lineEl))).toBe(true);
                    expect(store().view.scale).toBe(reframed.scale);
                    expect(store().currentMeasureIndex).toBe(1);
                    player.advance(400, START + by * 20);
                    expect(player.lineShows()).toBe(true);

                    const back = player.resizeLikePdfViewport(from, edges, START + by * 21);
                    expect(player.lineShows()).toBe(true);
                    expect(store().view.scale).toBe(back.reframed.scale);
                    player.advance(400, START + by * 40);
                    expect(player.lineShows()).toBe(true);
                    expect(store().currentMeasureIndex).toBe(1);
                    const { x } = player.onScreen(player.lineEl);
                    const measure = player.onScreen(player.highlightEl);
                    expect(x).toBeGreaterThanOrEqual(measure.x - 1);
                    expect(x).toBeLessThan(measure.x + Number.parseFloat(player.highlightEl.style.width));
                    player.controller.destroy();
                });
            });

            it.each([0, 12])('fills the band with a system taller than it, tick +%i', (by) => {
                vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                const player = playing({ zoom: 1.8 });
                const { reframed } = player.resizeLikePdfViewport(LANDSCAPE, LANDSCAPE_EDGES, START + by);
                expect(player.onScreen(player.lineEl, reframed).bottom).toBeLessThan(LANDSCAPE_EDGES.top);
                const { x, top, bottom } = player.onScreen(player.lineEl);
                expect(top).toBeCloseTo(LANDSCAPE_EDGES.top, 5);
                expect(bottom).toBeGreaterThan(LANDSCAPE.height - LANDSCAPE_EDGES.bottom);
                expect(x).toBeGreaterThanOrEqual(0);
                expect(x).toBeLessThan(LANDSCAPE.width);
                expect(store().view.scale).toBe(reframed.scale);

                const { reframed: again, writes } = player.resizeLikePdfViewport({ ...LANDSCAPE, height: 380 });
                expect(store().view).toEqual(again);
                player.advance(400);
                expect(writes).not.toHaveBeenCalled();
                player.controller.destroy();
            });
        });

        it('clears a toolbar that reports its new edge after the resize', () => {
            const player = playing();
            player.resizeLikePdfViewport(LANDSCAPE, NO_EDGES);
            expect(player.lineShows()).toBe(true);
            player.setToolbar({ top: 120, bottom: 0 });
            expect(player.lineShows()).toBe(false);
            player.advance(16);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('drops a glide aimed for the old viewport', () => {
            const player = playing({ from: DESKTOP, edges: NO_EDGES, zoom: 0.5 });
            const before = store().view.scrollY;
            player.step(2);
            player.advance(100);
            expect(store().view.scrollY).not.toBe(before);
            const { reframed, writes } = player.resizeLikePdfViewport({ width: 1180, height: 760 });
            expect(player.lineShows(reframed)).toBe(true);
            player.advance(100);
            player.advance(400);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it('keeps tracking the line sideways after a recovery', () => {
            const player = playing({ zoom: 2.2 });
            player.resizeLikePdfViewport(LANDSCAPE, LANDSCAPE_EDGES);
            const { scrollX, scrollY } = store().view;
            const end = tickOf(2) - 1;
            for (let tick = START; tick < end; tick += 40) {
                player.advance(16, tick);
                const { x } = player.onScreen(player.lineEl);
                expect(x).toBeGreaterThanOrEqual(0);
                expect(x).toBeLessThanOrEqual(LANDSCAPE.width);
            }
            expect(store().view.scrollX).toBeGreaterThan(scrollX);
            expect(store().view.scrollY).toBe(scrollY);
            player.controller.destroy();
        });

        it.each(['off', 'suspended', 'held', 'panned'] as const)('leaves the view alone while %s', (mode) => {
            const player = playing({ held: mode === 'held' });
            if (mode === 'panned') {
                player.controller.notifyUserGesture();
                expect(store().followMode).toBe('suspended');
            } else if (mode !== 'held') {
                store().setFollowMode(mode);
            }
            const { reframed, writes } = player.resizeLikePdfViewport(LANDSCAPE, LANDSCAPE_EDGES, START + 12);
            player.advance(400, START + 24);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            expect(store().view).toEqual(reframed);
            player.controller.destroy();
        });

        it.each([false, true])('leaves a paused view alone until Play, panned first: %s', (panned) => {
            const player = playing();
            store().setPlaybackStatus('paused');
            player.settle();
            if (panned) {
                player.controller.notifyUserGesture();
                expect(store().followMode).toBe('on');
            }
            const { writes } = player.resizeLikePdfViewport(LANDSCAPE, LANDSCAPE_EDGES);
            player.advance(400);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            store().setPlaybackStatus('playing');
            player.advance(0);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('leaves the view alone when a notice covers the line without a resize', () => {
            const player = playing();
            const writes = watchScroll();
            player.setNotice(300);
            player.advance(16, START + 12);
            player.advance(400, START + 24);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it.each([
            { edge: 'notice', when: 'on the next frame', frames: 0 },
            { edge: 'notice', when: 'once the resize has settled', frames: 60 },
            { edge: 'toolbar', when: 'once the resize has settled', frames: 60 },
        ])('leaves the view alone when a $edge covers the line $when', ({ edge, frames: elapsed }) => {
            const player = playing();
            const { writes } = player.resizeLikePdfViewport({ width: 400, height: 844 });
            for (let frame = 1; frame <= elapsed; frame++) {
                player.advance(16, START + frame * 12);
            }
            expect(player.lineShows()).toBe(true);
            writes.mockClear();
            if (edge === 'notice') {
                player.setNotice(120);
            } else {
                player.setToolbar({ ...PORTRAIT_EDGES, top: 120 });
            }
            player.advance(16, START + (elapsed + 1) * 12);
            player.advance(16, START + (elapsed + 2) * 12);
            expect(player.lineShows()).toBe(false);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });
    });

    describe('starting playback after zooming or panning', () => {
        const viewport = { width: 390, height: 740 };
        const obscured = { top: 60, bottom: 80 };
        const scale = 4;
        const page = { width: 600, height: 500 };
        const layout = computeDocumentLayout([page, page]);
        const score: ScoreData = {
            ...tinyScore,
            totalTicks: 4000,
            measures: [
                { n: 0, tick: 0, dTicks: 2000, page: 0, sys: 0, x0: 0.1, x1: 0.9 },
                { n: 1, tick: 2000, dTicks: 2000, page: 1, sys: 1, x0: 0.1, x1: 0.9 },
            ],
            systems: [
                { page: 0, y0: 0.5, y1: 0.6 },
                { page: 1, y0: 0.2, y1: 0.3 },
            ],
        };
        const page0 = layout.layouts[0]!;
        const systemTop = (page0.top + 0.5 * page0.height) * scale;
        const systemBottom = (page0.top + 0.6 * page0.height) * scale;

        const scrollXFor = (tick: number, xPos: 'inside' | 'outside') => {
            const rect = playheadRect(score, tick)!;
            const contentX = (page0.left + rect.x * page0.width) * scale;
            if (xPos === 'inside') {
                return Math.max(0, contentX - 180);
            }
            return contentX > viewport.width ? 0 : contentX + 500;
        };

        const prepare = ({
            reduce = false,
            status,
            tick,
            yPos,
            xPos,
            held = false,
            gesture = false,
        }: {
            reduce?: boolean;
            status: 'idle' | 'paused';
            tick: number;
            yPos: 'above' | 'below' | 'visible-top' | 'visible-bottom';
            xPos: 'inside' | 'outside';
            held?: boolean;
            gesture?: boolean;
        }) => {
            vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
            const player = open({ measure: 0, viewport, obscured, scale: 1, score, layout, held });
            if (tick > 0) {
                player.seek(tick);
                player.settle();
            }
            store().setPlaybackStatus(status);
            player.advance(0);
            if (gesture) {
                player.controller.notifyUserGesture();
            }
            const scrollY =
                yPos === 'above'
                    ? systemBottom + 60
                    : yPos === 'below'
                      ? systemTop - viewport.height - 60
                      : yPos === 'visible-top'
                        ? systemTop - (obscured.top + 5)
                        : systemBottom - (viewport.height - obscured.bottom - 5);
            const framed = clampScroll(
                { scale, scrollX: scrollXFor(tick, xPos), scrollY },
                layout,
                viewport.width,
                viewport.height,
                obscured,
            );
            store().setView(framed);
            return { player, framed };
        };

        const expectVisible = (player: ReturnType<typeof open>, label: string) => {
            const { x: left, top, bottom } = player.onScreen(player.lineEl);
            const right = left + (LINE_WIDTH * store().view.scale) / RENDER_SCALE;
            expect(bottom - top, label).toBeCloseTo(200, 5);
            expect(top, label).toBeGreaterThanOrEqual(obscured.top);
            expect(bottom, label).toBeLessThanOrEqual(viewport.height - obscured.bottom);
            expect(left, label).toBeGreaterThanOrEqual(0);
            expect(right, label).toBeLessThanOrEqual(viewport.width);
            expect(store().view.scale, label).toBe(scale);
        };

        const startCases = (
            [
                { status: 'idle', tick: 0 },
                { status: 'paused', tick: 500 },
            ] as const
        ).flatMap(({ status, tick }) =>
            (['above', 'below'] as const).flatMap((yPos) =>
                (['inside', 'outside'] as const).flatMap((xPos) =>
                    (['direct', 'loading', 'count-in'] as const).map((path) => ({
                        status,
                        tick,
                        yPos,
                        xPos,
                        path,
                    })),
                ),
            ),
        );

        describe.each([false, true])('reduced motion %s', (reduce) => {
            it.each(startCases)(
                'restores $status at tick $tick ($yPos, X $xPos) via $path on frame 0 and 19 advancing frames',
                ({ status, tick, yPos, xPos, path }) => {
                    const { player, framed } = prepare({
                        reduce,
                        status,
                        tick,
                        yPos,
                        xPos,
                        gesture: status === 'paused',
                    });
                    expect(player.lineShows(framed)).toBe(false);
                    const beforeStart = player.onScreen(player.lineEl, framed);
                    if (yPos === 'above') {
                        expect(beforeStart.bottom).toBeLessThan(obscured.top);
                    } else {
                        expect(beforeStart.top).toBeGreaterThan(viewport.height - obscured.bottom);
                    }

                    if (path === 'loading') {
                        const writes = watchScroll();
                        store().setPlaybackStatus('loading');
                        player.advance(16);
                        expect(writes).not.toHaveBeenCalled();
                        expect(store().view).toEqual(framed);
                        store().setPlaybackStatus('playing');
                        player.advance(16);
                        expectVisible(player, 'first playing frame after loading');
                    } else if (path === 'count-in') {
                        store().setPlaybackStatus('counting');
                        player.advance(16);
                        expectVisible(player, 'first counting frame');
                        player.advance(16);
                        expectVisible(player, 'second counting frame');
                        store().setPlaybackStatus('playing');
                        player.advance(16);
                        expectVisible(player, 'first playing frame after count-in');
                    } else {
                        store().setPlaybackStatus('playing');
                        player.advance(16);
                        expectVisible(player, 'first playing frame');
                    }

                    const restoredY = store().view.scrollY;
                    for (let frame = 1; frame <= 19; frame++) {
                        player.advance(16, tick + frame * 70);
                        expectVisible(player, `advancing frame ${frame}`);
                        expect(store().view.scrollY).toBe(restoredY);
                    }
                    player.controller.destroy();
                },
            );
        });

        it('keeps idle and paused framing across zoom, raster refresh, loading, and cancelled start', () => {
            const { player, framed } = prepare({ status: 'idle', tick: 0, yPos: 'above', xPos: 'outside' });
            const writes = watchScroll();

            player.zoom(scale);
            player.advance(100);
            store().setPlaybackStatus('loading');
            player.advance(16);
            store().setPlaybackStatus('paused');
            player.advance(16);
            store().setPlaybackStatus('playing');
            store().setPlaybackStatus('paused');
            player.advance(16);

            expect(writes).not.toHaveBeenCalled();
            expect(store().view).toEqual(framed);
            expect(frames).toHaveLength(0);
            player.controller.destroy();
        });

        it('cancels a pending start check when a user gesture arrives before the draw', () => {
            const { player, framed } = prepare({ status: 'paused', tick: 500, yPos: 'above', xPos: 'outside' });
            const writes = watchScroll();
            store().setPlaybackStatus('playing');
            player.controller.notifyUserGesture();
            player.advance(16);
            expect(writes).not.toHaveBeenCalled();
            expect(store().view).toEqual(framed);
            expect(store().followMode).toBe('suspended');
            player.controller.destroy();
        });

        it.each(['off', 'suspended', 'held'] as const)('does not scroll on start while %s', (mode) => {
            const { player, framed } = prepare({
                status: 'paused',
                tick: 500,
                yPos: 'above',
                xPos: 'outside',
                held: mode === 'held',
            });
            if (mode !== 'held') {
                store().setFollowMode(mode);
            }
            const writes = watchScroll();
            store().setPlaybackStatus('counting');
            player.advance(16);
            store().setPlaybackStatus('playing');
            for (let frame = 1; frame <= 19; frame++) {
                player.advance(16, 500 + frame * 70);
            }
            expect(writes).not.toHaveBeenCalled();
            expect(store().view).toEqual(framed);
            player.controller.destroy();
        });

        it.each([
            { name: 'near top strip with X outside', yPos: 'visible-top' as const, xPos: 'outside' as const },
            { name: 'near bottom strip with X outside', yPos: 'visible-bottom' as const, xPos: 'outside' as const },
            { name: 'near top strip with X inside', yPos: 'visible-top' as const, xPos: 'inside' as const },
        ])('preserves visible vertical framing $name', ({ name, yPos, xPos }) => {
            const { player, framed } = prepare({ status: 'paused', tick: 500, yPos, xPos });
            const writes = watchScroll();
            store().setPlaybackStatus('playing');
            player.advance(16);

            expectVisible(player, name);
            expect(store().view.scrollY).toBe(framed.scrollY);
            expect(store().view.scale).toBe(scale);
            if (xPos === 'inside') {
                expect(writes).not.toHaveBeenCalled();
                expect(store().view).toEqual(framed);
            } else {
                expect(store().view.scrollX).not.toBe(framed.scrollX);
            }
            player.controller.destroy();
        });

        it('keeps horizontal tracking, explicit resume, scale, and rAF cleanup after start recovery', () => {
            const { player } = prepare({ status: 'paused', tick: 500, yPos: 'below', xPos: 'outside' });
            store().setPlaybackStatus('playing');
            player.advance(16);
            expectVisible(player, 'start');
            const startX = store().view.scrollX;
            const startY = store().view.scrollY;

            for (let frame = 1; frame <= 19; frame++) {
                player.advance(16, 500 + frame * 70);
                expectVisible(player, `track frame ${frame}`);
            }
            expect(store().view.scrollX).toBeGreaterThan(startX);
            expect(store().view.scrollY).toBe(startY);
            expect(store().view.scale).toBe(scale);

            player.controller.notifyUserGesture();
            expect(store().followMode).toBe('suspended');
            store().setView({ scale, scrollX: 0, scrollY: systemBottom + 60 });
            expect(player.lineShows()).toBe(false);
            store().setFollowMode('on');
            player.settle();
            expectVisible(player, 'after explicit resume');

            store().setPlaybackStatus('paused');
            player.advance(16);
            expect(frames).toHaveLength(0);
            player.controller.destroy();
        });
    });

    describe('across a wide measure', () => {
        const viewport = { width: 390, height: 844 };
        const wide = { measure: 1, viewport, scale: 5 };
        const engraved = {
            ...tinyScore,
            measures: tinyScore.measures.map((m, i) =>
                i === 1
                    ? {
                          ...m,
                          sl: [
                              { t: 0, x: 0.27 },
                              { t: 480, x: 0.48 },
                          ],
                      }
                    : m,
            ),
        };

        describe.each([
            { name: 'linear', measure: 1, score: tinyScore },
            { name: 'engraved columns', measure: 1, score: engraved },
            { name: 'second page', measure: 5, score: tinyScore },
        ])('$name', ({ measure, score }) => {
            const { tick, dTicks } = score.measures[measure]!;
            const late = tick + dTicks * 0.8;
            const start = (reduce: boolean) => {
                vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                return open({ ...wide, measure, score });
            };

            it.each([false, true])('shows both edges on every advancing frame, reduced motion %s', (reduce) => {
                const player = start(reduce);
                const scrollY = store().view.scrollY + 80;
                store().setView({ ...store().view, scrollY });
                store().setPlaybackStatus('playing');
                for (let frame = 1; frame < 160; frame++) {
                    player.advance(16, tick + (frame * dTicks) / 160);
                    expect(player.lineShows(), `frame ${frame}`).toBe(true);
                    expect(store().view).toMatchObject({ scale: wide.scale, scrollY });
                }
                player.controller.destroy();
            });

            it.each([false, true])('jumps both ways at rest, reduced motion %s', (reduce) => {
                const player = start(reduce);
                store().setPlaybackStatus('paused');
                for (const position of [late, tick]) {
                    player.seek(position);
                    const first = store().view;
                    expect(player.lineShows()).toBe(true);
                    player.settle();
                    expect(store().view).toEqual(first);
                }
                player.controller.destroy();
            });

            it.each([false, true])('resumes at a late tick, reduced motion %s', (reduce) => {
                const player = start(reduce);
                store().setFollowMode('suspended');
                player.seek(late);
                store().setView({ ...store().view, scrollX: 0 });
                expect(player.lineShows()).toBe(false);
                store().setFollowMode('on');
                player.advance(0);
                expect(player.lineShows()).toBe(reduce);
                player.advance(80);
                const midway = store().view.scrollX;
                expect(midway).toBeGreaterThan(0);
                player.settle();
                if (!reduce) {
                    expect(midway).toBeLessThan(store().view.scrollX);
                }
                expect(player.lineShows()).toBe(true);
                expect(store().view.scale).toBe(wide.scale);
                player.controller.destroy();
            });
        });

        it('leaves an idle pan and zoom alone until the tick moves', () => {
            const player = open(wide);
            player.controller.notifyUserGesture();
            store().setView({ ...store().view, scrollX: 1400 });
            const writes = watchScroll();
            player.seek(tickOf(1));
            player.zoom(5);
            player.settle();
            expect(writes).not.toHaveBeenCalled();
            expect(player.lineShows()).toBe(false);
            player.seek(tickOf(1) + 1);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it.each(['off', 'suspended', 'held'] as const)('does not scroll while %s', (mode) => {
            const player = open({ ...wide, held: mode === 'held' });
            if (mode !== 'held') {
                player.seek(tickOf(1) + 440);
                store().setFollowMode(mode);
            }
            const writes = watchScroll();
            player.seek(tickOf(1) + 1500, 16);
            player.settle();
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it('scrolls only during a bounded glide as the line approaches the edge', () => {
            const player = open(wide);
            const writes = watchScroll();
            const advance = (start: number, end: number) => {
                for (let i = start; i < end; i++) {
                    player.seek(tickOf(1) + i * 10, 16);
                    expect(player.lineShows()).toBe(true);
                }
            };
            advance(1, 31);
            expect(writes).not.toHaveBeenCalled();
            advance(31, 66);
            expect(writes.mock.calls.length).toBeGreaterThan(1);
            expect(writes.mock.calls.length).toBeLessThanOrEqual(19);
            writes.mockClear();
            advance(66, 80);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it.each([530, 1400])('keeps the vertical glide when the barline target would lose tick +%i', (offset) => {
            const player = open({ ...wide, measure: 2 });
            store().setView({ scale: wide.scale, scrollX: 720, scrollY: topOfSystem(0, wide.scale) - 20 });
            player.step(1);
            expect(player.onScreen(player.lineEl).top).toBeCloseTo(20);
            player.seek(tickOf(1) + offset, 16);
            for (let i = 0; i < 20; i++) {
                expect(player.lineShows()).toBe(true);
                player.advance(16);
            }
            expect(player.onScreen(player.lineEl).top).toBeCloseTo(viewport.height * 0.12);
            expect(store().view.scale).toBe(wide.scale);
            player.controller.destroy();
        });

        const resumeDuringPlayback = (offset: number, panY = 0) => {
            const player = open(wide);
            const barline = store().view;
            const tick = tickOf(1) + offset;
            store().setPlaybackStatus('playing');
            player.controller.notifyUserGesture();
            expect(store().followMode).toBe('suspended');
            store().setView({ ...barline, scrollX: 0, scrollY: barline.scrollY + panY });
            player.advance(16, tick);
            expect(player.lineShows()).toBe(false);

            store().setFollowMode('on');
            player.advance(0);
            expect(store().view.scrollX).toBe(0);
            return { player, barline, tick };
        };

        it.each([
            { offset: 300, panY: 0 },
            { offset: 300, panY: 600 },
            { offset: 403, panY: 0 },
            { offset: 1500, panY: 0 },
        ])('glides back during playback from tick +$offset with vertical pan $panY', ({ offset, panY }) => {
            const { player, barline, tick } = resumeDuringPlayback(offset, panY);
            player.advance(16, tick + 10);
            const first = store().view.scrollX;
            player.advance(80, tick + 60);
            const midway = store().view.scrollX;
            player.advance(184);
            const settled = store().view;
            expect(first).toBeGreaterThan(0);
            expect(first).toBeLessThan(midway);
            expect(midway).toBeLessThan(settled.scrollX);
            expect(settled.scrollY).toBeCloseTo(barline.scrollY);
            expect(player.lineShows()).toBe(true);
            if (player.lineShows(barline)) {
                expect(settled.scrollX).toBeCloseTo(barline.scrollX);
            }
            player.controller.destroy();
        });

        it('corrects a resume glide as soon as the barline would clip the advancing line', () => {
            const { player, barline, tick } = resumeDuringPlayback(403);
            player.advance(16, tick + 10);
            player.advance(80, tick + 61);
            expect(player.lineShows(barline)).toBe(false);
            expect(player.lineShows()).toBe(true);
            player.settle();
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('keeps the barline anchor on resume when the line fits there', () => {
            const player = open(wide);
            const before = store().view;
            store().setFollowMode('suspended');
            player.seek(tickOf(1) + 300);
            store().setView({ ...before, scrollX: 0 });
            store().setFollowMode('on');
            player.settle();
            expect(store().view).toEqual(before);
            player.controller.destroy();
        });

        it('jumps straight to a late tick on a different page', () => {
            const player = open(wide);
            player.seek(tickOf(5) + 1200);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('corrects a partially clipped line on the first frame of a seek', () => {
            const player = open(wide);
            const { width } = LAYOUT.layouts[0]!;
            const center = width * 0.41 * wide.scale;
            store().setView({ ...store().view, scrollX: center - (viewport.width - 2) });
            player.seek(tickOf(1) + 960);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it('stops scrolling at the right bound even inside the edge band', () => {
            const score = {
                ...tinyScore,
                measures: tinyScore.measures.map((m, i) => (i === 2 ? { ...m, x1: 1 } : m)),
            };
            const player = open({ ...wide, measure: 2, score });
            player.seek(tickOf(3) - 24);
            expect(store().view.scrollX).toBe(LAYOUT.contentWidth * wide.scale - viewport.width);
            const writes = watchScroll();
            for (let i = 23; i >= 4; i--) {
                player.seek(tickOf(3) - i);
                expect(player.lineShows()).toBe(true);
            }
            player.seek(tickOf(3) - 1);
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });

        it('leaves a normal bar in place', () => {
            const player = open({ measure: 1 });
            const writes = watchScroll();
            for (let tick = tickOf(1) + 16; tick < tickOf(2); tick += 16) {
                player.seek(tick, 16);
            }
            expect(writes).not.toHaveBeenCalled();
            player.controller.destroy();
        });
    });

    it.each<Setup & { name: string; to: number; scroll?: { scrollX: number; scrollY: number } }>([
        { name: 'below, across a page turn', measure: 4, to: 5 },
        { name: 'above, back across a page turn', measure: 5, to: 4 },
        { name: 'below, on a desktop viewport', measure: 4, to: 5, viewport: DESKTOP },
        {
            name: 'partly under a top toolbar',
            measure: 3,
            to: 2,
            obscured: { top: 80, bottom: 0 },
            scroll: { scrollX: -142, scrollY: topOfSystem(0) - 40 },
        },
        {
            name: 'partly under a bottom toolbar',
            measure: 2,
            to: 3,
            obscured: { top: 0, bottom: 80 },
            scroll: { scrollX: -142, scrollY: topOfSystem(1) - 230 },
        },
        {
            name: 'right of a zoomed view',
            measure: 1,
            to: 2,
            scale: 2,
            viewport: { width: 640, height: 414 },
            scroll: { scrollX: 0, scrollY: topOfSystem(0, 2) - 50 },
        },
        {
            name: 'left of a zoomed view',
            measure: 2,
            to: 1,
            scale: 2,
            viewport: { width: 640, height: 414 },
            scroll: { scrollX: 400, scrollY: topOfSystem(0, 2) - 50 },
        },
    ])('shows a destination $name at its follow position', ({ to, scroll, ...setup }) => {
        const player = open(setup);
        if (scroll) {
            store().setView({ scale: store().view.scale, ...scroll });
        }
        const before = store().view;
        player.step(to);
        expect(player.lineShows(before)).toBe(false);
        expect(player.lineShows()).toBe(true);

        const first = store().view;
        player.settle();
        expect(store().view).toEqual(first);
        player.controller.destroy();
    });

    describe.each([
        { zoom: 'zooming out', scale: 1.6 },
        { zoom: 'at the settled scale', scale: RENDER_SCALE },
        { zoom: 'zooming in', scale: 2.5 },
    ])('with the line at a side edge, $zoom', ({ scale }) => {
        const viewport = { width: 400, height: 1000 };
        const halfWidth = ((LINE_WIDTH / 2) * scale) / RENDER_SCALE;
        const stepWithLineAt = (to: number, centerX: number) => {
            const player = open({ measure: 2, scale: RENDER_SCALE, viewport });
            const { page, x0 } = tinyScore.measures[to]!;
            const { left, width } = LAYOUT.layouts[page]!;
            const before = {
                scale,
                scrollX: (left + x0 * width) * scale - centerX,
                scrollY: topOfSystem(1, scale) - 530,
            };
            store().setView(before);
            player.step(to);
            return { ...player, before };
        };

        it.each([
            { edge: 'left', to: 3, centerX: halfWidth + 0.1 },
            { edge: 'right', to: 4, centerX: viewport.width - halfWidth - 0.1 },
        ])('glides when the whole line shows at the $edge', ({ to, centerX }) => {
            const player = stepWithLineAt(to, centerX);
            expect(player.lineShows(player.before)).toBe(true);
            expect(store().view).toEqual(player.before);
            player.settle();
            expect(store().view).not.toEqual(player.before);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });

        it.each([
            { edge: 'left', to: 3, centerX: halfWidth - 0.1 },
            { edge: 'right', to: 4, centerX: viewport.width - halfWidth + 0.1 },
        ])('jumps when the $edge clips part of the line', ({ to, centerX }) => {
            const player = stepWithLineAt(to, centerX);
            expect(player.lineShows(player.before)).toBe(false);
            expect(player.lineShows()).toBe(true);
            player.controller.destroy();
        });
    });

    it('shows a system reached while playing', () => {
        const player = open({ measure: 4 });
        store().setPlaybackStatus('playing');
        const before = store().view;
        player.step(5);
        expect(player.lineShows(before)).toBe(false);
        expect(player.lineShows()).toBe(true);
        player.controller.destroy();
    });

    it('stays on the measure stepped back to in the middle of a glide', () => {
        const player = open({ measure: 2, viewport: DESKTOP });
        store().setView({ scale: 1, scrollX: store().view.scrollX, scrollY: topOfSystem(0) - 400 });
        player.step(3);
        player.advance(20);
        player.step(2);
        for (let i = 0; i < 20; i++) {
            expect(player.lineShows()).toBe(true);
            player.advance(20);
        }
        player.controller.destroy();
    });

    it('glides to a visible destination outside the comfort band', () => {
        const player = open({ measure: 2, viewport: DESKTOP });
        const before = { scale: 1, scrollX: store().view.scrollX, scrollY: topOfSystem(1) - 650 };
        store().setView(before);
        player.step(3);
        expect(player.lineShows(before)).toBe(true);
        expect(store().view).toEqual(before);

        player.advance(100);
        expect(store().view.scrollY).toBeGreaterThan(before.scrollY);
        expect(player.onScreen(player.lineEl).top).toBeGreaterThan(DESKTOP.height * 0.12);
        player.settle();
        expect(player.onScreen(player.lineEl).top).toBeCloseTo(DESKTOP.height * 0.12, 5);
        player.controller.destroy();
    });

    it('glides to a system too tall for the viewport', () => {
        const player = open({ measure: 4, viewport: { width: 896, height: 120 } });
        const before = store().view;
        player.step(5);
        expect(store().view).toEqual(before);
        player.settle();
        expect(store().view.scrollY).toBeGreaterThan(before.scrollY);
        player.controller.destroy();
    });

    describe('a tall system in a zoomed view', () => {
        const SYSTEM_HEIGHT = (tinyScore.systems[2]!.y1 - tinyScore.systems[2]!.y0) * LAYOUT.layouts[1]!.height;
        const STRIPS = { top: 60, bottom: 80 };
        const NOISE_PX = 1e-6;
        const tall = (lineHeight: number, viewport: { width: number; height: number }, obscured: ObscuredEdges) => ({
            viewport,
            obscured,
            scale: lineHeight / SYSTEM_HEIGHT,
            bandBottom: viewport.height - obscured.bottom,
        });
        const between = { width: 1280, height: 740 };
        const expectInBand = (
            player: ReturnType<typeof open>,
            { obscured, bandBottom }: ReturnType<typeof tall>,
            when: string,
        ) => {
            const { top, bottom } = player.onScreen(player.lineEl);
            expect(top, when).toBeGreaterThanOrEqual(obscured.top - NOISE_PX);
            expect(bottom, when).toBeLessThanOrEqual(bandBottom + NOISE_PX);
        };

        describe.each([false, true])('reduced motion %s', (reduce) => {
            it.each([
                { name: '560px between two strips', setup: tall(560, between, STRIPS), top: 100 },
                {
                    name: '95% of a desktop score',
                    setup: tall(634, { width: 1280, height: 667 }, { top: 0, bottom: 0 }),
                    top: 33,
                },
                {
                    name: '95% of a landscape score',
                    setup: tall(308.75, { width: 896, height: 325 }, { top: 0, bottom: 0 }),
                    top: 16.25,
                },
                { name: 'an exact fit', setup: tall(600, between, STRIPS), top: 60 },
                {
                    name: 'an exact fit 600.3px tall',
                    setup: tall(600.3, { width: 1280, height: 600.3 + 140 }, STRIPS),
                    top: 60,
                },
                {
                    name: 'an exact fit 604.2px tall',
                    setup: tall(604.2, { width: 1280, height: 604.2 + 140 }, STRIPS),
                    top: 60,
                },
            ])('shows all of $name on the first frame and after settling', ({ setup, top }) => {
                vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                const player = open({ measure: 3, ...setup });
                player.step(5);
                expectInBand(player, setup, 'first frame');
                const first = store().view;
                player.settle();
                expectInBand(player, setup, 'settled');
                expect(store().view).toEqual(first);
                expect(store().view.scale).toBe(setup.scale);
                expect(player.onScreen(player.lineEl).top).toBeCloseTo(top, 5);
                player.controller.destroy();
            });

            it.each([
                { name: 'still fits above the lower edge', setup: tall(520, between, STRIPS), top: 132 },
                { name: 'is half a pixel too tall', setup: tall(600.5, between, STRIPS), top: 132 },
                { name: 'is 0.005px too tall', setup: tall(600.005, between, STRIPS), top: 132 },
                { name: 'is 0.00001px too tall', setup: tall(600.00001, between, STRIPS), top: 132 },
                {
                    name: 'is 0.008px too tall at 4.3x',
                    setup: tall(613.008, { width: 1280, height: 753 }, STRIPS),
                    top: 133.56,
                },
            ])('keeps the usual anchor when the line $name', ({ setup, top }) => {
                vi.stubGlobal('matchMedia', () => ({ matches: reduce }));
                const player = open({ measure: 3, ...setup });
                player.step(5);
                player.settle();
                expect(player.onScreen(player.lineEl).top).toBeCloseTo(top, 5);
                player.controller.destroy();
            });
        });

        it.each([
            { name: '0.008px under the top strip', top: 59.992, jumps: true },
            { name: '0.008px under the bottom strip', top: 660.008 - SYSTEM_HEIGHT, jumps: true },
            { name: 'flush with the top strip', top: 60, jumps: false },
            { name: 'flush with the bottom strip', top: 660 - SYSTEM_HEIGHT, jumps: false },
        ])('on the first frame, a line $name jumps: $jumps', ({ top, jumps }) => {
            const player = open({ measure: 3, viewport: between, obscured: STRIPS });
            store().setView({ ...store().view, scrollY: topOfSystem(2) - top });
            player.step(5);
            expect(player.onScreen(player.lineEl).top).toBeCloseTo(jumps ? 132 : top, 5);
            player.settle();
            expect(player.onScreen(player.lineEl).top).toBeCloseTo(132, 5);
            player.controller.destroy();
        });

        it('keeps an already visible line whole on every frame of the glide', () => {
            const setup = tall(560, between, STRIPS);
            const player = open({ measure: 3, ...setup });
            const before = { ...store().view, scrollY: topOfSystem(2, setup.scale) - 62 };
            store().setView(before);
            player.step(5);
            expect(store().view.scrollY).toBe(before.scrollY);
            for (let frame = 0; frame < 20; frame++) {
                player.advance(20);
                expectInBand(player, setup, `frame ${frame}`);
            }
            expect(player.onScreen(player.lineEl).top).toBeCloseTo(100, 5);
            player.controller.destroy();
        });
    });

    it('still jumps to a visible destination with reduced motion', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const player = open({ measure: 2, viewport: DESKTOP });
        store().setView({ scale: 1, scrollX: store().view.scrollX, scrollY: topOfSystem(1) - 650 });
        player.step(3);
        expect(player.onScreen(player.lineEl).top).toBeCloseTo(DESKTOP.height * 0.12, 5);
        player.controller.destroy();
    });

    it('leaves a comfortable destination where it is', () => {
        const player = open({ measure: 3 });
        const before = store().view;
        player.step(4);
        player.settle();
        expect(store().view).toEqual(before);
        player.controller.destroy();
    });

    it.each(['off', 'suspended', 'held'] as const)('leaves the view alone while following is %s', (mode) => {
        const player = open({ measure: 4, held: mode === 'held' });
        if (mode !== 'held') {
            store().setFollowMode(mode);
        }
        const before = store().view;
        player.step(5);
        player.settle();
        expect(player.lineShows()).toBe(false);
        expect(store().view).toEqual(before);
        player.controller.destroy();
    });

    it('glides back when following resumes on the same measure', () => {
        const player = open({ measure: 4 });
        store().setFollowMode('suspended');
        player.settle();
        const settled = store().view;
        const panned = { ...settled, scrollY: settled.scrollY + 600 };
        store().setView(panned);
        store().setFollowMode('on');
        player.advance(0);
        expect(store().view).toEqual(panned);
        player.settle();
        expect(store().view.scrollY).toBeCloseTo(settled.scrollY, 5);
        player.controller.destroy();
    });

    it('clamps a jump to the end of the score above a bottom toolbar', () => {
        const player = open({ measure: 0, viewport: DESKTOP, obscured: { top: 0, bottom: 100 } });
        player.step(8);
        expect(store().view.scrollY).toBeCloseTo(LAYOUT.contentHeight - (DESKTOP.height - 100), 5);
        expect(player.lineShows()).toBe(true);
        player.controller.destroy();
    });

    it('keeps the line and highlight on the same spot of the page', () => {
        const player = open({ measure: 4 });
        player.step(5);
        const line = player.onScreen(player.lineEl);
        const highlight = player.onScreen(player.highlightEl);
        expect(line.top).toBe(highlight.top);
        expect(line.bottom).toBe(highlight.bottom);
        expect(Math.abs(line.x - highlight.x)).toBeLessThanOrEqual(1);
        expect(line.top + store().view.scrollY).toBeCloseTo(topOfSystem(2), 5);
        player.controller.destroy();
    });
});

describe('measureIndexAtPagePoint (tap-to-seek)', () => {
    it('hits the measure under the point', () => {
        // Inside m1: system 0 band y 0.1–0.28, x 0.24–0.58.
        expect(measureIndexAtPagePoint(tinyScore, 0, 0.4, 0.2)).toBe(1);
        // Inside m7: page 1, system 3 band y 0.4–0.58, x 0.08–0.5.
        expect(measureIndexAtPagePoint(tinyScore, 1, 0.3, 0.5)).toBe(7);
    });

    it('misses between systems, off-page, and outside measure spans', () => {
        expect(measureIndexAtPagePoint(tinyScore, 0, 0.4, 0.35)).toBe(-1); // gap between systems
        expect(measureIndexAtPagePoint(tinyScore, 1, 0.4, 0.2)).not.toBe(1); // page 1, not page 0's m1
        expect(measureIndexAtPagePoint(tinyScore, 0, 0.02, 0.2)).toBe(-1); // left margin
        expect(measureIndexAtPagePoint(tinyScore, 5, 0.5, 0.5)).toBe(-1); // no such page
    });
});

describe('PlayheadController frame loop', () => {
    const frames: FrameRequestCallback[] = [];
    const flushFrame = () => {
        const pending = frames.splice(0, frames.length);
        for (const callback of pending) {
            callback(0);
        }
    };
    const LAYOUT = computeDocumentLayout([
        { width: 612, height: 792 },
        { width: 612, height: 792 },
    ]);

    afterEach(() => {
        frames.length = 0;
        vi.unstubAllGlobals();
        useViewerStore.getState().resetPlayback();
    });

    it('stops requesting frames while paused, and wakes for a seek or for play', () => {
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        let tick = 0;
        const lineEl = document.createElement('div');
        const controller = new PlayheadController({
            getEngine: () => ({ getPositionTicks: () => tick }) as unknown as PlaybackEngine,
            getScore: () => tinyScore,
            lineEl,
            highlightEl: document.createElement('div'),
            getLayout: () => LAYOUT,
            getRenderScale: () => 1,
            getViewportSize: () => ({ width: 800, height: 600 }),
        });
        // Following off: a follow glide is motion of its own and keeps frames coming.
        useViewerStore.getState().setFollowMode('off');
        useViewerStore.getState().setPlaybackStatus('paused');
        flushFrame();
        expect(lineEl.style.display).toBe('block');
        const pausedAt = lineEl.style.transform;
        // Asleep: drawing the paused frame scheduled nothing more.
        expect(frames).toHaveLength(0);

        // A seek while paused (the engine bumps playheadEpoch) draws once more.
        tick = LAST_TICK_OF(tinyScore);
        useViewerStore.getState().notePlayheadJump();
        expect(frames).toHaveLength(1);
        flushFrame();
        expect(lineEl.style.transform).not.toBe(pausedAt);
        expect(frames).toHaveLength(0);

        // Playing keeps the loop alive frame after frame.
        useViewerStore.getState().setPlaybackStatus('playing');
        flushFrame();
        expect(frames).toHaveLength(1);
        flushFrame();
        expect(frames).toHaveLength(1);

        // Paused again: the next frame is the last.
        useViewerStore.getState().setPlaybackStatus('paused');
        flushFrame();
        expect(frames).toHaveLength(0);

        // New page geometry from the viewport wakes it too.
        controller.wake();
        expect(frames).toHaveLength(1);
        controller.destroy();
        flushFrame();
        expect(frames).toHaveLength(0);
    });
});

const LAST_TICK_OF = (score: typeof tinyScore) => score.measures[score.measures.length - 1]?.tick ?? 0;
