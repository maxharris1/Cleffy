import type { LoopRegion } from '@/features/playback/PlaybackEngine';
import { measureIndexAtTick, xAtTickInMeasure } from '@/features/playback/scoreTime';
import type { ScoreData, ScoreNote } from '@/types/scoreData';

export interface StudioKeyEvent {
    readonly noteIndex: number;
    readonly pitch: number;
    readonly hand: ScoreNote['h'];
    readonly startTick: number;
    readonly endTick: number;
}

export interface StudioSnapshot {
    readonly tick: number;
    readonly performedIndex: number;
    readonly printedIndex: number;
    readonly pageAnchor: Readonly<{ pageIndex: number; systemIndex: number; x: number }> | null;
    readonly active: readonly StudioKeyEvent[];
    readonly upcoming: readonly StudioKeyEvent[];
}

const endIndexes = new WeakMap<readonly ScoreNote[], Float64Array>();

const subtreeEndTicks = (notes: readonly ScoreNote[]): Float64Array => {
    const cached = endIndexes.get(notes);
    if (cached) {
        return cached;
    }

    const ends = new Float64Array(notes.length);
    const indexRange = (lo: number, hi: number): number => {
        if (lo >= hi) {
            return 0;
        }
        const mid = (lo + hi) >>> 1;
        const note = notes[mid]!;
        const end = Math.max(note.t + note.d, indexRange(lo, mid), indexRange(mid + 1, hi));
        ends[mid] = end;
        return end;
    };
    indexRange(0, notes.length);
    endIndexes.set(notes, ends);
    return ends;
};

export const studioSnapshotAt = (
    score: ScoreData,
    tick: number,
    lookaheadTicks: number,
    loop: LoopRegion | null = null,
    audibleFromTick = loop?.startTick ?? 0,
): StudioSnapshot => {
    const { notes, measures } = score;
    const ends = subtreeEndTicks(notes);
    const endTick = Math.min(loop?.endTick ?? score.totalTicks, score.totalTicks);
    const horizon = tick + lookaheadTicks;
    const active: StudioKeyEvent[] = [];
    const upcoming: StudioKeyEvent[] = [];

    const visit = (lo: number, hi: number): void => {
        if (lo >= hi) {
            return;
        }
        const mid = (lo + hi) >>> 1;
        if (ends[mid]! <= tick) {
            return;
        }

        const note = notes[mid]!;
        if (note.t < audibleFromTick) {
            visit(mid + 1, hi);
            return;
        }
        visit(lo, mid);
        const started = note.t <= tick;
        if (note.t >= endTick || (!started && note.t >= horizon)) {
            return;
        }

        if (note.t + note.d > tick) {
            const events = started ? active : upcoming;
            events.push({
                noteIndex: mid,
                pitch: note.p,
                hand: note.h,
                startTick: note.t,
                endTick: Math.min(note.t + note.d, endTick),
            });
        }
        visit(mid + 1, hi);
    };
    if (tick < endTick) {
        visit(0, notes.length);
    }

    const performedIndex = measureIndexAtTick(measures, tick);
    const measure = measures[performedIndex];
    return {
        tick,
        performedIndex,
        printedIndex: measure?.srcIndex ?? performedIndex,
        pageAnchor:
            measure && measure.page >= 0 && score.systems[measure.sys]
                ? { pageIndex: measure.page, systemIndex: measure.sys, x: xAtTickInMeasure(measure, tick) }
                : null,
        active,
        upcoming,
    };
};
