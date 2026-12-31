import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { extractMxl, parseMusicXmlString } from './musicxml.js';
import type { MusicalScore } from './musicxml.js';
import type { ScoreData } from './scoreData.js';

export type VerifiedScoreInput = { format: 'musicxml'; xml: string } | { format: 'mxl'; bytes: Buffer };

const readScoreXml = (input: VerifiedScoreInput): string => {
    switch (input.format) {
        case 'musicxml':
            return input.xml;
        case 'mxl':
            return extractMxl(input.bytes);
        default: {
            const unsupported: never = input;
            throw new JobError(
                ERROR_CODES.musicXmlParseFailed,
                `Unsupported verified score format: ${String((unsupported as { format?: unknown }).format)}`,
            );
        }
    }
};

const parseVerifiedScore = (input: VerifiedScoreInput): MusicalScore => {
    try {
        return parseMusicXmlString(readScoreXml(input));
    } catch (error) {
        if (error instanceof JobError) {
            throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new JobError(ERROR_CODES.musicXmlParseFailed, `Unreadable verified score: ${detail}`);
    }
};

/**
 * Build ScoreData from a trusted, authored score instead of an optical result.
 * No page mapping is accepted, so every measure stays unanchored. Throws a
 * JobError when the input cannot be read or has no playable notes.
 */
export const buildVerifiedScoreData = (input: VerifiedScoreInput): ScoreData =>
    buildScoreData(parseVerifiedScore(input), null);
