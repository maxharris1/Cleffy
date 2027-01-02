import { createHash } from 'node:crypto';

import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';

import { ENGINE_VERSION, MAX_PAGES } from './job.js';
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
        status: 'active',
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
    expect(result).toEqual({ ok: false, reason, message: expect.stringMatching(/\S/) });
    expect(Reflect.ownKeys(result).sort()).toEqual(['message', 'ok', 'reason']);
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

type Replace = (input: ReviewedSourceInput, change: (value: object) => unknown) => unknown;

const OBJECTS: readonly (readonly [string, string, Replace])[] = [
    ['input', 'observedPageCount', (input, change) => change(input)],
    ['jobSnapshot', 'status', (input, change) => ({ ...input, jobSnapshot: change(input.jobSnapshot) })],
    ['currentSnapshot', 'status', (input, change) => ({ ...input, currentSnapshot: change(input.currentSnapshot) })],
    ['files', 'pdf', (input, change) => ({ ...input, files: change(input.files) })],
];

const define = (value: object, key: PropertyKey, descriptor: PropertyDescriptor): object =>
    Object.defineProperty({ ...value }, key, { configurable: true, ...descriptor });

describe.each(OBJECTS)('verifyReviewedSource shape of %s', (_, key, replace) => {
    const base = makeInput();

    it.each([undefined, null, 'text', 1, true, () => ({})])('refuses %s in its place', (value) => {
        expectRefused(
            replace(base, () => value),
            'malformed_input',
        );
    });

    it('refuses each missing key', () => {
        replace(base, (value) => {
            for (const missing of Object.keys(value)) {
                const partial = Object.fromEntries(Object.entries(value).filter(([name]) => name !== missing));
                expectRefused(
                    replace(base, () => partial),
                    'malformed_input',
                );
            }
        });
    });

    it.each<[string, (value: object) => unknown]>([
        ['an extra key', (value) => ({ ...value, extra: 1 })],
        ['a hidden extra key', (value) => define(value, 'extra', { value: 1, enumerable: false })],
        ['a Symbol key', (value) => ({ ...value, [Symbol('extra')]: 1 })],
        ['an own __proto__ key', (value) => define(value, '__proto__', { value: {}, enumerable: true })],
        ['an own __proto__ key from JSON.parse', (value) => Object.assign(JSON.parse('{"__proto__":{}}'), value)],
        ['a hidden required key', (value) => define(value, key, { enumerable: false })],
        ['a setter', (value) => define(value, key, { set: () => undefined, enumerable: true })],
        ['an array', () => []],
        ['a Map', (value) => new Map(Object.entries(value))],
        ['a null-prototype object', (value) => Object.assign(Object.create(null), value)],
        ['inherited keys', (value) => Object.create(value)],
        ['a class instance', (value) => Object.assign(new (class Selection {})(), value)],
        ['a Proxy', (value) => new Proxy(value, {})],
    ])('refuses %s', (_case, change) => {
        expectRefused(replace(base, change), 'ambiguous_input');
    });

    it('refuses a getter without running it', () => {
        let reads = 0;
        const withGetter = (value: object) =>
            define(value, key, {
                get: () => {
                    reads += 1;
                    return Reflect.get(value, key);
                },
                enumerable: true,
            });
        expectRefused(replace(base, withGetter), 'ambiguous_input');
        expect(reads).toBe(0);
    });
});

describe('verifyReviewedSource ambiguous values', () => {
    const base = makeInput();
    const onBoth = (change: object) => {
        const snapshot = { ...base.currentSnapshot, ...change };
        return { ...base, jobSnapshot: snapshot, currentSnapshot: { ...snapshot } };
    };

    it.each(['pdfContentRevision', 'selectionRevision', 'pageCount'])('refuses -0 as %s', (field) => {
        expectRefused(onBoth({ [field]: -0 }), 'ambiguous_input');
    });

    it('refuses -0 as the observed page count', () => {
        expectRefused({ ...base, observedPageCount: -0 }, 'ambiguous_input');
    });

    it.each([null, 0, -1, 1.5, NaN, Infinity, 2 ** 53, '1', 1n])('refuses %s as the observed page count', (value) => {
        expectRefused({ ...base, observedPageCount: value }, 'malformed_input');
    });

    const { documentId, pdfSha256 } = base.currentSnapshot;
    it.each([
        ['documentId', 'abcdefab-1111-4111-8111-11111111111A'],
        ['documentId', documentId.replaceAll('-', '')],
        ['documentId', `{${documentId}}`],
        ['documentId', `urn:uuid:${documentId}`],
        ['documentId', `${documentId}\n`],
        ['pdfSha256', `0x${pdfSha256.slice(2)}`],
        ['pdfSha256', ` ${pdfSha256}`],
        ['pdfSha256', `${pdfSha256}\n`],
        ['musicSha256', 'A'.repeat(64)],
        ['layoutSha256', 'g'.repeat(64)],
        ['engineVersion', `${ENGINE}\n`],
        ['status', 'Revoked'],
        ['status', undefined],
    ])('refuses non-canonical %s %j', (field, value) => {
        expectRefused(onBoth({ [field]: value }), 'malformed_input');
    });
});

describe('verifyReviewedSource byte views', () => {
    const detached = (bytes: Uint8Array) => {
        const view = Uint8Array.from(bytes);
        structuredClone(view.buffer, { transfer: [view.buffer] });
        return view;
    };
    const shrunk = (bytes: Uint8Array) => {
        const buffer = Reflect.construct(ArrayBuffer, [bytes.length, { maxByteLength: bytes.length }]);
        const view = new Uint8Array(buffer, 1, bytes.length - 1);
        Reflect.get(buffer, 'resize').call(buffer, 0);
        return view;
    };
    const shared = (bytes: Uint8Array) => {
        const view = new Uint8Array(new SharedArrayBuffer(bytes.length));
        view.set(bytes);
        return view;
    };
    const shadowed = (key: PropertyKey) => (bytes: Uint8Array) =>
        Object.defineProperty(Uint8Array.from(bytes), key, { value: 1 });

    describe.each(ARTIFACTS)('%s', (name) => {
        const base = makeInput();
        const withView = (change: (bytes: Uint8Array) => unknown) => ({
            ...base,
            files: { ...base.files, [name]: change(base.files[name]) },
        });

        it.each<[string, (bytes: Uint8Array) => unknown]>([
            ['null', () => null],
            ['a string', (bytes) => Buffer.from(bytes).toString('latin1')],
            ['an ArrayBuffer', (bytes) => Uint8Array.from(bytes).buffer],
            ['a DataView', (bytes) => new DataView(Uint8Array.from(bytes).buffer)],
            ['an Int8Array', (bytes) => Int8Array.from(bytes)],
            ['a Uint8ClampedArray', (bytes) => Uint8ClampedArray.from(bytes)],
            ['an object posing as a Uint8Array', () => Object.create(Uint8Array.prototype)],
        ])('refuses %s', (_, change) => {
            expectRefused(withView(change), 'malformed_input');
        });

        it.each<[string, (bytes: Uint8Array) => unknown]>([
            ['a detached view', detached],
            ['a view outside its shrunken buffer', shrunk],
            ['a shared-memory view', shared],
            ['a Proxy', (bytes) => new Proxy(bytes, {})],
            ['a subclass', (bytes) => new (class View extends Uint8Array {})(bytes)],
            ['its own buffer', shadowed('buffer')],
            ['its own byteLength', shadowed('byteLength')],
            ['its own byteOffset', shadowed('byteOffset')],
            ['a Symbol key', shadowed(Symbol('extra'))],
        ])('refuses %s', (_, change) => {
            expectRefused(withView(change), 'ambiguous_input');
        });
    });
});

describe.each(['musicxml', 'mxl'] as const)('verifyReviewedSource superseded %s selections', (format) => {
    it.each([
        ['job', 'revoked', 'active'],
        ['current', 'active', 'revoked'],
        ['job and current', 'revoked', 'revoked'],
    ] as const)('refuses a revoked %s snapshot', (_, job, current) => {
        const input = makeInput('A', format);
        expectRefused(
            {
                ...input,
                jobSnapshot: { ...input.jobSnapshot, status: job },
                currentSnapshot: { ...input.currentSnapshot, status: current },
            },
            'revoked',
        );
    });

    it('refuses A after A to B to A with identical bytes', () => {
        const first = makeInput('A', format);
        const again = { ...first.currentSnapshot, selectionRevision: first.jobSnapshot.selectionRevision + 2 };
        const files = mapFiles(first.files, (bytes) => Uint8Array.from(bytes));

        expectAccepted({ ...first, files });
        expectAccepted({ ...first, jobSnapshot: again, currentSnapshot: { ...again }, files });
        expectRefused({ ...first, currentSnapshot: again, files }, 'stale_selection');
    });
});

describe('verifyReviewedSource engine version', () => {
    const withEngine = (job: string, current: string, worker: string) => {
        const input = makeInput();
        return {
            ...input,
            jobSnapshot: { ...input.jobSnapshot, engineVersion: job },
            currentSnapshot: { ...input.currentSnapshot, engineVersion: current },
            currentEngineVersion: worker,
        };
    };
    const OTHER_PREFIX = ENGINE_VERSION.replace(/^audiveris-[^+]+/, 'audiveris-99.0.0');

    it('accepts the version this worker reports', () => {
        expectAccepted(withEngine(ENGINE_VERSION, ENGINE_VERSION, ENGINE_VERSION));
    });

    it.each([
        ['worker', ENGINE_VERSION, ENGINE_VERSION, OTHER_PREFIX, 'engine_mismatch'],
        ['snapshots', OTHER_PREFIX, OTHER_PREFIX, ENGINE_VERSION, 'engine_mismatch'],
        ['current snapshot', ENGINE_VERSION, OTHER_PREFIX, OTHER_PREFIX, 'snapshot_mismatch'],
        ['job snapshot', OTHER_PREFIX, ENGINE_VERSION, ENGINE_VERSION, 'snapshot_mismatch'],
    ])('refuses a changed prefix with the same service suffix on the %s', (_, job, current, worker, reason) => {
        expect(OTHER_PREFIX.split('+')[1]).toBe(ENGINE_VERSION.split('+')[1]);
        expectRefused(withEngine(job, current, worker), reason);
    });
});
