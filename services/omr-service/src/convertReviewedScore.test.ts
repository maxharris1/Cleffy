import { createHash } from 'node:crypto';

import AdmZip from 'adm-zip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { convertReviewedScore } from './convertReviewedScore.js';
import { attachReviewedLayout } from './reviewedScoreLayout.js';
import type { ReviewedLayout } from './reviewedScoreLayout.js';
import {
    MAX_REVIEWED_LAYOUT_BYTES,
    MAX_REVIEWED_MUSIC_BYTES,
    MAX_REVIEWED_PAGES,
    MAX_REVIEWED_PDF_BYTES,
    verifyReviewedSource,
} from './reviewedSource.js';
import type {
    ReviewedMusicFormat,
    ReviewedSourceFiles,
    ReviewedSourceInput,
    ReviewedSourceSnapshot,
} from './reviewedSource.js';
import { scoreDataSchema } from './scoreData.js';
import type { ScoreData } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';

vi.mock('./reviewedSource.js', { spy: true });
vi.mock('./reviewedScoreLayout.js', { spy: true });
vi.mock('./verifiedScore.js', { spy: true });

const ENGINE = 'audiveris-5.6.1+svc-30';
const BAR = 1920;
const FORMATS = ['musicxml', 'mxl'] as const;

const note = (step: string, octave: number, duration: number, staff: 1 | 2): string =>
    `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>${staff}</voice><staff>${staff}</staff></note>`;

const bar = (number: number, right: string, left: string, open = ''): string =>
    `<measure number="${number}">${open}${right}<backup><duration>4</duration></backup>${left}</measure>`;

const STUDY_XML = [
    '<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">',
    bar(
        1,
        note('C', 5, 2, 1) + note('E', 5, 2, 1),
        note('C', 3, 4, 2),
        '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>',
    ),
    bar(2, note('D', 5, 4, 1), note('G', 2, 2, 2) + note('B', 2, 2, 2)),
    bar(3, note('C', 5, 4, 1), note('C', 3, 4, 2)),
    '</part></score-partwise>',
].join('');

const STUDY_LAYOUT: ReviewedLayout = {
    pageCount: 1,
    systems: [
        {
            page: 0,
            y0: 0.1,
            y1: 0.3,
            staves: [
                { y0: 0.1, y1: 0.18 },
                { y0: 0.22, y1: 0.3 },
            ],
        },
    ],
    measures: [0.1, 0.35, 0.6].map((x0, i) => ({
        srcIndex: i,
        n: i + 1,
        tick: i * BAR,
        dTicks: BAR,
        page: 0,
        sys: 0,
        x0,
        x1: x0 + 0.25,
        sl: [
            { x: x0 + 0.02, t: 0 },
            { x: x0 + 0.12, t: 960 },
        ],
    })),
};

const makeMxl = (xml: string, root = 'score.musicxml'): Buffer => {
    const zip = new AdmZip();
    zip.addFile(
        'META-INF/container.xml',
        Buffer.from(`<container><rootfiles><rootfile full-path="${root}"/></rootfiles></container>`),
    );
    zip.addFile('score.musicxml', Buffer.from(xml));
    return zip.toBuffer();
};

const makeFiles = (format: ReviewedMusicFormat): ReviewedSourceFiles => ({
    pdf: Buffer.from('%PDF-1.7 synthetic study'),
    music: format === 'mxl' ? makeMxl(STUDY_XML) : Buffer.from(STUDY_XML),
    layout: Buffer.from(JSON.stringify(STUDY_LAYOUT)),
});

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const makeInput = (format: ReviewedMusicFormat, files: Partial<ReviewedSourceFiles> = {}): ReviewedSourceInput => {
    const reviewed = { ...makeFiles(format), ...files };
    const snapshot: ReviewedSourceSnapshot = {
        status: 'active',
        format,
        documentId: '11111111-1111-4111-8111-111111111111',
        pdfContentRevision: 0,
        selectionRevision: 3,
        engineVersion: ENGINE,
        pageCount: 1,
        pdfSha256: sha256(reviewed.pdf),
        musicSha256: sha256(reviewed.music),
        layoutSha256: sha256(reviewed.layout),
    };
    return {
        jobSnapshot: snapshot,
        currentSnapshot: { ...snapshot },
        observedPageCount: 1,
        currentEngineVersion: ENGINE,
        files: reviewed,
    };
};

const REPEAT_XML = STUDY_XML.replace(
    '</attributes>',
    '</attributes><barline location="left"><repeat direction="forward"/></barline>',
).replace(
    '</measure><measure number="3">',
    '<barline location="right"><repeat direction="backward" times="2"/></barline></measure><measure number="3">',
);
const ROUTE = [0, 1, 0, 1, 2];
const REPEAT_LAYOUT: ReviewedLayout = {
    ...STUDY_LAYOUT,
    measures: ROUTE.map((src, i) => ({ ...STUDY_LAYOUT.measures[src]!, tick: i * BAR })),
};

const makeRepeatInput = (format: ReviewedMusicFormat, files: Partial<ReviewedSourceFiles> = {}) =>
    makeInput(format, {
        music: format === 'mxl' ? makeMxl(REPEAT_XML) : Buffer.from(REPEAT_XML),
        layout: Buffer.from(JSON.stringify(REPEAT_LAYOUT)),
        ...files,
    });

const withSnapshots = (
    input: ReviewedSourceInput,
    job: Partial<ReviewedSourceSnapshot>,
    current: Partial<ReviewedSourceSnapshot> = {},
): ReviewedSourceInput => ({
    ...input,
    jobSnapshot: { ...input.jobSnapshot, ...job },
    currentSnapshot: { ...input.currentSnapshot, ...current },
});

const PAD = 13;
const offsetView = (bytes: Uint8Array): Uint8Array => {
    const backing = new Uint8Array(bytes.length + 2 * PAD).fill(0xaa);
    backing.set(bytes, PAD);
    return backing.subarray(PAD, PAD + bytes.length);
};
const offsetFiles = ({ pdf, music, layout }: ReviewedSourceFiles): ReviewedSourceFiles => ({
    pdf: offsetView(pdf),
    music: offsetView(music),
    layout: offsetView(layout),
});

const EXPECTED_SCORE = attachReviewedLayout(
    buildVerifiedScoreData({ format: 'musicxml', xml: STUDY_XML }),
    STUDY_LAYOUT,
);

const expectConverted = (input: ReviewedSourceInput) => {
    const { currentSnapshot } = input;
    expect(convertReviewedScore(input)).toStrictEqual({ ok: true, snapshot: currentSnapshot, score: EXPECTED_SCORE });
};

const expectRefusedUnconverted = (input: ReviewedSourceInput, reason: string) => {
    const result = convertReviewedScore(input);
    expect(result).toMatchObject({ ok: false, reason });
    expect(verifyReviewedSource).toHaveBeenCalledOnce();
    expect(result).toBe(vi.mocked(verifyReviewedSource).mock.results[0]!.value);
    expect(buildVerifiedScoreData).not.toHaveBeenCalled();
    expect(attachReviewedLayout).not.toHaveBeenCalled();
};

describe('convertReviewedScore source gate', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it.each(FORMATS)('verifies a matching %s study, then converts it once', (format) => {
        expect(EXPECTED_SCORE.notes.map(({ t, p }) => [t, p])).toStrictEqual([
            [0, 72],
            [0, 48],
            [960, 76],
            [BAR, 74],
            [BAR, 43],
            [BAR + 960, 47],
            [2 * BAR, 72],
            [2 * BAR, 48],
        ]);
        expectConverted(makeInput(format));
        const order = [verifyReviewedSource, buildVerifiedScoreData, attachReviewedLayout].map((step) => {
            expect(step).toHaveBeenCalledOnce();
            return vi.mocked(step).mock.invocationCallOrder[0]!;
        });
        expect(order).toStrictEqual([...order].sort((a, b) => a - b));
    });

    it.each<[string, string, (input: ReviewedSourceInput) => ReviewedSourceInput]>([
        ['revoked job snapshot', 'revoked', (i) => withSnapshots(i, { status: 'revoked' })],
        ['revoked current snapshot', 'revoked', (i) => withSnapshots(i, {}, { status: 'revoked' })],
        ['stale selection', 'stale_selection', (i) => withSnapshots(i, {}, { selectionRevision: 4 })],
        ['changed PDF revision', 'snapshot_mismatch', (i) => withSnapshots(i, {}, { pdfContentRevision: 1 })],
        ['changed format', 'snapshot_mismatch', (i) => withSnapshots(i, {}, { format: 'mxl' })],
        [
            'changed reviewed engine',
            'snapshot_mismatch',
            (i) => withSnapshots(i, {}, { engineVersion: 'audiveris-5.6.1+svc-31' }),
        ],
        ['extra input key', 'ambiguous_input', (i) => ({ ...i, note: 'extra' })],
        [
            'getter for the music file',
            'ambiguous_input',
            (i) => ({ ...i, files: Object.defineProperty({ ...i.files }, 'music', { get: () => i.files.music }) }),
        ],
        ['proxied files', 'ambiguous_input', (i) => ({ ...i, files: new Proxy(i.files, {}) })],
        ['wrong worker engine', 'engine_mismatch', (i) => ({ ...i, currentEngineVersion: 'audiveris-5.6.1+svc-31' })],
        ['observed page-count mismatch', 'page_count_mismatch', (i) => ({ ...i, observedPageCount: 2 })],
        ['too many pages', 'limit_exceeded', (i) => ({ ...i, observedPageCount: MAX_REVIEWED_PAGES + 1 })],
    ])('refuses without conversion: %s', (_name, reason, change) =>
        expectRefusedUnconverted(change(makeInput('musicxml')), reason),
    );

    describe.each([
        ['pdf', 'musicxml', MAX_REVIEWED_PDF_BYTES],
        ['music', 'musicxml', MAX_REVIEWED_MUSIC_BYTES],
        ['music', 'mxl', MAX_REVIEWED_MUSIC_BYTES],
        ['layout', 'musicxml', MAX_REVIEWED_LAYOUT_BYTES],
    ] as const)('%s file of a %s source', (name, format, limit) => {
        it('refuses one substituted byte', () => {
            const input = makeInput(format);
            const substituted = Uint8Array.from(input.files[name]);
            substituted[substituted.length - 2]! ^= 1;
            expectRefusedUnconverted({ ...input, files: { ...input.files, [name]: substituted } }, 'digest_mismatch');
        });

        it('refuses the wrong file kind despite a matching digest', () =>
            expectRefusedUnconverted(
                makeInput(format, { [name]: Buffer.from('plain text, not a score') }),
                'file_kind_mismatch',
            ));

        it('refuses one byte over the limit', () =>
            expectRefusedUnconverted(makeInput(format, { [name]: new Uint8Array(limit + 1) }), 'limit_exceeded'));
    });

    it.each(FORMATS)('converts only the viewed bytes of offset %s files', (format) =>
        expectConverted(makeInput(format, offsetFiles(makeFiles(format)))),
    );

    it.each(FORMATS)('converts only the viewed bytes of offset verified %s copies', (format) => {
        const input = makeInput(format);
        const files = offsetFiles(input.files);
        vi.mocked(verifyReviewedSource).mockReturnValue({ ok: true, snapshot: input.currentSnapshot, files });
        expectConverted(input);
    });

    it.each(FORMATS)('ignores caller %s buffers overwritten after the check', (format) => {
        const input = makeInput(format);
        vi.mocked(verifyReviewedSource).mockImplementationOnce((checked) => {
            const result = verifyReviewedSource(checked);
            Object.values(checked.files).forEach((bytes: Uint8Array) => bytes.fill(0));
            return result;
        });
        expectConverted(input);
        expect(input.files.music.every((byte) => byte === 0)).toBe(true);
    });

    it('takes the format, files and snapshot from the verified result', () => {
        const { currentSnapshot: snapshot, files } = makeInput('mxl');
        vi.mocked(verifyReviewedSource).mockReturnValue({ ok: true, snapshot, files });
        const result = convertReviewedScore(makeInput('musicxml', { music: Buffer.from('<unused/>') }));
        expect(result).toStrictEqual({ ok: true, snapshot, score: EXPECTED_SCORE });
        expect(result.ok && result.snapshot).toBe(snapshot);
    });
});

describe('convertReviewedScore formats', () => {
    const DIRECT = buildVerifiedScoreData({ format: 'musicxml', xml: REPEAT_XML });
    const POSITIONED: ScoreData = {
        ...DIRECT,
        systems: REPEAT_LAYOUT.systems,
        measures: REPEAT_LAYOUT.measures,
        warnings: ['repeats_unrolled'],
    };

    const convertRepeat = (format: ReviewedMusicFormat): ScoreData => {
        const result = convertReviewedScore(makeRepeatInput(format));
        if (!result.ok) throw new Error(result.reason);
        return result.score;
    };

    const expectRefusedBeforeBuilding = (input: ReviewedSourceInput, reason: string, message: string) => {
        expect(convertReviewedScore(input)).toStrictEqual({ ok: false, reason, message });
        expect(vi.mocked(verifyReviewedSource).mock.results[0]!.value).toMatchObject({ ok: true });
        expect(buildVerifiedScoreData).not.toHaveBeenCalled();
        expect(attachReviewedLayout).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        vi.resetAllMocks();
    });

    it.each(FORMATS)('returns the checked snapshot and positioned score of a repeated %s passage', (format) => {
        expect(DIRECT.warnings).toStrictEqual(['no_geometry', 'repeats_unrolled']);
        const input = makeRepeatInput(format);
        const result = convertReviewedScore(input);
        expect(result).toStrictEqual({ ok: true, snapshot: input.currentSnapshot, score: POSITIONED });
        const verified = vi.mocked(verifyReviewedSource).mock.results[0]!.value as ReturnType<
            typeof verifyReviewedSource
        >;
        expect(result.ok && result.snapshot).toBe(verified.ok && verified.snapshot);
    });

    it('gives equivalent XML and MXL the same score', () =>
        expect(convertRepeat('mxl')).toStrictEqual(convertRepeat('musicxml')));

    it.each(FORMATS)('keeps %s hands and timing through the repeat and positions both visits alike', (format) => {
        const score = convertRepeat(format);
        const printed: [number, number, 0 | 1][][] = [
            [
                [0, 72, 0],
                [0, 48, 1],
                [960, 76, 0],
            ],
            [
                [0, 74, 0],
                [0, 43, 1],
                [960, 47, 1],
            ],
            [
                [0, 72, 0],
                [0, 48, 1],
            ],
        ];
        expect(score.notes.map(({ t, p, h }) => [t, p, h])).toStrictEqual(
            ROUTE.flatMap((src, i) => printed[src]!.map(([t, p, h]) => [i * BAR + t, p, h])),
        );
        expect(score.totalTicks).toBe(ROUTE.length * BAR);

        const positions = score.measures.map(({ page, sys, x0, x1, sl }) => ({ page, sys, x0, x1, sl }));
        expect(positions.slice(2, 4)).toStrictEqual(positions.slice(0, 2));
        expect(positions.map(({ x0 }) => x0)).toStrictEqual([0.1, 0.35, 0.1, 0.35, 0.6]);
    });

    it('returns a score that matches the final schema exactly', () => {
        const score = convertRepeat('musicxml');
        expect(scoreDataSchema.parse(score)).toStrictEqual(score);
    });

    it('refuses an attached score that fails the final schema', () => {
        const invalid = { ...POSITIONED, ticksPerQuarter: 1 } as unknown as ScoreData;
        vi.mocked(attachReviewedLayout).mockReturnValue(invalid);
        expect(convertReviewedScore(makeRepeatInput('musicxml'))).toStrictEqual({
            ok: false,
            reason: 'invalid_output',
            message: 'The converted score failed its final check',
        });
    });

    it.each(FORMATS)('refuses a %s layout for another page count before building', (format) =>
        expectRefusedBeforeBuilding(
            makeRepeatInput(format, { layout: Buffer.from(JSON.stringify({ ...REPEAT_LAYOUT, pageCount: 2 })) }),
            'page_count_mismatch',
            'The layout page count differs from the reviewed one',
        ),
    );

    const withBytes = (text: string, marker: string, bytes: number[]): Buffer => {
        const at = text.indexOf(marker);
        return Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from(bytes), Buffer.from(text.slice(at))]);
    };
    it.each<[string, ReviewedMusicFormat, Partial<ReviewedSourceFiles>]>([
        ['a stray byte in the XML', 'musicxml', { music: withBytes(REPEAT_XML, 'Piano', [0xff]) }],
        ['an encoded surrogate in the XML', 'musicxml', { music: withBytes(REPEAT_XML, 'Piano', [0xed, 0xa0, 0x80]) }],
        ...FORMATS.map((format): [string, ReviewedMusicFormat, Partial<ReviewedSourceFiles>] => [
            `a stray byte in the ${format} layout`,
            format,
            { layout: withBytes(JSON.stringify(REPEAT_LAYOUT), 'pageCount', [0xff]) },
        ]),
        ...['ISO-8859-1', 'UTF-16', 'utf8'].map((name): [string, ReviewedMusicFormat, Partial<ReviewedSourceFiles>] => [
            `XML declared as ${name}`,
            'musicxml',
            { music: Buffer.from(`<?xml version="1.0" encoding="${name}"?>${REPEAT_XML}`) },
        ]),
        [
            'XML declared as ISO-8859-1 in single quotes after a BOM',
            'musicxml',
            { music: Buffer.from(`\uFEFF<?xml version='1.0'\n encoding = 'ISO-8859-1'?>${REPEAT_XML}`) },
        ],
    ])('refuses %s before building', (_name, format, files) =>
        expectRefusedBeforeBuilding(
            makeRepeatInput(format, files),
            'invalid_encoding',
            'The reviewed score or layout is not UTF-8',
        ),
    );

    it.each([
        ['a byte order mark', '\uFEFF'],
        ['a UTF-8 declaration', '<?xml version="1.0" encoding="UTF-8"?>'],
        ['a lower-case utf-8 declaration', "<?xml version='1.0' encoding='utf-8'?>"],
        ['a declaration without an encoding', '<?xml version="1.0"?>'],
        [
            'another instruction that names an encoding',
            '<?xml version="1.0"?><?xml-stylesheet href="a.css" encoding="ISO-8859-1"?>',
        ],
    ])('accepts XML with %s', (_name, prefix) => {
        const input = makeRepeatInput('musicxml', { music: Buffer.from(prefix + REPEAT_XML) });
        expect(convertReviewedScore(input)).toMatchObject({ ok: true, score: POSITIONED });
    });
});

describe('convertReviewedScore refusals', () => {
    const SECRET = 'private-title /tmp/private-score.mxl';
    const MESSAGES = {
        invalid_score: 'The reviewed score cannot be read as playable music',
        invalid_layout: 'The reviewed layout is malformed',
        route_mismatch: 'The reviewed bars differ from the performed route',
        bar_bounds: 'A reviewed bar is empty, misplaced or overlaps another bar',
        system_bounds: 'A reviewed system is empty or overlaps another system',
        missing_column: 'A note has no reviewed column at its onset',
        conversion_failed: 'The reviewed score could not be converted',
    };

    const expectRefused = (input: ReviewedSourceInput, reason: keyof typeof MESSAGES) => {
        const result = convertReviewedScore(input);
        expect(result).toStrictEqual({ ok: false, reason, message: MESSAGES[reason] });
        expect(JSON.stringify(result)).not.toMatch(/private|\//);
    };
    const expectVerifiedThenRefused = (input: ReviewedSourceInput, reason: keyof typeof MESSAGES) => {
        expectRefused(input, reason);
        expect(vi.mocked(verifyReviewedSource).mock.results[0]!.value).toMatchObject({ ok: true });
    };

    beforeEach(() => {
        vi.resetAllMocks();
    });

    it.each<[string, ReviewedMusicFormat, Buffer]>([
        ['XML that is not well-formed', 'musicxml', Buffer.from(`<a>${SECRET}</b>`)],
        ['XML without a playable note', 'musicxml', Buffer.from(STUDY_XML.replace(/<note>.*?<\/note>/g, ''))],
        ['an MXL without its declared root', 'mxl', makeMxl(STUDY_XML, SECRET)],
        ['an MXL with malformed XML', 'mxl', makeMxl(`<a>${SECRET}</b>`)],
    ])('refuses %s as an invalid score', (_name, format, music) =>
        expectVerifiedThenRefused(makeInput(format, { music }), 'invalid_score'),
    );

    it.each([
        ['text that is not JSON', `{${SECRET}}`],
        ['no page count', JSON.stringify({ ...STUDY_LAYOUT, pageCount: undefined })],
        ['an unknown key', JSON.stringify({ ...STUDY_LAYOUT, [SECRET]: SECRET })],
    ])('refuses a layout with %s as invalid', (_name, layout) =>
        expectVerifiedThenRefused(makeInput('musicxml', { layout: Buffer.from(layout) }), 'invalid_layout'),
    );

    const editLayout = (edit: (layout: ReviewedLayout) => void): Buffer => {
        const layout = structuredClone(REPEAT_LAYOUT);
        edit(layout);
        return Buffer.from(JSON.stringify(layout));
    };
    describe.each(FORMATS)('of a repeated %s passage', (format) => {
        it.each<[string, keyof typeof MESSAGES, (layout: ReviewedLayout) => void]>([
            [
                'overlapping bars',
                'bar_bounds',
                ({ measures }) => [1, 3].forEach((i) => (measures[i]!.x0 = measures[0]!.x1 - 0.01)),
            ],
            ['a system without height', 'system_bounds', ({ systems }) => (systems[0]!.y1 = systems[0]!.y0)],
            [
                'no column for a sounding onset',
                'missing_column',
                ({ measures }) => [0, 2].forEach((i) => measures[i]!.sl!.pop()),
            ],
            ['the last performed bar dropped', 'route_mismatch', ({ measures }) => measures.pop()],
            ['a moved tick on the second visit', 'route_mismatch', ({ measures }) => (measures[2]!.tick += 1)],
        ])('refuses %s', (_name, reason, edit) =>
            expectVerifiedThenRefused(makeRepeatInput(format, { layout: editLayout(edit) }), reason),
        );
    });

    const fail = () => {
        throw new SyntaxError(SECRET);
    };
    it.each<[string, () => void]>([
        ['source verification', () => vi.mocked(verifyReviewedSource).mockImplementation(fail)],
        ['score building', () => vi.mocked(buildVerifiedScoreData).mockImplementation(fail)],
        ['layout attachment', () => vi.mocked(attachReviewedLayout).mockImplementation(fail)],
    ])('hides an unexpected error from %s', (_name, arrange) => {
        arrange();
        expectRefused(makeInput('musicxml'), 'conversion_failed');
    });
});

describe('convertReviewedScore detachment', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    const objectsIn = (value: unknown): object[] =>
        typeof value === 'object' && value !== null ? [value, ...Object.values(value).flatMap(objectsIn)] : [];

    it.each(FORMATS)('shares nothing between repeated %s calls or with their input', (format) => {
        const input = makeRepeatInput(format);
        const first = convertReviewedScore(input);
        const second = convertReviewedScore(input);
        if (!first.ok || !second.ok) throw new Error('expected two converted scores');
        const baseline = structuredClone(first);
        expect(second).toStrictEqual(baseline);

        const others = new Set([...objectsIn(first), ...objectsIn([input.jobSnapshot, input.currentSnapshot])]);
        expect(objectsIn(second).filter((object) => others.has(object))).toStrictEqual([]);

        Object.values(input.files).forEach((bytes: Uint8Array) => bytes.fill(0));
        Object.assign(input.jobSnapshot, { selectionRevision: 99 });
        Object.assign(input.currentSnapshot, { selectionRevision: 99 });
        first.score.notes.pop();
        first.score.measures[0]!.x0 = 0.9;
        first.score.systems[0]!.y0 = 0.9;
        first.score.warnings.length = 0;
        Object.assign(first.snapshot, { selectionRevision: 99 });
        expect(second).toStrictEqual(baseline);
        expect(convertReviewedScore(makeRepeatInput(format))).toStrictEqual(baseline);
    });
});
