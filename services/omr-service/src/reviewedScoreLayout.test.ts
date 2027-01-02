import { describe, expect, it } from 'vitest';

import { buildScoreData } from './buildScoreData.js';
import type { MusicalScore } from './musicxml.js';
import { ReviewedLayoutRefused, attachReviewedLayout } from './reviewedScoreLayout.js';
import type { ReviewedLayout, ReviewedLayoutRefusal } from './reviewedScoreLayout.js';
import { scoreDataSchema } from './scoreData.js';
import type { ScoreData } from './scoreData.js';

const BAR = 1920;
const PRINTED = [0, 1, 2, 3, 4, 5];
const ROUTE = [0, 1, 2, 3, 0, 1, 2, 3, 4, 5];

const routeBar = (srcIndex: number, i: number) => ({ srcIndex, n: srcIndex + 1, tick: i * BAR, dTicks: BAR });

const makeScore = (): ScoreData => ({
    version: 3,
    ticksPerQuarter: 480,
    defaultBpm: 72,
    timeSignatures: [{ tick: 0, num: 4, den: 4 }],
    keySignatures: [{ tick: 0, fifths: -1 }],
    clefs: [{ tick: 0, staff: 0, sign: 'G', line: 2 }],
    tempos: [{ tick: 0, bpm: 72, src: 'metronome' }],
    holds: [{ tick: 9 * BAR, beats: 2 }],
    totalTicks: ROUTE.length * BAR,
    notes: ROUTE.flatMap((src, i) => [
        { t: i * BAR, d: 960, p: 60 + src, h: 0 as const, v: 0.6 },
        { t: i * BAR, d: BAR, p: 48 - src, h: 1 as const },
    ]),
    measures: ROUTE.map((src, i) => ({ ...routeBar(src, i), page: -1, sys: -1, x0: 0, x1: 0 })),
    systems: [],
    warnings: ['meter_suspect', 'no_geometry', 'repeats_unrolled'],
});

const makeLayout = (): ReviewedLayout => ({
    pageCount: 2,
    systems: [0, 1].map((page) => ({
        page,
        y0: 0.1,
        y1: 0.3,
        staves: [
            { y0: 0.1, y1: 0.18 },
            { y0: 0.22, y1: 0.3 },
        ],
    })),
    measures: ROUTE.map((src, i) => {
        const x0 = 0.1 + (src % 3) * 0.25;
        const page = Math.floor(src / 3);
        return { ...routeBar(src, i), page, sys: page, x0, x1: x0 + 0.25, sl: [{ x: x0 + 0.05, t: 0 }] };
    }),
});

const makeStackedLayout = (): ReviewedLayout => {
    const layout = makeLayout();
    return {
        ...layout,
        systems: [
            {
                page: 0,
                y0: 0.1,
                y1: 0.3,
                staves: [
                    { y0: 0.1, y1: 0.2 },
                    { y0: 0.2, y1: 0.3 },
                ],
            },
            { page: 0, y0: 0.3, y1: 0.5 },
            { page: 1, y0: 0.1, y1: 0.3 },
        ],
        measures: layout.measures.map((bar) => {
            const sys = Math.floor(bar.srcIndex / 2);
            const x0 = 0.1 + (bar.srcIndex % 2) * 0.25;
            return { ...bar, page: sys === 2 ? 1 : 0, sys, x0, x1: x0 + 0.25, sl: [{ x: x0, t: 0 }] };
        }),
    };
};

const addNote = (score: ScoreData, performed: number, t: number) =>
    score.notes.push({ t: performed * BAR + t, d: 240, p: 72, h: 0 });

const silence = (score: ScoreData, performed: number) => {
    score.notes = score.notes.filter(({ t }) => t < performed * BAR || t >= (performed + 1) * BAR);
};

const deepFreeze = <T>(value: T): T => {
    if (typeof value === 'object' && value !== null) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
};

type Mutate = (score: ScoreData, layout: ReviewedLayout) => void;
type Case = [name: string, reason: ReviewedLayoutRefusal, mutate: Mutate];

const expectRefusal = (reason: ReviewedLayoutRefusal, mutate: Mutate) => {
    const score = makeScore();
    const layout = makeLayout();
    mutate(score, layout);
    const before = structuredClone({ score, layout });
    deepFreeze(score);
    deepFreeze(layout);

    let out: ScoreData | undefined;
    let error: unknown;
    try {
        out = attachReviewedLayout(score, layout);
    } catch (caught) {
        error = caught;
    }
    expect(out).toBeUndefined();
    expect(error).toBeInstanceOf(ReviewedLayoutRefused);
    expect((error as ReviewedLayoutRefused).reason).toBe(reason);
    expect({ score, layout }).toStrictEqual(before);
};

const extra = (target: object | undefined) => Object.assign(target!, { reviewer: 'x' });

/** `JSON.parse` creates this own key, and zod drops it without an unrecognized-key issue. */
const extraProto = (target: object | undefined) =>
    Object.defineProperty(target!, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });

describe('attachReviewedLayout contract', () => {
    it('returns a new schema-valid score keeping every musical field and warning except no_geometry', () => {
        const score = makeScore();
        const layout = makeLayout();
        const out = attachReviewedLayout(score, layout);

        expect(scoreDataSchema.parse(out)).toStrictEqual(out);
        expect(out).toStrictEqual({
            ...score,
            systems: layout.systems,
            measures: layout.measures,
            warnings: ['meter_suspect', 'repeats_unrolled'],
        });
    });

    it('accepts the unpositioned output of buildScoreData with null geometry, repeats included', () => {
        const musical: MusicalScore = {
            notes: PRINTED.map((src) => ({ t: src * BAR, d: BAR, p: 60 + src, h: 0 })),
            measures: PRINTED.map((src) => ({ n: src + 1, tick: src * BAR, dTicks: BAR })),
            timeSignatures: [{ tick: 0, num: 4, den: 4 }],
            keySignatures: [],
            clefs: [],
            tempos: [],
            holds: [],
            repeats: PRINTED.map((src) => ({
                repeatForward: false,
                repeatBackward: src === 3,
                repeatTimes: 2,
                endingStart: null,
                endingStop: false,
            })),
            defaultBpm: 72,
            totalTicks: 6 * BAR,
            warnings: ['repeats_ignored'],
            openTiesAtEnd: 0,
            openingMeterUnverified: false,
        };
        const score = buildScoreData(musical, null);
        const out = attachReviewedLayout(score, makeLayout());

        expect(score.measures.map((m) => m.srcIndex)).toEqual(ROUTE);
        expect(out.measures).toEqual(makeLayout().measures);
        expect(out.notes).toEqual(score.notes);
        expect(out.warnings).toEqual(['repeats_unrolled']);
    });

    it('never mutates or aliases either input', () => {
        const score = deepFreeze(makeScore());
        const layout = deepFreeze(makeLayout());
        const out = attachReviewedLayout(score, layout);

        out.measures[0]!.sl![0]!.x = 0.9;
        out.systems[0]!.staves![0]!.y0 = 0.9;
        out.notes[0]!.p = 1;
        out.tempos![0]!.bpm = 100;
        out.warnings.push('later');
        expect(out.measures[4]!.sl).toEqual(makeLayout().measures[4]!.sl);
        expect(score).toStrictEqual(makeScore());
        expect(layout).toStrictEqual(makeLayout());
    });

    it.each<Case>([
        ['the score', 'unsupported_score', (s) => extra(s)],
        ['a score measure', 'unsupported_score', (s) => extra(s.measures[4])],
        ['a score note', 'unsupported_score', (s) => extra(s.notes[0])],
        ['the layout', 'invalid_layout', (_, l) => extra(l)],
        ['a layout measure', 'invalid_layout', (_, l) => extra(l.measures[4])],
        ['a layout system', 'invalid_layout', (_, l) => extra(l.systems[0])],
        ['a layout staff band', 'invalid_layout', (_, l) => extra(l.systems[0]!.staves![0])],
        ['a layout slot', 'invalid_layout', (_, l) => extra(l.measures[4]!.sl![0])],
    ])('refuses extra fields on %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each<Case>([
        ['the score', 'unsupported_score', (s) => extraProto(s)],
        ['a score measure', 'unsupported_score', (s) => extraProto(s.measures[4])],
        ['a score note', 'unsupported_score', (s) => extraProto(s.notes[0])],
        ['the layout', 'invalid_layout', (_, l) => extraProto(l)],
        ['a layout measure', 'invalid_layout', (_, l) => extraProto(l.measures[4])],
        ['a layout system', 'invalid_layout', (_, l) => extraProto(l.systems[0])],
        ['a layout staff band', 'invalid_layout', (_, l) => extraProto(l.systems[0]!.staves![0])],
        ['a layout slot', 'invalid_layout', (_, l) => extraProto(l.measures[4]!.sl![0])],
    ])('refuses an own __proto__ key on %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it('refuses an own __proto__ key parsed from layout JSON', () => {
        const layout = JSON.parse(`{"__proto__":1,${JSON.stringify(makeLayout()).slice(1)}`) as ReviewedLayout;
        expect(Object.keys(layout)).toContain('__proto__');
        expect(() => attachReviewedLayout(makeScore(), layout)).toThrow(ReviewedLayoutRefused);
    });

    it('accepts a layout read from JSON, with or without staff bands and rest-bar columns', () => {
        const score = makeScore();
        silence(score, 9);
        const full = makeLayout();
        const bare = makeLayout();
        bare.systems.forEach((system) => delete system.staves);
        delete bare.measures[9]!.sl;
        for (const layout of [full, bare]) {
            const out = attachReviewedLayout(score, JSON.parse(JSON.stringify(layout)) as ReviewedLayout);
            expect(out.systems).toStrictEqual(layout.systems);
            expect(out.measures).toStrictEqual(layout.measures);
        }
    });

    it.each<Case>([
        ['version 2', 'unsupported_score', (s) => (s.version = 2)],
        ['no no_geometry warning', 'unsupported_score', (s) => (s.warnings = ['repeats_unrolled'])],
        ['existing systems', 'unsupported_score', (s, l) => (s.systems = structuredClone(l.systems))],
        [
            'a positioned measure',
            'unsupported_score',
            (s) => Object.assign(s.measures[2]!, { page: 0, sys: 0, x1: 0.5 }),
        ],
        ['chord columns', 'unsupported_score', (s) => (s.measures[2]!.sl = [{ x: 0.2, t: 0 }])],
        ['a missing srcIndex', 'unsupported_score', (s) => delete s.measures[2]!.srcIndex],
    ])('refuses a score with %s as %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each<Case>([
        ['zero pageCount', 'invalid_layout', (_, l) => (l.pageCount = 0)],
        ['negative pageCount', 'invalid_layout', (_, l) => (l.pageCount = -1)],
        ['fractional pageCount', 'invalid_layout', (_, l) => (l.pageCount = 1.5)],
        ['NaN x0', 'invalid_layout', (_, l) => (l.measures[0]!.x0 = NaN)],
        ['infinite pageCount', 'invalid_layout', (_, l) => (l.pageCount = Infinity)],
        ['an unpositioned page', 'invalid_layout', (_, l) => (l.measures[0]!.page = -1)],
        ['an unpositioned system', 'invalid_layout', (_, l) => (l.measures[0]!.sys = -1)],
        ['no systems', 'invalid_layout', (_, l) => (l.systems = [])],
    ])('refuses a layout with %s as %s', (_name, reason, mutate) => expectRefusal(reason, mutate));
});

describe('route checks', () => {
    it('accepts a repeat whose visits share one printed location', () => {
        const out = attachReviewedLayout(makeScore(), makeLayout());
        const location = ({ page, sys, x0, x1, sl }: ScoreData['measures'][number]) => ({ page, sys, x0, x1, sl });
        expect(out.measures.slice(4, 8).map(location)).toEqual(out.measures.slice(0, 4).map(location));
    });

    it.each<Case>([
        ['a changed source index', 'route_mismatch', (_, l) => (l.measures[4]!.srcIndex = 1)],
        ['a changed printed number', 'route_mismatch', (_, l) => (l.measures[4]!.n = 9)],
        ['a shifted tick', 'route_mismatch', (_, l) => (l.measures[4]!.tick += 1)],
        ['a changed duration', 'route_mismatch', (_, l) => (l.measures[4]!.dTicks = 960)],
        ['a truncated map', 'route_mismatch', (_, l) => l.measures.pop()],
        ['a first-pass-only map', 'route_mismatch', (_, l) => l.measures.splice(4, 4)],
        ['a map longer than the score', 'route_mismatch', (_, l) => l.measures.push(l.measures[9]!)],
        ['a gap in performed time', 'unsupported_score', (s) => (s.measures[9]!.tick += 1)],
        ['an overlap in performed time', 'unsupported_score', (s) => (s.measures[9]!.tick -= 1)],
        [
            'first visits out of printed order',
            'unsupported_score',
            (s) => {
                Object.assign(s.measures[8]!, { srcIndex: 5, n: 6 });
                Object.assign(s.measures[9]!, { srcIndex: 4, n: 5 });
            },
        ],
        ['incomplete first visits', 'unsupported_score', (s) => (s.measures[8]!.srcIndex = 5)],
        ['a repeat visit with another printed number', 'unsupported_score', (s) => (s.measures[4]!.n = 9)],
        [
            'a repeat visit with another duration',
            'unsupported_score',
            (s) => {
                s.measures[7]!.dTicks = 960;
                s.measures[8]!.tick -= 960;
                s.measures[9]!.tick -= 960;
            },
        ],
        ['a repeat visit with drifted x0', 'repeat_drift', (_, l) => (l.measures[4]!.x0 += 0.01)],
        ['a repeat visit with drifted x1', 'repeat_drift', (_, l) => (l.measures[4]!.x1 += 0.01)],
        ['a repeat visit on another page', 'repeat_drift', (_, l) => (l.measures[4]!.page = 1)],
        ['a repeat visit on another system', 'repeat_drift', (_, l) => (l.measures[4]!.sys = 1)],
        ['a repeat visit with altered chord columns', 'repeat_drift', (_, l) => (l.measures[4]!.sl![0]!.t = 480)],
        ['a repeat visit without its chord columns', 'repeat_drift', (_, l) => delete l.measures[4]!.sl],
    ])('refuses %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));
});

describe('geometry and onset checks', () => {
    it('accepts a multi-system page with ordered nonoverlapping bounds and touching edges', () => {
        const layout = makeStackedLayout();
        const out = attachReviewedLayout(makeScore(), layout);
        expect(out.systems).toStrictEqual(layout.systems);
        expect(out.measures).toStrictEqual(layout.measures);
    });

    it('allows extra reviewed columns for rests and ties, and chords sharing one column', () => {
        const score = makeScore();
        addNote(score, 9, 960);
        addNote(score, 9, 960);
        score.notes.reverse();
        const layout = makeLayout();
        layout.measures[9]!.sl = [0, 480, 960, 1440].map((t, i) => ({ x: 0.6 + i * 0.05, t }));
        expect(attachReviewedLayout(score, layout).measures[9]!.sl).toStrictEqual(layout.measures[9]!.sl);
    });

    it.each([
        ['no columns', undefined],
        ['an empty column list', []],
        ['a rest column', [{ x: 0.7, t: 0 }]],
    ])('accepts a full-bar rest with %s', (_name, sl) => {
        const score = makeScore();
        silence(score, 9);
        const layout = makeLayout();
        if (sl) layout.measures[9]!.sl = sl;
        else delete layout.measures[9]!.sl;
        expect(attachReviewedLayout(score, layout).measures[9]!.sl).toStrictEqual(sl);
    });

    it.each<Case>([
        ['a pageCount below the reviewed pages', 'page_coverage', (_, l) => (l.pageCount = 1)],
        ['a pageCount above the reviewed pages', 'page_coverage', (_, l) => (l.pageCount = 3)],
        [
            'a skipped middle page',
            'page_coverage',
            (_, l) => {
                l.pageCount = 3;
                l.systems[1]!.page = 2;
                l.measures.filter((bar) => bar.page === 1).forEach((bar) => (bar.page = 2));
            },
        ],
        [
            'a system on a page past the page count',
            'page_coverage',
            (_, l) => {
                l.systems[1]!.page = 2;
                l.measures.filter((bar) => bar.page === 1).forEach((bar) => (bar.page = 2));
            },
        ],
        ['a missing system that leaves a page empty', 'page_coverage', (_, l) => l.systems.pop()],
        [
            'a missing system in the middle of a page',
            'system_order',
            (_, l) => Object.assign(l, makeStackedLayout()).systems.splice(1, 1),
        ],
        ['a bar on a system that does not exist', 'system_order', (_, l) => (l.measures[9]!.sys = 2)],
        ['a system holding no bars', 'system_order', (_, l) => l.systems.push({ page: 1, y0: 0.5, y1: 0.7 })],
        ['a bar on another page than its system', 'system_order', (_, l) => (l.measures[9]!.page = 0)],
        ['systems out of page order', 'system_order', (_, l) => l.systems.reverse()],
        [
            'systems out of vertical order',
            'system_order',
            (_, l) => {
                const { systems } = Object.assign(l, makeStackedLayout());
                [systems[0], systems[1]] = [systems[1]!, systems[0]!];
            },
        ],
    ])('refuses %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each<Case>([
        ['a zero-height system', 'system_bounds', (_, l) => (l.systems[1]!.y1 = 0.1)],
        ['an inverted system', 'system_bounds', (_, l) => Object.assign(l.systems[1]!, { y0: 0.3, y1: 0.1 })],
        [
            'overlapping systems',
            'system_bounds',
            (_, l) => (Object.assign(l, makeStackedLayout()).systems[1]!.y0 = 0.29),
        ],
        ['a zero-width bar', 'bar_bounds', (_, l) => (l.measures[9]!.x1 = l.measures[9]!.x0)],
        ['an inverted bar', 'bar_bounds', (_, l) => Object.assign(l.measures[9]!, { x0: 0.85, x1: 0.6 })],
        ['overlapping bars', 'bar_bounds', (_, l) => (l.measures[9]!.x0 -= 0.01)],
        [
            'a bar printed on an earlier system',
            'bar_bounds',
            (_, l) => Object.assign(l.measures[9]!, { page: 0, sys: 0 }),
        ],
        ['an empty staff band list', 'staff_bounds', (_, l) => (l.systems[1]!.staves = [])],
        ['a zero-height staff band', 'staff_bounds', (_, l) => (l.systems[1]!.staves![0]!.y1 = 0.1)],
        [
            'an inverted staff band',
            'staff_bounds',
            (_, l) => Object.assign(l.systems[1]!.staves![0]!, { y0: 0.18, y1: 0.1 }),
        ],
        ['a staff band above its system', 'staff_bounds', (_, l) => (l.systems[1]!.staves![0]!.y0 = 0.09)],
        ['a staff band below its system', 'staff_bounds', (_, l) => (l.systems[1]!.staves![1]!.y1 = 0.31)],
        ['overlapping staff bands', 'staff_bounds', (_, l) => (l.systems[1]!.staves![1]!.y0 = 0.17)],
        ['staff bands out of order', 'staff_bounds', (_, l) => l.systems[1]!.staves!.reverse()],
    ])('refuses %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each(
        [NaN, Infinity, -Infinity].flatMap((value): Case[] => [
            [`system y0 ${value}`, 'invalid_layout', (_, l) => (l.systems[1]!.y0 = value)],
            [`system y1 ${value}`, 'invalid_layout', (_, l) => (l.systems[1]!.y1 = value)],
            [`staff y0 ${value}`, 'invalid_layout', (_, l) => (l.systems[1]!.staves![0]!.y0 = value)],
            [`staff y1 ${value}`, 'invalid_layout', (_, l) => (l.systems[1]!.staves![0]!.y1 = value)],
            [`bar x0 ${value}`, 'invalid_layout', (_, l) => (l.measures[9]!.x0 = value)],
            [`bar x1 ${value}`, 'invalid_layout', (_, l) => (l.measures[9]!.x1 = value)],
            [`slot x ${value}`, 'invalid_layout', (_, l) => (l.measures[9]!.sl![0]!.x = value)],
            [`slot t ${value}`, 'invalid_layout', (_, l) => (l.measures[9]!.sl![0]!.t = value)],
        ]),
    )('refuses nonfinite %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each<Case>([
        ['a missing second attack column', 'missing_column', (s) => addNote(s, 9, 960)],
        ['a missing attack column on a repeat visit only', 'missing_column', (s) => addNote(s, 4, 960)],
        ['a sounding bar without columns', 'missing_column', (_, l) => delete l.measures[9]!.sl],
        ['a sounding bar with an empty column list', 'missing_column', (_, l) => (l.measures[9]!.sl = [])],
        ['a note after the last performed bar', 'unsupported_score', (s) => addNote(s, 10, 0)],
        [
            'a note before the first performed bar',
            'unsupported_score',
            (s) => s.measures.forEach((bar) => (bar.tick += BAR)),
        ],
    ])('refuses %s with %s', (_name, reason, mutate) => expectRefusal(reason, mutate));

    it.each([
        ['backwards times', [0, 960, 480], [0.65, 0.7, 0.75]],
        ['duplicate times', [0, 480, 480], [0.65, 0.7, 0.75]],
        ['backwards positions', [0, 480, 960], [0.65, 0.75, 0.7]],
        ['duplicate positions', [0, 480, 960], [0.65, 0.7, 0.7]],
        ['a time at the end of the bar', [0, BAR], [0.65, 0.7]],
        ['a position left of the bar', [0], [0.59]],
        ['a position right of the bar', [0], [0.86]],
    ])('refuses slots with %s with slot_order', (_name, times, xs) =>
        expectRefusal('slot_order', (_, l) => (l.measures[9]!.sl = times.map((t, i) => ({ t, x: xs[i]! })))),
    );
});
