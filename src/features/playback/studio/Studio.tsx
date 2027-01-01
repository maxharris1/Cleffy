import { useCallback, useEffect, useEffectEvent, useRef, useState, type ComponentType, type RefObject } from 'react';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { ScoreStrip } from '@/features/playback/studio/ScoreStrip';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import { studioSnapshotAt, type StudioSnapshot } from '@/features/playback/studio/timeline';
import { prefersReducedMotion } from '@/lib/motion';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';
import { ArrowLeftIcon } from '@/ui/icons';

export interface StudioGuideProps {
    readonly snapshot: StudioSnapshot;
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

const engineSnapshot = (score: ScoreData, engine: PlaybackEngine | null) =>
    studioSnapshotAt(
        score,
        engine?.getPositionTicks() ?? 0,
        score.ticksPerQuarter * LOOKAHEAD_QUARTERS,
        engine?.getLoop(),
    );

export const Studio = ({
    score,
    title,
    getEngine,
    onClose,
    guide: Guide,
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
            frame ??= requestAnimationFrame(draw);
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
            {Guide && (
                <div className="flex-none px-3" data-studio-guide>
                    <Guide snapshot={snapshot} muteRH={muteRH} muteLH={muteLH} reducedMotion={reducedMotion} />
                </div>
            )}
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
