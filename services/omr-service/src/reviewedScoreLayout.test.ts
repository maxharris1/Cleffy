import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';

import { buildScoreData } from './buildScoreData.js';
import type { MusicalScore } from './musicxml.js';
import { ReviewedLayoutRefused, attachReviewedLayout } from './reviewedScoreLayout.js';
import type { ReviewedLayout, ReviewedLayoutRefusal } from './reviewedScoreLayout.js';
import { scoreDataSchema } from './scoreData.js';
import type { ScoreData } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';
import type { VerifiedScoreInput } from './verifiedScore.js';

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

describe('full-route verified worker attachment', () => {
    type Passes = 1 | 2 | 3;
    type StudyFormat = 'musicxml' | 'mxl';

    const studyNote = (step: string, octave: number, duration: number, staff: 1 | 2, fermata = false): string =>
        `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>${staff}</voice><staff>${staff}</staff>${fermata ? '<notations><fermata/></notations>' : ''}</note>`;

    const studyRest = (duration: number, staff: 1 | 2): string =>
        `<note><rest/><duration>${duration}</duration><voice>${staff}</voice><staff>${staff}</staff></note>`;

    const studyMetronome = (bpm: number): string =>
        `<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type></direction>`;

    const studyBar = (number: number, right: string, left: string, open = '', close = ''): string =>
        `<measure number="${number}">${open}${right}<backup><duration>4</duration></backup>${left}${close}</measure>`;

    const makeStudyXml = (passes: Passes): string => {
        const opening =
            '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>' +
            studyMetronome(84) +
            (passes > 1 ? '<barline location="left"><repeat direction="forward"/></barline>' : '');
        const repeatClose =
            passes > 1 ? `<barline location="right"><repeat direction="backward" times="${passes}"/></barline>` : '';

        return [
            '<score-partwise version="4.0">',
            '<part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>',
            '<part id="P1">',
            studyBar(1, studyNote('C', 5, 2, 1) + studyNote('E', 5, 2, 1), studyNote('C', 3, 4, 2), opening),
            studyBar(
                2,
                studyNote('D', 5, 2, 1) + studyRest(1, 1) + studyNote('G', 5, 1, 1),
                studyNote('G', 2, 2, 2) + studyRest(2, 2),
            ),
            studyBar(3, studyRest(4, 1), studyRest(4, 2)),
            studyBar(
                4,
                studyNote('F', 5, 2, 1) + studyNote('E', 5, 2, 1, true),
                studyNote('F', 2, 4, 2),
                '',
                repeatClose,
            ),
            studyBar(5, studyNote('G', 5, 4, 1), studyNote('G', 2, 2, 2) + studyNote('B', 2, 2, 2), studyMetronome(96)),
            studyBar(6, studyNote('C', 5, 2, 1, true) + studyRest(2, 1), studyNote('C', 3, 2, 2) + studyRest(2, 2)),
            '</part>',
            '</score-partwise>',
        ].join('');
    };

    const makeStudyMxl = (xml: string): Buffer => {
        const zip = new AdmZip();
        zip.addFile(
            'META-INF/container.xml',
            Buffer.from('<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>', 'utf8'),
        );
        zip.addFile('score.musicxml', Buffer.from(xml, 'utf8'));
        return zip.toBuffer();
    };

    const makeStudyInput = (passes: Passes, format: StudyFormat): VerifiedScoreInput => {
        const xml = makeStudyXml(passes);
        return format === 'musicxml' ? { format: 'musicxml', xml } : { format: 'mxl', bytes: makeStudyMxl(xml) };
    };

    const studyRoute = (passes: Passes): number[] => [
        ...Array.from({ length: passes }, () => [0, 1, 2, 3]).flat(),
        4,
        5,
    ];

    const STUDY_SYSTEMS: ReviewedLayout['systems'] = [0, 1].map((page) => ({
        page,
        y0: 0.12,
        y1: 0.34,
        staves: [
            { y0: 0.12, y1: 0.21 },
            { y0: 0.25, y1: 0.34 },
        ],
    }));

    const STUDY_PRINTED_POSITIONS: ReadonlyArray<
        Pick<ReviewedLayout['measures'][number], 'page' | 'sys' | 'x0' | 'x1' | 'sl'>
    > = [
        {
            page: 0,
            sys: 0,
            x0: 0.1,
            x1: 0.36,
            sl: [
                { x: 0.12, t: 0 },
                { x: 0.24, t: 960 },
            ],
        },
        {
            page: 0,
            sys: 0,
            x0: 0.36,
            x1: 0.62,
            sl: [
                { x: 0.39, t: 0 },
                { x: 0.49, t: 960 },
                { x: 0.56, t: 1440 },
            ],
        },
        { page: 0, sys: 0, x0: 0.62, x1: 0.88 },
        {
            page: 1,
            sys: 1,
            x0: 0.1,
            x1: 0.36,
            sl: [
                { x: 0.12, t: 0 },
                { x: 0.24, t: 960 },
            ],
        },
        {
            page: 1,
            sys: 1,
            x0: 0.36,
            x1: 0.62,
            sl: [
                { x: 0.39, t: 0 },
                { x: 0.51, t: 960 },
            ],
        },
        {
            page: 1,
            sys: 1,
            x0: 0.62,
            x1: 0.88,
            sl: [
                { x: 0.65, t: 0 },
                { x: 0.77, t: 960 },
            ],
        },
    ];

    const makeStudyLayout = (passes: Passes): ReviewedLayout => ({
        pageCount: 2,
        systems: structuredClone(STUDY_SYSTEMS),
        measures: studyRoute(passes).map((src, i) => ({
            ...routeBar(src, i),
            ...structuredClone(STUDY_PRINTED_POSITIONS[src]!),
        })),
    });

    const PRINTED_NOTES: ReadonlyArray<ReadonlyArray<{ offset: number; d: number; p: number; h: 0 | 1 }>> = [
        [
            { offset: 0, d: 864, p: 72, h: 0 },
            { offset: 0, d: 1728, p: 48, h: 1 },
            { offset: 960, d: 864, p: 76, h: 0 },
        ],
        [
            { offset: 0, d: 864, p: 74, h: 0 },
            { offset: 0, d: 864, p: 43, h: 1 },
            { offset: 1440, d: 432, p: 79, h: 0 },
        ],
        [],
        [
            { offset: 0, d: 864, p: 77, h: 0 },
            { offset: 0, d: 1728, p: 41, h: 1 },
            { offset: 960, d: 864, p: 76, h: 0 },
        ],
        [
            { offset: 0, d: 1728, p: 79, h: 0 },
            { offset: 0, d: 864, p: 43, h: 1 },
            { offset: 960, d: 864, p: 47, h: 1 },
        ],
        [
            { offset: 0, d: 864, p: 72, h: 0 },
            { offset: 0, d: 864, p: 48, h: 1 },
        ],
    ];

    const expectedNotes = (passes: Passes): ScoreData['notes'] =>
        studyRoute(passes).flatMap((src, i) =>
            PRINTED_NOTES[src]!.map(({ offset, d, p, h }) => ({ t: i * BAR + offset, d, p, h })),
        );

    const expectedTempos = (passes: Passes): ScoreData['tempos'] => [
        { tick: 0, bpm: 84, src: 'metronome' },
        { tick: passes * 4 * BAR, bpm: 96, src: 'metronome' },
    ];

    const expectedHolds = (passes: Passes): ScoreData['holds'] => [
        ...Array.from({ length: passes }, (_, pass) => ({ tick: (pass * 4 + 3) * BAR + 960, beats: 2 })),
        { tick: (passes * 4 + 1) * BAR, beats: 2 },
    ];

    const printedLocation = ({ page, sys, x0, x1, sl }: ScoreData['measures'][number]) => ({
        page,
        sys,
        x0,
        x1,
        sl,
    });

    const expectUnanchored = (score: ScoreData, expectedBars: number) => {
        expect(score.systems).toStrictEqual([]);
        expect(score.warnings).toContain('no_geometry');
        expect(score.measures).toHaveLength(expectedBars);
        for (const bar of score.measures) {
            expect(bar).toMatchObject({ page: -1, sys: -1, x0: 0, x1: 0 });
            expect(bar).not.toHaveProperty('sl');
        }
    };

    it.each<[Passes, number]>([
        [1, 6],
        [2, 10],
        [3, 14],
    ])(
        'attaches two-page reviewed positions across %i pass(es) (%i performed bars) for XML and MXL while keeping direct output unanchored',
        (passes, barCount) => {
            const directByFormat = {
                musicxml: buildVerifiedScoreData(makeStudyInput(passes, 'musicxml')),
                mxl: buildVerifiedScoreData(makeStudyInput(passes, 'mxl')),
            };
            expect(directByFormat.mxl).toStrictEqual(directByFormat.musicxml);

            const attachedByFormat = {} as Record<StudyFormat, ScoreData>;
            for (const format of ['musicxml', 'mxl'] as const) {
                const direct = directByFormat[format];
                expectUnanchored(direct, barCount);
                const directBefore = structuredClone(direct);
                deepFreeze(direct);

                const layout = deepFreeze(makeStudyLayout(passes));
                const attached = attachReviewedLayout(direct, layout);
                attachedByFormat[format] = attached;

                expect(direct).toStrictEqual(directBefore);
                expectUnanchored(direct, barCount);

                const expectedWarnings = passes > 1 ? ['repeats_unrolled'] : [];
                expect(scoreDataSchema.parse(attached)).toStrictEqual(attached);
                expect(attached).toStrictEqual({
                    ...direct,
                    systems: layout.systems,
                    measures: layout.measures,
                    warnings: expectedWarnings,
                });
                expect(attached.measures).toHaveLength(barCount);
                expect(attached.measures.map((bar) => bar.srcIndex)).toStrictEqual(studyRoute(passes));
                expect(attached.totalTicks).toBe(barCount * BAR);
                expect(attached.notes).toStrictEqual(expectedNotes(passes));
                expect(
                    attached.notes.filter((note) =>
                        attached.measures.some(
                            (bar) => bar.srcIndex === 2 && note.t >= bar.tick && note.t < bar.tick + bar.dTicks,
                        ),
                    ),
                ).toStrictEqual([]);
                expect(attached.defaultBpm).toBe(84);
                expect(attached.tempos).toStrictEqual(expectedTempos(passes));
                expect(attached.holds).toStrictEqual(expectedHolds(passes));
                expect(attached.systems).toStrictEqual(layout.systems);
                expect(attached.measures).toStrictEqual(layout.measures);
                expect(attached.warnings).toStrictEqual(expectedWarnings);

                const firstPassLocations = attached.measures.slice(0, 4).map(printedLocation);
                for (let pass = 1; pass < passes; pass++) {
                    expect(attached.measures.slice(pass * 4, (pass + 1) * 4).map(printedLocation)).toStrictEqual(
                        firstPassLocations,
                    );
                }
            }

            expect(attachedByFormat.mxl).toStrictEqual(attachedByFormat.musicxml);
        },
    );

    const mutatePrintedBar = (
        layout: ReviewedLayout,
        srcIndex: number,
        edit: (bar: ReviewedLayout['measures'][number]) => void,
    ) => {
        layout.measures.filter((bar) => bar.srcIndex === srcIndex).forEach(edit);
    };

    type LayoutMutate = (layout: ReviewedLayout) => void;
    type FullRouteRefusalCase = [name: string, reason: ReviewedLayoutRefusal, mutate: LayoutMutate];

    const FULL_ROUTE_REFUSALS: FullRouteRefusalCase[] = [
        ['mismatched page count below reviewed pages', 'page_coverage', (l) => (l.pageCount = 1)],
        ['mismatched page count above reviewed pages', 'page_coverage', (l) => (l.pageCount = 3)],
        ['changed source index on repeat visit', 'route_mismatch', (l) => (l.measures[4]!.srcIndex = 1)],
        ['changed tick on repeat visit', 'route_mismatch', (l) => (l.measures[4]!.tick += 1)],
        ['changed duration on repeat visit', 'route_mismatch', (l) => (l.measures[4]!.dTicks = 960)],
        ['missing all systems', 'invalid_layout', (l) => (l.systems = [])],
        ['missing page-two system', 'page_coverage', (l) => l.systems.pop()],
        ['bar pointing to missing system index', 'system_order', (l) => (l.measures[9]!.sys = 2)],
        ['repeated bar drift in x0', 'repeat_drift', (l) => (l.measures[4]!.x0 += 0.01)],
        ['repeated bar drift to another page', 'repeat_drift', (l) => (l.measures[4]!.page = 1)],
        ['repeated bar drift in chord columns', 'repeat_drift', (l) => (l.measures[4]!.sl![0]!.x += 0.01)],
        ['overlapping bars across both passes', 'bar_bounds', (l) => mutatePrintedBar(l, 1, (bar) => (bar.x0 -= 0.01))],
        [
            'overlapping systems on page 0',
            'system_bounds',
            (l) => {
                l.systems.splice(1, 0, { page: 0, y0: 0.3, y1: 0.5 });
                l.measures.filter((bar) => bar.page === 1).forEach((bar) => (bar.sys = 2));
                mutatePrintedBar(l, 2, (bar) => (bar.sys = 1));
            },
        ],
        ['overlapping staff bands', 'staff_bounds', (l) => (l.systems[0]!.staves![1]!.y0 = 0.2)],
        ...[NaN, Infinity, -Infinity].flatMap((value): FullRouteRefusalCase[] => [
            [`nonfinite system y0 (${value})`, 'invalid_layout', (l) => (l.systems[1]!.y0 = value)],
            [`nonfinite bar x0 (${value})`, 'invalid_layout', (l) => (l.measures[9]!.x0 = value)],
            [`nonfinite slot x (${value})`, 'invalid_layout', (l) => (l.measures[9]!.sl![0]!.x = value)],
        ]),
        [
            'missing beat-3 attack column in bar 1',
            'missing_column',
            (l) => mutatePrintedBar(l, 0, (bar) => (bar.sl = [{ x: 0.12, t: 0 }])),
        ],
        [
            'missing beat-4 attack column in bar 2',
            'missing_column',
            (l) =>
                mutatePrintedBar(
                    l,
                    1,
                    (bar) =>
                        (bar.sl = [
                            { x: 0.39, t: 0 },
                            { x: 0.49, t: 960 },
                        ]),
                ),
        ],
        ['omitted chord columns on sounding bar 5', 'missing_column', (l) => delete l.measures[8]!.sl],
        [
            'backwards slot times in bar 1',
            'slot_order',
            (l) =>
                mutatePrintedBar(
                    l,
                    0,
                    (bar) =>
                        (bar.sl = [
                            { x: 0.12, t: 960 },
                            { x: 0.24, t: 0 },
                        ]),
                ),
        ],
        [
            'backwards slot positions in bar 1',
            'slot_order',
            (l) =>
                mutatePrintedBar(
                    l,
                    0,
                    (bar) =>
                        (bar.sl = [
                            { x: 0.24, t: 0 },
                            { x: 0.12, t: 960 },
                        ]),
                ),
        ],
        ['partial map truncated to 9 bars', 'route_mismatch', (l) => l.measures.pop()],
        ['partial map covering only first pass', 'route_mismatch', (l) => l.measures.splice(4, 4)],
    ];

    const expectFullRouteRefusal = (format: StudyFormat, reason: ReviewedLayoutRefusal, mutate: LayoutMutate) => {
        const direct = buildVerifiedScoreData(makeStudyInput(2, format));
        expectUnanchored(direct, 10);
        const layout = makeStudyLayout(2);
        mutate(layout);

        const before = structuredClone({ direct, layout });
        deepFreeze(direct);
        deepFreeze(layout);

        let out: ScoreData | undefined;
        let error: unknown;
        try {
            out = attachReviewedLayout(direct, layout);
        } catch (caught) {
            error = caught;
        }
        expect(out).toBeUndefined();
        expect(error).toBeInstanceOf(ReviewedLayoutRefused);
        expect((error as ReviewedLayoutRefused).reason).toBe(reason);
        expect({ direct, layout }).toStrictEqual(before);
        expectUnanchored(direct, 10);
    };

    it.each(FULL_ROUTE_REFUSALS)(
        'refuses %s with %s on direct worker XML output without partial output or mutation',
        (_name, reason, mutate) => expectFullRouteRefusal('musicxml', reason, mutate),
    );

    it.each(FULL_ROUTE_REFUSALS)(
        'refuses %s with %s on direct worker MXL output without partial output or mutation',
        (_name, reason, mutate) => expectFullRouteRefusal('mxl', reason, mutate),
    );
});
