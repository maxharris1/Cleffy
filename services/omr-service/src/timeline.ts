/**
 * Tick math shared by the parser, the repeat expansion and the page-range merge.
 * The app's tests import the merge without this service's packages, so nothing
 * here may import the MusicXML parser.
 */
import type { MovementTempoFacts } from './mergeScoreData.js';
import { TICKS_PER_QUARTER } from './scoreData.js';
import type { ScoreTempo } from './scoreData.js';

/** How far a rit./accel. bends the pulse, and how long it runs unbounded. */
const RITARDANDO_FACTOR = 0.75;
const ACCELERANDO_FACTOR = 1.25;
const GRADUAL_TEMPO_BARS = 4;

/** Notated bar length of a signature, in ticks. */
export const barTicksOf = (sig: { num: number; den: number }): number =>
    Math.max(1, Math.round(sig.num * ((TICKS_PER_QUARTER * 4) / sig.den)));

type TempoMark =
    { kind: 'abs'; bpm: number; src: 'sound' | 'metronome' | 'word' } | { kind: 'rit' | 'accel' | 'atempo' };

/** One printed bar as tempo resolution sees it. */
export interface TempoBar {
    opensMovement: boolean;
    dTicks: number;
    sig: { num: number; den: number };
    /** `rel` is ticks from the barline. A mark past the last note sits at the next bar's tick. */
    marks: Array<TempoMark & { rel: number }>;
}

/** What decides whether a printed bar is padded to a full one. */
export interface BarFill {
    opensMovement: boolean;
    /** Length of the written music, before any padding. */
    contentTicks: number;
    /** Length of a full bar in the meter in force. */
    expectedTicks: number;
    isPickup: boolean;
    repeatForward: boolean;
    repeatBackward: boolean;
}

const fillOneBar = (a: BarFill, b: BarFill): boolean =>
    a.contentTicks > 0 &&
    b.contentTicks > 0 &&
    a.expectedTicks === b.expectedTicks &&
    a.contentTicks + b.contentTicks === a.expectedTicks;

const isBarSplitByRepeat = (a: BarFill, b: BarFill): boolean =>
    a.repeatBackward && (b.repeatForward || b.isPickup) && fillOneBar(a, b);

/**
 * Indexes of the short bars that need padding. A closing bar that completes its
 * movement's pickup is short as written, and so are the halves of a bar split by a repeat.
 */
export const underfullBars = (bars: readonly BarFill[]): Set<number> => {
    const underfull = new Set<number>();
    let opening = 0;
    bars.forEach((bar, i) => {
        if (bar.opensMovement) {
            opening = i;
        }
        if (bar.isPickup || bar.contentTicks <= 0 || bar.contentTicks >= bar.expectedTicks) {
            return;
        }
        const first = bars[opening]!;
        const previous = i > opening ? bars[i - 1] : undefined;
        const next = bars[i + 1]?.opensMovement ? undefined : bars[i + 1];
        const completesPickup = !next && first.isPickup && fillOneBar(first, bar);
        const isHalf =
            (previous !== undefined && isBarSplitByRepeat(previous, bar)) ||
            (next !== undefined && isBarSplitByRepeat(bar, next));
        if (!completesPickup && !isHalf) {
            underfull.add(i);
        }
    });
    return underfull;
};

/**
 * Turn one movement's tempo marks into a stepwise map.
 *
 * Gradual changes are pre-discretized here, one point per beat, rather than
 * represented as ramps in the schema. That keeps the reader's tick-to-seconds
 * conversion a plain prefix sum — exactly invertible, with no closed-form
 * integral to get wrong — and puts the only awkward arithmetic somewhere it can
 * be tested in isolation. At one point per beat the steps are inaudible.
 */
export const resolveTempos = (
    bars: readonly TempoBar[],
    startTick: number,
    warnings: Set<string>,
): { tempos: ScoreTempo[]; facts: MovementTempoFacts; endTick: number } => {
    let endTick = startTick;
    const barStarts: number[] = [];
    const marks: Array<TempoMark & { tick: number }> = [];
    for (const bar of bars) {
        barStarts.push(endTick);
        for (const mark of bar.marks) {
            marks.push({ ...mark, tick: endTick + mark.rel });
        }
        endTick += bar.dTicks;
    }
    const sigAtTick = (tick: number): { num: number; den: number } =>
        (bars[barStarts.filter((start) => start <= tick).length - 1] ?? bars[0])?.sig ?? { num: 4, den: 4 };

    // A printed number anywhere in the movement beats a word everywhere in it.
    const hasPrinted = marks.some((m) => m.kind === 'abs' && m.src !== 'word');
    const usable = marks
        .filter((m) => !(m.kind === 'abs' && m.src === 'word' && hasPrinted))
        .slice()
        .sort((a, b) => a.tick - b.tick);
    const firstRate = usable.find((m) => m.kind === 'abs')?.tick ?? Number.POSITIVE_INFINITY;
    const lastRelative = usable.filter((m) => m.kind !== 'abs' && m.tick < firstRate).at(-1);
    const facts: MovementTempoFacts = {
        firstMeasure: 0,
        printed: hasPrinted,
        worded: marks.some((m) => m.kind === 'abs' && m.src === 'word'),
        lastRelativeBeforeRate: lastRelative
            ? [...barStarts, endTick].filter((start) => start <= lastRelative.tick).length - 1
            : null,
        markedDownbeats: barStarts.flatMap((start, bar) => (usable.some((m) => m.tick === start) ? [bar] : [])),
        endsOnWord: usable.some((m) => m.kind === 'abs' && m.src === 'word' && m.tick >= endTick),
        rampOpenAtEnd: false,
    };
    if (usable.some((m) => m.kind === 'abs' && m.src === 'word')) {
        warnings.add('tempo_inferred');
    }

    const out: ScoreTempo[] = [];
    const push = (tick: number, bpm: number, src?: ScoreTempo['src']): void => {
        const rounded = Math.round(Math.min(400, Math.max(10, bpm)));
        // Returning to a rate already in force must not take over the mark that set it.
        if (src === 'ramp' && out.at(-1)?.bpm === rounded) {
            return;
        }
        if (out.at(-1)?.tick === tick) {
            out.pop();
        }
        if (out.at(-1)?.bpm === rounded) {
            return;
        }
        out.push({ tick, bpm: rounded, ...(src ? { src } : {}) });
    };

    let current: number | null = null;
    /** The last tempo that was actually printed — what "a tempo" returns to. */
    let steady: number | null = null;

    for (let i = 0; i < usable.length; i++) {
        const mark = usable[i];
        if (!mark) {
            continue;
        }
        if (mark.kind === 'abs') {
            push(mark.tick, mark.bpm, mark.src);
            current = mark.bpm;
            steady = mark.bpm;
            continue;
        }
        if (mark.kind === 'atempo') {
            if (steady !== null) {
                push(mark.tick, steady, 'ramp');
                current = steady;
            }
            continue;
        }
        if (current === null) {
            // A rit. before any tempo is known has nothing to bend.
            continue;
        }
        const next = usable[i + 1];
        const limit = mark.tick + GRADUAL_TEMPO_BARS * barTicksOf(sigAtTick(mark.tick));
        const naturalEnd = Math.min(limit, next ? next.tick : Number.POSITIVE_INFINITY);
        const spanEnd = Math.min(endTick, naturalEnd);
        facts.rampOpenAtEnd = endTick < naturalEnd;
        const step = Math.max(1, Math.round((TICKS_PER_QUARTER * 4) / sigAtTick(mark.tick).den));
        const from: number = current;
        const target: number = from * (mark.kind === 'rit' ? RITARDANDO_FACTOR : ACCELERANDO_FACTOR);
        // Reach the target on the LAST beat inside the span, not at its edge:
        // a rit. is at its slowest just before the a tempo, and a point sitting
        // exactly on the next mark would be overwritten by it anyway.
        const reachBy = Math.max(step, spanEnd - mark.tick - step);
        for (let tick = mark.tick + step; tick < spanEnd; tick += step) {
            const progress = Math.min(1, (tick - mark.tick) / reachBy);
            push(tick, from + (target - from) * progress, 'ramp');
        }
        current = target;
    }
    return { tempos: out, facts, endTick };
};

/**
 * State events (time/key/clef/tempo) describe what is in force from a tick
 * onward, so they cannot simply be copied: a jump can land in the middle of a
 * span. Walk the performance and re-emit whenever the value in force at a
 * segment's start differs from what the performed timeline last said.
 */
export const remapStateEvents = <T extends { tick: number }>(
    events: readonly T[],
    segments: ReadonlyArray<{ srcTick: number; dTicks: number; destTick: number }>,
): T[] => {
    if (events.length === 0) {
        return [];
    }
    const sorted = [...events].sort((a, b) => a.tick - b.tick);
    const inForceAt = (tick: number): T | undefined => {
        let found: T | undefined;
        for (const e of sorted) {
            if (e.tick > tick) {
                break;
            }
            found = e;
        }
        return found;
    };

    const out: T[] = [];
    let emitted: T | undefined;
    for (const seg of segments) {
        const active = inForceAt(seg.srcTick);
        if (active && active !== emitted) {
            out.push({ ...active, tick: seg.destTick });
            emitted = active;
        }
        // Anything changing strictly inside this bar keeps its offset.
        for (const e of sorted) {
            if (e.tick > seg.srcTick && e.tick < seg.srcTick + seg.dTicks) {
                out.push({ ...e, tick: seg.destTick + (e.tick - seg.srcTick) });
                emitted = e;
            }
        }
    }
    return out;
};
