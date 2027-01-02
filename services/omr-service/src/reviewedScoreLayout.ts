import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { SCORE_DATA_VERSION, scoreDataSchema } from './scoreData.js';
import type { ScoreData } from './scoreData.js';

const unit = z.number().min(0).max(1);
const count = z.number().int().nonnegative();

const reviewedLayoutSchema = z.strictObject({
    pageCount: z.number().int().positive(),
    systems: z
        .array(
            z.strictObject({
                page: count,
                y0: unit,
                y1: unit,
                staves: z
                    .array(z.strictObject({ y0: unit, y1: unit }))
                    .max(4)
                    .optional(),
            }),
        )
        .min(1)
        .max(500),
    /** One entry per PERFORMED bar, so a repeated bar carries its position on every visit. */
    measures: z
        .array(
            z.strictObject({
                srcIndex: count,
                n: z.number().int(),
                tick: count,
                dTicks: z.number().int().positive(),
                page: count,
                sys: count,
                x0: unit,
                x1: unit,
                sl: z
                    .array(z.strictObject({ x: unit, t: count }))
                    .max(64)
                    .optional(),
            }),
        )
        .min(1)
        .max(2_000),
});

export type ReviewedLayout = z.infer<typeof reviewedLayoutSchema>;

export type ReviewedLayoutRefusal =
    | 'unsupported_score'
    | 'invalid_layout'
    | 'route_mismatch'
    | 'repeat_drift'
    | 'page_coverage'
    | 'system_order'
    | 'system_bounds'
    | 'staff_bounds'
    | 'bar_bounds'
    | 'slot_order'
    | 'missing_column'
    | 'invalid_output';

export class ReviewedLayoutRefused extends Error {
    readonly reason: ReviewedLayoutRefusal;

    constructor(reason: ReviewedLayoutRefusal, message: string) {
        super(message);
        this.name = 'ReviewedLayoutRefused';
        this.reason = reason;
    }
}

const parseUnpositionedScore = (input: ScoreData): ScoreData => {
    const parsed = scoreDataSchema.safeParse(input);
    const hasOnlyContractFields = parsed.success && isDeepStrictEqual(parsed.data, input);
    if (!hasOnlyContractFields) {
        throw new ReviewedLayoutRefused('unsupported_score', 'Score does not match the ScoreData contract exactly');
    }
    const score = parsed.data;
    const unpositioned = score.measures.every(
        (bar) => bar.page === -1 && bar.sys === -1 && bar.x0 === 0 && bar.x1 === 0 && bar.sl === undefined,
    );
    if (
        score.version !== SCORE_DATA_VERSION ||
        !score.warnings.includes('no_geometry') ||
        score.systems.length > 0 ||
        !unpositioned
    ) {
        throw new ReviewedLayoutRefused('unsupported_score', 'Score is not an unpositioned v3 score');
    }
    return score;
};

const checkPerformedRoute = ({ measures, notes }: ScoreData): void => {
    const firstVisits: ScoreData['measures'] = [];
    measures.forEach((bar, i) => {
        const previous = measures[i - 1];
        if (previous && bar.tick !== previous.tick + previous.dTicks) {
            throw new ReviewedLayoutRefused(
                'unsupported_score',
                `Performed bar ${i} does not follow the bar before it`,
            );
        }
        if (bar.srcIndex === firstVisits.length) {
            firstVisits.push(bar);
            return;
        }
        const first = bar.srcIndex === undefined ? undefined : firstVisits[bar.srcIndex];
        if (!first) {
            throw new ReviewedLayoutRefused('unsupported_score', `Performed bar ${i} skips ahead in printed order`);
        }
        if (bar.n !== first.n || bar.dTicks !== first.dTicks) {
            throw new ReviewedLayoutRefused('unsupported_score', `Performed bar ${i} differs from its first visit`);
        }
    });
    const start = measures[0]?.tick ?? 0;
    const end = measures.reduce((tick, bar) => tick + bar.dTicks, start);
    if (notes.some((note) => note.t < start || note.t >= end)) {
        throw new ReviewedLayoutRefused('unsupported_score', 'A note starts outside the performed bars');
    }
};

const checkRouteMatch = (score: ScoreData, layout: ReviewedLayout): void => {
    const matches =
        layout.measures.length === score.measures.length &&
        layout.measures.every((reviewed, i) => {
            const bar = score.measures[i]!;
            return (
                reviewed.srcIndex === bar.srcIndex &&
                reviewed.n === bar.n &&
                reviewed.tick === bar.tick &&
                reviewed.dTicks === bar.dTicks
            );
        });
    if (!matches) {
        throw new ReviewedLayoutRefused('route_mismatch', 'Reviewed bars do not match the performed route');
    }
};

type ReviewedBar = ReviewedLayout['measures'][number];

const engravingOf = ({ page, sys, x0, x1, sl }: ReviewedBar) => ({ page, sys, x0, x1, sl });

const collectPrintedBars = ({ measures }: ReviewedLayout): ReviewedBar[] => {
    const firstVisits = new Map<number, ReviewedBar>();
    measures.forEach((bar, i) => {
        const first = firstVisits.get(bar.srcIndex);
        if (!first) {
            firstVisits.set(bar.srcIndex, bar);
        } else if (!isDeepStrictEqual(engravingOf(bar), engravingOf(first))) {
            throw new ReviewedLayoutRefused('repeat_drift', `Performed bar ${i} moved since its first visit`);
        }
    });
    return [...firstVisits.values()];
};

const checkPagesAndSystems = ({ pageCount, systems }: ReviewedLayout): void => {
    systems.forEach((system, i) => {
        if (system.page >= pageCount) {
            throw new ReviewedLayoutRefused('page_coverage', `System ${i} is on a page past the page count`);
        }
        if (system.y0 >= system.y1) {
            throw new ReviewedLayoutRefused('system_bounds', `System ${i} has no height`);
        }
        const previous = systems[i - 1];
        if (!previous || system.page > previous.page) return;
        if (system.page < previous.page || system.y0 < previous.y0) {
            throw new ReviewedLayoutRefused('system_order', `System ${i} is printed before system ${i - 1}`);
        }
        if (system.y0 < previous.y1) {
            throw new ReviewedLayoutRefused('system_bounds', `System ${i} overlaps system ${i - 1}`);
        }
    });
    if (new Set(systems.map((system) => system.page)).size !== pageCount) {
        throw new ReviewedLayoutRefused('page_coverage', 'A page has no system');
    }
};

const checkStaffBands = ({ systems }: ReviewedLayout): void => {
    systems.forEach(({ y0, y1, staves }, i) => {
        if (!staves) return;
        const valid =
            staves.length > 0 &&
            staves.every((band, j) => band.y0 >= (staves[j - 1]?.y1 ?? y0) && band.y0 < band.y1 && band.y1 <= y1);
        if (!valid) {
            throw new ReviewedLayoutRefused(
                'staff_bounds',
                `System ${i} staff bands are empty, overlapping, out of order or outside it`,
            );
        }
    });
};

const checkBars = ({ systems }: ReviewedLayout, printedBars: ReviewedBar[]): void => {
    printedBars.forEach((bar, i) => {
        if (systems[bar.sys]?.page !== bar.page) {
            throw new ReviewedLayoutRefused('system_order', `Printed bar ${i} has no system on its page`);
        }
        if (bar.x0 >= bar.x1) {
            throw new ReviewedLayoutRefused('bar_bounds', `Printed bar ${i} has no width`);
        }
        const previous = printedBars[i - 1];
        if (previous && (bar.sys < previous.sys || (bar.sys === previous.sys && bar.x0 < previous.x1))) {
            throw new ReviewedLayoutRefused('bar_bounds', `Printed bar ${i} overlaps or precedes bar ${i - 1}`);
        }
    });
    if (new Set(printedBars.map((bar) => bar.sys)).size !== systems.length) {
        throw new ReviewedLayoutRefused('system_order', 'A system has no bars');
    }
};

const checkSlots = (printedBars: ReviewedBar[]): void => {
    printedBars.forEach(({ x0, x1, dTicks, sl = [] }, i) => {
        const ordered = sl.every((slot, j) => {
            const previous = sl[j - 1];
            const advances = !previous || (slot.t > previous.t && slot.x > previous.x);
            return advances && slot.t < dTicks && slot.x >= x0 && slot.x <= x1;
        });
        if (!ordered) {
            throw new ReviewedLayoutRefused('slot_order', `Printed bar ${i} has columns out of order or outside it`);
        }
    });
};

const checkOnsetColumns = ({ notes }: ScoreData, { measures }: ReviewedLayout): void => {
    const columnTicks = new Set(measures.flatMap(({ tick, sl = [] }) => sl.map((slot) => tick + slot.t)));
    const missing = notes.find((note) => !columnTicks.has(note.t));
    if (missing) {
        throw new ReviewedLayoutRefused('missing_column', `No reviewed column for the onset at tick ${missing.t}`);
    }
};

/**
 * Attaches reviewed page positions to a verified score that has none. Returns a
 * new score, or throws `ReviewedLayoutRefused` without attaching anything.
 *
 * Precondition: a trusted caller has independently bound the exact PDF, the exact
 * MusicXML or MXL and the reviewed map revision. The checks here are structural
 * and cannot prove a matching edition: one changed pitch with identical timing
 * fits the same positions. Never connect this to a caller that accepts user input.
 */
export const attachReviewedLayout = (score: ScoreData, layout: ReviewedLayout): ScoreData => {
    const unpositioned = parseUnpositionedScore(score);
    checkPerformedRoute(unpositioned);

    const parsed = reviewedLayoutSchema.safeParse(layout);
    if (!parsed.success) {
        throw new ReviewedLayoutRefused('invalid_layout', `Invalid layout: ${parsed.error.issues[0]?.message}`);
    }
    // strictObject drops an own `__proto__` key instead of reporting it.
    if (!isDeepStrictEqual(parsed.data, layout)) {
        throw new ReviewedLayoutRefused('invalid_layout', 'Layout does not match the reviewed layout contract exactly');
    }
    const reviewed = parsed.data;
    checkRouteMatch(unpositioned, reviewed);
    const printedBars = collectPrintedBars(reviewed);
    checkPagesAndSystems(reviewed);
    checkStaffBands(reviewed);
    checkBars(reviewed, printedBars);
    checkSlots(printedBars);
    checkOnsetColumns(unpositioned, reviewed);

    const candidate: ScoreData = {
        ...unpositioned,
        systems: reviewed.systems,
        measures: unpositioned.measures.map((bar, i) => ({ ...bar, ...reviewed.measures[i]! })),
        warnings: unpositioned.warnings.filter((warning) => warning !== 'no_geometry'),
    };
    const checked = scoreDataSchema.safeParse(candidate);
    if (!checked.success) {
        throw new ReviewedLayoutRefused(
            'invalid_output',
            `Output failed self-check: ${checked.error.issues[0]?.message}`,
        );
    }
    return checked.data;
};
