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

const mxlOf = (xml: string): Buffer =>
    zipOf({
        'META-INF/container.xml':
            '<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>',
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
