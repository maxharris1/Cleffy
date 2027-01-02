import '@/index.css';

import { PDFDocument } from 'pdf-lib';
import { lazy, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { CURRENT_ENGINE_GENERATION } from '@/features/playback/scoreAnalysisService';
import { setLocalPiano } from '@/features/playback/studio/localPiano';
import { Studio, type StudioGuideRenderer } from '@/features/playback/studio/Studio';
import { TransportBar } from '@/features/playback/TransportBar';
import { usePlayback } from '@/features/playback/usePlayback';
import type { ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { PdfProvider } from '@/features/viewer/pdf/PdfProvider';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import type { ScoreData } from '@/types/scoreData';

import pdfUrl from '../../../services/omr-service/test/fixtures/tiny.pdf?url';

const DOC_ID = 'score-practice-fixture';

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

const FIVE_LINES = [
    { page: 0, y0: 0.015, y1: 0.12 },
    { page: 0, y0: 0.235, y1: 0.29 },
    { page: 0, y0: 0.302, y1: 0.352 },
    { page: 0, y0: 0.422, y1: 0.55 },
    { page: 0, y0: 0.697, y1: 0.914 },
];

const FIVE_LINES_PERFORMED = [0, 1, 2, 3, 4, 1, 2, 3, 4];

const FIVE_LINES_SCORE: Partial<ScoreData> = {
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    totalTicks: FIVE_LINES_PERFORMED.length * 1920,
    systems: FIVE_LINES,
    measures: FIVE_LINES_PERFORMED.map((line, i) => ({
        n: line + 1,
        srcIndex: line,
        tick: i * 1920,
        dTicks: 1920,
        page: 0,
        sys: line,
        x0: 0.1,
        x1: 0.9,
        sl: [{ x: 0.15, t: 0 }],
    })),
    notes: FIVE_LINES_PERFORMED.map((line, i) => ({ t: i * 1920, d: 1728, p: 60 + line, h: 0 })),
};

const engraveFiveLines = async () => {
    const pdf = await PDFDocument.create();
    const width = 600;
    const height = 800;
    const sheet = pdf.addPage([width, height]);
    for (const { y0, y1 } of FIVE_LINES) {
        const tall = (y1 - y0) * height;
        const bottom = (1 - y1) * height;
        for (const x of [0.1, 0.9]) {
            sheet.drawRectangle({ x: x * width - 2, y: bottom, width: 4, height: tall });
        }
        for (const staffLine of [0.1, 0.3, 0.5, 0.7, 0.9]) {
            sheet.drawRectangle({ x: 0.1 * width, y: bottom + staffLine * tall, width: 0.8 * width, height: 1 });
        }
    }
    return (await pdf.save()).slice().buffer;
};

const fetchTinyPdf = async () => (await fetch(pdfUrl)).arrayBuffer();

const readyWith = (changes: Partial<ScoreData>): ScoreAnalysisState => {
    const score = { ...SCORE, ...changes };
    return {
        kind: 'ready',
        score,
        bpmDefault: score.defaultBpm,
        bpmOverride: null,
        engineVersion: `audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`,
    };
};

const LONG_BAR_EXTRA_TICKS = 480;
const LONG_BAR_INDEX = 2;
const LONG_BAR_SHIFT_FROM = SCORE.measures[LONG_BAR_INDEX + 1]!.tick;

const LONG_BAR_SCORE: Partial<ScoreData> = {
    timeSignatures: SCORE.timeSignatures.map((sig) =>
        sig.tick >= LONG_BAR_SHIFT_FROM ? { ...sig, tick: sig.tick + LONG_BAR_EXTRA_TICKS } : sig,
    ),
    totalTicks: SCORE.totalTicks + LONG_BAR_EXTRA_TICKS,
    measures: SCORE.measures.map((measure, i) =>
        i === LONG_BAR_INDEX
            ? { ...measure, dTicks: measure.dTicks + LONG_BAR_EXTRA_TICKS }
            : i > LONG_BAR_INDEX
              ? { ...measure, tick: measure.tick + LONG_BAR_EXTRA_TICKS }
              : measure,
    ),
    notes: SCORE.notes.map((note) =>
        note.t >= LONG_BAR_SHIFT_FROM ? { ...note, t: note.t + LONG_BAR_EXTRA_TICKS } : note,
    ),
    warnings: ['measure_overfull'],
};

const CUMULATIVE_BARS = [
    { tick: 0, dTicks: 2080 },
    { tick: 2080, dTicks: 2080 },
    { tick: 4160, dTicks: 2080 },
    { tick: 6240, dTicks: 1920 },
    { tick: 8160, dTicks: 1920 },
    { tick: 10080, dTicks: 1920 },
];

const CUMULATIVE_BARS_SCORE: Partial<ScoreData> = {
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    totalTicks: 12000,
    measures: SCORE.measures.slice(1, 7).map((measure, i) => ({ ...measure, ...CUMULATIVE_BARS[i]! })),
    notes: CUMULATIVE_BARS.map(({ tick }) => ({ t: tick, d: 1728, p: 72, h: 0 })),
    warnings: ['measure_overfull'],
};

const STATES = new Map([
    ['meter_suspect', readyWith({ warnings: ['meter_suspect'] })],
    ['check_pickup', readyWith({ warnings: ['check_pickup'] })],
    ['missing_duration', readyWith({ warnings: ['missing_duration'] })],
    ['uncertain_timed_note', readyWith({ warnings: ['uncertain_timed_note'] })],
    ['dropped_pitch', readyWith({ warnings: ['dropped_pitch'] })],
    ['tie_stop', readyWith({ warnings: ['check_tie_stop'] })],
    ['long_bar', readyWith(LONG_BAR_SCORE)],
    ['cumulative_bars', readyWith(CUMULATIVE_BARS_SCORE)],
    ['missing_anchor', readyWith({ measures: SCORE.measures.map((m) => ({ ...m, page: -1, sys: -1 })) })],
    ['five_lines', readyWith(FIVE_LINES_SCORE)],
    ['missing_tempo', readyWith({ defaultBpm: null, tempos: undefined })],
]);

const GUIDES = new Map<string, StudioGuideRenderer>([
    ['guide_pending', lazy(() => new Promise<never>(() => undefined))],
    ['guide_error', lazy(() => Promise.reject(new Error('Synthetic guide failed to load')))],
]);

const SyntheticPiano: StudioGuideRenderer = ({ snapshot }) => (
    <div
        role="region"
        aria-label="Piano study"
        className="rounded-lg border border-hairline px-2 py-1.5 text-sm tabular-nums"
    >
        Tick {Math.round(snapshot.tick)}
    </div>
);

const stateName = new URLSearchParams(location.search).get('state') ?? '';
const analysis = STATES.get(stateName) ?? readyWith({});
if (stateName === 'piano') setLocalPiano(SyntheticPiano);
const loadPdf = stateName === 'five_lines' ? engraveFiveLines : fetchTinyPdf;

export const Fixture = () => {
    const [pdf, setPdf] = useState<ArrayBuffer | null>(null);
    const [stripOpen, setStripOpen] = useState(false);
    const [reviewApproved, setReviewApproved] = useState(false);
    const studioButtonRef = useRef<HTMLButtonElement | null>(null);
    const { playbackFeature, getEngine, warning, dismissWarning } = usePlayback(DOC_ID, analysis);

    useEffect(() => {
        void loadPdf().then(setPdf);
    }, []);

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
                            <Studio
                                score={playbackFeature.score}
                                title="Practice study"
                                getEngine={getEngine}
                                guide={GUIDES.get(stateName)}
                                warning={warning}
                                onDismissWarning={dismissWarning}
                                reviewApproved={reviewApproved}
                                onApproveReview={approveReview}
                                returnFocusTo={studioButtonRef}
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
