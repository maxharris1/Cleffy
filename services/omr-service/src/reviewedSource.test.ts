import { createHash } from 'node:crypto';

import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';

import { MAX_PAGES } from './job.js';
import {
    MAX_REVIEWED_LAYOUT_BYTES,
    MAX_REVIEWED_MUSIC_BYTES,
    MAX_REVIEWED_PAGES,
    MAX_REVIEWED_PDF_BYTES,
    verifyReviewedSource,
} from './reviewedSource.js';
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

const makeXml = (step: string): Buffer =>
    Buffer.from(
        `<score-partwise><part id="P1"><measure number="1"><note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration></note></measure></part></score-partwise>`,
    );

const makeMxl = (xml: Buffer, comment = ''): Buffer => {
    const container = Buffer.from(
        '<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>',
    );
    const zip = new AdmZip();
    zip.addFile('META-INF/container.xml', container);
    zip.addFile('score.musicxml', xml, comment);
    return zip.toBuffer();
};

const makeFiles = (study: Study, format: ReviewedMusicFormat): Files => {
    const { step, pageCount } = STUDIES[study];
    const xml = makeXml(step);
    return {
        pdf: Buffer.from(`%PDF-1.7 synthetic study ${study}`),
        music: format === 'mxl' ? makeMxl(xml) : xml,
        layout: Buffer.from(JSON.stringify({ study, pageCount, systems: [{ x: 100, y: 200 }] })),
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

const expectRefused = (input: unknown, reason: string) => {
    const result = verifyReviewedSource(input as ReviewedSourceInput);
    expect(result).toEqual({ ok: false, reason, message: expect.any(String) });
};

const withMatchedFiles = (input: ReviewedSourceInput, files: Partial<Files>): ReviewedSourceInput => {
    const nextFiles: Files = { ...input.files, ...files };
    const snapshot: ReviewedSourceSnapshot = {
        ...input.currentSnapshot,
        pdfSha256: sha256(nextFiles.pdf),
        musicSha256: sha256(nextFiles.music),
        layoutSha256: sha256(nextFiles.layout),
    };
    return { ...input, jobSnapshot: snapshot, currentSnapshot: { ...snapshot }, files: nextFiles };
};

const makeSizedBytes = (size: number, prefix: string, suffix = ''): Uint8Array => {
    const bytes = new Uint8Array(size);
    bytes.set(Buffer.from(prefix), 0);
    if (suffix) bytes.set(Buffer.from(suffix), size - suffix.length);
    return bytes;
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
        changed[Math.floor(changed.length / 2)]! ^= 1;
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

describe('verifyReviewedSource substitutions', () => {
    it('refuses a same-page-count PDF swap', () => {
        const input = makeInput('A', 'musicxml');
        const swappedPdf = Buffer.from('%PDF-1.7 synthetic study A swapped');
        expectRefused({ ...input, files: { ...input.files, pdf: swappedPdf } }, 'digest_mismatch');
    });

    it.each(['musicxml', 'mxl'] as const)('refuses a pitch-only change in %s', (format) => {
        const input = makeInput('A', format);
        const xml = makeXml('E');
        const music = format === 'mxl' ? makeMxl(xml) : xml;
        expectRefused({ ...input, files: { ...input.files, music } }, 'digest_mismatch');
    });

    it('refuses a shifted map', () => {
        const input = makeInput('A', 'musicxml');
        const shifted = Buffer.from(
            JSON.stringify({ study: 'A', pageCount: STUDIES.A.pageCount, systems: [{ x: 101, y: 200 }] }),
        );
        expectRefused({ ...input, files: { ...input.files, layout: shifted } }, 'digest_mismatch');
    });

    it('refuses a repacked MXL archive without registration', () => {
        const input = makeInput('A', 'mxl');
        const repacked = makeMxl(makeXml(STUDIES.A.step), 'repacked');
        expect(Buffer.from(repacked)).not.toEqual(Buffer.from(input.files.music));
        expectRefused({ ...input, files: { ...input.files, music: repacked } }, 'digest_mismatch');
    });

    it.each([
        ['MXL bytes under musicxml (digest mismatched)', 'musicxml', 'mxl', false],
        ['MXL bytes under musicxml (digest matched)', 'musicxml', 'mxl', true],
        ['XML bytes under mxl (digest mismatched)', 'mxl', 'musicxml', false],
        ['XML bytes under mxl (digest matched)', 'mxl', 'musicxml', true],
    ] as const)('refuses XML versus MXL mismatch: %s', (_, declaredFormat, actualFormat, matchDigest) => {
        const input = makeInput('A', declaredFormat);
        const wrongBytes = makeFiles('A', actualFormat).music;
        const candidate = matchDigest
            ? withMatchedFiles(input, { music: wrongBytes })
            : { ...input, files: { ...input.files, music: wrongBytes } };
        expectRefused(candidate, 'file_kind_mismatch');
    });

    const SUBSETS: readonly (readonly (typeof ARTIFACTS)[number][])[] = [
        ['pdf'],
        ['music'],
        ['layout'],
        ['pdf', 'music'],
        ['pdf', 'layout'],
        ['music', 'layout'],
        ['pdf', 'music', 'layout'],
    ];
    const CROSS_STUDY_CASES = (['musicxml', 'mxl'] as const).flatMap((format) =>
        (
            [
                ['A', 'B'],
                ['B', 'A'],
            ] as const
        ).flatMap(([target, other]) => SUBSETS.map((subset) => [format, target, other, subset] as const)),
    );

    it.each(CROSS_STUDY_CASES)('refuses cross-study substitution (%s, %s<-%s, %j)', (format, target, other, subset) => {
        const input = makeInput(target, format);
        const otherFiles = makeFiles(other, format);
        const files: Files = {
            pdf: subset.includes('pdf') ? otherFiles.pdf : input.files.pdf,
            music: subset.includes('music') ? otherFiles.music : input.files.music,
            layout: subset.includes('layout') ? otherFiles.layout : input.files.layout,
        };
        expectRefused({ ...input, files }, 'digest_mismatch');
    });

    it.each([
        ['A', 'B', 'musicxml'],
        ['B', 'A', 'mxl'],
    ] as const)('refuses swapping in the other study snapshot (%s<-%s, %s)', (target, other, format) => {
        const input = makeInput(target, format);
        const otherInput = makeInput(other, format);
        expectRefused({ ...input, currentSnapshot: otherInput.currentSnapshot }, 'snapshot_mismatch');
    });
});

describe('verifyReviewedSource file-kind header checks', () => {
    it.each([
        ['PDF %PDF-1.7', 'musicxml', 'pdf', Buffer.from('%PDF-1.7 body')],
        ['XML with UTF-8 BOM', 'musicxml', 'music', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), makeXml('C')])],
        ['XML with leading whitespace', 'musicxml', 'music', Buffer.concat([Buffer.from(' \t\r\n'), makeXml('C')])],
        ['XML with <?xml declaration', 'musicxml', 'music', Buffer.from('<?xml version="1.0"?><score-partwise/>')],
        [
            'XML with <!DOCTYPE declaration',
            'musicxml',
            'music',
            Buffer.from('<!DOCTYPE score-partwise><score-partwise/>'),
        ],
        ['MXL 30-byte local header', 'mxl', 'music', makeSizedBytes(30, 'PK\x03\x04')],
        ['Layout wrapped in ASCII whitespace', 'musicxml', 'layout', Buffer.from(' \t\r\n{"study":"A"}\r\n\t ')],
    ] as const)('accepts valid header: %s', (_, format, artifact, bytes) => {
        const input = withMatchedFiles(makeInput('A', format), { [artifact]: bytes });
        expectAccepted(input);
    });

    it.each([
        ['PDF with NUL prefix', 'musicxml', 'pdf', Buffer.from('\x00%PDF-1.7')],
        ['PDF with no version', 'musicxml', 'pdf', Buffer.from('%PDF-')],
        ['PDF with non-digit version', 'musicxml', 'pdf', Buffer.from('%PDF-1.x')],
        ['PDF empty bytes', 'musicxml', 'pdf', Buffer.alloc(0)],
        ['MXL 29-byte PK\\x03\\x04', 'mxl', 'music', makeSizedBytes(29, 'PK\x03\x04')],
        ['MXL EOCD PK\\x05\\x06', 'mxl', 'music', makeSizedBytes(30, 'PK\x05\x06')],
        ['MXL with NUL prefix', 'mxl', 'music', makeSizedBytes(30, '\x00PK\x03\x04')],
        ['MXL empty bytes', 'mxl', 'music', Buffer.alloc(0)],
        ['XML with NUL prefix', 'musicxml', 'music', Buffer.from('\x00<score-partwise/>')],
        ['XML with whitespace then NUL', 'musicxml', 'music', Buffer.from(' \x00<score-partwise/>')],
        ['XML UTF-16 LE bytes', 'musicxml', 'music', Buffer.from([0xff, 0xfe, 0x3c, 0x00])],
        ['XML invalid tag start', 'musicxml', 'music', Buffer.from('<1bad/>')],
        ['XML empty bytes', 'musicxml', 'music', Buffer.alloc(0)],
        ['Layout with NUL prefix', 'musicxml', 'layout', Buffer.from('\x00{"study":"A"}')],
        ['Layout with unclosed {', 'musicxml', 'layout', Buffer.from('{"study":"A"')],
        ['Layout with leading [', 'musicxml', 'layout', Buffer.from('[1,2]')],
        ['Layout with trailing NUL', 'musicxml', 'layout', Buffer.from('{}\x00')],
        ['Layout empty bytes', 'musicxml', 'layout', Buffer.alloc(0)],
    ] as const)('refuses invalid header with matched digest: %s', (_, format, artifact, bytes) => {
        const input = withMatchedFiles(makeInput('A', format), { [artifact]: bytes });
        expectRefused(input, 'file_kind_mismatch');
    });
});

describe('verifyReviewedSource limit boundaries', () => {
    it('matches the worker MAX_PAGES constant', () => {
        expect(MAX_REVIEWED_PAGES).toBe(MAX_PAGES);
    });

    it('accepts 60 observed and 60 reviewed pages', () => {
        const base = makeInput('A', 'musicxml');
        const snapshot = { ...base.currentSnapshot, pageCount: MAX_REVIEWED_PAGES };
        expectAccepted({
            ...base,
            jobSnapshot: snapshot,
            currentSnapshot: { ...snapshot },
            observedPageCount: MAX_REVIEWED_PAGES,
        });
    });

    it.each([
        ['61 observed pages', (base: ReviewedSourceInput) => ({ ...base, observedPageCount: MAX_REVIEWED_PAGES + 1 })],
        [
            '61 reviewed pages on both snapshots',
            (base: ReviewedSourceInput) => {
                const snapshot = { ...base.currentSnapshot, pageCount: MAX_REVIEWED_PAGES + 1 };
                return {
                    ...base,
                    jobSnapshot: snapshot,
                    currentSnapshot: { ...snapshot },
                    observedPageCount: MAX_REVIEWED_PAGES + 1,
                };
            },
        ],
        [
            '61 pages on jobSnapshot alone',
            (base: ReviewedSourceInput) => ({
                ...base,
                jobSnapshot: { ...base.jobSnapshot, pageCount: MAX_REVIEWED_PAGES + 1 },
            }),
        ],
        [
            '61 pages on currentSnapshot alone',
            (base: ReviewedSourceInput) => ({
                ...base,
                currentSnapshot: { ...base.currentSnapshot, pageCount: MAX_REVIEWED_PAGES + 1 },
            }),
        ],
    ])('refuses %s as limit_exceeded', (_, mutate) => {
        expectRefused(mutate(makeInput('A', 'musicxml')), 'limit_exceeded');
    });

    it.each([
        ['pdf', 'musicxml', MAX_REVIEWED_PDF_BYTES, '%PDF-1.7', ''],
        ['music', 'musicxml', MAX_REVIEWED_MUSIC_BYTES, '<score-partwise/>', ''],
        ['music', 'mxl', MAX_REVIEWED_MUSIC_BYTES, 'PK\x03\x04', ''],
        ['layout', 'musicxml', MAX_REVIEWED_LAYOUT_BYTES, '{', '}'],
    ] as const)(
        'accepts %s (%s) at its exact byte limit and refuses +1 byte before header and digest checks',
        (name, format, limit, pre, suf) => {
            const base = makeInput('A', format);
            const exact = makeSizedBytes(limit, pre, suf);
            expectAccepted(withMatchedFiles(base, { [name]: exact }));

            const over = makeSizedBytes(limit + 1, pre, suf);
            expectRefused({ ...base, files: { ...base.files, [name]: over } }, 'limit_exceeded');
            expectRefused({ ...base, files: { ...base.files, [name]: new Uint8Array(limit + 1) } }, 'limit_exceeded');
        },
    );
});
