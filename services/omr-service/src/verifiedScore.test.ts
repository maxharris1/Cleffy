import { readFileSync } from 'node:fs';

import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runAudiveris } from './audiveris.js';
import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { parseMusicXmlString } from './musicxml.js';
import { parseOmrGeometry } from './omrGeometry.js';
import { scoreDataSchema, TICKS_PER_QUARTER } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';
import type { VerifiedScoreInput } from './verifiedScore.js';

vi.mock('./audiveris.js', () => ({ runAudiveris: vi.fn() }));

const fixture = (name: string): Buffer => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));

const tinyXml = fixture('tiny.musicxml').toString('utf8');

const zipOf = (entries: Record<string, string>): Buffer => {
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(entries)) {
        zip.addFile(name, Buffer.from(content, 'utf8'));
    }
    return zip.toBuffer();
};

const containerFor = (path: string): string =>
    `<container><rootfiles><rootfile full-path="${path}"/></rootfiles></container>`;

const mxlOf = (xml: string): Buffer =>
    zipOf({
        'META-INF/container.xml': containerFor('score.musicxml'),
        'score.musicxml': xml,
    });

const wholeNote = (step: string): string =>
    `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration></note>`;

const REPEAT_XML = `<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <barline location="left"><repeat direction="forward"/></barline>
      ${wholeNote('A')}
    </measure>
    <measure number="2">
      <barline location="left"><ending number="1" type="start"/></barline>
      ${wholeNote('B')}
      <barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>
    </measure>
    <measure number="3">
      <barline location="left"><ending number="2" type="start"/></barline>
      ${wholeNote('C')}
      <barline location="right"><ending number="2" type="stop"/></barline>
    </measure>
  </part>
</score-partwise>`;

afterEach(() => {
    vi.clearAllMocks();
});

describe('buildVerifiedScoreData', () => {
    it('authored MusicXML and an in-memory MXL of it yield the same playback', () => {
        const fromXml = buildVerifiedScoreData({ format: 'musicxml', xml: tinyXml });
        const fromMxl = buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(tinyXml) });

        expect(scoreDataSchema.safeParse(fromXml).success).toBe(true);
        expect(scoreDataSchema.safeParse(fromMxl).success).toBe(true);
        expect(fromMxl).toEqual(fromXml);

        expect(fromXml.measures[0]).toMatchObject({ n: 0, tick: 0, dTicks: TICKS_PER_QUARTER });
        expect(fromXml.measures[1]?.tick).toBe(TICKS_PER_QUARTER);
        expect(fromXml.defaultBpm).toBe(96);
        expect(fromXml.tempos?.[0]).toMatchObject({ tick: 0, bpm: 96 });
        expect(new Set(fromXml.notes.map((note) => note.h))).toEqual(new Set([0, 1]));
        expect(new Set(fromXml.clefs?.map((clef) => clef.staff))).toEqual(new Set([0, 1]));
        expect(runAudiveris).not.toHaveBeenCalled();
    });

    it("performs a forward repeat with first and second endings through buildScoreData's plan", () => {
        const score = buildVerifiedScoreData({ format: 'musicxml', xml: REPEAT_XML });

        expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 0, 2]);
        expect(score.notes.map((note) => note.p)).toEqual([69, 71, 69, 60]);
        expect(score.warnings).toContain('repeats_unrolled');
    });

    it('leaves every bar unanchored even beside a same-length edition', () => {
        const geometry = parseOmrGeometry(fixture('tiny.omr'));
        const anchoredControl = buildScoreData(parseMusicXmlString(tinyXml), geometry);
        expect(anchoredControl.warnings).not.toContain('measure_geometry_mismatch');
        expect(anchoredControl.measures.every((measure) => measure.page >= 0)).toBe(true);

        const score = buildVerifiedScoreData({
            format: 'musicxml',
            xml: tinyXml,
            // @ts-expect-error the input type must refuse another edition's geometry
            geometry,
        });

        expect(score.measures).toHaveLength(anchoredControl.measures.length);
        for (const measure of score.measures) {
            expect(measure).toMatchObject({ page: -1, sys: -1, x0: 0, x1: 0 });
            expect(measure).not.toHaveProperty('sl');
        }
        expect(score.systems).toEqual([]);
        expect(score.warnings).toContain('no_geometry');
    });

    it('plays an MXL whose container also lists a rendition after the score', () => {
        const bytes = zipOf({
            'META-INF/container.xml':
                '<container><rootfiles><rootfile full-path="score.musicxml"/><rootfile full-path="score.pdf" media-type="application/pdf"/></rootfiles></container>',
            'excerpt.xml': REPEAT_XML,
            'score.musicxml': tinyXml,
        });

        expect(buildVerifiedScoreData({ format: 'mxl', bytes })).toEqual(
            buildVerifiedScoreData({ format: 'musicxml', xml: tinyXml }),
        );
    });

    it.each([
        ['a trailing comment', `${tinyXml}\n<!-- end -->\n`],
        ['a badly decoded title', tinyXml.replace('Cleffy Test Piece', 'Pr\uFFFDlude')],
        ['whole durations written as decimals', tinyXml.replaceAll('<duration>4<', '<duration>4.0<')],
    ])('still plays every note with %s', (_name, xml) => {
        expect(buildVerifiedScoreData({ format: 'musicxml', xml })).toEqual(
            buildVerifiedScoreData({ format: 'musicxml', xml: tinyXml }),
        );
    });

    it('reads altered pitches at the edge of the MIDI range', () => {
        const xml = REPEAT_XML.replace('<step>A</step><octave>4</octave>', '<step>G</step><octave>9</octave>').replace(
            '<step>B</step>',
            '<step>B</step><alter>-1</alter>',
        );

        expect(buildVerifiedScoreData({ format: 'musicxml', xml }).notes.map((note) => note.p)).toEqual([
            127, 70, 127, 60,
        ]);
    });

    it('keeps cues silent while the notes after them stay on time', () => {
        const cue = wholeNote('B').replace('</note>', '<notations><slur type="start"/></notations></note>');
        const graceCue = '<note><grace/><cue/><pitch><step>D</step><octave>5</octave></pitch></note>';
        const withRest = REPEAT_XML.replace(wholeNote('B'), '<note><rest/><duration>4</duration></note>');
        const withCue = REPEAT_XML.replace(wholeNote('B'), graceCue + cue.replace('<note>', '<note><cue/>'));

        const score = buildVerifiedScoreData({ format: 'musicxml', xml: withCue });
        expect(score.notes.map((note) => note.p)).toEqual([69, 69, 60]);
        expect(score).toEqual(buildVerifiedScoreData({ format: 'musicxml', xml: withRest }));
    });

    const PARSE_FAILED = ERROR_CODES.musicXmlParseFailed;
    it.each<[string, VerifiedScoreInput, string]>([
        [
            'an unsupported format',
            { format: 'pdf', bytes: fixture('tiny.pdf') } as unknown as VerifiedScoreInput,
            PARSE_FAILED,
        ],
        ['a score-timewise root', { format: 'musicxml', xml: '<score-timewise version="4.0"/>' }, PARSE_FAILED],
        ['truncated XML', { format: 'musicxml', xml: tinyXml.slice(0, tinyXml.length / 2) }, PARSE_FAILED],
        ['text that is not XML', { format: 'musicxml', xml: 'not a score' }, PARSE_FAILED],
        ['an empty string', { format: 'musicxml', xml: '' }, PARSE_FAILED],
        [
            'malformed XML inside a valid archive',
            { format: 'mxl', bytes: mxlOf('<score-partwise><part>') },
            PARSE_FAILED,
        ],
        ['garbage archive bytes', { format: 'mxl', bytes: Buffer.from('garbage') }, PARSE_FAILED],
        ['an empty archive buffer', { format: 'mxl', bytes: Buffer.alloc(0) }, PARSE_FAILED],
        ['PDF bytes as an archive', { format: 'mxl', bytes: fixture('tiny.pdf') }, PARSE_FAILED],
        ['an archive with no score', { format: 'mxl', bytes: zipOf({ 'readme.txt': 'no score' }) }, PARSE_FAILED],
        ['content after the root element', { format: 'musicxml', xml: `${tinyXml}bad` }, PARSE_FAILED],
        [
            'content after the root element in an archive',
            { format: 'mxl', bytes: mxlOf(`${tinyXml}bad`) },
            PARSE_FAILED,
        ],
        [
            'an undefined entity',
            { format: 'musicxml', xml: tinyXml.replace('Cleffy Test Piece', '&nope;') },
            PARSE_FAILED,
        ],
        [
            'an unquoted attribute',
            { format: 'musicxml', xml: tinyXml.replace('implicit="yes"', 'implicit=yes') },
            PARSE_FAILED,
        ],
        [
            'a declared root missing from the archive',
            {
                format: 'mxl',
                bytes: zipOf({ 'META-INF/container.xml': containerFor('original.xml'), 'excerpt.xml': tinyXml }),
            },
            PARSE_FAILED,
        ],
        [
            'a container that declares no root',
            {
                format: 'mxl',
                bytes: zipOf({
                    'META-INF/container.xml': '<container><rootfiles/></container>',
                    'excerpt.xml': tinyXml,
                }),
            },
            PARSE_FAILED,
        ],
        [
            'a malformed container',
            {
                format: 'mxl',
                bytes: zipOf({
                    'META-INF/container.xml': `${containerFor('score.xml')}bad`,
                    'score.xml': tinyXml,
                }),
            },
            PARSE_FAILED,
        ],
        ['an archive without a container', { format: 'mxl', bytes: zipOf({ 'excerpt.xml': tinyXml }) }, PARSE_FAILED],
        ...(
            [
                ['an unknown step', '<step>C</step>', '<step>Q</step>'],
                ['a missing step', '<step>C</step>', ''],
                ['a bad octave', /<octave>\d<\/octave>/, '<octave>4x</octave>'],
                ['a bad alter', '<step>C</step>', '<step>C</step><alter>sharp</alter>'],
                ['a pitch above the MIDI range', /<step>C<\/step>\s*<octave>\d/, '<step>B</step><octave>9'],
                ['a note without a pitch', /<pitch>.*?<\/pitch>/, ''],
                ['a note that is both rest and pitch', '<pitch>', '<rest/><pitch>'],
                ['a grace note with a bad pitch', '<note>', '<note><grace/><pitch><step>Q</step></pitch></note><note>'],
                ['a bad duration', '<duration>4</duration>', '<duration>oops</duration>'],
                ['a partly numeric duration', '<duration>4</duration>', '<duration>4oops</duration>'],
                ['a missing duration', '<duration>4</duration>', ''],
                ['a zero duration', '<duration>4</duration>', '<duration>0</duration>'],
                ['a negative duration', '<duration>4</duration>', '<duration>-4</duration>'],
                ['a fractional duration', '<duration>4</duration>', '<duration>0.5</duration>'],
                ['a note too short to play', '<divisions>4<', '<divisions>99999<'],
                ['a bad staff', '<staff>2</staff>', '<staff>left</staff>'],
                ['bad divisions', '<divisions>4<', '<divisions>oops<'],
                ['a bad staff count', '<staves>2<', '<staves>two<'],
                ['a bad time signature', '<beats>4<', '<beats>four<'],
                ['a bad backup', /<backup>\s*<duration>\d+/, '<backup><duration>oops'],
            ] as Array<[string, string | RegExp, string]>
        ).map(([name, from, to]): [string, VerifiedScoreInput, string] => {
            const xml = tinyXml.replace(from, to);
            expect(xml).not.toBe(tinyXml);
            return [name, { format: 'musicxml', xml }, PARSE_FAILED];
        }),
        [
            'a score of cues',
            { format: 'musicxml', xml: REPEAT_XML.replaceAll('<note>', '<note><cue/>') },
            ERROR_CODES.noStavesFound,
        ],
        [
            'a score of rests',
            { format: 'musicxml', xml: tinyXml.replace(/<pitch>.*?<\/pitch>/g, '<rest/>') },
            ERROR_CODES.noStavesFound,
        ],
    ])('fails explicitly without a result: %s', (_name, input, code) => {
        let result: unknown;
        let error: unknown;
        try {
            result = buildVerifiedScoreData(input);
        } catch (caught) {
            error = caught;
        }
        expect(result).toBeUndefined();
        expect(error).toBeInstanceOf(JobError);
        expect(error).toMatchObject({ code });
    });
});
