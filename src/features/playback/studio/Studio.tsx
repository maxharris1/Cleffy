import {
    Component,
    Suspense,
    useCallback,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
    type ComponentType,
    type ReactNode,
    type RefObject,
} from 'react';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { getLocalPiano } from '@/features/playback/studio/localPiano';
import { ScoreStrip } from '@/features/playback/studio/ScoreStrip';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import {
    studioPitchRange,
    studioSnapshotAt,
    type StudioKeyEvent,
    type StudioPitchRange,
    type StudioSnapshot,
} from '@/features/playback/studio/timeline';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { useViewerStore, type PlaybackStatus } from '@/state/store';
import { HAND_LH, HAND_RH, type ScoreData } from '@/types/scoreData';
import { ArrowLeftIcon } from '@/ui/icons';

interface StudioFrame {
    readonly snapshot: StudioSnapshot;
    /** Elapsed score time at `bpm`. Keeps counting through a fermata, where `snapshot.tick` stands still. */
    readonly elapsedSeconds: number;
    /** Practice BPM that `elapsedSeconds` is measured at. */
    readonly bpm: number;
}

/** The frame's three values describe the same instant. */
export interface StudioGuideProps extends StudioFrame {
    readonly pitchRange: StudioPitchRange | null;
    readonly muteRH: boolean;
    readonly muteLH: boolean;
    readonly reducedMotion: boolean;
}

export type StudioGuideRenderer = ComponentType<StudioGuideProps>;

export interface StudioProps {
    readonly score: ScoreData;
    readonly title: string;
    readonly getEngine: () => PlaybackEngine | null;
    readonly onClose: () => void;
    readonly guide?: StudioGuideRenderer;
    /** Development only. Omit it to use the installed piano; pass null to offer none. */
    readonly piano?: StudioGuideRenderer | null;
    readonly returnFocusTo?: RefObject<HTMLElement | null>;
    readonly warning?: string | null;
    readonly onDismissWarning?: () => void;
    readonly reviewApproved?: boolean;
    readonly onApproveReview?: () => void;
}

type PianoMode = 'hands' | 'queued' | 'piano';

interface PianoChoice {
    readonly mode: PianoMode;
    readonly score: ScoreData;
    readonly piano: StudioGuideRenderer | null;
}

const isBusy = (status: PlaybackStatus) => status === 'playing' || status === 'counting' || status === 'loading';

const LOOKAHEAD_QUARTERS = 4;
const MAX_UPCOMING = 4;
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const pitchName = (pitch: number) => `${PITCH_NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`;

const activePitches = (events: readonly StudioKeyEvent[]) =>
    [...new Set(events.map((event) => event.pitch))].sort((a, b) => a - b);

const upcomingPitches = (events: readonly StudioKeyEvent[]) =>
    [...events]
        .sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch)
        .filter((event, i, sorted) => {
            const previous = sorted[i - 1];
            return event.startTick !== previous?.startTick || event.pitch !== previous.pitch;
        })
        .slice(0, MAX_UPCOMING)
        .map((event) => event.pitch);

const HandReadout = ({
    name,
    hand,
    muted,
    snapshot,
}: {
    name: string;
    hand: StudioKeyEvent['hand'];
    muted: boolean;
    snapshot: StudioSnapshot;
}) => {
    const inHand = (event: StudioKeyEvent) => event.hand === hand;
    const rows = [
        { term: 'Now', pitches: activePitches(snapshot.active.filter(inHand)), tone: 'font-semibold text-ink' },
        { term: 'Next', pitches: upcomingPitches(snapshot.upcoming.filter(inHand)), tone: 'text-ink-soft' },
    ];
    return (
        <div
            role="group"
            aria-label={`${name} guide`}
            data-muted={muted}
            className="min-w-0 rounded-lg border border-hairline bg-paper-deep/60 px-2 py-1.5"
        >
            <div className="flex h-5 items-center justify-between gap-2 text-xs font-medium text-ink-soft">
                <span>{name}</span>
                {muted ? <span className="rounded-full bg-accent-soft px-2 text-accent">Muted</span> : null}
            </div>
            <dl className="text-xs tabular-nums [word-spacing:0.25em] sm:text-sm">
                {rows.map(({ term, pitches, tone }) => (
                    <div key={term} className="flex gap-2">
                        <dt className="w-7 flex-none text-ink-muted sm:w-8">{term}</dt>
                        <dd className={`min-w-0 truncate ${tone}`}>{pitches.map(pitchName).join(' ') || '—'}</dd>
                    </div>
                ))}
            </dl>
        </div>
    );
};

export const PitchHandReadout: StudioGuideRenderer = ({ snapshot, muteRH, muteLH }) => (
    <div role="region" aria-label="Pitch and hand guide" className="grid grid-cols-2 gap-2">
        <HandReadout name="Left hand" hand={HAND_LH} muted={muteLH} snapshot={snapshot} />
        <HandReadout name="Right hand" hand={HAND_RH} muted={muteRH} snapshot={snapshot} />
    </div>
);

interface GuideBoundaryProps {
    readonly guide: StudioGuideRenderer;
    readonly fallback: ReactNode;
    readonly onError?: () => void;
    readonly children: ReactNode;
}

interface GuideBoundaryState {
    readonly guide: StudioGuideRenderer;
    readonly failed: boolean;
}

class GuideBoundary extends Component<GuideBoundaryProps, GuideBoundaryState> {
    state: GuideBoundaryState = { guide: this.props.guide, failed: false };

    static getDerivedStateFromError(): Partial<GuideBoundaryState> {
        return { failed: true };
    }

    static getDerivedStateFromProps(
        { guide }: GuideBoundaryProps,
        state: GuideBoundaryState,
    ): GuideBoundaryState | null {
        return guide === state.guide ? null : { guide, failed: false };
    }

    componentDidCatch(): void {
        this.props.onError?.();
    }

    render(): ReactNode {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

/** Suspense commits this with its siblings, so it reports when a lazy guide is really on screen. */
const OnMount = ({ onMount }: { onMount: () => void }) => {
    const report = useEffectEvent(onMount);
    useLayoutEffect(() => report(), []);
    return null;
};

const engineFrame = (score: ScoreData, engine: PlaybackEngine | null): StudioFrame => {
    const { tick, seconds, bpm } = engine?.getPosition() ?? {
        tick: 0,
        seconds: 0,
        bpm: useViewerStore.getState().bpm,
    };
    return {
        snapshot: studioSnapshotAt(
            score,
            tick,
            score.ticksPerQuarter * LOOKAHEAD_QUARTERS,
            engine?.getLoop(),
            engine?.getAudibleFromTick(),
        ),
        elapsedSeconds: seconds,
        bpm,
    };
};

export const Studio = ({
    score,
    title,
    getEngine,
    onClose,
    guide,
    piano,
    returnFocusTo,
    warning,
    onDismissWarning,
    reviewApproved,
    onApproveReview,
}: StudioProps) => {
    const loopRange = useViewerStore((s) => s.loopRange);
    const muteRH = useViewerStore((s) => s.muteRH);
    const muteLH = useViewerStore((s) => s.muteLH);
    const busy = useViewerStore((s) => isBusy(s.playbackStatus));
    const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
    const [installedPiano] = useState(getLocalPiano);
    const offeredPiano = piano === undefined ? installedPiano : piano;
    const localPiano = !import.meta.env.DEV || guide || reducedMotion ? null : offeredPiano;
    const [pianoChoice, setPianoChoice] = useState<PianoChoice>({ mode: 'hands', score, piano: localPiano });
    if (pianoChoice.score !== score || pianoChoice.piano !== localPiano) {
        setPianoChoice({ mode: 'hands', score, piano: localPiano });
    }
    const pianoMode = pianoChoice.mode;
    const setPianoMode = (mode: PianoMode) => setPianoChoice((choice) => ({ ...choice, mode }));
    const waitingForPause = pianoMode === 'queued' && busy;
    const openPiano = pianoMode === 'hands' || waitingForPause ? null : localPiano;
    const Guide = guide ?? openPiano ?? PitchHandReadout;
    const [sample, setSample] = useState(() => ({ score, frame: engineFrame(score, getEngine()) }));
    const replaced = sample.score !== score;
    if (replaced) {
        setSample({ score, frame: engineFrame(score, null) });
    }
    const [sampledBusy, setSampledBusy] = useState(busy);
    if (busy !== sampledBusy) {
        setSampledBusy(busy);
        if (!busy && !replaced) {
            setSample({ score, frame: engineFrame(score, getEngine()) });
        }
    }
    const { snapshot } = sample.frame;
    const pageStatic = snapshot.performedIndex >= 0 && snapshot.pageAnchor === null;
    const guideProps: StudioGuideProps = {
        ...sample.frame,
        pitchRange: studioPitchRange(score),
        muteRH,
        muteLH,
        reducedMotion,
    };
    const readout = <PitchHandReadout {...guideProps} />;
    const backRef = useRef<HTMLButtonElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    const closing = useRef(false);

    const togglePiano = () => setPianoMode(pianoMode === 'hands' ? 'queued' : 'hands');

    const close = useCallback(() => {
        closing.current = true;
        onClose();
    }, [onClose]);

    const restoreFocus = useEffectEvent(() => {
        if (!closing.current) return;
        const trigger = returnFocusTo?.current;
        const target = trigger?.isConnected ? trigger : previousFocus.current;
        if (target?.isConnected) target.focus();
    });

    useEffect(() => {
        if (document.activeElement instanceof HTMLElement) {
            previousFocus.current ??= document.activeElement;
        }
        backRef.current?.focus();
        return () => restoreFocus();
    }, []);

    const measuredScore = useRef(score);
    useLayoutEffect(() => {
        if (measuredScore.current !== score) {
            measuredScore.current = score;
            useViewerStore.getState().setCurrentMeasureIndex(null);
        }
    }, [score]);

    useEffect(() => {
        let frame: number | null = null;
        let disposed = false;
        const draw = () => {
            frame = null;
            const next = engineFrame(score, getEngine());
            setSample({ score, frame: next });
            const { currentMeasureIndex, playbackStatus, setCurrentMeasureIndex } = useViewerStore.getState();
            const { performedIndex } = next.snapshot;
            const measureIndex = performedIndex >= 0 ? performedIndex : null;
            if (measureIndex !== currentMeasureIndex) {
                setCurrentMeasureIndex(measureIndex);
            }
            if (isBusy(playbackStatus)) {
                wake();
            }
        };
        const wake = () => {
            if (!disposed) {
                frame ??= requestAnimationFrame(draw);
            }
        };
        wake();
        const unsubscribe = useViewerStore.subscribe((state, prev) => {
            if (
                state.playbackStatus !== prev.playbackStatus ||
                state.playheadEpoch !== prev.playheadEpoch ||
                state.loopRange !== prev.loopRange ||
                state.bpm !== prev.bpm
            ) {
                wake();
            }
        });
        return () => {
            disposed = true;
            unsubscribe();
            if (frame !== null) {
                cancelAnimationFrame(frame);
            }
        };
    }, [score, getEngine]);

    useEffect(() => {
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
                close();
            }
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [close]);

    return (
        <section
            aria-label="Studio"
            data-ui-overlay
            className="fixed inset-0 z-50 flex flex-col bg-paper pl-[var(--safe-left)] pr-[var(--safe-right)] text-ink"
        >
            <header className="flex flex-none items-center gap-2 border-b border-hairline px-2 pt-[var(--safe-top)]">
                <button
                    ref={backRef}
                    type="button"
                    onClick={close}
                    className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-2 text-sm font-medium transition-colors hover:bg-ink/5 motion-reduce:transition-none"
                >
                    <ArrowLeftIcon size={16} />
                    Back to score
                </button>
                <h1 className="min-w-0 flex-1 truncate font-display text-lg font-semibold">{title}</h1>
                <p
                    role="status"
                    aria-live="polite"
                    className="text-xs font-medium leading-4 text-amber-700 empty:-ml-2"
                >
                    {pageStatic ? (
                        <>
                            Static page<span className="sr-only">. The page cannot follow playback here.</span>
                        </>
                    ) : null}
                </p>
                {localPiano ? (
                    <>
                        <button
                            type="button"
                            aria-label="Piano"
                            aria-pressed={pianoMode !== 'hands'}
                            onClick={togglePiano}
                            className={`flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2 text-sm font-medium leading-tight transition-colors motion-reduce:transition-none ${
                                pianoMode === 'hands' ? 'hover:bg-ink/5' : 'bg-accent-soft text-accent'
                            }`}
                        >
                            {waitingForPause ? 'Piano on pause' : 'Piano'}
                        </button>
                        <span role="status" aria-live="polite" className="sr-only">
                            {waitingForPause
                                ? 'Piano will open when playback pauses. Press Piano again to cancel.'
                                : ''}
                        </span>
                    </>
                ) : null}
            </header>
            <ScoreStrip
                score={score}
                snapshot={snapshot}
                reducedMotion={reducedMotion}
                loopRange={loopRange}
                onSeek={(tick) => getEngine()?.seek(tick)}
                className="m-3 min-h-0 flex-1"
            />
            <div className="flex-none px-3 pb-2" data-studio-guide>
                <GuideBoundary guide={Guide} fallback={readout} onError={() => setPianoMode('hands')}>
                    <Suspense fallback={readout}>
                        <Guide {...guideProps} />
                        {openPiano ? <OnMount onMount={() => setPianoMode('piano')} /> : null}
                    </Suspense>
                </GuideBoundary>
            </div>
            <StudioBar
                score={score}
                tick={snapshot.tick}
                getEngine={getEngine}
                warning={warning}
                onDismissWarning={onDismissWarning}
                reviewApproved={reviewApproved}
                onApproveReview={onApproveReview}
            />
        </section>
    );
};
