import { JobError } from './errors.js';
import { attachReviewedLayout, ReviewedLayoutRefused } from './reviewedScoreLayout.js';
import type { ReviewedLayout, ReviewedLayoutRefusal } from './reviewedScoreLayout.js';
import { verifyReviewedSource } from './reviewedSource.js';
import type {
    ReviewedMusicFormat,
    ReviewedSourceInput,
    ReviewedSourceRefusal,
    ReviewedSourceSnapshot,
} from './reviewedSource.js';
import { scoreDataSchema } from './scoreData.js';
import type { ScoreData } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';
import type { VerifiedScoreInput } from './verifiedScore.js';

type ConversionRefusal =
    'invalid_encoding' | 'page_count_mismatch' | 'invalid_score' | ReviewedLayoutRefusal | 'conversion_failed';

export type ReviewedScoreRefusal = ReviewedSourceRefusal | ConversionRefusal;

export type ReviewedScoreResult =
    | { readonly ok: true; readonly snapshot: ReviewedSourceSnapshot; readonly score: ScoreData }
    | { readonly ok: false; readonly reason: ReviewedScoreRefusal; readonly message: string };

const REFUSAL_MESSAGES = {
    invalid_encoding: 'The reviewed score or layout is not UTF-8',
    page_count_mismatch: 'The layout page count differs from the reviewed one',
    invalid_score: 'The reviewed score cannot be read as playable music',
    unsupported_score: 'The reviewed score cannot take reviewed positions',
    invalid_layout: 'The reviewed layout is malformed',
    route_mismatch: 'The reviewed bars differ from the performed route',
    repeat_drift: 'A repeated bar has different reviewed positions',
    page_coverage: 'The reviewed systems do not match the pages',
    system_order: 'The reviewed systems and bars are out of order',
    system_bounds: 'A reviewed system is empty or overlaps another system',
    staff_bounds: 'A reviewed staff is empty, misplaced or overlaps another staff',
    bar_bounds: 'A reviewed bar is empty, misplaced or overlaps another bar',
    slot_order: 'The reviewed columns of a bar are out of order or outside it',
    missing_column: 'A note has no reviewed column at its onset',
    invalid_output: 'The converted score failed its final check',
    conversion_failed: 'The reviewed score could not be converted',
} satisfies Record<ConversionRefusal, string>;

const refuse = (reason: ConversionRefusal): ReviewedScoreResult => ({
    ok: false,
    reason,
    message: REFUSAL_MESSAGES[reason],
});

const decodeUtf8 = (bytes: Uint8Array): string | null => {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
};

const XML_ENCODING_RE = /^\s*<\?xml\s[^>]*?\bencoding\s*=\s*["']([^"']*)/;

const decodeXml = (bytes: Uint8Array): string | null => {
    const xml = decodeUtf8(bytes);
    const declared = xml?.match(XML_ENCODING_RE)?.[1] ?? 'utf-8';
    return declared.toLowerCase() === 'utf-8' ? xml : null;
};

const readMusic = (format: ReviewedMusicFormat, bytes: Uint8Array): VerifiedScoreInput | null => {
    if (format === 'mxl') {
        return { format, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    }
    const xml = decodeXml(bytes);
    return xml === null ? null : { format, xml };
};

const parseLayout = (json: string): ReviewedLayout | null => {
    try {
        return JSON.parse(json) as ReviewedLayout;
    } catch {
        return null;
    }
};

/**
 * Converts an exact reviewed source into a positioned score. It never throws: a refusal
 * carries no score and no detail from the files, and is never a cue to fall back to
 * optical processing.
 *
 * Callers must have authorized one reviewed selection that binds this PDF, music and layout,
 * because the checks here cannot prove a matching edition. They must still recheck access,
 * `pdfContentRevision` and `selectionRevision` atomically with committing the score.
 */
export const convertReviewedScore = (input: ReviewedSourceInput): ReviewedScoreResult => {
    try {
        const verified = verifyReviewedSource(input);
        if (!verified.ok) return verified;
        const { snapshot, files } = verified;
        const music = readMusic(snapshot.format, files.music);
        const layoutJson = decodeUtf8(files.layout);
        if (music === null || layoutJson === null) return refuse('invalid_encoding');

        const layout = parseLayout(layoutJson);
        if (layout === null) return refuse('invalid_layout');
        if (typeof layout.pageCount === 'number' && layout.pageCount !== snapshot.pageCount) {
            return refuse('page_count_mismatch');
        }

        const attached = attachReviewedLayout(buildVerifiedScoreData(music), layout);
        const checked = scoreDataSchema.safeParse(attached);
        return checked.success ? { ok: true, snapshot, score: checked.data } : refuse('invalid_output');
    } catch (error) {
        if (error instanceof JobError) return refuse('invalid_score');
        if (error instanceof ReviewedLayoutRefused) return refuse(error.reason);
        return refuse('conversion_failed');
    }
};
