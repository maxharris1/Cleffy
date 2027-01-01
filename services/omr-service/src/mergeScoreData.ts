import { ERROR_CODES, JobError } from './errors.js';
import { activeTimeSigAt } from './seamCompare.js';
import { SCORE_DATA_VERSION, TICKS_PER_QUARTER, scoreDataSchema } from './scoreData.js';
import type { ScoreData, ScoreTimeSig } from './scoreData.js';

export interface ScoreDataPart {
    score: ScoreData;
    pages: 'pdf' | 'shard';
    /** 1-based inclusive Audiveris sheet range this part was transcribed from. */
    sheets: { from: number; to: number };
    /** Unresolved tie-starts at end of this part's MusicXML (from parse). */
    openTiesAtEnd?: number;
    returnWithoutOpening?: number;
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
    const warnings = new Set<string>();
    let defaultBpm: number | null = null;
    let prev: ScoreDataPart | null = null;

    for (const part of sorted) {
        const { sheets } = part;
        const score = withPdfPages(part);
        for (const w of score.warnings) {
            warnings.add(w);
        }
        if (defaultBpm === null && score.defaultBpm !== null) {
            defaultBpm = score.defaultBpm;
        }

        let working = score;
        if (prev && prev.sheets.to >= sheets.from) {
            working = dropPageFromScore(score, sheets.from - 1);
            warnings.add('merged_dropped_overlap_page');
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
        defaultBpm,
        timeSignatures,
        ...(keySignatures.length > 0 ? { keySignatures } : {}),
        ...(clefs.length > 0 ? { clefs } : {}),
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
    }
    return { unsafe: reasons.length > 0, reasons };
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
