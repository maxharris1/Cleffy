import { create } from 'zustand';

import type { PageColumns } from '@/features/viewer/geometry';
import {
    readPageColumns,
    readPrintHandwriting,
    readSpreadCover,
    writePageColumns,
    writePrintHandwriting,
    writeSpreadCover,
} from '@/features/viewer/viewerPrefs';
import { features } from '@/lib/features';
import type { PinchPreview, StrokeWidthKey, Tool, ViewState } from '@/types/models';

/** Ink palette (StyleGuide equivalent): black, red, blue, green, yellow, orange, purple. */
export const STROKE_COLORS = ['#1f2937', '#dc2626', '#2563eb', '#16a34a', '#eab308', '#ea580c', '#9333ea'] as const;

/** Stroke widths as a fraction of page width (plan: all scalars / page width). */
export const STROKE_WIDTHS: Record<StrokeWidthKey, number> = {
    thin: 0.0025,
    medium: 0.005,
    thick: 0.01,
};

/** Eraser hit radius in CSS px at current zoom (wired to Size control). */
export const ERASER_RADIUS_CSS: Record<StrokeWidthKey, number> = {
    thin: 8,
    medium: 14,
    thick: 24,
};

/** Highlighter is a fat translucent pen. */
export const HIGHLIGHT_WIDTH_FACTOR = 3.5;

export type PlaybackStatus = 'idle' | 'loading' | 'counting' | 'playing' | 'paused' | 'ended';

/** Auto-follow: on (playhead drives scroll), suspended (user panned mid-play), off. */
export type FollowMode = 'on' | 'suspended' | 'off';

/** Inclusive measure-index range for the A-B practice loop. */
export interface LoopRange {
    a: number;
    b: number;
}

export const BPM_MIN = 40;
export const BPM_MAX = 240;
export const DEFAULT_BPM = 100;

export type TempoCue = 'default' | 'inferred';

const clampBpm = (bpm: number): number => Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(bpm)));

interface PlaybackSlice {
    playbackStatus: PlaybackStatus;
    bpm: number;
    bpmCue: TempoCue | null;
    /** Index into ScoreData.measures (not the printed number), null before playback. */
    currentMeasureIndex: number | null;
    muteRH: boolean;
    muteLH: boolean;
    /** Per-hand volume 0–1 (independent of mute). */
    volRH: number;
    volLH: number;
    metronomeOn: boolean;
    countInOn: boolean;
    loopRange: LoopRange | null;
    followMode: FollowMode;
    /**
     * Bumped whenever the engine's position jumps without playing (a seek,
     * a rewind while paused): the playhead sleeps between such events.
     */
    playheadEpoch: number;
    notePlayheadJump: () => void;
    setPlaybackStatus: (playbackStatus: PlaybackStatus) => void;
    initBpm: (bpm: number, cue: TempoCue | null) => void;
    setBpm: (bpm: number) => void;
    setCurrentMeasureIndex: (currentMeasureIndex: number | null) => void;
    setHandMuted: (hand: 0 | 1, muted: boolean) => void;
    setHandVolume: (hand: 0 | 1, volume: number) => void;
    setMetronomeOn: (metronomeOn: boolean) => void;
    setCountInOn: (countInOn: boolean) => void;
    setLoopRange: (loopRange: LoopRange | null) => void;
    setFollowMode: (followMode: FollowMode) => void;
    /** Back to defaults when the viewer switches documents. */
    resetPlayback: () => void;
}

interface ViewerStore extends PlaybackSlice {
    view: ViewState;
    pinch: PinchPreview | null;
    tool: Tool | null;
    color: string;
    widthKey: StrokeWidthKey;
    /** 0-based page most centered in the viewport (for page share/export). */
    focusedPageIndex: number;
    /** Accessibility: let a finger draw (no Apple Pencil / stylus available). */
    fingerDraws: boolean;
    /**
     * Opt-in: convert this writer's committed pen strokes to print (digits,
     * dynamics, text notes). Per-user viewer setting, persisted per device —
     * never a document flag, so a teacher cannot rewrite a pupil's handwriting.
     */
    printHandwriting: boolean;
    /** Pages per row: 1 (stack) or 2 (facing pages). Persisted per device. */
    pageColumns: PageColumns;
    /** Two-page spreads open on a cover: page 1 alone, then 2|3. Persisted per device. */
    spreadCover: boolean;
    setView: (view: ViewState) => void;
    setPinch: (pinch: PinchPreview | null) => void;
    resetView: (view?: Partial<ViewState>) => void;
    setTool: (tool: Tool | null) => void;
    setColor: (color: string) => void;
    setWidthKey: (widthKey: StrokeWidthKey) => void;
    setFocusedPageIndex: (focusedPageIndex: number) => void;
    setFingerDraws: (fingerDraws: boolean) => void;
    setPrintHandwriting: (printHandwriting: boolean) => void;
    setPageColumns: (pageColumns: PageColumns) => void;
    setSpreadCover: (spreadCover: boolean) => void;
    /**
     * Stand mode: the score alone, full screen, one page at a time (see
     * features/viewer/stand). Never persisted; entered with enterStandMode,
     * which asks for full screen inside the click.
     */
    standMode: boolean;
    setStandMode: (standMode: boolean) => void;
    /** Text note selected with the text tool, or null. Not annotation data — chrome only. */
    selectedTextId: string | null;
    setSelectedTextId: (selectedTextId: string | null) => void;
    penSeen: boolean;
    touchSeen: boolean;
    notePointer: (pointerType: string) => void;
}

const INITIAL_VIEW: ViewState = { scale: 1, scrollX: 0, scrollY: 0 };

const INITIAL_PLAYBACK = {
    playbackStatus: 'idle',
    bpm: DEFAULT_BPM,
    bpmCue: null,
    currentMeasureIndex: null,
    muteRH: false,
    muteLH: false,
    volRH: 1,
    volLH: 1,
    metronomeOn: false,
    countInOn: true,
    loopRange: null,
    followMode: 'on',
    playheadEpoch: 0,
} satisfies Partial<ViewerStore>;

/**
 * Viewer UI state (zoom/pan, active tool, transient gesture preview).
 * Deliberately holds NO annotation data — annotations live in the
 * AnnotationStore's in-memory map (plan §sync). Usable outside React via
 * useViewerStore.getState() from high-frequency pointer handlers.
 */
export const useViewerStore = create<ViewerStore>((set, get) => ({
    view: INITIAL_VIEW,
    pinch: null,
    tool: 'pen',
    color: STROKE_COLORS[0],
    widthKey: 'medium',
    focusedPageIndex: 0,
    fingerDraws: false,
    // Off unless the feature ships: with no toolbar toggle a stored "on" would be stuck on.
    printHandwriting: features.printHandwriting && readPrintHandwriting(),
    pageColumns: readPageColumns(),
    spreadCover: readSpreadCover(),
    setView: (view) => set({ view }),
    setPinch: (pinch) => set({ pinch }),
    resetView: (view) => set({ view: { ...INITIAL_VIEW, ...view }, pinch: null, focusedPageIndex: 0 }),
    setTool: (tool) => set({ tool }),
    setColor: (color) => set({ color }),
    setWidthKey: (widthKey) => set({ widthKey }),
    setFocusedPageIndex: (focusedPageIndex) => set({ focusedPageIndex }),
    setFingerDraws: (fingerDraws) => set({ fingerDraws }),
    setPrintHandwriting: (printHandwriting) => {
        writePrintHandwriting(printHandwriting);
        set({ printHandwriting });
    },
    setPageColumns: (pageColumns) => {
        writePageColumns(pageColumns);
        set({ pageColumns });
    },
    setSpreadCover: (spreadCover) => {
        writeSpreadCover(spreadCover);
        set({ spreadCover });
    },
    standMode: false,
    setStandMode: (standMode) => set({ standMode }),
    selectedTextId: null,
    setSelectedTextId: (selectedTextId) => set({ selectedTextId }),
    penSeen: false,
    touchSeen: false,
    notePointer: (pointerType) => {
        if (pointerType === 'pen' && !get().penSeen) {
            set({ penSeen: true });
        }
        if (pointerType === 'touch' && !get().touchSeen) {
            set({ touchSeen: true });
        }
    },
    ...INITIAL_PLAYBACK,
    setPlaybackStatus: (playbackStatus) => set({ playbackStatus }),
    initBpm: (bpm, bpmCue) => set({ bpm: clampBpm(bpm), bpmCue }),
    setBpm: (bpm) =>
        set((state) => {
            const next = clampBpm(bpm);
            return next === state.bpm ? state : { bpm: next, bpmCue: null };
        }),
    setCurrentMeasureIndex: (currentMeasureIndex) => set({ currentMeasureIndex }),
    setHandMuted: (hand, muted) => set(hand === 0 ? { muteRH: muted } : { muteLH: muted }),
    setHandVolume: (hand, volume) => {
        const clamped = Math.min(1, Math.max(0, volume));
        set(hand === 0 ? { volRH: clamped } : { volLH: clamped });
    },
    setMetronomeOn: (metronomeOn) => set({ metronomeOn }),
    setCountInOn: (countInOn) => set({ countInOn }),
    setLoopRange: (loopRange) => set({ loopRange }),
    setFollowMode: (followMode) => set({ followMode }),
    notePlayheadJump: () => set((state) => ({ playheadEpoch: state.playheadEpoch + 1 })),
    resetPlayback: () => set({ ...INITIAL_PLAYBACK }),
}));

/* Chromium hit-tests a tap again for its click, after the press. */
const TOUCH_PRESS_SETTLE_MS = 500;

/** Notes the kind of every press in the session, wherever on the page it lands. */
export const trackPointerKinds = (doc: Document): (() => void) => {
    const touchesDown = new Set<number>();
    let touchUnrecorded = false;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const recordTouch = () => {
        clearTimeout(settle);
        if (touchUnrecorded) {
            touchUnrecorded = false;
            useViewerStore.getState().notePointer('touch');
        }
    };
    const isTouch = (e: Event) => (e as PointerEvent).pointerType === 'touch';
    const lift = (e: Event) => isTouch(e) && touchesDown.delete((e as PointerEvent).pointerId) && !touchesDown.size;
    const listeners: [string, (e: Event) => void, boolean][] = [
        [
            'pointerdown',
            (e) => {
                const { pointerType, pointerId } = e as PointerEvent;
                if (pointerType === 'touch') {
                    clearTimeout(settle);
                    touchesDown.add(pointerId);
                    touchUnrecorded = true;
                } else {
                    useViewerStore.getState().notePointer(pointerType);
                }
            },
            true,
        ],
        [
            'pointerup',
            (e) => {
                if (lift(e)) {
                    settle = setTimeout(recordTouch, TOUCH_PRESS_SETTLE_MS);
                }
            },
            true,
        ],
        [
            'pointercancel',
            (e) => {
                if (lift(e)) {
                    recordTouch();
                }
            },
            true,
        ],
        [
            'click',
            (e) => {
                if (isTouch(e) && !touchesDown.size) {
                    recordTouch();
                }
            },
            false,
        ],
    ];
    for (const [type, listener, capture] of listeners) doc.addEventListener(type, listener, { capture });
    return () => {
        clearTimeout(settle);
        for (const [type, listener, capture] of listeners) doc.removeEventListener(type, listener, { capture });
    };
};
