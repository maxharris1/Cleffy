// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlayheadController, playheadRect } from '@/features/playback/PlayheadController';
import { measureIndexAtPagePoint } from '@/features/playback/scoreTime';
import { computeDocumentLayout } from '@/features/viewer/geometry';
import type { DocumentLayout, ObscuredEdges } from '@/features/viewer/geometry';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { useViewerStore } from '@/state/store';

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

describe('PlayheadController first frame of a measure change', () => {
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
    }

    const open = ({
        measure,
        viewport = PHONE_LANDSCAPE,
        scale = 1,
        obscured = { top: 0, bottom: 0 },
        held = false,
    }: Setup) => {
        let now = 0;
        let tick = tickOf(measure);
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.stubGlobal('cancelAnimationFrame', () => {});
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        store().setView({ scale, scrollX: 0, scrollY: 0 });
        const lineEl = document.createElement('div');
        const highlightEl = document.createElement('div');
        const controller = new PlayheadController({
            getEngine: () => ({ getPositionTicks: () => tick }) as unknown as PlaybackEngine,
            getScore: () => tinyScore,
            lineEl,
            highlightEl,
            getLayout: () => LAYOUT,
            getRenderScale: () => RENDER_SCALE,
            getViewportSize: () => viewport,
            getObscured: () => obscured,
            isViewHeld: () => held,
        });
        const advance = (ms: number) => {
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
            const toScreen = view.scale / RENDER_SCALE;
            return {
                x: x * toScreen - view.scrollX,
                top: y * toScreen - view.scrollY,
                bottom: (y + Number.parseFloat(el.style.height)) * toScreen - view.scrollY,
            };
        };
        const lineShows = (view = store().view) => {
            const { x: left, top, bottom } = onScreen(lineEl, view);
            const right = left + (LINE_WIDTH * view.scale) / RENDER_SCALE;
            return (
                left >= 0 &&
                right <= viewport.width &&
                top >= obscured.top &&
                bottom <= viewport.height - obscured.bottom
            );
        };
        const step = (next: number) => {
            tick = tickOf(next);
            store().notePlayheadJump();
            advance(0);
        };
        settle();
        return { controller, lineEl, highlightEl, advance, settle, onScreen, lineShows, step };
    };

    afterEach(() => {
        frames.length = 0;
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        store().resetPlayback();
        store().setView({ scale: 1, scrollX: 0, scrollY: 0 });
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
