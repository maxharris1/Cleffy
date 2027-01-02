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
    'unsupported_score' | 'invalid_layout' | 'route_mismatch' | 'repeat_drift' | 'invalid_output';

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

const checkPerformedRoute = ({ measures }: ScoreData): void => {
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

const engravingOf = ({ page, sys, x0, x1, sl }: ReviewedLayout['measures'][number]) => ({ page, sys, x0, x1, sl });

const checkRepeatIdentity = ({ measures }: ReviewedLayout): void => {
    const firstVisits = new Map<number, ReturnType<typeof engravingOf>>();
    measures.forEach((bar, i) => {
        const engraving = engravingOf(bar);
        const first = firstVisits.get(bar.srcIndex);
        if (!first) {
            firstVisits.set(bar.srcIndex, engraving);
        } else if (!isDeepStrictEqual(engraving, first)) {
            throw new ReviewedLayoutRefused('repeat_drift', `Performed bar ${i} moved since its first visit`);
        }
    });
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
    checkRepeatIdentity(reviewed);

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
