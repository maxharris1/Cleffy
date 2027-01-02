import { createHash, timingSafeEqual } from 'node:crypto';

export const MAX_REVIEWED_PAGES = 60;
export const MAX_REVIEWED_PDF_BYTES = 60 * 1024 * 1024;
export const MAX_REVIEWED_MUSIC_BYTES = 4 * 1024 * 1024;
export const MAX_REVIEWED_LAYOUT_BYTES = 4 * 1024 * 1024;

const MIN_MXL_HEADER_BYTES = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENGINE_VERSION_RE = /^audiveris-\d+\.\d+\.\d+\+svc-\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type ReviewedMusicFormat = 'musicxml' | 'mxl';

export interface ReviewedSourceSnapshot {
    readonly format: ReviewedMusicFormat;
    /** Lowercase UUID. */
    readonly documentId: string;
    /** 0 is a fresh upload, not a missing value. */
    readonly pdfContentRevision: number;
    /** Starts at 1. */
    readonly selectionRevision: number;
    /** Full `audiveris-<x.y.z>+svc-<n>`, never the suffix alone. */
    readonly engineVersion: string;
    readonly pageCount: number;
    /** Each digest is 64 lowercase hex characters. */
    readonly pdfSha256: string;
    readonly musicSha256: string;
    readonly layoutSha256: string;
}

export interface ReviewedSourceFiles {
    readonly pdf: Uint8Array;
    /** Raw MusicXML or MXL bytes, as `format` says. */
    readonly music: Uint8Array;
    readonly layout: Uint8Array;
}

export interface ReviewedSourceInput {
    /** Captured when the job was created. */
    readonly jobSnapshot: ReviewedSourceSnapshot;
    /** Read again just before this check. */
    readonly currentSnapshot: ReviewedSourceSnapshot;
    /** Counted from the PDF, not taken from either snapshot. */
    readonly observedPageCount: number;
    /** The running worker's version, not taken from either snapshot. */
    readonly currentEngineVersion: string;
    readonly files: ReviewedSourceFiles;
}

export type ReviewedSourceRefusal =
    | 'malformed_input'
    | 'limit_exceeded'
    | 'snapshot_mismatch'
    | 'stale_selection'
    | 'engine_mismatch'
    | 'page_count_mismatch'
    | 'file_kind_mismatch'
    | 'digest_mismatch';

export type ReviewedSourceResult =
    | { readonly ok: true; readonly snapshot: ReviewedSourceSnapshot; readonly files: ReviewedSourceFiles }
    | { readonly ok: false; readonly reason: ReviewedSourceRefusal; readonly message: string };

const ARTIFACTS = ['pdf', 'music', 'layout'] as const;
type ArtifactName = (typeof ARTIFACTS)[number];

const FILE_BYTE_LIMITS: Record<ArtifactName, number> = {
    pdf: MAX_REVIEWED_PDF_BYTES,
    music: MAX_REVIEWED_MUSIC_BYTES,
    layout: MAX_REVIEWED_LAYOUT_BYTES,
};

const SNAPSHOT_FIELDS = [
    'format',
    'documentId',
    'pdfContentRevision',
    'engineVersion',
    'pageCount',
    'pdfSha256',
    'musicSha256',
    'layoutSha256',
] as const satisfies readonly (keyof ReviewedSourceSnapshot)[];

const isIntegerFrom = (min: number, value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= min;

const isText = (pattern: RegExp, value: unknown): boolean => typeof value === 'string' && pattern.test(value);

const isSnapshot = (snapshot: ReviewedSourceSnapshot): boolean =>
    (snapshot.format === 'musicxml' || snapshot.format === 'mxl') &&
    isText(UUID_RE, snapshot.documentId) &&
    isIntegerFrom(0, snapshot.pdfContentRevision) &&
    isIntegerFrom(1, snapshot.selectionRevision) &&
    isText(ENGINE_VERSION_RE, snapshot.engineVersion) &&
    isIntegerFrom(1, snapshot.pageCount) &&
    isText(SHA256_RE, snapshot.pdfSha256) &&
    isText(SHA256_RE, snapshot.musicSha256) &&
    isText(SHA256_RE, snapshot.layoutSha256);

const isAsciiDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 0x30 && byte <= 0x39;

const isAsciiWhitespace = (byte: number | undefined): boolean =>
    byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;

const isXmlTagStart = (byte: number | undefined): boolean =>
    byte !== undefined &&
    (byte === 0x3f ||
        byte === 0x21 ||
        (byte >= 0x41 && byte <= 0x5a) ||
        (byte >= 0x61 && byte <= 0x7a) ||
        byte === 0x5f ||
        byte === 0x3a ||
        byte >= 0x80);

const hasPdfHeader = (bytes: Uint8Array): boolean =>
    bytes.byteLength >= 8 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d &&
    isAsciiDigit(bytes[5]) &&
    bytes[6] === 0x2e &&
    isAsciiDigit(bytes[7]);

const hasMxlHeader = (bytes: Uint8Array): boolean =>
    bytes.byteLength >= MIN_MXL_HEADER_BYTES &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;

const hasMusicXmlHeader = (bytes: Uint8Array): boolean => {
    let i = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    while (i < bytes.byteLength && isAsciiWhitespace(bytes[i])) i += 1;
    return bytes[i] === 0x3c && isXmlTagStart(bytes[i + 1]);
};

const hasLayoutBounds = (bytes: Uint8Array): boolean => {
    let start = 0;
    while (start < bytes.byteLength && isAsciiWhitespace(bytes[start])) start += 1;
    let end = bytes.byteLength - 1;
    while (end >= start && isAsciiWhitespace(bytes[end])) end -= 1;
    return start < end && bytes[start] === 0x7b && bytes[end] === 0x7d;
};

const hasExpectedHeader = (name: ArtifactName, bytes: Uint8Array, format: ReviewedMusicFormat): boolean => {
    if (name === 'pdf') return hasPdfHeader(bytes);
    if (name === 'layout') return hasLayoutBounds(bytes);
    return format === 'mxl' ? hasMxlHeader(bytes) : hasMusicXmlHeader(bytes);
};

const matchesDigest = (bytes: Uint8Array, recordedHex: string): boolean =>
    timingSafeEqual(createHash('sha256').update(bytes).digest(), Buffer.from(recordedHex, 'hex'));

const refuse = (reason: ReviewedSourceRefusal, message: string): ReviewedSourceResult => ({
    ok: false,
    reason,
    message,
});

/**
 * Checks that the files about to be converted are the ones that were reviewed, and
 * returns private copies of them only on a full match.
 *
 * It detects changed bytes or a changed selection between two snapshots the caller
 * has already authorized. It does not establish ownership, editorial accuracy or
 * the authority to commit a result. It enforces the `MAX_REVIEWED_*` limits before copying.
 */
export const verifyReviewedSource = (input: ReviewedSourceInput): ReviewedSourceResult => {
    const { jobSnapshot, currentSnapshot, observedPageCount, currentEngineVersion } = input;

    if (!isSnapshot(jobSnapshot) || !isSnapshot(currentSnapshot)) {
        return refuse('malformed_input', 'A reviewed-source snapshot is malformed');
    }
    if (!isIntegerFrom(1, observedPageCount) || !isText(ENGINE_VERSION_RE, currentEngineVersion)) {
        return refuse('malformed_input', 'The observed page count or worker version is malformed');
    }
    if (!ARTIFACTS.every((name) => input.files[name] instanceof Uint8Array)) {
        return refuse('malformed_input', 'A reviewed file is not a byte view');
    }

    if (
        observedPageCount > MAX_REVIEWED_PAGES ||
        jobSnapshot.pageCount > MAX_REVIEWED_PAGES ||
        currentSnapshot.pageCount > MAX_REVIEWED_PAGES
    ) {
        return refuse('limit_exceeded', `Page count exceeds the ${MAX_REVIEWED_PAGES}-page limit`);
    }
    for (const name of ARTIFACTS) {
        if (input.files[name].byteLength > FILE_BYTE_LIMITS[name]) {
            return refuse('limit_exceeded', `The ${name} file exceeds the ${FILE_BYTE_LIMITS[name]}-byte limit`);
        }
    }

    if (jobSnapshot.selectionRevision !== currentSnapshot.selectionRevision) {
        return refuse('stale_selection', 'The reviewed selection changed after the job was created');
    }
    const changed = SNAPSHOT_FIELDS.find((field) => jobSnapshot[field] !== currentSnapshot[field]);
    if (changed) {
        return refuse('snapshot_mismatch', `The reviewed ${changed} changed after the job was created`);
    }
    if (currentEngineVersion !== currentSnapshot.engineVersion) {
        return refuse('engine_mismatch', 'The worker version differs from the reviewed one');
    }
    if (observedPageCount !== currentSnapshot.pageCount) {
        return refuse('page_count_mismatch', 'The PDF page count differs from the reviewed one');
    }

    const files: ReviewedSourceFiles = {
        pdf: new Uint8Array(input.files.pdf),
        music: new Uint8Array(input.files.music),
        layout: new Uint8Array(input.files.layout),
    };
    for (const name of ARTIFACTS) {
        if (!hasExpectedHeader(name, files[name], currentSnapshot.format)) {
            return refuse('file_kind_mismatch', `The ${name} bytes do not match the expected file kind`);
        }
    }
    for (const name of ARTIFACTS) {
        if (!matchesDigest(files[name], currentSnapshot[`${name}Sha256`])) {
            return refuse('digest_mismatch', `The ${name} bytes do not match the reviewed digest`);
        }
    }
    return { ok: true, snapshot: { ...currentSnapshot }, files };
};
