import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { measureIndexAtTick, xAtTickInMeasure } from '@/features/playback/scoreTime';
import { NO_OBSCURED, clampScroll, scrollForPagePoint, type ObscuredEdges } from '@/features/viewer/geometry';
import type { DocumentLayout, PageLayout } from '@/features/viewer/geometry';
import { prefersReducedMotion } from '@/lib/motion';
import { useViewerStore, type PlaybackStatus } from '@/state/store';
import type { ViewState } from '@/types/models';
import type { ScoreData } from '@/types/scoreData';

/**
 * The live position indicator: a vertical line sweeping through the current
 * measure plus a soft measure highlight, both absolutely positioned inside
 * PdfViewport's transformed wrapper (they inherit pan/zoom for free; the
 * wrapper's coordinate space is base units × renderScale). Runs its own rAF
 * loop with change detection — no React re-renders at frame rate; only the
 * measure NUMBER lands in zustand, and only when it changes. The loop runs
 * only while something can move: playback, a follow glide, or pages not yet
 * measured. Paused or idle it sleeps, and wake() — a seek (playheadEpoch), a
 * status or follow change, new page geometry from PdfViewport — draws again.
 *
 * Auto-follow: when the playhead's system drifts out of the comfortable
 * viewport band, the view glides so the system sits near the top. A user
 * pan/zoom mid-playback suspends following (the transport offers resume) —
 * suspension is triggered by GestureController callbacks, so the
 * controller's own setView writes can never suspend themselves.
 */

/** Pure position math, unit-tested separately from the DOM. */
export interface PlayheadRect {
    measureIndex: number;
    pageIndex: number;
    /** Normalized x of the sweeping line on its page. */
    x: number;
    /** Normalized measure bounds + system band on the page. */
    x0: number;
    x1: number;
    y0: number;
    y1: number;
}

export const playheadRect = (score: ScoreData, tick: number): PlayheadRect | null => {
    const measureIndex = measureIndexAtTick(score.measures, tick);
    const measure = score.measures[measureIndex];
    if (!measure || measure.sys < 0 || measure.page < 0) {
        return null;
    }
    const system = score.systems[measure.sys];
    if (!system) {
        return null;
    }
    return {
        measureIndex,
        pageIndex: measure.page,
        // Rides the engraved chord columns when the analysis provides them.
        x: xAtTickInMeasure(measure, tick),
        x0: measure.x0,
        x1: measure.x1,
        y0: system.y0,
        y1: system.y1,
    };
};

const lineOnScreen = (view: ViewState, page: PageLayout, rect: PlayheadRect) => ({
    top: (page.top + rect.y0 * page.height) * view.scale - view.scrollY,
    bottom: (page.top + rect.y1 * page.height) * view.scale - view.scrollY,
    x: (page.left + rect.x * page.width) * view.scale - view.scrollX,
});

const isActivePlayback = (status: PlaybackStatus): boolean => status === 'playing' || status === 'counting';

const pagesResized = (prev: DocumentLayout | null, next: DocumentLayout): boolean =>
    prev !== null &&
    prev !== next &&
    prev.layouts.length === next.layouts.length &&
    next.layouts.some(({ width, height }, index) => {
        const before = prev.layouts[index]!;
        return width !== before.width || height !== before.height;
    });

export interface PlayheadDeps {
    getEngine: () => PlaybackEngine | null;
    getScore: () => ScoreData | null;
    lineEl: HTMLElement;
    highlightEl: HTMLElement;
    getLayout: () => DocumentLayout;
    getRenderScale: () => number;
    getViewportSize: () => { width: number; height: number };
    /** Viewport strips under the toolbars: following keeps the system clear of them. */
    getObscured?: () => ObscuredEdges;
    /** The toolbars' share of getObscured, without notices: only these can settle late after a resize. */
    getToolbarEdges?: () => ObscuredEdges;
    /**
     * Something else places the view (stand mode shows one page whole): the
     * playhead still draws, but following leaves the view alone and a glide
     * under way stops.
     */
    isViewHeld?: () => boolean;
}

/** Viewport band the current system is kept inside while following. */
const FOLLOW_TOP_FRAC = 0.05;
const FOLLOW_BOTTOM_FRAC = 0.85;
/** Where the system lands after a follow scroll. */
const FOLLOW_ANCHOR_X = 0.35;
const FOLLOW_ANCHOR_Y = 0.12;
const FOLLOW_ANIM_MS = 280;
/** How long after a resize a toolbar edge that moves still counts as part of it. */
const RESIZE_SETTLE_MS = 300;
const FLOAT_NOISE_PX = 1e-7;

/** In the wrapper's coordinates, so it stretches on screen until the render scale catches up with a zoom. */
const LINE_HALF_WIDTH_PX = 1;

export class PlayheadController {
    private readonly deps: PlayheadDeps;
    private rafId: number | null = null;
    private disposed = false;

    private lastTick = -1;
    private lastMeasureIndex = -2;
    private lastRenderScale = -1;
    private lastScore: ScoreData | null = null;
    private lastLayout: DocumentLayout | null = null;
    private lastViewport = { width: 0, height: 0 };
    private lastToolbar = NO_OBSCURED;
    private resizedAt = -Infinity;
    private forceFollow = false;
    private checkStartFollow = false;
    private userFramed = false;

    private anim: {
        from: { x: number; y: number };
        to: { x: number; y: number };
        startedAt: number;
        resuming: boolean;
    } | null = null;

    private unsubscribeStore: () => void;

    /** Pages had not been measured on the last draw: keep polling until they are. */
    private awaitingLayout = false;

    constructor(deps: PlayheadDeps) {
        this.deps = deps;
        this.frame = this.frame.bind(this);
        this.rafId = requestAnimationFrame(this.frame);
        // "Resume follow" is just a store write (the transport needs no handle
        // on this controller): suspended → on glides back to the playhead.
        this.unsubscribeStore = useViewerStore.subscribe((state, prev) => {
            if (state.followMode !== prev.followMode) {
                this.forceFollow = state.followMode === 'on';
                this.anim = null;
            }
            if (state.playbackStatus !== prev.playbackStatus) {
                if (!isActivePlayback(prev.playbackStatus) && isActivePlayback(state.playbackStatus)) {
                    this.checkStartFollow = true;
                } else if (!isActivePlayback(state.playbackStatus)) {
                    this.checkStartFollow = false;
                }
            }
            if (
                state.followMode !== prev.followMode ||
                state.playbackStatus !== prev.playbackStatus ||
                state.playheadEpoch !== prev.playheadEpoch
            ) {
                this.wake();
            }
        });
    }

    /** Draw on the next frame, restarting the loop if it is asleep. */
    wake(): void {
        if (!this.disposed && this.rafId === null) {
            this.rafId = requestAnimationFrame(this.frame);
        }
    }

    /** Playing, counting in, or loading samples: the tick can move by itself. */
    private isRunning(): boolean {
        const status = useViewerStore.getState().playbackStatus;
        return status === 'playing' || status === 'counting' || status === 'loading';
    }

    destroy(): void {
        this.disposed = true;
        this.unsubscribeStore();
        if (this.rafId !== null) {
            cancelAnimationFrame(this.rafId);
            this.rafId = null;
        }
    }

    /** Called from gesture callbacks — a real user pan/zoom suspends following. */
    notifyUserGesture(): void {
        this.anim = null;
        this.userFramed = true;
        this.checkStartFollow = false;
        const { followMode, playbackStatus, setFollowMode } = useViewerStore.getState();
        if (followMode === 'on' && isActivePlayback(playbackStatus)) {
            setFollowMode('suspended');
        }
    }

    private frame(): void {
        this.rafId = null;
        if (this.disposed) {
            return;
        }
        this.draw();
        this.stepFollowAnimation();
        if (this.isRunning() || this.anim !== null || this.awaitingLayout) {
            this.rafId = requestAnimationFrame(this.frame);
        }
    }

    private draw(): void {
        this.awaitingLayout = false;
        const score = this.deps.getScore();
        const { lineEl, highlightEl } = this.deps;
        if (!score) {
            if (this.lastScore) {
                lineEl.style.display = 'none';
                highlightEl.style.display = 'none';
                this.lastScore = null;
            }
            return;
        }
        const engine = this.deps.getEngine();
        const tick = engine ? engine.getPositionTicks() : 0;
        const renderScale = this.deps.getRenderScale();
        const layoutNow = this.deps.getLayout();
        const viewport = this.deps.getViewportSize();
        const toolbar = this.deps.getToolbarEdges?.() ?? NO_OBSCURED;
        const viewportResized =
            viewport.width !== this.lastViewport.width || viewport.height !== this.lastViewport.height;
        const toolbarMoved = toolbar.top !== this.lastToolbar.top || toolbar.bottom !== this.lastToolbar.bottom;
        const resizeSettling = performance.now() - this.resizedAt <= RESIZE_SETTLE_MS;
        const bandResized = viewportResized || (toolbarMoved && resizeSettling);
        const tickMoved = tick !== this.lastTick;
        // Page geometry is part of the frame's identity: a paused transport
        // holds one tick forever, so without this the overlays would stay
        // wherever (or hidden) they were when the pages first measured.
        if (
            !tickMoved &&
            renderScale === this.lastRenderScale &&
            score === this.lastScore &&
            layoutNow === this.lastLayout &&
            !bandResized &&
            !this.forceFollow &&
            !this.checkStartFollow
        ) {
            return;
        }
        const previousLayout = this.lastLayout;
        const checkStart = this.checkStartFollow;
        if (tickMoved || this.forceFollow || checkStart) {
            this.userFramed = false;
        }
        this.lastTick = tick;
        this.lastRenderScale = renderScale;
        this.lastScore = score;
        this.lastLayout = layoutNow;
        this.lastViewport = viewport;
        this.lastToolbar = toolbar;

        const rect = playheadRect(score, tick);
        const measureIndex = rect ? rect.measureIndex : measureIndexAtTick(score.measures, tick);
        const measureChanged = measureIndex !== this.lastMeasureIndex;
        const followSystem = measureChanged || this.forceFollow;
        if (followSystem) {
            useViewerStore.getState().setCurrentMeasureIndex(measureIndex >= 0 ? measureIndex : null);
            this.lastMeasureIndex = measureIndex;
        }
        const active = isActivePlayback(useViewerStore.getState().playbackStatus);
        if (viewportResized && active) {
            this.resizedAt = performance.now();
            this.anim = null;
        }
        if (rect && useViewerStore.getState().followMode === 'on') {
            if (followSystem) {
                this.followTo(rect, measureChanged ? 'measure' : 'tick', renderScale);
            } else {
                if (checkStart) {
                    this.followTo(rect, 'start', renderScale);
                } else if (!this.userFramed && (pagesResized(previousLayout, layoutNow) || (bandResized && active))) {
                    this.followTo(rect, 'resize', renderScale);
                }
                if (tickMoved) {
                    this.followTo(rect, 'tick', renderScale);
                }
            }
        }
        this.forceFollow = false;
        if (!rect || layoutNow.layouts[rect.pageIndex]) {
            this.checkStartFollow = false;
        }

        if (!rect) {
            lineEl.style.display = 'none';
            highlightEl.style.display = 'none';
            return;
        }
        const layout = layoutNow.layouts[rect.pageIndex];
        this.awaitingLayout = !layout;
        if (!layout) {
            // Pages have not been measured yet (the controller can outrun the
            // PDF's first layout pass). Drop the memo so the next frame retries
            // instead of latching "hidden" until the tick moves.
            this.lastLayout = null;
            lineEl.style.display = 'none';
            highlightEl.style.display = 'none';
            return;
        }

        const x = (layout.left + rect.x * layout.width) * renderScale;
        const top = (layout.top + rect.y0 * layout.height) * renderScale;
        const height = (rect.y1 - rect.y0) * layout.height * renderScale;
        lineEl.style.display = 'block';
        lineEl.style.transform = `translate(${x - LINE_HALF_WIDTH_PX}px, ${top}px)`;
        lineEl.style.height = `${height}px`;

        highlightEl.style.display = 'block';
        highlightEl.style.transform = `translate(${(layout.left + rect.x0 * layout.width) * renderScale}px, ${top}px)`;
        highlightEl.style.width = `${(rect.x1 - rect.x0) * layout.width * renderScale}px`;
        highlightEl.style.height = `${height}px`;
    }

    private followTo(rect: PlayheadRect, reason: 'measure' | 'tick' | 'resize' | 'start', renderScale: number): void {
        if (this.deps.isViewHeld?.()) {
            this.anim = null;
            return;
        }
        const layout = this.deps.getLayout();
        const pageLayout = layout.layouts[rect.pageIndex];
        if (!pageLayout) {
            return;
        }
        const { width, height } = this.deps.getViewportSize();
        if (width === 0 || height === 0) {
            return;
        }
        const store = useViewerStore.getState();
        const view = store.view;
        // The follow band is the part of the viewport no toolbar covers.
        const obscured = this.deps.getObscured?.() ?? NO_OBSCURED;
        const bandTop = Math.max(0, obscured.top);
        const bandBottom = height - Math.max(0, obscured.bottom);
        const bandHeight = Math.max(1, bandBottom - bandTop);

        const line = lineOnScreen(view, pageLayout, rect);
        const halfWidth = (LINE_HALF_WIDTH_PX * view.scale) / renderScale;
        const inViewX = (x: number, margin = halfWidth) => x >= margin && x <= width - margin;
        const comfort = Math.max(halfWidth, width * 0.05);
        const anchorY = (bandTop + bandHeight * FOLLOW_ANCHOR_Y) / height;
        const fitsBand = line.bottom - line.top <= bandHeight + FLOAT_NOISE_PX;
        const minScrollYToFit = fitsBand ? line.bottom + view.scrollY - bandBottom : -Infinity;
        const fillsBand = reason === 'resize' && !fitsBand;
        const targetAt = (x: number) => {
            const anchored = scrollForPagePoint(view, pageLayout, x, rect.y0, width, height, FOLLOW_ANCHOR_X, anchorY);
            return clampScroll(
                {
                    ...anchored,
                    scrollY: fillsBand
                        ? line.top + view.scrollY - bandTop
                        : Math.max(anchored.scrollY, minScrollYToFit),
                },
                layout,
                width,
                height,
                obscured,
            );
        };

        const showsLineY = (at: ViewState): boolean => {
            const { top, bottom } = lineOnScreen(at, pageLayout, rect);
            if (fillsBand) {
                return top <= bandTop + FLOAT_NOISE_PX && bottom >= bandBottom - FLOAT_NOISE_PX;
            }
            return top >= bandTop - FLOAT_NOISE_PX && bottom <= bandBottom + FLOAT_NOISE_PX;
        };
        const showsLine = (at: ViewState): boolean => showsLineY(at) && inViewX(lineOnScreen(at, pageLayout, rect).x);

        if (reason === 'tick' && !this.forceFollow) {
            const visible = inViewX(line.x);
            const afterX = this.anim ? line.x + view.scrollX - this.anim.to.x : line.x;
            // Re-follow can start far off screen. Keep its destination while it still shows both edges.
            if (this.anim?.resuming && inViewX(afterX)) {
                return;
            }
            if (!visible || !inViewX(afterX, comfort)) {
                this.keepLineInViewX(view, targetAt(rect.x).scrollX, visible);
            }
            return;
        }

        if (reason === 'start' && !this.forceFollow) {
            const verticallyVisible = fitsBand
                ? showsLineY(view)
                : line.bottom > bandTop + FLOAT_NOISE_PX && line.top < bandBottom - FLOAT_NOISE_PX;
            if (verticallyVisible) {
                if (!inViewX(line.x)) {
                    this.keepLineInViewX(view, targetAt(rect.x).scrollX, false);
                }
                return;
            }
        }

        const comfortable =
            line.top >= bandTop + bandHeight * FOLLOW_TOP_FRAC &&
            line.bottom <= bandTop + bandHeight * FOLLOW_BOTTOM_FRAC &&
            inViewX(line.x, comfort);
        // A glide still heading for the last measure can carry this one out of sight.
        const viewAfterGlide = this.anim
            ? { scale: view.scale, scrollX: this.anim.to.x, scrollY: this.anim.to.y }
            : view;
        const fits = reason === 'resize' ? showsLine(view) : comfortable;
        if (fits && showsLine(viewAfterGlide) && !this.forceFollow) {
            return;
        }

        const barline = targetAt(rect.x0);
        const target = inViewX(lineOnScreen(barline, pageLayout, rect).x) ? barline : targetAt(rect.x);
        if (prefersReducedMotion() || (reason !== 'tick' && !showsLine(view) && showsLine(target))) {
            this.anim = null;
            store.setView(target);
            return;
        }
        this.glideTo(view, target.scrollX, target.scrollY, this.forceFollow && !inViewX(line.x));
    }

    private keepLineInViewX(view: ViewState, scrollX: number, visible: boolean): void {
        if (visible && !prefersReducedMotion()) {
            if (scrollX !== (this.anim?.to.x ?? view.scrollX)) {
                this.glideTo(view, scrollX, this.anim?.to.y ?? view.scrollY);
            }
            return;
        }
        if (this.anim && this.anim.to.y !== view.scrollY) {
            this.anim.resuming = false;
            this.anim.from.x = scrollX;
            this.anim.to.x = scrollX;
            return;
        }
        this.anim = null;
        if (scrollX !== view.scrollX) {
            useViewerStore.getState().setView({ ...view, scrollX });
        }
    }

    private glideTo(view: ViewState, x: number, y: number, resuming = false): void {
        this.anim = {
            from: { x: view.scrollX, y: view.scrollY },
            to: { x, y },
            startedAt: performance.now(),
            resuming,
        };
    }

    private stepFollowAnimation(): void {
        if (!this.anim) {
            return;
        }
        if (this.deps.isViewHeld?.()) {
            this.anim = null;
            return;
        }
        const store = useViewerStore.getState();
        this.rebaseFollowAnimation(store.view);
        const { from, to, startedAt } = this.anim;
        const t = Math.min(1, (performance.now() - startedAt) / FOLLOW_ANIM_MS);
        const ease = 1 - Math.pow(1 - t, 3);
        store.setView({
            scale: store.view.scale,
            scrollX: from.x + (to.x - from.x) * ease,
            scrollY: from.y + (to.y - from.y) * ease,
        });
        if (t >= 1) {
            this.anim = null;
        }
    }

    /**
     * The scroll bounds moved under a glide (a notice over the score went
     * away, or pages were re-measured): head for the target they allow now,
     * from where the view is, instead of finishing at a stale one. The follow
     * write takes over the viewer's own settle into the new bounds, so this
     * glide must end inside them or the room the notice left stays blank.
     */
    private rebaseFollowAnimation(view: ViewState): void {
        const anim = this.anim;
        const { width, height } = this.deps.getViewportSize();
        if (!anim || width === 0 || height === 0) {
            return;
        }
        const target = clampScroll(
            { scale: view.scale, scrollX: anim.to.x, scrollY: anim.to.y },
            this.deps.getLayout(),
            width,
            height,
            this.deps.getObscured?.() ?? NO_OBSCURED,
        );
        if (Math.abs(target.scrollX - anim.to.x) < 0.5 && Math.abs(target.scrollY - anim.to.y) < 0.5) {
            return;
        }
        this.glideTo(view, target.scrollX, target.scrollY, anim.resuming);
    }
}
