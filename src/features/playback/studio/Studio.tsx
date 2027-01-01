import {
    Component,
    Suspense,
    useCallback,
    useEffect,
    useEffectEvent,
    useRef,
    useState,
    type ComponentType,
    type ReactNode,
    type RefObject,
} from 'react';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { ScoreStrip } from '@/features/playback/studio/ScoreStrip';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import {
    studioPitchRange,
    studioSnapshotAt,
    type StudioKeyEvent,
    type StudioPitchRange,
    type StudioSnapshot,
} from '@/features/playback/studio/timeline';
import { prefersReducedMotion } from '@/lib/motion';
import { useViewerStore } from '@/state/store';
import { HAND_LH, HAND_RH, type ScoreData } from '@/types/scoreData';
import { ArrowLeftIcon } from '@/ui/icons';

export interface StudioGuideProps {
    readonly snapshot: StudioSnapshot;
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
    readonly returnFocusTo?: RefObject<HTMLElement | null>;
    readonly warning?: string | null;
    readonly onDismissWarning?: () => void;
    readonly reviewApproved?: boolean;
    readonly onApproveReview?: () => void;
}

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

    render(): ReactNode {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

const engineSnapshot = (score: ScoreData, engine: PlaybackEngine | null) =>
    studioSnapshotAt(
        score,
        engine?.getPositionTicks() ?? 0,
        score.ticksPerQuarter * LOOKAHEAD_QUARTERS,
        engine?.getLoop(),
        engine?.getAudibleFromTick(),
    );

export const Studio = ({
    score,
    title,
    getEngine,
    onClose,
    guide: Guide = PitchHandReadout,
    returnFocusTo,
    warning,
    onDismissWarning,
    reviewApproved,
    onApproveReview,
}: StudioProps) => {
    const loopRange = useViewerStore((s) => s.loopRange);
    const muteRH = useViewerStore((s) => s.muteRH);
    const muteLH = useViewerStore((s) => s.muteLH);
    const reducedMotion = prefersReducedMotion();
    const [snapshot, setSnapshot] = useState(() => engineSnapshot(score, getEngine()));
    const guideProps: StudioGuideProps = {
        snapshot,
        pitchRange: studioPitchRange(score),
        muteRH,
        muteLH,
        reducedMotion,
    };
    const readout = <PitchHandReadout {...guideProps} />;
    const backRef = useRef<HTMLButtonElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    const closing = useRef(false);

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

    useEffect(() => {
        let frame: number | null = null;
        let disposed = false;
        const draw = () => {
            frame = null;
            const next = engineSnapshot(score, getEngine());
            setSnapshot(next);
            const { currentMeasureIndex, playbackStatus, setCurrentMeasureIndex } = useViewerStore.getState();
            const measureIndex = next.performedIndex >= 0 ? next.performedIndex : null;
            if (measureIndex !== currentMeasureIndex) {
                setCurrentMeasureIndex(measureIndex);
            }
            if (playbackStatus === 'playing' || playbackStatus === 'counting' || playbackStatus === 'loading') {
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
                state.loopRange !== prev.loopRange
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
                <GuideBoundary guide={Guide} fallback={readout}>
                    <Suspense fallback={readout}>
                        <Guide {...guideProps} />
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
