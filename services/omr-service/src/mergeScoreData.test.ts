import { describe, expect, it } from 'vitest';

import {
    firstReturnWithoutOpening,
    mergeScoreDataParts,
    seamIsUnsafe,
    splitSheetRanges,
    splitSheetRangesOverlapping,
} from './mergeScoreData.js';
import type { MovementTempoFacts, ScoreDataPart } from './mergeScoreData.js';
import { SCORE_DATA_VERSION, TICKS_PER_QUARTER } from './scoreData.js';
import type { ScoreData } from './scoreData.js';
import type { TempoBar } from './timeline.js';

const basePart = (overrides: Partial<ScoreData>): ScoreData => ({
    version: SCORE_DATA_VERSION,
    ticksPerQuarter: TICKS_PER_QUARTER,
    defaultBpm: 120,
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    totalTicks: 1920,
    notes: [{ t: 0, d: 480, p: 60, h: 0 }],
    measures: [{ n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1 }],
    systems: [{ page: 0, y0: 0.1, y1: 0.4 }],
    warnings: [],
    ...overrides,
});

const tempoBar = (...marks: TempoBar['marks']): TempoBar => ({
    opensMovement: false,
    dTicks: 1920,
    sig: { num: 4, den: 4 },
    marks,
});

describe('splitSheetRanges', () => {
    it('splits evenly across N shards', () => {
        expect(splitSheetRanges(4, 2)).toEqual([
            { from: 1, to: 2 },
            { from: 3, to: 4 },
        ]);
        expect(splitSheetRanges(5, 2)).toEqual([
            { from: 1, to: 3 },
            { from: 4, to: 5 },
        ]);
    });
});

describe('splitSheetRangesOverlapping', () => {
    it('shares one page at the cut for n=2', () => {
        expect(splitSheetRangesOverlapping(5, 2, 1)).toEqual([
            { from: 1, to: 3 },
            { from: 3, to: 5 },
        ]);
        expect(splitSheetRangesOverlapping(4, 2, 1)).toEqual([
            { from: 1, to: 2 },
            { from: 2, to: 4 },
        ]);
    });
});

describe('mergeScoreDataParts', () => {
    it('offsets ticks and remaps pages across sheet ranges', () => {
        const a = basePart({});
        const b = basePart({
            notes: [{ t: 0, d: 480, p: 62, h: 0 }],
            measures: [{ n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1 }],
            systems: [{ page: 0, y0: 0.2, y1: 0.5 }],
            timeSignatures: [],
        });
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: a, sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: b, sheets: { from: 3, to: 4 } },
        ]);
        expect(merged.totalTicks).toBe(3840);
        expect(merged.notes.map((n) => n.t)).toEqual([0, 1920]);
        expect(merged.measures.map((m) => m.n)).toEqual([1, 2]);
        expect(merged.measures.every((m) => !('srcIndex' in m))).toBe(true);
        expect(merged.measures.map((m) => m.tick)).toEqual([0, 1920]);
        expect(merged.measures.map((m) => m.page)).toEqual([0, 2]);
        expect(merged.systems.map((s) => s.page)).toEqual([0, 2]);
        expect(merged.timeSignatures[0]).toEqual({ tick: 0, num: 4, den: 4 });
        expect(merged.warnings).toContain('merged_inherited_time_signature');
    });

    const withSources = (...sources: (number | undefined)[]) =>
        basePart({
            totalTicks: sources.length * 1920,
            measures: sources.map((srcIndex, i) => ({
                n: i + 1,
                tick: i * 1920,
                dTicks: 1920,
                page: 0,
                sys: 0,
                x0: 0,
                x1: 1,
                ...(srcIndex === undefined ? {} : { srcIndex }),
            })),
        });

    it('preserves printed order and repeat identities in disjoint ranges', () => {
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: withSources(0, 1, 0, 1), sheets: { from: 1, to: 1 } },
            { pages: 'shard', score: withSources(10, 2, 10), sheets: { from: 2, to: 2 } },
        ]);
        expect(merged.measures.map((m) => m.srcIndex)).toEqual([0, 1, 0, 1, 3, 2, 3]);
    });

    it('offsets tempos and holds in disjoint ranges', () => {
        const timed = basePart({ holds: [{ tick: 480, beats: 1 }] });
        timed.measures[0]!.srcIndex = 0;
        const marked = (bpm: number) => [tempoBar({ rel: 0, kind: 'abs', bpm, src: 'metronome' })];
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: timed, sheets: { from: 1, to: 1 }, tempoBars: marked(96) },
            { pages: 'shard', score: timed, sheets: { from: 2, to: 2 }, tempoBars: marked(72) },
        ]);
        expect(merged.defaultBpm).toBe(96);
        expect(merged.tempos).toEqual([
            { tick: 0, bpm: 96, src: 'metronome' },
            { tick: 1920, bpm: 72, src: 'metronome' },
        ]);
        expect(merged.holds).toEqual([
            { tick: 480, beats: 1 },
            { tick: 2400, beats: 1 },
        ]);
    });

    it('reserves array positions for legacy bars between indexed bars', () => {
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: basePart({}), sheets: { from: 1, to: 1 } },
            { pages: 'shard', score: withSources(0, undefined, 1), sheets: { from: 2, to: 2 } },
            { pages: 'shard', score: basePart({}), sheets: { from: 3, to: 3 } },
            { pages: 'shard', score: withSources(0), sheets: { from: 4, to: 4 } },
        ]);
        expect(merged.measures.map((m) => m.srcIndex)).toEqual([undefined, 1, undefined, 3, undefined, 5]);
    });

    it('keeps a shard-local gap when the shared sheet is blank', () => {
        const later = basePart({
            systems: [{ page: 1, y0: 0.2, y1: 0.4 }],
            measures: [{ n: 1, srcIndex: 0, tick: 0, dTicks: 1920, page: 1, sys: 0, x0: 0, x1: 1 }],
        });
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: withSources(0), sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: later, sheets: { from: 2, to: 3 } },
        ]);
        expect(merged.measures.map((m) => m.srcIndex)).toEqual([0, 1]);
        expect(merged.systems.map((s) => s.page)).toEqual([0, 2]);
        expect(merged.measures.map((m) => m.page)).toEqual([0, 2]);
        expect(merged.notes.map((n) => n.t)).toEqual([0, 1920]);
    });

    it('drops overlap page from the later part and inherits meter', () => {
        const a = basePart({
            timeSignatures: [{ tick: 0, num: 3, den: 4 }],
            totalTicks: 3840,
            notes: [
                { t: 0, d: 480, p: 60, h: 0 },
                { t: 1920, d: 480, p: 61, h: 0 },
            ],
            measures: [
                { n: 1, srcIndex: 0, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1 },
                { n: 2, srcIndex: 1, tick: 1920, dTicks: 1920, page: 1, sys: 1, x0: 0, x1: 1 },
            ],
            systems: [
                { page: 0, y0: 0.1, y1: 0.3 },
                { page: 1, y0: 0.1, y1: 0.3 },
            ],
        });
        const b = basePart({
            timeSignatures: [],
            totalTicks: 3840,
            notes: [
                { t: 0, d: 480, p: 61, h: 0 },
                { t: 1920, d: 480, p: 62, h: 0 },
            ],
            measures: [
                { n: 1, srcIndex: 0, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1 },
                { n: 2, srcIndex: 1, tick: 1920, dTicks: 1920, page: 1, sys: 1, x0: 0, x1: 1 },
            ],
            systems: [
                { page: 0, y0: 0.2, y1: 0.4 },
                { page: 1, y0: 0.2, y1: 0.4 },
            ],
        });
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: a, sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: b, sheets: { from: 2, to: 3 } },
        ]);
        expect(merged.warnings).toContain('merged_dropped_overlap_page');
        expect(merged.warnings).toContain('merged_inherited_time_signature');
        expect(merged.measures.map((m) => m.page)).toEqual([0, 1, 2]);
        expect(merged.measures.map((m) => m.srcIndex)).toEqual([0, 1, 2]);
        expect(merged.notes.map((n) => n.p)).toEqual([60, 61, 62]);
        expect(merged.notes.map((n) => n.t)).toEqual([0, 1920, 3840]);
        expect(merged.totalTicks).toBe(5760);
        expect(merged.timeSignatures.some((s) => s.num === 3 && s.den === 4)).toBe(true);
    });

    it('reindexes both retained systems and leaves unanchored measures alone', () => {
        const earlier = basePart({
            systems: [{ page: 1, y0: 0.1, y1: 0.3 }],
            measures: [{ n: 1, tick: 0, dTicks: 1920, page: 1, sys: 0, x0: 0, x1: 1 }],
        });
        const later = basePart({
            systems: [
                { page: 0, y0: 0.1, y1: 0.3 },
                { page: 1, y0: 0.1, y1: 0.3 },
                { page: 1, y0: 0.5, y1: 0.7 },
            ],
            measures: [
                { n: 1, tick: 0, dTicks: 480, page: 0, sys: 0, x0: 0, x1: 1 },
                { n: 2, tick: 480, dTicks: 480, page: 1, sys: 1, x0: 0, x1: 1 },
                { n: 3, tick: 960, dTicks: 480, page: 1, sys: 2, x0: 0, x1: 1 },
                { n: 4, tick: 1440, dTicks: 480, page: -1, sys: -1, x0: 0, x1: 0 },
            ],
        });
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: earlier, sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: later, sheets: { from: 2, to: 3 } },
        ]);
        expect(merged.systems.map((s) => s.y0)).toEqual([0.1, 0.1, 0.5]);
        expect(merged.measures.map(({ page, sys }) => [page, sys])).toEqual([
            [1, 0],
            [2, 1],
            [2, 2],
            [-1, -1],
        ]);
        expect(merged.measures.map((m) => m.tick)).toEqual([0, 1920, 2400, 2880]);
    });

    it('removes no time when the shared sheet has a system but no measures', () => {
        const later = basePart({
            totalTicks: 3840,
            notes: [
                { t: 240, d: 480, p: 62, h: 0 },
                { t: 1920, d: 480, p: 64, h: 0 },
            ],
            systems: [
                { page: 0, y0: 0.1, y1: 0.3 },
                { page: 1, y0: 0.1, y1: 0.3 },
            ],
            measures: [
                { n: 1, tick: 0, dTicks: 1920, page: 1, sys: 1, x0: 0, x1: 0.5 },
                { n: 2, tick: 1920, dTicks: 1920, page: 1, sys: 1, x0: 0.5, x1: 1 },
            ],
        });
        const merged = mergeScoreDataParts([
            { pages: 'shard', score: basePart({}), sheets: { from: 1, to: 2 } },
            { pages: 'shard', score: later, sheets: { from: 2, to: 3 } },
        ]);
        expect(merged.notes.map((n) => n.t)).toEqual([0, 2160, 3840]);
        expect(merged.measures.map((m) => m.tick)).toEqual([0, 1920, 3840]);
        expect(merged.totalTicks).toBe(5760);
    });
});

describe('mergeScoreDataParts with a shared middle sheet', () => {
    const twoSheets = (attack: number, overrides: Partial<ScoreData> = {}): ScoreData =>
        basePart({
            totalTicks: 3840,
            notes: [
                { t: 0, d: 480, p: 60, h: 0 },
                { t: 1920 + attack, d: 480, p: 62, h: 0 },
            ],
            measures: [
                { n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1, srcIndex: 0 },
                { n: 2, tick: 1920, dTicks: 1920, page: 1, sys: 1, x0: 0, x1: 1, srcIndex: 1 },
            ],
            systems: [
                { page: 0, y0: 0.1, y1: 0.3 },
                { page: 1, y0: 0.1, y1: 0.3 },
            ],
            ...overrides,
        });
    const mergeWith = (later: ScoreData, tempoBars = [tempoBar(), tempoBar()]): ScoreData =>
        mergeScoreDataParts([
            {
                pages: 'shard',
                score: twoSheets(0),
                sheets: { from: 1, to: 2 },
                tempoBars: [tempoBar(), tempoBar()],
            },
            { pages: 'shard', score: later, sheets: { from: 2, to: 3 }, tempoBars },
        ]);

    it.each([0, 240, 960])('keeps a first attack %i ticks into the first kept bar', (attack) => {
        const merged = mergeWith(twoSheets(attack));
        expect(merged.measures.map((m) => m.tick)).toEqual([0, 1920, 3840]);
        expect(merged.totalTicks).toBe(5760);
        expect(merged.notes.map((n) => n.t)).toEqual([0, 1920, 3840 + attack]);
    });

    it('moves meter, key and clef changes with the first kept bar', () => {
        const merged = mergeWith(
            twoSheets(0, {
                timeSignatures: [
                    { tick: 0, num: 4, den: 4 },
                    { tick: 1920, num: 2, den: 2 },
                ],
                keySignatures: [
                    { tick: 0, fifths: 0 },
                    { tick: 1920, fifths: 2 },
                ],
                clefs: [
                    { tick: 0, staff: 0, sign: 'G', line: 2 },
                    { tick: 1920, staff: 0, sign: 'F', line: 4 },
                ],
            }),
        );
        expect(merged.timeSignatures).toEqual([
            { tick: 0, num: 4, den: 4 },
            { tick: 3840, num: 2, den: 2 },
        ]);
        expect(merged.keySignatures).toEqual([{ tick: 3840, fifths: 2 }]);
        expect(merged.clefs).toEqual([{ tick: 3840, staff: 0, sign: 'F', line: 4 }]);
    });

    it('moves tempos and holds with the first kept bar and drops those on the shared sheet', () => {
        const merged = mergeWith(
            twoSheets(0, {
                holds: [
                    { tick: 960, beats: 1 },
                    { tick: 1920, beats: 2 },
                ],
            }),
            [
                tempoBar({ rel: 0, kind: 'abs', bpm: 200, src: 'metronome' }),
                tempoBar({ rel: 480, kind: 'abs', bpm: 90, src: 'word' }),
            ],
        );
        expect(merged.defaultBpm).toBe(90);
        expect(merged.tempos).toEqual([{ tick: 4320, bpm: 90, src: 'word' }]);
        expect(merged.holds).toEqual([{ tick: 3840, beats: 2 }]);
    });

    it('leaves out a mark past the last note of a shared sheet followed only by blanks', () => {
        const merged = mergeWith(
            basePart({
                measures: [{ n: 1, tick: 0, dTicks: 1920, page: 0, sys: 0, x0: 0, x1: 1, srcIndex: 0 }],
                systems: [{ page: 0, y0: 0.1, y1: 0.3 }],
            }),
            [tempoBar({ rel: 1920, kind: 'abs', bpm: 90, src: 'metronome' })],
        );
        expect(merged.defaultBpm).toBeNull();
        expect(merged).not.toHaveProperty('tempos');
        expect(merged).not.toHaveProperty('holds');
    });

    it.each([
        ['ignores a rate only on the shared sheet', 0, 0, null],
        ['takes a rate on the kept sheet', 1, 0, 200],
        ['takes a rate past the last note of the book', 1, 1920, 200],
    ])('opening rate: %s', (_name, markedBar, rel, expected) => {
        const bars = [tempoBar(), tempoBar()];
        bars[markedBar] = tempoBar({ rel, kind: 'abs', bpm: 200, src: 'metronome' });
        expect(mergeWith(twoSheets(0, { defaultBpm: 200 }), bars).defaultBpm).toBe(expected);
    });

    it.each<[string, string[], ScoreDataPart['noteWarningMeasures'], string[]]>([
        ...(['uncertain_timed_note', 'dropped_pitch'] as const).flatMap(
            (code): [string, string[], ScoreDataPart['noteWarningMeasures'], string[]][] => [
                [`drops ${code} confined to the shared sheet`, [code], { [code]: [0] }, []],
                [`keeps ${code} on a retained sheet`, [code], { [code]: [1] }, [code]],
                [`keeps ${code} when present on both shared and retained sheets`, [code], { [code]: [0, 1] }, [code]],
                [`keeps ${code} when unanchored past the lead measures`, [code], { [code]: [-1] }, [code]],
                [`keeps ${code} when measure attribution is omitted`, [code], undefined, [code]],
            ],
        ),
        [
            'judges each code by its own measures',
            ['uncertain_timed_note', 'dropped_pitch'],
            { uncertain_timed_note: [0], dropped_pitch: [1] },
            ['dropped_pitch'],
        ],
        [
            'keeps an unscoped code, and a code with no entry of its own',
            ['missing_duration', 'dropped_pitch', 'uncertain_timed_note'],
            { dropped_pitch: [0] },
            ['missing_duration', 'uncertain_timed_note'],
        ],
    ])('%s', (_label, warnings, noteWarningMeasures, expected) => {
        const merged = mergeScoreDataParts([
            {
                pages: 'shard',
                score: twoSheets(0),
                sheets: { from: 1, to: 2 },
                tempoBars: [tempoBar(), tempoBar()],
            },
            {
                pages: 'shard',
                score: twoSheets(0, { warnings }),
                sheets: { from: 2, to: 3 },
                tempoBars: [tempoBar(), tempoBar()],
                ...(noteWarningMeasures === undefined ? {} : { noteWarningMeasures }),
            },
        ]);
        const scoreCodes = ['uncertain_timed_note', 'dropped_pitch', 'missing_duration'];
        expect(merged.warnings.filter((code) => scoreCodes.includes(code))).toEqual(expected);
    });
});

describe('seamIsUnsafe', () => {
    it('flags open ties on the earlier part', () => {
        const result = seamIsUnsafe([
            { pages: 'shard', score: basePart({}), sheets: { from: 1, to: 2 }, openTiesAtEnd: 1 },
            { pages: 'shard', score: basePart({}), sheets: { from: 2, to: 4 }, openTiesAtEnd: 0 },
        ]);
        expect(result.unsafe).toBe(true);
        expect(result.reasons.some((r) => r.startsWith('open_ties'))).toBe(true);
    });

    it('flags explicit meter disagreement at the seam', () => {
        const result = seamIsUnsafe([
            {
                pages: 'shard',
                score: basePart({ timeSignatures: [{ tick: 0, num: 3, den: 4 }] }),
                sheets: { from: 1, to: 2 },
            },
            {
                pages: 'shard',
                score: basePart({ timeSignatures: [{ tick: 0, num: 4, den: 4 }] }),
                sheets: { from: 2, to: 4 },
            },
        ]);
        expect(result.unsafe).toBe(true);
        expect(result.reasons.some((r) => r.startsWith('meter_seam'))).toBe(true);
    });

    const onPages = (...pages: number[]): ScoreData =>
        basePart({
            totalTicks: pages.length * 1920,
            measures: pages.map((page, i) => ({
                n: i + 1,
                srcIndex: i,
                tick: i * 1920,
                dTicks: 1920,
                page,
                sys: page,
                x0: 0,
                x1: 1,
            })),
            systems: [0, 1].map((page) => ({ page, y0: 0.1, y1: 0.3 })),
        });
    const sharedSheetReasons = (later: ScoreData, from: number, returnWithoutOpening?: number): string[] =>
        seamIsUnsafe([
            { pages: 'shard', score: basePart({}), sheets: { from: 1, to: 2 } },
            {
                pages: 'shard',
                score: later,
                sheets: { from, to: from + 1 },
                ...(returnWithoutOpening === undefined ? {} : { returnWithoutOpening }),
            },
        ]).reasons;

    it.each([
        ['after another sheet', onPages(0, 1, 0, 1)],
        ['after a bar with no page position', onPages(0, -1, 0, -1)],
    ])('flags a shared sheet that returns %s', (_name, later) => {
        expect(sharedSheetReasons(later, 2)).toEqual(['overlap_revisited sheet=2']);
    });

    it.each([
        ['a linear range', onPages(0, 0, 1, 1), 2],
        ['a repeat inside the shared sheet', onPages(0, 0, 0, 0, 1), 2],
        ['a repeat after the shared sheet', onPages(0, 1, 1), 2],
        ['a repeat in a range that shares no sheet', onPages(0, 1, 0, 1), 3],
    ])('accepts %s', (_name, later, from) => {
        expect(sharedSheetReasons(later, from)).toEqual([]);
    });

    it.each([
        ['past the shared sheet', onPages(0, 1), 2, 1, ['repeat_opens_before sheet=2']],
        ['on a bar with no page position', onPages(-1, 1), 2, 0, ['repeat_opens_before sheet=2']],
        ['when the measure index is absent', onPages(0, 1), 2, 5, ['repeat_opens_before sheet=2']],
        ['in a range that shares no sheet', onPages(0, 1), 3, 0, ['repeat_opens_before sheet=3']],
    ])('flags an orphan return %s', (_name, later, from, returnWithoutOpening, expected) => {
        expect(sharedSheetReasons(later, from, returnWithoutOpening)).toEqual(expected);
    });

    it('accepts an orphan return on the shared sheet', () => {
        expect(sharedSheetReasons(onPages(0, 1), 2, 0)).toEqual([]);
    });

    it('accepts an orphan return on the first range', () => {
        const result = seamIsUnsafe([
            { pages: 'shard', score: onPages(0, 1), sheets: { from: 1, to: 2 }, returnWithoutOpening: 1 },
            { pages: 'shard', score: onPages(0, 1), sheets: { from: 2, to: 4 } },
        ]);
        expect(result).toEqual({ unsafe: false, reasons: [] });
    });

    describe('tempo context', () => {
        const facts = (overrides: Partial<MovementTempoFacts> = {}): MovementTempoFacts => ({
            firstMeasure: 0,
            printed: false,
            worded: false,
            lastRelativeBeforeRate: null,
            markedDownbeats: [],
            endsOnWord: false,
            rampOpenAtEnd: false,
            ...overrides,
        });
        const PRINTED = facts({ printed: true });
        const WORDED = facts({ worded: true });
        const RELATIVE = facts({ lastRelativeBeforeRate: 1 });
        const OPEN_RAMP = facts({ printed: true, rampOpenAtEnd: true });
        const reasonsFor = (
            earlier: MovementTempoFacts[] | undefined,
            later: MovementTempoFacts[] | undefined,
            laterScore = onPages(0, 1, 2),
        ): string[] =>
            seamIsUnsafe([
                { pages: 'shard', score: onPages(0, 1), sheets: { from: 1, to: 2 }, movementTempos: earlier },
                { pages: 'shard', score: laterScore, sheets: { from: 2, to: 4 }, movementTempos: later },
            ]).reasons;

        it.each([
            ['a gradual change open at the join', [OPEN_RAMP], [facts()], 'tempo_ramp_at_seam sheets=1-2'],
            ['a relative mark after a number', [PRINTED], [RELATIVE], 'tempo_context_at_start sheet=2'],
            ['a relative mark after a word', [WORDED], [RELATIVE], 'tempo_context_at_start sheet=2'],
            ['a word then a number', [WORDED], [PRINTED], 'tempo_word_vs_number sheet=2'],
            ['a number then a word', [PRINTED], [WORDED], 'tempo_word_vs_number sheet=2'],
            [
                'a relative mark past the shared sheet, before the later range has a rate',
                [PRINTED],
                [facts({ printed: true, lastRelativeBeforeRate: 1, markedDownbeats: [2] })],
                'tempo_context_at_start sheet=2',
            ],
            [
                'a gradual change that runs past the first bar after the join',
                [OPEN_RAMP],
                [facts({ printed: true, markedDownbeats: [0, 2] })],
                'tempo_ramp_at_seam sheets=1-2',
            ],
            [
                'an overruled word that ends the shared movement and sets the rate of the next one',
                [PRINTED],
                [facts({ worded: true, endsOnWord: true }), facts({ firstMeasure: 1 })],
                'tempo_word_vs_number sheet=2',
                { ...onPages(0, 1, 2), tempos: [{ tick: 1920, bpm: 132, src: 'word' as const }] },
            ],
            [
                'an "a tempo" that ends the shared movement and sets the rate of the next one',
                [PRINTED],
                [facts({ lastRelativeBeforeRate: 1 }), facts({ firstMeasure: 1 })],
                'tempo_context_at_start sheet=2',
            ],
            [
                'a movement that may continue across a shared sheet with no music',
                [WORDED],
                [PRINTED],
                'tempo_word_vs_number sheet=2',
                onPages(1, 2),
            ],
            [
                'a number in the movement that opens on the shared sheet',
                [facts(), WORDED],
                [facts(), facts({ printed: true, worded: true, firstMeasure: 1 })],
                'tempo_word_vs_number sheet=2',
                onPages(0, 0, 1, 2),
            ],
        ])('names %s', (_name, earlier, later, reason, laterScore?: ScoreData) => {
            expect(reasonsFor(earlier, later, laterScore)).toEqual([reason]);
        });

        it.each([
            ['an unmarked linear book', [facts()], [facts()]],
            ['parts with no tempo facts', undefined, undefined],
            ['a number on both sides', [PRINTED], [PRINTED]],
            ['a word on both sides', [WORDED], [WORDED]],
            ['a word both ranges see overruled', [facts({ printed: true, worded: true })], [PRINTED]],
            ['a relative mark with no earlier rate', [facts()], [RELATIVE]],
            ['a relative mark that opens the earlier range', [RELATIVE], [facts()]],
            ['a gradual change open at the end of the later range', [PRINTED], [OPEN_RAMP]],
            [
                'a later movement',
                [PRINTED],
                [PRINTED, facts({ worded: true, lastRelativeBeforeRate: 2, firstMeasure: 2 })],
            ],
            [
                'relative marks that stay on the shared sheet',
                [PRINTED],
                [facts({ printed: true, lastRelativeBeforeRate: 0, markedDownbeats: [0, 1] })],
            ],
            [
                'a gradual change ended by a mark on the first bar after the join',
                [OPEN_RAMP],
                [facts({ printed: true, markedDownbeats: [1] })],
            ],
            [
                'a number in a movement that starts right after the shared sheet',
                [WORDED],
                [WORDED, facts({ printed: true, firstMeasure: 1 })],
            ],
            [
                'an "a tempo" that ends the shared movement when the next one prints its own rate',
                [PRINTED],
                [facts({ lastRelativeBeforeRate: 1 }), facts({ printed: true, firstMeasure: 1 })],
                { ...onPages(0, 1, 2), tempos: [{ tick: 1920, bpm: 101, src: 'metronome' as const }] },
            ],
            [
                'a word that ends the shared movement when the next one prints its own rate',
                [PRINTED],
                [facts({ worded: true, endsOnWord: true }), facts({ printed: true, firstMeasure: 1 })],
                {
                    ...onPages(0, 1, 2),
                    tempos: [
                        { tick: 1920, bpm: 132, src: 'word' as const },
                        { tick: 1920, bpm: 101, src: 'metronome' as const },
                    ],
                },
            ],
            [
                'a word that ends the shared movement when no number overrules it',
                [WORDED],
                [facts({ worded: true, endsOnWord: true }), facts({ firstMeasure: 1 })],
                { ...onPages(0, 1, 2), tempos: [{ tick: 1920, bpm: 132, src: 'word' as const }] },
            ],
            [
                'a word and a relative mark in a movement that starts right after the shared sheet',
                [OPEN_RAMP],
                [PRINTED, facts({ worded: true, lastRelativeBeforeRate: 1, firstMeasure: 1 })],
            ],
            [
                'a movement dropped with the shared sheet',
                [PRINTED],
                [WORDED, facts({ printed: true, firstMeasure: 1 })],
            ],
            ['a later range with nothing past the shared sheet', [OPEN_RAMP], [WORDED], onPages(0, 0)],
        ])('accepts %s', (_name, earlier, later, laterScore?: ScoreData) => {
            expect(reasonsFor(earlier, later, laterScore)).toEqual([]);
        });

        const performed = (order: number[], pages: number[], rateTick?: number): ScoreData => {
            const score = onPages(...order.map((printed) => pages[printed]!));
            return {
                ...score,
                measures: score.measures.map((m, i) => ({ ...m, srcIndex: order[i]! })),
                ...(rateTick === undefined ? {} : { tempos: [{ tick: rateTick, bpm: 101 }] }),
            };
        };
        const repeatReasons = (later: ScoreData, earlierTempos?: ScoreData['tempos']): string[] =>
            seamIsUnsafe([
                {
                    pages: 'shard',
                    score: { ...onPages(0, 1), ...(earlierTempos ? { tempos: earlierTempos } : {}) },
                    sheets: { from: 1, to: 2 },
                },
                { pages: 'shard', score: later, sheets: { from: 2, to: 4 } },
            ]).reasons;
        const EARLIER_RATE = [{ tick: 0, bpm: 110 }];

        it.each([
            ['from a later bar', 3840],
            ['from inside the opening bar', 2400],
        ])('names a repeat that re-enters before the only rate its range prints: %s', (_name, rateTick) => {
            expect(repeatReasons(performed([0, 1, 2, 1, 2], [0, 1, 1], rateTick), EARLIER_RATE)).toEqual([
                'tempo_repeat_entry sheet=2',
            ]);
        });

        it('names a repeat that inherits a rate from a movement dropped with the shared sheet', () => {
            const later = {
                ...performed([0, 1, 2, 1, 2], [0, 1, 1]),
                tempos: [
                    { tick: 0, bpm: 132 },
                    { tick: 3840, bpm: 101 },
                ],
            };
            const reasons = (secondMovement: number): string[] =>
                seamIsUnsafe([
                    {
                        pages: 'shard',
                        score: { ...onPages(0, 1), tempos: EARLIER_RATE },
                        sheets: { from: 1, to: 2 },
                        movementTempos: [PRINTED],
                    },
                    {
                        pages: 'shard',
                        score: later,
                        sheets: { from: 2, to: 4 },
                        movementTempos: [PRINTED, facts({ printed: true, firstMeasure: secondMovement })],
                    },
                ]).reasons;
            expect(reasons(1)).toEqual(['tempo_repeat_entry sheet=2']);
            expect(reasons(3)).toEqual([]);
        });

        it.each([
            ['prints its own opening rate', performed([0, 1, 2, 1, 2], [0, 1, 1], 1920), EARLIER_RATE],
            ['ends before the first rate', performed([0, 1, 1, 2], [0, 1, 1], 5760), EARLIER_RATE],
            ['stays on the shared sheet', performed([0, 1, 0, 1, 2], [0, 0, 1], 1920), EARLIER_RATE],
            ['has no rate after the join', performed([0, 1, 2, 1, 2], [0, 1, 1]), EARLIER_RATE],
            ['has no rate before the join', performed([0, 1, 2, 1, 2], [0, 1, 1], 3840), undefined],
        ])('accepts a repeat that %s', (_name, later, earlierTempos) => {
            expect(repeatReasons(later, earlierTempos)).toEqual([]);
        });

        it.each([
            ['goes back to the rate of the first ending', 68, undefined, ['tempo_ending_entry sheet=2']],
            ['keeps the rate the repeat restored', 110, undefined, []],
            ['prints its own rate', 68, 5760, []],
        ])('checks a second ending after the join that %s', (_name, endingBpm, rateTick, expected) => {
            const earlier = {
                ...performed([0, 1, 0], [0, 0]),
                tempos: [
                    { tick: 0, bpm: 110 },
                    { tick: 1920, bpm: endingBpm },
                    { tick: 3840, bpm: 110 },
                ],
            };
            const { reasons } = seamIsUnsafe([
                { pages: 'shard', score: earlier, sheets: { from: 1, to: 2 } },
                { pages: 'shard', score: performed([0, 1, 0, 2], [0, 0, 1], rateTick), sheets: { from: 2, to: 4 } },
            ]);
            expect(reasons).toEqual(expected);
        });
    });
});

describe('firstReturnWithoutOpening', () => {
    const mark = (repeatForward = false, repeatBackward = false) => ({ repeatForward, repeatBackward });

    it('finds a closing repeat before any opening repeat and ignores self-contained repeats', () => {
        expect(firstReturnWithoutOpening([])).toBeUndefined();
        expect(firstReturnWithoutOpening([mark(), mark(false, true), mark(true, false)])).toBe(1);
        expect(firstReturnWithoutOpening([mark(true, false), mark(false, true)])).toBeUndefined();
        expect(firstReturnWithoutOpening([mark(true, true)])).toBeUndefined();
    });
});
