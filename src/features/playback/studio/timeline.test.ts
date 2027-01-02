import { describe, expect, it, vi } from 'vitest';

import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { studioPitchRange, studioSnapshotAt } from '@/features/playback/studio/timeline';
import { HAND_LH, HAND_RH, type ScoreData, type ScoreNote } from '@/types/scoreData';

describe('studioSnapshotAt', () => {
    it('separates active chords in both hands from upcoming strikes on the same key', () => {
        const score: ScoreData = {
            ...tinyScore,
            notes: [
                { t: 0, d: 240, p: 60, h: HAND_RH },
                { t: 0, d: 480, p: 64, h: HAND_RH },
                { t: 0, d: 960, p: 48, h: HAND_LH },
                { t: 240, d: 120, p: 60, h: HAND_RH },
                { t: 360, d: 120, p: 60, h: HAND_RH },
            ],
        };
        const frame = studioSnapshotAt(score, 239.5, 240);
        expect(frame.active).toEqual([
            { noteIndex: 0, pitch: 60, hand: HAND_RH, startTick: 0, endTick: 240 },
            { noteIndex: 1, pitch: 64, hand: HAND_RH, startTick: 0, endTick: 480 },
            { noteIndex: 2, pitch: 48, hand: HAND_LH, startTick: 0, endTick: 960 },
        ]);
        expect(frame.upcoming).toEqual([
            { noteIndex: 3, pitch: 60, hand: HAND_RH, startTick: 240, endTick: 360 },
            { noteIndex: 4, pitch: 60, hand: HAND_RH, startTick: 360, endTick: 480 },
        ]);
        const strike = studioSnapshotAt(score, 240, 120);
        expect(strike.active).toEqual([...frame.active.slice(1), frame.upcoming[0]]);
        expect(strike.upcoming).toEqual([]);
    });

    it('keeps a tied note active across the barline even with zero lookahead', () => {
        expect(studioSnapshotAt(tinyScore, 4320, 0)).toMatchObject({
            tick: 4320,
            performedIndex: 3,
            printedIndex: 3,
            pageAnchor: { pageIndex: 0, systemIndex: 1, x: 0.08 },
            active: [
                { pitch: 81, hand: HAND_RH, startTick: 2400, endTick: 6240 },
                { pitch: 48, hand: HAND_LH, startTick: 4320, endTick: 6240 },
            ],
            upcoming: [],
        });
    });

    it('excludes pre-loop tails and clips both active and upcoming notes to the exclusive end', () => {
        const loop = { startTick: 4320, endTick: 6240 };
        expect(studioSnapshotAt(tinyScore, 4320, 4000, loop)).toMatchObject({
            active: [{ pitch: 48, startTick: 4320, endTick: 6240 }],
            upcoming: [],
        });
        expect(studioSnapshotAt(tinyScore, 6240, 4000, loop)).toMatchObject({ active: [], upcoming: [] });
        const shorter = { startTick: 2400, endTick: 5000 };
        expect(studioSnapshotAt(tinyScore, 4319, 4000, shorter)).toMatchObject({
            active: [{ endTick: 5000 }, { endTick: 4320 }],
            upcoming: [{ startTick: 4320, endTick: 5000 }],
        });
        expect(studioSnapshotAt(tinyScore, 5000, 4000, shorter)).toMatchObject({ active: [], upcoming: [] });
        expect(studioSnapshotAt(tinyScore, tinyScore.totalTicks, 4000)).toMatchObject({ active: [], upcoming: [] });
    });

    it('matches fresh queries after a backward seek and a loop restart', () => {
        const loop = { startTick: 480, endTick: 6240 };
        for (const tick of [480, 6000, 1440, 6239.5, 480]) {
            expect(studioSnapshotAt(tinyScore, tick, 3000, loop)).toEqual(
                studioSnapshotAt(structuredClone(tinyScore), tick, 3000, loop),
            );
        }
    });

    it('keeps both passes of a printed bar distinct and leaves absent page geometry missing', () => {
        const bar = {
            n: 7,
            srcIndex: 0,
            tick: 0,
            dTicks: 480,
            page: 0,
            sys: 0,
            x0: 0.1,
            x1: 0.5,
            sl: [{ t: 240, x: 0.4 }],
        };
        const score = {
            ...tinyScore,
            version: 3,
            measures: [bar, { ...bar, tick: 480 }, { ...bar, tick: 960, srcIndex: 1, page: -1, sys: -1 }],
        };
        const first = studioSnapshotAt(score, 240, 100);
        expect(first).toMatchObject({ performedIndex: 0, printedIndex: 0, pageAnchor: { x: 0.4 } });
        expect(studioSnapshotAt(score, 720, 100)).toMatchObject({
            performedIndex: 1,
            printedIndex: 0,
            pageAnchor: first.pageAnchor,
        });
        expect(studioSnapshotAt(score, 960, 100)).toMatchObject({
            performedIndex: 2,
            printedIndex: 1,
            pageAnchor: null,
        });
    });

    it('returns no measure or page anchor when the score has no bars', () => {
        expect(studioSnapshotAt({ ...tinyScore, measures: [], notes: [] }, 0, 480)).toEqual({
            tick: 0,
            performedIndex: -1,
            printedIndex: -1,
            pageAnchor: null,
            active: [],
            upcoming: [],
        });
    });

    it('shows the muted staff at the playback clock position', () => {
        const engine = new PlaybackEngine({ score: tinyScore, bpm: 90, onStatus: vi.fn() });
        engine.seek(480);
        const before = studioSnapshotAt(tinyScore, engine.getPositionTicks(), 2000);
        engine.setHandMuted(HAND_LH, true);
        const muted = studioSnapshotAt(tinyScore, engine.getPositionTicks(), 2000);
        expect(muted).toEqual(before);
        expect(muted.active.some((event) => event.hand === HAND_LH)).toBe(true);
        expect(muted.upcoming.some((event) => event.hand === HAND_LH)).toBe(true);
        engine.destroy();
    });

    it('bounds note reads on repeated queries with distant sustains among 32,768 notes', () => {
        const totalTicks = 32768;
        let reads = 0;
        const notes = Array.from({ length: totalTicks }, (_, t): ScoreNote => ({
            t,
            d: t === 0 || t === 100 ? totalTicks - t : 1,
            p: 60,
            h: HAND_RH,
        }));
        const score = {
            ...tinyScore,
            totalTicks,
            notes: new Proxy(notes, {
                get(target, key, receiver) {
                    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
                    return Reflect.get(target, key, receiver);
                },
            }),
        };
        studioSnapshotAt(score, 0, 1);
        for (const tick of [32000, 16000, 30000]) {
            reads = 0;
            const frame = studioSnapshotAt(score, tick, 3);
            expect(frame.active.map((event) => event.startTick)).toEqual([0, 100, tick]);
            expect(frame.upcoming.map((event) => event.startTick)).toEqual([tick + 1, tick + 2]);
            expect(reads).toBeLessThan(150);
        }
    });
});

const frozenScore = (notes: readonly ScoreNote[]): ScoreData => ({
    ...tinyScore,
    notes: Object.freeze(notes.map((note) => Object.freeze({ ...note }))) as ScoreNote[],
});

const noteAt = (t: number, p: number, h: ScoreNote['h'] = HAND_RH, d = 480): ScoreNote => ({ t, d, p, h });

const countedNotes = (notes: ScoreNote[]) => {
    let reads = 0;
    const proxy = new Proxy(notes, {
        get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
        },
    });
    return {
        proxy,
        get reads() {
            return reads;
        },
        reset: () => {
            reads = 0;
        },
    };
};

describe('studioPitchRange', () => {
    it('reports the inclusive playable extent and null when none qualify', () => {
        expect(
            studioPitchRange(
                frozenScore([
                    noteAt(0, 64, HAND_RH),
                    noteAt(0, 48, HAND_LH),
                    noteAt(480, 72, HAND_RH),
                    noteAt(960, 55, HAND_LH),
                ]),
            ),
        ).toEqual({ lowest: 48, highest: 72 });

        expect(studioPitchRange(frozenScore([noteAt(0, 60, HAND_RH)]))).toEqual({ lowest: 60, highest: 60 });
        expect(studioPitchRange(frozenScore([]))).toBeNull();

        expect(
            studioPitchRange(
                frozenScore([
                    noteAt(0, 48, HAND_LH),
                    noteAt(480, 48, HAND_LH),
                    noteAt(960, 60, HAND_RH),
                    noteAt(1440, 72, HAND_RH),
                    noteAt(1920, 72, HAND_RH),
                ]),
            ),
        ).toEqual({ lowest: 48, highest: 72 });

        expect(
            studioPitchRange(
                frozenScore([noteAt(0, 60, HAND_RH), noteAt(480, 21, HAND_LH), noteAt(960, 108, HAND_RH)]),
            ),
        ).toEqual({ lowest: 21, highest: 108 });

        expect(
            studioPitchRange(
                frozenScore([
                    noteAt(0, 20, HAND_LH),
                    noteAt(480, 109, HAND_RH),
                    noteAt(960, 60.5, HAND_RH),
                    noteAt(1440, Number.NaN, HAND_RH),
                    noteAt(1920, -1, HAND_LH),
                    noteAt(2400, Number.POSITIVE_INFINITY, HAND_RH),
                    noteAt(2880, 48, HAND_LH),
                    noteAt(3360, 72, HAND_RH),
                ]),
            ),
        ).toEqual({ lowest: 48, highest: 72 });

        expect(
            studioPitchRange(
                frozenScore([
                    noteAt(0, 20, HAND_LH),
                    noteAt(480, 109, HAND_RH),
                    noteAt(960, 60.5, HAND_RH),
                    noteAt(1440, Number.NaN, HAND_RH),
                    noteAt(1920, -1, HAND_LH),
                ]),
            ),
        ).toBeNull();

        expect(studioPitchRange(frozenScore([noteAt(0, 21, HAND_LH, 0), noteAt(480, 108, HAND_RH, -10)]))).toEqual({
            lowest: 21,
            highest: 108,
        });
    });

    it('shares one index build between snapshots and the pitch range', () => {
        const makeNotes = (): ScoreNote[] =>
            Array.from({ length: 4096 }, (_, i) => ({
                t: i,
                d: 1,
                p: i === 2500 ? 21 : i === 3800 ? 108 : 60,
                h: i % 2 === 0 ? HAND_LH : HAND_RH,
            }));

        const snapshotFirst = countedNotes(makeNotes());
        const scoreA: ScoreData = { ...tinyScore, totalTicks: 4096, notes: snapshotFirst.proxy };
        studioSnapshotAt(scoreA, 0, 4);
        snapshotFirst.reset();
        const rangeA = studioPitchRange(scoreA);
        expect(rangeA).toEqual({ lowest: 21, highest: 108 });
        expect(snapshotFirst.reads).toBe(0);
        expect(studioPitchRange(scoreA)).toBe(rangeA);
        expect(snapshotFirst.reads).toBe(0);

        const rangeFirst = countedNotes(makeNotes());
        const scoreB: ScoreData = { ...tinyScore, totalTicks: 4096, notes: rangeFirst.proxy };
        expect(studioPitchRange(scoreB)).toEqual({ lowest: 21, highest: 108 });
        expect(rangeFirst.reads).toBe(4096);
        rangeFirst.reset();
        const frame = studioSnapshotAt(scoreB, 2000, 3);
        expect(frame.active.map((event) => event.startTick)).toEqual([2000]);
        expect(frame.upcoming.map((event) => event.startTick)).toEqual([2001, 2002]);
        expect(rangeFirst.reads).toBeLessThan(150);
    });
});
