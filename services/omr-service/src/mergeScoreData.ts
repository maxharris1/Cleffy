import { ERROR_CODES, JobError } from './errors.js';
import { activeTimeSigAt } from './seamCompare.js';
import { SCORE_DATA_VERSION, TICKS_PER_QUARTER, scoreDataSchema } from './scoreData.js';
import type { ScoreData, ScoreTempo, ScoreTimeSig } from './scoreData.js';
import { remapStateEvents, resolveTempos, underfullBars } from './timeline.js';
import type { BarFill, TempoBar } from './timeline.js';

/**
 * What one movement's tempo marks say about music outside its page range.
 */
export interface MovementTempoFacts {
    /** Index in `measures` of the movement's first bar. */
    firstMeasure: number;
    /** A numeric rate is printed. */
    printed: boolean;
    /** A rate was read from a heading, even one that a printed number then overruled. */
    worded: boolean;
    /**
     * Index in `measures` of the last rit., accel. or "a tempo" before the movement's
     * first rate. It needs a rate from earlier music. A mark past the last note counts
     * as in the next movement's first bar, where it takes effect.
     */
    lastRelativeBeforeRate: number | null;
    /** Indexes in `measures` of the bars that open with a mark, which ends any gradual change before it. */
    markedDownbeats: number[];
    /** A heading at the very end, past the last note, sets a rate that only the next movement plays. */
    endsOnWord: boolean;
    /** The music ran out while a gradual change was still in progress. */
    rampOpenAtEnd: boolean;
}

export const NOTE_WARNING_CODES = ['uncertain_timed_note', 'dropped_pitch'] as const;
export type NoteWarningCode = (typeof NOTE_WARNING_CODES)[number];

/** Printed measure indices holding each code's notes, sorted; -1 is past the lead timeline. */
export type NoteWarningMeasures = Partial<Record<NoteWarningCode, number[]>>;

export interface ScoreDataPart {
    score: ScoreData;
    pages: 'pdf' | 'shard';
    /** 1-based inclusive Audiveris sheet range this part was transcribed from. */
    sheets: { from: number; to: number };
    /** Unresolved tie-starts at end of this part's MusicXML (from parse). */
    openTiesAtEnd?: number;
    returnWithoutOpening?: number;
    movementTempos?: MovementTempoFacts[];
    /** One entry per printed bar of this part. A merge has no tempos without it. */
    tempoBars?: TempoBar[];
    /** One entry per printed bar of this part. A merge cannot check its padding without it. */
    barFills?: BarFill[];
    noteWarningMeasures?: NoteWarningMeasures;
}

const withPdfPages = ({ score, pages, sheets }: ScoreDataPart): ScoreData => {
    if (pages === 'pdf' || sheets.from === 1) {
        return score;
    }
    const offset = sheets.from - 1;
    return {
        ...score,
        systems: score.systems.map((s) => ({ ...s, page: s.page + offset })),
        measures: score.measures.map((m) => ({ ...m, page: m.page < 0 ? -1 : m.page + offset })),
    };
};

/**
 * The merged score's tempos, resolved once from the marks of the bars it retains. Each
 * range's own rates may already carry a mark from the discarded copy of the shared sheet.
 * `printed` maps a merged `srcIndex` to its bar, in printed order.
 */
const resolveMergedTempos = (
    printed: ReadonlyMap<number, TempoBar>,
    measures: ScoreData['measures'],
    warnings: Set<string>,
): Pick<ScoreData, 'defaultBpm' | 'tempos'> => {
    const movements: TempoBar[][] = [];
    const srcTicks = new Map<number, number>();
    let tick = 0;
    for (const [srcIndex, bar] of printed) {
        if (bar.opensMovement || movements.length === 0) {
            movements.push([]);
        }
        movements.at(-1)!.push(bar);
        srcTicks.set(srcIndex, tick);
        tick += bar.dTicks;
    }
    const inPrintedOrder: ScoreTempo[] = [];
    let movementTick = 0;
    for (const bars of movements) {
        const { tempos, endTick } = resolveTempos(bars, movementTick, warnings);
        inPrintedOrder.push(...tempos);
        movementTick = endTick;
    }
    if (inPrintedOrder.length === 0) {
        return { defaultBpm: null };
    }
    const performsRepeats = measures.length > printed.size;
    return {
        defaultBpm: inPrintedOrder[0]!.bpm,
        tempos: performsRepeats
            ? remapStateEvents(
                  inPrintedOrder,
                  measures.map((m) => ({ srcTick: srcTicks.get(m.srcIndex!)!, dTicks: m.dTicks, destTick: m.tick })),
              )
            : inPrintedOrder,
    };
};

/**
 * Concatenate page-range ScoreData parts into one play-along score.
 * When ranges overlap by one page, the later part drops the overlap page and
 * may inherit time/key/clef from the earlier part.
 */
export const mergeScoreDataParts = (parts: ScoreDataPart[]): ScoreData => {
    if (parts.length === 0) {
        throw new JobError(ERROR_CODES.internal, 'mergeScoreDataParts: no parts');
    }
    if (parts.length === 1) {
        return withPdfPages(parts[0]!);
    }

    const sorted = [...parts].sort((a, b) => a.sheets.from - b.sheets.from);
    let tickOffset = 0;
    let measureN = 1;
    let nextSrcIndex = 0;
    const notes: ScoreData['notes'] = [];
    const measures: ScoreData['measures'] = [];
    const systems: ScoreData['systems'] = [];
    const timeSignatures: ScoreData['timeSignatures'] = [];
    const keySignatures: NonNullable<ScoreData['keySignatures']> = [];
    const clefs: NonNullable<ScoreData['clefs']> = [];
    const printedBars = new Map<number, TempoBar>();
    const holds: NonNullable<ScoreData['holds']> = [];
    const warnings = new Set<string>();
    let prev: ScoreDataPart | null = null;

    for (const part of sorted) {
        const { sheets } = part;
        const score = withPdfPages(part);
        let working = score;
        if (prev && prev.sheets.to >= sheets.from) {
            working = dropPageFromScore(score, sheets.from - 1);
            warnings.add('merged_dropped_overlap_page');
        }
        for (const w of retainedPartWarnings(score, working, part)) {
            warnings.add(w);
        }

        const inherited = maybeInheritAttributes(working, timeSignatures, keySignatures, clefs, tickOffset);
        working = inherited.score;
        for (const w of inherited.warnings) {
            warnings.add(w);
        }

        const localIndices = new Set<number>();
        const mergedIndices: number[] = [];
        for (const [offset, { srcIndex }] of working.measures.entries()) {
            if (srcIndex === undefined) {
                nextSrcIndex = measures.length + offset + 1;
            } else if (!localIndices.has(srcIndex)) {
                localIndices.add(srcIndex);
                mergedIndices.push(nextSrcIndex++);
            }
        }
        const srcIndexMap = new Map(
            [...localIndices].sort((a, b) => a - b).map((local, i) => [local, mergedIndices[i]!]),
        );

        for (const [local, merged] of srcIndexMap) {
            const bar = part.tempoBars?.[local];
            if (bar) {
                // A later range that opens with music may be in the middle of a movement.
                printedBars.set(merged, { ...bar, opensMovement: bar.opensMovement && local > 0 });
            }
        }

        const sysOffset = systems.length;
        systems.push(...working.systems);
        for (const measure of working.measures) {
            measures.push({
                ...measure,
                ...(measure.srcIndex === undefined ? {} : { srcIndex: srcIndexMap.get(measure.srcIndex)! }),
                n: measureN++,
                tick: measure.tick + tickOffset,
                sys: measure.sys < 0 ? -1 : measure.sys + sysOffset,
            });
        }

        for (const note of working.notes) {
            notes.push({ ...note, t: note.t + tickOffset });
        }
        for (const ts of working.timeSignatures) {
            timeSignatures.push({ ...ts, tick: ts.tick + tickOffset });
        }
        for (const ks of working.keySignatures ?? []) {
            keySignatures.push({ ...ks, tick: ks.tick + tickOffset });
        }
        for (const clef of working.clefs ?? []) {
            clefs.push({ ...clef, tick: clef.tick + tickOffset });
        }
        for (const hold of working.holds ?? []) {
            holds.push({ ...hold, tick: hold.tick + tickOffset });
        }

        const partTicks =
            working.measures.length > 0
                ? Math.max(...working.measures.map((m) => m.tick + m.dTicks))
                : working.totalTicks;
        tickOffset += partTicks;
        prev = part;
    }

    if (timeSignatures.length === 0) {
        warnings.add('merged_missing_time_signature');
    }

    const candidate: ScoreData = {
        version: SCORE_DATA_VERSION,
        ticksPerQuarter: TICKS_PER_QUARTER,
        ...resolveMergedTempos(printedBars, measures, warnings),
        timeSignatures,
        ...(keySignatures.length > 0 ? { keySignatures } : {}),
        ...(clefs.length > 0 ? { clefs } : {}),
        ...(holds.length > 0 ? { holds } : {}),
        totalTicks: Math.max(1, tickOffset),
        notes,
        measures,
        systems,
        warnings: [...warnings].slice(0, 32),
    };

    const checked = scoreDataSchema.safeParse(candidate);
    if (!checked.success) {
        throw new JobError(
            ERROR_CODES.internal,
            `Merged ScoreData failed self-check: ${checked.error.issues[0]?.message}`,
        );
    }
    return checked.data;
};

/**
 * Split into N ranges that share `overlapPages` at each interior boundary.
 * Production uses n=2: pageCount=5, overlap=1 → [{1,3},{3,5}].
 */
export const splitSheetRangesOverlapping = (
    pageCount: number,
    n: number,
    overlapPages = 1,
): Array<{ from: number; to: number }> => {
    if (pageCount < 1 || n < 1) {
        return [];
    }
    const shards = Math.min(n, pageCount);
    if (shards === 1) {
        return [{ from: 1, to: pageCount }];
    }
    const overlap = Math.max(0, Math.min(overlapPages, pageCount - 1));
    if (shards === 2) {
        const mid = Math.ceil(pageCount / 2);
        const aTo = Math.min(pageCount, mid + Math.max(0, overlap - 1));
        const bFrom = Math.max(1, mid - Math.max(0, overlap - 1));
        // Ensure overlap: aTo >= bFrom when overlap >= 1
        if (overlap >= 1) {
            const cut = mid;
            return [
                { from: 1, to: Math.min(pageCount, cut + overlap - 1) },
                { from: Math.max(1, cut - overlap + 1), to: pageCount },
            ];
        }
        return [
            { from: 1, to: aTo },
            { from: bFrom, to: pageCount },
        ];
    }
    // n>2: fall back to disjoint cores (unused in production).
    return splitSheetRanges(pageCount, shards);
};

/** Split 1-based page count into up to `n` contiguous sheet ranges (no overlap). */
export const splitSheetRanges = (pageCount: number, n: number): Array<{ from: number; to: number }> => {
    if (pageCount < 1 || n < 1) {
        return [];
    }
    const shards = Math.min(n, pageCount);
    const ranges: Array<{ from: number; to: number }> = [];
    let start = 1;
    for (let i = 0; i < shards; i++) {
        const remainingPages = pageCount - start + 1;
        const remainingShards = shards - i;
        const size = Math.ceil(remainingPages / remainingShards);
        const end = start + size - 1;
        ranges.push({ from: start, to: end });
        start = end + 1;
    }
    return ranges;
};

/**
 * True when a repeat brings the part back to its first sheet after playing
 * music from another one. The earlier part holds only the first visit, so
 * dropping the shared sheet would lose the return as well.
 */
const returnsToSharedSheet = (part: ScoreDataPart): boolean => {
    const shared = part.sheets.from - 1;
    const pages = withPdfPages(part).measures.map((m) => m.page);
    const left = pages.findIndex((page, i) => page !== shared && pages[i - 1] === shared);
    return left >= 0 && pages.includes(shared, left);
};

export const firstReturnWithoutOpening = (
    marks: readonly { repeatForward: boolean; repeatBackward: boolean }[],
): number | undefined => {
    for (let i = 0; i < marks.length; i++) {
        const mark = marks[i]!;
        if (mark.repeatForward) {
            return undefined;
        }
        if (mark.repeatBackward) {
            return i;
        }
    }
    return undefined;
};

const orphanReturnPastOverlap = (earlier: ScoreDataPart, later: ScoreDataPart): boolean => {
    if (later.returnWithoutOpening === undefined) {
        return false;
    }
    const page = withPdfPages(later).measures.find((m) => m.srcIndex === later.returnWithoutOpening)?.page ?? -1;
    const overlaps = earlier.sheets.to >= later.sheets.from;
    return !(overlaps && page === later.sheets.from - 1);
};

/**
 * Whether the rates differ when the later range continues the earlier one's last
 * movement and when it opens a new one.
 */
const movementBreakChangesTempos = (earlier: readonly TempoBar[], later: readonly TempoBar[]): boolean => {
    const outgoing = earlier.slice(Math.max(0, earlier.map((bar) => bar.opensMovement).lastIndexOf(true)));
    const nextBreak = later.findIndex((bar, i) => i > 0 && bar.opensMovement);
    const incoming = nextBreak < 0 ? later : later.slice(0, nextBreak);
    const ratesOf = (bars: readonly TempoBar[], startTick: number) => resolveTempos(bars, startTick, new Set());
    const before = ratesOf(outgoing, 0);
    const apart = [...before.tempos, ...ratesOf(incoming, before.endTick).tempos];
    return JSON.stringify(ratesOf([...outgoing, ...incoming], 0).tempos) !== JSON.stringify(apart);
};

/**
 * Tempo joins where the two ranges, read apart, cannot give the full read's clock:
 *
 * - `tempo_ramp_at_seam`: the full read spreads a rit. or accel. past the join; the
 *   earlier range squeezes it into its own last bars.
 * - `tempo_context_at_start`: the full read bends or restores a rate printed before the
 *   later range, which skips the mark because it has no rate to apply it to.
 * - `tempo_word_vs_number`: a printed number overrules a heading's rate anywhere in the
 *   movement, but only one range can see the number.
 * - `tempo_repeat_entry`: the full read restores the rate in force at the repeat's
 *   opening bar, which was printed before the later range.
 * - `tempo_ending_entry`: a repeat restores its opening rate, then skips to an ending right
 *   after the shared sheet. The full read goes back to the rate printed just before that
 *   ending; the later range may have no opening rate to compare it with.
 * - `tempo_movement_unclear`: the later range has no music on the shared sheet, so it cannot
 *   show whether its first bar opens a movement, and the rates depend on the answer.
 *
 * The first three need one movement to cross the join. They do not apply when the later
 * range shows a new movement starting right after the shared sheet, unless a mark past the
 * shared movement's last note sets the new one's rate. When the shared sheet has no music,
 * they read the later range as a continuation.
 */
const tempoSeamReasons = (earlier: ScoreDataPart, later: ScoreDataPart): string[] => {
    const reasons: string[] = [];
    const sharedPage = earlier.sheets.to >= later.sheets.from ? later.sheets.from - 1 : null;
    const kept = withPdfPages(later).measures.filter((m) => m.page !== sharedPage);
    if (kept.length === 0) {
        return reasons;
    }
    const firstKept = kept[0]!.srcIndex ?? 0;
    const outgoing = earlier.movementTempos?.at(-1);
    const [joining, beforeJoining] =
        later.movementTempos?.filter((movement) => movement.firstMeasure <= firstKept).reverse() ?? [];
    const startsAfterShared = firstKept > 0 && joining?.firstMeasure === firstKept;
    if (outgoing?.rampOpenAtEnd && !startsAfterShared && !joining?.markedDownbeats.includes(firstKept)) {
        reasons.push(`tempo_ramp_at_seam sheets=${earlier.sheets.from}-${earlier.sheets.to}`);
    }
    const crossing = startsAfterShared ? beforeJoining : joining;
    const newMovementRate = startsAfterShared
        ? later.score.tempos?.filter((tempo) => tempo.tick === kept[0]!.tick).at(-1)
        : undefined;
    if (outgoing && crossing) {
        const needsEarlierRate = (crossing.lastRelativeBeforeRate ?? -1) >= firstKept && !newMovementRate;
        if (needsEarlierRate && (outgoing.printed || outgoing.worded)) {
            reasons.push(`tempo_context_at_start sheet=${later.sheets.from}`);
        }
        const overruledBy = (word: MovementTempoFacts, number: MovementTempoFacts): boolean =>
            word.worded && !word.printed && number.printed;
        const overruled = startsAfterShared
            ? crossing.endsOnWord && newMovementRate?.src === 'word' && outgoing.printed
            : overruledBy(outgoing, crossing) || overruledBy(crossing, outgoing);
        if (overruled) {
            reasons.push(`tempo_word_vs_number sheet=${later.sheets.from}`);
        }
    }

    const joiningMovementTick =
        later.score.measures.find((m) => (m.srcIndex ?? 0) >= (joining?.firstMeasure ?? 0))?.tick ?? 0;
    const firstRate = later.score.tempos?.find((tempo) => tempo.tick >= joiningMovementTick)?.tick;
    if (firstRate !== undefined && (earlier.score.tempos?.length ?? 0) > 0) {
        const beforeRate = new Set(kept.filter((m) => m.tick < firstRate).map((m) => m.srcIndex));
        if (kept.some((m) => m.tick >= firstRate && m.srcIndex !== undefined && beforeRate.has(m.srcIndex))) {
            reasons.push(`tempo_repeat_entry sheet=${later.sheets.from}`);
        }
    }

    const openingTick = kept[0]!.tick;
    const before = later.score.measures.filter((m) => m.tick < openingTick).at(-1);
    const jumpsIn = before?.srcIndex !== undefined && before.srcIndex !== firstKept - 1;
    if (jumpsIn && !later.score.tempos?.some((tempo) => tempo.tick === openingTick)) {
        const lastPrinted = earlier.score.measures.reduce((a, b) => ((b.srcIndex ?? 0) >= (a.srcIndex ?? 0) ? b : a));
        const printedEnd = lastPrinted.tick + lastPrinted.dTicks;
        const printedRate = earlier.score.tempos?.filter((tempo) => tempo.tick < printedEnd).at(-1);
        if (printedRate?.bpm !== earlier.score.tempos?.at(-1)?.bpm) {
            reasons.push(`tempo_ending_entry sheet=${later.sheets.from}`);
        }
    }

    if (firstKept === 0 && movementBreakChangesTempos(earlier.tempoBars ?? [], later.tempoBars ?? [])) {
        reasons.push(`tempo_movement_unclear sheet=${later.sheets.from}`);
    }
    return reasons;
};

/**
 * A bar's padding can depend on a bar that only the other range reads: a closing bar
 * on its movement's pickup, half a bar split by a repeat on the other half. Flag the join
 * when the retained bars, read as one score, are not padded as the ranges padded them.
 */
const paddingSeamReasons = (sorted: readonly ScoreDataPart[]): string[] => {
    const joined: BarFill[] = [];
    const padded: boolean[] = [];
    for (const [i, part] of sorted.entries()) {
        const earlier = sorted[i - 1];
        const sharedPage = earlier && earlier.sheets.to >= part.sheets.from ? part.sheets.from - 1 : null;
        const dropped = new Set(
            withPdfPages(part)
                .measures.filter((m) => m.page === sharedPage)
                .map((m) => m.srcIndex),
        );
        const fills = part.barFills ?? [];
        const underfull = underfullBars(fills);
        for (const [bar, fill] of fills.entries()) {
            if (!dropped.has(bar)) {
                // A later range that opens with music may be in the middle of a movement.
                joined.push({ ...fill, opensMovement: fill.opensMovement && (bar > 0 || !earlier) });
                padded.push(underfull.has(bar));
            }
        }
    }
    const underfull = underfullBars(joined);
    return padded.some((wasPadded, bar) => wasPadded !== underfull.has(bar)) ? ['bar_padding_at_seam'] : [];
};

/** Whether parallel merge should fall back to a full serial Audiveris run. */
export const seamIsUnsafe = (parts: ScoreDataPart[]): { unsafe: boolean; reasons: string[] } => {
    const reasons: string[] = [];
    const sorted = [...parts].sort((a, b) => a.sheets.from - b.sheets.from);
    for (let i = 0; i < sorted.length - 1; i++) {
        const earlier = sorted[i]!;
        const later = sorted[i + 1]!;
        if ((earlier.openTiesAtEnd ?? 0) > 0) {
            reasons.push(`open_ties_at_end sheets=${earlier.sheets.from}-${earlier.sheets.to}`);
        }
        const earlierSig = activeTimeSigAt(earlier.score.timeSignatures, Math.max(0, earlier.score.totalTicks - 1));
        const laterSig = activeTimeSigAt(later.score.timeSignatures, 0) ?? later.score.timeSignatures[0] ?? null;
        if (earlierSig && laterSig && (earlierSig.num !== laterSig.num || earlierSig.den !== laterSig.den)) {
            // Inherit may fix empty later; disagreement with an explicit later sig is unsafe.
            if (later.score.timeSignatures.some((s) => s.tick === 0)) {
                reasons.push(`meter_seam ${earlierSig.num}/${earlierSig.den} vs ${laterSig.num}/${laterSig.den}`);
            }
        }
        if (earlier.sheets.to >= later.sheets.from && returnsToSharedSheet(later)) {
            reasons.push(`overlap_revisited sheet=${later.sheets.from}`);
        }
        if (orphanReturnPastOverlap(earlier, later)) {
            reasons.push(`repeat_opens_before sheet=${later.sheets.from}`);
        }
        reasons.push(...tempoSeamReasons(earlier, later));
    }
    reasons.push(...paddingSeamReasons(sorted));
    return { unsafe: reasons.length > 0, reasons };
};

const retainedPartWarnings = (score: ScoreData, working: ScoreData, part: ScoreDataPart): string[] => {
    if (working === score) {
        return score.warnings;
    }
    const retainedSrc = new Set(
        working.measures.map((m) => m.srcIndex).filter((index): index is number => index !== undefined),
    );
    const droppedSrc = new Set(
        score.measures
            .map((m) => m.srcIndex)
            .filter((index): index is number => index !== undefined && !retainedSrc.has(index)),
    );
    const measuresByCode = new Map<string, number[]>(Object.entries(part.noteWarningMeasures ?? {}));
    if (part.barFills) {
        measuresByCode.set('measure_underfull', [...underfullBars(part.barFills)]);
    }
    return score.warnings.filter((code) => {
        const measures = measuresByCode.get(code);
        return measures === undefined || measures.some((index) => !droppedSrc.has(index));
    });
};

const dropPageFromScore = (score: ScoreData, page: number): ScoreData => {
    const systems: ScoreData['systems'] = [];
    const retainedIndex = score.systems.map((system) => {
        if (system.page === page) {
            return -1;
        }
        const index = systems.length;
        systems.push(system);
        return index;
    });
    const measures = score.measures.filter((m) => m.page !== page);
    if (systems.length === score.systems.length && measures.length === score.measures.length) {
        return score;
    }
    const droppedRanges = score.measures
        .filter((m) => m.page === page)
        .map((m) => ({ start: m.tick, end: m.tick + m.dTicks }));
    const inDropped = (t: number) => droppedRanges.some((r) => t >= r.start && t < r.end);
    const notes = score.notes.filter((n) => !inDropped(n.t));
    const timeSignatures = score.timeSignatures.filter((s) => !inDropped(s.tick));
    const keySignatures = (score.keySignatures ?? []).filter((s) => !inDropped(s.tick));
    const clefs = (score.clefs ?? []).filter((s) => !inDropped(s.tick));
    const holds = (score.holds ?? []).filter((s) => !inDropped(s.tick));
    const withoutDroppedTime = (t: number) =>
        droppedRanges.reduce((tick, r) => (r.end <= t ? tick - (r.end - r.start) : tick), t);

    const rebasedMeasures = measures.map((m) => ({
        ...m,
        tick: withoutDroppedTime(m.tick),
        sys: retainedIndex[m.sys] ?? -1,
    }));
    const totalTicks =
        rebasedMeasures.length > 0
            ? Math.max(...rebasedMeasures.map((m) => m.tick + m.dTicks))
            : withoutDroppedTime(score.totalTicks);

    return {
        ...score,
        measures: rebasedMeasures,
        systems,
        notes: notes.map((n) => ({ ...n, t: withoutDroppedTime(n.t) })),
        timeSignatures: timeSignatures.map((s) => ({ ...s, tick: withoutDroppedTime(s.tick) })),
        ...(keySignatures.length > 0
            ? { keySignatures: keySignatures.map((s) => ({ ...s, tick: withoutDroppedTime(s.tick) })) }
            : { keySignatures: undefined }),
        ...(clefs.length > 0
            ? { clefs: clefs.map((s) => ({ ...s, tick: withoutDroppedTime(s.tick) })) }
            : { clefs: undefined }),
        holds: holds.map((s) => ({ ...s, tick: withoutDroppedTime(s.tick) })),
        totalTicks,
    };
};

const maybeInheritAttributes = (
    score: ScoreData,
    priorTime: ScoreTimeSig[],
    priorKey: NonNullable<ScoreData['keySignatures']>,
    priorClef: NonNullable<ScoreData['clefs']>,
    _tickOffset: number,
): { score: ScoreData; warnings: string[] } => {
    const warnings: string[] = [];
    const lastTime = priorTime.length > 0 ? priorTime[priorTime.length - 1]! : null;
    const hasLocalTimeAtStart = score.timeSignatures.some((s) => s.tick === 0);
    let timeSignatures = score.timeSignatures;
    if (!hasLocalTimeAtStart && lastTime) {
        timeSignatures = [{ tick: 0, num: lastTime.num, den: lastTime.den }, ...score.timeSignatures];
        warnings.push('merged_inherited_time_signature');
    }

    const lastKey = priorKey.length > 0 ? priorKey[priorKey.length - 1]! : null;
    let keySignatures = score.keySignatures ?? [];
    if (lastKey && !(score.keySignatures ?? []).some((s) => s.tick === 0)) {
        keySignatures = [{ tick: 0, fifths: lastKey.fifths }, ...keySignatures];
        warnings.push('merged_inherited_key_signature');
    }

    const lastClefsByStaff = new Map<number, (typeof priorClef)[number]>();
    for (const c of priorClef) {
        lastClefsByStaff.set(c.staff, c);
    }
    let clefs = score.clefs ?? [];
    const existingStaff = new Set((score.clefs ?? []).filter((c) => c.tick === 0).map((c) => c.staff));
    for (const [, c] of lastClefsByStaff) {
        if (!existingStaff.has(c.staff)) {
            clefs = [
                { tick: 0, staff: c.staff, sign: c.sign, ...(c.line !== undefined ? { line: c.line } : {}) },
                ...clefs,
            ];
            warnings.push('merged_inherited_clef');
        }
    }

    return {
        score: {
            ...score,
            timeSignatures,
            ...(keySignatures.length > 0 ? { keySignatures } : {}),
            ...(clefs.length > 0 ? { clefs } : {}),
        },
        warnings,
    };
};
