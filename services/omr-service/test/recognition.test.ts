import AdmZip from 'adm-zip';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AudiverisOptions, AudiverisResult } from '../src/audiveris.js';
import { buildScoreData } from '../src/buildScoreData.js';
import { runJob } from '../src/job.js';
import { parseMusicXmlString, parseMxlFiles } from '../src/musicxml.js';
import { parseOmrGeometry } from '../src/omrGeometry.js';
import type { ScoreData } from '../src/scoreData.js';
import type { JobTimings } from '../src/timings.js';
import { buildVerifiedScoreData } from '../src/verifiedScore.js';

const engine = vi.hoisted(() => ({
    mxlForSheets: (_from: number, _to: number): Buffer => Buffer.alloc(0),
    omrForSheets: (_from: number, _to: number): Buffer | null => null,
    filesForSheets: null as null | ((from: number, to: number) => Array<{ name: string; content: Buffer }>),
}));

vi.mock(import('../src/audiveris.js'), async (original) => {
    const actual = await original();
    return {
        ...actual,
        runAudiveris: async (_pdf: string, outDir: string, options: AudiverisOptions): Promise<AudiverisResult> => {
            const { from, to } = options.sheets ?? { from: 1, to: Infinity };
            if (engine.filesForSheets) {
                for (const file of engine.filesForSheets(from, to)) {
                    await writeFile(join(outDir, file.name), file.content);
                }
                const outputs = await actual.discoverOutputs(outDir);
                return {
                    ...outputs,
                    jvmStartToFirstSheetMs: null,
                    perSheetMs: [],
                    stepCounts: {},
                    stepDurationsMs: {},
                    audiverisTotalMs: 0,
                };
            }
            const path = join(outDir, 'movement.mxl');
            await writeFile(path, engine.mxlForSheets(from, to));
            const omr = engine.omrForSheets(from, to);
            const omrPath = omr && join(outDir, 'book.omr');
            if (omr && omrPath) {
                await writeFile(omrPath, omr);
            }
            return {
                mxlPaths: [path],
                omrPath,
                jvmStartToFirstSheetMs: null,
                perSheetMs: [],
                stepCounts: {},
                stepDurationsMs: {},
                audiverisTotalMs: 0,
            };
        },
    };
});

const stubs = { ...engine };

afterEach(() => {
    vi.unstubAllGlobals();
    Object.assign(engine, stubs);
});

const analyze = async (
    pageCount: number,
): Promise<{ score: ScoreData; engineVersion: string; timings: JobTimings | undefined }> => {
    vi.stubGlobal('fetch', async () => new Response('%PDF-1.4'));
    const ready: Array<{ score: ScoreData; engineVersion: string; timings: JobTimings | undefined }> = [];
    await runJob(
        { documentId: 'shard-test', pdfSignedUrl: 'https://example.test/a.pdf', pageCount },
        {
            processing: async () => {},
            ready: async (_id, score, engineVersion, timings) => void ready.push({ score, engineVersion, timings }),
            failed: async (_id, code) => expect.unreachable(code),
        },
    );
    expect(ready).toHaveLength(1);
    return ready[0]!;
};

const fixture = (name: string): Buffer => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

const timeFields = (beats: string, beatType: string): string =>
    `<beats>${beats}</beats><beat-type>${beatType}</beat-type>`;

const time = (beats: string, beatType: string): string => `<time>${timeFields(beats, beatType)}</time>`;

const bar = (n: number, eighths: number, timeXml = '', directions = '', step = 'C'): string => {
    const note = `<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice></note>`;
    return `<measure number="${n}"><attributes><divisions>2</divisions>${timeXml}</attributes>${directions}${note.repeat(eighths)}</measure>`;
};

const thirtySecondsBar = (n: number, timeXml = '', count = 12): string =>
    bar(n, count, timeXml).replace('<divisions>2</divisions>', '<divisions>8</divisions>');

const doc = (...parts: string[][]): string =>
    `<score-partwise version="4.0"><part-list>${parts.map((_, i) => `<score-part id="P${i + 1}"/>`).join('')}</part-list>${parts
        .map((bars, i) => `<part id="P${i + 1}">${bars.join('')}</part>`)
        .join('')}</score-partwise>`;

const mxlOf = (xml: string): Buffer => {
    const zip = new AdmZip();
    zip.addFile('score.xml', Buffer.from(xml));
    return zip.toBuffer();
};

const scoreOf = (xml: string): ScoreData => buildScoreData(parseMusicXmlString(xml), null);

const withoutWarnings = (score: ScoreData): ScoreData => ({ ...score, warnings: [] });

const laterMeter = (openingTime: string): string[] => [
    bar(1, 8, openingTime),
    bar(2, 8),
    bar(3, 3, time('3', '8')),
    bar(4, 3),
];

describe('opening meter', () => {
    const firstPair = timeFields('12', '32');
    const composite = `<time>${firstPair}${timeFields('2', '8')}</time>`;
    const repeatedBeats = `<time><beats>12</beats>${timeFields('3', '32')}</time>`;
    const repeatedBeatType = `<time>${firstPair}<beat-type>8</beat-type></time>`;

    const expectOnlyMeterWarningAdded = (flagged: ScoreData, baseline: ScoreData): void => {
        expect(flagged.warnings.filter((w) => w === 'meter_suspect')).toHaveLength(1);
        expect(flagged.warnings.filter((w) => w !== 'meter_suspect')).toEqual(baseline.warnings);
        expect(withoutWarnings(flagged)).toEqual(withoutWarnings(baseline));
    };

    it.each([
        ['missing', ''],
        ['unparseable beats', time('?', '4')],
        ['zero beat type', time('4', '0')],
        ['impossible beat type', time('4', '7')],
        ['senza misura', '<time><senza-misura/></time>'],
        ['damaged beats', time('4?', '4')],
        ['damaged beat type', time('4', '4?')],
    ])('flags a %s opening signature even though a later 3/8 is valid', (_name, opening) => {
        const score = scoreOf(doc(laterMeter(opening)));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.timeSignatures).toContainEqual({ tick: 3840, num: 3, den: 8 });
    });

    it('leaves the 4/4 fallback timings alone', () => {
        const missing = scoreOf(doc(laterMeter('')));
        const explicit = scoreOf(doc(laterMeter(time('4', '4'))));
        expect(explicit.warnings).not.toContain('meter_suspect');
        expect(missing.notes).toEqual(explicit.notes);
        expect(missing.measures).toEqual(explicit.measures);
        expect(missing.measures.map((m) => m.dTicks)).toEqual([1920, 1920, 720, 720]);
        expect(missing.totalTicks).toBe(explicit.totalTicks);
        expect(missing.timeSignatures).toEqual([{ tick: 3840, num: 3, den: 8 }]);
    });

    it.each([
        ['4?/4', time('4?', '4'), time('4', '4')],
        ['4/4?', time('4', '4?'), time('4', '4')],
        ['3+2/8', time('3+2', '8'), time('3', '8')],
    ])('flags a partly read %s opening and keeps its timings', (_name, partial, clean) => {
        const flagged = scoreOf(doc(laterMeter(partial)));
        expect(flagged.warnings).toContain('meter_suspect');
        expect(withoutWarnings(flagged)).toEqual(withoutWarnings(scoreOf(doc(laterMeter(clean)))));
    });

    it.each([
        ['missing', ''],
        ['damaged', time('4?', '4')],
    ])('flags a %s opening signature when a valid one follows inside the first bar', (_name, opening) => {
        const midBar = `<attributes>${time('4', '4')}</attributes></measure>`;
        const score = scoreOf(doc([bar(1, 8, opening).replace('</measure>', midBar), bar(2, 8)]));
        expect(score.warnings).toContain('meter_suspect');
    });

    it('keeps a padded 4/4 opening clean', () => {
        expect(scoreOf(doc([bar(1, 8, time(' 4 ', '\n4\n')), bar(2, 8)])).warnings).not.toContain('meter_suspect');
    });

    it('keeps genuine 4/4 and 3/8 openings clean', () => {
        expect(scoreOf(doc([bar(1, 8, time('4', '4')), bar(2, 8)])).warnings).not.toContain('meter_suspect');
        const threeEight = scoreOf(doc([bar(1, 3, time('3', '8')), bar(2, 3), bar(3, 3)]));
        expect(threeEight.warnings).not.toContain('meter_suspect');
        expect(threeEight.measures.map((m) => m.dTicks)).toEqual([720, 720, 720]);
    });

    it('keeps a genuine 6/8 opening clean', () => {
        const sixEight = scoreOf(doc([bar(1, 6, time('6', '8')), bar(2, 6)]));
        expect(sixEight.warnings).not.toContain('meter_suspect');
        expect(sixEight.measures.map((m) => m.dTicks)).toEqual([1440, 1440]);
    });

    it('keeps a genuine 12/32 opening clean', () => {
        const parsed = parseMusicXmlString(doc([thirtySecondsBar(1, time('12', '32')), thirtySecondsBar(2)]));
        const score = buildScoreData(parsed, null);
        expect(score.ticksPerQuarter).toBe(480);
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 12, den: 32 }]);
        expect(score.notes.map((n) => n.t)).toEqual(Array.from({ length: 24 }, (_, i) => i * 60));
        expect(score.measures.map(({ tick, dTicks }) => ({ tick, dTicks }))).toEqual([
            { tick: 0, dTicks: 720 },
            { tick: 720, dTicks: 720 },
        ]);
        expect(score.totalTicks).toBe(1440);
        expect(score.warnings).not.toContain('meter_suspect');

        const unverified = buildScoreData({ ...parsed, openingMeterUnverified: true }, null);
        expect(withoutWarnings(unverified)).toEqual(withoutWarnings(score));
        expect(unverified.warnings.filter((w) => w !== 'meter_suspect')).toEqual(score.warnings);
    });

    it.each([
        ['12/32?', time('12', '32?')],
        ['12?/32', time('12?', '32')],
    ])('flags a partly read %s opening and keeps its timings', (_name, partial) => {
        const flagged = scoreOf(doc([thirtySecondsBar(1, partial), thirtySecondsBar(2)]));
        const clean = scoreOf(doc([thirtySecondsBar(1, time('12', '32')), thirtySecondsBar(2)]));
        expect(flagged.warnings).toContain('meter_suspect');
        expect(withoutWarnings(flagged)).toEqual(withoutWarnings(clean));
    });

    describe.each([
        ['XML', scoreOf],
        ['MXL', (xml: string) => buildScoreData(parseMxlFiles([mxlOf(xml)]), null)],
    ] as const)('%s', (_format, readScore) => {
        it.each([
            ['damaged second pair', `<time>${firstPair}${timeFields('3?', '8')}</time>`],
            ['repeated beats', repeatedBeats],
            ['repeated beat-type', repeatedBeatType],
        ])('warns once and preserves the score for 12/32 with %s', (_name, opening) => {
            const bars = (signature: string) => doc([thirtySecondsBar(1, signature), thirtySecondsBar(2)]);
            const flagged = readScore(bars(opening));
            expectOnlyMeterWarningAdded(flagged, readScore(bars(time('12', '32'))));
            expect(flagged.measures).toMatchObject([
                { tick: 0, dTicks: 720 },
                { tick: 720, dTicks: 720 },
            ]);
            expect(flagged.notes).toHaveLength(24);
        });
    });

    it('flags a complete 12/32 + 2/8 opening once and keeps the first pair and overfull bars', () => {
        const bars = (signature: string) => doc([thirtySecondsBar(1, signature, 20), thirtySecondsBar(2, '', 20)]);
        const flagged = scoreOf(bars(composite));
        expectOnlyMeterWarningAdded(flagged, scoreOf(bars(time('12', '32'))));
        expect(flagged.warnings).toContain('measure_overfull');
        expect(flagged.warnings).not.toContain('meter_corrected');
        expect(flagged.timeSignatures).toEqual([{ tick: 0, num: 12, den: 32 }]);
        expect(flagged.measures).toMatchObject([
            { tick: 0, dTicks: 1200 },
            { tick: 1200, dTicks: 1200 },
        ]);
        expect(flagged.notes).toHaveLength(40);
    });

    it.each([
        ['beats', repeatedBeats],
        ['beat-type', repeatedBeatType],
    ])('still rejects repeated %s in verified input', (field, opening) => {
        const xml = doc([thirtySecondsBar(1, opening), thirtySecondsBar(2)]);
        expect(() => buildVerifiedScoreData({ format: 'musicxml', xml })).toThrow(`Repeated <${field}> in <time>`);
    });

    it('does not correct a meter to a denominator of 32', () => {
        const score = scoreOf(
            doc(Array.from({ length: 12 }, (_, i) => bar(i + 1, 6, i === 0 ? time('24', '64') : ''))),
        );
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 24, den: 64 }]);
    });

    it.each([
        ['lead missing, secondary declares 3/8', '', time('3', '8'), true],
        ['lead damaged, secondary declares 4/4', time('4?', '4'), time('4', '4'), true],
        ['lead 4/4, secondary damaged', time('4', '4'), time('4?', '4'), false],
        ['lead 4/4, secondary missing', time('4', '4'), '', false],
        ['both declared', time('4', '4'), time('4', '4'), false],
    ])('judges only the timing-authority part: %s', (_name, lead, secondary, flagged) => {
        const score = scoreOf(doc([bar(1, 8, lead), bar(2, 8)], [bar(1, 3, secondary), bar(2, 3)]));
        expect(score.notes.some((n) => n.h === 1)).toBe(true);
        expect(score.warnings.includes('meter_suspect')).toBe(flagged);
    });

    it('judges only the first movement', () => {
        const declared = mxlOf(doc([bar(1, 8, time('4', '4'))]));
        const undeclared = mxlOf(doc([bar(1, 8)]));
        expect(buildScoreData(parseMxlFiles([declared, undeclared]), null).warnings).not.toContain('meter_suspect');
        expect(buildScoreData(parseMxlFiles([undeclared, declared]), null).warnings).toContain('meter_suspect');
    });

    it('opening meter changes only warnings', () => {
        const xml = fixture('tiny.musicxml').toString('utf8');
        const dropped = parseMusicXmlString(xml.replace(time('4', '4'), ''));
        const flagged = buildScoreData(dropped, null);
        expect(flagged.warnings).toContain('meter_suspect');
        expect(withoutWarnings(flagged)).toEqual(
            withoutWarnings(buildScoreData(dropped, null, { scoreOpening: false })),
        );
        // The published signature list already lacked the dropped 4/4; nothing else moves.
        expect(withoutWarnings(flagged)).toEqual({
            ...withoutWarnings(scoreOf(xml)),
            timeSignatures: [{ tick: 6240, num: 3, den: 4 }],
        });
    });

    it.each([
        ['a later shard that opens without a signature', 2, false],
        ['the first shard opening without a signature', 1, true],
    ])('in a parallel run, %s', async (_name, undeclaredFrom, flagged) => {
        engine.mxlForSheets = (from) =>
            mxlOf(doc([bar(1, 8, from === undeclaredFrom ? '' : time('4', '4')), bar(2, 8)]));
        const { score, timings } = await analyze(4);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.warnings.includes('meter_suspect')).toBe(flagged);
    });

    it('flags a repeated pair at the start of a serial run', async () => {
        engine.mxlForSheets = () => mxlOf(doc([thirtySecondsBar(1, composite), thirtySecondsBar(2)]));
        const { score, timings } = await analyze(1);
        expect(timings?.parallelPath).toBeUndefined();
        expect(score.warnings.filter((w) => w === 'meter_suspect')).toHaveLength(1);
    });

    it.each([
        ['missing', '', time('4', '4'), true],
        ['4/7', time('4', '7'), time('4', '7'), true],
        ['12/32?', time('12', '32?'), time('12', '32'), true],
        ['12?/32', time('12?', '32'), time('12', '32'), true],
        ['12/32 + 2/8', composite, time('12', '32'), true],
        ['12/32', time('12', '32'), time('12', '32'), false],
    ])('in a parallel run, judges a %s signature on the opening shard', async (_name, opening, later, flagged) => {
        engine.mxlForSheets = (from) =>
            mxlOf(doc([thirtySecondsBar(1, from === 1 ? opening : later), thirtySecondsBar(2)]));
        const { score, timings } = await analyze(4);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.warnings.includes('meter_suspect')).toBe(flagged);
    });

    it.each([
        ['missing', '', time('4', '4'), 'merged'],
        ['4/7', time('4', '7'), time('12', '32'), 'serial_fallback'],
        ['12/32?', time('12', '32?'), time('12', '32'), 'merged'],
        ['12?/32', time('12?', '32'), time('12', '32'), 'merged'],
        ['12/32 + 2/8', composite, time('12', '32'), 'merged'],
        ['12/32', time('12', '32'), time('12', '32'), 'merged'],
    ])('in a parallel run, ignores a %s signature on a later shard', async (_name, later, opening, path) => {
        const shard = doc([thirtySecondsBar(1, later), thirtySecondsBar(2)]);
        expect(buildScoreData(parseMusicXmlString(shard), null, { scoreOpening: false }).warnings).not.toContain(
            'meter_suspect',
        );
        engine.mxlForSheets = (from) =>
            mxlOf(from === 1 ? doc([thirtySecondsBar(1, opening), thirtySecondsBar(2)]) : shard);
        const { score, timings } = await analyze(4);
        expect(timings?.parallelPath).toBe(path);
        expect(score.warnings).not.toContain('meter_suspect');
    });
});

interface Box {
    x: number;
    y: number;
    w: number;
    h: number;
}

describe('movements', () => {
    it('does not continue a tie from one movement into a repeat in the next', () => {
        const tiedBar = (type: string, repeats = ''): Buffer =>
            mxlOf(
                doc([
                    `<measure number="1"><attributes><divisions>1</divisions>${time('4', '4')}</attributes>${repeats}<note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><tie type="${type}"/><voice>1</voice></note></measure>`,
                ]),
            );
        const repeated =
            '<barline location="left"><repeat direction="forward"/></barline><barline location="right"><repeat direction="backward"/></barline>';
        const score = buildScoreData(parseMxlFiles([tiedBar('start'), tiedBar('stop', repeated)]), null);
        expect(score.measures.map((m) => m.srcIndex)).toEqual([0, 1, 1]);
        expect(score.notes.map((n) => [n.t, n.d])).toEqual([
            [0, 1728],
            [1920, 1728],
            [3840, 1728],
        ]);
    });
});

const INTERLINE = 21;
const TOP_STAFF_Y = 218;
const OPENING_X = 371;
const PICKUP_HEAD: Box = { x: 359, y: 197, w: 24, h: 20 };
const METRONOME_OVER_HEAD: Box = { x: 355, y: 185, w: 160, h: 36 };

type Inter = { open: string; name: string; box: Box };

const musicalSheet = (scale: number, inters: Inter[]): string => {
    const px = (value: number): number => Math.round(value * scale);
    const staff = (id: number, top: number): string =>
        `<staff id="${id}"><lines>${[0, 1, 2, 3, 4]
            .map(
                (i) =>
                    `<line><point x="${px(240)}" y="${px(top + i * INTERLINE)}"/><point x="${px(1245)}" y="${px(top + i * INTERLINE)}"/></line>`,
            )
            .join('')}</lines></staff>`;
    return `<sheet><picture width="${px(2482)}" height="${px(1300)}"/><page id="1"><system id="1">
        <stack id="1" left="${px(239)}" right="${px(615)}"><slot x-offset="${px(OPENING_X - 239)}" time-offset="0"/><slot x-offset="${px(198)}" time-offset="1/4"/></stack>
        <stack id="2" left="${px(615)}" right="${px(1245)}"><slot x-offset="${px(66)}" time-offset="0"/></stack>
        <part id="1">${staff(1, TOP_STAFF_Y)}${staff(2, 430)}</part>
        <sig><inters>${inters
            .map(
                ({ open, name, box }) =>
                    `<${open}><bounds x="${px(box.x)}" y="${px(box.y)}" w="${px(box.w)}" h="${px(box.h)}"/></${name}>`,
            )
            .join('')}</inters></sig>
    </system></page></sheet>`;
};

const omrOfSheets = (sheets: string[], firstSheet = 1): Buffer => {
    const zip = new AdmZip();
    sheets.forEach((xml, i) => {
        const name = `sheet#${firstSheet + i}`;
        zip.addFile(`${name}/${name}.xml`, Buffer.from(xml));
    });
    return zip.toBuffer();
};

const omrOf = (scale: number, inters: Inter[]): Buffer => omrOfSheets([musicalSheet(scale, inters)]);

const head = (pitch: number, box: Box, staff = 1) => ({
    open: `head pitch="${pitch}" staff="${staff}"`,
    name: 'head',
    box,
});
const metronome = (box: Box) => ({ open: 'metronome staff="1"', name: 'metronome', box });
const sentence = (role: string, box: Box) => ({ open: `sentence role="${role}"`, name: 'sentence', box });

const NUMERIC_TEMPO =
    '<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>190</per-minute></metronome></direction-type></direction>';
const musicalWith = (directions: string) =>
    parseMusicXmlString(doc([bar(1, 8, time('4', '4'), directions), bar(2, 8)]));

describe.each([0.5, 1, 2])('opening pickup at scale %s', (scale) => {
    const mistaken = [head(-5, PICKUP_HEAD), metronome(METRONOME_OVER_HEAD)];
    const flagged = (inters: Inter[], directions = NUMERIC_TEMPO): boolean =>
        buildScoreData(musicalWith(directions), parseOmrGeometry(omrOf(scale, inters))).warnings.includes(
            'check_pickup',
        );

    it.each([
        ['with a numeric tempo', NUMERIC_TEMPO, 190],
        ['without a tempo', '', null],
    ])('flags a metronome over an isolated above-staff opening head %s', (_name, directions, bpm) => {
        const musical = musicalWith(directions);
        const score = buildScoreData(musical, parseOmrGeometry(omrOf(scale, mistaken)));
        expect(score.warnings).toContain('check_pickup');
        expect(score.defaultBpm).toBe(bpm);
        expect(score.notes).toHaveLength(16);
        expect(withoutWarnings(score)).toEqual(
            withoutWarnings(buildScoreData(musical, parseOmrGeometry(omrOf(scale, [mistaken[0]!])))),
        );
    });

    it('accepts a metronome sentence as the same evidence', () => {
        expect(flagged([head(-5, PICKUP_HEAD), sentence('Metronome', METRONOME_OVER_HEAD)])).toBe(true);
    });

    it.each([
        ['an in-staff head', [head(-2, { ...PICKUP_HEAD, y: 229 }), metronome({ ...METRONOME_OVER_HEAD, h: 60 })]],
        ['a head on the top line', [head(-4, { ...PICKUP_HEAD, y: 208 }), metronome(METRONOME_OVER_HEAD)]],
        ['an unrelated direction', [head(-5, PICKUP_HEAD), sentence('Direction', METRONOME_OVER_HEAD)]],
        ['a metronome two interlines clear', [head(-5, PICKUP_HEAD), metronome({ ...METRONOME_OVER_HEAD, y: 119 })]],
        ['another head in the slot', [...mistaken, head(1, { ...PICKUP_HEAD, y: 472 }, 2)]],
        ['a head in the second slot', [head(-5, { ...PICKUP_HEAD, x: 425 }), metronome(METRONOME_OVER_HEAD)]],
        [
            'a head in the second stack',
            [head(-5, { ...PICKUP_HEAD, x: 669 }), metronome({ ...METRONOME_OVER_HEAD, x: 665 })],
        ],
        ['a lower-staff head', [head(-5, PICKUP_HEAD, 2), metronome(METRONOME_OVER_HEAD)]],
        ['no metronome', [head(-5, PICKUP_HEAD)]],
    ])('stays clean for %s', (_name, inters) => {
        expect(flagged(inters)).toBe(false);
    });

    it('is not raised for a shard that does not open the score', () => {
        const geometry = parseOmrGeometry(omrOf(scale, mistaken));
        expect(buildScoreData(musicalWith(''), geometry, { scoreOpening: false }).warnings).not.toContain(
            'check_pickup',
        );
    });
});

describe('opening pickup after picture-only covers', () => {
    const PICTURE = '<picture width="2482" height="1300"/>';
    const BARE_COVER = `<sheet>${PICTURE}</sheet>`;
    const EMPTY_PAGE_COVER = `<sheet>${PICTURE}<page id="1"/></sheet>`;
    const COVERS = [BARE_COVER, EMPTY_PAGE_COVER];

    const IN_STAFF_HEAD = head(-2, { ...PICKUP_HEAD, y: 229 });
    const suspect = musicalSheet(1, [head(-5, PICKUP_HEAD), metronome(METRONOME_OVER_HEAD)]);
    const suspectControl = musicalSheet(1, [head(-5, PICKUP_HEAD)]);
    const inStaff = musicalSheet(1, [IN_STAFF_HEAD, metronome({ ...METRONOME_OVER_HEAD, h: 60 })]);
    const inStaffControl = musicalSheet(1, [IN_STAFF_HEAD]);

    const controlFor = (sheets: string[]): string[] =>
        sheets.map((sheet) => (sheet === suspect ? suspectControl : sheet === inStaff ? inStaffControl : sheet));

    type EditBar = (xml: string, sheet: number, barOfSheet: 1 | 2) => string;
    const asPrinted: EditBar = (xml) => xml;

    const xmlFor = (sheets: string[], firstSheet = 1, edit = asPrinted): string => {
        const bars: string[] = [];
        sheets.forEach((sheet, i) => {
            if (COVERS.includes(sheet)) {
                return;
            }
            const step = 'CDEFGAB'[firstSheet - 1 + i];
            const meter = bars.length === 0 ? time('4', '4') : '';
            const tempo = bars.length === 0 && firstSheet === 1 ? NUMERIC_TEMPO : '';
            bars.push(
                edit(bar(bars.length + 1, 8, meter, tempo, step), firstSheet + i, 1),
                edit(bar(bars.length + 2, 8, '', '', step), firstSheet + i, 2),
            );
        });
        return doc(bars);
    };

    const analyzeBook = (sheets: string[], edit = asPrinted) => {
        engine.mxlForSheets = (from, to) => mxlOf(xmlFor(sheets.slice(from - 1, to), from, edit));
        engine.omrForSheets = (from, to) => omrOfSheets(sheets.slice(from - 1, to), from);
        return analyze(sheets.length);
    };

    const serialBook = (sheets: string[], edit = asPrinted) =>
        buildScoreData(parseMxlFiles([mxlOf(xmlFor(sheets, 1, edit))]), parseOmrGeometry(omrOfSheets(sheets)));

    const expectAnchors = (score: ScoreData, serial: ScoreData, pages: number[]) => {
        expect(score.systems.map((s) => s.page)).toEqual(pages);
        expect(score.systems).toEqual(serial.systems);
        const anchors = (book: ScoreData) => book.measures.map(({ page, sys }) => [page, sys]);
        expect(anchors(score)).toEqual(
            pages.flatMap((page, sys) => [
                [page, sys],
                [page, sys],
            ]),
        );
        expect(anchors(score)).toEqual(anchors(serial));
        for (const measure of score.measures) {
            expect(score.systems[measure.sys]?.page).toBe(measure.page);
        }
    };

    it.each([
        ['serial, no cover', [suspect], undefined, [0]],
        ['serial, one bare cover', [BARE_COVER, suspect], undefined, [1]],
        ['serial, one cover with an empty page', [EMPTY_PAGE_COVER, suspect], undefined, [1]],
        ['serial, two covers', [...COVERS, suspect], undefined, [2]],
        ['merged, one cover', [BARE_COVER, suspect, inStaff, inStaff], 'merged', [1, 2, 3]],
        ['merged, empty page cover', [EMPTY_PAGE_COVER, suspect, inStaff, inStaff], 'merged', [1, 2, 3]],
        ['merged, two covers', [...COVERS, suspect, inStaff, inStaff], 'merged', [2, 3, 4]],
        ['merged, no cover', [suspect, inStaff, inStaff, inStaff], 'merged', [0, 1, 2, 3]],
    ])('flags a suspect first attack once: %s', async (_name, sheets, parallelPath, pages) => {
        const { score, timings } = await analyzeBook(sheets);
        const { score: control } = await analyzeBook(controlFor(sheets));
        expect(timings?.parallelPath).toBe(parallelPath);
        expect(score.warnings.filter((w) => w === 'check_pickup')).toHaveLength(1);
        expect(score.warnings.filter((w) => w !== 'check_pickup')).toEqual(control.warnings);
        expect(score.defaultBpm).toBe(190);
        expect(withoutWarnings(score)).toEqual(withoutWarnings(control));
        expectAnchors(score, serialBook(sheets), pages);
    });

    const attacksByBar = (book: ScoreData) =>
        book.measures.map(({ tick, dTicks }) =>
            book.notes.filter(({ t }) => t >= tick && t < tick + dTicks).map(({ t, p, d, h }) => [t - tick, p, d, h]),
        );

    it.each([
        [2, [inStaff, BARE_COVER, inStaff, inStaff], [0, 2, 3]],
        [3, [inStaff, inStaff, EMPTY_PAGE_COVER, inStaff], [0, 1, 3]],
    ])('keeps all 48 attacks and their anchors with sheet %i blank', async (_blank, sheets, pages) => {
        const { score, timings } = await analyzeBook(sheets);
        const serial = serialBook(sheets);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.notes).toHaveLength(48);
        expectAnchors(score, serial, pages);
        expect(attacksByBar(score)).toEqual(attacksByBar(serial));
        expect(score.notes).toEqual(serial.notes);
    });

    const expectSerialTiming = async (sheets: string[], attacks: number) => {
        const { score, timings } = await analyzeBook(sheets);
        const serial = serialBook(sheets);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.measures.map((m) => m.tick)).toEqual(serial.measures.map((m) => m.tick));
        expect(score.totalTicks).toBe(serial.totalTicks);
        expect(score.notes).toHaveLength(attacks);
        expect(score.notes).toEqual(serial.notes);
        return score;
    };

    it('starts bar five on time after the shared sheet of a four-page book', async () => {
        const score = await expectSerialTiming([inStaff, inStaff, inStaff, inStaff], 64);
        expect(score.measures[4]?.tick).toBe(7680);
        expect(score.totalTicks).toBe(15360);
    });

    it.each([
        ['five music sheets', [inStaff, inStaff, inStaff, inStaff, inStaff], 80],
        ['a cover then three music sheets', [BARE_COVER, inStaff, inStaff, inStaff], 48],
        ['a shared sheet followed only by blanks', [inStaff, inStaff, BARE_COVER, BARE_COVER], 32],
    ])('matches serial bar starts, notes and length for %s', async (_name, sheets, attacks) => {
        await expectSerialTiming(sheets, attacks);
    });

    const repeatSheets =
        (from: number, to: number): EditBar =>
        (xml, sheet, barOfSheet) => {
            const opens = sheet === from && barOfSheet === 1;
            const closes = sheet === to && barOfSheet === 2;
            return xml
                .replace('</attributes>', (end) =>
                    opens ? `${end}<barline location="left"><repeat direction="forward"/></barline>` : end,
                )
                .replace('</measure>', (end) =>
                    closes ? `<barline location="right"><repeat direction="backward"/></barline>${end}` : end,
                );
        };
    const restOnSheet =
        (silent: number, edit: EditBar): EditBar =>
        (xml, sheet, barOfSheet) =>
            edit(sheet === silent ? xml.replace(/<pitch>.*?<\/pitch>/g, '<rest/>') : xml, sheet, barOfSheet);

    const FOUR_SHEETS = [inStaff, inStaff, inStaff, inStaff];

    it('gives distinct printed bars distinct identities across the join', async () => {
        const { score, timings } = await analyzeBook(FOUR_SHEETS);
        const serial = serialBook(FOUR_SHEETS);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.measures.map((m) => m.srcIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(score.measures).toEqual(serial.measures);
        expect(score.systems).toEqual(serial.systems);
        expect(score.notes).toEqual(serial.notes);
        expect(score.totalTicks).toBe(serial.totalTicks);
    });

    it.each([
        ['opening on the shared sheet', repeatSheets(2, 3), 7680],
        ['opening on a shared sheet of rests', restOnSheet(2, repeatSheets(2, 3)), 7680],
        ['opening before the shared sheet', repeatSheets(1, 3), 11520],
    ])('keeps every visit of a repeat that crosses the join: %s', async (_name, edit, interval) => {
        const { score, timings } = await analyzeBook(FOUR_SHEETS, edit);
        const sheetThree = score.measures.filter((m) => m.page === 2);
        expect(sheetThree[2]!.tick - sheetThree[0]!.tick).toBe(interval);
        expect(score).toEqual(serialBook(FOUR_SHEETS, edit));
        expect(timings?.parallelPath).toBe('serial_fallback');
    });

    it.each([
        ['on the shared sheet', repeatSheets(2, 2)],
        ['ending on the shared sheet', repeatSheets(1, 2)],
        ['after the shared sheet', repeatSheets(3, 4)],
    ])('still merges on time for a repeat %s', async (_name, edit) => {
        const { score, timings } = await analyzeBook(FOUR_SHEETS, edit);
        const serial = serialBook(FOUR_SHEETS, edit);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.measures.map((m) => m.srcIndex)).toEqual(serial.measures.map((m) => m.srcIndex));
        expect(score.measures.map(({ tick, page, sys }) => [tick, page, sys])).toEqual(
            serial.measures.map(({ tick, page, sys }) => [tick, page, sys]),
        );
        expect(score.notes).toEqual(serial.notes);
        expect(score.totalTicks).toBe(serial.totalTicks);
    });

    const BLANK_SECOND = [inStaff, BARE_COVER, inStaff, inStaff];
    const BLANK_THIRD = [inStaff, inStaff, BARE_COVER, inStaff, inStaff];

    it.each([
        [
            'four sheets with blank second sheet (1..3)',
            BLANK_SECOND,
            repeatSheets(1, 3),
            'repeat_opens_before sheet=2',
            80,
            19200,
        ],
        [
            'five sheets with blank third sheet (2..5)',
            BLANK_THIRD,
            repeatSheets(2, 5),
            'repeat_opens_before sheet=3',
            112,
            26880,
        ],
    ])(
        'falls back to the full read when a repeat crosses a blank divider: %s',
        async (_name, sheets, edit, reason, attacks, totalTicks) => {
            const { score, engineVersion, timings } = await analyzeBook(sheets, edit);
            const serial = serialBook(sheets, edit);
            expect(score.notes).toHaveLength(attacks);
            expect(score.notes).toEqual(serial.notes);
            expect(score.totalTicks).toBe(totalTicks);
            expect(score.totalTicks).toBe(serial.totalTicks);
            expect(score.measures.map(({ tick, page, sys, srcIndex }) => [tick, page, sys, srcIndex])).toEqual(
                serial.measures.map(({ tick, page, sys, srcIndex }) => [tick, page, sys, srcIndex]),
            );
            expect(score.systems).toEqual(serial.systems);
            expect(score).toEqual(serial);
            expect(timings?.parallelPath).toBe('serial_fallback');
            expect(timings?.parallelFallbackReasons).toContain(reason);
            expect(engineVersion).toBe('audiveris-5.6.1+svc-21');
        },
    );

    it.each([
        ['plain blank divider', asPrinted, 48, 11520],
        ['local repeat after blank second sheet (3..4)', repeatSheets(3, 4), 80, 19200],
    ])('keeps the two-range merge for %s', async (_name, edit, attacks, totalTicks) => {
        const { score, engineVersion, timings } = await analyzeBook(BLANK_SECOND, edit);
        const serial = serialBook(BLANK_SECOND, edit);
        expect(timings?.parallelPath).toBe('merged');
        expect(score.notes).toHaveLength(attacks);
        expect(score.notes).toEqual(serial.notes);
        expect(score.totalTicks).toBe(totalTicks);
        expect(score.totalTicks).toBe(serial.totalTicks);
        expect(score.measures.map(({ tick, page, sys, srcIndex }) => [tick, page, sys, srcIndex])).toEqual(
            serial.measures.map(({ tick, page, sys, srcIndex }) => [tick, page, sys, srcIndex]),
        );
        expect(score.systems).toEqual(serial.systems);
        expect(engineVersion).toBe('audiveris-5.6.1+svc-21');
    });

    describe('tempo context', () => {
        type BarMarks = Record<
            number,
            { directions?: string; closing?: string; fermata?: true; opens?: true; closes?: true }
        >;

        const words = (text: string): string =>
            `<direction><direction-type><words>${text}</words></direction-type></direction>`;
        const quarter = (bpm: number): string => NUMERIC_TEMPO.replace('190', String(bpm));
        const repeatFiveToSeven = (marks: BarMarks): BarMarks => ({
            ...marks,
            5: { ...marks[5], opens: true },
            7: { ...marks[7], closes: true },
        });

        const waltzMovement = (from: number, to: number, marks: BarMarks, beats: number): Buffer => {
            const bars: string[] = [];
            for (let n = from; n <= to; n++) {
                const { directions = '', closing = '', fermata, opens, closes } = marks[n] ?? {};
                const meter = n === from ? time(String(beats), '4') : '';
                const xml = bar(n - from + 1, beats * 2, meter, directions, 'CDEFGAB'[n % 7]);
                const left = '<barline location="left"><repeat direction="forward"/></barline>';
                const right = '<barline location="right"><repeat direction="backward"/></barline>';
                bars.push(
                    xml
                        .replace('</attributes>', `</attributes>${opens ? left : ''}`)
                        .replace('</note>', `${fermata ? '<notations><fermata/></notations>' : ''}</note>`)
                        .replace('</measure>', `${closing}${closes ? right : ''}</measure>`),
                );
            }
            return mxlOf(doc(bars));
        };

        const waltzFiles = (
            from: number,
            to: number,
            marks: BarMarks,
            movementStarts: number[],
            beats: number,
        ): Buffer[] => {
            const [first, last] = [from * 2 - 1, to * 2];
            const starts = [first, ...movementStarts.filter((n) => n > first && n <= last)];
            return starts.map((start, i) => waltzMovement(start, (starts[i + 1] ?? last + 1) - 1, marks, beats));
        };

        const analyzeWaltz = async (marks: BarMarks, movementStarts: number[] = [], beats = 3, laterMarks = marks) => {
            const omr = (from: number, to: number) => omrOfSheets(FOUR_SHEETS.slice(from - 1, to), from);
            engine.filesForSheets = (from, to) => [
                ...waltzFiles(from, Math.min(to, 4), from === 1 ? marks : laterMarks, movementStarts, beats).map(
                    (content, i) => ({
                        name: `waltz.mvt${i + 1}.mxl`,
                        content,
                    }),
                ),
                { name: 'waltz.omr', content: omr(from, to) },
            ];
            const { score, timings } = await analyze(4);
            const fullRead = buildScoreData(
                parseMxlFiles(waltzFiles(1, 4, marks, movementStarts, beats)),
                parseOmrGeometry(omr(1, 4)),
            );
            return { score, timings, fullRead };
        };

        const INHERITED_REPEAT = repeatFiveToSeven({
            1: { directions: quarter(110) },
            6: { directions: quarter(101) },
        });
        const clock = (score: ScoreData) => score.tempos?.map(({ tick, bpm }) => [tick, bpm]);

        const secondsUntilTick = (score: ScoreData, tick: number): number => {
            const rateAt = (at: number): number =>
                score.tempos?.filter((tempo) => tempo.tick <= at).at(-1)?.bpm ?? score.defaultBpm ?? 120;
            const passed = (events: { tick: number }[] = []) =>
                events.map((e) => e.tick).filter((t) => t > 0 && t < tick);
            const edges = [0, ...passed(score.tempos), tick];
            const sounding = edges
                .slice(1)
                .reduce((sum, edge, i) => sum + ((edge - edges[i]!) / 480) * (60 / rateAt(edges[i]!)), 0);
            return (score.holds ?? [])
                .filter((hold) => hold.tick < tick)
                .reduce((sum, hold) => sum + (hold.beats * 60) / rateAt(hold.tick), sounding);
        };
        const expectSameClock = (score: ScoreData, fullRead: ScoreData): void => {
            expect(score.tempos).toEqual(fullRead.tempos);
            expect(score.holds).toEqual(fullRead.holds);
            expect(score.defaultBpm).toBe(fullRead.defaultBpm);
            expect(score.totalTicks).toBe(fullRead.totalTicks);
            const elapsed = (book: ScoreData) =>
                [...book.measures.map((m) => m.tick), book.totalTicks].map((tick) => secondsUntilTick(book, tick));
            expect(elapsed(score)).toEqual(elapsed(fullRead));
        };

        it.each([
            ['without a fermata', INHERITED_REPEAT, undefined],
            [
                'with a fermata opening bar 5',
                { ...INHERITED_REPEAT, 5: { ...INHERITED_REPEAT[5], fermata: true as const } },
                [5760, 10080],
            ],
        ])('restores the rate inherited by a repeat after the join, %s', async (_name, marks, holdTicks) => {
            const { score, timings, fullRead } = await analyzeWaltz(marks);
            expect(clock(score)).toEqual([
                [0, 110],
                [7200, 101],
                [10080, 110],
                [11520, 101],
            ]);
            expect(score.holds?.map((h) => h.tick)).toEqual(holdTicks);
            expect(score).toEqual(fullRead);
            expect(timings?.parallelPath).toBe('serial_fallback');
            expect(timings?.parallelFallbackReasons).toEqual(['tempo_repeat_entry sheet=2']);
        });

        it('carries a slowdown across the join and returns to the earlier rate at "a tempo"', async () => {
            const { score, timings, fullRead } = await analyzeWaltz({
                1: { directions: quarter(110) },
                4: { directions: words('rit.') },
                6: { directions: words('a tempo') },
                7: { directions: quarter(101) },
            });
            const slowing = clock(score)!.filter(([tick]) => tick! > 4320 && tick! < 7200);
            expect(slowing.some(([tick]) => tick! < 5760)).toBe(true);
            expect(slowing.some(([tick]) => tick! >= 5760)).toBe(true);
            expect(clock(score)!.slice(-2)).toEqual([
                [7200, 110],
                [8640, 101],
            ]);
            expect(score).toEqual(fullRead);
            expect(timings?.parallelPath).toBe('serial_fallback');
            expect(timings?.parallelFallbackReasons).toEqual([
                'tempo_ramp_at_seam sheets=1-2',
                'tempo_context_at_start sheet=2',
            ]);
        });

        const ending = (number: 1 | 2, type: 'start' | 'stop'): string =>
            `<barline location="${type === 'start' ? 'left' : 'right'}"><ending number="${number}" type="${type}"/></barline>`;
        const endingsAcrossTheJoin = (marks: BarMarks): BarMarks => ({
            ...marks,
            3: { ...marks[3], opens: true },
            4: {
                directions: `${ending(1, 'start')}${marks[4]?.directions ?? ''}`,
                closing: ending(1, 'stop'),
                closes: true,
            },
            5: { directions: `${ending(2, 'start')}${marks[5]?.directions ?? ''}`, closing: ending(2, 'stop') },
        });

        it.each<[string, BarMarks]>([
            ['a rate only the first ending prints', { 4: { directions: quarter(60) } }],
            ['a rate both endings print', { 4: { directions: quarter(60) }, 5: { directions: quarter(60) } }],
        ])('gives the second ending after the join the full read rate: %s', async (_name, marks) => {
            const { score, timings, fullRead } = await analyzeWaltz(
                endingsAcrossTheJoin({ 1: { directions: quarter(110) }, ...marks }),
            );
            expect(clock(fullRead)).toEqual([
                [0, 110],
                [4320, 60],
                [5760, 110],
                [7200, 60],
            ]);
            expect(clock(score)).toEqual(clock(fullRead));
            expect(score).toEqual(fullRead);
            expect(timings?.parallelPath).toBe('serial_fallback');
            expect(timings?.parallelFallbackReasons).toEqual(['tempo_ending_entry sheet=2']);
        });

        it.each<[string, BarMarks]>([
            ['no change of rate', {}],
            ['a new rate on the second ending', { 4: { directions: quarter(60) }, 5: { directions: quarter(90) } }],
        ])('still merges endings that cross the join with %s', async (_name, marks) => {
            const { score, timings, fullRead } = await analyzeWaltz(
                endingsAcrossTheJoin({ 1: { directions: quarter(110) }, ...marks }),
            );
            expect(timings?.parallelPath).toBe('merged');
            expect(score.notes).toEqual(fullRead.notes);
            expectSameClock(score, fullRead);
        });

        it.each<[string, BarMarks, number]>([
            ['a word before the join', {}, 1],
            ['a movement that opens inside the shared sheet', { 1: { directions: quarter(90) } }, 4],
        ])('drops a word heading superseded by a number after the join: %s', async (_name, marks, wordBar) => {
            const { score, timings, fullRead } = await analyzeWaltz(
                { ...marks, [wordBar]: { directions: words('Allegro') }, 5: { directions: quarter(101) } },
                wordBar === 1 ? [] : [wordBar],
            );
            expect(clock(score)).toEqual(
                wordBar === 1
                    ? [[5760, 101]]
                    : [
                          [0, 90],
                          [5760, 101],
                      ],
            );
            expect(score).toEqual(fullRead);
            expect(timings?.parallelPath).toBe('serial_fallback');
            expect(timings?.parallelFallbackReasons).toEqual(['tempo_word_vs_number sheet=2']);
        });

        it.each<[string, BarMarks, number[]?]>([
            ['an unmarked linear book', {}],
            ['a slowdown with no rate to bend', { 4: { directions: words('rit.') } }],
            [
                'a repeat that prints its own opening rate',
                repeatFiveToSeven({ 1: { directions: quarter(110) }, 5: { directions: quarter(101) } }),
            ],
            [
                'a repeat that prints its own opening rate after a slowdown settled on the shared sheet',
                repeatFiveToSeven({
                    1: { directions: quarter(110) },
                    3: { directions: words('rit.') },
                    4: { directions: words('a tempo') },
                    5: { directions: quarter(101) },
                }),
            ],
            [
                'a repeat whose own opening rate ends a slowdown',
                repeatFiveToSeven({
                    1: { directions: quarter(110) },
                    4: { directions: words('rit.') },
                    5: { directions: quarter(101) },
                }),
            ],
            [
                'a repeat with its own rate that opens a new movement after a word heading',
                repeatFiveToSeven({ 1: { directions: words('Allegro') }, 5: { directions: quarter(101) } }),
                [5],
            ],
            [
                'a repeat with its own rate that opens a new movement after an unfinished slowdown',
                repeatFiveToSeven({
                    1: { directions: quarter(110) },
                    4: { directions: words('rit.') },
                    5: { directions: words('Allegro') },
                }),
                [5],
            ],
        ])('keeps the two-range merge for %s', async (_name, marks, movementStarts) => {
            const { score, timings, fullRead } = await analyzeWaltz(marks, movementStarts);
            expect(timings?.parallelPath).toBe('merged');
            expect(timings?.parallelFallbackReasons).toBeUndefined();
            const positions = (book: ScoreData) =>
                book.measures.map(({ tick, dTicks, page, sys, srcIndex }) => [tick, dTicks, page, sys, srcIndex]);
            expect(score.notes).toEqual(fullRead.notes);
            expect(positions(score)).toEqual(positions(fullRead));
            expectSameClock(score, fullRead);
        });

        it.each([
            ['on the shared sheet', 3, 3840],
            ['right after the shared sheet', 5, 7680],
        ])('each movement keeps its own tempo when the second opens %s', async (_name, secondBar, secondTick) => {
            const marks = { 1: { directions: quarter(61) }, [secondBar]: { directions: quarter(121) } };
            const { score, timings, fullRead } = await analyzeWaltz(marks, [secondBar], 4);
            const { score: onePage } = await analyze(1);
            const expected = [
                [0, 61],
                [secondTick, 121],
            ];
            expect(clock(onePage)).toEqual(expected);
            expect(timings?.parallelPath).toBe('merged');
            expect(clock(score)).toEqual(expected);
            expectSameClock(score, fullRead);
        });

        it('keeps a second movement at the same rate and the holds on both sides of the join', async () => {
            const { score, timings, fullRead } = await analyzeWaltz(
                {
                    1: { directions: quarter(110) },
                    4: { fermata: true },
                    5: { directions: quarter(110), fermata: true },
                },
                [5],
            );
            expect(timings?.parallelPath).toBe('merged');
            expect(clock(score)).toEqual([
                [0, 110],
                [5760, 110],
            ]);
            expect(score.holds).toEqual([
                { tick: 4320, beats: 0.5 },
                { tick: 5760, beats: 0.5 },
            ]);
            expect(secondsUntilTick(score, score.totalTicks)).toBeCloseTo((25 * 60) / 110, 9);
            expectSameClock(score, fullRead);
        });

        it.each<[string, BarMarks, number[], number[][]]>([
            [
                'an equal rate after the join in a movement that opens on the shared sheet',
                { 1: { directions: quarter(110) }, 6: { directions: quarter(110) } },
                [4],
                [
                    [0, 110],
                    [7200, 110],
                ],
            ],
            [
                'an equal rate that a later movement prints after the join',
                { 1: { directions: quarter(110) }, 7: { directions: quarter(110) } },
                [7],
                [
                    [0, 110],
                    [8640, 110],
                ],
            ],
            [
                'a reprinted rate in the same movement',
                { 1: { directions: quarter(110) }, 6: { directions: quarter(110) }, 7: { directions: quarter(90) } },
                [],
                [
                    [0, 110],
                    [8640, 90],
                ],
            ],
            [
                'a rate printed past the last note of the shared sheet',
                { 1: { directions: quarter(110) }, 4: { closing: quarter(90) } },
                [],
                [
                    [0, 110],
                    [5760, 90],
                ],
            ],
            [
                'a rate past the last note of the shared sheet that bar 5 replaces',
                { 1: { directions: quarter(110) }, 4: { closing: quarter(90) }, 5: { directions: quarter(132) } },
                [],
                [
                    [0, 110],
                    [5760, 132],
                ],
            ],
            [
                'a rate past the last note of a movement that ends on the shared sheet',
                { 1: { directions: quarter(110) }, 4: { closing: quarter(90) } },
                [5],
                [
                    [0, 110],
                    [5760, 90],
                ],
            ],
        ])('matches the full read for %s', async (_name, marks, movementStarts, expected) => {
            const { score, timings, fullRead } = await analyzeWaltz(marks, movementStarts);
            expect(timings?.parallelPath).toBe('merged');
            expect(clock(score)).toEqual(expected);
            expectSameClock(score, fullRead);
        });

        it.each<[string, BarMarks, number[][] | undefined, number | null]>([
            ['no other rate is printed', {}, undefined, null],
            ['the first sheet prints one', { 1: { directions: quarter(110) } }, [[0, 110]], 110],
            ['the third sheet prints one', { 5: { directions: quarter(90) } }, [[5760, 90]], 90],
        ])('ignores a rate only the discarded page shows when %s', async (_name, marks, expected, defaultBpm) => {
            const { score, timings, fullRead } = await analyzeWaltz(marks, [], 3, {
                ...marks,
                3: { directions: quarter(200), fermata: true },
            });
            expect(timings?.parallelPath).toBe('merged');
            expect(clock(score)).toEqual(expected);
            expect(score.defaultBpm).toBe(defaultBpm);
            expectSameClock(score, fullRead);
        });

        const HELD_JOIN: BarMarks = {
            1: { directions: quarter(61) },
            3: { directions: quarter(121) },
            4: { fermata: true },
            5: { fermata: true },
        };
        it.each<[string, BarMarks, BarMarks, number[], number[][]]>([
            [
                'a closing mark only the discarded copy shows',
                HELD_JOIN,
                { 4: { fermata: true, closing: quarter(200) } },
                [3],
                [
                    [0, 61],
                    [3840, 121],
                ],
            ],
            [
                'a closing mark only the retained copy shows',
                { ...HELD_JOIN, 4: { fermata: true, closing: quarter(90) } },
                { 4: { fermata: true } },
                [3],
                [
                    [0, 61],
                    [3840, 121],
                    [7680, 90],
                ],
            ],
            [
                'a change after the join that the discarded copy shows early',
                { ...HELD_JOIN, 5: { fermata: true, directions: quarter(91) } },
                { 4: { fermata: true, directions: quarter(91) } },
                [3],
                [
                    [0, 61],
                    [3840, 121],
                    [7680, 91],
                ],
            ],
            [
                'a slowdown after the join',
                { 3: { directions: quarter(120) }, 5: { directions: words('rit.') }, 6: { directions: quarter(60) } },
                { 3: { directions: quarter(200) } },
                [],
                [
                    [3840, 120],
                    [8160, 110],
                    [8640, 100],
                    [9120, 90],
                    [9600, 60],
                ],
            ],
            [
                'a heading after the join that a discarded number would overrule',
                { 5: { directions: words('Allegro') } },
                { 4: { directions: quarter(200) } },
                [],
                [[7680, 132]],
            ],
            [
                'a repeat after the join that returns to the rate of the shared sheet',
                repeatFiveToSeven({ 4: { directions: quarter(90) }, 6: { directions: quarter(101) } }),
                { 4: { directions: quarter(200) } },
                [],
                [
                    [5760, 90],
                    [9600, 101],
                    [13440, 90],
                    [15360, 101],
                ],
            ],
        ])(
            'takes only the retained copy of the shared sheet: %s',
            async (_name, marks, discarded, starts, expected) => {
                const { score, timings, fullRead } = await analyzeWaltz(marks, starts, 4, { ...marks, ...discarded });
                expect(timings?.parallelPath).toBe('merged');
                expect(clock(score)).toEqual(expected);
                expectSameClock(score, fullRead);
            },
        );

        it.each([
            ['opens a new movement', [5], 90],
            ['continues the movement', [], 121],
        ])('opens at the full read rate when the bar after a repeat %s', async (_name, starts, defaultBpm) => {
            const { score, timings, fullRead } = await analyzeWaltz(
                { 3: { opens: true }, 4: { closes: true, closing: quarter(90) }, 5: { directions: quarter(121) } },
                starts,
                4,
            );
            expect(timings?.parallelPath).toBe('merged');
            expect(clock(score)).toEqual([[11520, 121]]);
            expect(score.defaultBpm).toBe(defaultBpm);
            expectSameClock(score, fullRead);
        });

        const analyzeDivided = async (marks: BarMarks, newMovement: boolean) => {
            engine.filesForSheets = (from, to) => {
                const first = from === 1 ? 1 : 5;
                const last = to === 3 ? 4 : 8;
                const starts = newMovement && first === 1 && last === 8 ? [1, 5] : [first];
                return [
                    ...starts.map((start, i) => ({
                        name: `divided.mvt${i + 1}.mxl`,
                        content: waltzMovement(start, (starts[i + 1] ?? last + 1) - 1, marks, 4),
                    })),
                    { name: 'divided.omr', content: omrOfSheets(BLANK_THIRD.slice(from - 1, to), from) },
                ];
            };
            const { score, timings } = await analyze(5);
            const { score: fullRead } = await analyze(1);
            return { score, timings, fullRead };
        };

        const DIVIDED: [string, BarMarks, { opens: number[][]; continues: number[][] }][] = [
            [
                'a closing rate before a repeat',
                { 3: { opens: true }, 4: { closes: true, closing: quarter(90) }, 5: { directions: quarter(121) } },
                { opens: [[11520, 121]], continues: [[11520, 121]] },
            ],
            [
                'a closing rate with no repeat',
                { 4: { closing: quarter(90) }, 5: { directions: quarter(121) } },
                {
                    opens: [
                        [7680, 90],
                        [7680, 121],
                    ],
                    continues: [[7680, 121]],
                },
            ],
            [
                'an equal rate with holds on both sides',
                { 1: { directions: quarter(61) }, 4: { fermata: true }, 5: { directions: quarter(61), fermata: true } },
                {
                    opens: [
                        [0, 61],
                        [7680, 61],
                    ],
                    continues: [[0, 61]],
                },
            ],
            [
                'an equal rate printed later in the range',
                { 1: { directions: quarter(61) }, 6: { directions: quarter(61) } },
                {
                    opens: [
                        [0, 61],
                        [9600, 61],
                    ],
                    continues: [[0, 61]],
                },
            ],
        ];
        it.each(
            DIVIDED.flatMap(([name, marks, expected]): [string, string, BarMarks, boolean, number[][]][] => [
                ['opens a movement', name, marks, true, expected.opens],
                ['continues', name, marks, false, expected.continues],
            ]),
        )(
            'reads the whole score when music after a blank shared sheet %s and the rate depends on it: %s',
            async (_music, _name, marks, newMovement, expected) => {
                const { score, timings, fullRead } = await analyzeDivided(marks, newMovement);
                expect(clock(fullRead)).toEqual(expected);
                expect(clock(score)).toEqual(expected);
                expectSameClock(score, fullRead);
                expect(timings?.parallelPath).toBe('serial_fallback');
                expect(timings?.parallelFallbackReasons).toEqual(['tempo_movement_unclear sheet=3']);
            },
        );

        const SETTLED: [string, BarMarks][] = [
            ['no rate', {}],
            ['one rate before it', { 1: { directions: quarter(61) } }],
            ['one rate after it', { 5: { directions: quarter(121) } }],
            ['a different rate after it', { 1: { directions: quarter(61) }, 5: { directions: quarter(121) } }],
            [
                'a slowdown that the next rate ends',
                { 1: { directions: quarter(110) }, 4: { directions: words('rit.') }, 5: { directions: quarter(101) } },
            ],
        ];
        it.each(
            SETTLED.flatMap(([name, marks]): [string, string, BarMarks, boolean][] => [
                [name, 'opens a movement', marks, true],
                [name, 'continues', marks, false],
            ]),
        )('still merges across a blank shared sheet with %s when the music %s', async (_n, _m, marks, newMovement) => {
            const { score, timings, fullRead } = await analyzeDivided(marks, newMovement);
            expect(timings?.parallelPath).toBe('merged');
            expect(score.notes).toEqual(fullRead.notes);
            expectSameClock(score, fullRead);
        });
    });

    it.each([
        ['serial, one cover', [BARE_COVER, inStaff], undefined],
        ['serial, two covers', [...COVERS, inStaff], undefined],
        ['serial, suspect on a later sheet', [BARE_COVER, inStaff, suspect], undefined],
        ['merged, suspect in the later shard', [BARE_COVER, inStaff, suspect, inStaff], 'merged'],
    ])('stays clear for an in-staff first attack: %s', async (_name, sheets, parallelPath) => {
        const { score, timings } = await analyzeBook(sheets);
        expect(timings?.parallelPath).toBe(parallelPath);
        expect(score.warnings).not.toContain('check_pickup');
        expect(score).toEqual((await analyzeBook(controlFor(sheets))).score);
    });

    it('stays clear after two covers when a later sheet is suspect', () => {
        expect(parseOmrGeometry(omrOfSheets([...COVERS, inStaff, suspect]))?.openingPickupSuspect).toBe(false);
    });

    it('stays clear for a document of only covers', () => {
        const geometry = parseOmrGeometry(omrOfSheets(COVERS));
        expect(geometry?.sheets.map(({ pageIndex, systems }) => ({ pageIndex, systems }))).toEqual([
            { pageIndex: 0, systems: [] },
            { pageIndex: 1, systems: [] },
        ]);
        expect(geometry?.openingPickupSuspect).toBe(false);
        expect(buildScoreData(musicalWith(NUMERIC_TEMPO), geometry).warnings).toEqual([
            'single_staff_all_rh',
            'measure_geometry_mismatch',
        ]);
    });
});

interface Attack {
    pitch: number;
    onset: number;
    staff: 0 | 1;
    duration: number;
    barStart: number;
}

const attacksOf = (score: ScoreData): Attack[] =>
    score.notes.map((note) => ({
        pitch: note.p,
        onset: note.t,
        staff: note.h,
        duration: note.d,
        barStart: score.measures.filter((m) => m.tick <= note.t).at(-1)?.tick ?? -1,
    }));

const barRelative = (attacks: Attack[]) =>
    attacks.map(({ barStart, onset, ...rest }) => ({ ...rest, onset: onset - barStart }));

describe('authored vs saved', () => {
    const authoredXml = fixture('tiny.musicxml').toString('utf8');
    const authored = scoreOf(authoredXml);
    const musical = parseMxlFiles([fixture('tiny.mxl')]);
    const saved = buildScoreData(musical, parseOmrGeometry(fixture('tiny.omr')));

    it('exposes the one-beat pickup offset that bar-relative comparison hides', () => {
        const fromBarOne = (score: ScoreData): Attack[] =>
            attacksOf(score).filter((a) => a.barStart >= score.measures[1]!.tick);

        expect(attacksOf(authored).filter((a) => a.barStart === 0)).toEqual([
            { pitch: 72, onset: 0, staff: 0, duration: 432, barStart: 0 },
        ]);
        expect(attacksOf(saved).filter((a) => a.barStart === 0)).toEqual([
            { pitch: 79, onset: 0, staff: 0, duration: 432, barStart: 0 },
            { pitch: 72, onset: 480, staff: 0, duration: 432, barStart: 0 },
        ]);
        expect(barRelative(fromBarOne(saved))).toEqual(barRelative(fromBarOne(authored)));
        expect(fromBarOne(saved)).toEqual(
            fromBarOne(authored).map((a) => ({ ...a, onset: a.onset + 480, barStart: a.barStart + 480 })),
        );
        expect(saved.measures.map((m) => m.tick)).toEqual(
            authored.measures.map((m, i) => (i === 0 ? m.tick : m.tick + 480)),
        );
    });

    it('pickup check changes only warnings', () => {
        const zip = new AdmZip(fixture('tiny.omr'));
        const sheet = zip.getEntry('sheet#1/sheet#1.xml')!;
        const xml = sheet.getData().toString('utf8');
        const injected = xml.replace(
            '<inters>',
            '<inters><metronome staff="1" id="9001"><bounds x="359" y="195" w="25" h="19"/></metronome>',
        );
        expect(injected).not.toBe(xml);
        zip.updateFile(sheet, Buffer.from(injected));
        const flagged = buildScoreData(musical, parseOmrGeometry(zip.toBuffer()));
        expect(saved.warnings).toEqual([]);
        expect(flagged.warnings).toEqual(['check_pickup']);
        expect(withoutWarnings(flagged)).toEqual(saved);
    });
});

describe('numbered movements', () => {
    interface MovementSpec {
        step: string;
        octave: number;
        midi: number;
        staff: 1 | 2;
        bpm: number;
        num: number;
        den: number;
    }

    const SPECS: MovementSpec[] = [
        { step: 'C', octave: 4, midi: 60, staff: 1, bpm: 70, num: 3, den: 4 },
        { step: 'D', octave: 4, midi: 62, staff: 2, bpm: 80, num: 2, den: 4 },
        { step: 'E', octave: 4, midi: 64, staff: 1, bpm: 90, num: 4, den: 4 },
        { step: 'F', octave: 4, midi: 65, staff: 2, bpm: 100, num: 6, den: 8 },
        { step: 'G', octave: 4, midi: 67, staff: 1, bpm: 110, num: 5, den: 4 },
        { step: 'A', octave: 4, midi: 69, staff: 2, bpm: 120, num: 3, den: 8 },
        { step: 'B', octave: 4, midi: 71, staff: 2, bpm: 130, num: 7, den: 8 },
        { step: 'C', octave: 5, midi: 72, staff: 1, bpm: 140, num: 2, den: 2 },
        { step: 'D', octave: 5, midi: 74, staff: 2, bpm: 150, num: 9, den: 8 },
        { step: 'E', octave: 5, midi: 76, staff: 1, bpm: 160, num: 5, den: 8 },
        { step: 'F', octave: 5, midi: 77, staff: 2, bpm: 170, num: 4, den: 8 },
        { step: 'G', octave: 5, midi: 79, staff: 1, bpm: 180, num: 6, den: 4 },
    ];

    const barTicksOf = (num: number, den: number): number => Math.round((num / den) * 4 * 480);

    const movementMxl = (spec: MovementSpec): Buffer => {
        const eighths = (spec.num * 8) / spec.den;
        const rest =
            eighths > 1
                ? `<note><rest/><duration>${eighths - 1}</duration><voice>1</voice><staff>${spec.staff}</staff></note>`
                : '';
        const xml = doc([
            `<measure number="1">` +
                `<attributes><divisions>2</divisions><staves>2</staves>${time(String(spec.num), String(spec.den))}</attributes>` +
                `<direction><sound tempo="${spec.bpm}"/></direction>` +
                `<note><pitch><step>${spec.step}</step><octave>${spec.octave}</octave></pitch><duration>1</duration><voice>1</voice><staff>${spec.staff}</staff></note>` +
                `${rest}</measure>`,
        ]);
        return mxlOf(xml);
    };

    const sheetWithSystems = (count: number): string => {
        const staffLines = (id: number, top: number): string =>
            `<staff id="${id}"><lines>${[0, 1, 2, 3, 4]
                .map((i) => `<line><point x="240" y="${top + i * 20}"/><point x="1240" y="${top + i * 20}"/></line>`)
                .join('')}</lines></staff>`;
        const systems = Array.from({ length: count }, (_, idx) => {
            const top = 120 + idx * 650;
            return (
                `<system id="${idx + 1}">` +
                `<stack id="1" left="240" right="1240"><slot x-offset="60" time-offset="0"/></stack>` +
                `<part id="1">${staffLines(1, top)}${staffLines(2, top + 200)}</part>` +
                `</system>`
            );
        }).join('');
        return `<sheet><picture width="2482" height="3000"/><page id="1">${systems}</page></sheet>`;
    };

    const runBook = async (specs: MovementSpec[]) => {
        const pages = 3;
        const perPage = specs.length / pages;
        const sheets = Array.from({ length: pages }, () => sheetWithSystems(perPage));
        const mxlFiles = specs.map((spec, idx) => ({
            name: `original.mvt${idx + 1}.mxl`,
            content: movementMxl(spec),
        }));
        const shuffledMxl = [...mxlFiles].reverse();
        engine.filesForSheets = () => [...shuffledMxl, { name: 'original.omr', content: omrOfSheets(sheets) }];
        return analyze(pages);
    };

    const expectPrintedOrder = (score: ScoreData, specs: MovementSpec[]) => {
        expect(score.ticksPerQuarter).toBe(480);
        expect(score.warnings).toContain('multiple_movements_concatenated');
        expect(score.warnings).not.toContain('measure_geometry_mismatch');
        expect(score.measures).toHaveLength(specs.length);
        expect(score.systems).toHaveLength(specs.length);

        const perPage = specs.length / 3;
        let expectedTick = 0;
        const expectedTempos: Array<{ tick: number; bpm: number; src: 'sound' }> = [];
        const expectedTimeSigs: Array<{ tick: number; num: number; den: number }> = [];

        specs.forEach((spec, idx) => {
            const dTicks = barTicksOf(spec.num, spec.den);
            const measure = score.measures[idx]!;
            expect(measure.tick).toBe(expectedTick);
            expect(measure.dTicks).toBe(dTicks);
            expect(measure.sys).toBe(idx);
            expect(measure.page).toBe(Math.floor(idx / perPage));
            expect(score.systems[measure.sys]?.page).toBe(measure.page);

            const firstAttack = score.notes.find((n) => n.t >= measure.tick && n.t < measure.tick + measure.dTicks);
            expect(firstAttack).toMatchObject({
                t: expectedTick,
                p: spec.midi,
                h: spec.staff === 1 ? 0 : 1,
            });

            expectedTempos.push({ tick: expectedTick, bpm: spec.bpm, src: 'sound' });
            expectedTimeSigs.push({ tick: expectedTick, num: spec.num, den: spec.den });
            expectedTick += dTicks;
        });

        expect(score.tempos).toEqual(expectedTempos);
        expect(score.timeSignatures).toEqual(expectedTimeSigs);
    };

    it('keeps nine shuffled movements in printed order as a control below ten', async () => {
        const nine = SPECS.slice(0, 9);
        const { score } = await runBook(nine);
        expectPrintedOrder(score, nine);
        expect(score.measures[1]?.tick).toBe(1440);
        expect(score.measures[2]?.tick).toBe(2400);
    });

    it('keeps twelve shuffled movements aligned with systems, attacks, staves, tempos, meters, and ticks', async () => {
        const { score } = await runBook(SPECS);
        expect(score.ticksPerQuarter).toBe(480);
        expect(score.measures[1]?.tick).toBe(1440);
        expect(score.measures[2]?.tick).toBe(2400);
        expectPrintedOrder(score, SPECS);
    });
});
