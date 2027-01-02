import { createHash } from 'node:crypto';

import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';

import { verifyReviewedSource } from './reviewedSource.js';
import type { ReviewedMusicFormat, ReviewedSourceInput, ReviewedSourceSnapshot } from './reviewedSource.js';

const ENGINE = 'audiveris-5.6.1+svc-30';
const ARTIFACTS = ['pdf', 'music', 'layout'] as const;

type Files = ReviewedSourceInput['files'];

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const mapFiles = (files: Files, change: (bytes: Uint8Array) => Uint8Array): Files => ({
    pdf: change(files.pdf),
    music: change(files.music),
    layout: change(files.layout),
});

const STUDIES = {
    A: { documentId: '11111111-1111-4111-8111-111111111111', pdfContentRevision: 0, pageCount: 1, step: 'C' },
    B: { documentId: '22222222-2222-4222-8222-222222222222', pdfContentRevision: 7, pageCount: 2, step: 'D' },
};
type Study = keyof typeof STUDIES;

const makeFiles = (study: Study, format: ReviewedMusicFormat): Files => {
    const { step, pageCount } = STUDIES[study];
    const xml = Buffer.from(
        `<score-partwise><part id="P1"><measure number="1"><note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration></note></measure></part></score-partwise>`,
    );
    const zip = new AdmZip();
    zip.addFile('score.musicxml', xml);
    return {
        pdf: Buffer.from(`%PDF-1.7 synthetic study ${study}`),
        music: format === 'mxl' ? zip.toBuffer() : xml,
        layout: Buffer.from(JSON.stringify({ study, pageCount })),
    };
};

const makeInput = (study: Study = 'A', format: ReviewedMusicFormat = 'musicxml'): ReviewedSourceInput => {
    const { documentId, pdfContentRevision, pageCount } = STUDIES[study];
    const files = makeFiles(study, format);
    const snapshot: ReviewedSourceSnapshot = {
        format,
        documentId,
        pdfContentRevision,
        selectionRevision: 3,
        engineVersion: ENGINE,
        pageCount,
        pdfSha256: sha256(files.pdf),
        musicSha256: sha256(files.music),
        layoutSha256: sha256(files.layout),
    };
    return {
        jobSnapshot: snapshot,
        currentSnapshot: { ...snapshot },
        observedPageCount: pageCount,
        currentEngineVersion: ENGINE,
        files,
    };
};

const OFFSET = 13;
const padded = (bytes: Uint8Array): ArrayBuffer => {
    const backing = new Uint8Array(bytes.length + 2 * OFFSET).fill(0xaa);
    backing.set(bytes, OFFSET);
    return backing.buffer;
};
const VIEWS = {
    Uint8Array: (bytes: Uint8Array) => new Uint8Array(padded(bytes), OFFSET, bytes.length),
    Buffer: (bytes: Uint8Array) => Buffer.from(padded(bytes), OFFSET, bytes.length),
};

const expectAccepted = (input: ReviewedSourceInput) => {
    const result = verifyReviewedSource(input);
    if (!result.ok) throw new Error(`refused: ${result.reason}`);
    return result;
};

describe.each([
    ['A', 'musicxml'],
    ['A', 'mxl'],
    ['B', 'musicxml'],
    ['B', 'mxl'],
] as const)('verifyReviewedSource exact match: study %s as %s', (study, format) => {
    it('accepts the study and returns its snapshot with isolated copies', () => {
        const input = makeInput(study, format);
        const { snapshot, files } = expectAccepted(input);

        expect(snapshot).toEqual(input.currentSnapshot);
        expect(snapshot.pdfContentRevision).toBe(STUDIES[study].pdfContentRevision);
        for (const name of ARTIFACTS) {
            expect(Buffer.from(files[name])).toEqual(Buffer.from(input.files[name]));
            expect(files[name].buffer).not.toBe(input.files[name].buffer);
        }
    });

    it.each(['Uint8Array', 'Buffer'] as const)(
        'reads only an offset %s view and survives mutation of the originals',
        (view) => {
            const input = makeInput(study, format);
            const expected = mapFiles(input.files, (bytes) => Uint8Array.from(bytes));
            const files = mapFiles(input.files, VIEWS[view]);
            const currentSnapshot = { ...input.currentSnapshot };
            const result = expectAccepted({ ...input, currentSnapshot, files });

            for (const name of ARTIFACTS) new Uint8Array(files[name].buffer).fill(0);
            currentSnapshot.pdfSha256 = '0'.repeat(64);

            expect(result.files).toEqual(expected);
            expect(result.snapshot).toEqual(input.currentSnapshot);
            for (const name of ARTIFACTS) {
                expect(result.files[name].byteOffset).toBe(0);
                expect(result.files[name].buffer.byteLength).toBe(expected[name].length);
                expect(sha256(result.files[name])).toBe(input.currentSnapshot[`${name}Sha256`]);
            }
        },
    );
});

describe('verifyReviewedSource refusals', () => {
    const base = makeInput();
    const expectRefused = (input: unknown, reason: string) => {
        const result = verifyReviewedSource(input as ReviewedSourceInput);
        expect(result).toEqual({ ok: false, reason, message: expect.any(String) });
    };

    it.each([
        ['format', 'mxl', 'snapshot_mismatch'],
        ['documentId', STUDIES.B.documentId, 'snapshot_mismatch'],
        ['pdfContentRevision', 1, 'snapshot_mismatch'],
        ['selectionRevision', 4, 'stale_selection'],
        ['engineVersion', 'audiveris-5.6.1+svc-31', 'snapshot_mismatch'],
        ['pageCount', 2, 'snapshot_mismatch'],
        ['pdfSha256', '0'.repeat(64), 'snapshot_mismatch'],
        ['musicSha256', '0'.repeat(64), 'snapshot_mismatch'],
        ['layoutSha256', '0'.repeat(64), 'snapshot_mismatch'],
    ])('refuses when %s changed after job creation', (field, value, reason) => {
        expectRefused({ ...base, currentSnapshot: { ...base.currentSnapshot, [field]: value } }, reason);
    });

    it('refuses a worker whose version differs only in its audiveris prefix', () => {
        expectRefused({ ...base, currentEngineVersion: 'audiveris-5.6.2+svc-30' }, 'engine_mismatch');
    });

    it('refuses an observed page count that differs from the reviewed one', () => {
        expectRefused({ ...base, observedPageCount: 2 }, 'page_count_mismatch');
    });

    it.each(ARTIFACTS)('refuses one changed byte in %s', (name) => {
        const changed = Uint8Array.from(base.files[name]);
        changed[0]! ^= 1;
        expectRefused({ ...base, files: { ...base.files, [name]: changed } }, 'digest_mismatch');
    });

    it('refuses another study with the same rhythm', () => {
        expectRefused({ ...base, files: { ...base.files, music: makeInput('B').files.music } }, 'digest_mismatch');
    });

    it.each([
        ['format', 'pdf'],
        ['documentId', 'AAAAAAAA-1111-4111-8111-111111111111'],
        ['pdfContentRevision', -1],
        ['pdfContentRevision', undefined],
        ['selectionRevision', 0],
        ['selectionRevision', 1.5],
        ['engineVersion', 'svc-30'],
        ['pageCount', 0],
        ['pdfSha256', base.currentSnapshot.pdfSha256.toUpperCase()],
        ['musicSha256', base.currentSnapshot.musicSha256.slice(1)],
        ['layoutSha256', [base.currentSnapshot.layoutSha256]],
    ])('refuses malformed %s (%j) even when both snapshots agree', (field, value) => {
        const snapshot = { ...base.currentSnapshot, [field]: value };
        expectRefused({ ...base, jobSnapshot: snapshot, currentSnapshot: snapshot }, 'malformed_input');
    });

    it.each([
        ['a malformed job snapshot', { jobSnapshot: { ...base.jobSnapshot, selectionRevision: 0 } }],
        ['a missing observed page count', { observedPageCount: undefined }],
        ['a suffix-only worker version', { currentEngineVersion: 'svc-30' }],
        ['a missing file', { files: { ...base.files, layout: undefined } }],
        ['a file that is not a byte view', { files: { ...base.files, pdf: Array.from(base.files.pdf) } }],
    ])('refuses %s', (_, change) => {
        expectRefused({ ...base, ...change }, 'malformed_input');
    });
});
