import { describe, expect, it } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import {
    beatsForMeasure,
    bpmAtTick,
    buildTempoMap,
    clickBeatTicks,
    secondsAtTick,
    tickAtSeconds,
    countInClicks,
    firstNoteIndexAtOrAfter,
    fractionWithinMeasure,
    measureEndTick,
    measureIndexAtPagePoint,
    measureIndexAtTick,
    measureStartTick,
    secondsPerTick,
    stepMeasure,
    tickAtXInMeasure,
    ticksPerBeat,
    timeSigAt,
    xAtTickInMeasure,
    type TempoMap,
} from '@/features/playback/scoreTime';
import { parseScoreData, type ScoreData, type ScoreMeasure } from '@/types/scoreData';

const { measures, notes, timeSignatures } = tinyScore;

const meteredScore = (num: number, den: number, bars: [n: number, dTicks: number][]): ScoreData => {
    let end = 0;
    const metered = bars.map(([n, dTicks]): ScoreMeasure => {
        const tick = end;
        end += dTicks;
        return { n, tick, dTicks, page: 0, sys: 0, x0: 0, x1: 1 };
    });
    return { ...tinyScore, timeSignatures: [{ tick: 0, num, den }], totalTicks: end, measures: metered, notes: [] };
};

const beatsOf = (score: ScoreData, index: number) => {
    const measure = score.measures[index];
    if (!measure) {
        throw new Error(`no measure at index ${index}`);
    }
    return beatsForMeasure(measure, score.timeSignatures);
};

describe('tinyScore fixture', () => {
    it('round-trips through parseScoreData', () => {
        expect(parseScoreData(JSON.parse(JSON.stringify(tinyScore)))).toEqual(tinyScore);
    });

    it('is rejected when malformed or future-versioned', () => {
        expect(parseScoreData({ nope: true })).toBeNull();
        expect(parseScoreData({ ...tinyScore, version: 99 })).toBeNull();
    });
});

describe('secondsPerTick / ticksPerBeat', () => {
    it('maps 120 bpm to 480 ticks per half second', () => {
        expect(secondsPerTick(120) * 480).toBeCloseTo(0.5);
    });

    it('derives beat lengths from the denominator', () => {
        expect(ticksPerBeat(4)).toBe(480);
        expect(ticksPerBeat(8)).toBe(240);
        expect(ticksPerBeat(2)).toBe(960);
    });
});

describe('timeSigAt', () => {
    it('returns the signature in effect at a tick', () => {
        expect(timeSigAt(timeSignatures, 0).num).toBe(4);
        expect(timeSigAt(timeSignatures, 8159).num).toBe(4);
        expect(timeSigAt(timeSignatures, 8160).num).toBe(6);
        expect(timeSigAt(timeSignatures, 99999).den).toBe(8);
    });

    it('falls back to 4/4 for an empty list', () => {
        expect(timeSigAt([], 100)).toEqual({ tick: 0, num: 4, den: 4 });
    });
});

describe('measureIndexAtTick', () => {
    it('finds the containing measure at starts, interiors, and boundaries', () => {
        expect(measureIndexAtTick(measures, 0)).toBe(0);
        expect(measureIndexAtTick(measures, 479)).toBe(0);
        expect(measureIndexAtTick(measures, 480)).toBe(1); // barline belongs to the next measure
        expect(measureIndexAtTick(measures, 5000)).toBe(3);
        expect(measureIndexAtTick(measures, 12480)).toBe(8);
    });

    it('clamps out-of-range ticks', () => {
        expect(measureIndexAtTick(measures, -50)).toBe(0);
        expect(measureIndexAtTick(measures, 999999)).toBe(8);
    });

    it('returns -1 for an empty score', () => {
        expect(measureIndexAtTick([], 100)).toBe(-1);
    });
});

describe('fractionWithinMeasure', () => {
    it('interpolates and clamps', () => {
        const m1 = measures[1];
        if (!m1) {
            throw new Error('fixture missing measure');
        }
        expect(fractionWithinMeasure(m1, 480)).toBe(0);
        expect(fractionWithinMeasure(m1, 480 + 960)).toBeCloseTo(0.5);
        expect(fractionWithinMeasure(m1, 99999)).toBe(1);
        expect(fractionWithinMeasure(m1, 0)).toBe(0);
    });
});

describe('xAtTickInMeasure', () => {
    const withSlots = {
        n: 1,
        tick: 1000,
        dTicks: 1920,
        page: 0,
        sys: 0,
        x0: 0.2,
        x1: 0.4,
        sl: [
            { x: 0.22, t: 0 },
            { x: 0.3, t: 1440 },
        ],
    };

    it('rides the engraved chord columns, not linear time', () => {
        expect(xAtTickInMeasure(withSlots, 1000)).toBe(0.22); // on the first chord
        expect(xAtTickInMeasure(withSlots, 1000 + 720)).toBeCloseTo(0.26, 6); // halfway to the 2nd column
        expect(xAtTickInMeasure(withSlots, 1000 + 1440)).toBe(0.3);
        // Linear interpolation would put tick 720/1920 at x = 0.275 — the dotted
        // rhythm's engraving says 0.26. That difference is the whole point.
        expect(xAtTickInMeasure(withSlots, 1000 + 720)).not.toBeCloseTo(0.275, 3);
    });

    it('sweeps from the last column to the barline', () => {
        expect(xAtTickInMeasure(withSlots, 1000 + 1680)).toBeCloseTo(0.35, 6); // halfway of the tail
        expect(xAtTickInMeasure(withSlots, 1000 + 1920)).toBeCloseTo(0.4, 6);
    });

    it('falls back to linear interpolation without slot data', () => {
        const plain = { ...withSlots, sl: undefined };
        expect(xAtTickInMeasure(plain, 1000 + 960)).toBeCloseTo(0.3, 6);
    });
});

describe('tickAtXInMeasure', () => {
    const withSlots: ScoreMeasure = {
        n: 1,
        tick: 1000,
        dTicks: 1920,
        page: 0,
        sys: 0,
        x0: 0.2,
        x1: 0.4,
        sl: [
            { x: 0.22, t: 0 },
            { x: 0.3, t: 1440 },
        ],
    };

    it('inverts slot-aware xAtTickInMeasure within rounding', () => {
        const midTick = 1000 + 720;
        const x = xAtTickInMeasure(withSlots, midTick);
        expect(tickAtXInMeasure(withSlots, x)).toBe(midTick);
    });

    it('maps pre-slot x to the first column tick', () => {
        expect(tickAtXInMeasure(withSlots, 0.2)).toBe(1000);
        expect(tickAtXInMeasure(withSlots, 0.22)).toBe(1000);
    });

    it('falls back to linear without slots', () => {
        const plain = { ...withSlots, sl: undefined };
        expect(tickAtXInMeasure(plain, 0.3)).toBe(1000 + 960);
    });
});

describe('stepMeasure', () => {
    it('steps forward to the next barline', () => {
        expect(stepMeasure(measures, 0, 1)).toBe(480);
        expect(stepMeasure(measures, 500, 1)).toBe(2400);
    });

    it('stays on the last measure when stepping past the end', () => {
        expect(stepMeasure(measures, 13000, 1)).toBe(12480);
    });

    it('returns to the current start when >20% in, else the previous measure', () => {
        expect(stepMeasure(measures, 480 + 1000, -1)).toBe(480); // deep into m1 → m1 start
        expect(stepMeasure(measures, 480 + 100, -1)).toBe(0); // near m1 start → m0
        expect(stepMeasure(measures, 100, -1)).toBe(0); // m0 has no predecessor
    });

    it('handles empty measures', () => {
        expect(stepMeasure([], 100, 1)).toBe(0);
    });
});

describe('firstNoteIndexAtOrAfter', () => {
    it('is a lower bound over note start ticks', () => {
        expect(firstNoteIndexAtOrAfter(notes, 0)).toBe(0);
        expect(firstNoteIndexAtOrAfter(notes, 1)).toBe(1);
        expect(firstNoteIndexAtOrAfter(notes, 480)).toBe(1);
        expect(firstNoteIndexAtOrAfter(notes, 999999)).toBe(notes.length);
    });
});

describe('beatsForMeasure', () => {
    it('produces 4 quarter beats in a 4/4 measure, downbeat accented', () => {
        const m1 = measures[1];
        if (!m1) {
            throw new Error('fixture missing measure');
        }
        expect(beatsForMeasure(m1, timeSignatures)).toEqual([
            { tick: 480, accent: true },
            { tick: 960, accent: false },
            { tick: 1440, accent: false },
            { tick: 1920, accent: false },
        ]);
    });

    it('feels 6/8 in two dotted-quarter beats, not six eighths', () => {
        const m5 = measures[5];
        if (!m5) {
            throw new Error('fixture missing measure');
        }
        expect(clickBeatTicks({ tick: 0, num: 6, den: 8 })).toBe(720);
        expect(beatsForMeasure(m5, timeSignatures)).toEqual([
            { tick: 8160, accent: true },
            { tick: 8880, accent: false },
        ]);
    });

    it('gives a pickup its beat but never a downbeat accent', () => {
        const pickup = measures[0];
        if (!pickup) {
            throw new Error('fixture missing measure');
        }
        expect(beatsForMeasure(pickup, timeSignatures)).toEqual([{ tick: 0, accent: false }]);
    });

    it.each([
        { name: 'half a beat in 4/4', num: 4, den: 4, dTicks: 240, ticks: [] },
        { name: 'a third of a beat in 6/8', num: 6, den: 8, dTicks: 240, ticks: [] },
        { name: 'one and a third beats in 6/8', num: 6, den: 8, dTicks: 960, ticks: [240] },
        { name: 'two and a half beats in 4/4', num: 4, den: 4, dTicks: 1200, ticks: [240, 720] },
        { name: 'two whole beats in 4/4', num: 4, den: 4, dTicks: 960, ticks: [0, 480] },
    ])('counts a pickup of $name back from its barline', ({ num, den, dTicks, ticks }) => {
        const bar = num * ticksPerBeat(den);
        const score = meteredScore(num, den, [
            [0, dTicks],
            [1, bar],
            [0, dTicks],
            [1, bar],
        ]);
        const unaccented = (from: number) => ticks.map((tick) => ({ tick: from + tick, accent: false }));
        expect(beatsOf(score, 0)).toEqual(unaccented(0));
        expect(beatsOf(score, 2)).toEqual(unaccented(dTicks + bar));
    });

    it('starts a positively numbered short bar on its left edge', () => {
        const score = meteredScore(4, 4, [
            [1, 1920],
            [2, 720],
        ]);
        expect(beatsOf(score, 1)).toEqual([
            { tick: 1920, accent: false },
            { tick: 2400, accent: false },
        ]);
    });

    it('accents a full bar numbered 0', () => {
        expect(beatsOf(meteredScore(6, 8, [[0, 1440]]), 0)).toEqual([
            { tick: 0, accent: true },
            { tick: 720, accent: false },
        ]);
    });
});

describe('countInClicks', () => {
    it('is one plain bar when entering on a downbeat', () => {
        expect(countInClicks(tinyScore, 480)).toEqual([
            { offsetTicks: 1920, accent: true },
            { offsetTicks: 1440, accent: false },
            { offsetTicks: 960, accent: false },
            { offsetTicks: 480, accent: false },
        ]);
    });

    it('counts a full bar plus the lead-in beats for a pickup entry', () => {
        // 1-beat pickup in 4/4: "ONE two three four, ONE two three" → enter on 4.
        const clicks = countInClicks(tinyScore, 0);
        expect(clicks.map((c) => c.offsetTicks)).toEqual([3360, 2880, 2400, 1920, 1440, 960, 480]);
        expect(clicks.filter((c) => c.accent).map((c) => c.offsetTicks)).toEqual([3360, 1440]);
    });

    it('counts compound meter in dotted-quarter clicks', () => {
        expect(countInClicks(tinyScore, 8160)).toEqual([
            { offsetTicks: 1440, accent: true },
            { offsetTicks: 720, accent: false },
        ]);
    });

    it('leads into a mid-measure entry on the beat grid', () => {
        // Entering on beat 3 of m1: one bar + beats 1-2 of the entry bar.
        const clicks = countInClicks(tinyScore, 480 + 960);
        expect(clicks.map((c) => c.offsetTicks)).toEqual([2880, 2400, 1920, 1440, 960, 480]);
        expect(clicks.filter((c) => c.accent).map((c) => c.offsetTicks)).toEqual([2880, 960]);
    });

    it.each([
        { name: 'the top of a 6/8 pickup', num: 6, den: 8, dTicks: 240, rel: 0, clicks: 4 },
        { name: 'the top of a 4/4 pickup', num: 4, den: 4, dTicks: 240, rel: 0, clicks: 8 },
        { name: 'tick 99.84 of 240', num: 4, den: 4, dTicks: 240, rel: 99.84, clicks: 8 },
        { name: 'the last tick of 240', num: 4, den: 4, dTicks: 240, rel: 239.5, clicks: 8 },
        { name: 'before an interior beat', num: 6, den: 8, dTicks: 960, rel: 100.5, clicks: 3 },
        { name: 'on an interior beat', num: 6, den: 8, dTicks: 960, rel: 240, clicks: 3 },
        { name: 'after an interior beat', num: 6, den: 8, dTicks: 960, rel: 240.25, clicks: 4 },
    ])('counts two bars to the barline from $name', ({ num, den, dTicks, rel, clicks }) => {
        const bar = num * ticksPerBeat(den);
        const beat = clickBeatTicks({ tick: 0, num, den });
        const score = meteredScore(num, den, [
            [0, dTicks],
            [1, bar],
            [0, dTicks],
            [1, bar],
        ]);
        for (const pickupStart of [0, dTicks + bar]) {
            const startTick = pickupStart + rel;
            const ticksToBarline = dTicks - rel;
            expect(countInClicks(score, startTick)).toEqual(
                Array.from({ length: clicks }, (_, i) => ({
                    offsetTicks: expect.closeTo(2 * bar - i * beat - ticksToBarline, 6),
                    accent: i * beat === 0 || i * beat === bar,
                })),
            );
        }
    });

    it('snaps an off-beat entry to a positively numbered short bar down to the beat', () => {
        const score = meteredScore(4, 4, [
            [1, 1920],
            [2, 240],
            [3, 1920],
        ]);
        expect(countInClicks(score, 1920).map((c) => c.offsetTicks)).toEqual([3360, 2880, 2400, 1920, 1440, 960, 480]);
    });
});

describe('measureStartTick / measureEndTick', () => {
    it('clamps indices to the score', () => {
        expect(measureStartTick(measures, 1)).toBe(480);
        expect(measureStartTick(measures, -5)).toBe(0);
        expect(measureStartTick(measures, 99)).toBe(12480);
        expect(measureEndTick(measures, 8)).toBe(13920);
        expect(measureEndTick(measures, 99)).toBe(13920);
    });
});

describe('tempo map', () => {
    const scoreWith = (over: Partial<ScoreData>): ScoreData => ({ ...tinyScore, defaultBpm: 120, ...over });

    // At 120 quarter-BPM a tick is 60/(120*480) s, so a 4/4 bar (1920) is 2 s.
    it('is exact across a tempo change', () => {
        const map = buildTempoMap(
            scoreWith({
                tempos: [
                    { tick: 0, bpm: 120 },
                    { tick: 7680, bpm: 60 },
                ],
            }),
            1,
            100,
        );
        expect(secondsAtTick(map, 7680)).toBeCloseTo(8, 6); // 4 bars at 120
        expect(secondsAtTick(map, 15360)).toBeCloseTo(24, 6); // + 4 bars at 60
    });

    it('inverts exactly', () => {
        const map = buildTempoMap(
            scoreWith({
                tempos: [
                    { tick: 0, bpm: 120 },
                    { tick: 3000, bpm: 72 },
                    { tick: 9000, bpm: 144 },
                ],
                holds: [{ tick: 6000, beats: 2 }],
            }),
            1,
            100,
        );
        for (let tick = 0; tick <= 12000; tick += 61) {
            // Ticks inside a hold's shadow are the one place this is not 1:1 —
            // arrival maps back to the hold tick itself.
            expect(tickAtSeconds(map, secondsAtTick(map, tick))).toBeCloseTo(tick, 3);
        }
    });

    it('does not delay the very tick a fermata sits on', () => {
        // The fermata note must still START on time; only what follows waits.
        const map = buildTempoMap(scoreWith({ holds: [{ tick: 1920, beats: 2 }] }), 1, 100);
        expect(secondsAtTick(map, 1920)).toBeCloseTo(2, 6);
        expect(secondsAtTick(map, 1921)).toBeCloseTo(2 + 1 + 1 / 960, 5);
        // ...and the note rings through the pause rather than being cut at it.
        expect(secondsAtTick(map, 2880) - secondsAtTick(map, 1920)).toBeCloseTo(2, 5);
    });

    it('parks the playhead on a fermata for its duration', () => {
        const map = buildTempoMap(scoreWith({ holds: [{ tick: 1920, beats: 2 }] }), 1, 100);
        expect(tickAtSeconds(map, 2.0)).toBe(1920);
        expect(tickAtSeconds(map, 2.5)).toBe(1920);
        expect(tickAtSeconds(map, 2.99)).toBe(1920);
        expect(tickAtSeconds(map, 3.5)).toBeGreaterThan(1920);
    });

    it('never runs backwards', () => {
        const map = buildTempoMap(
            scoreWith({
                tempos: [
                    { tick: 0, bpm: 60 },
                    { tick: 2000, bpm: 200 },
                ],
                holds: [{ tick: 2000, beats: 3 }],
            }),
            1,
            100,
        );
        let previous = -1;
        for (let s = 0; s < 20; s += 0.05) {
            const tick = tickAtSeconds(map, s);
            expect(tick).toBeGreaterThanOrEqual(previous);
            previous = tick;
        }
    });

    it('extrapolates before the start, which the count-in needs', () => {
        const map = buildTempoMap(scoreWith({ tempos: [{ tick: 0, bpm: 120 }] }), 1, 100);
        expect(secondsAtTick(map, -1920)).toBeCloseTo(-2, 6);
    });

    it('scales every point by the practice tempo', () => {
        const score = scoreWith({
            tempos: [
                { tick: 0, bpm: 120 },
                { tick: 1920, bpm: 60 },
            ],
        });
        const full = buildTempoMap(score, 1, 100);
        const half = buildTempoMap(score, 0.5, 100);
        expect(secondsAtTick(half, 5760)).toBeCloseTo(secondsAtTick(full, 5760) * 2, 6);
    });

    it('reduces to a flat map for a score with no tempo data', () => {
        const map = buildTempoMap({ ...tinyScore, defaultBpm: null }, 1, 100);
        // Falls back to the supplied bpm, exactly as before v3.
        expect(secondsAtTick(map, 480)).toBeCloseTo(60 / 100, 6);
        expect(bpmAtTick(map, 99999)).toBeCloseTo(100, 6);
    });
});

describe('buildTempoMap against the per-boundary rescan it replaced', () => {
    const rescanningTempoMap = (score: ScoreData, scale: number, fallbackBpm: number): TempoMap => {
        const safeScale = scale > 0 && Number.isFinite(scale) ? scale : 1;
        const tempos = score.tempos ?? [];
        const holds = score.holds ?? [];

        const boundaries = new Set<number>([0]);
        for (const tempo of tempos) {
            boundaries.add(tempo.tick);
        }
        for (const hold of holds) {
            boundaries.add(hold.tick);
        }
        const ticks = [...boundaries].sort((a, b) => a - b);

        const bpmAt = (tick: number): number => {
            let bpm = score.defaultBpm ?? fallbackBpm;
            for (const tempo of tempos) {
                if (tempo.tick > tick) {
                    break;
                }
                bpm = tempo.bpm;
            }
            return bpm;
        };
        const holdBeatsAt = (tick: number): number => {
            let beats = 0;
            for (const hold of holds) {
                if (hold.tick === tick) {
                    beats = Math.max(beats, hold.beats);
                }
            }
            return beats;
        };

        const spt: number[] = [];
        const hold: number[] = [];
        const at: number[] = [];
        for (let i = 0; i < ticks.length; i++) {
            const tick = ticks[i] ?? 0;
            const bpm = Math.max(1, bpmAt(tick) * safeScale);
            spt.push(secondsPerTick(bpm));
            hold.push((holdBeatsAt(tick) * 60) / bpm);
            if (i === 0) {
                at.push(0);
            } else {
                const prev = i - 1;
                at.push((at[prev] ?? 0) + (hold[prev] ?? 0) + (tick - (ticks[prev] ?? 0)) * (spt[prev] ?? 0));
            }
        }
        return { ticks, spt, at, hold };
    };

    const scoreWith = (over: Partial<ScoreData>): ScoreData => ({ ...tinyScore, defaultBpm: 120, ...over });

    const denseScore = (n: number): ScoreData =>
        scoreWith({
            totalTicks: 480 * n + 960,
            tempos: Array.from({ length: n }, (_, i) => ({ tick: 480 * i + 1, bpm: 10 + ((199 * i) % 391) })),
            holds: Array.from({ length: n / 4 }, (_, i) => ({ tick: 1920 * i + 240, beats: 16 - (i % 16) })),
        });

    const tickReads = (build: typeof buildTempoMap, n: number): number => {
        const score = denseScore(n);
        let reads = 0;
        for (const mark of [...score.tempos!, ...score.holds!]) {
            const { tick } = mark;
            Object.defineProperty(mark, 'tick', {
                get: () => {
                    reads += 1;
                    return tick;
                },
            });
        }
        build(score, 1, 90);
        return reads;
    };

    it.each([
        { n: 64, marks: 80, rescanned: 4_032 },
        { n: 128, marks: 160, rescanned: 15_744 },
        { n: 256, marks: 320, rescanned: 62_208 },
        { n: 512, marks: 640, rescanned: 247_296 },
    ])('reads $marks marks at most ten times each, not $rescanned times in total', ({ n, marks, rescanned }) => {
        expect(tickReads(rescanningTempoMap, n)).toBe(rescanned);
        expect(tickReads(buildTempoMap, n)).toBeLessThanOrEqual(10 * marks);
    });

    const expectSameMap = (score: ScoreData, scale = 1): TempoMap => {
        const before = structuredClone(score);
        for (const marks of [score.tempos, score.holds]) {
            marks?.forEach((mark) => Object.freeze(mark));
            Object.freeze(marks);
        }
        const map = buildTempoMap(Object.freeze(score), scale, 90);
        expect(map).toStrictEqual(rescanningTempoMap(before, scale, 90));
        expect(score).toStrictEqual(before);
        return map;
    };

    it.each([0.5, 1, 2])('matches on a dense score at scale %s', (scale) => {
        expect(expectSameMap(denseScore(512), scale).ticks).toHaveLength(641);
    });

    it('matches on a sparse score', () => {
        const map = expectSameMap(scoreWith({ tempos: [{ tick: 7680, bpm: 60 }], holds: [{ tick: 1920, beats: 2 }] }));
        expect(map.ticks).toEqual([0, 1920, 7680]);
    });

    it('matches on a score from before tempo and hold data existed', () => {
        const legacy = scoreWith({ tempos: undefined, holds: undefined });
        expect(expectSameMap(legacy)).toEqual({ ticks: [0], spt: [secondsPerTick(120)], at: [0], hold: [0] });
        expect(expectSameMap({ ...legacy, defaultBpm: null }).spt).toEqual([secondsPerTick(90)]);
    });

    it.each([0, -1, NaN, Infinity])('treats the invalid scale %s as full speed', (scale) => {
        expect(expectSameMap(denseScore(64), scale)).toStrictEqual(buildTempoMap(denseScore(64), 1, 90));
    });

    it('takes the last tempo and the longest hold at a shared tick', () => {
        const map = expectSameMap(
            scoreWith({
                tempos: [
                    { tick: 960, bpm: 200 },
                    { tick: 960, bpm: 60 },
                ],
                holds: [
                    { tick: 960, beats: 1 },
                    { tick: 960, beats: 3 },
                    { tick: 960, beats: 2 },
                ],
            }),
        );
        expect(map.ticks).toEqual([0, 960]);
        expect(map.spt[1]).toBe(secondsPerTick(60));
        expect(map.hold[1]).toBe(3);
    });

    it('carries the tempo in force through a hold with no tempo mark', () => {
        const map = expectSameMap(scoreWith({ tempos: [{ tick: 0, bpm: 60 }], holds: [{ tick: 960, beats: 2 }] }));
        expect(map).toEqual({ ticks: [0, 960], spt: [1 / 480, 1 / 480], at: [0, 2], hold: [0, 2] });
    });

    it('matches on marks that are out of tick order', () => {
        expectSameMap(
            scoreWith({
                tempos: [
                    { tick: 3000, bpm: 72 },
                    { tick: 0, bpm: 120 },
                    { tick: 9000, bpm: 144 },
                    { tick: 6000, bpm: 50 },
                ],
                holds: [
                    { tick: 6000, beats: 2 },
                    { tick: 1920, beats: 1 },
                ],
            }),
        );
    });

    it.each([
        { scale: 0.5, arrival: 4, pause: 2, tickSeconds: 1 / 480 },
        { scale: 1, arrival: 2, pause: 1, tickSeconds: 1 / 960 },
        { scale: 2, arrival: 1, pause: 0.5, tickSeconds: 1 / 1920 },
    ])('keeps both clocks in step around a hold at scale $scale', ({ scale, arrival, pause, tickSeconds }) => {
        const score = scoreWith({ tempos: [{ tick: 3840, bpm: 60 }], holds: [{ tick: 1920, beats: 2 }] });
        const map = buildTempoMap(score, scale, 90);
        const resumed = arrival + pause;

        const secondsByTick: [number, number][] = [
            [-1920, -arrival],
            [0, 0],
            [1920, arrival],
            [1921, resumed + tickSeconds],
            [3840, resumed + arrival],
            [4320, resumed + arrival + 960 * tickSeconds],
        ];
        for (const [tick, seconds] of secondsByTick) {
            expect(secondsAtTick(map, tick)).toBeCloseTo(seconds, 9);
            expect(tickAtSeconds(map, seconds)).toBeCloseTo(tick, 6);
        }

        for (const held of [0, 0.25, 0.5, 0.99, 1]) {
            expect(tickAtSeconds(map, arrival + held * pause)).toBe(1920);
        }
        expect(tickAtSeconds(map, resumed + tickSeconds / 2)).toBeCloseTo(1920.5, 6);

        const rescanned = rescanningTempoMap(score, scale, 90);
        for (let tick = -1920; tick <= 5760; tick += 1) {
            const seconds = secondsAtTick(rescanned, tick);
            expect(secondsAtTick(map, tick)).toBe(seconds);
            expect(tickAtSeconds(map, seconds)).toBe(tickAtSeconds(rescanned, seconds));
        }
    });
});

describe('measureIndexAtPagePoint with repeats', () => {
    // Measures 0-2 of tinyScore performed a second time at later ticks, with
    // the same geometry — what an unrolled repeat looks like.
    const shift = tinyScore.totalTicks;
    const repeated: ScoreData = {
        ...tinyScore,
        measures: [
            ...tinyScore.measures.map((m, i) => ({ ...m, srcIndex: i })),
            ...tinyScore.measures.slice(0, 3).map((m, i) => ({ ...m, srcIndex: i, tick: m.tick + shift })),
        ].sort((a, b) => a.tick - b.tick),
    };
    const inM1 = tinyScore.measures[1]!;
    const sys0 = tinyScore.systems[inM1.sys]!;
    const nx = (inM1.x0 + inM1.x1) / 2;
    const ny = (sys0.y0 + sys0.y1) / 2;

    it('keeps first-match behaviour when no playhead position is given', () => {
        const i = measureIndexAtPagePoint(repeated, inM1.page, nx, ny);
        expect(repeated.measures[i]?.tick).toBe(inM1.tick);
    });

    it('picks the pass nearest the playhead', () => {
        const second = measureIndexAtPagePoint(repeated, inM1.page, nx, ny, shift + inM1.tick);
        expect(repeated.measures[second]?.tick).toBe(shift + inM1.tick);

        const first = measureIndexAtPagePoint(repeated, inM1.page, nx, ny, inM1.tick);
        expect(repeated.measures[first]?.tick).toBe(inM1.tick);
    });

    it('stays on the pass being played late in a bar that repeats straight away', () => {
        const last = tinyScore.measures[8]!;
        const vamp: ScoreData = {
            ...tinyScore,
            measures: [...tinyScore.measures, { ...last, srcIndex: 8, tick: last.tick + last.dTicks }],
        };
        const tap = (tick: number) => measureIndexAtPagePoint(vamp, 1, 0.7, 0.5, tick);
        expect([12480, 13199, 13201, 13919].map(tap)).toEqual([8, 8, 8, 8]);
        expect([13920, 15359].map(tap)).toEqual([9, 9]);
    });

    it('stays on the pass being played when another bar of it is tapped', () => {
        const srcIndices = [0, 1, 2, 3, 1, 2, 4, 5];
        let tick = 0;
        const measures = srcIndices.map((srcIndex) => {
            const measure = { ...tinyScore.measures[srcIndex]!, srcIndex, tick };
            tick += measure.dTicks;
            return measure;
        });
        const endings: ScoreData = { ...tinyScore, totalTicks: tick, measures };
        const tapBar = (srcIndex: number, during: number) => {
            const { page, sys, x0, x1 } = tinyScore.measures[srcIndex]!;
            const { y0, y1 } = tinyScore.systems[sys]!;
            const { tick: start, dTicks } = measures[during]!;
            return measureIndexAtPagePoint(endings, page, (x0 + x1) / 2, (y0 + y1) / 2, start + dTicks - 1);
        };
        expect(tapBar(1, 3)).toBe(1);
        expect(tapBar(2, 4)).toBe(5);
        expect(tapBar(1, 6)).toBe(4);
        expect(tapBar(3, 6)).toBe(3);
        expect(tapBar(4, 2)).toBe(6);
    });

    it('still misses cleanly off any system', () => {
        expect(measureIndexAtPagePoint(repeated, inM1.page, nx, 0.999, 0)).toBe(-1);
    });
});

describe('measureIndexAtPagePoint on a shared barline', () => {
    const [left, right] = [tinyScore.measures[3]!, tinyScore.measures[4]!];
    const edge = right.x0;
    const ny = 0.49;
    const marked = (measure: ScoreMeasure, ...columns: number[]): ScoreMeasure => ({
        ...measure,
        sl: columns.map((x, i) => ({ t: i * 480, x })),
    });
    const leftPlain = marked(left, 0.17);
    const leftOwns = marked(left, 0.17, edge);
    const rightPlain = marked(right, 0.6);
    const rightOwns = marked(right, edge);

    const perform = (bars: ScoreMeasure[], srcIndices = bars.map((_, i) => i)): ScoreData => {
        let totalTicks = 0;
        const performed = bars.map((bar, i) => {
            const tick = totalTicks;
            totalTicks += bar.dTicks;
            return { ...bar, tick, srcIndex: srcIndices[i]! };
        });
        return { ...tinyScore, measures: performed, totalTicks };
    };
    const tapEdge = (score: ScoreData, playingBar: number, y = ny) =>
        measureIndexAtPagePoint(score, 0, edge, y, score.measures[playingBar]!.tick);

    it('picks the only bar that prints a column there, wherever the playhead is', () => {
        const rightOwned = perform([leftPlain, rightOwns]);
        const leftOwned = perform([leftOwns, rightPlain]);
        expect([0, 1].map((playing) => tapEdge(rightOwned, playing))).toEqual([1, 1]);
        expect([0, 1].map((playing) => tapEdge(leftOwned, playing))).toEqual([0, 0]);
    });

    it('picks the marked bar of the pass being played', () => {
        const twice = [0, 1, 0, 1];
        const rightOwned = perform([leftPlain, rightOwns, leftPlain, rightOwns], twice);
        const leftOwned = perform([leftOwns, rightPlain, leftOwns, rightPlain], twice);
        expect([0, 1, 2, 3].map((playing) => tapEdge(rightOwned, playing))).toEqual([1, 1, 3, 3]);
        expect([0, 1, 2, 3].map((playing) => tapEdge(leftOwned, playing))).toEqual([0, 0, 2, 2]);
    });

    it('never leaves the pass being played for a marked ending it skips', () => {
        const opening = { ...leftPlain, x1: 0.3 };
        const body = marked({ ...left, x0: 0.3 }, 0.35);
        const secondEnding = { ...rightOwns, sys: 0 };
        const endings = perform([opening, body, rightOwns, opening, body, secondEnding], [0, 1, 2, 0, 1, 3]);
        expect([1, 4].map((playing) => tapEdge(endings, playing))).toEqual([2, 4]);
    });

    it('keeps the nearest bar when the pass being played has neither', () => {
        const elsewhere = { ...leftPlain, sys: 0 };
        const score = perform([elsewhere, elsewhere, elsewhere, elsewhere, leftPlain, rightOwns], [0, 1, 0, 1, 2, 3]);
        expect(tapEdge(score, 1)).toBe(4);
        expect(tapEdge(score, 3)).toBe(5);
    });

    it('keeps the first match when no playhead position is given', () => {
        expect(measureIndexAtPagePoint(perform([leftPlain, rightOwns]), 0, edge, ny)).toBe(0);
    });

    it('keeps the nearest bar where two systems both contain the tap', () => {
        const score = perform([leftPlain, rightOwns]);
        const stacked = (y0: number): ScoreData => ({
            ...score,
            systems: [
                { page: 0, y0, y1: 0.9 },
                { page: 0, y0: 0.4, y1: 0.58 },
            ],
        });
        expect(tapEdge(stacked(0.58), 0, 0.57)).toBe(1);
        expect(tapEdge(stacked(0.58), 0, 0.58)).toBe(0);
        expect(tapEdge(stacked(0.5), 0, 0.55)).toBe(0);
    });

    it.each([
        ['both bars print a column there', leftOwns, rightOwns],
        ['neither bar prints a column there', leftPlain, rightPlain],
        ['neither bar has columns', left, right],
        ['the column is only close to the barline', leftPlain, marked(right, edge + 1e-9)],
        ['the bars overlap', { ...leftPlain, x1: 0.51 }, rightOwns],
    ])('keeps the nearest bar when %s', (_case, first, second) => {
        const score = perform([first, second]);
        expect([0, 1].map((playing) => tapEdge(score, playing))).toEqual([0, 1]);
    });

    it.each([
        ['a gap separates the bars', { ...rightOwns, x0: 0.51 }],
        ['the next bar is on another system', { ...rightOwns, sys: 0 }],
    ])('keeps the only bar under the tap when %s', (_case, second) => {
        expect(tapEdge(perform([leftPlain, second]), 0)).toBe(0);
    });

    it('ignores columns printed on another page', () => {
        const score: ScoreData = {
            ...tinyScore,
            measures: tinyScore.measures.map((measure, i) => (i === 4 ? marked(measure, edge) : measure)),
        };
        const tapPage = (page: number, playing: number) =>
            measureIndexAtPagePoint(score, page, edge, ny, score.measures[playing]!.tick);
        expect([tapPage(0, 3), tapPage(1, 3), tapPage(1, 8), tapPage(2, 3)]).toEqual([4, 7, 8, -1]);
    });
});
