import '@/index.css';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import type { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { CURRENT_ENGINE_GENERATION } from '@/features/playback/scoreAnalysisService';
import { ScoreStrip } from '@/features/playback/studio/ScoreStrip';
import { StudioBar } from '@/features/playback/studio/StudioBar';
import { studioSnapshotAt } from '@/features/playback/studio/timeline';
import { TransportBar } from '@/features/playback/TransportBar';
import { usePlayback } from '@/features/playback/usePlayback';
import type { ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { PdfProvider } from '@/features/viewer/pdf/PdfProvider';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { useViewerStore } from '@/state/store';
import type { ScoreData } from '@/types/scoreData';
import { ArrowLeftIcon } from '@/ui/icons';

import pdfUrl from '../../../services/omr-service/test/fixtures/tiny.pdf?url';

const DOC_ID = 'score-practice-fixture';
const LOOKAHEAD_TICKS = 960;

// Notes come from tiny.musicxml, which tiny.pdf was engraved from. Bar and system boxes come from tiny.omr,
// except that m. 0 starts on its C5: Audiveris read the metronome mark as an earlier note.
// m. 14 is performed twice, though the page prints no repeat sign.
const SCORE: ScoreData = {
    version: 3,
    ticksPerQuarter: 480,
    defaultBpm: 96,
    tempos: [{ tick: 0, bpm: 96, src: 'metronome' }],
    timeSignatures: [
        { tick: 0, num: 4, den: 4 },
        { tick: 6240, num: 3, den: 4 },
    ],
    totalTicks: 23520,
    systems: [
        { page: 0, y0: 0.1023, y1: 0.4615 },
        { page: 0, y0: 0.4612, y1: 0.8219 },
        { page: 1, y0: 0.0715, y1: 0.4315 },
        { page: 1, y0: 0.4315, y1: 0.7908 },
    ],
    measures: [
        { n: 0, tick: 0, dTicks: 480, page: 0, sys: 0, x0: 0.0963, x1: 0.2478, sl: [{ x: 0.1761, t: 0 }] },
        { n: 1, tick: 480, dTicks: 1920, page: 0, sys: 0, x0: 0.2478, x1: 0.5016, sl: [{ x: 0.2744, t: 0 }] },
        { n: 2, tick: 2400, dTicks: 1920, page: 0, sys: 0, x0: 0.5016, x1: 0.7558, sl: [{ x: 0.5282, t: 0 }] },
        { n: 3, tick: 4320, dTicks: 1920, page: 0, sys: 0, x0: 0.7558, x1: 0.9533, sl: [{ x: 0.7832, t: 0 }] },
        { n: 4, tick: 6240, dTicks: 1440, page: 0, sys: 1, x0: 0.0242, x1: 0.3058, sl: [{ x: 0.1023, t: 0 }] },
        { n: 5, tick: 7680, dTicks: 1440, page: 0, sys: 1, x0: 0.3058, x1: 0.554, sl: [{ x: 0.3296, t: 0 }] },
        { n: 6, tick: 9120, dTicks: 1440, page: 0, sys: 1, x0: 0.554, x1: 0.7808, sl: [{ x: 0.5774, t: 0 }] },
        { n: 7, tick: 10560, dTicks: 1440, page: 0, sys: 1, x0: 0.7808, x1: 0.975, sl: [{ x: 0.8046, t: 0 }] },
        { n: 8, tick: 12000, dTicks: 1440, page: 1, sys: 2, x0: 0.0242, x1: 0.2889, sl: [{ x: 0.0894, t: 0 }] },
        { n: 9, tick: 13440, dTicks: 1440, page: 1, sys: 2, x0: 0.2889, x1: 0.6317, sl: [{ x: 0.3215, t: 0 }] },
        { n: 10, tick: 14880, dTicks: 1440, page: 1, sys: 2, x0: 0.6317, x1: 0.975, sl: [{ x: 0.6648, t: 0 }] },
        { n: 11, tick: 16320, dTicks: 1440, page: 1, sys: 3, x0: 0.0242, x1: 0.1644, sl: [{ x: 0.0709, t: 0 }] },
        { n: 12, tick: 17760, dTicks: 1440, page: 1, sys: 3, x0: 0.1644, x1: 0.272, sl: [{ x: 0.1785, t: 0 }] },
        { n: 13, tick: 19200, dTicks: 1440, page: 1, sys: 3, x0: 0.272, x1: 0.3799, sl: [{ x: 0.2865, t: 0 }] },
        {
            n: 14,
            srcIndex: 14,
            tick: 20640,
            dTicks: 1440,
            page: 1,
            sys: 3,
            x0: 0.3799,
            x1: 0.4589,
            sl: [{ x: 0.3944, t: 0 }],
        },
        {
            n: 14,
            srcIndex: 14,
            tick: 22080,
            dTicks: 1440,
            page: 1,
            sys: 3,
            x0: 0.3799,
            x1: 0.4589,
            sl: [{ x: 0.3944, t: 0 }],
        },
    ],
    notes: [
        { t: 0, d: 432, p: 72, h: 0 },
        { t: 480, d: 864, p: 76, h: 0 },
        { t: 480, d: 864, p: 79, h: 0 },
        { t: 480, d: 1728, p: 48, h: 1 },
        { t: 1440, d: 864, p: 77, h: 0 },
        { t: 2400, d: 3456, p: 81, h: 0 },
        { t: 2400, d: 864, p: 43, h: 1 },
        { t: 3360, d: 864, p: 47, h: 1 },
        { t: 4320, d: 1728, p: 48, h: 1 },
        { t: 6240, d: 432, p: 74, h: 0 },
        { t: 6240, d: 1296, p: 41, h: 1 },
        { t: 6720, d: 432, p: 76, h: 0 },
        { t: 7200, d: 432, p: 77, h: 0 },
        { t: 7680, d: 432, p: 79, h: 0 },
        { t: 7680, d: 432, p: 45, h: 1 },
        { t: 8160, d: 216, p: 81, h: 0 },
        { t: 8160, d: 432, p: 47, h: 1 },
        { t: 8400, d: 216, p: 83, h: 0 },
        { t: 8640, d: 432, p: 84, h: 0 },
        { t: 8640, d: 432, p: 48, h: 1 },
        { t: 9120, d: 432, p: 71, h: 0 },
        { t: 9120, d: 1296, p: 43, h: 1 },
        { t: 9600, d: 432, p: 67, h: 0 },
        { t: 10080, d: 432, p: 74, h: 0 },
        { t: 10560, d: 864, p: 72, h: 0 },
        { t: 10560, d: 864, p: 36, h: 1 },
        { t: 11520, d: 432, p: 72, h: 0 },
        { t: 11520, d: 432, p: 43, h: 1 },
        { t: 12000, d: 1296, p: 72, h: 0 },
        { t: 12000, d: 1296, p: 48, h: 1 },
        { t: 13440, d: 432, p: 76, h: 0 },
        { t: 13440, d: 1296, p: 45, h: 1 },
        { t: 13920, d: 432, p: 74, h: 0 },
        { t: 14400, d: 432, p: 72, h: 0 },
        { t: 14880, d: 432, p: 74, h: 0 },
        { t: 14880, d: 1296, p: 50, h: 1 },
        { t: 15360, d: 432, p: 76, h: 0 },
        { t: 15840, d: 432, p: 77, h: 0 },
        { t: 16320, d: 864, p: 79, h: 0 },
        { t: 16320, d: 432, p: 48, h: 1 },
        { t: 16800, d: 432, p: 52, h: 1 },
        { t: 17280, d: 432, p: 76, h: 0 },
        { t: 17280, d: 432, p: 55, h: 1 },
        { t: 17760, d: 432, p: 77, h: 0 },
        { t: 17760, d: 1296, p: 43, h: 1 },
        { t: 18240, d: 432, p: 74, h: 0 },
        { t: 18720, d: 432, p: 71, h: 0 },
        { t: 19200, d: 1296, p: 72, h: 0 },
        { t: 19200, d: 432, p: 48, h: 1 },
        { t: 19680, d: 432, p: 43, h: 1 },
        { t: 20160, d: 432, p: 36, h: 1 },
        { t: 20640, d: 1296, p: 72, h: 0 },
        { t: 20640, d: 1296, p: 36, h: 1 },
        { t: 22080, d: 1296, p: 72, h: 0 },
        { t: 22080, d: 1296, p: 36, h: 1 },
    ],
    warnings: [],
};

const readyWith = (changes: Partial<ScoreData>): ScoreAnalysisState => ({
    kind: 'ready',
    score: { ...SCORE, ...changes },
    bpmDefault: SCORE.defaultBpm,
    bpmOverride: null,
    engineVersion: `audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`,
});

const STATES = new Map([
    ['meter_suspect', readyWith({ warnings: ['meter_suspect'] })],
    ['check_pickup', readyWith({ warnings: ['check_pickup'] })],
    ['missing_anchor', readyWith({ measures: SCORE.measures.map((m) => ({ ...m, page: -1, sys: -1 })) })],
]);

const analysis = STATES.get(new URLSearchParams(location.search).get('state') ?? '') ?? readyWith({});

const StudioStripHost = ({
    score,
    getEngine,
    warning,
    onDismissWarning,
    reviewApproved,
    onApproveReview,
    onClose,
}: {
    score: ScoreData;
    getEngine: () => PlaybackEngine | null;
    warning: string | null;
    onDismissWarning: () => void;
    reviewApproved: boolean;
    onApproveReview: () => void;
    onClose: () => void;
}) => {
    const loopRange = useViewerStore((s) => s.loopRange);
    const [snapshot, setSnapshot] = useState(() => studioSnapshotAt(score, 0, LOOKAHEAD_TICKS));

    useEffect(() => {
        let frame: number | null = null;
        const draw = () => {
            frame = null;
            const engine = getEngine();
            const next = studioSnapshotAt(score, engine?.getPositionTicks() ?? 0, LOOKAHEAD_TICKS, engine?.getLoop());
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
            if (event.key === 'Escape') {
                onClose();
            }
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [onClose]);

    return (
        <section aria-label="Studio strip host" className="absolute inset-0 z-10 flex flex-col bg-paper text-ink">
            <header className="flex flex-none items-center border-b border-hairline px-2">
                <button
                    type="button"
                    onClick={onClose}
                    className="flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium hover:bg-ink/5"
                >
                    <ArrowLeftIcon size={16} />
                    Back to score
                </button>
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

export const Fixture = () => {
    const [pdf, setPdf] = useState<ArrayBuffer | null>(null);
    const [stripOpen, setStripOpen] = useState(false);
    const [reviewApproved, setReviewApproved] = useState(false);
    const studioButtonRef = useRef<HTMLButtonElement | null>(null);
    const wasOpenRef = useRef(false);
    const { playbackFeature, getEngine, warning, dismissWarning } = usePlayback(DOC_ID, analysis);

    useEffect(() => {
        void fetch(pdfUrl)
            .then((response) => response.arrayBuffer())
            .then(setPdf);
    }, []);

    useLayoutEffect(() => {
        if (wasOpenRef.current && !stripOpen) {
            studioButtonRef.current?.focus();
        }
        wasOpenRef.current = stripOpen;
    }, [stripOpen]);

    const closeStrip = useCallback(() => {
        setStripOpen(false);
    }, []);

    const approveReview = useCallback(() => {
        setReviewApproved(true);
    }, []);

    return (
        <main className="fixed inset-0 flex flex-col">
            <div className="relative min-h-0 flex-1">
                {pdf ? (
                    <PdfProvider data={pdf}>
                        <section aria-label="Score" inert={stripOpen} className="absolute inset-0">
                            <PdfViewport docId={DOC_ID} readOnly playback={stripOpen ? undefined : playbackFeature} />
                        </section>
                        {stripOpen && playbackFeature?.score ? (
                            <StudioStripHost
                                score={playbackFeature.score}
                                getEngine={getEngine}
                                warning={warning}
                                onDismissWarning={dismissWarning}
                                reviewApproved={reviewApproved}
                                onApproveReview={approveReview}
                                onClose={closeStrip}
                            />
                        ) : null}
                    </PdfProvider>
                ) : null}
            </div>
            {stripOpen ? null : (
                <TransportBar
                    state={analysis}
                    role="owner"
                    onGenerate={() => undefined}
                    getEngine={getEngine}
                    pageCount={2}
                    warning={warning}
                    onDismissWarning={dismissWarning}
                    reviewApproved={reviewApproved}
                    onApproveReview={approveReview}
                    onOpenStudio={() => setStripOpen(true)}
                    studioButtonRef={studioButtonRef}
                />
            )}
        </main>
    );
};

createRoot(document.getElementById('root')!).render(<Fixture />);
