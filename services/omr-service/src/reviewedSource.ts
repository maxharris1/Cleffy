import { createHash, timingSafeEqual } from 'node:crypto';
import { types } from 'node:util';

export const MAX_REVIEWED_PAGES = 60;
export const MAX_REVIEWED_PDF_BYTES = 60 * 1024 * 1024;
export const MAX_REVIEWED_MUSIC_BYTES = 4 * 1024 * 1024;
export const MAX_REVIEWED_LAYOUT_BYTES = 4 * 1024 * 1024;

const MIN_MXL_HEADER_BYTES = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENGINE_VERSION_RE = /^audiveris-\d+\.\d+\.\d+\+svc-\d+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type ReviewedMusicFormat = 'musicxml' | 'mxl';
export type ReviewedSourceStatus = 'active' | 'revoked';

export interface ReviewedSourceSnapshot {
    readonly status: ReviewedSourceStatus;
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
    | 'ambiguous_input'
    | 'revoked'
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

type Refusal = Extract<ReviewedSourceResult, { ok: false }>;
type Read<T> = { readonly ok: true; readonly value: T } | Refusal;

const INPUT_KEYS = [
    'jobSnapshot',
    'currentSnapshot',
    'observedPageCount',
    'currentEngineVersion',
    'files',
] as const satisfies readonly (keyof ReviewedSourceInput)[];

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

const isIntegerFrom = (min: number, value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= min;

const isText = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && pattern.test(value);

const SNAPSHOT_CHECKS: Record<keyof ReviewedSourceSnapshot, (value: unknown) => boolean> = {
    status: (value) => value === 'active' || value === 'revoked',
    format: (value) => value === 'musicxml' || value === 'mxl',
    documentId: (value) => isText(UUID_RE, value),
    pdfContentRevision: (value) => isIntegerFrom(0, value),
    selectionRevision: (value) => isIntegerFrom(1, value),
    engineVersion: (value) => isText(ENGINE_VERSION_RE, value),
    pageCount: (value) => isIntegerFrom(1, value),
    pdfSha256: (value) => isText(SHA256_RE, value),
    musicSha256: (value) => isText(SHA256_RE, value),
    layoutSha256: (value) => isText(SHA256_RE, value),
};
const SNAPSHOT_KEYS = Object.keys(SNAPSHOT_CHECKS) as (keyof ReviewedSourceSnapshot)[];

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

const refuse = (reason: ReviewedSourceRefusal, message: string): Refusal => ({ ok: false, reason, message });

const copyPlainDataProperties = <K extends string>(
    value: unknown,
    keys: readonly K[],
    label: string,
): Read<Record<K, unknown>> => {
    if (typeof value !== 'object' || value === null) {
        return refuse('malformed_input', `The ${label} is missing or not an object`);
    }
    if (types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) {
        return refuse('ambiguous_input', `The ${label} is not a plain object`);
    }
    if (Reflect.ownKeys(value).some((key) => !(keys as readonly PropertyKey[]).includes(key))) {
        return refuse('ambiguous_input', `The ${label} has an unexpected key`);
    }
    const record = {} as Record<K, unknown>;
    for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor) return refuse('malformed_input', `The ${label} has no ${key}`);
        if (!('value' in descriptor) || !descriptor.enumerable) {
            return refuse('ambiguous_input', `The ${label} ${key} is not a plain value`);
        }
        if (Object.is(descriptor.value, -0)) return refuse('ambiguous_input', `The ${label} ${key} is negative zero`);
        record[key] = descriptor.value;
    }
    return { ok: true, value: record };
};

const readSnapshot = (value: unknown, label: string): Read<ReviewedSourceSnapshot> => {
    const read = copyPlainDataProperties(value, SNAPSHOT_KEYS, label);
    if (!read.ok) return read;
    const malformed = SNAPSHOT_KEYS.find((key) => !SNAPSHOT_CHECKS[key](read.value[key]));
    if (malformed) return refuse('malformed_input', `The ${label} ${malformed} is malformed`);
    return { ok: true, value: read.value as unknown as ReviewedSourceSnapshot };
};

/** `at` throws when the buffer is detached or has shrunk past the view, and copying would throw too. */
const isReadable = (view: Uint8Array): boolean => {
    try {
        Uint8Array.prototype.at.call(view, 0);
        return true;
    } catch {
        return false;
    }
};

const isPlainByteView = (view: Uint8Array): boolean => {
    const prototype: unknown = Object.getPrototypeOf(view);
    return (
        (prototype === Uint8Array.prototype || prototype === Buffer.prototype) &&
        Object.getOwnPropertySymbols(view).length === 0 &&
        !['buffer', 'byteLength', 'byteOffset'].some((key) => Object.hasOwn(view, key)) &&
        types.isArrayBuffer(view.buffer) &&
        isReadable(view)
    );
};

const readFiles = (value: unknown): Read<ReviewedSourceFiles> => {
    const read = copyPlainDataProperties(value, ARTIFACTS, 'reviewed files');
    if (!read.ok) return read;
    for (const name of ARTIFACTS) {
        const view = read.value[name];
        if (types.isProxy(view)) return refuse('ambiguous_input', `The ${name} file is a proxy`);
        if (!types.isUint8Array(view)) return refuse('malformed_input', `The ${name} file is not a byte view`);
        if (!isPlainByteView(view)) {
            return refuse('ambiguous_input', `The ${name} file is not a plain, readable byte view`);
        }
    }
    return { ok: true, value: read.value as Record<ArtifactName, Uint8Array> };
};

/**
 * Checks that the files about to be converted are the ones that were reviewed, and
 * returns private copies of them only on a full match.
 *
 * It detects changed bytes or a changed selection between two snapshots the caller
 * has already authorized. It does not establish ownership, editorial accuracy or
 * the authority to commit a result. It enforces the `MAX_REVIEWED_*` limits before copying.
 *
 * A refusal carries no partial result and is never a cue to fall back to optical processing.
 *
 * Callers must still:
 * - validate the contents of the returned files, which are checked here only for file kind
 *   and digest;
 * - recheck access, `pdfContentRevision` and `selectionRevision` atomically with committing
 *   the result, because any of them can change after this returns.
 */
export const verifyReviewedSource = (input: ReviewedSourceInput): ReviewedSourceResult => {
    const inputRead = copyPlainDataProperties(input, INPUT_KEYS, 'input');
    if (!inputRead.ok) return inputRead;
    const jobRead = readSnapshot(inputRead.value.jobSnapshot, 'job snapshot');
    if (!jobRead.ok) return jobRead;
    const currentRead = readSnapshot(inputRead.value.currentSnapshot, 'current snapshot');
    if (!currentRead.ok) return currentRead;
    const filesRead = readFiles(inputRead.value.files);
    if (!filesRead.ok) return filesRead;

    const jobSnapshot = jobRead.value;
    const currentSnapshot = currentRead.value;
    const views = filesRead.value;
    const { observedPageCount, currentEngineVersion } = inputRead.value;
    if (!isIntegerFrom(1, observedPageCount) || !isText(ENGINE_VERSION_RE, currentEngineVersion)) {
        return refuse('malformed_input', 'The observed page count or worker version is malformed');
    }

    if (jobSnapshot.status === 'revoked' || currentSnapshot.status === 'revoked') {
        return refuse('revoked', 'The reviewed source was revoked');
    }

    if (
        observedPageCount > MAX_REVIEWED_PAGES ||
        jobSnapshot.pageCount > MAX_REVIEWED_PAGES ||
        currentSnapshot.pageCount > MAX_REVIEWED_PAGES
    ) {
        return refuse('limit_exceeded', `Page count exceeds the ${MAX_REVIEWED_PAGES}-page limit`);
    }
    for (const name of ARTIFACTS) {
        if (views[name].byteLength > FILE_BYTE_LIMITS[name]) {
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
        pdf: new Uint8Array(views.pdf),
        music: new Uint8Array(views.music),
        layout: new Uint8Array(views.layout),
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
    return { ok: true, snapshot: currentSnapshot, files };
};
