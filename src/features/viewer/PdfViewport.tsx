import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type ComponentProps,
} from 'react';

import { LoopRangeOverlay } from '@/features/playback/LoopRangeOverlay';
import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { PlayheadController } from '@/features/playback/PlayheadController';
import { measureIndexAtPagePoint, measureStartTick } from '@/features/playback/scoreTime';
import {
    MAX_SCALE,
    MIN_SCALE,
    NO_OBSCURED,
    PAGE_GAP,
    SM_BREAKPOINT,
    bitmapBudgetFactor,
    clampScroll,
    computeDocumentLayout,
    fitPageWidthScale,
    focusedPageIndex,
    mountedPageIndices,
    pageFitView,
    pageRow,
    pageTopView,
    pageTurnView,
    reanchorView,
    rowTopScrollY,
    turnFromPageIndex,
    viewportToPagePoint,
    visiblePageRange,
    zoomAt,
    type DocumentLayout,
    type ObscuredEdges,
    type PageColumns,
} from '@/features/viewer/geometry';
import { snapshotBottomDocks, subscribeBottomDocks, useBottomDockHeight } from '@/features/viewer/bottomDock';
import { CanvasRegistry } from '@/features/viewer/ink/CanvasRegistry';
import { GestureController } from '@/features/viewer/ink/GestureController';
import { HandwritingController } from '@/features/viewer/ink/handwriting/handwritingController';
import { recognizeOnDevice } from '@/features/viewer/ink/handwriting/recognizer';
import { warmPrintPipeline } from '@/features/viewer/ink/handwriting/warmup';
import { InkController, type FingeringSelection, type TextIntent } from '@/features/viewer/ink/InkController';
import { editedTextPayload, MIN_TEXT_NOTE_WIDTH, TEXT_NOTE_EDGE } from '@/features/viewer/ink/musicFont';
import { TextEditorOverlay } from '@/features/viewer/ink/TextEditorOverlay';
import {
    onInsetFrame,
    onInsetSignal,
    onInsetViewChanged,
    type EdgeSnapshot,
    type InsetSettleState,
} from '@/features/viewer/insetSettle';
import { PageLayoutMenu } from '@/features/viewer/PageLayoutMenu';
import { observePreview } from './pdf/firstPagePreview';
import { scoreTrial, trialTiming } from '@/lib/scoreTrial';
import { PageView } from '@/features/viewer/pdf/PageView';
import { clearPrerenderedPages, prerenderPdfPage } from '@/features/viewer/pdf/standPrerender';
import { usePdf } from '@/features/viewer/pdf/pdfContext';
import {
    exitStandMode,
    setStandTarget,
    STAND_MENU_MS,
    standKeyAction,
    standMayInk,
    standPageAfter,
    standTapZone,
    standTurnAllowed,
    useStandSession,
} from '@/features/viewer/stand/standMode';
import { StandOverlay } from '@/features/viewer/stand/StandOverlay';
import { Toolbar } from '@/features/viewer/toolbar/Toolbar';
import { useViewerBackend, type ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import { features } from '@/lib/features';
import { prefersReducedMotion } from '@/lib/motion';
import { peerColor } from '@/lib/colors';
import { AnnotationStore, settleEdit } from '@/sync/annotationStore';
import type { SyncHold, SyncRejection, SyncStatus } from '@/sync/syncEngine';
import type { PresencePeer, ScoreAnalysisBroadcast } from '@/sync/wire';
import { useViewerStore } from '@/state/store';
import { clampTextNote, isTextPayload, type ViewState } from '@/types/models';
import type { ScoreData } from '@/types/scoreData';
import { isDialogOpen } from '@/ui/dialogStack';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { ChevronLeftIcon, ChevronRightIcon, ZoomInIcon, ZoomOutIcon } from '@/ui/icons';

/**
 * Fingering feature loads on first use — keeps it out of the viewer bundle.
 * With VITE_FEATURE_FINGERING off (this release) nothing can select a region,
 * so the chunk is never requested.
 */
const FingeringFlow = lazy(() =>
    import('@/features/fingering/FingeringFlow').then((m) => ({ default: m.FingeringFlow })),
);

/**
 * Glide (ms) that takes the score up into the room a dismissed or shrunk
 * notice leaves: short enough to read as the score settling, not scrolling.
 */
const SETTLE_GLIDE_MS = 180;

/** Delay before re-rendering page bitmaps at a new zoom level (ms). */
const RENDER_SETTLE_MS = 200;

/**
 * Quiet time (ms) after the last pan/zoom/follow step before React's copy of
 * the view catches up. Until then the transform is written straight to the
 * DOM from the store, and React only renders when the set of mounted pages
 * changes.
 */
const VIEW_SETTLE_MS = 120;

/** The page wrapper's transform: live scroll, plus the CSS stretch while bitmaps lag the zoom. */
const wrapperTransform = (view: ViewState, renderScale: number): string =>
    `translate(${-view.scrollX}px, ${-view.scrollY}px) scale(${view.scale / renderScale})`;

/** Default text-note size as a fraction of page width. */
const DEFAULT_TEXT_SIZE = 0.018;

/**
 * Phones: the strip (px) the pager and zoom row cover above the bottom
 * toolbar (0.5rem + one 44px control + 4px), so the top of the viewport is
 * left to page 1.
 */
const PHONE_CONTROLS_STRIP = 56;
const controlsStripFor = (width: number) => (width > 0 && width < SM_BREAKPOINT ? PHONE_CONTROLS_STRIP : 0);

/** Larger screens: the strip (px) the pager and zoom row cover above the bottom safe area. */
const FLOATING_CONTROLS_STRIP = 66;

/**
 * A tap in the left/right margin strip of the viewport turns the page (the
 * sheet-music-reader convention). Kept narrow so a tap on the first or last
 * bar of a system still seeks during play-along.
 */
const edgeTapStripPx = (viewportWidth: number): number => Math.min(64, Math.max(36, viewportWidth * 0.08));

/** offsetHeight rounds to whole px; toolbar geometry is read fractionally, so the inset must be too. */
const probeHeight = (probe: HTMLElement | null) => probe?.getBoundingClientRect().height ?? 0;

const measureLiveEdges = (
    el: HTMLElement,
    probe: HTMLElement | null,
): { snapshot: EdgeSnapshot; docksPublished: boolean } => {
    const inset = probeHeight(probe);
    const overlay = el.querySelector('[data-toolbar]');
    let toolbar: EdgeSnapshot['toolbar'] = null;
    if (overlay) {
        const bar = overlay.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        if (bar.height > 0 && bar.top > box.top + box.height / 2) {
            toolbar = {
                height: bar.height,
                aboveInset: box.bottom - bar.bottom - inset,
                covered: Math.max(0, box.bottom - bar.top),
            };
        }
    }
    const docks = snapshotBottomDocks();
    return {
        snapshot: { inset, toolbar, docks: docks.live, width: el.clientWidth, height: el.clientHeight },
        docksPublished: docks.published,
    };
};

/**
 * Keys that turn pages — every mode a Bluetooth page-turner pedal ships in
 * (arrows, PageUp/Down) plus Space, as on a keyboard.
 */
const pageTurnDirection = (e: KeyboardEvent): -1 | 1 | null => {
    if (e.ctrlKey || e.metaKey || e.altKey) {
        return null;
    }
    switch (e.key) {
        case 'ArrowRight':
        case 'ArrowDown':
        case 'PageDown':
            return e.shiftKey ? null : 1;
        case 'ArrowLeft':
        case 'ArrowUp':
        case 'PageUp':
            return e.shiftKey ? null : -1;
        default:
            return null;
    }
};

const spaceTurnDirection = (e: KeyboardEvent): -1 | 1 | null =>
    e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey ? null : e.shiftKey ? -1 : 1;

/** A horizontal drag this far (px), and mostly sideways, turns the page in stand mode. */
const STAND_SWIPE_PX = 60;

/**
 * How long (ms) after leaving stand mode each resize (full screen and the
 * header going away take a few) still puts the page it showed back in view.
 */
const STAND_RETURN_SETTLE_MS = 1000;

/** Keys aimed at a control or a dialog belong to it, not to page turning. */
const keyTargetsControl = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    target.closest(
        'input, textarea, select, button, a, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="alertdialog"]',
    ) !== null;

interface ViewportSize {
    width: number;
    height: number;
}

/** Play-along wiring: ScoreData + a handle to the (lazily created) engine. */
export interface PlaybackFeature {
    score: ScoreData | null;
    getEngine: () => PlaybackEngine | null;
}

export interface PdfViewportProps {
    docId: string;
    /** View-only role: hides editing UI and blocks the ink delegate. */
    readOnly?: boolean;
    /** Expose the live AnnotationStore to the parent (share/history chrome). */
    onStoreReady?: (store: AnnotationStore) => void;
    /** The score's sync connection once it opens, and null when it closes. */
    onConnection?: (handle: ViewerSyncHandle | null) => void;
    /** Reports whether the editing toolbar is currently rendered over the score. */
    onToolbarVisibleChange?: (visible: boolean) => void;
    /** Present when play-along is available: playhead + tap-to-seek + loop tint. */
    playback?: PlaybackFeature;
    /**
     * Px down from the viewport's top edge that the notices floating over the
     * score reach (ViewerNoticeRegion): kept clear like a toolbar's strip, so
     * follow, page turns and the first fit put the music below them.
     */
    noticeInset?: number;
    /**
     * The signed-in account, once known, whether or not the score syncs yet
     * (a provisional offline open does not): whose queued marks are drawn.
     * Defaults to sync.userId.
     */
    authorId?: string | null;
    /** Present for cloud documents: enables the sync engine + realtime channel. */
    sync?: {
        userId: string;
        name: string;
        isAnonymous: boolean;
        /** 'link': a signed-out view-link visitor (counted by the owner's dialog). */
        via?: 'link';
        canWrite: boolean;
        /** Only the document owner may fire the metered text-note transcribe. */
        isOwner?: boolean;
        onStatus?: (status: SyncStatus) => void;
        /** The server permanently refused a local change; it was rolled back. */
        onRejected?: (rejection: SyncRejection) => void;
        /** The server refuses the outbox but it is being kept (archived score). */
        onHeld?: (hold: SyncHold) => void;
        onPeers?: (peers: PresencePeer[]) => void;
        /** Another member replaced the PDF bytes (smart-import cleanup). */
        onDocReplaced?: (contentRev: number) => void;
        /** Play-along analysis status changed. */
        onScoreAnalysis?: (msg: ScoreAnalysisBroadcast) => void;
        /** This user's access may have changed — re-read the role. */
        onMembershipChanged?: () => void;
    };
    /** Optional already-decoded cover URL from Library for instant <16 ms visual handoff before PDF raster finishes. */
    previewSrc?: string;
    draft?: boolean;
    recentKey?: string;
}

/**
 * The scrollable, zoomable, annotatable stack of PDF pages. Owns the gesture +
 * ink wiring and page virtualization. Remount (key) per document.
 */
export const PdfViewport = ({
    docId,
    readOnly = false,
    onStoreReady,
    onConnection,
    onToolbarVisibleChange,
    playback,
    noticeInset = 0,
    authorId,
    sync,
    previewSrc,
    draft,
    recentKey,
}: PdfViewportProps) => {
    const { doc, pageSizes, status, error } = usePdf();
    const backend = useViewerBackend();
    /**
     * React's copy of the view: settled, not live. Pan, pinch, wheel and the
     * follow glide write the store every frame; the subscription below puts
     * each step on the page wrapper's transform directly and re-renders only
     * when the mounted pages change or the motion stops (VIEW_SETTLE_MS).
     * Imperative code reads the live view from the store, as before.
     */
    const [view, setSettledView] = useState(() => useViewerStore.getState().view);
    const wrapperRef = useRef<HTMLDivElement | null>(null);
    const mountedKeyRef = useRef('');
    // Don't put an offscreen scan in the pdf.js worker's queue while the
    // first visible row is still decoding. The viewport is keyed by document.
    const [overscan, setOverscan] = useState(false);
    const overscanRef = useRef(false);
    const enableOverscan = useCallback(() => setOverscan(true), []);
    const preferredColumns = useViewerStore((s) => s.pageColumns);
    const spreadCover = useViewerStore((s) => s.spreadCover);
    const standMode = useViewerStore((s) => s.standMode);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const inkRef = useRef<InkController | null>(null);
    // Read through a ref: a new callback must not reconnect the score.
    const onConnectionRef = useRef(onConnection);
    useLayoutEffect(() => {
        onConnectionRef.current = onConnection;
    });
    const [viewportSize, setViewportSize] = useState<ViewportSize>({ width: 0, height: 0 });
    /** Px of the viewport's edges the toolbar covers; scrolling extends past them by as much. */
    const [obscured, setObscured] = useState<ObscuredEdges>(NO_OBSCURED);
    const [renderScale, setRenderScale] = useState<number | null>(null);
    const [textIntent, setTextIntent] = useState<TextIntent | null>(null);
    const [fingeringSel, setFingeringSel] = useState<FingeringSelection | null>(null);
    const textIntentHandled = useRef(false);
    const didFitRef = useRef(false);
    /** Viewport the current view was last fitted/re-fitted for. */
    const fittedViewportRef = useRef<ViewportSize | null>(null);
    /** Columns of the layout that view was in (a rotation across `sm` changes them). */
    const fittedColumnsRef = useRef<PageColumns | null>(null);
    const fittedObscuredRef = useRef<ObscuredEdges>(NO_OBSCURED);

    // Two pages side by side would be thumbnails on a phone: one column there,
    // without touching the saved preference (a rotation back brings it back).
    // Stand mode shows a row of this same layout at a time: a page, or a
    // spread; a score of one page has no spread to show.
    const narrow = viewportSize.width > 0 && viewportSize.width < SM_BREAKPOINT;
    const pageColumns: PageColumns = narrow || (standMode && pageSizes.length < 2) ? 1 : preferredColumns;
    /**
     * The page stand mode is on (0-based); it shows that page's row. Kept
     * across layout changes (a rotation across `sm`), so the reader's page
     * stays on screen in both; a turn moves it to the first page of a row.
     */
    const [standPage, setStandPage] = useState(0);
    /** Stand mode's controls: up, and a counter that restarts their timer. */
    const [standMenu, setStandMenu] = useState({ open: false, nonce: 0 });

    const layout: DocumentLayout = useMemo(
        () => computeDocumentLayout(pageSizes, pageColumns, spreadCover),
        [pageSizes, pageColumns, spreadCover],
    );

    // Derive the crisp render scale purely from state so:
    // 1. Initial open never mounts PageView at stale scale=1 and cancels it on fit.
    // 2. Stand Mode enter/turn/rotate never waits 320ms on RENDER_SETTLE_MS.
    const standScale =
        standMode &&
        status === 'ready' &&
        viewportSize.width > 0 &&
        viewportSize.height > 0 &&
        layout.layouts.length > 0
            ? (pageFitView(
                  layout,
                  Math.min(standPage, layout.layouts.length - 1),
                  viewportSize.width,
                  viewportSize.height,
                  pageColumns,
              )?.scale ?? null)
            : null;
    const effectiveRenderScale =
        standScale ??
        renderScale ??
        (status === 'ready' && viewportSize.width > 0 && layout.layouts.length > 0
            ? fitPageWidthScale(layout, viewportSize.width)
            : view.scale);

    // Annotation store + canvas registry — stable per mounted document, safe to
    // create during render (neither touches refs). The author is set before
    // the store hydrates, so a known account's queued marks are drawn from
    // the first paint (see the setAuthor effect below).
    const author = authorId !== undefined ? authorId : (sync?.userId ?? null);
    const [annotationStore] = useState(() => {
        const store = new AnnotationStore(backend.db, docId);
        store.setAuthor(author);
        return store;
    });
    const [registry] = useState(() => new CanvasRegistry());
    const overlayMode = useSyncExternalStore(
        (cb) => annotationStore.subscribeMeta(cb),
        () => annotationStore.overlayMode,
    );
    const effectiveReadOnly = readOnly || overlayMode !== null;

    // Live refs so the imperative controllers always see current geometry.
    const layoutRef = useRef(layout);
    const viewportSizeRef = useRef(viewportSize);
    const obscuredRef = useRef(obscured);
    const readOnlyRef = useRef(effectiveReadOnly);
    const spaceRef = useRef<{ held: boolean; turnOnRelease: -1 | 1 | null; panGesture: boolean }>({
        held: false,
        turnOnRelease: null,
        panGesture: false,
    });
    const renderScaleRef = useRef(effectiveRenderScale);
    const playbackRef = useRef(playback);
    const textIntentRef = useRef(textIntent);
    // Before paint: a tap or key in the frame after the mode changed must see it.
    const standModeRef = useRef(standMode);
    const standPageRef = useRef(standPage);
    useLayoutEffect(() => {
        standModeRef.current = standMode;
        standPageRef.current = standPage;
    }, [standMode, standPage]);
    /** Where the view was when stand mode began, in the layout it had then. */
    const standEntryRef = useRef<{
        view: ViewState;
        page: number;
        /** The zoom as a multiple of fit-width. */
        relative: number;
        size: ViewportSize;
    } | null>(null);
    /**
     * Just left stand mode: the page it was showing, put back at the top of
     * the view on each resize until the reader moves the view (or
     * STAND_RETURN_SETTLE_MS passes). The exact view from before, if the
     * page never changed and the viewport is the size it was.
     */
    const standReturnRef = useRef<{
        page: number;
        entry: NonNullable<typeof standEntryRef.current>;
    } | null>(null);
    /** A drag in stand mode: how far it went, and whether it became a pinch. */
    const standSwipeRef = useRef({ dx: 0, dy: 0, pinch: false });

    // The ref is written here and only here, at once: the toolbar mounts with
    // the document and reports (child effects first) in the same commit as the
    // first fit, which must already see it. Syncing it from state in the effect
    // above would put the stale value back before the fit reads it.
    // Phones add the pager/zoom strip to the bottom edge (see PHONE_CONTROLS_STRIP),
    // above the toolbar or, without one, above the safe area the strip sits on,
    // and above any bottom dock that raises it (useBottomDockHeight);
    // any notices floating over the score extend the top edge (noticeInset).
    const toolbarEdgesRef = useRef<ObscuredEdges>(NO_OBSCURED);
    const controlsStripRef = useRef(0);
    const safeBottomProbeRef = useRef<HTMLDivElement | null>(null);
    const safeBottomRef = useRef(0);
    const noticeInsetRef = useRef(noticeInset);
    const bottomDock = useBottomDockHeight();
    const bottomDockRef = useRef(bottomDock);
    const applyObscured = useCallback(() => {
        const toolbar = toolbarEdgesRef.current;
        const strip = controlsStripRef.current;
        const edges: ObscuredEdges = {
            top: Math.max(toolbar.top, noticeInsetRef.current),
            bottom:
                strip > 0
                    ? Math.max(toolbar.bottom, safeBottomRef.current) + bottomDockRef.current + strip
                    : toolbar.bottom,
        };
        obscuredRef.current = edges;
        const el = containerRef.current;
        const fitted = fittedViewportRef.current;
        const resizePending =
            el === null || fitted === null || el.clientWidth !== fitted.width || el.clientHeight !== fitted.height;
        if (!resizePending) {
            fittedObscuredRef.current = edges;
        }
        setObscured((prev) => (prev.top === edges.top && prev.bottom === edges.bottom ? prev : edges));
    }, []);
    const gestureRef = useRef<GestureController | null>(null);
    /**
     * How far past a bound (top or bottom) a pan may keep the view while the
     * bound tightened under it (a notice or dock went away mid-gesture): never
     * further out than it already was, so nothing jumps under the finger.
     * Null otherwise.
     */
    const slackRef = useRef<number | null>(null);
    /**
     * A settle into the bounds that a pointer on the score held off (or cut
     * short), in either direction: it resumes once the last pointer lifts.
     */
    const settlePendingRef = useRef(false);
    const settleGlideRef = useRef<number | null>(null);
    const insetSettleRef = useRef<InsetSettleState>({ phase: 'uninitialized' });
    const insetFrameRef = useRef<number | null>(null);
    /**
     * Last view a move to the bottom bound wrote, mid-glide included: an inset
     * pin follows it even after an unsettled inset report moved it off the
     * baseline's end. Any other view write replaces the object, and a baseline
     * settled without a pin (a dock, toolbar or size change) clears it.
     */
    const endAnchorRef = useRef<ViewState | null>(null);
    const programmaticViewWriteRef = useRef(false);
    const writeProgrammaticView = useCallback((next: ViewState) => {
        programmaticViewWriteRef.current = true;
        try {
            useViewerStore.getState().setView(next);
        } finally {
            programmaticViewWriteRef.current = false;
        }
    }, []);
    const cancelSettleGlide = useCallback(() => {
        if (settleGlideRef.current !== null) {
            cancelAnimationFrame(settleGlideRef.current);
            settleGlideRef.current = null;
        }
    }, []);
    /**
     * Bring a view the scroll bounds no longer allow back inside them — the
     * room a dismissed notice leaves at the top is not left blank until the
     * next touch. Glides (jumps under reduced motion), gives way to any other
     * move of the view, and waits for a pan, pinch or stroke under way to end.
     */
    const settleIntoBounds = useCallback(() => {
        cancelSettleGlide();
        if (standModeRef.current) {
            // Stand mode places its page whole and centred, outside these bounds.
            slackRef.current = null;
            settlePendingRef.current = false;
            return;
        }
        const { width, height } = viewportSizeRef.current;
        if (!didFitRef.current || width === 0 || height === 0) {
            return;
        }
        const from = useViewerStore.getState().view;
        const target = clampScroll(from, layoutRef.current, width, height, obscuredRef.current);
        if (Math.abs(target.scrollY - from.scrollY) < 0.5 && Math.abs(target.scrollX - from.scrollX) < 0.5) {
            slackRef.current = null;
            settlePendingRef.current = false;
            return;
        }
        if (gestureRef.current?.pointerActive) {
            // Settles once the last pointer lifts (below).
            slackRef.current ??= from.scrollY;
            settlePendingRef.current = true;
            return;
        }
        slackRef.current = null;
        settlePendingRef.current = false;
        const toEnd =
            target.scrollY ===
            clampScroll({ ...from, scrollY: Infinity }, layoutRef.current, width, height, obscuredRef.current).scrollY;
        const write = (next: ViewState) => {
            writeProgrammaticView(next);
            endAnchorRef.current = toEnd ? next : null;
        };
        if (prefersReducedMotion()) {
            write(target);
            return;
        }
        const startedAt = performance.now();
        let last = from;
        const step = () => {
            const live = useViewerStore.getState().view;
            if (live !== last) {
                // A pan, turn or follow moved the view meanwhile: it clamps (a
                // follow glide re-aims at the bounds as they are now).
                settleGlideRef.current = null;
                return;
            }
            const t = Math.min(1, (performance.now() - startedAt) / SETTLE_GLIDE_MS);
            const ease = 1 - Math.pow(1 - t, 3);
            last =
                t >= 1
                    ? target
                    : {
                          scale: from.scale,
                          scrollX: from.scrollX + (target.scrollX - from.scrollX) * ease,
                          scrollY: from.scrollY + (target.scrollY - from.scrollY) * ease,
                      };
            write(last);
            settleGlideRef.current = t >= 1 ? null : requestAnimationFrame(step);
        };
        settleGlideRef.current = requestAnimationFrame(step);
    }, [cancelSettleGlide, writeProgrammaticView]);
    const cancelInsetFrame = useCallback(() => {
        if (insetFrameRef.current !== null) {
            cancelAnimationFrame(insetFrameRef.current);
            insetFrameRef.current = null;
        }
    }, []);
    const runInsetFrame = useCallback(() => {
        cancelInsetFrame();
        const step = () => {
            insetFrameRef.current = null;
            const el = containerRef.current;
            if (!el) {
                return;
            }
            const live = measureLiveEdges(el, safeBottomProbeRef.current);
            const size = viewportSizeRef.current;
            const prev = insetSettleRef.current;
            const { state, result } = onInsetFrame(
                prev,
                live.snapshot,
                {
                    inset: safeBottomRef.current,
                    toolbarBottom: toolbarEdgesRef.current.bottom,
                    width: size.width,
                    height: size.height,
                    docksPublished: live.docksPublished,
                },
                obscuredRef.current.bottom,
            );
            insetSettleRef.current = state;
            if (
                result.action !== 'pin' &&
                'baseline' in prev &&
                'baseline' in state &&
                prev.baseline !== state.baseline
            ) {
                endAnchorRef.current = null;
            }
            if (result.action === 'retry') {
                insetFrameRef.current = requestAnimationFrame(step);
                return;
            }
            if (
                result.action !== 'pin' ||
                !didFitRef.current ||
                size.width === 0 ||
                size.height === 0 ||
                standModeRef.current ||
                standReturnRef.current ||
                gestureRef.current?.pointerActive
            ) {
                return;
            }
            const v = useViewerStore.getState().view;
            const end = (width: number, height: number, edges: ObscuredEdges) =>
                clampScroll({ ...v, scrollY: Infinity }, layoutRef.current, width, height, edges);
            const oldEnd = end(result.baseline.width, result.baseline.height, {
                top: obscuredRef.current.top,
                bottom: result.baselineObscuredBottom,
            });
            if (Math.abs(v.scrollY - oldEnd.scrollY) > 0.5 && v !== endAnchorRef.current) {
                return;
            }
            cancelSettleGlide();
            slackRef.current = null;
            settlePendingRef.current = false;
            const pinned = end(size.width, size.height, obscuredRef.current);
            writeProgrammaticView(pinned);
            endAnchorRef.current = pinned;
        };
        step();
    }, [cancelInsetFrame, cancelSettleGlide, writeProgrammaticView]);
    const insetFramesLiveRef = useRef(false);
    useLayoutEffect(() => {
        insetFramesLiveRef.current = true;
        return () => {
            insetFramesLiveRef.current = false;
            cancelInsetFrame();
        };
    }, [cancelInsetFrame]);
    const scheduleInsetFrame = useCallback(() => {
        if (insetFramesLiveRef.current && insetFrameRef.current === null) {
            insetFrameRef.current = requestAnimationFrame(runInsetFrame);
        }
    }, [runInsetFrame]);
    const signalInsetSettle = useCallback(() => {
        insetSettleRef.current = onInsetSignal(insetSettleRef.current);
        scheduleInsetFrame();
    }, [scheduleInsetFrame]);
    const reportObscured = useCallback(
        (edges: ObscuredEdges) => {
            toolbarEdgesRef.current = edges;
            applyObscured();
            signalInsetSettle();
        },
        [applyObscured, signalInsetSettle],
    );
    useEffect(() => subscribeBottomDocks(signalInsetSettle), [signalInsetSettle]);
    useEffect(() => {
        const viewportChanged =
            viewportSizeRef.current.width !== viewportSize.width ||
            viewportSizeRef.current.height !== viewportSize.height;
        layoutRef.current = layout;
        viewportSizeRef.current = viewportSize;
        readOnlyRef.current = effectiveReadOnly;
        renderScaleRef.current = effectiveRenderScale;
        playbackRef.current = playback;
        textIntentRef.current = textIntent;
        if (insetSettleRef.current.phase === 'uninitialized') {
            runInsetFrame();
        } else if (viewportChanged) {
            signalInsetSettle();
        }
    }, [
        layout,
        viewportSize,
        effectiveReadOnly,
        effectiveRenderScale,
        playback,
        textIntent,
        runInsetFrame,
        signalInsetSettle,
    ]);
    useEffect(() => {
        const el = containerRef.current;
        // A finger, pen or mouse coming down on the score stops a settle where
        // it is — a stroke must not start on a page gliding under the pen, nor
        // a pan's first move snap the rest of the way — and leaves what is left
        // to settle once the last pointer lifts (below), whichever way it was
        // going; past a bound, as slack too. Ahead of the gesture
        // controller, so the slack is in place for its first move.
        const onPointerDown = (e: PointerEvent) => {
            if (e.target instanceof Element && e.target.closest('[data-ui-overlay]')) {
                return;
            }
            // The reader has the view now: leaving stand mode is done placing it.
            standReturnRef.current = null;
            cancelSettleGlide();
            const { width, height } = viewportSizeRef.current;
            if (!didFitRef.current || width === 0 || height === 0 || standModeRef.current) {
                return;
            }
            const v = useViewerStore.getState().view;
            const bound = clampScroll(v, layoutRef.current, width, height, obscuredRef.current);
            if (Math.abs(v.scrollY - bound.scrollY) >= 0.5 || Math.abs(v.scrollX - bound.scrollX) >= 0.5) {
                settlePendingRef.current = true;
            }
            if (Math.abs(v.scrollY - bound.scrollY) >= 0.5) {
                slackRef.current ??= v.scrollY;
            }
        };
        // After the controller has seen the pointer go (it listens on the score).
        const onPointerEnd = () => {
            if (settlePendingRef.current || slackRef.current !== null) {
                settleIntoBounds();
            }
        };
        el?.addEventListener('pointerdown', onPointerDown, { capture: true });
        window.addEventListener('pointerup', onPointerEnd);
        window.addEventListener('pointercancel', onPointerEnd);
        return () => {
            el?.removeEventListener('pointerdown', onPointerDown, { capture: true });
            window.removeEventListener('pointerup', onPointerEnd);
            window.removeEventListener('pointercancel', onPointerEnd);
            cancelSettleGlide();
        };
    }, [settleIntoBounds, cancelSettleGlide]);
    // A notice coming moves only the edge: the view stays where it is, and the
    // next follow step or page turn lands clear of the stack. One going (or
    // shrinking) frees the room it took, and a view resting in it settles up.
    useLayoutEffect(() => {
        noticeInsetRef.current = Math.max(0, noticeInset);
        applyObscured();
        settleIntoBounds();
    }, [noticeInset, applyObscured, settleIntoBounds]);
    useLayoutEffect(() => {
        bottomDockRef.current = bottomDock;
        applyObscured();
        settleIntoBounds();
    }, [bottomDock, applyObscured, settleIntoBounds]);

    // Playhead overlay elements (inside the transformed wrapper) + controller.
    // These live in state, not refs: the overlay divs only exist once the PDF
    // has rendered, which can happen AFTER the score analysis arrives (a warm
    // Dexie cache serves ScoreData almost immediately on reopen). A ref would
    // still be null when the controller effect first ran, and nothing would
    // re-run it — the playhead then never appeared for the rest of the
    // session. Callback refs re-fire the effect the moment the divs mount.
    const [playheadLineEl, setPlayheadLineEl] = useState<HTMLDivElement | null>(null);
    const [measureHighlightEl, setMeasureHighlightEl] = useState<HTMLDivElement | null>(null);
    const playheadControllerRef = useRef<PlayheadController | null>(null);

    // Hydration is shared and merges: the sync engine started below awaits
    // this same load before it pulls, so remote rows never race it.
    useEffect(() => {
        void annotationStore.load();
    }, [annotationStore]);

    useEffect(() => {
        onStoreReady?.(annotationStore);
    }, [annotationStore, onStoreReady]);

    // Open while mounted: export falls back on this store's memory when the
    // database cannot be read (inkRecovery). Ink it could not store outlives
    // the unmount there, for the next open of the score to draw and retry.
    useEffect(() => annotationStore.attach(), [annotationStore]);

    const syncUserId = sync?.userId;
    const syncName = sync?.name;
    const syncIsAnonymous = sync?.isAnonymous ?? false;
    const syncVia = sync?.via;
    const syncCanWrite = sync?.canWrite ?? false;
    const syncOnStatus = sync?.onStatus;
    const syncOnRejected = sync?.onRejected;
    const syncOnHeld = sync?.onHeld;
    const syncOnPeers = sync?.onPeers;
    const syncOnDocReplaced = sync?.onDocReplaced;
    const syncOnScoreAnalysis = sync?.onScoreAnalysis;
    const syncOnMembershipChanged = sync?.onMembershipChanged;
    const channelRef = useRef<ViewerSyncHandle | null>(null);

    // Changes queued here are this account's: every engine uploads only those
    // (PendingOp.userId), and the store draws no other account's queued marks
    // — none at all until the session is known. ViewerPage lets a cloud score
    // be edited only while it syncs, so the stamp is in place before the
    // first stroke.
    useEffect(() => {
        annotationStore.setAuthor(author);
    }, [annotationStore, author]);

    // Track viewport size.
    useEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return;
        }
        const measure = () => {
            const width = el.clientWidth;
            const height = el.clientHeight;
            // A temporarily hidden container reports zero. Keep the last
            // usable layout so this delivery cannot unmount painted pages.
            // A viewer that starts hidden still waits for its first real size.
            if (!width || !height) {
                trialTiming('viewport-empty');
                return;
            }
            // Before the size reaches state, so the first fit already sees it.
            // Stand mode hides the pager and zoom row.
            controlsStripRef.current = standModeRef.current ? 0 : controlsStripFor(width);
            const safeBottom = probeHeight(safeBottomProbeRef.current);
            const safeBottomChanged = safeBottom !== safeBottomRef.current;
            safeBottomRef.current = safeBottom;
            applyObscured();
            signalInsetSettle();
            // A resize in the same delivery clamps against the new size (below);
            // settling now would clamp against the old one first.
            const sized = viewportSizeRef.current;
            if (safeBottomChanged && sized.width === width && sized.height === height) {
                settleIntoBounds();
            }
            setViewportSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
        };
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        if (safeBottomProbeRef.current) {
            observer.observe(safeBottomProbeRef.current);
        }
        measure();
        return () => observer.disconnect();
    }, [applyObscured, settleIntoBounds, signalInsetSettle]);

    // Fit the widest page to the viewport width once the document is ready.
    useEffect(() => {
        if (didFitRef.current || status !== 'ready' || viewportSize.width === 0 || layout.layouts.length === 0) {
            return;
        }
        didFitRef.current = true;
        fittedViewportRef.current = viewportSize;
        fittedColumnsRef.current = pageColumns;
        const scale = fitPageWidthScale(layout, viewportSize.width);
        // Start with the top of page 1 below a toolbar docked at the top.
        const edges = obscuredRef.current;
        fittedObscuredRef.current = edges;
        const fitted = clampScroll(
            { scale, scrollX: 0, scrollY: rowTopScrollY(PAGE_GAP, scale, viewportSize.width, edges) },
            layout,
            viewportSize.width,
            viewportSize.height,
            edges,
        );
        useViewerStore.getState().resetView(fitted);
        setSettledView(fitted);
        setRenderScale(scale);
    }, [status, viewportSize, layout, pageColumns]);

    // Rotation (or any later resize): keep the zoom RELATIVE to fit-width, so a
    // spread fitted in landscape does not arrive in portrait 2× too large (and
    // mount twice the bitmaps), nor a portrait fit turn into a ribbon in
    // landscape. The content point under the old centre stays at the new
    // centre. Ratios compose, so iOS's transient sizes mid-rotation land right.
    useEffect(() => {
        const prev = fittedViewportRef.current;
        if (!didFitRef.current || !prev || viewportSize.width === 0 || viewportSize.height === 0) {
            return;
        }
        if (prev.width === viewportSize.width && prev.height === viewportSize.height) {
            return;
        }
        fittedViewportRef.current = viewportSize;
        const { view: v, setView } = useViewerStore.getState();
        const prevColumns = fittedColumnsRef.current ?? pageColumns;
        fittedColumnsRef.current = pageColumns;
        const prevEdges = fittedObscuredRef.current;
        fittedObscuredRef.current = obscuredRef.current;
        if (standMode || standReturnRef.current) {
            // Stand mode places the view itself, and so does leaving it (below).
            return;
        }
        let next: ViewState;
        if (prevColumns !== pageColumns) {
            // A rotation across `sm` switched between one and two columns: the
            // page that was being read starts the view, as a layout switch
            // does, at the same multiple of fit-width.
            const prevLayout = computeDocumentLayout(pageSizes, prevColumns, spreadCover);
            const focused = focusedPageIndex(v, prev.height, prevLayout.layouts, prevEdges, prev.width);
            const relative = v.scale / fitPageWidthScale(prevLayout, prev.width);
            const scale = Math.min(
                MAX_SCALE,
                Math.max(MIN_SCALE, fitPageWidthScale(layout, viewportSize.width) * relative),
            );
            const top = layout.layouts[focused]?.top ?? PAGE_GAP;
            next = {
                scale,
                scrollX: 0,
                scrollY: rowTopScrollY(top, scale, viewportSize.width, obscuredRef.current),
            };
        } else {
            const ratio = fitPageWidthScale(layout, viewportSize.width) / fitPageWidthScale(layout, prev.width);
            const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale * ratio));
            const cx = (v.scrollX + prev.width / 2) / v.scale;
            const cy = (v.scrollY + prev.height / 2) / v.scale;
            next = {
                scale,
                scrollX: cx * scale - viewportSize.width / 2,
                scrollY: cy * scale - viewportSize.height / 2,
            };
        }
        next = clampScroll(next, layout, viewportSize.width, viewportSize.height, obscuredRef.current);
        setView(next);
        setRenderScale(next.scale);
    }, [viewportSize, layout, pageColumns, pageSizes, spreadCover, standMode]);

    // Entering stand mode starts on the page being read; leaving it comes
    // back to the page it was showing. Before paint, and before the refs
    // below catch up: they still hold the layout, size and strips from
    // before the switch, which is what the entry is measured in.
    useLayoutEffect(() => {
        if (standMode) {
            const v = useViewerStore.getState().view;
            const before = layoutRef.current;
            const size = viewportSizeRef.current;
            const page = focusedPageIndex(v, size.height, before.layouts, obscuredRef.current, size.width);
            standEntryRef.current = { view: v, page, relative: v.scale / fitPageWidthScale(before, size.width), size };
            standReturnRef.current = null;
            // Nothing else moves the view while stand mode has it: a settle
            // under way stops here (a follow glide, on its next frame).
            cancelSettleGlide();
            slackRef.current = null;
            settlePendingRef.current = false;
            standPageRef.current = page;
            setStandPage(page);
            setStandMenu((m) => ({ open: true, nonce: m.nonce + 1 }));
            // The header button that was pressed is covered now; a pedal's
            // Space must not press it again.
            const active = document.activeElement;
            if (active instanceof HTMLElement && !containerRef.current?.contains(active)) {
                active.blur();
            }
            return;
        }
        // A resize while it was on (the safe area, say) measured no strip.
        controlsStripRef.current = controlsStripFor(containerRef.current?.clientWidth ?? 0);
        applyObscured();
        const entry = standEntryRef.current;
        if (entry) {
            standEntryRef.current = null;
            standReturnRef.current = { page: standPageRef.current, entry };
            setStandMenu((m) => ({ ...m, open: false }));
        }
    }, [standMode, cancelSettleGlide, applyObscured]);

    // Stand mode: the page or spread, whole and centred, at every size full
    // screen passes through. Then, once it ends, that page back at the top of the
    // view at the zoom it had before (see standReturnRef).
    useEffect(() => {
        const { width, height } = viewportSize;
        if (status !== 'ready' || width === 0 || height === 0 || layout.layouts.length === 0) {
            return;
        }
        const { setView } = useViewerStore.getState();
        if (standMode) {
            const page = Math.min(standPage, layout.layouts.length - 1);
            const next = pageFitView(layout, page, width, height, pageColumns);
            if (next) {
                setView(next);
            }
            return;
        }
        const back = standReturnRef.current;
        if (!back) {
            return;
        }
        const { entry } = back;
        const next =
            back.page === entry.page && entry.size.width === width && entry.size.height === height
                ? clampScroll(entry.view, layout, width, height, obscuredRef.current)
                : pageTopView(layout, back.page, entry.relative, width, height, obscuredRef.current);
        setView(next);
        const timer = setTimeout(() => {
            standReturnRef.current = null;
        }, STAND_RETURN_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [standMode, standPage, viewportSize, layout, pageColumns, status]);

    /**
     * Stand mode's page turn: one row (a page, or a whole spread), never past
     * either end, and never while the score is being marked.
     */
    const standTurn = useCallback((direction: -1 | 1) => {
        const allowed = standTurnAllowed({
            inking: gestureRef.current?.inkActive ?? false,
            editingText: textIntentRef.current !== null,
            dialogOpen: isDialogOpen(),
        });
        const next = standPageAfter(layoutRef.current.layouts, standPageRef.current, direction);
        if (!allowed || next === null) {
            return;
        }
        standPageRef.current = next;
        setStandPage(next);
    }, []);

    /** A tap in the middle: the controls come up (or go, if they are up). */
    const toggleStandMenu = useCallback(
        () => setStandMenu((m) => (m.open ? { ...m, open: false } : { open: true, nonce: m.nonce + 1 })),
        [],
    );
    const keepStandMenu = useCallback(() => setStandMenu((m) => ({ open: true, nonce: m.nonce + 1 })), []);
    useEffect(() => {
        if (!standMenu.open) {
            return;
        }
        const timer = setTimeout(() => setStandMenu((m) => ({ ...m, open: false })), STAND_MENU_MS);
        return () => clearTimeout(timer);
    }, [standMenu]);

    useStandSession(standMode);

    // The element stand mode shows full screen; unmounting (another score, a
    // lost access) ends the mode.
    useEffect(() => {
        setStandTarget(containerRef.current);
        return () => {
            setStandTarget(null);
            exitStandMode();
        };
    }, []);

    // Page sizes changing under a loaded document (a streamed first open
    // corrects the pages whose size differs from page 1's as pdf.js reads
    // them): keep the reader's place and the zoom relative to fit-width.
    // Before paint, so the jump to the old offset in the new layout never
    // shows. Layout switches (relayout) set their own view and only update
    // the ref here.
    const sizedLayoutRef = useRef({ pageSizes, layout });
    useLayoutEffect(() => {
        const prev = sizedLayoutRef.current;
        sizedLayoutRef.current = { pageSizes, layout };
        if (prev.pageSizes === pageSizes || prev.pageSizes.length !== pageSizes.length || !didFitRef.current) {
            return;
        }
        const { width, height } = viewportSizeRef.current;
        // Stand mode fits its page to the new layout itself.
        if (width === 0 || height === 0 || standModeRef.current) {
            return;
        }
        const { view: v, setView } = useViewerStore.getState();
        const next = clampScroll(
            reanchorView(v, prev.layout, layout, width, height, obscuredRef.current),
            layout,
            width,
            height,
            obscuredRef.current,
        );
        setView(next);
        setRenderScale(next.scale);
    }, [pageSizes, layout]);

    /**
     * Turn one row of pages. Reads live refs so the once-bound gesture
     * controller and the keyboard listener always run the current geometry.
     * Counts as a user gesture for auto-follow, exactly like a manual pan.
     * The page it turns from is the row at the top of the uncovered part of
     * the viewport (turnFromPageIndex): a tall notice stack must not pin it to
     * page 1, and zoomed out it must not be the centre row, which skipped one.
     */
    const turnPage = useCallback((direction: -1 | 1) => {
        standReturnRef.current = null;
        const { view: v, setView } = useViewerStore.getState();
        const { width, height } = viewportSizeRef.current;
        const current = turnFromPageIndex(v, height, layoutRef.current.layouts, obscuredRef.current, width);
        const next = pageTurnView(v, layoutRef.current, current, direction, width, height, obscuredRef.current);
        if (!next) {
            return;
        }
        playheadControllerRef.current?.notifyUserGesture();
        setView(next.view);
    }, []);

    /**
     * Re-lay the document out, keeping the reader's place: the page nearest the
     * viewport centre lands at the top of the re-fitted view. Shared by both
     * layout switches — the page nearest the centre stays the page in view
     * whether its row changed shape or moved down by one.
     */
    const relayout = (columns: PageColumns, coverPage: boolean) => {
        const { view: v, setView, setPageColumns, setSpreadCover } = useViewerStore.getState();
        const { width, height } = viewportSize;
        const nextLayout = computeDocumentLayout(pageSizes, columns, coverPage);
        const focused = focusedPageIndex(v, height, layout.layouts, obscured, width);
        const scale = fitPageWidthScale(nextLayout, width);
        const top = nextLayout.layouts[focused]?.top ?? PAGE_GAP;
        fittedViewportRef.current = viewportSize;
        fittedColumnsRef.current = columns;
        fittedObscuredRef.current = obscuredRef.current;
        setPageColumns(columns);
        setSpreadCover(coverPage);
        setView(
            clampScroll(
                { scale, scrollX: 0, scrollY: rowTopScrollY(top, scale, width, obscured) },
                nextLayout,
                width,
                height,
                obscured,
            ),
        );
        setRenderScale(scale);
    };

    /** Show one or two pages per row. */
    const changePageColumns = (columns: PageColumns) => relayout(columns, spreadCover);

    /** Hold the first page back as a cover, so spreads pair 2|3 as printed music does. */
    const changeSpreadCover = (coverPage: boolean) => relayout(pageColumns, coverPage);

    // Live view → DOM. Subscribed in a layout effect, before the first fit
    // (a plain effect) writes the store, so no step is missed.
    useLayoutEffect(() => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const settle = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            setSettledView(useViewerStore.getState().view);
        };
        const unsubscribe = useViewerStore.subscribe((state, prev) => {
            if (state.view === prev.view) {
                return;
            }
            const wrapper = wrapperRef.current;
            if (wrapper) {
                // The bitmaps' scale is read off the element React last rendered.
                wrapper.style.transform = wrapperTransform(state.view, Number(wrapper.dataset.renderScale) || 1);
            }
            const el = containerRef.current;
            if (
                el &&
                !programmaticViewWriteRef.current &&
                (state.view.scale !== prev.view.scale ||
                    state.view.scrollX !== prev.view.scrollX ||
                    state.view.scrollY !== prev.view.scrollY)
            ) {
                const next = onInsetViewChanged(
                    insetSettleRef.current,
                    measureLiveEdges(el, safeBottomProbeRef.current).snapshot,
                );
                insetSettleRef.current = next;
                if (next.phase === 'settling') {
                    scheduleInsetFrame();
                } else if (next.phase === 'settled') {
                    cancelInsetFrame();
                }
            }
            const { width, height } = viewportSizeRef.current;
            const indices = mountedPageIndices(
                state.view,
                layoutRef.current,
                width,
                height,
                overscanRef.current ? undefined : 0,
            );
            if (indices.join(',') !== mountedKeyRef.current) {
                // A page is scrolling into (or out of) the mounted window: render now.
                settle();
                return;
            }
            if (timer !== null) {
                clearTimeout(timer);
            }
            timer = setTimeout(settle, VIEW_SETTLE_MS);
        });
        return () => {
            unsubscribe();
            if (timer !== null) {
                clearTimeout(timer);
            }
        };
    }, [cancelInsetFrame, scheduleInsetFrame]);

    // Crisp bitmap re-render shortly after zoom settles (canvases CSS-stretch meanwhile).
    useEffect(() => {
        if (view.scale === effectiveRenderScale) {
            return;
        }
        const timer = setTimeout(() => setRenderScale(useViewerStore.getState().view.scale), RENDER_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [view.scale, effectiveRenderScale]);

    // Gesture + ink controllers — imperative, constructed in effect scope where
    // reading refs is legal. Attach once: the container renders in every state.
    useEffect(() => {
        const el = containerRef.current;
        if (!el) {
            return;
        }
        const toLocal = (e: { clientX: number; clientY: number }) => {
            const rect = el.getBoundingClientRect();
            return { x: e.clientX - rect.left, y: e.clientY - rect.top };
        };
        // Opt-in on-device print of THIS writer's committed pen strokes.
        // Digits and symbols only. Letters stay ink. No cloud convert.
        const handwriting = new HandwritingController({
            store: annotationStore,
            recognizer: recognizeOnDevice,
            isEnabled: () => useViewerStore.getState().printHandwriting && !readOnlyRef.current,
            getAspect: (pageIndex) => {
                const pageLayout = layoutRef.current.layouts[pageIndex];
                return pageLayout ? pageLayout.height / pageLayout.width : null;
            },
        });
        if (useViewerStore.getState().printHandwriting) {
            warmPrintPipeline();
        }
        const ink = new InkController({
            store: annotationStore,
            registry,
            isReadOnly: () => readOnlyRef.current,
            panKeyHeld: () => spaceRef.current.held && !standModeRef.current,
            getView: () => useViewerStore.getState().view,
            getLayout: () => layoutRef.current,
            toLocal,
            onTextIntent: (intent) => {
                textIntentHandled.current = false;
                // A new note tapped near the right edge starts far enough in to
                // wrap inside the page rather than in a sliver beside it.
                const maxNx = 1 - TEXT_NOTE_EDGE - MIN_TEXT_NOTE_WIDTH;
                setTextIntent(intent.existing || intent.nx <= maxNx ? intent : { ...intent, nx: maxNx });
            },
            // The fingering tool is unreachable with the feature off (no toolbar
            // button, no view-only pill); dropping the callback too means a stray
            // 'fingering' tool state still can't open the flow.
            onFingeringSelect: (selection) => {
                if (features.fingering) {
                    setFingeringSel(selection);
                }
            },
            onStrokeCommitted: (annotation) => handwriting.onStrokeCommitted(annotation),
        });
        inkRef.current = ink;

        const clamp = (v: { scale: number; scrollX: number; scrollY: number }) => {
            const clamped = clampScroll(
                v,
                layoutRef.current,
                viewportSizeRef.current.width,
                viewportSizeRef.current.height,
                obscuredRef.current,
            );
            const slack = slackRef.current;
            if (slack === null) {
                return clamped;
            }
            const past = Math.sign(v.scrollY - clamped.scrollY);
            if (past === 0 || past !== Math.sign(slack - clamped.scrollY)) {
                slackRef.current = null;
                return clamped;
            }
            // Past a bound that tightened mid-gesture: free to move back in,
            // never further out. The rest settles when the gesture ends.
            const scrollY = past < 0 ? Math.max(slack, v.scrollY) : Math.min(slack, v.scrollY);
            slackRef.current = scrollY;
            return { ...clamped, scrollY };
        };

        const controller = new GestureController(el, {
            onPan: (dx, dy) => {
                if (standModeRef.current) {
                    // The page stays put on the stand; a swipe turns it.
                    standSwipeRef.current.dx += dx;
                    standSwipeRef.current.dy += dy;
                    return;
                }
                playheadControllerRef.current?.notifyUserGesture();
                const { view: v, setView } = useViewerStore.getState();
                setView(clamp({ ...v, scrollX: v.scrollX - dx, scrollY: v.scrollY - dy }));
            },
            onZoomBy: (factor, cx, cy) => {
                if (standModeRef.current) {
                    standSwipeRef.current.pinch = true;
                    return;
                }
                playheadControllerRef.current?.notifyUserGesture();
                slackRef.current = null;
                const { view: v, setView } = useViewerStore.getState();
                setView(clamp(zoomAt(v, v.scale * factor, cx, cy)));
            },
            onWheelScroll: (dx, dy) => {
                if (standModeRef.current) {
                    return;
                }
                standReturnRef.current = null;
                playheadControllerRef.current?.notifyUserGesture();
                const { view: v, setView } = useViewerStore.getState();
                setView(clamp({ ...v, scrollX: v.scrollX + dx, scrollY: v.scrollY + dy }));
            },
            onGestureEnd: () => {
                // Bitmap refresh is handled by the settle timer on scale change.
                const swipe = standSwipeRef.current;
                standSwipeRef.current = { dx: 0, dy: 0, pinch: false };
                if (
                    standModeRef.current &&
                    !swipe.pinch &&
                    Math.abs(swipe.dx) >= STAND_SWIPE_PX &&
                    Math.abs(swipe.dx) > Math.abs(swipe.dy) * 1.5
                ) {
                    standTurn(swipe.dx < 0 ? 1 : -1);
                }
            },
            onTap: (x, y) => {
                if (standModeRef.current) {
                    const zone = standTapZone(x, viewportSizeRef.current.width);
                    if (zone === 'menu') {
                        toggleStandMenu();
                    } else {
                        standTurn(zone === 'next' ? 1 : -1);
                    }
                    return;
                }
                if (spaceRef.current.panGesture) {
                    return;
                }
                // A tap in the margin strip turns the page, whatever the tool:
                // only pointers the ink layer declined get here.
                const strip = edgeTapStripPx(viewportSizeRef.current.width);
                if (x < strip) {
                    turnPage(-1);
                    return;
                }
                if (x > viewportSizeRef.current.width - strip) {
                    turnPage(1);
                    return;
                }
                // Tap a measure to seek there — with no tool in hand (or as a
                // read-only viewer, whose taps can't mean anything else).
                const feature = playbackRef.current;
                if (!feature?.score) {
                    return;
                }
                const state = useViewerStore.getState();
                if (!readOnlyRef.current && state.tool !== null) {
                    return;
                }
                const point = viewportToPagePoint(state.view, layoutRef.current.layouts, x, y);
                if (!point) {
                    return;
                }
                // Bias to the pass being played, so tapping a repeated bar
                // mid-second-pass does not throw the playhead back to the first.
                const index = measureIndexAtPagePoint(
                    feature.score,
                    point.pageIndex,
                    point.nx,
                    point.ny,
                    feature.getEngine()?.getPositionTicks() ?? 0,
                );
                if (index < 0) {
                    return;
                }
                feature.getEngine()?.seek(measureStartTick(feature.score.measures, index));
            },
        });
        // On the stand a finger or a click turns pages; only a pen writes. A
        // pinch neither zooms nor resizes a text note the text tool still
        // has selected from before.
        controller.setInkDelegate({
            ...ink.delegate,
            shouldInk: (e) =>
                (!standModeRef.current || standMayInk(e.pointerType, useViewerStore.getState().tool)) &&
                ink.delegate.shouldInk(e),
            canPinch: () => !standModeRef.current && (ink.delegate.canPinch?.() ?? false),
            onPinch: (factor) => !standModeRef.current && (ink.delegate.onPinch?.(factor) ?? false),
        });
        gestureRef.current = controller;

        // Cloud documents additionally get the sync engine + realtime channel,
        // wired to the same store and ink controller (plan §realtime).
        let connection: ViewerSyncHandle | null = null;
        if (syncUserId && syncName !== undefined) {
            connection = backend.connect({
                docId,
                store: annotationStore,
                ink,
                self: {
                    userId: syncUserId,
                    name: syncName,
                    color: peerColor(syncUserId),
                    page: 0,
                    isAnonymous: syncIsAnonymous,
                    ...(syncVia ? { via: syncVia } : {}),
                },
                canWrite: syncCanWrite,
                callbacks: {
                    onStatus: syncOnStatus,
                    onRejected: syncOnRejected,
                    onHeld: syncOnHeld,
                    onPeers: syncOnPeers,
                    onDocReplaced: syncOnDocReplaced,
                    onScoreAnalysis: syncOnScoreAnalysis,
                    onMembershipChanged: syncOnMembershipChanged,
                },
            });
            channelRef.current = connection;
            onConnectionRef.current?.(connection);
        }

        return () => {
            channelRef.current = null;
            if (connection) {
                onConnectionRef.current?.(null);
            }
            connection?.stop();
            gestureRef.current = null;
            controller.destroy();
            ink.destroy();
            inkRef.current = null;
            handwriting.dispose();
        };
    }, [
        annotationStore,
        registry,
        docId,
        turnPage,
        standTurn,
        toggleStandMenu,
        syncUserId,
        syncName,
        syncIsAnonymous,
        syncVia,
        syncCanWrite,
        backend,
        syncOnStatus,
        syncOnRejected,
        syncOnHeld,
        syncOnPeers,
        syncOnDocReplaced,
        syncOnScoreAnalysis,
        syncOnMembershipChanged,
    ]);

    // Playhead: imperative rAF controller over the two overlay divs below.
    const playbackScore = playback?.score ?? null;
    const playbackGetEngine = playback?.getEngine;
    useEffect(() => {
        if (!playbackScore || !playbackGetEngine || !playheadLineEl || !measureHighlightEl) {
            return;
        }
        const controller = new PlayheadController({
            getEngine: playbackGetEngine,
            getScore: () => playbackScore,
            lineEl: playheadLineEl,
            highlightEl: measureHighlightEl,
            getLayout: () => layoutRef.current,
            getRenderScale: () => renderScaleRef.current,
            getViewportSize: () => viewportSizeRef.current,
            getObscured: () => obscuredRef.current,
            isViewHeld: () => standModeRef.current,
        });
        playheadControllerRef.current = controller;
        return () => {
            playheadControllerRef.current = null;
            controller.destroy();
        };
    }, [playbackScore, playbackGetEngine, playheadLineEl, measureHighlightEl]);

    // The playhead sleeps while paused; new page geometry is drawn on wake.
    useEffect(() => {
        playheadControllerRef.current?.wake();
    }, [layout, effectiveRenderScale]);

    // Presence: report the top visible page (debounced against scroll churn).
    useEffect(() => {
        const timer = setTimeout(() => {
            const range = visiblePageRange(view, viewportSize.height, layout.layouts, 0);
            channelRef.current?.setPage(Math.max(0, range.start));
            useViewerStore
                .getState()
                .setFocusedPageIndex(
                    focusedPageIndex(view, viewportSize.height, layout.layouts, obscured, viewportSize.width),
                );
        }, 400);
        return () => clearTimeout(timer);
    }, [view, viewportSize.height, viewportSize.width, layout, obscured]);

    // Keyboard: page turns (any role — pedals send these keys) and undo/redo.
    // None while a dialog is open, wherever its keys land: a page turned or a
    // mark undone under a confirm is a change made behind the user's back.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || isDialogOpen()) {
                return;
            }
            if (standModeRef.current) {
                const action = standKeyAction(e);
                // A field on the score (a text note) keeps its keys; stand
                // mode's own buttons do not take a pedal's Space.
                const ownTarget =
                    e.target instanceof Node &&
                    containerRef.current?.contains(e.target) === true &&
                    !(e.target instanceof Element && e.target.closest('[data-stand-overlay]'));
                if (action !== null && !(ownTarget && keyTargetsControl(e.target))) {
                    e.preventDefault();
                    if (action === 'exit') {
                        exitStandMode();
                    } else {
                        standTurn(action === 'next' ? 1 : -1);
                    }
                    return;
                }
            }
            if (keyTargetsControl(e.target)) {
                return;
            }
            const spaceTurn = spaceTurnDirection(e);
            if (spaceTurn !== null) {
                e.preventDefault();
                spaceRef.current.turnOnRelease = spaceTurn;
                return;
            }
            const direction = pageTurnDirection(e);
            if (direction !== null) {
                e.preventDefault();
                turnPage(direction);
                return;
            }
            if (readOnlyRef.current || !(e.metaKey || e.ctrlKey)) {
                return;
            }
            const key = e.key.toLowerCase();
            if (key === 'z' && !e.shiftKey) {
                e.preventDefault();
                settleEdit(annotationStore.undoLast());
            } else if ((key === 'z' && e.shiftKey) || key === 'y') {
                e.preventDefault();
                settleEdit(annotationStore.redoLast());
            }
        };
        const onSpaceDownBeforeTextNote = (e: KeyboardEvent) => {
            if (e.key === ' ' && !e.repeat) {
                const panGesture = spaceRef.current.panGesture && gestureRef.current?.pointerActive === true;
                spaceRef.current = { held: true, turnOnRelease: null, panGesture };
            }
        };
        const onKeyUp = (e: KeyboardEvent) => {
            if (e.key !== ' ') {
                return;
            }
            const { turnOnRelease, panGesture } = spaceRef.current;
            spaceRef.current = { held: false, turnOnRelease: null, panGesture };
            if (turnOnRelease !== null && !panGesture && !isDialogOpen()) {
                turnPage(turnOnRelease);
            }
        };
        const onBlur = () => {
            spaceRef.current = { held: false, turnOnRelease: null, panGesture: false };
        };
        const onScorePointerDown = (e: PointerEvent) => {
            if (e.target instanceof Element && e.target.closest('[data-ui-overlay]')) {
                return;
            }
            const { held } = spaceRef.current;
            const touchJoiningActiveGesture = !held && gestureRef.current?.pointerActive;
            if (!touchJoiningActiveGesture) {
                spaceRef.current.panGesture = held;
            }
        };
        const container = containerRef.current;
        window.addEventListener('keydown', onSpaceDownBeforeTextNote, true);
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup', onKeyUp);
        window.addEventListener('blur', onBlur);
        container?.addEventListener('pointerdown', onScorePointerDown, true);
        return () => {
            window.removeEventListener('keydown', onSpaceDownBeforeTextNote, true);
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
            window.removeEventListener('blur', onBlur);
            container?.removeEventListener('pointerdown', onScorePointerDown, true);
        };
    }, [annotationStore, turnPage, standTurn]);

    const commitText = (text: string, at?: { nx: number; ny: number }) => {
        if (!textIntent || textIntentHandled.current) {
            return;
        }
        textIntentHandled.current = true;
        setTextIntent(null);
        // maxLength stops typing and pasting past the server's cap; this is the
        // backstop for anything that reaches the textarea some other way.
        const trimmed = clampTextNote(text.trim());
        const { existing } = textIntent;
        if (existing) {
            const live = annotationStore.get(existing.id);
            const base = live && isTextPayload(live.payload) ? live.payload : existing.payload;
            if (!isTextPayload(base)) {
                return;
            }
            // Live payload keeps a font change made while this editor is open.
            const edited = editedTextPayload(base, trimmed);
            // Typed in an editor moved in from the edge: the note goes where it was typed.
            const next = at && typeof edited === 'object' ? { ...edited, x: at.nx, y: at.ny } : edited;
            if (next === 'delete') {
                settleEdit(annotationStore.delete(existing.id));
            } else if (next !== 'unchanged') {
                settleEdit(annotationStore.update(existing.id, { payload: next }));
            }
            return;
        }
        if (trimmed === '') {
            return;
        }
        const now = new Date().toISOString();
        const id = crypto.randomUUID();
        settleEdit(
            annotationStore.create({
                id,
                docId,
                page: textIntent.pageIndex,
                kind: 'text',
                color: useViewerStore.getState().color,
                payload: {
                    x: at?.nx ?? textIntent.nx,
                    y: at?.ny ?? textIntent.ny,
                    text: trimmed,
                    size: DEFAULT_TEXT_SIZE,
                },
                createdBy: null,
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
                seq: 0,
            }),
        );
        inkRef.current?.selectTextNote(id, textIntent.pageIndex);
    };

    // Device pixels per CSS pixel for page bitmaps, reduced when everything
    // that can be mounted at this zoom would blow the canvas budget (iOS kills
    // the tab well before the OS reports memory pressure).
    const pixelRatio = useMemo(() => {
        const dpr = Math.min(window.devicePixelRatio || 1, 3);
        return (
            dpr *
            bitmapBudgetFactor(layout, pageColumns, effectiveRenderScale, dpr, viewportSize.width, viewportSize.height)
        );
    }, [layout, pageColumns, effectiveRenderScale, viewportSize.width, viewportSize.height]);

    // Stand mode shows its page or spread alone, while pre-rendering the next
    // row into an offscreen bitmap cache so Bluetooth pedal / tap page turns
    // blit onto the visible canvas in <1 ms without mounting extra PageViews.
    const standRow = pageRow(layout.layouts, Math.min(standPage, layout.layouts.length - 1));
    // Select the same row the first fit will show. A stale zoom from the
    // previous score can otherwise start extra decodes before that effect.
    const initialView =
        renderScale === null
            ? {
                  scale: effectiveRenderScale,
                  scrollX: 0,
                  scrollY: rowTopScrollY(PAGE_GAP, effectiveRenderScale, viewportSize.width, obscured),
              }
            : view;
    const mounted = standMode
        ? Array.from({ length: standRow.last - standRow.first + 1 }, (_, i) => standRow.first + i)
        : mountedPageIndices(initialView, layout, viewportSize.width, viewportSize.height, overscan ? undefined : 0);
    const mountedKey = mounted.join(',');
    // What the live-view subscription compares against to decide it must render.
    useLayoutEffect(() => {
        mountedKeyRef.current = mountedKey;
        overscanRef.current = overscan;
    }, [mountedKey, overscan]);

    useEffect(() => {
        if (!standMode || !doc || status !== 'ready' || layout.layouts.length === 0) {
            clearPrerenderedPages(doc);
            return;
        }
        const nextPage = standPageAfter(layout.layouts, standPage, 1);
        if (nextPage === null) {
            return;
        }
        const nextRow = pageRow(layout.layouts, nextPage);
        const cancels: Array<() => void> = [];
        for (let i = nextRow.first; i <= nextRow.last; i++) {
            if (i >= standRow.first && i <= standRow.last) {
                continue;
            }
            const pageLayout = layout.layouts[i];
            if (pageLayout) {
                cancels.push(prerenderPdfPage(doc, i, pageLayout, effectiveRenderScale, pixelRatio));
            }
        }
        return () => {
            for (const cancel of cancels) {
                cancel();
            }
        };
    }, [standMode, doc, status, layout, standPage, standRow.first, standRow.last, effectiveRenderScale, pixelRatio]);

    const pages = [];
    if (doc && viewportSize.width > 0 && viewportSize.height > 0) {
        for (const i of mounted) {
            const pageLayout = layout.layouts[i];
            if (pageLayout) {
                pages.push(
                    <PageView
                        key={i}
                        doc={doc}
                        pageIndex={i}
                        layout={pageLayout}
                        scale={effectiveRenderScale}
                        pixelRatio={pixelRatio}
                        registry={registry}
                        previewSrc={i === 0 ? previewSrc : undefined}
                        draft={i === 0 && draft}
                        recentKey={i === 0 ? recentKey : undefined}
                        onRasterSettled={enableOverscan}
                    />,
                );
            }
        }
    }

    // Positions use the live scale; bitmaps use the settled renderScale. While they
    // differ, canvases are CSS-stretched by wrapping pages in a scaling transform.
    // The transform has one writer, the DOM: the live-view subscription writes
    // each step, and this rewrites it after every commit from the live view and
    // the renderScale just committed. As a style prop, React diffed it against
    // its own last string, not the DOM: a layout switch at the top of the score
    // renders the same string as before while the subscription had already
    // stretched the old bitmaps to the new scale, and that stretch stayed (2×
    // going to one page, half width going to two).
    useLayoutEffect(() => {
        const wrapper = wrapperRef.current;
        if (wrapper) {
            wrapper.style.transform = wrapperTransform(useViewerStore.getState().view, effectiveRenderScale);
        }
    });
    const textIntentLayout = textIntent ? layout.layouts[textIntent.pageIndex] : undefined;
    const fingeringLayout = fingeringSel ? layout.layouts[fingeringSel.pageIndex] : undefined;

    const scoreShown = status === 'ready' && doc !== null;
    const toolbarShown = scoreShown && !effectiveReadOnly && !standMode;

    useLayoutEffect(() => {
        onToolbarVisibleChange?.(toolbarShown);
        return () => {
            if (toolbarShown) {
                onToolbarVisibleChange?.(false);
            }
        };
    }, [toolbarShown, onToolbarVisibleChange]);

    // NOTE: the ref'd container must render in every state — the ResizeObserver
    // and GestureController bind once and would otherwise attach to nothing.
    return (
        // overflow-clip, not -hidden: a hidden box still scrolls to show a focused
        // caret, which slid the whole viewer sideways while typing a note.
        // In stand mode it is the element shown full screen, or (no Fullscreen
        // API: iPhone) a fixed overlay over the whole window, 100dvh tall; the
        // viewer frames lift themselves over other floating UI while it is.
        <div
            ref={containerRef}
            data-stand-mode={standMode || undefined}
            className="ink-surface relative h-full overflow-clip bg-desk data-stand-mode:fixed data-stand-mode:inset-x-0 data-stand-mode:top-0 data-stand-mode:z-[60] data-stand-mode:h-dvh"
        >
            <div
                ref={safeBottomProbeRef}
                aria-hidden
                className="invisible absolute bottom-0 h-[var(--safe-bottom)] w-0"
            />
            {status === 'loading' ? (
                previewSrc ? (
                    <div className="flex h-full items-start justify-center overflow-hidden p-4">
                        <img
                            src={previewSrc}
                            onLoad={scoreTrial === 'cover' ? (event) => observePreview(event.currentTarget) : undefined}
                            alt=""
                            aria-hidden="true"
                            className="max-h-full max-w-full bg-white object-contain shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_20px_40px_-24px_rgba(28,25,23,0.5)]"
                        />
                    </div>
                ) : (
                    <div className="flex h-full items-center justify-center">
                        <LoadingText>Loading score…</LoadingText>
                    </div>
                )
            ) : !scoreShown ? (
                <div className="flex h-full items-center justify-center p-8">
                    <ErrorText>Could not open this PDF{error ? `: ${error}` : '.'}</ErrorText>
                </div>
            ) : (
                <>
                    <div
                        ref={wrapperRef}
                        data-render-scale={effectiveRenderScale}
                        className="absolute left-0 top-0"
                        style={{
                            transformOrigin: '0 0',
                            width: layout.contentWidth * effectiveRenderScale,
                            height: layout.contentHeight * effectiveRenderScale,
                        }}
                    >
                        {pages}
                        {playbackScore ? (
                            <>
                                <LoopRangeOverlay
                                    score={playbackScore}
                                    layout={layout}
                                    renderScale={effectiveRenderScale}
                                />
                                <div
                                    ref={setMeasureHighlightEl}
                                    aria-hidden="true"
                                    className="pointer-events-none absolute left-0 top-0 rounded-[2px] bg-accent/10"
                                    style={{ display: 'none' }}
                                />
                                <div
                                    ref={setPlayheadLineEl}
                                    aria-hidden="true"
                                    className="pointer-events-none absolute left-0 top-0 w-[2px] rounded-full bg-accent/70"
                                    style={{ display: 'none' }}
                                />
                            </>
                        ) : null}
                    </div>
                    {overlayMode === 'history' && !standMode ? (
                        <div
                            data-ui-overlay
                            className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center sm:top-3"
                        >
                            <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-panel-line bg-paper px-3 py-1.5 text-sm text-ink shadow">
                                <span>Viewing day starting point</span>
                                <button
                                    type="button"
                                    onClick={() => annotationStore.setHistoryOverlay(null)}
                                    className="rounded-full bg-ink px-2.5 py-0.5 text-xs font-medium text-paper hover:bg-ink-soft"
                                >
                                    Back to current
                                </button>
                            </div>
                        </div>
                    ) : null}
                    {toolbarShown ? <Toolbar store={annotationStore} onObscuredChange={reportObscured} /> : null}
                    {features.fingering && readOnly && overlayMode === null && !standMode ? (
                        <ReadOnlyFingeringToggle />
                    ) : null}
                    {!effectiveReadOnly && textIntent && textIntentLayout ? (
                        <LiveTextEditorOverlay
                            intent={textIntent}
                            layout={textIntentLayout}
                            store={annotationStore}
                            viewportWidth={viewportSize.width}
                            viewportHeight={viewportSize.height}
                            // Larger screens float the pager and zoom row at the
                            // bottom (1rem above the safe area, one 44px control).
                            bottomInset={Math.max(
                                obscured.bottom,
                                viewportSize.width >= SM_BREAKPOINT ? FLOATING_CONTROLS_STRIP : 0,
                            )}
                            bottomInsetSafe={viewportSize.width >= SM_BREAKPOINT}
                            onCommit={commitText}
                            onCancel={() => {
                                textIntentHandled.current = true;
                                setTextIntent(null);
                            }}
                        />
                    ) : null}
                    {features.fingering && fingeringSel && fingeringLayout && !standMode ? (
                        <Suspense fallback={null}>
                            <FingeringFlow
                                key={`${fingeringSel.pageIndex}:${fingeringSel.rect.x.toFixed(4)}:${fingeringSel.rect.y.toFixed(4)}`}
                                docId={docId}
                                selection={fingeringSel}
                                layout={fingeringLayout}
                                store={annotationStore}
                                canWrite={!readOnly}
                                score={playbackScore}
                                onClose={() => setFingeringSel(null)}
                            />
                        </Suspense>
                    ) : null}
                    {standMode ? null : (
                        <ZoomControls
                            onZoomBy={(factor) => {
                                const { view: v, setView } = useViewerStore.getState();
                                const zoomed = zoomAt(
                                    v,
                                    v.scale * factor,
                                    viewportSize.width / 2,
                                    viewportSize.height / 2,
                                );
                                setView(clampScroll(zoomed, layout, viewportSize.width, viewportSize.height, obscured));
                            }}
                            pageColumns={layout.layouts.length > 1 && !narrow ? pageColumns : null}
                            onPageColumnsChange={changePageColumns}
                            spreadCover={spreadCover}
                            onSpreadCoverChange={changeSpreadCover}
                        />
                    )}
                    {layout.layouts.length > 1 && !standMode ? (
                        <Pager layout={layout} viewportSize={viewportSize} obscured={obscured} onTurn={turnPage} />
                    ) : null}
                </>
            )}
            {/* With no score to show (still loading, or it failed) the way out stays up. */}
            {standMode && (standMenu.open || !scoreShown) ? (
                <StandOverlay
                    pages={standRow}
                    pageCount={scoreShown ? layout.layouts.length : 0}
                    onTurn={standTurn}
                    onInteract={keepStandMenu}
                />
            ) : null}
        </div>
    );
};

/**
 * The text editor follows the live view itself: it has to move with the page
 * wrapper during a pan, which PdfViewport no longer renders for.
 */
const LiveTextEditorOverlay = (props: Omit<ComponentProps<typeof TextEditorOverlay>, 'view'>) => {
    const view = useViewerStore((s) => s.view);
    return <TextEditorOverlay {...props} view={view} />;
};

/**
 * View-only members get no Toolbar, but the fingering diagram is FOR students —
 * this pill is their way into the (read-only, never-writes) selection tool.
 */
const ReadOnlyFingeringToggle = () => {
    const tool = useViewerStore((s) => s.tool);
    const active = tool === 'fingering';
    return (
        <div
            data-ui-overlay
            className="pointer-events-none absolute inset-x-0 bottom-[calc(0.75rem+var(--safe-bottom))] z-20 flex justify-center sm:bottom-auto sm:top-3"
        >
            <button
                type="button"
                aria-pressed={active}
                title={active ? 'Stop selecting' : 'Fingering — drag over a chord or phrase'}
                onClick={() => useViewerStore.getState().setTool(active ? null : 'fingering')}
                className={`chrome-glass pointer-events-auto flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm shadow-lg ${
                    active
                        ? 'border-accent bg-accent-soft text-accent'
                        : 'border-stone-200 bg-white/95 text-stone-600 hover:bg-white'
                }`}
            >
                <svg
                    viewBox="0 0 24 24"
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    aria-hidden
                >
                    <rect x="4" y="5" width="16" height="14" rx="1.5" />
                    <path strokeLinecap="round" strokeWidth="2.5" d="M9.33 5.5v6M14.67 5.5v6" />
                </svg>
                Fingering
            </button>
        </div>
    );
};

/**
 * Floating pager: previous / "p. 3 / 12" / next. Big round targets so a
 * player can hit them without looking away from the music. Reads the focused
 * page off the live view with the strips that cover it, exactly as a turn
 * does, so the ends it disables are the turns that would do nothing.
 */
const Pager = ({
    layout,
    viewportSize,
    obscured,
    onTurn,
}: {
    layout: DocumentLayout;
    viewportSize: ViewportSize;
    obscured: ObscuredEdges;
    onTurn: (direction: -1 | 1) => void;
}) => {
    // Subscribe to a primitive key so pan/zoom/scroll frames never re-render
    // Pager unless the displayed page number or boundary availability changes.
    const pagerKey = useViewerStore((s) => {
        const idx = focusedPageIndex(s.view, viewportSize.height, layout.layouts, obscured, viewportSize.width);
        const turnFrom = turnFromPageIndex(s.view, viewportSize.height, layout.layouts, obscured, viewportSize.width);
        const canPrev =
            pageTurnView(s.view, layout, turnFrom, -1, viewportSize.width, viewportSize.height, obscured) !== null;
        const canNext =
            pageTurnView(s.view, layout, turnFrom, 1, viewportSize.width, viewportSize.height, obscured) !== null;
        return `${idx}:${canPrev ? 1 : 0}:${canNext ? 1 : 0}`;
    });
    const [pageIndexStr, canPrevStr, canNextStr] = pagerKey.split(':');
    const pageIndex = Number(pageIndexStr);
    const canPrev = canPrevStr === '1';
    const canNext = canNextStr === '1';
    const pageCount = layout.layouts.length;
    return (
        <div
            data-ui-overlay
            className="absolute bottom-[calc(var(--toolbar-bottom-clearance,var(--safe-bottom))+var(--viewer-bottom-dock,0px)+0.5rem)] left-[max(0.5rem,var(--safe-left))] z-10 flex items-center gap-1 tabular-nums sm:bottom-[calc(1.25rem+var(--safe-bottom))] sm:left-[max(1.25rem,var(--safe-left))] sm:gap-2"
        >
            <button
                type="button"
                aria-label="Previous page"
                disabled={!canPrev}
                onClick={() => onTurn(-1)}
                className={pagerButtonClassName}
            >
                <ChevronLeftIcon size={20} />
            </button>
            <span className="inline-flex h-[34px] items-center rounded-full bg-white px-3 text-[13px] font-semibold tabular-nums text-ink shadow-[0_0_0_1px_rgba(28,25,23,0.08)]">
                p. {Math.min(pageIndex + 1, pageCount)} / {pageCount}
            </span>
            <button
                type="button"
                aria-label="Next page"
                disabled={!canNext}
                onClick={() => onTurn(1)}
                className={pagerButtonClassName}
            >
                <ChevronRightIcon size={20} />
            </button>
        </div>
    );
};

/* Pager and zoom keys: a press dips the key (scale .97) as well as greying it. */
const roundControlClassName =
    'flex h-11 w-11 items-center justify-center rounded-full bg-white text-ink-soft shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_10px_22px_-12px_rgba(28,25,23,0.45)] transition-[scale] duration-(--duration-press) ease-out active:scale-[0.97] active:bg-stone-100 sm:h-[46px] sm:w-[46px]';

const pagerButtonClassName = `${roundControlClassName} disabled:opacity-40 disabled:active:scale-100 disabled:active:bg-white`;

const ZoomControls = ({
    onZoomBy,
    pageColumns,
    onPageColumnsChange,
    spreadCover,
    onSpreadCoverChange,
}: {
    onZoomBy: (factor: number) => void;
    /** Null hides the page layout button (single-page documents, phones). */
    pageColumns: PageColumns | null;
    onPageColumnsChange: (columns: PageColumns) => void;
    spreadCover: boolean;
    onSpreadCoverChange: (spreadCover: boolean) => void;
}) => {
    return (
        <div
            data-ui-overlay
            // Phones: a row at the bottom-right, beside the pager, above the
            // bottom toolbar (PHONE_CONTROLS_STRIP). Larger screens: a column at the
            // bottom-right — a row again on short landscape screens, where the
            // column would climb under the toolbar.
            className="absolute bottom-[calc(var(--toolbar-bottom-clearance,var(--safe-bottom))+var(--viewer-bottom-dock,0px)+0.5rem)] right-[max(0.5rem,var(--safe-right))] flex flex-row items-center gap-2 sm:bottom-[calc(1.25rem+var(--safe-bottom))] sm:right-[max(1.25rem,var(--safe-right))] sm:flex-col sm:items-end sm:[@media(max-height:500px)]:flex-row sm:[@media(max-height:500px)]:items-center"
        >
            {pageColumns !== null ? (
                <PageLayoutMenu
                    pageColumns={pageColumns}
                    onPageColumnsChange={onPageColumnsChange}
                    spreadCover={spreadCover}
                    onSpreadCoverChange={onSpreadCoverChange}
                    triggerClassName={`${roundControlClassName} data-popup-open:bg-stone-100`}
                />
            ) : null}
            <button type="button" aria-label="Zoom in" onClick={() => onZoomBy(1.25)} className={roundControlClassName}>
                <ZoomInIcon size={20} />
            </button>
            <button type="button" aria-label="Zoom out" onClick={() => onZoomBy(0.8)} className={roundControlClassName}>
                <ZoomOutIcon size={20} />
            </button>
        </div>
    );
};
