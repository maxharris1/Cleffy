import { attachReviewedLayout } from './reviewedScoreLayout.js';
import type { ReviewedLayout } from './reviewedScoreLayout.js';
import { verifyReviewedSource } from './reviewedSource.js';
import type {
    ReviewedMusicFormat,
    ReviewedSourceInput,
    ReviewedSourceRefusal,
    ReviewedSourceSnapshot,
} from './reviewedSource.js';
import type { ScoreData } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';
import type { VerifiedScoreInput } from './verifiedScore.js';

export type ReviewedScoreRefusal = ReviewedSourceRefusal | 'conversion_failed';

export type ReviewedScoreResult =
    | { readonly ok: true; readonly snapshot: ReviewedSourceSnapshot; readonly score: ScoreData }
    | { readonly ok: false; readonly reason: ReviewedScoreRefusal; readonly message: string };

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

const readMusic = (format: ReviewedMusicFormat, bytes: Uint8Array): VerifiedScoreInput =>
    format === 'mxl'
        ? { format, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) }
        : { format, xml: decodeUtf8(bytes) };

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
        const score = buildVerifiedScoreData(readMusic(snapshot.format, files.music));
        const layout = JSON.parse(decodeUtf8(files.layout)) as ReviewedLayout;
        return { ok: true, snapshot, score: attachReviewedLayout(score, layout) };
    } catch {
        return { ok: false, reason: 'conversion_failed', message: 'The reviewed score could not be converted' };
    }
};
