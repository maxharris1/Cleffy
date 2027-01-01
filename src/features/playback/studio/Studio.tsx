import { useEffect, useState } from 'react';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { ScoreStrip } from '@/features/playback/studio/ScoreStrip';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';
import { ArrowLeftIcon } from '@/ui/icons';

export interface StudioProps {
    readonly score: ScoreData;
    readonly title: string;
    readonly getEngine: () => PlaybackEngine | null;
    readonly onClose: () => void;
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
    warning,
    onDismissWarning,
    reviewApproved,
    onApproveReview,
}: StudioProps) => {
    const loopRange = useViewerStore((s) => s.loopRange);
    const [snapshot, setSnapshot] = useState(() => engineSnapshot(score, getEngine()));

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
                onClose();
            }
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [onClose]);

    return (
        <section
            aria-label="Studio"
            data-ui-overlay
            className="fixed inset-0 z-50 flex flex-col bg-paper pl-[var(--safe-left)] pr-[var(--safe-right)] text-ink"
        >
            <header className="flex flex-none items-center gap-2 border-b border-hairline px-2 pt-[var(--safe-top)]">
                <button
                    type="button"
                    onClick={onClose}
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
                loopRange={loopRange}
                onSeek={(tick) => getEngine()?.seek(tick)}
                className="m-3 min-h-0 flex-1"
            />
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
