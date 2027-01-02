import { attachReviewedLayout } from './reviewedScoreLayout.js';
import type { ReviewedLayout } from './reviewedScoreLayout.js';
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

export type ReviewedScoreRefusal = ReviewedSourceRefusal | 'invalid_encoding' | 'invalid_output' | 'conversion_failed';

export type ReviewedScoreResult =
    | { readonly ok: true; readonly snapshot: ReviewedSourceSnapshot; readonly score: ScoreData }
    | { readonly ok: false; readonly reason: ReviewedScoreRefusal; readonly message: string };

const REFUSAL_MESSAGES = {
    invalid_encoding: 'The reviewed score or layout is not UTF-8',
    page_count_mismatch: 'The layout page count differs from the reviewed one',
    invalid_output: 'The converted score failed its final check',
    conversion_failed: 'The reviewed score could not be converted',
} satisfies Partial<Record<ReviewedScoreRefusal, string>>;

const refuse = (reason: keyof typeof REFUSAL_MESSAGES): ReviewedScoreResult => ({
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

        const layout = JSON.parse(layoutJson) as ReviewedLayout;
        if (typeof layout.pageCount === 'number' && layout.pageCount !== snapshot.pageCount) {
            return refuse('page_count_mismatch');
        }

        const attached = attachReviewedLayout(buildVerifiedScoreData(music), layout);
        const checked = scoreDataSchema.safeParse(attached);
        return checked.success ? { ok: true, snapshot, score: checked.data } : refuse('invalid_output');
    } catch {
        return refuse('conversion_failed');
    }
};
