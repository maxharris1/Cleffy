import AdmZip from 'adm-zip';
import { describe, expect, it } from 'vitest';

import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import {
    firstReturnWithoutOpening,
    mergeScoreDataParts,
    seamIsUnsafe,
    splitSheetRangesOverlapping,
} from './mergeScoreData.js';
import type { ScoreDataPart } from './mergeScoreData.js';
import { dropUnreachedGraces, emitTiedNotes, parseMusicXmlString, parseMxlFiles } from './musicxml.js';
import type { MusicalScore, TieAtom } from './musicxml.js';
import type { OmrGeometry } from './omrGeometry.js';
import { scoreDataSchema } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';

const wrap = (measures: string, extraParts = ''): string => `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"/><score-part id="P2"/></part-list>
  <part id="P1">${measures}</part>${extraParts}
</score-partwise>`;

const ATTRS_44 = `<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`;

const note = (step: string, octave: number, duration: number, extra = ''): string =>
    `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>1</voice>${extra}</note>`;

/**
 * Sounding duration of an unarticulated note: real playing leaves a little air
 * between notes that are not slurred, so `d` is 90% of the notated value unless
 * a marking says otherwise. Expectations below use this rather than bare
 * constants, so the intent stays legible.
 */
const plain = (notated: number): number => Math.round(notated * 0.9);

describe('parseMusicXmlString', () => {
    it('reads tempo from <sound tempo>', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}<direction><sound tempo="72.4"/></direction>${note('C', 4, 16)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.defaultBpm).toBe(72);
    });

    it('reads tempo from <per-minute> when <sound> is absent', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}<direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>132</per-minute></metronome></direction-type></direction>${note('C', 4, 16)}</measure>`,
        );
        expect(parseMusicXmlString(xml).defaultBpm).toBe(132);
    });

    it('converts non-quarter <beat-unit> metronome marks to quarter-note BPM', () => {
        const half = wrap(
            `<measure number="1">${ATTRS_44}<direction><direction-type><metronome><beat-unit>half</beat-unit><per-minute>60</per-minute></metronome></direction-type></direction>${note('C', 4, 16)}</measure>`,
        );
        expect(parseMusicXmlString(half).defaultBpm).toBe(120);

        const dotted = wrap(
            `<measure number="1">${ATTRS_44}<direction><direction-type><metronome><beat-unit>half</beat-unit><beat-unit-dot/><per-minute>60</per-minute></metronome></direction-type></direction>${note('C', 4, 16)}</measure>`,
        );
        expect(parseMusicXmlString(dotted).defaultBpm).toBe(180);
    });

    it('pads underfull non-pickup measures to the active time signature', () => {
        // One quarter in 4/4 → pad to 1920 ticks so later bars stay on the grid.
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 4)}</measure><measure number="2">${note('E', 4, 16)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.measures.map((m) => m.dTicks)).toEqual([1920, 1920]);
        expect(score.measures[1]?.tick).toBe(1920);
        expect(score.warnings).toContain('measure_underfull');
    });

    it('extends open ties across underfull padding', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                ${note('C', 4, 4, '<tie type="start"/>')}
                ${note('D', 4, 4)}
                ${note('E', 4, 4)}
            </measure>
            <measure number="2">${note('C', 4, 4, '<tie type="stop"/>')}${note('G', 4, 12)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        // Content was 3 quarters; pad adds 480. Open C4 tie absorbs the pad, then
        // the stop adds one more quarter → 480+480+480 = 1440 notated. A tie chain
        // is gated once, when it closes.
        expect(score.notes.find((n) => n.p === 60)).toMatchObject({ t: 0, d: plain(1440) });
        expect(score.measures[1]?.tick).toBe(1920);
    });

    it('extends secondary-part open ties when the lead timeline is padded', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 5, 4)}${note('D', 5, 4)}${note('E', 5, 4)}</measure>
             <measure number="2">${note('G', 5, 16)}</measure>`,
            `<part id="P2"><measure number="1">${ATTRS_44}${note('C', 3, 8, '<tie type="start"/>')}</measure>
             <measure number="2">${note('C', 3, 4, '<tie type="stop"/>')}${note('G', 2, 12)}</measure></part>`,
        );
        const score = parseMusicXmlString(xml);
        // Lead m1 underfull (1440→1920). LH half (960) pads by 960 to the
        // timeline, then the stop adds one quarter → 960+960+480 = 2400.
        expect(score.notes.find((n) => n.p === 48 && n.h === 1)).toMatchObject({ t: 0, d: plain(2400) });
        expect(score.measures[0]?.dTicks).toBe(1920);
    });

    it('keeps pickup (measure 0 / implicit) content length', () => {
        const xml = wrap(
            `<measure number="0" implicit="yes">${ATTRS_44}${note('C', 4, 4)}</measure><measure number="1">${note('E', 4, 16)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.measures[0]).toMatchObject({ n: 0, dTicks: 480 });
        expect(score.measures[1]?.tick).toBe(480);
        expect(score.warnings).not.toContain('measure_underfull');
    });

    it('converts dotted-quarter and eighth beat units too', () => {
        const mark = (unit: string, dots: number, perMinute: number) =>
            wrap(
                `<measure number="1">${ATTRS_44}<direction><direction-type><metronome><beat-unit>${unit}</beat-unit>${'<beat-unit-dot/>'.repeat(dots)}<per-minute>${perMinute}</per-minute></metronome></direction-type></direction>${note('C', 4, 16)}</measure>`,
            );
        expect(parseMusicXmlString(mark('quarter', 1, 60)).defaultBpm).toBe(90); // dotted-quarter = 60 (6/8 feel)
        expect(parseMusicXmlString(mark('eighth', 0, 120)).defaultBpm).toBe(60); // eighth = 120
    });

    it('maps a second single-staff part to the left hand', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 5, 16)}</measure>`,
            `<part id="P2"><measure number="1">${ATTRS_44}${note('C', 2, 16)}</measure></part>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.notes).toEqual([
            { t: 0, d: plain(1920), p: 72, h: 0 },
            { t: 0, d: plain(1920), p: 36, h: 1 },
        ]);
        expect(score.warnings).not.toContain('single_staff_all_rh');
    });

    it('prefers a later Piano grand staff over sparse Voice dummy parts', () => {
        // Audiveris often emits Voice/Voice before Piano; document order must not win.
        const voiceMeasure = (id: string, step: string, octave: number) =>
            `<part id="${id}"><measure number="1">${ATTRS_44}${note(step, octave, 16)}</measure>
             <measure number="2">${ATTRS_44}<note><rest/><duration>16</duration><voice>1</voice></note></measure></part>`;
        const pianoAttrs = `<attributes><divisions>4</divisions><staves>2</staves><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`;
        const xml = `<?xml version="1.0"?>
          <score-partwise version="4.0">
            <part-list>
              <score-part id="P1"><part-name>Voice</part-name></score-part>
              <score-part id="P2"><part-name>Voice</part-name></score-part>
              <score-part id="P3"><part-name>Piano</part-name></score-part>
            </part-list>
            ${voiceMeasure('P1', 'G', 4)}
            ${voiceMeasure('P2', 'E', 4)}
            <part id="P3">
              <measure number="1">${pianoAttrs}
                ${note('C', 5, 8, '<staff>1</staff>')}
                ${note('E', 5, 8, '<staff>1</staff>')}
                ${note('C', 3, 16, '<staff>2</staff>')}
              </measure>
              <measure number="2">${pianoAttrs}
                ${note('D', 5, 16, '<staff>1</staff>')}
                ${note('G', 2, 16, '<staff>2</staff>')}
              </measure>
            </part>
          </score-partwise>`;
        const score = parseMusicXmlString(xml);
        expect(score.warnings).toContain('multi_part_collapsed');
        expect(score.notes.map((n) => n.p).sort((a, b) => a - b)).toEqual([43, 48, 72, 74, 76]);
        expect(score.notes.some((n) => n.h === 1)).toBe(true);
        // Voice pitches (G4=67, E4=64) must not appear.
        expect(score.notes.every((n) => n.p !== 67 && n.p !== 64)).toBe(true);
        expect(score.measures).toHaveLength(2);
    });

    it('keeps Piano alone when a denser vocal line is listed first (art song)', () => {
        const xml = `<?xml version="1.0"?>
          <score-partwise version="4.0">
            <part-list>
              <score-part id="P1"><part-name>Voice</part-name></score-part>
              <score-part id="P2"><part-name>Piano</part-name></score-part>
            </part-list>
            <part id="P1"><measure number="1">${ATTRS_44}
              ${note('A', 4, 4)}${note('B', 4, 4)}${note('C', 5, 4)}${note('D', 5, 4)}
            </measure></part>
            <part id="P2"><measure number="1">
              <attributes><divisions>4</divisions><staves>2</staves>
                <time><beats>4</beats><beat-type>4</beat-type></time>
              </attributes>
              ${note('C', 4, 16, '<staff>1</staff>')}
              <backup><duration>16</duration></backup>
              ${note('C', 3, 16, '<staff>2</staff>')}
            </measure></part>
          </score-partwise>`;
        const score = parseMusicXmlString(xml);
        expect(score.warnings).toContain('multi_part_collapsed');
        expect(score.notes).toEqual([
            { t: 0, d: plain(1920), p: 60, h: 0 },
            { t: 0, d: plain(1920), p: 48, h: 1 },
        ]);
    });

    it('flags a lone single-staff part as all right hand', () => {
        const xml = `<?xml version="1.0"?><score-partwise>
            <part-list><score-part id="P1"/></part-list>
            <part id="P1"><measure number="1">${ATTRS_44}${note('C', 4, 16)}</measure></part>
        </score-partwise>`;
        expect(parseMusicXmlString(xml).warnings).toContain('single_staff_all_rh');
    });

    it('applies alter to pitches', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <note><pitch><step>F</step><octave>4</octave><alter>1</alter></pitch><duration>16</duration><voice>1</voice></note>
            </measure>`,
        );
        expect(parseMusicXmlString(xml).notes).toEqual([{ t: 0, d: plain(1920), p: 66, h: 0 }]);
    });

    it('plays grace notes as crushed attacks stealing time before their principal', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <note><rest/><duration>4</duration><voice>1</voice></note>
                <note><grace/><pitch><step>D</step><octave>4</octave></pitch><voice>1</voice></note>
                <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
                <note><rest/><duration>8</duration><voice>1</voice></note>
            </measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.notes).toEqual([
            { t: 370, d: 110, p: 62, h: 0, v: 0.6 }, // acciaccatura — never gated
            { t: 480, d: plain(480), p: 64, h: 0 },
        ]);
        expect(score.warnings).not.toContain('grace_notes_skipped');
    });

    it('shapes velocities from printed dynamics', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <direction><direction-type><dynamics><p/></dynamics></direction-type></direction>
                ${note('C', 4, 4)}
                <direction><direction-type><dynamics><f/></dynamics></direction-type></direction>
                ${note('D', 4, 4)}
                <note><rest/><duration>8</duration><voice>1</voice></note>
            </measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.notes).toEqual([
            { t: 0, d: plain(480), p: 60, h: 0, v: 0.46 },
            { t: 480, d: plain(480), p: 62, h: 0, v: 0.82 },
        ]);
    });

    it('sforzando punches a single attack — shared by its whole chord', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <direction><direction-type><dynamics><mf/></dynamics></direction-type></direction>
                ${note('C', 4, 4)}
                <direction><direction-type><dynamics><sfz/></dynamics></direction-type></direction>
                <note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
                <note><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>
                ${note('F', 4, 8)}
            </measure>`,
        );
        const velocities = parseMusicXmlString(xml).notes.map((n) => n.v);
        expect(velocities).toEqual([0.7, 0.9, 0.9, 0.7]); // mf, sfz chord (both), back to mf
    });

    it('merges a tie whose stop was renumbered into another voice (system break)', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <note><pitch><step>C</step><octave>5</octave></pitch><duration>16</duration><voice>1</voice><tie type="start"/></note>
            </measure>
            <measure number="2">
                <note><pitch><step>C</step><octave>5</octave></pitch><duration>16</duration><voice>3</voice><tie type="stop"/></note>
            </measure>`,
        );
        expect(parseMusicXmlString(xml).notes).toEqual([{ t: 0, d: plain(3840), p: 72, h: 0 }]);
    });

    it('refuses to merge a "tie" whose halves are not rhythmically adjacent', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}
                <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><tie type="start"/></note>
                <note><rest/><duration>8</duration><voice>1</voice></note>
            </measure>
            <measure number="2">
                <note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration><voice>2</voice><tie type="stop"/></note>
                <note><rest/><duration>8</duration><voice>2</voice></note>
            </measure>`,
        );
        // The open half ends at 960 but the "stop" starts at 1920 — two notes.
        expect(parseMusicXmlString(xml).notes).toEqual([
            { t: 0, d: plain(960), p: 72, h: 0 },
            { t: 1920, d: plain(960), p: 72, h: 0 },
        ]);
    });

    it('warns on repeat barlines but keeps a linear timeline', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 16)}<barline location="right"><repeat direction="backward"/></barline></measure>
             <measure number="2">${note('D', 4, 16)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.warnings).toContain('repeats_ignored');
        expect(score.measures.map((m) => m.tick)).toEqual([0, 1920]);
    });

    it('gives an empty measure a full bar of the active signature', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 16)}</measure><measure number="2"></measure><measure number="3">${note('E', 4, 16)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.measures.map((m) => m.tick)).toEqual([0, 1920, 3840]);
    });

    it('offsets everything by tickOffset (movement concatenation)', () => {
        const xml = wrap(`<measure number="1">${ATTRS_44}${note('C', 4, 16)}</measure>`);
        const score = parseMusicXmlString(xml, 10000);
        expect(score.notes[0]?.t).toBe(10000);
        expect(score.measures[0]?.tick).toBe(10000);
        expect(score.totalTicks).toBe(11920);
    });

    it('numbers unnumbered measures sequentially', () => {
        const xml = wrap(`<measure>${ATTRS_44}${note('C', 4, 16)}</measure><measure>${note('D', 4, 16)}</measure>`);
        expect(parseMusicXmlString(xml).measures.map((m) => m.n)).toEqual([1, 2]);
    });
});

describe('voices sharing a key', () => {
    const bar = (music: string, divisions = 1) =>
        `<measure number="1"><attributes><divisions>${divisions}</divisions>
            <time><beats>2</beats><beat-type>4</beat-type></time></attributes>${music}</measure>`;
    const tone = (voice: number, dur: number, { step = 'C', staff = 1, tie = '', mark = '' } = {}) =>
        `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>${dur}</duration>${tie}
            <voice>${voice}</voice><staff>${staff}</staff>
            ${mark && `<notations><articulations><${mark}/></articulations></notations>`}</note>`;
    const repeat = (music: string) =>
        `<barline location="left"><repeat direction="forward"/></barline>${music}
         <barline location="right"><repeat direction="backward"/></barline>`;
    const backup = '<backup><duration>2</duration></backup>';
    const rest = '<note><rest/><duration>1</duration><voice>2</voice><staff>1</staff></note>';
    const half = tone(1, 2);
    const quarter = tone(2, 1) + rest;
    const accentedQuarter = tone(2, 1, { mark: 'accent' }) + rest;
    const quiet = '<direction><direction-type><dynamics><pp/></dynamics></direction-type></direction>';
    const long = { t: 0, p: 60, h: 0, d: 864 };
    const short = { ...long, d: 432 };

    it.each([
        ['plays one C4 for the longer duration', half, quarter, long],
        ['also works with the short voice first', quarter, half, long],
        ['combines equal lengths', half, tone(2, 2), long],
        [
            'compares sounding lengths after gating',
            tone(1, 2, { mark: 'staccatissimo' }),
            quarter,
            { ...short, v: 0.8 },
        ],
        ['sustains the louder short voice for the full half note gate', half, accentedQuarter, { ...long, v: 0.9 }],
        ['respects two explicit velocities below the default', quiet + accentedQuarter, half, { ...long, v: 0.49 }],
    ] as const)('%s', (_, first, second, expected) => {
        const score = parseMusicXmlString(wrap(bar(first + backup + second)));
        expect(score.notes).toStrictEqual([expected]);
        expect(buildScoreData(score, null).notes).toStrictEqual([expected]);
    });

    it('keeps both written voices and plays one attack on each visit', () => {
        const score = parseMusicXmlString(wrap(bar(repeat(half + backup + quarter))));
        expect(score.measureTies?.[0]?.atoms.map((a) => [a.voice, a.dur])).toEqual([
            ['1', 960],
            ['2', 480],
        ]);
        expect(score.notes).toStrictEqual([long]);
        expect(buildScoreData(score, null).notes).toStrictEqual([long, { ...long, t: 960 }]);
    });

    const grace = '<note><grace/><pitch><step>C</step><octave>4</octave></pitch><voice>2</voice></note>';
    const stagger = tone(1, 960) + '<backup><duration>959</duration></backup>' + tone(2, 480);
    const start = tone(1, 2, { tie: '<tie type="start"/>' });
    const stop = tone(1, 2, { tie: '<tie type="stop"/>' });

    it.each([
        ['opposite hands', wrap(bar(half + backup + tone(2, 1, { staff: 2 }) + rest)), [long, { ...short, h: 1 }]],
        ['two parts', wrap(bar(half), `<part id="P2">${bar(quarter)}</part>`), [long, { ...short, h: 1 }]],
        ['distinct pitches', wrap(bar(half + backup + tone(2, 1, { step: 'D' }) + rest)), [long, { ...short, p: 62 }]],
        ['a one-tick offset', wrap(bar(stagger, 480)), [long, { ...short, t: 1 }]],
        ['a grace at tick zero', wrap(bar(half + backup + grace + quarter)), [long, { ...long, d: 110, v: 0.6 }]],
        ['a duplicate voice', wrap(bar(half + backup + tone(1, 1))), [long, short]],
        ['a duplicate after two voices', wrap(bar(half + backup + quarter + backup + half)), [long, short, long]],
        ['an unmatched tie stop', wrap(bar(stop + backup + quarter)), [long, short]],
        [
            'a tie across bars',
            wrap(bar(start + backup + quarter) + `<measure number="2">${stop}</measure>`),
            [{ ...long, d: 1728 }, short],
        ],
    ] as const)('keeps separate attacks for %s', (_, xml, expected) => {
        const score = parseMusicXmlString(xml);
        expect(score.notes).toStrictEqual(expected);
        expect(buildScoreData(score, null).notes).toStrictEqual(expected);
    });

    it('protects the whole group even on a pass where the sound tie is inactive', () => {
        const tied = tone(3, 2, { tie: '<tie type="start" time-only="1"/>' });
        const score = parseMusicXmlString(wrap(bar(repeat(half + backup + quarter + backup + tied))));
        const attacks = [long, short, long];
        expect(score.notes).toStrictEqual(attacks);
        expect(buildScoreData(score, null).notes).toStrictEqual([
            ...attacks,
            ...attacks.map((n) => ({ ...n, t: 960 })),
        ]);
    });

    const perform = (second: Partial<TieAtom>) => {
        const score = parseMusicXmlString(wrap(bar(half + backup + quarter)));
        const [firstAtom, secondAtom] = score.measureTies![0]!.atoms;
        return emitTiedNotes(
            [{ atoms: [firstAtom!, { ...secondAtom!, ...second }], pads: [] }],
            [{ src: 0, destTick: 0, dTicks: 960, seamBefore: false, pass: 1 }],
            0,
        );
    };

    it('compares a quiet voice with the default velocity', () => {
        expect(perform({ v: 0.46 })).toStrictEqual([{ ...long, v: 0.75 }]);
    });

    it('checks part, staff and hand independently in performed order', () => {
        expect(perform({ part: '1' })).toStrictEqual([long, short]);
        expect(perform({ staff: 2 })).toStrictEqual([long, short]);
        expect(perform({ h: 1 })).toStrictEqual([long, { ...short, h: 1 }]);
    });
});

describe('ties written out of time order', () => {
    const START = '<tie type="start"/>';
    const STOP = '<tie type="stop"/>';
    const attributes = `<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`;
    const d4 = (voice: number, tie = '', dur = 1): string =>
        `<note><pitch><step>D</step><octave>4</octave></pitch><duration>${dur}</duration>${tie}<voice>${voice}</voice><staff>1</staff></note>`;
    const rest = (voice: number, dur: number): string =>
        `<note><rest/><duration>${dur}</duration><voice>${voice}</voice><staff>1</staff></note>`;
    const repeated = (music: string): string =>
        `<barline location="left"><repeat direction="forward"/></barline>${music}
         <barline location="right"><repeat direction="backward"/></barline>`;
    const bar = (voices: readonly string[]): string => voices.join('<backup><duration>4</duration></backup>');
    const attack = (t: number, notated: number) => ({ t, d: plain(notated), p: 62, h: 0 });

    const source = d4(1, START) + rest(1, 2) + d4(1);
    const continuation = rest(2, 1) + d4(2, STOP) + rest(2, 2);

    it.each([
        ['continues a tie into another voice', source, continuation, [attack(0, 960), attack(1440, 480)]],
        [
            'closes a tie that its own voice strikes over as another voice stops it',
            d4(1, START) + d4(1) + rest(1, 2),
            continuation,
            [attack(0, 480), attack(480, 480), attack(480, 480)],
        ],
        [
            'keeps a tie for its own voice to stop after a gap',
            d4(1, START) + rest(1, 1) + d4(1, STOP) + rest(1, 1),
            continuation,
            [attack(0, 960), attack(480, 480)],
        ],
    ] as const)('%s in either voice order, on every pass', (_, first, second, expected) => {
        for (const voices of [
            [first, second],
            [second, first],
        ]) {
            const once = parseMusicXmlString(wrap(`<measure number="1">${attributes}${bar(voices)}</measure>`));
            expect(once.notes).toStrictEqual(expected);
            expect(once.openTiesAtEnd).toBe(0);
            expect(buildScoreData(once, null).notes).toStrictEqual(expected);

            const twice = parseMusicXmlString(
                wrap(`<measure number="1">${attributes}${repeated(bar(voices))}</measure>`),
            );
            expect(buildScoreData(twice, null).notes).toStrictEqual([
                ...expected,
                ...expected.map((n) => ({ ...n, t: n.t + 1920 })),
            ]);
        }
    });

    it('keeps the printed order of the bar', () => {
        const score = parseMusicXmlString(
            wrap(`<measure number="1">${attributes}${bar([continuation, source])}</measure>`),
        );
        expect(score.measureTies?.[0]?.atoms.map((a) => [a.voice, a.rel])).toEqual([
            ['2', 480],
            ['1', 0],
            ['1', 1440],
        ]);
    });

    it.each([
        ['starts', d4(3, START) + rest(3, 3), 2],
        ['stops', rest(3, 1) + d4(3, STOP) + rest(3, 2), 1],
    ] as const)('leaves competing %s in document order', (_, rival, open) => {
        const score = parseMusicXmlString(
            wrap(`<measure number="1">${attributes}${bar([continuation, rival, source])}</measure>`),
        );
        expect(score.notes.filter((n) => n.t < 1440)).toHaveLength(3);
        expect(score.openTiesAtEnd).toBe(open);
    });

    it('fits grace notes after the latest note of its voice, however the bar is written', () => {
        const voice1 = (step: string, duration: number): string => note(step, 4, duration);
        const early = voice1('E', 1) + '<forward><duration>15</duration></forward>';
        const late = '<forward><duration>15</duration></forward>' + voice1('F', 1);
        const grace = '<note><grace/><pitch><step>B</step><octave>4</octave></pitch><voice>1</voice></note>';
        const graceOf = (halves: readonly string[]) =>
            parseMusicXmlString(
                wrap(
                    `<measure number="1">${ATTRS_44}${halves.join('<backup><duration>16</duration></backup>')}</measure>
                     <measure number="2">${grace}${grace}${voice1('C', 16)}</measure>`,
                ),
            ).notes.find((n) => n.p === 71);
        expect(graceOf([late, early])).toStrictEqual(graceOf([early, late]));
        expect(graceOf([late, early])).toMatchObject({ t: 1840, d: 40 });
    });
});

/**
 * Dynamics. `divisions=4`, so a duration unit is a 16th (120 ticks) and a bar
 * of 4/4 is 1920. Staff 1 is the right hand (h=0), staff 2 the left (h=1).
 */
describe('dynamics resolution', () => {
    const GRAND = `<attributes><divisions>4</divisions><staves>2</staves><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`;

    const dyn = (mark: string, staff?: number): string =>
        `<direction><direction-type><dynamics><${mark}/></dynamics></direction-type>${staff ? `<staff>${staff}</staff>` : ''}</direction>`;

    const sn = (step: string, octave: number, duration: number, staff: number, extra = ''): string =>
        `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>${staff}</voice><staff>${staff}</staff>${extra}</note>`;

    /** Four quarters in the right hand, then a whole note in the left. */
    const twoHandBar = (lead = '', afterBackup = ''): string =>
        `<measure>${lead}${sn('C', 5, 4, 1)}${sn('D', 5, 4, 1)}${sn('E', 5, 4, 1)}${sn('F', 5, 4, 1)}` +
        `<backup><duration>16</duration></backup>${afterBackup}${sn('C', 3, 16, 2)}</measure>`;

    const at = (score: ReturnType<typeof parseMusicXmlString>, hand: 0 | 1, tick: number) =>
        score.notes.filter((n) => n.h === hand && n.t >= tick && n.t < tick + 1920).map((n) => n.v);

    it('does not let the lower staff dynamic govern the next bar of the upper staff', () => {
        // The headline regression: MusicXML writes [staff 1] <backup> [staff 2],
        // so the left hand's mark used to be the last one seen in the bar and
        // silently became the right hand's dynamic from the next bar onward.
        const xml = wrap(twoHandBar(`${GRAND}${dyn('f', 1)}`, dyn('p', 2)) + twoHandBar() + twoHandBar());
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 0)).toEqual([0.82, 0.82, 0.82, 0.82]);
        expect(at(score, 1, 0)).toEqual([0.46]);
        // Bars 2 and 3 carry no marks at all — both hands must hold their own.
        expect(at(score, 0, 1920)).toEqual([0.82, 0.82, 0.82, 0.82]);
        expect(at(score, 1, 1920)).toEqual([0.46]);
        expect(at(score, 0, 3840)).toEqual([0.82, 0.82, 0.82, 0.82]);
        expect(at(score, 1, 3840)).toEqual([0.46]);
    });

    it('applies an unattributed dynamic to both hands', () => {
        const xml = wrap(twoHandBar(`${GRAND}${dyn('ff')}`) + twoHandBar());
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 1920)).toEqual([0.92, 0.92, 0.92, 0.92]);
        expect(at(score, 1, 1920)).toEqual([0.92]);
    });

    it('still reaches the left hand when the writer only ever marks staff 1', () => {
        // Audiveris often attributes every dynamic to the upper staff. That is
        // indistinguishable from a score with one dynamic line, so broadcast —
        // scoping strictly per staff would leave the left hand with nothing.
        const xml = wrap(
            twoHandBar(`${GRAND}${dyn('pp', 1)}`) +
                twoHandBar(dyn('f', 1)) +
                twoHandBar(dyn('p', 1)) +
                twoHandBar(dyn('ff', 1)),
        );
        const score = parseMusicXmlString(xml);
        expect(at(score, 1, 0)).toEqual([0.34]);
        expect(at(score, 1, 1920)).toEqual([0.82]);
        expect(at(score, 1, 5760)).toEqual([0.92]);
        expect(score.warnings).toContain('dynamics_not_staff_split');
    });

    it('does not warn about staff splitting when the writer does distinguish hands', () => {
        const xml = wrap(twoHandBar(`${GRAND}${dyn('f', 1)}`, dyn('p', 2)) + twoHandBar());
        expect(parseMusicXmlString(xml).warnings).not.toContain('dynamics_not_staff_split');
    });

    it('keeps an established left-hand dynamic when a later mark names only staff 1', () => {
        // Independence is sticky: a lone staff-1 ff in bar 3 must not silently
        // overwrite the p the left hand was given in bar 1.
        const xml = wrap(twoHandBar(`${GRAND}${dyn('f', 1)}`, dyn('p', 2)) + twoHandBar() + twoHandBar(dyn('ff', 1)));
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 3840)).toEqual([0.92, 0.92, 0.92, 0.92]);
        expect(at(score, 1, 3840)).toEqual([0.46]);
    });

    it('re-unifies both hands on an unattributed dynamic after a split', () => {
        // In a file that attributes when it means to, a mark with no staff is a
        // whole-texture marking and overrides the separation.
        const xml = wrap(twoHandBar(`${GRAND}${dyn('f', 1)}`, dyn('p', 2)) + twoHandBar(dyn('pp')) + twoHandBar());
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 3840)).toEqual([0.34, 0.34, 0.34, 0.34]);
        expect(at(score, 1, 3840)).toEqual([0.34]);
    });

    it('treats cross-staff marks a sixteenth apart as one gesture', () => {
        // The staff-2 mark sits after a backup of 15 units, i.e. 120 ticks into
        // the bar — engraved on the same beat, quantized apart.
        const xml = wrap(
            `<measure>${GRAND}${dyn('f', 1)}${sn('C', 5, 4, 1)}${sn('D', 5, 4, 1)}${sn('E', 5, 4, 1)}${sn('F', 5, 4, 1)}` +
                `<backup><duration>15</duration></backup>${dyn('p', 2)}${sn('C', 3, 12, 2)}</measure>` +
                twoHandBar(),
        );
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 1920)).toEqual([0.82, 0.82, 0.82, 0.82]);
        expect(at(score, 1, 1920)).toEqual([0.46]);
    });

    it('lands an sf-family accent on the staff it names, not the next note in document order', () => {
        // The sfz is attributed to staff 1 but written after the backup, so in
        // document order the next note is a LEFT-hand one. It belongs to the
        // right hand's whole note, which is engraved under it.
        const xml = wrap(
            `<measure>${GRAND}${dyn('p', 1)}${sn('C', 5, 16, 1)}` +
                `<backup><duration>16</duration></backup>${dyn('p', 2)}${dyn('sfz', 1)}` +
                `${sn('C', 3, 4, 2)}${sn('D', 3, 4, 2)}${sn('E', 3, 4, 2)}${sn('F', 3, 4, 2)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 0)).toEqual([0.66]);
        expect(at(score, 1, 0)).toEqual([0.46, 0.46, 0.46, 0.46]);
    });

    it('punches every note of a chord an sfz falls on', () => {
        const xml = wrap(
            `<measure>${GRAND}${dyn('p', 1)}${dyn('sfz', 1)}${sn('C', 5, 8, 1)}` +
                `<note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><staff>1</staff></note>` +
                `<note><chord/><pitch><step>G</step><octave>5</octave></pitch><duration>8</duration><voice>1</voice><staff>1</staff></note>` +
                `${sn('A', 5, 8, 1)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(at(score, 0, 0)).toEqual([0.66, 0.66, 0.66, 0.46]);
    });

    it('leaves velocity unset when the score prints no dynamics at all', () => {
        const score = parseMusicXmlString(wrap(twoHandBar(GRAND)));
        expect(score.notes.every((n) => n.v === undefined)).toBe(true);
    });

    describe('hairpins', () => {
        const wedge = (type: string, staff?: number, num = 1): string =>
            `<direction><direction-type><wedge type="${type}" number="${num}"/></direction-type>${staff ? `<staff>${staff}</staff>` : ''}</direction>`;

        const words = (text: string, staff?: number): string =>
            `<direction><direction-type><words>${text}</words></direction-type>${staff ? `<staff>${staff}</staff>` : ''}</direction>`;

        /** One 4/4 bar of four right-hand quarters, with hooks before/after. */
        const rhBar = (lead = '', tail = ''): string =>
            `<measure>${lead}${sn('C', 5, 4, 1)}${sn('D', 5, 4, 1)}${sn('E', 5, 4, 1)}${sn('F', 5, 4, 1)}${tail}</measure>`;

        const rh = (score: ReturnType<typeof parseMusicXmlString>) =>
            score.notes.filter((n) => n.h === 0).map((n) => n.v);

        it('interpolates between the dynamic before and the one after', () => {
            const xml = wrap(rhBar(`${GRAND}${dyn('p')}${wedge('crescendo')}`, wedge('stop')) + rhBar(dyn('f')));
            const got = rh(parseMusicXmlString(xml));
            expect(got[0]).toBe(0.46); // p, at the wedge start
            expect(got[4]).toBe(0.82); // f, at the wedge end
            // Everything between rises, strictly.
            const middle = got.slice(0, 5) as number[];
            for (let i = 1; i < middle.length; i++) {
                expect(middle[i]!).toBeGreaterThan(middle[i - 1]!);
            }
        });

        it('reads a textual cresc. as a hairpin', () => {
            const xml = wrap(rhBar(`${GRAND}${dyn('p')}${words('cresc.')}`) + rhBar(dyn('f')));
            const got = rh(parseMusicXmlString(xml)) as number[];
            expect(got[0]).toBe(0.46);
            expect(got[1]!).toBeGreaterThan(0.46);
            expect(got[1]!).toBeLessThan(0.82);
        });

        it('reads dim. and decresc. as diminuendos', () => {
            for (const text of ['dim.', 'decresc.', 'morendo']) {
                const xml = wrap(rhBar(`${GRAND}${dyn('f')}${words(text)}`) + rhBar(dyn('pp')));
                const got = rh(parseMusicXmlString(xml)) as number[];
                expect(got[1]!).toBeLessThan(0.82);
            }
        });

        it('is not fooled by ordinary words that merely start similarly', () => {
            const xml = wrap(rhBar(`${GRAND}${dyn('p')}${words('dolce')}`) + rhBar());
            expect(rh(parseMusicXmlString(xml)).every((v) => v === 0.46)).toBe(true);
        });

        it('holds its arrival when no dynamic is printed after the hairpin', () => {
            // Without materialising the target, the note after the wedge would
            // snap back to where the crescendo started.
            const xml = wrap(rhBar(`${GRAND}${dyn('p')}${wedge('crescendo')}`, wedge('stop')) + rhBar());
            const got = rh(parseMusicXmlString(xml)) as number[];
            const arrival = got[4]!;
            expect(arrival).toBeGreaterThan(0.46);
            expect(got.slice(4).every((v) => v === arrival)).toBe(true);
        });

        it('treats a dynamic inside a hairpin as a waypoint', () => {
            const xml = wrap(
                rhBar(`${GRAND}${dyn('p')}${wedge('crescendo')}`) + rhBar(dyn('mf'), wedge('stop')) + rhBar(dyn('f')),
            );
            const got = rh(parseMusicXmlString(xml)) as number[];
            expect(got[0]).toBe(0.46);
            expect(got[4]).toBe(0.7); // mf lands exactly, mid-hairpin
            expect(got[8]).toBe(0.82); // f at the end
            expect(got[2]!).toBeGreaterThan(0.46);
            expect(got[2]!).toBeLessThan(0.7);
        });

        it('does not let a diminuendo fade below ppp', () => {
            const xml = wrap(rhBar(`${GRAND}${dyn('pp')}${wedge('diminuendo')}`, wedge('stop')) + rhBar());
            const got = rh(parseMusicXmlString(xml)) as number[];
            expect(Math.min(...got)).toBeGreaterThanOrEqual(0.26);
        });

        it('gives an unclosed hairpin a musical length rather than the whole piece', () => {
            const bars = Array.from({ length: 20 }, (_, i) =>
                rhBar(i === 0 ? `${GRAND}${dyn('p')}${wedge('crescendo')}` : ''),
            ).join('');
            const got = rh(parseMusicXmlString(wrap(bars))) as number[];
            // Eight bars of four quarters = 32 notes; past that it must be level.
            const tail = got.slice(34);
            expect(new Set(tail).size).toBe(1);
        });

        it('keeps hairpins on the hand they were printed under', () => {
            const xml = wrap(
                twoHandBar(`${GRAND}${dyn('p', 1)}${wedge('crescendo', 1)}`, dyn('p', 2)) +
                    twoHandBar(dyn('f', 1), '') +
                    twoHandBar(),
            );
            const score = parseMusicXmlString(xml);
            // Right hand swells into the f; left hand stays put at p throughout.
            expect(at(score, 0, 1920)).toEqual([0.82, 0.82, 0.82, 0.82]);
            expect(at(score, 1, 0)).toEqual([0.46]);
            expect(at(score, 1, 1920)).toEqual([0.46]);
        });
    });
});

/** Articulation. `divisions=4`, so a quarter is 4 units = 480 ticks. */
describe('articulation', () => {
    const arts = (...marks: string[]): string =>
        `<notations><articulations>${marks.map((m) => `<${m}/>`).join('')}</articulations></notations>`;

    const slur = (type: string): string => `<notations><slur type="${type}" number="1"/></notations>`;

    const oneBar = (notes: string): string => wrap(`<measure number="1">${ATTRS_44}${notes}</measure>`);

    const durs = (xml: string) => parseMusicXmlString(xml).notes.map((n) => n.d);
    const vels = (xml: string) => parseMusicXmlString(xml).notes.map((n) => n.v);

    it('shortens a staccato note without moving anything', () => {
        const score = parseMusicXmlString(
            oneBar(`${note('C', 4, 4, arts('staccato'))}${note('D', 4, 4)}${note('E', 4, 8)}`),
        );
        expect(score.notes.map((n) => n.d)).toEqual([240, plain(480), plain(960)]);
        // The onsets are untouched — gating changes length, never placement.
        expect(score.notes.map((n) => n.t)).toEqual([0, 480, 960]);
    });

    it('applies one gate per marking, never a product', () => {
        const xml = oneBar(
            `${note('C', 4, 4, arts('staccatissimo'))}` +
                `${note('D', 4, 4, arts('staccato'))}` +
                `${note('E', 4, 4, arts('tenuto'))}` +
                `${note('F', 4, 4)}`,
        );
        expect(durs(xml)).toEqual([120, 240, 480, 432]);
    });

    it('treats dots under a slur as portato, not staccato', () => {
        // staccato x slur would be 0.5 x 1.0 or 0.5 — both wrong. Portato is its own row.
        const xml = oneBar(
            `<note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice>` +
                `<notations><articulations><staccato/></articulations><slur type="start" number="1"/></notations></note>` +
                `<note><pitch><step>D</step><octave>4</octave></pitch><duration>12</duration><voice>1</voice>` +
                `<notations><slur type="stop" number="1"/></notations></note>`,
        );
        expect(durs(xml)[0]).toBe(336); // 480 * 0.7
    });

    it('does not shorten notes under a slur, but releases the one that ends it', () => {
        const xml = oneBar(
            `${note('C', 4, 4, slur('start'))}${note('D', 4, 4)}${note('E', 4, 4, slur('stop'))}${note('F', 4, 4)}`,
        );
        expect(durs(xml)).toEqual([480, 480, plain(480), plain(480)]);
    });

    it('carries a slur across a barline', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 8, slur('start'))}${note('D', 4, 8)}</measure>` +
                `<measure number="2">${note('E', 4, 8)}${note('F', 4, 8, slur('stop'))}</measure>`,
        );
        expect(durs(xml)).toEqual([960, 960, 960, plain(960)]);
    });

    it('raises velocity for accents without shortening them', () => {
        const xml = oneBar(
            `<direction><direction-type><dynamics><p/></dynamics></direction-type></direction>` +
                `${note('C', 4, 4, arts('accent'))}${note('D', 4, 4, arts('strong-accent'))}${note('E', 4, 8)}`,
        );
        expect(vels(xml)).toEqual([0.61, 0.71, 0.46]);
        expect(durs(xml)).toEqual([plain(480), plain(480), plain(960)]);
    });

    it('takes the larger of a printed accent and an sf direction, not the sum', () => {
        // p + sfz(0.2) and p + accent(0.15) stacked would reach 0.81, well past f.
        const xml = oneBar(
            `<direction><direction-type><dynamics><p/></dynamics></direction-type></direction>` +
                `<direction><direction-type><dynamics><sfz/></dynamics></direction-type></direction>` +
                `${note('C', 4, 4, arts('accent'))}${note('D', 4, 12)}`,
        );
        expect(vels(xml)).toEqual([0.66, 0.46]);
    });

    it('keeps a staccato note audible however short the value', () => {
        const xml = oneBar(`${note('C', 4, 1, arts('staccatissimo'))}${note('D', 4, 15)}`);
        expect(durs(xml)[0]).toBeGreaterThanOrEqual(60);
    });

    it('gives chord members the marking of the note they hang off', () => {
        const xml = oneBar(
            `${note('C', 4, 4, arts('staccato'))}` +
                `<note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>` +
                `<note><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note>` +
                `${note('B', 4, 12)}`,
        );
        expect(durs(xml)).toEqual([240, 240, 240, plain(1440)]);
    });

    describe('chord articulation', () => {
        const attrs =
            '<attributes><divisions>4</divisions><time><beats>2</beats><beat-type>4</beat-type></time></attributes>';
        const play = (...bars: string[]) => {
            const xml = bars
                .map((bar, i) => `<measure number="${i + 1}">${i === 0 ? attrs : ''}${bar}</measure>`)
                .join('');
            const score = parseMusicXmlString(wrap(xml));
            expect(score.totalTicks).toBe(960 * bars.length);
            return score.notes;
        };

        type Tone = readonly [step: string, extra?: string];
        const chord = (...tones: Tone[]) =>
            tones
                .map(([step, extra], i) => {
                    const tone = note(step, 4, 8, extra);
                    return i === 0 ? tone : tone.replace('<note>', '<note><chord/>');
                })
                .join('');

        const c: Tone = ['C', arts('staccato')];
        const e: Tone = ['E', arts('tenuto')];

        it.each(['C', 'E'])('keeps distinct lengths with %s first', (lead) => {
            expect(play(lead === 'C' ? chord(c, e) : chord(e, c))).toEqual([
                { t: 0, p: 60, h: 0, d: 480, v: 0.78 },
                { t: 0, p: 64, h: 0, d: 960, v: 0.78 },
            ]);
        });

        it.each(['CEG', 'EGC', 'GCE'])('keeps the unmarked length and the accent independent in %s', (order) => {
            const triad = (g: Tone) => chord(...Array.from(order, (step) => (step === 'C' ? c : step === 'E' ? e : g)));
            const expected = (v: number) => [
                { t: 0, p: 60, h: 0, d: 480, v },
                { t: 0, p: 64, h: 0, d: 960, v },
                { t: 0, p: 67, h: 0, d: 864, v },
            ];
            expect(play(triad(['G']))).toEqual(expected(0.78));
            expect(play(triad(['G', arts('accent')]))).toEqual(expected(0.9));
        });

        it.each([1, 2])('ignores a previous bar’s staccatissimo on staff %i', (staff) => {
            const markedStaff = `<staff>${staff}</staff>`;
            const next = chord(['C', `<staff>${3 - staff}</staff>`], ['E', markedStaff]);
            const secondBar = (mark: string) =>
                play(note('G', 4, 8, markedStaff + mark), next).filter((n) => n.t === 960);
            const control = secondBar('');
            expect(control).toEqual(
                [
                    { t: 960, p: 60, h: 2 - staff, d: 864 },
                    { t: 960, p: 64, h: staff - 1, d: 864 },
                ].sort((a, b) => a.h - b.h),
            );
            expect(secondBar(arts('staccatissimo'))).toEqual(control);
        });

        it.each([
            ['plain', '', '', 864, undefined],
            ['lead dot', arts('staccato'), '', 480, undefined],
            ['second dot', '', arts('staccato'), 480, undefined],
            ['second tenuto', '', arts('tenuto'), 960, 0.78],
            ['lead accent', arts('accent'), '', 864, 0.9],
            ['second accent', '', arts('accent'), 864, 0.9],
            ['stronger accent on the dot', arts('accent'), arts('strong-accent', 'staccato'), 480, 1],
        ] as const)('shares an unambiguous length and velocity (%s)', (_, first, second, d, v) => {
            expect(play(chord(['C', first], ['E', second]))).toEqual([
                { t: 0, p: 60, h: 0, d, v },
                { t: 0, p: 64, h: 0, d, v },
            ]);
        });

        it('releases the dot before the chord repeats in the same measure', () => {
            const xml = oneBar(chord(c, ['E']) + chord(['C'], ['E']));
            const score = parseMusicXmlString(xml);
            expect(score.totalTicks).toBe(1920);
            expect(score.notes).toEqual([
                { t: 0, p: 60, h: 0, d: 480 },
                { t: 0, p: 64, h: 0, d: 480 },
                { t: 960, p: 60, h: 0, d: 864 },
                { t: 960, p: 64, h: 0, d: 864 },
            ]);
        });

        it('gates both tied chains once at the closing chord', () => {
            const start = '<tie type="start"/>';
            const stop = '<tie type="stop"/>';
            const opening = chord(['C', start], ['E', start]);
            const closing = chord(['C', stop + arts('staccato')], ['E', stop]);
            expect(play(opening, closing)).toEqual([
                { t: 0, p: 60, h: 0, d: 960 },
                { t: 0, p: 64, h: 0, d: 960 },
            ]);
        });

        it('shares a lone dot as portato under a slur', () => {
            const opening = chord(['C', slur('start')], ['E', arts('staccato')]);
            expect(play(opening, note('G', 4, 8, slur('stop')))).toEqual([
                { t: 0, p: 60, h: 0, d: 672 },
                { t: 0, p: 64, h: 0, d: 672 },
                { t: 960, p: 67, h: 0, d: 864 },
            ]);
        });

        it('closes a staff slur in another voice and releases the following chord', () => {
            const stop = chord(['D', slur('stop')], ['F']).replaceAll('<voice>1', '<voice>2');
            expect(play(chord(['C', slur('start')], ['E']), stop, chord(['E'], ['G']))).toEqual([
                { t: 0, p: 60, h: 0, d: 960 },
                { t: 0, p: 64, h: 0, d: 960 },
                { t: 960, p: 62, h: 0, d: 864 },
                { t: 960, p: 65, h: 0, d: 864 },
                { t: 1920, p: 64, h: 0, d: 864 },
                { t: 1920, p: 67, h: 0, d: 864 },
            ]);
        });
    });

    describe('slurs across simultaneous voices', () => {
        type Mark = readonly [type: string, number?: string];
        const notations = (marks: readonly Mark[], dots = ''): string =>
            `<notations>${marks
                .map(([type, number = '1']) => `<slur type="${type}" number="${number}"/>`)
                .join('')}${dots}</notations>`;
        const DOT = '<articulations><staccato/></articulations>';
        const tone = (step: string, octave: number, duration: number, voice: string | null, extra = ''): string =>
            `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration>` +
            `${voice === null ? '' : `<voice>${voice}</voice>`}<staff>1</staff>${extra}</note>`;
        const inChord = (member: string): string => member.replace('<note>', '<note><chord/>');
        const BACK = '<backup><duration>16</duration></backup>';
        const GRAND_STAFF_44 = ATTRS_44.replace('</attributes>', '<staves>2</staves></attributes>');
        const bars = (...contents: string[]): string =>
            wrap(
                contents
                    .map(
                        (content, i) =>
                            `<measure number="${i + 1}">${i === 0 ? GRAND_STAFF_44 : ''}${content}</measure>`,
                    )
                    .join(''),
            );
        const lengthsOf = (xml: string, ...pitches: number[]): number[] =>
            parseMusicXmlString(xml)
                .notes.filter((n) => pitches.includes(n.p))
                .map((n) => n.d);

        const half = (step: string, octave: number, voice: string | null, extra = ''): string =>
            tone(step, octave, 8, voice, extra);
        const bass =
            '<note><pitch><step>C</step><octave>3</octave></pitch><duration>16</duration><voice>5</voice><staff>2</staff></note>';
        const detached = half('E', 4, '2', notations([], DOT)) + half('F', 4, '2');

        /** Voice 1 on C5 (72), voice 2 on E4 and F4 (64, 65), in either written order per bar. */
        const twoVoices = (first: string, second: string, flipped: readonly [boolean, boolean]): string =>
            bars(
                ...[first, second].map((phrase, i) => {
                    const voices = flipped[i] ? [detached, phrase] : [phrase, detached];
                    return [...voices, bass].join(BACK);
                }),
            );
        const openBar = (marks: readonly Mark[], dots = ''): string =>
            half('C', 5, '1') + half('C', 5, '1', notations(marks, dots));
        const closeBar = (marks: readonly Mark[], voice = '1'): string =>
            half('C', 5, '1') + half('C', 5, voice, notations(marks));

        it.each([
            ['voice 1 first', [false, false]],
            ['voice 2 first', [true, true]],
            ['voice 2 first in bar 1 only', [true, false]],
            ['voice 2 first in bar 2 only', [false, true]],
        ] as const)('keeps a slur to its own voice, %s', (_, flipped) => {
            const xml = twoVoices(openBar([['start']]), closeBar([['stop']]), flipped);
            expect(lengthsOf(xml, 64, 65)).toEqual([480, 864, 480, 864]);
            expect(lengthsOf(xml, 72)).toEqual([864, 960, 960, 864]);
            expect(lengthsOf(xml, 48)).toEqual([1728, 1728]);
            expect(parseMusicXmlString(xml).warnings).toEqual([]);
        });

        it.each([false, true])('plays a dot under its own slur as portato, voice 2 first: %s', (flip) => {
            const xml = twoVoices(openBar([['start']], DOT), closeBar([['stop']]), [flip, flip]);
            expect(lengthsOf(xml, 72)).toEqual([864, 672, 960, 864]);
            expect(lengthsOf(xml, 64, 65)).toEqual([480, 864, 480, 864]);
        });

        it('reads an absent slur number as 1', () => {
            const unnumbered = notations([['start']]).replace(' number="1"', '');
            const xml = twoVoices(half('C', 5, '1') + half('C', 5, '1', unnumbered), closeBar([['stop']]), [
                false,
                false,
            ]);
            expect(lengthsOf(xml, 64, 65)).toEqual([480, 864, 480, 864]);
        });

        it.each([
            ['a middle note', '2', null, '2'],
            ['the opening note', null, '2', '2'],
            ['the closing note', '2', '2', null],
        ])('carries a slur through a missing voice on %s', (_, ...voices) => {
            const marks = [notations([['start']]), '', notations([['stop']])];
            const xml = wrap(
                `<measure number="1">${ATTRS_44.replace('<beats>4', '<beats>3')}${voices
                    .map((voice, i) => tone('C', 5, 4, voice, marks[i]))
                    .join('')}</measure>`,
            );
            expect(durs(xml)).toEqual([480, 480, 432]);
        });

        it('releases only the main note of a slurred grace inside a phrase', () => {
            const grace = tone('D', 5, 4, '1', notations([['start', '2']]))
                .replace('<note>', '<note><grace/>')
                .replace('<duration>4</duration>', '');
            const xml = bars(
                tone('C', 5, 4, '1', notations([['start']])) +
                    grace +
                    tone('E', 5, 4, '1', notations([['stop', '2']])) +
                    tone('F', 5, 4, '1') +
                    tone('G', 5, 4, '1', notations([['stop']])),
            );
            expect(lengthsOf(xml, 72, 76, 77, 79)).toEqual([480, 432, 480, 432]);
            expect(lengthsOf(xml, 74)).toEqual([110]);
        });

        it.each<[string, string, string]>([
            ['a stop with another number', openBar([['start', '1']]), closeBar([['stop', '2']])],
            ['a number that is not one', openBar([['start', 'x']]), closeBar([['stop', 'x']])],
            ['a second start on the same number', openBar([['start'], ['start']]), closeBar([['stop'], ['stop']])],
            ['two slurs released together', openBar([['start'], ['start', '2']]), closeBar([['stop'], ['stop', '2']])],
            ['a slur chained at the release', openBar([['start']]), closeBar([['stop'], ['start', '2']])],
            ['a stop in another voice', openBar([['start']]), closeBar([['stop']], '3')],
            ['a chord at the start', openBar([['start']]) + inChord(half('A', 5, '1')), closeBar([['stop']])],
            ['a chord at the release', openBar([['start']]), closeBar([['stop']]) + inChord(half('A', 5, '1'))],
            [
                'a note without a voice inside the span',
                openBar([['start']]),
                half('C', 5, null) + half('C', 5, '1', notations([['stop']])),
            ],
            [
                'another voice continuing the same number',
                openBar([['start']]),
                half('C', 5, '3', notations([['continue']])) + half('C', 5, '1', notations([['stop']])),
            ],
        ])('tracks the slur by staff given %s', (_, first, second) => {
            const [dotted, unmarked] = lengthsOf(twoVoices(first, second, [false, false]), 64, 65);
            expect([dotted, unmarked]).toEqual([672, 960]);
        });
    });

    it('gates a tie chain once, from the marking that closes it', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 8, '<tie type="start"/>')}${note('D', 4, 8)}</measure>` +
                `<measure number="2">${note('C', 4, 8, `<tie type="stop"/>${arts('staccato')}`)}${note('E', 4, 8)}</measure>`,
        );
        const held = parseMusicXmlString(xml).notes.find((n) => n.t === 0 && n.p === 60);
        expect(held?.d).toBe(960); // 1920 notated, halved once at the close
    });

    it('ignores a staccato on the first link of a tie chain', () => {
        // Audiveris routinely copies the first note's marking forward; a tie is
        // one sounding event and its release is whatever closes it.
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 8, `<tie type="start"/>${arts('staccato')}`)}${note('D', 4, 8)}</measure>` +
                `<measure number="2">${note('C', 4, 8, '<tie type="stop"/>')}${note('E', 4, 8)}</measure>`,
        );
        const held = parseMusicXmlString(xml).notes.find((n) => n.t === 0 && n.p === 60);
        expect(held?.d).toBe(plain(1920));
    });

    it('never gates a grace note', () => {
        const xml = oneBar(
            `<note><rest/><duration>4</duration><voice>1</voice></note>` +
                `<note><grace/><pitch><step>D</step><octave>4</octave></pitch><voice>1</voice></note>` +
                `${note('E', 4, 4, arts('staccato'))}${note('F', 4, 8)}`,
        );
        expect(durs(xml)[0]).toBe(110);
    });
});

/**
 * Meter reconciliation. Ticks: 480/quarter, so 6/8 = 1440 and 9/8 = 2160.
 * `divisions=4` means a duration unit is a 16th, i.e. 120 ticks.
 */
describe('meter reconciliation', () => {
    const ATTRS = (num: number, den: number) =>
        `<attributes><divisions>4</divisions><time><beats>${num}</beats><beat-type>${den}</beat-type></time></attributes>`;

    /** One bar holding `units` sixteenths, as a single chain of quarter-ish notes. */
    const bar = (units: number, first = ''): string =>
        `<measure>${first}<note><pitch><step>C</step><octave>4</octave></pitch><duration>${units}</duration><voice>1</voice></note></measure>`;

    const spanOf = (declaredNum: number, declaredDen: number, lengths: number[]): string =>
        wrap(lengths.map((u, i) => bar(u, i === 0 ? ATTRS(declaredNum, declaredDen) : '')).join(''));

    it('corrects a signature the over-length bars outvote, and re-signs the timeline', () => {
        // 12 bars of true 9/8 (18 sixteenths = 2160 ticks) declared as 6/8.
        const score = parseMusicXmlString(
            spanOf(
                6,
                8,
                Array.from({ length: 12 }, () => 18),
            ),
        );
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 9, den: 8 }]);
        expect(score.measures.every((m) => m.dTicks === 2160)).toBe(true);
        expect(score.warnings).toContain('meter_corrected');
        // Corrected bars are exactly full, so they are neither over nor under.
        expect(score.warnings).not.toContain('measure_overfull');
        expect(score.warnings).not.toContain('measure_underfull');
    });

    it('corrects on the real-world mix, where the MODE is the wrong length', () => {
        // Schubert D.780 No. 2 measured: of 94 bars, 49 exceed the declared 1440,
        // 35 sit exactly on it and only 18 reach the true 2160. A modal test would
        // pick 1440 and leave the movement broken; the over-length population is
        // what carries the signal.
        const lengths = [
            ...Array.from({ length: 18 }, () => 18), // 2160 — true 9/8
            ...Array.from({ length: 14 }, () => 14), // 1680 — over, scattered
            ...Array.from({ length: 10 }, () => 16), // 1920 — over, scattered
            ...Array.from({ length: 7 }, () => 17), // 2040 — over, scattered
            ...Array.from({ length: 35 }, () => 12), // 1440 — exactly the declared bar
            ...Array.from({ length: 9 }, () => 10), // 1200 — under-read
        ];
        const score = parseMusicXmlString(spanOf(6, 8, lengths));
        expect(score.warnings).toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 9, den: 8 }]);
    });

    it('leaves a genuine signature alone when its bars agree', () => {
        const score = parseMusicXmlString(
            spanOf(
                6,
                8,
                Array.from({ length: 12 }, () => 12),
            ),
        );
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 6, den: 8 }]);
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.warnings).not.toContain('meter_suspect');
    });

    it('is not fooled by a handful of overfull misreads', () => {
        const lengths = [...Array.from({ length: 30 }, () => 12), ...Array.from({ length: 4 }, () => 18)];
        const score = parseMusicXmlString(spanOf(6, 8, lengths));
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 6, den: 8 }]);
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('warns but does not act when the disagreement is not a simple misread', () => {
        // 1800 vs 1440 is 5:4 — not a ratio a signature misread produces.
        const score = parseMusicXmlString(
            spanOf(
                6,
                8,
                Array.from({ length: 12 }, () => 15),
            ),
        );
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 6, den: 8 }]);
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('warns but does not act when the over-length bars do not cluster', () => {
        const score = parseMusicXmlString(spanOf(6, 8, [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not correct a span too short to judge', () => {
        const score = parseMusicXmlString(spanOf(6, 8, [18, 18, 18, 18, 18]));
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 6, den: 8 }]);
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('reads 4/4 misdeclared as 2/4', () => {
        const score = parseMusicXmlString(
            spanOf(
                2,
                4,
                Array.from({ length: 12 }, () => 16),
            ),
        );
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 4, den: 4 }]);
        expect(score.warnings).toContain('meter_corrected');
    });

    it('judges each meter span separately', () => {
        // 10 genuine 3/4 bars, then a change to 6/8 whose bars are really 9/8.
        const first = Array.from({ length: 10 }, (_, i) => bar(12, i === 0 ? ATTRS(3, 4) : '')).join('');
        const second = Array.from({ length: 12 }, (_, i) => bar(18, i === 0 ? ATTRS(6, 8) : '')).join('');
        const score = parseMusicXmlString(wrap(first + second));
        expect(score.timeSignatures).toEqual([
            { tick: 0, num: 3, den: 4 },
            { tick: 14400, num: 9, den: 8 },
        ]);
        expect(score.measures.slice(0, 10).every((m) => m.dTicks === 1440)).toBe(true);
        expect(score.measures.slice(10).every((m) => m.dTicks === 2160)).toBe(true);
    });

    it('excludes pickups and the final bar from the vote', () => {
        // 12 full 6/8 bars, a short pickup at the front and a short final bar.
        // Neither should drag the span toward a correction.
        const lengths = Array.from({ length: 12 }, () => 12);
        const inner = lengths.map((u, i) => bar(u, i === 0 ? ATTRS(6, 8) : '')).join('');
        const xml = wrap(
            `<measure number="0" implicit="yes">${ATTRS(6, 8)}<note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><voice>1</voice></note></measure>` +
                inner +
                bar(4),
        );
        const score = parseMusicXmlString(xml);
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 6, den: 8 }]);
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.measures[0]?.dTicks).toBe(480); // pickup keeps its real length
    });
});

describe('over-declared meter', () => {
    const grandStaff = (
        declaredNum: number,
        declaredDen: number,
        bars: ReadonlyArray<readonly [number, number]>,
    ): string =>
        wrap(
            bars
                .map(([rh, lh], i) => {
                    const attrs =
                        i === 0
                            ? `<attributes><divisions>4</divisions><time><beats>${declaredNum}</beats><beat-type>${declaredDen}</beat-type></time><staves>2</staves></attributes>`
                            : '';
                    const rhNote = `<note><pitch><step>C</step><octave>5</octave></pitch><duration>${rh}</duration><voice>1</voice><staff>1</staff></note>`;
                    const lhPart =
                        lh > 0
                            ? `<backup><duration>${rh}</duration></backup><note><pitch><step>C</step><octave>3</octave></pitch><duration>${lh}</duration><voice>2</voice><staff>2</staff></note>`
                            : '';
                    return `<measure number="${i + 1}">${attrs}${rhNote}${lhPart}</measure>`;
                })
                .join(''),
        );

    it('flags a grand-staff 3/4 piece misread as 4/4 without rewriting the signature', () => {
        const bars = Array.from({ length: 10 }, () => [12, 12] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 4, den: 4 }]);
    });

    it('flags a grand-staff 6/8 piece misread as 9/8 without rewriting the signature', () => {
        const bars = Array.from({ length: 10 }, () => [12, 12] as const);
        const score = parseMusicXmlString(grandStaff(9, 8, bars));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 9, den: 8 }]);
    });

    it('flags a grand-staff 2/4 piece misread as 4/4 without rewriting the signature', () => {
        const bars = Array.from({ length: 10 }, () => [8, 8] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 4, den: 4 }]);
    });

    it('flags a single-staff 3/4 piece misread as 4/4 when the span has no multi-staff bars', () => {
        const bars = Array.from({ length: 10 }, () => [12, 0] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 4, den: 4 }]);
    });

    it('counts staffed <forward> elements toward staff agreement', () => {
        const measures = Array.from({ length: 10 }, (_, i) => {
            const attrs =
                i === 0
                    ? '<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>'
                    : '';
            return (
                `<measure number="${i + 1}">${attrs}` +
                `<note><pitch><step>C</step><octave>5</octave></pitch><duration>12</duration><voice>1</voice><staff>1</staff></note>` +
                `<backup><duration>12</duration></backup>` +
                `<note><pitch><step>C</step><octave>3</octave></pitch><duration>8</duration><voice>2</voice><staff>2</staff></note>` +
                `<forward><duration>4</duration><staff>2</staff></forward>` +
                `</measure>`
            );
        }).join('');
        const score = parseMusicXmlString(wrap(measures));
        expect(score.warnings).toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not flag when RH and LH disagree at 1440 vs 960 ticks', () => {
        const bars = Array.from({ length: 10 }, () => [12, 8] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not flag when RH and LH disagree at 1920 vs 1440 ticks', () => {
        const bars = Array.from({ length: 10 }, () => [16, 12] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not let single-staff bars vote in a multi-staff span', () => {
        const bars: Array<readonly [number, number]> = [
            ...Array.from({ length: 8 }, () => [12, 0] as const),
            [12, 12],
            [12, 12],
        ];
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not flag scattered underfull bars that fail the modal threshold', () => {
        const lengths = [12, 10, 8, 14, 12, 6, 11, 9, 13, 12];
        const bars = lengths.map((u) => [u, u] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not flag a cluster at a non-meter ratio such as 5/8 in 4/4', () => {
        const bars = Array.from({ length: 10 }, () => [10, 10] as const);
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });

    it('does not flag a genuine 4/4 span with two underfull bars', () => {
        const bars = Array.from({ length: 10 }, (_, i) =>
            i === 2 || i === 6 ? ([12, 12] as const) : ([16, 16] as const),
        );
        const score = parseMusicXmlString(grandStaff(4, 4, bars));
        expect(score.warnings).not.toContain('meter_suspect');
        expect(score.warnings).not.toContain('meter_corrected');
    });
});

/** Tempo map. `divisions=4`; a 4/4 bar is 1920 ticks. */
describe('tempo', () => {
    const words = (text: string): string =>
        `<direction><direction-type><words>${text}</words></direction-type></direction>`;

    const soundTempo = (bpm: number): string =>
        `<direction><direction-type><words>x</words></direction-type><sound tempo="${bpm}"/></direction>`;

    const bar = (lead = ''): string => `<measure>${lead}${note('C', 4, 16)}</measure>`;

    it('collects every tempo mark, not just the first', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${soundTempo(120)}`) + bar(soundTempo(60)) + bar()));
        expect(score.tempos).toEqual([
            { tick: 0, bpm: 120, src: 'sound' },
            { tick: 1920, bpm: 60, src: 'sound' },
        ]);
        expect(score.defaultBpm).toBe(120);
    });

    it('reads tempo from a sound placed directly in the measure', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}<sound tempo="72"/>${note('C', 4, 4)}${note('D', 4, 4)}<sound tempo="105"/>${note('E', 4, 4)}${note('F', 4, 4)}</measure>` +
                `<measure number="2"><sound tempo="84.6"/>${note('G', 4, 4)}${note('A', 4, 4)}${note('B', 4, 4)}${note('C', 5, 4)}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.defaultBpm).toBe(72);
        expect(score.tempos).toEqual([
            { tick: 0, bpm: 72, src: 'sound' },
            { tick: 960, bpm: 105, src: 'sound' },
            { tick: 1920, bpm: 85, src: 'sound' },
        ]);
    });

    it('reads a plain standalone sound tempo as a positive control', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}<sound tempo="90"/>`)));
        expect(score.defaultBpm).toBe(90);
        expect(score.tempos).toEqual([{ tick: 0, bpm: 90, src: 'sound' }]);
    });

    it.each<[string, string]>([
        ['an offset child', '<sound tempo="90"><offset>2</offset></sound>'],
        ['a time-only restriction', '<sound tempo="90" time-only="2"/>'],
        ['a missing tempo attribute', '<sound dynamics="80"/>'],
        ['trailing non-numeric text', '<sound tempo="72abc"/>'],
        ['non-numeric text', '<sound tempo="abc"/>'],
        ['scientific notation', '<sound tempo="1e2"/>'],
        ['a nonfinite value', `<sound tempo="${'9'.repeat(400)}"/>`],
        ['a zero tempo', '<sound tempo="0"/>'],
        ['a negative tempo', '<sound tempo="-60"/>'],
    ])('does not read a tempo from a standalone sound with %s', (_label, soundXml) => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${soundXml}`)));
        expect(score.defaultBpm).toBeNull();
        expect(score.tempos).toEqual([]);
    });

    it('infers a tempo from an Italian heading when no number is printed', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${words('Andantino.')}`) + bar()));
        expect(score.tempos).toEqual([{ tick: 0, bpm: 94, src: 'word' }]);
        expect(score.defaultBpm).toBe(94);
        expect(score.warnings).toContain('tempo_inferred');
    });

    it('averages the terms of a compound heading', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${words('Allegro moderato')}`) + bar()));
        expect(score.tempos[0]?.bpm).toBe(120); // (132 + 108) / 2
    });

    it('lets a printed number anywhere beat a word everywhere', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${words('Adagio')}`) + bar(soundTempo(144)) + bar()));
        expect(score.tempos).toEqual([{ tick: 1920, bpm: 144, src: 'sound' }]);
        expect(score.warnings).not.toContain('tempo_inferred');
    });

    it('does not mistake expression marks for tempo marks', () => {
        for (const text of ['dolce', 'espressivo', 'cantabile', 'con moto', 'Trio', 'Fine', 'sempre legato']) {
            const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${words(text)}`) + bar()));
            expect(score.tempos).toEqual([]);
        }
    });

    it('bends the pulse through a rit. and restores it at a tempo', () => {
        const score = parseMusicXmlString(
            wrap(bar(`${ATTRS_44}${soundTempo(120)}`) + bar(words('rit.')) + bar(words('a tempo')) + bar()),
        );
        const bpms = score.tempos.map((t) => t.bpm);
        expect(bpms[0]).toBe(120);
        // Descends across the rit., then snaps back to the printed tempo.
        expect(Math.min(...bpms)).toBe(90); // 120 * 0.75
        expect(score.tempos[score.tempos.length - 1]).toMatchObject({ tick: 3840, bpm: 120 });
        for (let i = 1; i < bpms.length - 1; i++) {
            expect(bpms[i]!).toBeLessThanOrEqual(bpms[i - 1]!);
        }
    });

    it('ignores a rit. that has no tempo to bend', () => {
        const score = parseMusicXmlString(wrap(bar(`${ATTRS_44}${words('rit.')}`) + bar()));
        expect(score.tempos).toEqual([]);
    });

    describe('marks that share a beat', () => {
        type Rate = [tick: number, bpm: number, src: 'sound' | 'metronome' | 'word' | 'ramp'];
        const directed = (bpm: number): string => `<direction><sound tempo="${bpm}"/></direction>`;
        const standalone = (bpm: number): string => `<sound tempo="${bpm}"/>`;
        const metronome = (perMinute: number, dot = ''): string =>
            `<direction><direction-type><metronome><beat-unit>quarter</beat-unit>${dot}<per-minute>${perMinute}</per-minute></metronome></direction-type></direction>`;
        const dottedQuarterAt64 = metronome(64, '<beat-unit-dot/>');
        const quarter = note('C', 4, 4);
        const back = (duration: number): string => `<backup><duration>${duration}</duration></backup>`;
        const onBeatTwo = (opening: string, second: string): string =>
            `${opening}${quarter}${second}${quarter}${quarter}${quarter}`;

        it.each<[string, string, Rate[]]>([
            [
                'a directed pair that cancels out',
                onBeatTwo(directed(82), directed(131) + directed(82)),
                [[0, 82, 'sound']],
            ],
            ['a dotted quarter, then a directed sound', dottedQuarterAt64 + directed(109), [[0, 109, 'sound']]],
            ['a dotted quarter, then a standalone sound', dottedQuarterAt64 + standalone(109), [[0, 109, 'sound']]],
            ['a directed sound, then a dotted quarter', directed(109) + dottedQuarterAt64, [[0, 96, 'metronome']]],
            ['a standalone sound, then a dotted quarter', standalone(109) + dottedQuarterAt64, [[0, 96, 'metronome']]],
            [
                'a sound, then a metronome mark at the same rate',
                directed(96) + dottedQuarterAt64,
                [[0, 96, 'metronome']],
            ],
            ['a metronome mark, then a sound at the same rate', dottedQuarterAt64 + standalone(96), [[0, 96, 'sound']]],
            [
                'a sound reached by a backup, after a metronome mark',
                `${directed(82)}${quarter}${dottedQuarterAt64}${quarter}${quarter}${back(8)}${standalone(109)}${quarter}`,
                [
                    [0, 82, 'sound'],
                    [480, 109, 'sound'],
                ],
            ],
            [
                'a metronome mark reached by a backup, after a sound',
                `${directed(82)}${quarter}${standalone(109)}${quarter}${quarter}${back(8)}${dottedQuarterAt64}${quarter}`,
                [
                    [0, 82, 'sound'],
                    [480, 96, 'metronome'],
                ],
            ],
            [
                'a sound reached by a backup that restores the rate before it',
                `${metronome(82)}${quarter}${dottedQuarterAt64}${quarter}${quarter}${back(8)}${standalone(82)}${quarter}`,
                [[0, 82, 'metronome']],
            ],
            [
                'a metronome mark reached by a backup that restores the rate before it',
                `${standalone(96)}${quarter}${directed(131)}${quarter}${quarter}${back(8)}${dottedQuarterAt64}${quarter}`,
                [[0, 96, 'sound']],
            ],
            [
                'three marks, the last a new rate',
                onBeatTwo(directed(82), directed(131) + standalone(82) + dottedQuarterAt64),
                [
                    [0, 82, 'sound'],
                    [480, 96, 'metronome'],
                ],
            ],
            [
                'three marks, the last restoring the rate before them',
                onBeatTwo(directed(82), directed(131) + dottedQuarterAt64 + standalone(82)),
                [[0, 82, 'sound']],
            ],
            [
                'an "a tempo" that prints its own number',
                onBeatTwo(
                    directed(82),
                    '<direction><direction-type><words>a tempo</words></direction-type><sound tempo="120"/></direction>',
                ),
                [
                    [0, 82, 'sound'],
                    [480, 120, 'sound'],
                ],
            ],
        ])('plays the last of %s', (_name, content, expected) => {
            const score = parseMusicXmlString(wrap(`<measure>${ATTRS_44}${content}</measure>`));
            expect(score.tempos).toEqual(expected.map(([tick, bpm, src]) => ({ tick, bpm, src })));
            expect(score.defaultBpm).toBe(expected[0]?.[1]);
        });

        const bend = words('rit.') + words('a tempo');
        it.each<[string, string, Rate[]]>([
            ['a word', words('Allegro') + bend, [[0, 132, 'word']]],
            ['a sound', directed(120) + bend, [[0, 120, 'sound']]],
            ['a metronome mark', dottedQuarterAt64 + bend, [[0, 96, 'metronome']]],
            ['a sound sped up and restored', directed(120) + words('accel.') + words('a tempo'), [[0, 120, 'sound']]],
            [
                'a sound bent twice before it is restored',
                directed(120) + words('rit.') + words('accel.') + words('a tempo'),
                [[0, 120, 'sound']],
            ],
            [
                'a later metronome mark',
                onBeatTwo(directed(82), dottedQuarterAt64 + bend),
                [
                    [0, 82, 'sound'],
                    [480, 96, 'metronome'],
                ],
            ],
            [
                'a sound restored by a backup',
                `${directed(120)}${words('rit.')}${quarter}${back(4)}${words('a tempo')}${quarter}`,
                [[0, 120, 'sound']],
            ],
        ])('keeps the source of %s when "a tempo" shares the beat of the bend it ends', (_name, content, expected) => {
            const score = parseMusicXmlString(wrap(`<measure>${ATTRS_44}${content}</measure>`));
            expect(score.tempos).toEqual(expected.map(([tick, bpm, src]) => ({ tick, bpm, src })));
        });

        it('still marks the restored rate as a ramp when the bend was heard', () => {
            const score = parseMusicXmlString(
                wrap(bar(ATTRS_44 + words('Allegro') + words('rit.')) + bar(bend) + bar()),
            );
            expect(score.tempos?.[0]).toEqual({ tick: 0, bpm: 132, src: 'word' });
            expect(score.tempos?.slice(1, -1).every((tempo) => tempo.bpm < 132 && tempo.src === 'ramp')).toBe(true);
            expect(score.tempos?.at(-1)).toEqual({ tick: 1920, bpm: 132, src: 'ramp' });
        });
    });

    describe('a direction whose sound is offset', () => {
        const attributes = (divisions: number): string =>
            ATTRS_44.replace('>4</divisions>', `>${divisions}</divisions>`);
        const offsetTo = (offset: number): string =>
            `<direction><offset sound="yes">${offset}</offset><sound tempo="60"/></direction>`;
        const quarters = (count: number, divisions = 8): string => note('C', 4, divisions).repeat(count);

        it.each<[name: string, opening: string, barTicks: number, tick: number]>([
            [
                'the last tick it can reach in a full bar',
                attributes(480) + offsetTo(1919) + quarters(4, 480),
                1920,
                1919,
            ],
            ['a third of a beat at nine divisions', attributes(9) + offsetTo(3) + quarters(4, 9), 1920, 160],
            ['a beat before a mark that ends the bar', attributes(8) + quarters(4) + offsetTo(-8), 1920, 1440],
            ['the silent end of a short bar', attributes(8) + offsetTo(24) + quarters(1), 1920, 1440],
            ['the fifth beat of a long bar', attributes(8) + offsetTo(36) + quarters(5), 2400, 2160],
        ])('reaches %s', (_name, opening, barTicks, tick) => {
            const score = parseMusicXmlString(wrap(`<measure number="1">${opening}</measure>`));
            expect(score.measures[0]?.dTicks).toBe(barTicks);
            expect(score.tempos).toEqual([{ tick, bpm: 60, src: 'sound' }]);
        });

        it.each<[name: string, divisions: number, offset: number, tick: number]>([
            ['inside a pickup', 8, 4, 240],
            ['not onto the downbeat after a pickup', 8, 8, 0],
            ['not past the downbeat after a pickup', 8, 16, 0],
            ['not to a fraction of a tick at seven divisions', 7, 1, 0],
            ['not to a fraction of a tick at nine divisions', 9, 1, 0],
        ])('moves %s', (_name, divisions, offset, tick) => {
            const pickup = `<measure number="0" implicit="yes">${attributes(divisions)}${offsetTo(offset)}${quarters(1, divisions)}</measure>`;
            const score = parseMusicXmlString(wrap(`${pickup}<measure number="1">${quarters(4, divisions)}</measure>`));
            expect(score.measures.map((measure) => measure.tick)).toEqual([0, 480]);
            expect(score.tempos).toEqual([{ tick, bpm: 60, src: 'sound' }]);
        });
    });

    describe('metronome marks with tied beat units', () => {
        const unit = (name: string, dots = 0): string =>
            `<beat-unit>${name}</beat-unit>${'<beat-unit-dot/>'.repeat(dots)}`;
        const tied = (name: string, dots = 0): string => `<beat-unit-tied>${unit(name, dots)}</beat-unit-tied>`;
        const metronomeDir = (body: string, extra = ''): string =>
            `<direction><direction-type><metronome>${body}</metronome></direction-type>${extra}</direction>`;
        const quarterMark = (bpm: number | string): string =>
            metronomeDir(`${unit('quarter')}<per-minute>${bpm}</per-minute>`);
        const tiedBody = (
            primary: [string, number?],
            groups: ReadonlyArray<[string, number?]>,
            perMinute: number | string,
        ): string =>
            `${unit(primary[0], primary[1] ?? 0)}${groups.map(([name, dots = 0]) => tied(name, dots)).join('')}<per-minute>${perMinute}</per-minute>`;
        const fiveEightAttrs = `<attributes><divisions>12</divisions><time><beats>5</beats><beat-type>8</beat-type></time></attributes>`;
        const eighth = note('C', 4, 6);
        const fiveEightScore = (bar1Mark: string, bar2Mark = ''): string =>
            wrap(
                `<measure number="1">${fiveEightAttrs}${bar1Mark}${eighth.repeat(5)}</measure>` +
                    `<measure number="2">${eighth}${bar2Mark}${eighth.repeat(4)}</measure>` +
                    `<measure number="3">${eighth.repeat(5)}</measure>`,
            );

        it('counts quarter + tied eighth at 80 as 120 quarter BPM at tick 1440', () => {
            const mark = metronomeDir(tiedBody(['quarter'], [['eighth']], 80));
            const actual = parseMusicXmlString(fiveEightScore(quarterMark(100), mark));
            const twin = parseMusicXmlString(fiveEightScore(quarterMark(100), quarterMark(120)));

            expect(actual.totalTicks).toBe(3600);
            expect(actual.tempos).toEqual([
                { tick: 0, bpm: 100, src: 'metronome' },
                { tick: 1440, bpm: 120, src: 'metronome' },
            ]);
            expect(actual).toEqual(twin);
        });

        it.each<[string, string, number]>([
            ['dotted primary + plain tied', tiedBody(['quarter', 1], [['eighth']], 80), 160],
            ['plain primary + dotted tied', tiedBody(['quarter'], [['eighth', 1]], 80), 140],
            ['both units dotted', tiedBody(['quarter', 1], [['eighth', 1]], 80), 180],
            ['three-unit group', tiedBody(['quarter'], [['eighth'], ['16th']], 80), 140],
            ['decimal rate multiplied once before rounding', tiedBody(['quarter'], [['eighth']], '80.4'), 121],
            ['decimal half-step product preserved on rounding', tiedBody(['quarter', 1], [['64th']], '65.6'), 103],
            ['just below decimal half-step rounds down', tiedBody(['quarter', 1], [['64th']], '65.5999'), 102],
            ['two eighths multiplied once before rounding', tiedBody(['eighth'], [['eighth']], 81), 81],
            [
                'formatted XML whitespace, comment, and leading plus',
                `\n  <!-- compound -->\n  <beat-unit> Quarter </beat-unit>\n  <beat-unit-tied>\n    <beat-unit>eighth</beat-unit>\n  </beat-unit-tied>\n  <per-minute> +80\t</per-minute>\n`,
                120,
            ],
        ])('matches explicit quarter-rate twin for %s', (_name, body, expectedBpm) => {
            const actual = parseMusicXmlString(fiveEightScore(metronomeDir(body)));
            const twin = parseMusicXmlString(fiveEightScore(quarterMark(expectedBpm)));

            expect(actual.tempos).toEqual([{ tick: 0, bpm: expectedBpm, src: 'metronome' }]);
            expect(actual).toEqual(twin);
        });

        it.each<[string, string, number]>([
            ['lower range clamp', tiedBody(['128th'], [['128th']], 2), 10],
            ['upper range clamp', tiedBody(['whole'], [['half']], 80), 400],
        ])('retains existing [10, 400] clamping for %s', (_name, body, expectedBpm) => {
            const actual = parseMusicXmlString(fiveEightScore(metronomeDir(body)));
            const twin = parseMusicXmlString(fiveEightScore(quarterMark(expectedBpm)));

            expect(actual.tempos).toEqual([{ tick: 0, bpm: expectedBpm, src: 'metronome' }]);
            expect(buildScoreData(actual, null)).toEqual(buildScoreData(twin, null));
        });

        it('preserves same-tick replacement when tied marks appear before or after another mark', () => {
            const tied120 = metronomeDir(tiedBody(['quarter'], [['eighth']], 80));
            const replacedByTied = parseMusicXmlString(fiveEightScore(quarterMark(100), quarterMark(90) + tied120));
            expect(replacedByTied.tempos).toEqual([
                { tick: 0, bpm: 100, src: 'metronome' },
                { tick: 1440, bpm: 120, src: 'metronome' },
            ]);
            expect(replacedByTied).toEqual(
                parseMusicXmlString(fiveEightScore(quarterMark(100), quarterMark(90) + quarterMark(120))),
            );

            const tiedReplacedByLater = parseMusicXmlString(
                fiveEightScore(quarterMark(100), tied120 + quarterMark(90)),
            );
            expect(tiedReplacedByLater.tempos).toEqual([
                { tick: 0, bpm: 100, src: 'metronome' },
                { tick: 1440, bpm: 90, src: 'metronome' },
            ]);
            expect(tiedReplacedByLater).toEqual(
                parseMusicXmlString(fiveEightScore(quarterMark(100), quarterMark(120) + quarterMark(90))),
            );
        });

        it('preserves <sound tempo> precedence and allows <sound dynamics> alongside a tied mark', () => {
            const tiedBody80 = tiedBody(['quarter'], [['eighth']], 80);
            const withSoundTempo = parseMusicXmlString(
                fiveEightScore(metronomeDir(tiedBody80, '<sound tempo="100"/>')),
            );
            expect(withSoundTempo.tempos).toEqual([{ tick: 0, bpm: 100, src: 'sound' }]);

            const withSoundDynamics = parseMusicXmlString(
                fiveEightScore(metronomeDir(tiedBody80, '<sound dynamics="60"/>')),
            );
            const twin = parseMusicXmlString(
                fiveEightScore(
                    metronomeDir(`${unit('quarter')}<per-minute>120</per-minute>`, '<sound dynamics="60"/>'),
                ),
            );
            expect(withSoundDynamics.tempos).toEqual([{ tick: 0, bpm: 120, src: 'metronome' }]);
            expect(withSoundDynamics).toEqual(twin);
        });

        it.each<[string, string, number | null]>([
            ['ordinary range rate', `${unit('quarter')}<per-minute>80-84</per-minute>`, 80],
            ['unsupported tied unit 256th', tiedBody(['quarter'], [['256th']], 80), 80],
            ['unsupported tied unit breve', tiedBody(['quarter'], [['breve']], 80), 80],
            ['unsupported tied unit constructor', tiedBody(['quarter'], [['constructor']], 80), 80],
            ['empty beat-unit-tied', `${unit('quarter')}<beat-unit-tied/><per-minute>80</per-minute>`, 80],
            [
                'two beat-units in one tied group',
                `${unit('quarter')}<beat-unit-tied>${unit('eighth')}${unit('16th')}</beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            [
                'dot before beat-unit inside tied group',
                `${unit('quarter')}<beat-unit-tied><beat-unit-dot/>${unit('eighth')}</beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            [
                'non-empty beat-unit-dot',
                `${unit('quarter')}<beat-unit-tied>${unit('eighth')}<beat-unit-dot>1</beat-unit-dot></beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            [
                'dot after beat-unit-tied',
                `${unit('quarter')}${tied('eighth')}<beat-unit-dot/><per-minute>80</per-minute>`,
                120,
            ],
            [
                'dot before primary beat-unit',
                `<beat-unit-dot/>${unit('quarter')}${tied('eighth')}<per-minute>80</per-minute>`,
                120,
            ],
            [
                'beat-unit-tied before primary beat-unit',
                `${tied('eighth')}${unit('quarter')}<per-minute>80</per-minute>`,
                80,
            ],
            ['beat-unit-tied after per-minute', `${unit('quarter')}<per-minute>80</per-minute>${tied('eighth')}`, 80],
            ['stray text in metronome', `${unit('quarter')}oops${tied('eighth')}<per-minute>80</per-minute>`, 80],
            [
                'stray text in beat-unit-tied',
                `${unit('quarter')}<beat-unit-tied>oops${unit('eighth')}</beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            ['non-XML space in per-minute', `${unit('quarter')}${tied('eighth')}<per-minute>&#160;80</per-minute>`, 80],
            [
                'nested element in tied beat-unit',
                `${unit('quarter')}<beat-unit-tied><beat-unit><b>eighth</b></beat-unit></beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            [
                'nested element in per-minute',
                `${unit('quarter')}${tied('eighth')}<per-minute><b>80</b></per-minute>`,
                80,
            ],
            [
                'nested beat-unit-tied',
                `${unit('quarter')}<beat-unit-tied>${unit('eighth')}${tied('16th')}</beat-unit-tied><per-minute>80</per-minute>`,
                80,
            ],
            ['range per-minute with tied group', tiedBody(['quarter'], [['eighth']], '80-84'), 80],
            ['en-dash range per-minute with tied group', tiedBody(['quarter'], [['eighth']], '80–84'), 80],
            ['prose per-minute with tied group', tiedBody(['quarter'], [['eighth']], 'c. 80'), null],
            ['missing per-minute', `${unit('quarter')}${tied('eighth')}`, null],
            ['metric relation without per-minute', `${unit('quarter')}${tied('eighth')}${unit('half')}`, null],
        ])('falls back cleanly for %s', (_name, body, expectedBpm) => {
            const score = parseMusicXmlString(fiveEightScore(metronomeDir(body)));
            expect(score.tempos).toEqual(expectedBpm === null ? [] : [{ tick: 0, bpm: expectedBpm, src: 'metronome' }]);
        });

        it('falls back when a direction has multiple metronomes or omits direction-type', () => {
            const body = tiedBody(['quarter'], [['eighth']], 80);
            const twoInDirection = `<direction><direction-type><metronome>${body}</metronome></direction-type><direction-type><metronome>${unit('quarter')}<per-minute>60</per-minute></metronome></direction-type></direction>`;
            expect(parseMusicXmlString(fiveEightScore(twoInDirection)).tempos).toEqual([
                { tick: 0, bpm: 80, src: 'metronome' },
            ]);

            const directChild = `<direction><metronome>${body}</metronome></direction>`;
            expect(parseMusicXmlString(fiveEightScore(directChild)).tempos).toEqual([
                { tick: 0, bpm: 80, src: 'metronome' },
            ]);
        });
    });

    describe('facts for the page-range join', () => {
        const factsOf = (...leads: string[]) =>
            parseMusicXmlString(wrap(leads.map((lead, i) => bar(i === 0 ? ATTRS_44 + lead : lead)).join('')))
                .movementTempos;
        const none = {
            firstMeasure: 0,
            printed: false,
            worded: false,
            lastRelativeBeforeRate: null,
            markedDownbeats: [],
            endsOnWord: false,
            rampOpenAtEnd: false,
        };

        it.each([
            ['no marks', ['', ''], {}],
            ['a printed number', [soundTempo(120)], { printed: true, markedDownbeats: [0] }],
            ['a heading', [words('Allegro')], { worded: true, markedDownbeats: [0] }],
            [
                'a heading overruled by a number',
                [words('Allegro'), soundTempo(120)],
                { printed: true, worded: true, markedDownbeats: [1] },
            ],
            ['a leading rit.', [words('rit.'), ''], { lastRelativeBeforeRate: 0, markedDownbeats: [0] }],
            [
                'relative marks on both sides of the first number',
                [words('rit.'), words('a tempo'), soundTempo(120), words('rit.'), words('a tempo')],
                { printed: true, lastRelativeBeforeRate: 1, markedDownbeats: [0, 1, 2, 3, 4] },
            ],
            [
                'a rit. replaced by a number on the same beat',
                [words('rit.') + soundTempo(120)],
                { printed: true, markedDownbeats: [0] },
            ],
            [
                'a rit. left first by an overruled heading',
                [words('Allegro'), words('rit.'), soundTempo(120)],
                { printed: true, worded: true, lastRelativeBeforeRate: 1, markedDownbeats: [1, 2] },
            ],
            [
                'a rit. that runs into the last barline',
                [soundTempo(120), words('rit.'), ''],
                { printed: true, rampOpenAtEnd: true, markedDownbeats: [0, 1] },
            ],
            [
                'a rit. ended by "a tempo"',
                [soundTempo(120), words('rit.'), words('a tempo')],
                { printed: true, markedDownbeats: [0, 1, 2] },
            ],
            [
                'a rit. that reaches its four-bar limit at the last barline',
                [soundTempo(120), words('rit.'), '', '', ''],
                { printed: true, markedDownbeats: [0, 1] },
            ],
        ])('reads %s', (_name, leads, expected) => {
            expect(factsOf(...leads)).toEqual([{ ...none, ...expected }]);
        });

        it.each([
            ['a heading after the last note', '', 'Allegro', { worded: true, endsOnWord: true }],
            [
                'a heading after the last note that a number overrules',
                soundTempo(120),
                'Allegro',
                { printed: true, worded: true, markedDownbeats: [0] },
            ],
            ['an "a tempo" after the last note as one in the next bar', '', 'a tempo', { lastRelativeBeforeRate: 1 }],
        ])('reads %s', (_name, lead, tail, expected) => {
            const xml = wrap(bar(ATTRS_44 + lead).replace('</measure>', `${words(tail)}</measure>`));
            expect(parseMusicXmlString(xml).movementTempos).toEqual([{ ...none, ...expected }]);
        });

        it('keeps each movement apart, with the bar it starts on', () => {
            const movement = (...leads: string[]): Buffer => {
                const zip = new AdmZip();
                zip.addFile('score.xml', Buffer.from(wrap(leads.map((lead) => bar(ATTRS_44 + lead)).join(''))));
                return zip.toBuffer();
            };
            expect(
                parseMxlFiles([
                    movement(words('Allegro'), ''),
                    movement(words('a tempo'), soundTempo(90), words('rit.')),
                ]).movementTempos,
            ).toEqual([
                { ...none, worded: true, markedDownbeats: [0] },
                {
                    firstMeasure: 2,
                    printed: true,
                    worded: false,
                    lastRelativeBeforeRate: 2,
                    markedDownbeats: [2, 3, 4],
                    endsOnWord: false,
                    rampOpenAtEnd: true,
                },
            ]);
        });
    });

    it('emits a fermata as a hold at the note it sits over, leaving the note alone', () => {
        const score = parseMusicXmlString(
            wrap(
                `<measure>${ATTRS_44}${note('C', 4, 8)}${note('E', 4, 8, '<notations><fermata/></notations>')}</measure>`,
            ),
        );
        expect(score.holds).toEqual([{ tick: 960, beats: 2 }]);
        expect(score.notes.map((n) => n.d)).toEqual([plain(960), plain(960)]);
    });

    it('counts a fermata over a chord once', () => {
        const score = parseMusicXmlString(
            wrap(
                `<measure>${ATTRS_44}${note('C', 4, 16, '<notations><fermata/></notations>')}` +
                    `<note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>16</duration><voice>1</voice><notations><fermata/></notations></note></measure>`,
            ),
        );
        expect(score.holds).toHaveLength(1);
    });
});

describe('rest fermata', () => {
    const FERMATA = '<notations><fermata/></notations>';
    const attrs = (divisions: number, beats = 4): string =>
        `<attributes><divisions>${divisions}</divisions><time><beats>${beats}</beats><beat-type>4</beat-type></time></attributes>`;
    const rest = (duration: number, extra = '', voice = 1): string =>
        `<note><rest/><duration>${duration}</duration><voice>${voice}</voice>${extra}</note>`;
    const ticketBar = (extra: string): string =>
        wrap(`<measure number="1">${attrs(12)}${note('C', 4, 7)}${rest(12, extra)}${note('E', 4, 29)}</measure>`);
    const oneBar = (content: string): string => wrap(`<measure number="1">${ATTRS_44}${content}</measure>`);
    const restHoldsOf = (xml: string): MusicalScore['restHolds'] => parseMusicXmlString(xml).restHolds;

    it('records the pause at the rest and leaves every attack where it is written', () => {
        const marked = parseMusicXmlString(ticketBar(FERMATA));
        expect(marked.restHolds).toEqual([{ tick: 280, beats: 1 }]);
        expect(marked.notes.map((n) => n.t)).toEqual([0, 760]);
        expect(marked.notes).toEqual(parseMusicXmlString(ticketBar('')).notes);
    });

    it('changes nothing else in the score, nor the ScoreData built from it', () => {
        const marked = parseMusicXmlString(ticketBar(FERMATA));
        const unmarked = parseMusicXmlString(ticketBar(''));
        expect(unmarked.restHolds).toEqual([]);
        expect({ ...marked, restHolds: [] }).toStrictEqual(unmarked);
        expect(buildScoreData(marked, null)).toStrictEqual(buildScoreData(unmarked, null));
    });

    it('holds a whole-measure rest for the length of its bar', () => {
        const xml = wrap(
            `<measure number="1">${attrs(4, 3)}<note><rest measure="yes"/><duration>12</duration><voice>1</voice>${FERMATA}</note></measure>`,
        );
        expect(restHoldsOf(xml)).toEqual([{ tick: 0, beats: 3 }]);
    });

    it.each([
        ['a short rest up to half a beat', 4, 1, 0.5],
        ['a long rest down to four beats', 6, 24, 4],
    ])('clamps %s', (_name, beats, duration, expected) => {
        const fill = beats * 4 - duration;
        const xml = wrap(
            `<measure number="1">${attrs(4, beats)}${rest(duration, FERMATA)}${fill > 0 ? note('C', 4, fill) : ''}</measure>`,
        );
        expect(restHoldsOf(xml)).toEqual([{ tick: 0, beats: expected }]);
    });

    it.each([
        ['<fermata>', '<notations><fermata/><fermata type="inverted"/></notations>'],
        ['<notations>', FERMATA + FERMATA],
    ])('counts a repeated %s once', (_name, extra) => {
        expect(restHoldsOf(ticketBar(extra))).toEqual([{ tick: 280, beats: 1 }]);
    });

    it.each([
        ['first', 4, 8],
        ['last', 8, 4],
    ])('keeps the longest of simultaneous voices when the shorter is written %s', (_name, upper, lower) => {
        const voice = (n: number, duration: number): string => rest(duration, FERMATA, n) + rest(16 - duration, '', n);
        const xml = oneBar(`${voice(1, upper)}<backup><duration>16</duration></backup>${voice(2, lower)}`);
        expect(restHoldsOf(xml)).toEqual([{ tick: 0, beats: 2 }]);
    });

    it('keeps pitched holds apart from rest holds', () => {
        const bar = (extra: string): string => oneBar(note('C', 4, 8, FERMATA) + rest(4, extra) + note('E', 4, 4));
        const score = parseMusicXmlString(bar(FERMATA));
        expect(score.holds).toEqual([{ tick: 0, beats: 2 }]);
        expect(score.holds).toEqual(parseMusicXmlString(bar('')).holds);
        expect(score.restHolds).toEqual([{ tick: 960, beats: 1 }]);
    });

    it('places each movement on the combined timeline', () => {
        const zip = new AdmZip();
        zip.addFile('score.xml', Buffer.from(ticketBar(FERMATA)));
        const file = zip.toBuffer();
        expect(parseMxlFiles([file, file]).restHolds).toEqual([
            { tick: 280, beats: 1 },
            { tick: 2200, beats: 1 },
        ]);
    });

    const timed = (duration: string): string => `<note><rest/>${duration}<voice>1</voice>${FERMATA}</note>`;
    it.each([
        ['an unmarked rest', rest(4)],
        ['a hidden note', `<note print-object="no"><rest/><duration>4</duration>${FERMATA}</note>`],
        ['a hidden <rest>', `<note><rest print-object="no"/><duration>4</duration>${FERMATA}</note>`],
        ['a hidden <notations>', rest(4, '<notations print-object="no"><fermata/></notations>')],
        ['a hidden <fermata>', rest(4, '<notations><fermata print-object="no"/></notations>')],
        ['a cue rest', `<note><cue/><rest/><duration>4</duration>${FERMATA}</note>`],
        ['a grace rest', `<note><grace/><rest/><duration>4</duration>${FERMATA}</note>`],
        ['a missing duration', timed('')],
        ['an empty duration', timed('<duration/>')],
        ['a worded duration', timed('<duration>abc</duration>')],
        ['a duration with trailing text', timed('<duration>4abc</duration>')],
        ['a zero duration', timed('<duration>0</duration>')],
        ['a negative duration', timed('<duration>-4</duration>')],
        ['a barline fermata', `${rest(4)}<barline location="right"><fermata/></barline>`],
        [
            'a worded direction',
            `<direction><direction-type><words>fermata</words></direction-type></direction>${rest(4)}`,
        ],
    ])('ignores %s', (_name, content) => {
        expect(restHoldsOf(oneBar(content + note('C', 4, 12)))).toEqual([]);
    });

    it('ignores a rest in a secondary part', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 5, 16)}</measure>`,
            `<part id="P2"><measure number="1">${ATTRS_44}${rest(4, FERMATA)}${note('C', 3, 12)}</measure></part>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.notes.map((n) => [n.p, n.h])).toEqual([
            [72, 0],
            [48, 1],
        ]);
        expect(score.restHolds).toEqual([]);
    });
});

describe('repeat structure', () => {
    const bl = (inner: string, loc = 'right') => `<barline location="${loc}">${inner}</barline>`;

    it('records forward and backward repeats with their pass count', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${bl('<repeat direction="forward"/>', 'left')}${note('C', 4, 16)}</measure>` +
                `<measure number="2">${note('D', 4, 16)}${bl('<repeat direction="backward" times="3"/>')}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.repeats[0]).toMatchObject({ repeatForward: true, repeatBackward: false });
        expect(score.repeats[1]).toMatchObject({ repeatBackward: true, repeatTimes: 3 });
    });

    it('reads volta brackets, including a comma-separated pass list', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 16)}</measure>` +
                `<measure number="2">${bl('<ending number="1, 3" type="start"/>', 'left')}${note('D', 4, 16)}${bl('<ending number="1, 3" type="stop"/>')}</measure>`,
        );
        const score = parseMusicXmlString(xml);
        expect(score.repeats[1]).toMatchObject({ endingStart: [1, 3], endingStop: true });
    });

    it('treats a discontinued bracket as a stop', () => {
        const xml = wrap(
            `<measure number="1">${ATTRS_44}${note('C', 4, 16)}${bl('<ending number="2" type="discontinue"/>')}</measure>`,
        );
        expect(parseMusicXmlString(xml).repeats[0]).toMatchObject({ endingStop: true });
    });

    describe('repeat counts through score construction', () => {
        const FORWARD = bl('<repeat direction="forward"/>', 'left');
        const backward = (times?: string): string =>
            bl(`<repeat direction="backward"${times === undefined ? '' : ` times="${times}"`}/>`);
        const attrs = (beats: number): string =>
            `<attributes><divisions>4</divisions><time><beats>${beats}</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>`;
        const quarters = (steps: string, octave: number, staff: number): string =>
            [...steps].map((step) => note(step, octave, 4, `<staff>${staff}</staff>`)).join('');
        const pianoBar = (right: string, left: string): string =>
            `${quarters(right, 5, 1)}<backup><duration>${right.length * 4}</duration></backup>${quarters(left, 3, 2)}`;
        const measure = (body: string, attributes = '', number = 1): string =>
            `<measure number="${number}">${attributes}${body}</measure>`;
        const build = (measures: string) => buildScoreData(parseMusicXmlString(wrap(measures)), null);
        const order = (measures: string) => build(measures).measures.map((m) => m.srcIndex);

        const SKIPPED_NOTE = '<note><pitch><step>A</step><octave>5</octave></pitch><voice>1</voice></note>';
        const section = (open: string, close: string, attributes = ''): string =>
            measure(open + pianoBar('CDEF', 'CGEG'), attributes) +
            measure(pianoBar('GFED', 'BGDG') + SKIPPED_NOTE + close);
        const written = (sections: number) =>
            build(Array.from({ length: sections }, (_, i) => section('', '', i === 0 ? attrs(4) : '')).join(''));
        const expectWrittenOnce = (score: ReturnType<typeof build>, sections: number) => {
            const plainScore = written(sections);
            expect(plainScore.warnings).toEqual(expect.arrayContaining(['missing_duration', 'no_geometry']));
            expect(score).toEqual({
                ...plainScore,
                warnings: expect.arrayContaining([...plainScore.warnings, 'repeats_ignored']),
            });
            expect(score.warnings).toHaveLength(plainScore.warnings.length + 1);
            expect(score.measures.map((m) => m.srcIndex)).toEqual(Array.from({ length: sections * 2 }, (_, i) => i));
            expect(score.totalTicks).toBe(sections * 2 * 1920);
            expect(score.notes.filter((n) => n.h === 0)).toHaveLength(sections * 8);
            expect(score.notes.filter((n) => n.h === 1)).toHaveLength(sections * 8);
        };

        const UNSUPPORTED = ['0', '1', '17', '99999999999999999999999999', '', '   ', '3x', '2.5', '-2'];

        it.each(UNSUPPORTED)('plays the written bars once and keeps the warning for times="%s"', (times) => {
            expectWrittenOnce(build(section(FORWARD, backward(times), attrs(4))), 1);
        });

        it.each(UNSUPPORTED)('falls back for the whole score when one section has times="%s"', (times) => {
            const bad = backward(times);
            expectWrittenOnce(build(section(FORWARD, bad, attrs(4)) + section(FORWARD, backward())), 2);
            expectWrittenOnce(build(section(FORWARD, backward(), attrs(4)) + section(FORWARD, bad)), 2);
        });

        it.each([[backward('17') + backward('3')], [backward('3') + backward('17')], [backward('17') + backward()]])(
            'keeps an unsupported count when a bar has two backward repeats: %s',
            (close) => {
                expectWrittenOnce(build(section(FORWARD, close, attrs(4))), 1);
            },
        );

        it.each([
            [undefined, 2],
            ...Array.from({ length: 15 }, (_, i): [string, number] => [String(i + 2), i + 2]),
            [' 3 ', 3],
            ['&#9;3&#10;', 3],
            ['+3', 3],
            ['03', 3],
            [' +0016 ', 16],
        ])('performs times=%j as %i passes', (times, passes) => {
            const score = build(section(FORWARD, backward(times), attrs(4)));
            expect(score.measures.map((m) => m.srcIndex)).toEqual(Array.from({ length: passes }, () => [0, 1]).flat());
            expect(score.totalTicks).toBe(passes * 2 * 1920);
            expect(score.notes).toHaveLength(passes * 16);
            expect(score.warnings).toContain('repeats_unrolled');
            expect(score.warnings).not.toContain('repeats_ignored');
        });

        it('performs a one-bar section sixteen times', () => {
            const score = build(measure(FORWARD + pianoBar('CDEF', 'CGEG') + backward('16'), attrs(4)));
            expect(score.measures.map((m) => m.srcIndex)).toEqual(Array.from({ length: 16 }, () => 0));
            expect(score.measures.map((m) => m.tick)).toEqual(Array.from({ length: 16 }, (_, i) => i * 1920));
            expect(score.warnings).toContain('repeats_unrolled');
        });

        it('performs a repeated 3/4 section on 3/4 bar lengths', () => {
            const score = build(
                measure(FORWARD + pianoBar('CDE', 'CGE'), attrs(3)) + measure(pianoBar('FED', 'BGD') + backward('3')),
            );
            expect(score.measures.map((m) => m.srcIndex)).toEqual([0, 1, 0, 1, 0, 1]);
            expect(score.measures.map((m) => m.dTicks)).toEqual(Array.from({ length: 6 }, () => 1440));
            expect(score.totalTicks).toBe(6 * 1440);
        });

        it('returns to the top, but not into a pickup, without a forward repeat', () => {
            const body = pianoBar('CDEF', 'CGEG');
            expect(order(measure(body, attrs(4)) + measure(body + backward()))).toEqual([0, 1, 0, 1]);

            const pickup = `<measure number="0" implicit="yes">${attrs(4)}${quarters('G', 4, 1)}</measure>`;
            expect(order(pickup + measure(body) + measure(body + backward('3'), '', 2))).toEqual([0, 1, 2, 1, 2, 1, 2]);
        });

        it('takes endings in turn and keeps the written bars when no pass reaches one', () => {
            const body = pianoBar('CDEF', 'CGEG');
            const volta = (number: string, close = ''): string =>
                measure(
                    bl(`<ending number="${number}" type="start"/>`, 'left') +
                        body +
                        bl(`<ending number="${number}" type="stop"/>${close}`),
                );
            const opening = measure(FORWARD + body, attrs(4));
            const back = (times = ''): string => `<repeat direction="backward"${times}/>`;

            expect(order(opening + volta('1', back()) + volta('2'))).toEqual([0, 1, 0, 2]);
            expect(order(opening + volta('1, 2', back(' times="3"')) + volta('3'))).toEqual([0, 1, 0, 1, 0, 2]);

            const unmatched = build(opening + volta('1', back()) + volta('3'));
            expect(unmatched.measures.map((m) => m.srcIndex)).toEqual([0, 1, 2]);
            expect(unmatched.warnings).toContain('repeats_ignored');
            expect(unmatched.warnings).not.toContain('repeats_unrolled');
        });
    });
});

describe('complementary short bars', () => {
    const attrs = (num: number, den: number): string =>
        `<attributes><divisions>4</divisions><time><beats>${num}</beats><beat-type>${den}</beat-type></time></attributes>`;
    const FORWARD = '<barline location="left"><repeat direction="forward"/></barline>';
    const BACKWARD = '<barline location="right"><repeat direction="backward"/></barline>';

    interface Bar {
        ticks: number;
        implicit?: boolean;
        forward?: boolean;
        backward?: boolean;
        meter?: readonly [number, number];
    }

    const movement = (bars: Bar[], num = 4, den = 4): string =>
        wrap(
            bars
                .map(
                    ({ ticks, implicit, forward, backward, meter }, i) =>
                        `<measure number="${i + 1}"${implicit ? ' implicit="yes"' : ''}>${meter ? attrs(...meter) : i === 0 ? attrs(num, den) : ''}` +
                        `${forward ? FORWARD : ''}${note('C', 4, ticks / 120)}${backward ? BACKWARD : ''}</measure>`,
                )
                .join(''),
        );

    const lengths = (score: { measures: Array<{ dTicks: number }> }): number[] => score.measures.map((m) => m.dTicks);
    const sum = (ticks: number[]): number => ticks.reduce((total, t) => total + t, 0);

    it.each([
        { meter: [4, 4] as const, ticks: [480, 1920, 1920, 1440] },
        { meter: [6, 8] as const, ticks: [240, 1440, 1200] },
    ])('keeps a closing bar that completes the opening pickup in $meter', ({ meter, ticks }) => {
        const score = parseMusicXmlString(
            movement(
                ticks.map((t, i) => ({ ticks: t, implicit: i === 0 })),
                ...meter,
            ),
        );
        expect(lengths(score)).toEqual(ticks);
        expect(score.totalTicks).toBe(sum(ticks));
        expect(score.warnings).not.toContain('measure_underfull');
    });

    it.each([
        { opening: 'a forward repeat', second: { ticks: 480, forward: true } },
        { opening: 'an implicit pickup', second: { ticks: 480, implicit: true } },
    ])('keeps both halves of a split-measure repeat when the second opens with $opening', ({ second }) => {
        const score = parseMusicXmlString(
            movement([{ ticks: 1920 }, { ticks: 1440, backward: true }, second, { ticks: 1920 }]),
        );
        expect(lengths(score)).toEqual([1920, 1440, 480, 1920]);
        expect(score.totalTicks).toBe(5760);
        expect(score.warnings).not.toContain('measure_underfull');

        const built = buildScoreData(score, null);
        expect(lengths(built)).toEqual([1920, 1440, 1920, 1440, 480, 1920]);
        expect(built.totalTicks).toBe(9120);
        expect(built.warnings).not.toContain('measure_underfull');
    });

    it.each([
        {
            name: 'an interior bar',
            bars: [{ ticks: 1920 }, { ticks: 1440 }, { ticks: 1920 }],
            expected: [1920, 1920, 1920],
        },
        {
            name: 'a closing bar that does not complete the pickup',
            bars: [{ ticks: 480, implicit: true }, { ticks: 1920 }, { ticks: 960 }],
            expected: [480, 1920, 1920],
        },
        {
            name: 'a closing bar with no opening pickup',
            bars: [{ ticks: 1920 }, { ticks: 1920 }, { ticks: 1440 }],
            expected: [1920, 1920, 1920],
        },
        {
            name: 'a closing bar whose complement is a short first bar that is not a pickup',
            bars: [{ ticks: 480 }, { ticks: 1920 }, { ticks: 1440 }],
            expected: [1920, 1920, 1920],
        },
        {
            name: 'an interior bar that completes the pickup',
            bars: [{ ticks: 480, implicit: true }, { ticks: 1440 }, { ticks: 1920 }],
            expected: [480, 1920, 1920],
        },
        {
            name: 'a split repeat whose halves overshoot one bar',
            bars: [{ ticks: 1920 }, { ticks: 1440, backward: true }, { ticks: 960, forward: true }, { ticks: 1920 }],
            expected: [1920, 1920, 1920, 1920],
        },
        {
            name: 'complementary neighbours with no repeat between them',
            bars: [{ ticks: 1920 }, { ticks: 1440 }, { ticks: 480 }, { ticks: 1920 }],
            expected: [1920, 1920, 1920, 1920],
        },
        {
            name: 'a backward repeat followed by a plain short bar',
            bars: [{ ticks: 1920 }, { ticks: 1440, backward: true }, { ticks: 480 }, { ticks: 1920 }],
            expected: [1920, 1920, 1920, 1920],
        },
        {
            name: 'a closing bar that fills up with a pickup in a shorter meter',
            bars: [{ ticks: 480, implicit: true, meter: [3, 4] }, { ticks: 1920, meter: [4, 4] }, { ticks: 1440 }],
            expected: [480, 1920, 1920],
        },
        {
            name: 'a closing bar that fills up with a full opening bar in a shorter meter',
            bars: [{ ticks: 960, implicit: true, meter: [2, 4] }, { ticks: 1920, meter: [4, 4] }, { ticks: 960 }],
            expected: [960, 1920, 1920],
        },
    ] satisfies Array<{ name: string; bars: Bar[]; expected: number[] }>)('still pads $name', ({ bars, expected }) => {
        const score = parseMusicXmlString(movement(bars));
        expect(lengths(score)).toEqual(expected);
        expect(score.warnings).toContain('measure_underfull');
    });

    it('keeps a closing bar that completes the pickup after the meter changes and returns', () => {
        const ticks = [480, 1440, 1920, 1440];
        const score = parseMusicXmlString(
            movement([
                { ticks: 480, implicit: true },
                { ticks: 1440, meter: [3, 4] },
                { ticks: 1920, meter: [4, 4] },
                { ticks: 1440 },
            ]),
        );
        expect(lengths(score)).toEqual(ticks);
        expect(score.warnings).not.toContain('measure_underfull');
    });

    describe('across page ranges read in parallel', () => {
        interface PagedBar extends Bar {
            opensMovement?: boolean;
        }
        const FULL: PagedBar = { ticks: 1920 };
        const PICKUP: PagedBar = { ticks: 480, implicit: true };

        const mxl = (bars: Bar[]): Buffer => {
            const zip = new AdmZip();
            zip.addFile('score.xml', Buffer.from(movement(bars), 'utf8'));
            return zip.toBuffer();
        };

        const read = (pages: PagedBar[][], sheets: { from: number; to: number }): ScoreDataPart => {
            const printed = pages.slice(sheets.from - 1, sheets.to);
            const movements: PagedBar[][] = [];
            for (const bar of printed.flat()) {
                if (bar.opensMovement || movements.length === 0) {
                    movements.push([]);
                }
                movements.at(-1)!.push(bar);
            }
            const geometry: OmrGeometry = {
                openingPickupSuspect: false,
                sheets: printed.map((bars, i) => ({
                    pageIndex: sheets.from - 1 + i,
                    widthPx: 1000,
                    heightPx: 1000,
                    systems: [{ y0: 0.1, y1: 0.2, staves: [], stacks: bars.map(() => ({ x0: 0, x1: 1, slots: [] })) }],
                })),
            };
            const musical = parseMxlFiles(movements.map(mxl));
            return {
                score: buildScoreData(musical, geometry),
                pages: 'pdf',
                sheets,
                openTiesAtEnd: musical.openTiesAtEnd,
                returnWithoutOpening: firstReturnWithoutOpening(musical.repeats),
                movementTempos: musical.movementTempos,
                tempoBars: musical.tempoBars,
                barFills: musical.barFills,
                noteWarningMeasures: musical.noteWarningMeasures,
            };
        };

        const readBothWays = (pages: PagedBar[][]) => {
            const parts = splitSheetRangesOverlapping(pages.length, 2, 1).map((sheets) => read(pages, sheets));
            const facts = ({ warnings, ...score }: ScoreDataPart['score']) => ({
                lengths: lengths(score),
                totalTicks: score.totalTicks,
                underfull: warnings.includes('measure_underfull'),
            });
            return {
                seam: seamIsUnsafe(parts),
                merged: facts(mergeScoreDataParts(parts)),
                serial: facts(read(pages, { from: 1, to: pages.length }).score),
            };
        };

        it.each([
            {
                name: 'a split repeat has one half on each side of the join',
                pages: [
                    [FULL, FULL],
                    [FULL, { ticks: 1440, backward: true }],
                    [{ ticks: 480, forward: true }, FULL],
                    [FULL],
                ],
            },
            {
                name: 'the first range ends on a short bar that completes the pickup',
                pages: [
                    [PICKUP, FULL],
                    [FULL, { ticks: 1440 }],
                    [FULL, FULL],
                    [FULL, FULL],
                ],
            },
            {
                name: 'the closing bar completes a pickup only the first range can see',
                pages: [
                    [PICKUP, FULL],
                    [FULL, FULL],
                    [FULL, FULL],
                    [FULL, { ticks: 1440 }],
                ],
            },
            {
                name: 'the closing bar completes a short bar that only opens the second range',
                pages: [
                    [FULL, FULL],
                    [PICKUP, FULL],
                    [FULL, FULL],
                    [FULL, { ticks: 1440 }],
                ],
            },
            {
                name: 'the shared sheet has no music',
                pages: [[PICKUP, FULL], [], [FULL, FULL], [FULL, { ticks: 1440 }]],
            },
        ])('falls back to a full read when $name', ({ pages }) => {
            const { seam, merged, serial } = readBothWays(pages);
            expect(merged).not.toEqual(serial);
            expect(seam).toEqual({ unsafe: true, reasons: ['bar_padding_at_seam'] });
        });

        it.each([
            {
                name: 'a damaged bar on the last page',
                pages: [
                    [FULL, FULL],
                    [FULL, FULL],
                    [FULL, FULL],
                    [{ ticks: 1440 }, FULL],
                ],
                underfull: true,
            },
            {
                name: 'a damaged bar on the shared sheet',
                pages: [
                    [FULL, FULL],
                    [FULL, { ticks: 1440 }],
                    [FULL, FULL],
                    [FULL, FULL],
                ],
                underfull: true,
            },
            {
                name: 'a closing bar that does not complete the pickup',
                pages: [
                    [PICKUP, FULL],
                    [FULL, FULL],
                    [FULL, FULL],
                    [FULL, { ticks: 960 }],
                ],
                underfull: true,
            },
            {
                name: 'a split repeat across the first two pages',
                pages: [
                    [FULL, { ticks: 1440, backward: true }],
                    [{ ticks: 480, forward: true }, FULL],
                    [FULL, FULL],
                    [FULL],
                ],
                underfull: false,
            },
            {
                name: 'a split repeat across the last two pages',
                pages: [
                    [FULL],
                    [FULL],
                    [
                        { ticks: 1920, forward: true },
                        { ticks: 1440, backward: true },
                    ],
                    [{ ticks: 480, forward: true }, FULL],
                ],
                underfull: false,
            },
            {
                name: 'a movement that ends on the shared sheet before another opens',
                pages: [
                    [PICKUP, FULL],
                    [FULL, { ticks: 1440 }],
                    [{ ...PICKUP, opensMovement: true }, FULL],
                    [FULL, { ticks: 1440 }],
                ],
                underfull: false,
            },
        ])('merges the same bars as a full read for $name', ({ pages, underfull }) => {
            const { seam, merged, serial } = readBothWays(pages);
            expect(seam).toEqual({ unsafe: false, reasons: [] });
            expect(merged).toEqual(serial);
            expect(merged.underfull).toBe(underfull);
        });
    });
});

describe('explicit ties across overfull bars', () => {
    const START = '<tie type="start"/>';
    const STOP = '<tie type="stop"/>';
    const A5 = 81;

    const tone = (step: string, octave: number, duration: number, voice: number, extra = ''): string =>
        `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration>${extra}<voice>${voice}</voice><staff>${voice === 8 ? 2 : 1}</staff></note>`;
    const rest = (duration: number, voice: number): string =>
        `<note><rest/><duration>${duration}</duration><voice>${voice}</voice></note>`;
    const grace = (step: string, octave: number, voice: number): string =>
        `<note><grace/><pitch><step>${step}</step><octave>${octave}</octave></pitch><voice>${voice}</voice></note>`;
    const forward = (duration: number, voice = ''): string =>
        `<forward><duration>${duration}</duration>${voice}</forward>`;
    const backup = (duration: number): string => `<backup><duration>${duration}</duration></backup>`;
    const time = (beats: string): string => `<time><beats>${beats}</beats><beat-type>4</beat-type></time>`;
    const staffTime = (staff: number | string, beats: string): string =>
        time(beats).replace('<time>', `<time number="${staff}">`);
    const meter = (beats: string): string =>
        `<attributes><divisions>480</divisions>${time(beats)}<staves>2</staves></attributes>`;

    interface Fixture {
        opening: string;
        first: string;
        second: string;
        tied: string;
        tiedTicks: number;
        late: string;
        lateTicks: number;
        next: string;
        before: string;
        after: string;
        reversed: boolean;
    }

    /** Voice 8 runs `overrun` ticks past the barline while voice 7's A5 ends on it, tied to the next downbeat. */
    const fixture = (beats = 3, overrun = 240): Fixture => ({
        opening: meter(String(beats)),
        first: 'number="1"',
        second: 'number="2"',
        tied: tone('D', 5, 480, 7) + tone('A', 5, (beats - 1) * 480, 7, START),
        tiedTicks: beats * 480,
        late: tone('F', 3, 480, 8) + tone('B', 3, (beats - 1) * 480 + overrun, 8),
        lateTicks: beats * 480 + overrun,
        next: tone('A', 5, 720, 7, STOP) + tone('G', 5, beats * 480 - 720, 7),
        before: '',
        after: '',
        reversed: false,
    });

    const measuresOf = (f: Fixture): string => {
        const voices = f.reversed ? f.late + backup(f.lateTicks) + f.tied : f.tied + backup(f.tiedTicks) + f.late;
        return `${f.before}<measure ${f.first}>${f.opening}${voices}</measure><measure ${f.second}>${f.next}</measure>${f.after}`;
    };
    const parse = (over: Partial<Fixture> = {}, base = fixture()): MusicalScore =>
        parseMusicXmlString(wrap(measuresOf({ ...base, ...over })));

    const oneStaff = (measures: string): string => measures.replaceAll(/<staff>2<\/staff>|<staves>2<\/staves>/g, '');
    const partTwo = (measures: string): string => `<part id="P2">${measures}</part>`;

    const tiedNotes = (score: MusicalScore): Array<[number, number]> =>
        score.notes.filter((n) => n.p === A5 && n.h === 0).map((n) => [n.t, n.d]);
    const bridgedAtoms = (measureTies: MusicalScore['measureTies']): TieAtom[] =>
        (measureTies ?? []).flatMap(({ atoms }) => atoms.filter((atom) => atom.overrunBridge !== undefined));

    describe('duration', () => {
        it.each([
            ['no mark', '', 1728],
            ['tenuto', '<notations><articulations><tenuto/></articulations></notations>', 1920],
            ['staccato', '<notations><articulations><staccato/></articulations></notations>', 960],
        ])('sounds to the end of the stop, gated once by its %s', (_mark, closing, sounding) => {
            const next = tone('A', 5, 720, 7, STOP + closing) + tone('G', 5, 720, 7);
            expect(tiedNotes(parse({ next }))).toEqual([[480, sounding]]);
        });

        it.each([
            [3, false, 1920],
            [3, true, 1920],
            [4, false, 2400],
            [4, true, 2400],
        ])('spans the delay in %i/4 with the late voice written first: %s', (beats, reversed, notated) => {
            expect(tiedNotes(parse({ reversed }, fixture(beats)))).toEqual([[480, plain(notated)]]);
        });

        it.each([
            [2, 1680],
            [3, 1683],
            [480, 2160],
            [481, 1680],
        ])('turns an overrun of %i ticks into a notated span of %i', (overrun, notated) => {
            expect(tiedNotes(parse({}, fixture(3, overrun)))).toEqual([[480, plain(notated)]]);
        });

        it('trusts a clean meter printed after a damaged one', () => {
            const before = `<measure>${meter('3?')}${tone('C', 4, 1440, 7)}</measure>`;
            expect(tiedNotes(parse({ before }))).toEqual([[1920, plain(1920)]]);
        });

        it('trusts the same meter declared for each staff', () => {
            const opening = meter('3').replace(time('3'), staffTime(1, '3') + staffTime(2, '3'));
            expect(tiedNotes(parse({ opening }))).toEqual([[480, plain(1920)]]);
        });

        it('trusts a shared meter printed after one for a single staff', () => {
            const before = `<measure>${meter('4').replace('</time>', `</time>${staffTime(2, '3')}`)}${tone('C', 4, 1920, 7)}</measure>`;
            expect(tiedNotes(parse({ before }))).toEqual([[2400, plain(1920)]]);
        });

        it.each([
            ['after a gap', tone('G', 5, 240, 7) + tone('A', 5, 240, 7, START) + tone('A', 5, 240, 7, STOP), 2640, 480],
            ['straight away', tone('A', 5, 240, 7, START) + tone('A', 5, 480, 7, STOP), 2400, 720],
            [
                'in another voice',
                tone('G', 5, 720, 7) + backup(480) + tone('A', 5, 240, 6, START) + tone('A', 5, 240, 6, STOP),
                2640,
                480,
            ],
        ])('ignores a separate tie on its pitch that begins %s', (_when, later, at, notated) => {
            expect(tiedNotes(parse({ next: tone('A', 5, 720, 7, STOP) + later }))).toEqual([
                [480, plain(1920)],
                [at, plain(notated)],
            ]);
        });

        it('ignores a grace note of its pitch that sounds before it', () => {
            const tied = tone('D', 5, 480, 7) + grace('A', 5, 7) + tone('A', 5, 960, 7, START);
            expect(tiedNotes(parse({ tied }))).toEqual([
                [370, 110],
                [480, plain(1920)],
            ]);
        });
    });

    describe('overrun bridge', () => {
        const score = parse();

        it('marks the tie start alone and leaves the rest of the score as it was', () => {
            expect(bridgedAtoms(score.measureTies)).toEqual([score.measureTies?.[0]?.atoms[1]]);
            expect(score.measureTies?.[0]?.atoms[1]).toMatchObject({ p: A5, rel: 480, dur: 960, overrunBridge: 240 });
            expect(score.notes).toEqual([
                { t: 0, d: plain(480), p: 74, h: 0 },
                { t: 0, d: plain(480), p: 53, h: 1 },
                { t: 480, d: plain(1920), p: A5, h: 0 },
                { t: 480, d: plain(1200), p: 59, h: 1 },
                { t: 2400, d: plain(720), p: 79, h: 0 },
            ]);
            expect(score.measures).toEqual([
                { n: 1, tick: 0, dTicks: 1680 },
                { n: 2, tick: 1680, dTicks: 1440 },
            ]);
            expect(score.totalTicks).toBe(3120);
            expect(score.warnings).toEqual(['measure_overfull']);
        });

        const perform = ({ jump = false, delay = 0 } = {}) =>
            emitTiedNotes(
                dropUnreachedGraces(score.measureTies ?? [], [0, 1]).measureTies,
                score.measures.map(({ tick, dTicks }, src) => ({
                    src,
                    dTicks,
                    destTick: tick + delay * src,
                    seamBefore: jump && src === 1,
                    pass: 1,
                })),
                0,
            );

        it('survives dropUnreachedGraces and emitTiedNotes', () => {
            expect(perform().sort((a, b) => a.t - b.t || a.h - b.h || a.p - b.p)).toEqual(score.notes);
        });

        it('does not reach across a jump', () => {
            expect(
                perform({ jump: true })
                    .filter((n) => n.p === A5)
                    .map((n) => [n.t, n.d]),
            ).toEqual([
                [480, plain(960)],
                [1680, plain(720)],
            ]);
        });

        it('closes only the delay it was marked with', () => {
            expect(perform({ delay: 100 }).find((n) => n.p === A5)).toMatchObject({ t: 480, d: plain(1680) });
        });

        it('keeps the warnings of a second part after those of the lead', () => {
            const second = `<measure>${meter('3')}${tone('C', 3, 1440, 7)}<barline><repeat direction="backward"/></barline></measure><measure>${tone('D', 3, 1440, 7)}</measure>`;
            const { warnings } = parseMusicXmlString(wrap(oneStaff(measuresOf(fixture())), partTwo(oneStaff(second))));
            expect(warnings).toEqual(['measure_overfull', 'repeats_ignored']);
        });

        it('survives parseMxlFiles', () => {
            const zip = new AdmZip();
            zip.addFile('score.xml', Buffer.from(wrap(measuresOf(fixture())), 'utf8'));
            const imported = parseMxlFiles([zip.toBuffer()]);
            expect(imported.notes).toEqual(score.notes);
            expect(bridgedAtoms(imported.measureTies)).toMatchObject([{ part: '0:0', p: A5, overrunBridge: 240 }]);
        });
    });

    describe('left as written', () => {
        const { tied, next } = fixture();
        const barline = (inner: string): string => `<barline>${inner}</barline>`;
        const lateAttack = (between: string): string =>
            tone('F', 3, 480, 8) + tone('B', 3, 960, 8) + between + tone('C', 4, 240, 8);
        const filler = (lengths: number[]): string =>
            lengths.map((ticks) => `<measure>${tone('C', 4, ticks, 7)}</measure>`).join('');

        it.each<[string, Partial<Fixture>, number?]>([
            ['a pickup bar', { first: 'number="0" implicit="yes"' }],
            ['a stop in a bar outside the count', { second: 'number="2" implicit="yes"' }],
            ['a damaged meter', { opening: meter('3?') }],
            [
                'a damaged meter in an earlier bar',
                { before: `<measure>${meter('3?')}${tone('C', 4, 1440, 7)}</measure>`, opening: '' },
            ],
            [
                'a damaged meter that the next bar mends',
                { opening: meter('3?'), next: `<attributes>${time('3')}</attributes>${next}` },
            ],
            ['two meters at once', { opening: meter('3').replace('</time>', `</time>${time('4')}`) }],
            [
                'a meter printed inside the bar',
                { tied: tied.replace('</note>', `</note><attributes>${time('3')}</attributes>`) },
            ],
            [
                'an unreadable meter on the next bar',
                { next: `<attributes><time><senza-misura/></time></attributes>${next}` },
            ],
            [
                'a meter for the other staff only',
                {
                    before: `<measure>${meter('4')}${tone('C', 4, 1920, 7)}</measure>`,
                    opening: `<attributes>${staffTime(2, '3')}</attributes>`,
                },
            ],
            [
                'a different meter for each staff',
                { opening: meter('3').replace(time('3'), staffTime(1, '3') + staffTime(2, '4')) },
            ],
            ['a meter for an unreadable staff', { opening: meter('3').replace('<time>', '<time number="?">') }],
            ['a suspect meter', { after: filler([1500, 1510, 1520, 1530, 1540, 1550, 1560, 1570]) }],
            ['a rest in its own voice', { tied: tied + rest(240, 7), tiedTicks: 1680 }],
            ['a named forward in its own voice', { tied: tied + forward(240, '<voice>7</voice>'), tiedTicks: 1680 }],
            ['an unnamed forward', { tied: tied + forward(240), tiedTicks: 1680 }],
            ['a grace note after it', { tied: tied + grace('C', 5, 7) }],
            ['a grace note before the stop', { next: grace('C', 5, 7) + next }],
            ['only a rest overrunning', { late: tone('F', 3, 480, 8) + tone('B', 3, 960, 8) + rest(240, 8) }],
            [
                'a silence inside the overrun',
                { late: tone('F', 3, 480, 8) + tone('B', 3, 960, 8) + rest(120, 8) + tone('C', 4, 120, 8) },
            ],
            ['its pitch in the late voice', { late: tone('F', 3, 480, 8) + tone('A', 5, 1200, 8) }],
            ['a grace note of its pitch in the late voice', { late: lateAttack(grace('A', 5, 8)) }],
            ['its pitch attacked during the stop', { next: next + backup(960) + tone('A', 5, 240, 8) }],
            [
                'a grace note of its pitch as the stop ends',
                { next: next.replace('</note>', `</note>${grace('A', 5, 7)}`) },
            ],
            [
                'a grace note of its pitch sounding as it begins',
                { late: tone('F', 3, 500, 8) + grace('A', 5, 8) + tone('B', 3, 1180, 8) },
            ],
            [
                'a grace note of its pitch crushed into the stop from a later beat',
                { next: next + backup(1440) + tone('F', 4, 760, 8) + grace('A', 5, 8) + tone('E', 4, 680, 8) },
            ],
            [
                'a grace note of its pitch crushed into the stop from the bar after',
                {
                    next: tone('A', 5, 1440, 7, STOP),
                    after: `<measure>${grace('A', 5, 7)}${tone('C', 5, 1440, 7)}</measure>`,
                },
                2400,
            ],
            ['a second stop', { next: tone('A', 5, 720, 7, STOP) + tone('A', 5, 720, 7, STOP) }],
            ['a stop that starts another tie', { next: next.replace(STOP, STOP + START) }],
            ['a start that stops another tie', { tied: tied.replace(START, STOP + START) }],
            ['a start for one pass', { tied: tied.replace(START, '<tie type="start" time-only="1"/>') }],
            ['a stop for one pass', { next: next.replace(STOP, '<tie type="stop" time-only="1"/>') }],
            ['a start for unreadable passes', { tied: tied.replace(START, '<tie type="start" time-only="?"/>') }],
            ['a stop for unreadable passes', { next: next.replace(STOP, '<tie type="stop" time-only="?"/>') }],
            ['a stop after the downbeat', { next: rest(240, 7) + next }],
            [
                'a tie start that ends before the barline',
                { tied: tone('D', 5, 480, 7) + tone('A', 5, 720, 7, START) + rest(240, 7) },
                1440,
            ],
            ['a forward repeat', { next: next + barline('<repeat direction="forward"/>') }],
            ['a backward repeat', { next: next + barline('<repeat direction="backward"/>') }],
            ['an ending', { next: barline('<ending number="1" type="start"/>') + next }],
            ['an ending that only stops', { next: next + barline('<ending number="1" type="stop"/>') }],
        ])('with %s', (_control, over, notated = 1680) => {
            const score = parse(over);
            expect(bridgedAtoms(score.measureTies)).toEqual([]);
            expect(tiedNotes(score).map(([, d]) => d)).toContain(plain(notated));
        });

        it('with a corrected meter', () => {
            const fourFour = fixture(4);
            const score = parse({ opening: meter('3'), after: filler(Array(8).fill(1920)) }, fourFour);
            expect(score.warnings).toContain('meter_corrected');
            expect(bridgedAtoms(score.measureTies)).toEqual([]);
            expect(tiedNotes(score)).toEqual([[480, plain(2160)]]);
        });

        it.each([
            ['voice', '<voice>7<', '<voice>9<'],
            ['staff', '<staff>1<', '<staff>3<'],
        ])('with the stop in another %s', (_where, from, to) => {
            const score = parse({ next: next.replaceAll(from, to) });
            expect(bridgedAtoms(score.measureTies)).toEqual([]);
            expect(score.notes.filter((n) => n.p === A5).map((n) => [n.t, n.d])).toEqual([
                [480, plain(960)],
                [1680, plain(720)],
            ]);
        });

        const beside = (pitch: [string, number]): MusicalScore =>
            parseMusicXmlString(
                wrap(
                    oneStaff(measuresOf(fixture())),
                    partTwo(
                        oneStaff(
                            `<measure>${meter('3')}${tone('C', 3, 1440, 7)}</measure><measure>${tone(...pitch, 1440, 7)}</measure>`,
                        ),
                    ),
                ),
            );

        it('with its pitch sounding in the other part', () => {
            expect(tiedNotes(beside(['C', 3]))).toEqual([[480, plain(1920)]]);
            expect(tiedNotes(beside(['A', 5]))).toEqual([[480, plain(1680)]]);
        });

        it.each([
            ['held over from the bar before', tone('C', 3, 1440, 7) + tone('A', 5, 240, 7), 2160],
            ['not sounding', tone('C', 3, 1440, 7) + tone('B', 5, 240, 7), 2400],
        ])('with its pitch in the other part %s', (_where, spill, notated) => {
            const lead = measuresOf({
                ...fixture(),
                before: `<measure>${meter('3')}${tone('C', 5, 1440, 7)}</measure>`,
                tied: tone('A', 5, 1440, 7, START),
            });
            const other = `<measure>${meter('3')}${spill}</measure><measure>${tone('C', 3, 1440, 7)}</measure><measure>${tone('D', 3, 1440, 7)}</measure>`;
            const score = parseMusicXmlString(wrap(oneStaff(lead), partTwo(oneStaff(other))));
            expect(tiedNotes(score)).toEqual([[1440, plain(notated)]]);
        });

        it('with its pitch held by an unfinished tie in the other part', () => {
            const other = `<measure>${meter('3')}${tone('A', 5, 480, 7, START)}</measure><measure>${tone('C', 3, 1440, 7)}</measure>`;
            const score = parseMusicXmlString(wrap(oneStaff(measuresOf(fixture())), partTwo(oneStaff(other))));
            expect(tiedNotes(score)).toEqual([[480, plain(1680)]]);
        });

        it('in a part that follows another part’s barlines', () => {
            const lead = `<measure>${meter('3')}${tone('C', 4, 240, 7).repeat(7)}</measure><measure>${tone('C', 4, 480, 7).repeat(3)}</measure>`;
            const score = parseMusicXmlString(wrap(oneStaff(lead), partTwo(oneStaff(measuresOf(fixture())))));
            expect(bridgedAtoms(score.measureTies)).toEqual([]);
            expect(score.notes.filter((n) => n.p === A5)).toEqual([{ t: 480, d: plain(1680), p: A5, h: 1 }]);
        });
    });
});

describe('tie stops that play again', () => {
    const CODE = 'check_tie_stop';
    const START = '<tie type="start"/>';
    const STOP = '<tie type="stop"/>';
    const attrs = (beats: number, beatType: number): string =>
        `<attributes><divisions>480</divisions><time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time><staves>1</staves></attributes>`;
    const TWO_FOUR = attrs(2, 4);
    const GRAND = TWO_FOUR.replace('<staves>1<', '<staves>2<');
    const rest = (duration: number): string => `<note><rest/><duration>${duration}</duration><voice>1</voice></note>`;
    const tone = (
        step: string,
        duration: number,
        { tie = '', octave = 4, voice = 1, staff = 1, chord = '', mark = '' } = {},
    ): string =>
        `<note>${chord}<pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration>${tie}<voice>${voice}</voice><staff>${staff}</staff>${mark}</note>`;
    const bars = (...inner: string[]): string =>
        inner.map((music, i) => `<measure number="${i + 1}">${music}</measure>`).join('');
    const flags = (warnings: readonly string[]): string[] => warnings.filter((code) => code === CODE);

    const stopBar = tone('C', 480, { tie: STOP }) + rest(480);
    const reproduction = bars(TWO_FOUR + rest(960), stopBar);
    const severalBars = bars(
        TWO_FOUR + rest(960),
        stopBar,
        tone('E', 480, { tie: STOP }) + tone('E', 480),
        tone('G', 960, { tie: STOP }),
    );
    const held = TWO_FOUR + rest(480) + tone('C', 480, { tie: START });

    it.each([
        ['with no start', wrap(reproduction), [[960, 60]]],
        [
            'in several bars',
            wrap(severalBars),
            [
                [960, 60],
                [1920, 64],
                [2400, 64],
                [2880, 67],
            ],
        ],
        [
            'after a start on another pitch',
            wrap(bars(TWO_FOUR + rest(480) + tone('D', 480, { tie: START }), stopBar)),
            [
                [480, 62],
                [960, 60],
            ],
        ],
        [
            'on one note of a chord',
            wrap(bars(held, tone('C', 960, { tie: STOP }) + tone('E', 960, { tie: STOP, chord: '<chord/>' }))),
            [
                [480, 60],
                [960, 64],
            ],
        ],
        [
            'in the second part',
            wrap(
                bars(TWO_FOUR + tone('C', 960, { octave: 5 }), tone('D', 960, { octave: 5 })),
                `<part id="P2">${bars(TWO_FOUR + rest(960), tone('C', 960, { tie: STOP, octave: 3 }))}</part>`,
            ),
            [
                [0, 72],
                [960, 74],
                [960, 48],
            ],
        ],
        [
            'in 5/8',
            wrap(bars(attrs(5, 8) + rest(1200), tone('C', 720, { tie: STOP }) + tone('D', 480))),
            [
                [1200, 60],
                [1920, 62],
            ],
        ],
        [
            'beside a sound that rules a da capo out',
            wrap(bars(TWO_FOUR + rest(960), `<sound dacapo="no"/>${stopBar}`)),
            [[960, 60]],
        ],
    ])('flags a stop %s once', (_, xml, attacks) => {
        const score = parseMusicXmlString(xml);
        expect(score.notes.map((n) => [n.t, n.p])).toEqual(attacks);
        expect(flags(score.warnings)).toEqual([CODE]);
        expect(flags(buildScoreData(score, null).warnings)).toEqual([CODE]);
    });

    it.each([
        ['one reattack', reproduction, [{ t: 960, d: plain(480), p: 60, h: 0 }], 1920],
        [
            'reattacks in several bars',
            severalBars.replace(
                '<measure number="2">',
                '<measure number="2"><direction><direction-type><dynamics><f/></dynamics></direction-type></direction>',
            ),
            [
                { t: 960, d: plain(480), p: 60, h: 0, v: 0.82 },
                { t: 1920, d: plain(480), p: 64, h: 0, v: 0.82 },
                { t: 2400, d: plain(480), p: 64, h: 0, v: 0.82 },
                { t: 2880, d: plain(960), p: 67, h: 0, v: 0.82 },
            ],
            3840,
        ],
    ])('only adds the warning to %s', (_, music, notes, totalTicks) => {
        const score = parseMusicXmlString(wrap(music));
        for (const read of [score, buildScoreData(score, null)]) {
            expect(read.notes).toEqual(notes);
            expect(read.totalTicks).toBe(totalTicks);
        }
        expect(score.warnings).toEqual(['single_staff_all_rh', CODE]);
        expect(buildScoreData(score, null).warnings).toEqual(['single_staff_all_rh', CODE, 'no_geometry']);
    });

    it.each([
        ['a matched tie', bars(held, stopBar)],
        ['a tie that changes voice', bars(held, tone('C', 960, { tie: STOP, voice: 2 }))],
        [
            'a tie that changes staff',
            bars(GRAND + rest(480) + tone('C', 480, { tie: START }), tone('C', 960, { tie: STOP, voice: 5, staff: 2 })),
        ],
        ['a start left open', bars(held, rest(960))],
        [
            'a tie that is only notated',
            bars(TWO_FOUR + rest(960), tone('C', 960, { mark: '<notations><tied type="stop"/></notations>' })),
        ],
        [
            'a grace note',
            bars(
                TWO_FOUR + rest(960),
                `<note><grace/><pitch><step>C</step><octave>4</octave></pitch>${STOP}<voice>1</voice></note>${tone('D', 960)}`,
            ),
        ],
        ['a stop in the opening bar, which may continue the page before', bars(TWO_FOUR + stopBar, rest(960))],
        ['an ordinary repeated pitch', bars(TWO_FOUR + rest(480) + tone('C', 480), tone('C', 960))],
    ])('stays quiet for %s', (_, music) => {
        const score = parseMusicXmlString(wrap(music));
        expect(score.notes.length).toBeGreaterThan(0);
        expect(flags(score.warnings)).toEqual([]);
    });

    const direction = (inner: string): string => `<direction><direction-type>${inner}</direction-type></direction>`;
    const withMark = (mark: string): string => wrap(bars(TWO_FOUR + rest(960), stopBar + mark));
    it.each([
        ['a repeat', withMark('<barline location="right"><repeat direction="backward"/></barline>')],
        ['an ending', withMark('<barline location="right"><ending number="1" type="stop"/></barline>')],
        [
            'a measure repeat',
            withMark(
                '<attributes><measure-style><measure-repeat type="start">1</measure-repeat></measure-style></attributes>',
            ),
        ],
        ['a segno', withMark(direction('<segno/>'))],
        ['a coda', withMark(direction('<coda/>'))],
        ...[
            'dacapo="yes"',
            'dalsegno="a"',
            'segno="a"',
            'tocoda="a"',
            'coda="a"',
            'fine="yes"',
            'forward-repeat="yes"',
            'time-only="1"',
        ].map((jump) => [`a sound with ${jump}`, withMark(`<sound ${jump}/>`)]),
        ['a tie with time-only', wrap(reproduction.replace(STOP, '<tie type="stop" time-only="1"/>'))],
        [
            'a repeat in a part that is not played',
            wrap(
                reproduction.replace('<staves>1<', '<staves>2<'),
                `<part id="P2">${bars(TWO_FOUR + rest(960), `${rest(960)}<barline><repeat direction="backward"/></barline>`)}</part>`,
            ),
        ],
    ])('skips a movement with %s', (_, xml) => {
        const score = parseMusicXmlString(xml);
        expect(score.notes.map((n) => [n.t, n.p])).toEqual([[960, 60]]);
        expect(flags(score.warnings)).toEqual([]);
    });
});

describe('pitched notes with no usable duration', () => {
    const CODE = 'missing_duration';
    const PITCH = /<pitch>.*?<\/pitch>/;
    const attrs = (divisions: number): string =>
        `<attributes><divisions>${divisions}</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>`;
    const tone = (step: string, duration: string, { octave = 4, voice = 1, staff = 1, mark = '' } = {}): string =>
        `<note>${mark}<pitch><step>${step}</step><octave>${octave}</octave></pitch>${duration}<voice>${voice}</voice><staff>${staff}</staff></note>`;
    const lasting = (value: number | string): string => `<duration>${value}</duration>`;
    const bar = (first: string, { divisions = 1, number = 1, upper = '', lower = '' } = {}): string => {
        const quarter = lasting(divisions);
        const whole = lasting(4 * divisions);
        const rest = ['D', 'E', 'F'].map((step) => tone(step, quarter)).join('');
        return `<measure number="${number}">${attrs(divisions)}${first}${rest}${upper}
            <backup>${whole}</backup>${lower || tone('C', whole, { octave: 3, voice: 5, staff: 2 })}</measure>`;
    };
    const mxl = (xml: string): Buffer => {
        const zip = new AdmZip();
        zip.addFile('score.xml', Buffer.from(xml, 'utf8'));
        return zip.toBuffer();
    };
    const flags = (warnings: string[]): string[] => warnings.filter((code) => code === CODE);
    const unflagged = <T extends { warnings: string[] }>(score: T): T => ({
        ...score,
        warnings: score.warnings.filter((code) => code !== CODE),
    });
    const readers: [string, (xml: string) => MusicalScore][] = [
        ['raw', parseMusicXmlString],
        ['compressed', (xml) => parseMxlFiles([mxl(xml)])],
    ];

    const expectOnlyTheWarningAdded = (omitted: string, music: (note: string) => string): void => {
        const flagged = wrap(music(omitted));
        const droppedAsUnpitched = wrap(music(omitted.replace(PITCH, '<unpitched/>')));
        for (const [, read] of readers) {
            const score = read(flagged);
            const expected = read(droppedAsUnpitched);
            expect(flags(score.warnings)).toEqual([CODE]);
            expect(flags(expected.warnings)).toEqual([]);
            expect(unflagged(score)).toStrictEqual(expected);
            expect(flags(buildScoreData(score, null).warnings)).toEqual([CODE]);
            expect(unflagged(buildScoreData(score, null))).toStrictEqual(buildScoreData(expected, null));
        }
    };

    it.each(readers)('flags the lost note in a %s export whose bar still looks full', (_, read) => {
        const score = read(wrap(bar(tone('C', ''))));
        expect(score.notes.map((n) => [n.p, n.t, n.d])).toEqual([
            [62, 0, plain(480)],
            [48, 0, plain(1920)],
            [64, 480, plain(480)],
            [65, 960, plain(480)],
        ]);
        expect(score.measures.map((m) => m.dTicks)).toEqual([1920]);
        expect(score.warnings).toEqual([CODE]);
    });

    it.each([
        ['absent', '', 1],
        ['empty', lasting(''), 1],
        ['zero', lasting(0), 1],
        ['negative', lasting(-1), 1],
        ['unparseable', lasting('abc'), 1],
        ['positive but under half a tick', lasting(1), 10_000],
    ])('only adds the warning when the length is %s', (_, duration, divisions) => {
        expectOnlyTheWarningAdded(tone('C', duration), (omitted) => bar(omitted, { divisions }));
    });

    it('only adds the warning for a chord member', () => {
        expectOnlyTheWarningAdded(tone('G', '', { mark: '<chord/>' }), (omitted) =>
            bar(tone('C', lasting(1)) + omitted),
        );
    });

    it('only adds the warning for a second voice under a full first voice', () => {
        expectOnlyTheWarningAdded(tone('A', '', { octave: 3, voice: 2 }), (omitted) =>
            bar(tone('C', lasting(1)), {
                upper: `<backup>${lasting(4)}</backup>${omitted}<forward>${lasting(4)}</forward>`,
            }),
        );
    });

    it('flags repeated omissions across bars and staves once', () => {
        const lower = tone('C', '', { octave: 3, voice: 5, staff: 2 });
        const xml = wrap(bar(tone('C', '') + tone('C', lasting(0)), { lower }) + bar(tone('C', ''), { number: 2 }));
        for (const [, read] of readers) {
            expect(flags(read(xml).warnings)).toEqual([CODE]);
        }
    });

    it('flags once across merged movements and merged page sections', () => {
        const clean = mxl(wrap(bar(tone('C', lasting(1)))));
        const lossy = mxl(wrap(bar(tone('C', ''))));
        const movements = parseMxlFiles([lossy, clean, lossy]);
        expect(flags(movements.warnings)).toEqual([CODE]);
        expect(movements.warnings).toContain('multiple_movements_concatenated');

        const section = (file: Buffer, page: number) => ({
            pages: 'pdf' as const,
            score: buildScoreData(parseMxlFiles([file]), null),
            sheets: { from: page, to: page },
        });
        expect(flags(mergeScoreDataParts([section(clean, 1), section(lossy, 2), section(lossy, 3)]).warnings)).toEqual([
            CODE,
        ]);
        expect(flags(mergeScoreDataParts([section(clean, 1), section(clean, 2)]).warnings)).toEqual([]);
    });

    it.each([
        ['a grace note', tone('C', '', { mark: '<grace/>' }) + tone('C', lasting(1))],
        ['a cue note', tone('C', '', { mark: '<cue/>' })],
        ['a rest', tone('C', '').replace(PITCH, '<rest/>')],
        ['an unpitched note', tone('C', '').replace(PITCH, '<unpitched/>')],
        ['a pitch outside the MIDI range', tone('C', '', { octave: 12 })],
        ['a retained length', tone('C', lasting(1))],
    ])('stays silent for %s', (_, first) => {
        expect(flags(parseMusicXmlString(wrap(bar(first))).warnings)).toEqual([]);
    });

    it('stays silent when the shortest retained length is one tick', () => {
        const score = parseMusicXmlString(wrap(bar(tone('C', lasting(1)), { divisions: 480 })));
        expect(score.notes.some((n) => n.p === 60)).toBe(true);
        expect(flags(score.warnings)).toEqual([]);
    });

    it('stays silent for an omission in a part that is not played', () => {
        const ignored = `<part id="P2"><measure number="1">${tone('G', '')}</measure></part>`;
        const score = parseMusicXmlString(wrap(bar(tone('C', lasting(1))), ignored));
        expect(score.warnings).toEqual(['multi_part_collapsed']);
    });
});

describe('explicit cue notes', () => {
    const ATTRS_34 =
        '<attributes><divisions>2</divisions><time><beats>3</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>';
    const C5 =
        '<note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>';
    const CUE_B4 =
        '<note><cue/><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>';
    const REST_Q = '<note><rest/><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>';
    const D5 =
        '<note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>';
    const BASS_C3 =
        '<note><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>';

    const singlePiano = (measures: string): string => `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">${measures}</part>
</score-partwise>`;

    const bar34 = (upper: string, lower = BASS_C3, { open = '', close = '' } = {}): string =>
        `<measure number="1">${ATTRS_34}${open}${upper}<backup><duration>6</duration></backup>${lower}${close}</measure>`;

    const mxlOf = (xml: string): Buffer => {
        const zip = new AdmZip();
        zip.addFile(
            'META-INF/container.xml',
            Buffer.from('<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>', 'utf8'),
        );
        zip.addFile('score.musicxml', Buffer.from(xml, 'utf8'));
        return zip.toBuffer();
    };

    const syntheticGeometry: OmrGeometry = {
        openingPickupSuspect: false,
        sheets: [
            {
                pageIndex: 0,
                widthPx: 1000,
                heightPx: 1400,
                systems: [
                    {
                        y0: 0.1,
                        y1: 0.3,
                        staves: [
                            { y0: 0.1, y1: 0.18 },
                            { y0: 0.22, y1: 0.3 },
                        ],
                        stacks: [
                            {
                                x0: 0.1,
                                x1: 0.9,
                                slots: [
                                    { x: 0.2, t: 0 },
                                    { x: 0.5, t: 480 },
                                    { x: 0.8, t: 960 },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const cueXml = singlePiano(bar34(C5 + CUE_B4 + D5));
    const restXml = singlePiano(bar34(C5 + REST_Q + D5));

    it('keeps a timed explicit cue silent while preserving bar length, next attack and bass hold', () => {
        const score = buildScoreData(parseMusicXmlString(cueXml), syntheticGeometry);
        expect(score.notes.some((n) => n.p === 71)).toBe(false);
        expect(score.notes).toEqual([
            { t: 0, d: plain(480), p: 72, h: 0 },
            { t: 0, d: plain(1440), p: 48, h: 1 },
            { t: 960, d: plain(480), p: 74, h: 0 },
        ]);
        expect(score.measures).toEqual([
            {
                n: 1,
                tick: 0,
                dTicks: 1440,
                srcIndex: 0,
                page: 0,
                sys: 0,
                x0: 0.1,
                x1: 0.9,
                sl: [
                    { x: 0.2, t: 0 },
                    { x: 0.5, t: 480 },
                    { x: 0.8, t: 960 },
                ],
            },
        ]);
        expect(score.timeSignatures).toEqual([{ tick: 0, num: 3, den: 4 }]);
        expect(score.warnings).toEqual([]);
    });

    it.each<[string, (xml: string) => unknown]>([
        ['parseMusicXmlString', (xml) => parseMusicXmlString(xml)],
        ['parseMxlFiles', (xml) => parseMxlFiles([mxlOf(xml)])],
        ['buildScoreData with geometry', (xml) => buildScoreData(parseMusicXmlString(xml), syntheticGeometry)],
    ])('matches the rest equivalent through %s', (_label, run) => {
        expect(run(cueXml)).toStrictEqual(run(restXml));
    });

    it.each<[string, string, string]>([
        [
            'tie start, staccato, slur start and fermata into a same-pitch real note',
            singlePiano(
                bar34(
                    C5 +
                        '<note><cue/><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><tie type="start"/><voice>1</voice><staff>1</staff><notations><articulations><staccato/></articulations><slur type="start"/><fermata/></notations></note>' +
                        '<note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><tie type="stop"/><voice>1</voice><staff>1</staff></note>',
                ),
            ),
            singlePiano(
                bar34(
                    C5 +
                        REST_Q +
                        '<note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><tie type="stop"/><voice>1</voice><staff>1</staff></note>',
                ),
            ),
        ],
        [
            'slur stop inside a real slur',
            singlePiano(
                bar34(
                    C5.replace('</note>', '<notations><slur type="start"/></notations></note>') +
                        CUE_B4.replace('</note>', '<notations><slur type="stop"/></notations></note>') +
                        D5.replace('</note>', '<notations><slur type="stop"/></notations></note>'),
                ),
            ),
            singlePiano(
                bar34(
                    C5.replace('</note>', '<notations><slur type="start"/></notations></note>') +
                        REST_Q +
                        D5.replace('</note>', '<notations><slur type="stop"/></notations></note>'),
                ),
            ),
        ],
        [
            'cue chord members, extra voice backup and bass cue',
            singlePiano(
                bar34(
                    C5 +
                        CUE_B4 +
                        '<note><cue/><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><staff>1</staff></note>' +
                        D5 +
                        '<backup><duration>6</duration></backup>' +
                        '<note><cue/><pitch><step>A</step><octave>4</octave></pitch><duration>4</duration><voice>3</voice><staff>1</staff></note>' +
                        '<note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>3</voice><staff>1</staff></note>',
                    '<note><cue/><pitch><step>G</step><octave>2</octave></pitch><duration>2</duration><voice>2</voice><staff>2</staff></note>' +
                        '<note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><staff>2</staff></note>',
                ),
            ),
            singlePiano(
                bar34(
                    C5 +
                        REST_Q +
                        D5 +
                        '<backup><duration>6</duration></backup>' +
                        '<note><rest/><duration>4</duration><voice>3</voice><staff>1</staff></note>' +
                        '<note><pitch><step>G</step><octave>4</octave></pitch><duration>2</duration><voice>3</voice><staff>1</staff></note>',
                    '<note><rest/><duration>2</duration><voice>2</voice><staff>2</staff></note>' +
                        '<note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>2</voice><staff>2</staff></note>',
                ),
            ),
        ],
        [
            'grace cues before a real note and at the end of a bar',
            singlePiano(
                bar34(
                    C5 +
                        '<note><grace/><cue/><pitch><step>A</step><octave>4</octave></pitch><voice>1</voice><staff>1</staff></note>' +
                        REST_Q +
                        D5 +
                        '<note><grace/><cue/><pitch><step>E</step><octave>5</octave></pitch><voice>1</voice><staff>1</staff></note>',
                ),
            ),
            restXml,
        ],
    ])('matches rest/silent equivalent for %s', (_label, withCue, expected) => {
        const parsed = parseMusicXmlString(withCue);
        const baseline = parseMusicXmlString(expected);
        expect(parsed).toStrictEqual(baseline);
        expect(parsed.holds).toEqual([]);
        expect(parsed.warnings).not.toContain('grace_notes_skipped');
    });

    it('preserves onsets in both hands across repeat passes', () => {
        const open = '<barline location="left"><repeat direction="forward"/></barline>';
        const close = '<barline location="right"><repeat direction="backward"/></barline>';
        const cueRepeat = buildScoreData(
            parseMusicXmlString(singlePiano(bar34(C5 + CUE_B4 + D5, BASS_C3, { open, close }))),
            null,
        );
        const restRepeat = buildScoreData(
            parseMusicXmlString(singlePiano(bar34(C5 + REST_Q + D5, BASS_C3, { open, close }))),
            null,
        );

        expect(cueRepeat).toStrictEqual(restRepeat);
        expect(cueRepeat.warnings).toContain('repeats_unrolled');
        expect(cueRepeat.notes).toEqual([
            { t: 0, d: plain(480), p: 72, h: 0 },
            { t: 0, d: plain(1440), p: 48, h: 1 },
            { t: 960, d: plain(480), p: 74, h: 0 },
            { t: 1440, d: plain(480), p: 72, h: 0 },
            { t: 1440, d: plain(1440), p: 48, h: 1 },
            { t: 2400, d: plain(480), p: 74, h: 0 },
        ]);
    });

    it.each<[string, string, Array<{ t: number; p: number; h: 0 | 1 }>]>([
        [
            'ordinary small note with type size="cue" still sounds',
            singlePiano(
                bar34(
                    C5 +
                        '<note><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type size="cue">quarter</type><notehead size="cue">normal</notehead><staff>1</staff></note>' +
                        D5,
                ),
            ),
            [
                { t: 0, p: 72, h: 0 },
                { t: 0, p: 48, h: 1 },
                { t: 480, p: 71, h: 0 },
                { t: 960, p: 74, h: 0 },
            ],
        ],
        [
            'full-size explicit cue stays silent',
            singlePiano(
                bar34(
                    C5 +
                        '<note><cue/><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type size="full">quarter</type><staff>1</staff></note>' +
                        D5,
                ),
            ),
            [
                { t: 0, p: 72, h: 0 },
                { t: 0, p: 48, h: 1 },
                { t: 960, p: 74, h: 0 },
            ],
        ],
        [
            'ordinary grace note still crushes before its main note',
            singlePiano(
                bar34(
                    C5 +
                        REST_Q +
                        '<note><grace/><pitch><step>C</step><octave>5</octave></pitch><voice>1</voice><staff>1</staff></note>' +
                        D5,
                ),
            ),
            [
                { t: 0, p: 72, h: 0 },
                { t: 0, p: 48, h: 1 },
                { t: 850, p: 72, h: 0 },
                { t: 960, p: 74, h: 0 },
            ],
        ],
        [
            'real chord attack still sounds alongside a cue',
            singlePiano(
                bar34(
                    C5 +
                        '<note><chord/><pitch><step>E</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><staff>1</staff></note>' +
                        CUE_B4 +
                        D5,
                ),
            ),
            [
                { t: 0, p: 72, h: 0 },
                { t: 0, p: 76, h: 0 },
                { t: 0, p: 48, h: 1 },
                { t: 960, p: 74, h: 0 },
            ],
        ],
    ])('preserves non-cue semantics: %s', (_label, xml, expectedAttacks) => {
        const score = parseMusicXmlString(xml);
        expect(score.notes.map(({ t, p, h }) => ({ t, p, h }))).toEqual(expectedAttacks);
    });

    it('fails safely through noStavesFound when no playable notes remain', () => {
        const allCueXml = singlePiano(
            bar34(
                CUE_B4.repeat(3),
                '<note><cue/><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><staff>2</staff></note>',
            ),
        );
        const parsed = parseMusicXmlString(allCueXml);
        expect(parsed.notes).toEqual([]);
        expect(() => buildScoreData(parsed, null)).toThrow(
            new JobError(ERROR_CODES.noStavesFound, 'No playable notes recognized'),
        );
    });

    it('keeps a higher-ranked cue-only piano part selected and silent without falling back to another part', () => {
        const xml = `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Piano</part-name></score-part>
    <score-part id="P2"><part-name>Voice</part-name></score-part>
  </part-list>
  <part id="P1">
    ${bar34(
        CUE_B4.repeat(3),
        '<note><cue/><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><staff>2</staff></note>',
    )}
  </part>
  <part id="P2">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>G</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice></note>
    </measure>
  </part>
</score-partwise>`;
        const parsed = parseMusicXmlString(xml);
        expect(parsed.warnings).toContain('multi_part_collapsed');
        expect(parsed.notes).toEqual([]);
        expect(() => buildScoreData(parsed, null)).toThrow(
            new JobError(ERROR_CODES.noStavesFound, 'No playable notes recognized'),
        );
    });

    describe('recovering a playable keyboard behind a cue-only part', () => {
        interface TestPart {
            name: string;
            measures: string[];
        }

        const scoreOf = (...parts: TestPart[]): string => `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list>${parts.map(({ name }, i) => `<score-part id="P${i + 1}"><part-name>${name}</part-name></score-part>`).join('')}</part-list>
  ${parts
      .map(
          ({ measures }, i) =>
              `<part id="P${i + 1}">${measures.map((m, n) => `<measure number="${n + 1}">${m}</measure>`).join('')}</part>`,
      )
      .join('')}
</score-partwise>`;

        const attrs = (staves: number, divisions = 4): string =>
            `<attributes><divisions>${divisions}</divisions><time><beats>3</beats><beat-type>4</beat-type></time><staves>${staves}</staves></attributes>`;
        const pitched = (step: string, octave: number, duration: number, { cue = false, extra = '' } = {}): string =>
            `<note>${cue ? '<cue/>' : ''}<pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>${duration}</duration><voice>1</voice>${extra}</note>`;
        const rest = (duration: number): string =>
            `<note><rest/><duration>${duration}</duration><voice>1</voice></note>`;
        const GRACE = '<note><grace/><pitch><step>A</step><octave>4</octave></pitch><voice>1</voice></note>';

        const DOTTED_HALF = pitched('G', 4, 12);
        const JOINED_G4 = DOTTED_HALF.replace('<pitch>', '<chord/><pitch>');
        const LONG_CUE = pitched('B', 4, 12, { cue: true });
        const TWELVE_CUES = pitched('B', 4, 1, { cue: true }).repeat(12);
        const cueOnly: TestPart = { name: 'Piano I', measures: [attrs(2) + TWELVE_CUES] };
        const grandPiano: TestPart = { name: 'Piano II', measures: [attrs(2) + DOTTED_HALF] };
        const withDamage = (valid: string, damaged: string): TestPart => ({
            name: 'Piano II',
            measures: [(attrs(2) + DOTTED_HALF).replace(valid, damaged)],
        });
        const singleStaffPiano: TestPart = { name: 'Piano II', measures: [attrs(1) + DOTTED_HALF] };

        const attacksOf = (score: Pick<MusicalScore, 'notes'>): Array<{ t: number; p: number; h: number }> =>
            score.notes.map(({ t, p, h }) => ({ t, p, h }));
        const SOUNDING_ALTERNATIVE = [{ t: 0, p: 67, h: 0 }];

        const twoBarGeometry: OmrGeometry = {
            openingPickupSuspect: false,
            sheets: [
                {
                    pageIndex: 0,
                    widthPx: 1000,
                    heightPx: 1400,
                    systems: [
                        {
                            y0: 0.1,
                            y1: 0.3,
                            staves: [
                                { y0: 0.1, y1: 0.18 },
                                { y0: 0.22, y1: 0.3 },
                            ],
                            stacks: [
                                { x0: 0.1, x1: 0.5, slots: [{ x: 0.2, t: 0 }] },
                                { x0: 0.5, x1: 0.9, slots: [{ x: 0.6, t: 0 }] },
                            ],
                        },
                    ],
                },
            ],
        };

        it('plays the second piano at tick zero across the whole 3/4 bar', () => {
            const score = buildScoreData(parseMusicXmlString(scoreOf(cueOnly, grandPiano)), syntheticGeometry);
            expect(score.notes).toEqual([{ t: 0, d: plain(1440), p: 67, h: 0 }]);
            expect(score.measures.map(({ tick, dTicks }) => ({ tick, dTicks }))).toEqual([{ tick: 0, dTicks: 1440 }]);
            expect(score.timeSignatures).toEqual([{ tick: 0, num: 3, den: 4 }]);
            expect(score.warnings).toEqual(['multi_part_collapsed']);
        });

        it.each(
            ['Piano', 'Pianoforte', 'Pno', 'Pno.', 'Keyboard', 'Clavier', 'PIANO', 'clavier'].flatMap((name) =>
                ['', ' I', ' II', ' 1', ' 2', ' ii'].map((suffix) => name + suffix),
            ),
        )('accepts an alternative named "%s"', (name) => {
            const parsed = parseMusicXmlString(scoreOf(cueOnly, { ...singleStaffPiano, name }));
            expect(attacksOf(parsed)).toEqual(SOUNDING_ALTERNATIVE);
        });

        it('ignores rests and grace notes when deciding that the winner is cue-only', () => {
            const winner = { ...cueOnly, measures: [attrs(2) + GRACE + TWELVE_CUES.repeat(2) + GRACE + rest(4)] };
            const parsed = parseMusicXmlString(scoreOf(winner, grandPiano));
            expect(attacksOf(parsed)).toEqual(SOUNDING_ALTERNATIVE);
        });

        it.each<[string, TestPart, number]>([
            ['no declared staff count', withDamage('<staves>2</staves>', ''), 67],
            ['no declared divisions', withDamage('<divisions>4</divisions>', ''), 67],
            ['padded and signed numbers', withDamage('<octave>4</octave>', '<octave> +4 </octave>'), 67],
            ['a whole decimal duration', withDamage('<duration>12</duration>', '<duration>12.0</duration>'), 67],
            ['a flat', withDamage('<octave>', '<alter>-1</alter><octave>'), 66],
            ['a fractional alter', withDamage('<octave>', '<alter>0.5</alter><octave>'), 68],
            ['the lowest octave', withDamage('<octave>4</octave>', '<octave>0</octave>'), 19],
            ['the highest octave', withDamage('<octave>4</octave>', '<octave>9</octave>'), 127],
            ['an explicit first staff', withDamage('</note>', '<staff>1</staff></note>'), 67],
            ['a whole decimal divisions', withDamage('<divisions>4<', '<divisions>4.0<'), 67],
        ])('still recovers an alternative with %s', (_label, alternative, pitch) => {
            const parsed = parseMusicXmlString(scoreOf(cueOnly, alternative));
            expect(attacksOf(parsed)).toEqual([{ t: 0, p: pitch, h: 0 }]);
        });

        it('recovers on a valid note that follows a damaged one', () => {
            const damaged = DOTTED_HALF.replace('<duration>12<', '<duration>12abc<');
            const alternative = { name: 'Piano II', measures: [attrs(2) + damaged, DOTTED_HALF] };
            expect(parseMusicXmlString(scoreOf(cueOnly, alternative)).notes).not.toEqual([]);
        });

        it('recovers on a whole duration beside a fractional one when the divisions are whole', () => {
            const alternative = { name: 'Piano II', measures: [attrs(2) + pitched('C', 4, 12.5), DOTTED_HALF] };
            expect(parseMusicXmlString(scoreOf(cueOnly, alternative)).notes).not.toEqual([]);
        });

        it('recovers on a second-staff note', () => {
            const alternative = withDamage('</note>', '<staff>2</staff></note>');
            expect(attacksOf(parseMusicXmlString(scoreOf(cueOnly, alternative)))).toEqual([{ t: 0, p: 67, h: 1 }]);
        });

        const fidelityCases: Array<[string, TestPart, TestPart, Array<{ t: number; p: number; h: number }>]> = [
            ['grand staff', cueOnly, grandPiano, SOUNDING_ALTERNATIVE],
            ['single staff below the density threshold', cueOnly, singleStaffPiano, SOUNDING_ALTERNATIVE],
            [
                'single-staff cue-only keyboard',
                { name: 'Piano I', measures: [attrs(1) + TWELVE_CUES] },
                singleStaffPiano,
                SOUNDING_ALTERNATIVE,
            ],
            [
                'equal pitch counts',
                { name: 'Piano I', measures: [attrs(2) + pitched('B', 4, 12, { cue: true })] },
                singleStaffPiano,
                SOUNDING_ALTERNATIVE,
            ],
            [
                'two measures with a cue and a rest before the entry',
                { name: 'Piano I', measures: [attrs(2) + TWELVE_CUES, TWELVE_CUES] },
                {
                    name: 'Piano II',
                    measures: [
                        attrs(2) + pitched('B', 4, 4, { cue: true }) + rest(8),
                        DOTTED_HALF +
                            '<backup><duration>12</duration></backup>' +
                            pitched('C', 3, 12, { extra: '<staff>2</staff>' }),
                    ],
                },
                [
                    { t: 1440, p: 67, h: 0 },
                    { t: 1440, p: 48, h: 1 },
                ],
            ],
            [
                'sounding note printed at cue size',
                cueOnly,
                {
                    name: 'Piano II',
                    measures: [attrs(2) + pitched('G', 4, 12, { extra: '<type size="cue">half</type><dot/>' })],
                },
                SOUNDING_ALTERNATIVE,
            ],
            [
                'decimal timing',
                cueOnly,
                { name: 'Piano II', measures: [attrs(2, 4.25) + pitched('G', 4, 12.75)] },
                SOUNDING_ALTERNATIVE,
            ],
            [
                'decimal timing that keeps every length in the part',
                cueOnly,
                {
                    name: 'Piano II',
                    measures: [
                        attrs(2, 4.2) +
                            rest(4.2) +
                            pitched('G', 4, 8.4) +
                            '<backup><duration>12.6</duration></backup>' +
                            pitched('C', 3, 12.6, { extra: '<staff>2</staff>' }),
                    ],
                },
                [
                    { t: 0, p: 48, h: 1 },
                    { t: 480, p: 67, h: 0 },
                ],
            ],
            ...(
                [
                    ['joined real chord tone', attrs(2) + LONG_CUE + JOINED_G4],
                    ['real chord tone joined to a rest', attrs(2) + rest(12) + JOINED_G4],
                    [
                        'real chord tone after a cue chord tone',
                        attrs(2) + LONG_CUE + LONG_CUE.replace('<pitch>', '<chord/><pitch>') + JOINED_G4,
                    ],
                    [
                        'real chord tone after a direction and new divisions',
                        attrs(2) +
                            LONG_CUE +
                            '<direction><direction-type><words>dolce</words></direction-type></direction>' +
                            '<attributes><divisions>8</divisions></attributes>' +
                            JOINED_G4.replace('>12<', '>24<'),
                    ],
                    ['real chord tone shorter than its cue', attrs(2) + LONG_CUE + JOINED_G4.replace('>12<', '>8<')],
                    [
                        'real chord tone exactly as long as its cue at fine divisions',
                        attrs(2, 1024) + (LONG_CUE + JOINED_G4).replaceAll('>12<', '>3072<'),
                    ],
                    [
                        'real chord tone one division shorter than its cue',
                        attrs(2, 1024) + LONG_CUE.replace('>12<', '>3072<') + JOINED_G4.replace('>12<', '>3071<'),
                    ],
                    [
                        'real chord tone as long as its cue in new decimal divisions',
                        attrs(2) +
                            LONG_CUE +
                            '<attributes><divisions>4.1</divisions></attributes>' +
                            JOINED_G4.replace('>12<', '>12.3<'),
                    ],
                    [
                        'real chord tone joined to a cue of fractional length',
                        attrs(2) + LONG_CUE.replace('>12<', '>12.5<') + JOINED_G4,
                    ],
                    [
                        'real chord tone with decimal timing',
                        attrs(2, 4.25) + (LONG_CUE + JOINED_G4).replaceAll('>12<', '>12.75<'),
                    ],
                    [
                        'decimal timing beside a figured bass length that is never played',
                        attrs(2, 4.25) +
                            '<figured-bass><figure><figure-number>6</figure-number></figure><duration>3.5</duration></figured-bass>' +
                            pitched('G', 4, 12.75),
                    ],
                ] as const
            ).map(([label, measure]): [string, TestPart, TestPart, typeof SOUNDING_ALTERNATIVE] => [
                label,
                cueOnly,
                { name: 'Piano II', measures: [measure] },
                SOUNDING_ALTERNATIVE,
            ]),
        ];

        describe.each(fidelityCases)('%s', (_label, cuePart, alternative, attacks) => {
            describe.each([
                ['cue-only part first', [cuePart, alternative]],
                ['cue-only part second', [alternative, cuePart]],
            ])('%s', (_order, parts) => {
                it.each<[string, (xml: string) => Pick<MusicalScore, 'notes' | 'warnings'>]>([
                    ['parseMusicXmlString', (xml) => parseMusicXmlString(xml)],
                    ['parseMxlFiles', (xml) => parseMxlFiles([mxlOf(xml)])],
                    [
                        'buildScoreData with geometry',
                        (xml) =>
                            buildScoreData(
                                parseMusicXmlString(xml),
                                alternative.measures.length === 2 ? twoBarGeometry : syntheticGeometry,
                            ),
                    ],
                ])('matches the alternative alone through %s', (_entry, run) => {
                    const alone = run(scoreOf(alternative));
                    const recovered = run(scoreOf(...parts));
                    expect(recovered).toStrictEqual({
                        ...alone,
                        warnings: ['multi_part_collapsed', ...alone.warnings],
                    });
                    expect(attacksOf(recovered)).toEqual(attacks);
                });
            });
        });

        it.each<[string, TestPart]>([
            ...[
                '',
                'Piano and Singer',
                'Voice / Piano',
                'Piano III',
                'Piano 3',
                'Piano2',
                'Pno.2',
                'Toy Piano',
                'Piano Solo',
                'Kbd',
                'Violin',
            ].map((name): [string, TestPart] => [`name "${name}"`, { ...grandPiano, name }]),
            ['three staves', { name: 'Piano II', measures: [attrs(3) + DOTTED_HALF] }],
            ['invalid pitch', { name: 'Piano II', measures: [attrs(2) + pitched('H', 4, 12)] }],
            [
                'unpitched note',
                {
                    name: 'Piano II',
                    measures: [
                        attrs(2) +
                            '<note><unpitched><display-step>G</display-step><display-octave>4</display-octave></unpitched><duration>12</duration><voice>1</voice></note>',
                    ],
                },
            ],
            [
                'missing duration',
                { name: 'Piano II', measures: [attrs(2) + DOTTED_HALF.replace('<duration>12</duration>', '')] },
            ],
            ['zero duration', { name: 'Piano II', measures: [attrs(2) + pitched('G', 4, 0)] }],
            [
                'duration that rounds to no ticks under divisions from an earlier measure',
                { name: 'Piano II', measures: [attrs(2, 10000) + rest(30000), pitched('G', 4, 1)] },
            ],
            ...['0', '-1', '2.5', '2abc', '', '2</staves><staves>2'].map((staves): [string, TestPart] => [
                `staff count "${staves}"`,
                withDamage('<staves>2</staves>', `<staves>${staves}</staves>`),
            ]),
            [
                'an invalid staff count after a valid one',
                { name: 'Piano II', measures: [attrs(2) + DOTTED_HALF, attrs(0) + DOTTED_HALF] },
            ],
            ...['12abc', '12.5', '-12', '', '90071992547409930', '12</duration><duration>12'].map(
                (duration): [string, TestPart] => [
                    `duration "${duration}"`,
                    withDamage('<duration>12</duration>', `<duration>${duration}</duration>`),
                ],
            ),
            ...['4abc', '4.5', '-1', '', '4</octave><octave>4'].map((octave): [string, TestPart] => [
                `octave "${octave}"`,
                withDamage('<octave>4</octave>', `<octave>${octave}</octave>`),
            ]),
            ...['1abc', 'abc', '', '1</alter><alter>1'].map((alter): [string, TestPart] => [
                `alter "${alter}"`,
                withDamage('<octave>', `<alter>${alter}</alter><octave>`),
            ]),
            ['a pitch that is also unpitched', withDamage('<pitch>', '<unpitched/><pitch>')],
            ['two pitches', withDamage('</pitch>', '</pitch><pitch><step>A</step><octave>4</octave></pitch>')],
            ['a nested step', withDamage('<step>G</step>', '<step><step>G</step></step>')],
            ['a nested octave', withDamage('<octave>4</octave>', '<octave><octave>4</octave></octave>')],
            ['a nested alter', withDamage('<octave>', '<alter>1<alter>2</alter></alter><octave>')],
            ['a nested duration', withDamage('<duration>12<', '<duration>1<duration>2</duration><')],
            ['a nested divisions', withDamage('<divisions>4<', '<divisions><divisions>4</divisions><')],
            ['a step padded with a no-break space', withDamage('<step>G', '<step>\u00a0G')],
            ['an alter padded with a no-break space', withDamage('<octave>', '<alter>\u00a01</alter><octave>')],
            ['a lowercase step', withDamage('<step>G<', '<step>g<')],
            ...['3', '0', '-1', '1abc', '1.5', '', '1</staff><staff>1', '<staff>1</staff>'].map(
                (staff): [string, TestPart] => [
                    `note staff "${staff}"`,
                    withDamage('</note>', `<staff>${staff}</staff></note>`),
                ],
            ),
            [
                'a second-staff note in a single-staff part',
                { name: 'Piano II', measures: [attrs(1) + pitched('G', 4, 12, { extra: '<staff>2</staff>' })] },
            ],
            [
                'a second-staff note after the part drops to one staff',
                {
                    name: 'Piano II',
                    measures: [attrs(2) + rest(12), attrs(1) + pitched('G', 4, 12, { extra: '<staff>2</staff>' })],
                },
            ],
            ...(
                [
                    ['no note to join', [attrs(2) + JOINED_G4]],
                    ['only another orphan to join', [attrs(2) + JOINED_G4 + JOINED_G4]],
                    ['only a note in the previous measure to join', [attrs(2) + LONG_CUE, JOINED_G4]],
                    [
                        'a backup before it',
                        [attrs(2) + LONG_CUE + '<backup><duration>12</duration></backup>' + JOINED_G4],
                    ],
                    [
                        'a forward before it',
                        [
                            attrs(2) +
                                pitched('B', 4, 4, { cue: true }) +
                                '<forward><duration>4</duration></forward>' +
                                JOINED_G4.replace('>12<', '>4<'),
                        ],
                    ],
                    ['a grace note before it', [attrs(2) + LONG_CUE + GRACE + JOINED_G4]],
                    ['a shorter note to join', [attrs(2) + LONG_CUE.replace('>12<', '>8<') + JOINED_G4]],
                    ...(
                        [
                            ['duration', '>12<', '>12abc<'],
                            ['step', '>B<', '>H<'],
                            ['staff', '</note>', '<staff>3</staff></note>'],
                            ['pitch kind', '<pitch>', '<unpitched/><pitch>'],
                        ] as const
                    ).map(
                        ([field, valid, damaged]) =>
                            [
                                `a note with a damaged ${field} to join`,
                                [attrs(2) + LONG_CUE.replace(valid, damaged) + JOINED_G4],
                            ] as const,
                    ),
                    ['a damaged pitch of its own', [attrs(2) + LONG_CUE + JOINED_G4.replace('<step>G<', '<step>H<')]],
                ] as const
            ).map(([label, measures]): [string, TestPart] => [
                `a chord tone with ${label}`,
                { name: 'Piano II', measures: [...measures] },
            ]),
            [
                'a longer chord tone rounded to the same tick',
                {
                    name: 'Piano II',
                    measures: [
                        attrs(2, 1024) +
                            pitched('B', 4, 3071, { cue: true }) +
                            pitched('G', 4, 3072).replace('<pitch>', '<chord/><pitch>'),
                    ],
                },
            ],
            [
                'a longer chord tone rounded to the same tick in new divisions',
                {
                    name: 'Piano II',
                    measures: [
                        attrs(2, 1024) +
                            LONG_CUE.replace('>12<', '>3071<') +
                            '<attributes><divisions>2048</divisions></attributes>' +
                            JOINED_G4.replace('>12<', '>6143<'),
                    ],
                },
            ],
            [
                'a longer chord tone by less than a floating-point number can hold',
                {
                    name: 'Piano II',
                    measures: [attrs(2) + LONG_CUE + JOINED_G4.replace('>12<', '>12.00000000000000000001<')],
                },
            ],
            ...(
                [
                    [4.25, 12],
                    [4, 12.75],
                    [4.5, 12.75],
                    [0.5, 1],
                    [0.5, 1.5],
                    [4.25, 0.75],
                ] as const
            ).map(([divisions, duration]): [string, TestPart] => [
                `a length that changes when truncated (${duration}/${divisions})`,
                { name: 'Piano II', measures: [attrs(2, divisions) + pitched('G', 4, duration)] },
            ]),
            [
                'decimal divisions that keep one length but change another',
                { name: 'Piano II', measures: [attrs(2, 4.25) + pitched('G', 4, 8.5) + pitched('A', 4, 3.5)] },
            ],
            ['decimal divisions with trailing text', withDamage('<divisions>4<', '<divisions>4.25abc<')],
            ['two steps', withDamage('<step>G</step>', '<step>G</step><step>A</step>')],
            ...['4abc', '0', '-4', '', '4</divisions><divisions>4'].map((divisions): [string, TestPart] => [
                `divisions "${divisions}"`,
                withDamage('<divisions>4</divisions>', `<divisions>${divisions}</divisions>`),
            ]),
            ['only rests', { name: 'Piano II', measures: [attrs(2) + rest(12)] }],
            ['only cues', { name: 'Piano II', measures: [attrs(2) + pitched('G', 4, 12, { cue: true })] }],
            ['only grace notes', { name: 'Piano II', measures: [attrs(2) + GRACE + rest(12)] }],
        ])('still fails safely when the alternative has %s', (_label, alternative) => {
            for (const parts of [
                [cueOnly, alternative],
                [alternative, cueOnly],
            ]) {
                const xml = scoreOf(...parts);
                for (const parsed of [parseMusicXmlString(xml), parseMxlFiles([mxlOf(xml)])]) {
                    expect(parsed.notes).toEqual([]);
                    expect(parsed.warnings).toEqual(['multi_part_collapsed']);
                    expect(() => buildScoreData(parsed, syntheticGeometry)).toThrow(
                        new JobError(ERROR_CODES.noStavesFound, 'No playable notes recognized'),
                    );
                }
            }
        });

        it.each<[string, TestPart[], Array<{ t: number; p: number; h: number }>]>([
            ['three parts', [cueOnly, grandPiano, { name: 'Voice', measures: [attrs(1) + rest(12)] }], []],
            [
                'a winner with one real note among its cues',
                [
                    {
                        name: 'Piano I',
                        measures: [attrs(2) + pitched('B', 4, 1, { cue: true }).repeat(11) + pitched('C', 5, 1)],
                    },
                    grandPiano,
                ],
                [{ t: 1320, p: 72, h: 0 }],
            ],
            [
                'a winner whose only real note is printed at cue size',
                [
                    {
                        name: 'Piano I',
                        measures: [
                            attrs(2) +
                                pitched('C', 5, 1, { extra: '<type size="cue">16th</type>' }) +
                                pitched('B', 4, 1, { cue: true }).repeat(11),
                        ],
                    },
                    grandPiano,
                ],
                [{ t: 0, p: 72, h: 0 }],
            ],
            [
                'a grand staff with no counted pitches',
                [
                    { name: 'Piano I', measures: [attrs(2) + rest(12)] },
                    { name: 'Violin', measures: [attrs(1) + DOTTED_HALF] },
                ],
                [],
            ],
            [
                'an ordinary piano duo',
                [{ name: 'Piano I', measures: [attrs(2) + pitched('C', 5, 6) + pitched('D', 5, 6)] }, grandPiano],
                [
                    { t: 0, p: 72, h: 0 },
                    { t: 720, p: 74, h: 0 },
                ],
            ],
            [
                'paired single staves with a cue-only lead',
                [
                    { name: '', measures: [attrs(1) + pitched('B', 4, 6, { cue: true }).repeat(2)] },
                    { name: '', measures: [attrs(1) + DOTTED_HALF] },
                ],
                [{ t: 0, p: 67, h: 1 }],
            ],
            [
                'an unnamed single-staff cue part over a sparse piano',
                [{ name: '', measures: [attrs(1) + TWELVE_CUES] }, singleStaffPiano],
                [],
            ],
        ])('keeps the existing ranking for %s', (_label, parts, attacks) => {
            expect(attacksOf(parseMusicXmlString(scoreOf(...parts)))).toEqual(attacks);
        });
    });
});

describe('played notes read from a damaged pitch or duration', () => {
    const CODE = 'uncertain_timed_note';
    const ATTRS_24 =
        '<attributes><divisions>2</divisions><time><beats>2</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>';
    const TEMPO_100 = '<direction><sound tempo="100"/></direction>';
    const tone = (pitch: string, duration: string, { voice = 1, staff = 1, mark = '', extra = '' } = {}): string =>
        `<note>${mark}${pitch}${duration}<voice>${voice}</voice><staff>${staff}</staff>${extra}</note>`;
    const pitchOf = (step: string, octave: number | string = 4, alter = ''): string =>
        `<pitch><step>${step}</step>${alter}<octave>${octave}</octave></pitch>`;
    const lasting = (value: number | string): string => `<duration>${value}</duration>`;
    const bar24 = (upper: string, lower = tone(pitchOf('C', 3), lasting(4), { voice: 5, staff: 2 })): string =>
        `<measure number="1">${ATTRS_24}${TEMPO_100}${upper}<backup>${lasting(4)}</backup>${lower}</measure>`;
    const mxl = (xml: string): Buffer => {
        const zip = new AdmZip();
        zip.addFile(
            'META-INF/container.xml',
            Buffer.from('<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>', 'utf8'),
        );
        zip.addFile('score.xml', Buffer.from(xml, 'utf8'));
        return zip.toBuffer();
    };
    const flags = (warnings: string[]): string[] => warnings.filter((code) => code === CODE);
    const unflagged = <T extends { warnings: string[]; noteWarningMeasures?: MusicalScore['noteWarningMeasures'] }>(
        score: T,
    ): T => {
        const copy = { ...score, warnings: score.warnings.filter((code) => code !== CODE) };
        delete copy.noteWarningMeasures;
        return copy;
    };
    const readers: [string, (xml: string) => MusicalScore][] = [
        ['raw', parseMusicXmlString],
        ['compressed', (xml) => parseMxlFiles([mxl(xml)])],
    ];
    const oneBarGeometry: OmrGeometry = {
        openingPickupSuspect: false,
        sheets: [
            {
                pageIndex: 0,
                widthPx: 1000,
                heightPx: 1400,
                systems: [
                    {
                        y0: 0.1,
                        y1: 0.3,
                        staves: [
                            { y0: 0.1, y1: 0.18 },
                            { y0: 0.22, y1: 0.3 },
                        ],
                        stacks: [
                            {
                                x0: 0.1,
                                x1: 0.9,
                                slots: [
                                    { x: 0.2, t: 0 },
                                    { x: 0.6, t: 480 },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    };

    const secondNote = tone(pitchOf('D', 4), lasting(2));

    it('flags the 2/4 duplicate-duration repro and keeps the shifted onset at tick 720', () => {
        const damaged = wrap(bar24(tone(pitchOf('C', 4), `${lasting(3)}${lasting(2)}`) + secondNote));
        const twin = wrap(bar24(tone(pitchOf('C', 4), lasting(3)) + secondNote));
        for (const [, read] of readers) {
            const score = read(damaged);
            const expected = read(twin);
            expect(score.notes.filter((n) => n.h === 0).map((n) => [n.p, n.t])).toEqual([
                [60, 0],
                [62, 720],
            ]);
            expect(score.warnings).toContain('measure_overfull');
            expect(flags(score.warnings)).toEqual([CODE]);
            expect(flags(expected.warnings)).toEqual([]);
            expect(unflagged(score)).toStrictEqual(expected);
        }
    });

    it('flags swapped conflicting steps (F/G with alter 1, octave 4) and keeps the 2-semitone shift', () => {
        const fg = wrap(
            bar24(
                tone('<pitch><step>F</step><step>G</step><alter>1</alter><octave>4</octave></pitch>', lasting(2)) +
                    secondNote,
            ),
        );
        const gf = wrap(
            bar24(
                tone('<pitch><step>G</step><step>F</step><alter>1</alter><octave>4</octave></pitch>', lasting(2)) +
                    secondNote,
            ),
        );
        for (const [, read] of readers) {
            const first = read(fg);
            const swapped = read(gf);
            expect(first.notes.find((n) => n.h === 0 && n.t === 0)?.p).toBe(66);
            expect(swapped.notes.find((n) => n.h === 0 && n.t === 0)?.p).toBe(68);
            expect(flags(first.warnings)).toEqual([CODE]);
            expect(flags(swapped.warnings)).toEqual([CODE]);
        }
    });

    it.each<[string, string, string]>([
        [
            'duplicate pitch',
            tone(`${pitchOf('F', 4)}${pitchOf('G', 4)}`, lasting(2)),
            tone(pitchOf('F', 4), lasting(2)),
        ],
        [
            'duplicate step',
            tone('<pitch><step>F</step><step>G</step><alter>1</alter><octave>4</octave></pitch>', lasting(2)),
            tone(pitchOf('F', 4, '<alter>1</alter>'), lasting(2)),
        ],
        [
            'duplicate octave',
            tone('<pitch><step>C</step><octave>4</octave><octave>5</octave></pitch>', lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'duplicate alter',
            tone('<pitch><step>F</step><alter>1</alter><alter>-1</alter><octave>4</octave></pitch>', lasting(2)),
            tone(pitchOf('F', 4, '<alter>1</alter>'), lasting(2)),
        ],
        ['duplicate duration', tone(pitchOf('C', 4), `${lasting(3)}${lasting(2)}`), tone(pitchOf('C', 4), lasting(3))],
        [
            'conflicting pitch and unpitched',
            tone(`${pitchOf('C', 4)}<unpitched/>`, lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'conflicting unpitched before pitch',
            tone(`<unpitched/>${pitchOf('C', 4)}`, lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'nested element inside step',
            tone('<pitch><step><step>C</step></step><octave>4</octave></pitch>', lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'nested element inside octave',
            tone('<pitch><step>C</step><octave><octave>4</octave></octave></pitch>', lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'nested element inside alter',
            tone('<pitch><step>F</step><alter><alter>1</alter></alter><octave>4</octave></pitch>', lasting(2)),
            tone(pitchOf('F', 4, '<alter>1</alter>'), lasting(2)),
        ],
        [
            'nested element inside duration',
            tone(pitchOf('C', 4), '<duration><duration>2</duration></duration>'),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'numeric prefix with trailing junk in duration',
            tone(pitchOf('C', 4), lasting('3x')),
            tone(pitchOf('C', 4), lasting(3)),
        ],
        [
            'numeric prefix with trailing BOM in duration',
            tone(pitchOf('C', 4), lasting('3&#xFEFF;')),
            tone(pitchOf('C', 4), lasting(3)),
        ],
        [
            'numeric prefix with trailing non-breaking space in duration',
            tone(pitchOf('C', 4), lasting('2&#160;')),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'numeric prefix with trailing junk in octave',
            tone(pitchOf('C', '4x'), lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'numeric prefix with trailing non-breaking space in octave',
            tone(pitchOf('C', '4&#160;'), lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'numeric prefix with trailing junk in alter',
            tone(pitchOf('F', 4, '<alter>1x</alter>'), lasting(2)),
            tone(pitchOf('F', 4, '<alter>1</alter>'), lasting(2)),
        ],
        [
            'numeric prefix with trailing BOM in alter',
            tone(pitchOf('F', 4, '<alter>1&#xFEFF;</alter>'), lasting(2)),
            tone(pitchOf('F', 4, '<alter>1</alter>'), lasting(2)),
        ],
        [
            'non-XML space in step',
            tone('<pitch><step>C&#160;</step><octave>4</octave></pitch>', lasting(2)),
            tone(pitchOf('C', 4), lasting(2)),
        ],
        [
            'retained fractional duration truncated',
            tone(pitchOf('C', 4), lasting('2.5')),
            tone(pitchOf('C', 4), lasting(2)),
        ],
    ])(
        'flags %s in XML and MXL without changing notes, ties, hands, timing or geometry',
        (_, damagedNote, twinNote) => {
            const tiedEnd = tone(pitchOf('C', 4), lasting(2), { extra: '<tie type="stop"/>' });
            const withTie = (first: string) =>
                wrap(
                    bar24(first.replace('</note>', '<tie type="start"/></note>') + tiedEnd) +
                        `<measure number="2">${secondNote}${secondNote}</measure>`,
                );
            const damagedXml = withTie(damagedNote);
            const twinXml = withTie(twinNote);

            for (const [, read] of readers) {
                const score = read(damagedXml);
                const expected = read(twinXml);
                expect(flags(score.warnings)).toEqual([CODE]);
                expect(flags(expected.warnings)).toEqual([]);
                expect(unflagged(score)).toStrictEqual(expected);

                const built = buildScoreData(score, oneBarGeometry);
                const expectedBuilt = buildScoreData(expected, oneBarGeometry);
                expect(scoreDataSchema.parse(built).warnings).toContain(CODE);
                expect(flags(built.warnings)).toEqual([CODE]);
                expect(flags(expectedBuilt.warnings)).toEqual([]);
                expect(unflagged(built)).toStrictEqual(expectedBuilt);
            }
        },
    );

    it('flags repeated damage once and preserves a subsequent intact note across XML, MXL, movements and page merges', () => {
        const damaged1 = tone('<pitch><step>F</step><step>G</step><octave>4</octave></pitch>', lasting(1));
        const damaged2 = tone(pitchOf('E', 4), lasting('1.5'));
        const intact3 = tone(pitchOf('A', 4), lasting(2));
        const twin1 = tone(pitchOf('F', 4), lasting(1));
        const twin2 = tone(pitchOf('E', 4), lasting(1));

        const damagedXml = wrap(bar24(damaged1 + damaged2 + intact3));
        const twinXml = wrap(bar24(twin1 + twin2 + intact3));

        for (const [, read] of readers) {
            const score = read(damagedXml);
            const expected = read(twinXml);
            expect(flags(score.warnings)).toEqual([CODE]);
            expect(unflagged(score)).toStrictEqual(expected);
            const rh = score.notes.filter((n) => n.h === 0);
            expect(rh.at(-1)).toStrictEqual(expected.notes.filter((n) => n.h === 0).at(-1));
            expect(rh.at(-1)).toMatchObject({ p: 69, t: 480 });
        }

        const damagedMxl = mxl(damagedXml);
        const cleanMxl = mxl(twinXml);
        const multiMovement = parseMxlFiles([damagedMxl, cleanMxl, damagedMxl]);
        expect(flags(multiMovement.warnings)).toEqual([CODE]);
        expect(multiMovement.noteWarningMeasures).toEqual({ uncertain_timed_note: [0, 2] });

        const section = (file: Buffer, page: number) => ({
            pages: 'pdf' as const,
            score: buildScoreData(parseMxlFiles([file]), null),
            sheets: { from: page, to: page },
        });
        expect(
            flags(mergeScoreDataParts([section(cleanMxl, 1), section(damagedMxl, 2), section(damagedMxl, 3)]).warnings),
        ).toEqual([CODE]);
    });

    it.each<[string, string]>([
        ['an intact note', wrap(bar24(tone(pitchOf('C', 4), lasting(2)) + secondNote))],
        [
            'XML whitespace around scalar fields',
            wrap(
                bar24(
                    tone(
                        '<pitch><step>\n\t C \r\n</step><alter> +1 \t</alter><octave> 4\n</octave></pitch>',
                        '<duration>\r\n\t 2 \n</duration>',
                    ) + secondNote,
                ),
            ),
        ],
        [
            'whole decimal and plus-prefixed lengths',
            wrap(bar24(tone(pitchOf('C', 4), lasting('2.0')) + tone(pitchOf('D', 4), lasting('+2')))),
        ],
        [
            'supported accidentals including quarter-tone decimal alter',
            wrap(
                `<measure number="1">${ATTRS_24}${['-2', '-1', '0', '1', '2', '0.5']
                    .map((a) => tone(pitchOf('C', 4, `<alter>${a}</alter>`), lasting(1)))
                    .join('')}</measure>`,
            ),
        ],
        [
            'an intact chord',
            wrap(
                bar24(
                    tone(pitchOf('C', 4), lasting(2)) +
                        tone(pitchOf('E', 4), lasting(2), { mark: '<chord/>' }) +
                        secondNote,
                ),
            ),
        ],
        [
            'tied notes across two voices',
            wrap(
                bar24(
                    tone(pitchOf('C', 4), lasting(2), { extra: '<tie type="start"/>' }) +
                        tone(pitchOf('C', 4), lasting(2), { extra: '<tie type="stop"/>' }) +
                        `<backup>${lasting(4)}</backup>` +
                        tone(pitchOf('G', 3), lasting(2), { voice: 2, extra: '<tie type="start"/>' }) +
                        tone(pitchOf('G', 3), lasting(2), { voice: 2, extra: '<tie type="stop"/>' }),
                ),
            ),
        ],
        [
            'a rest with duplicate duration',
            wrap(bar24(`<note><rest/>${lasting(2)}${lasting(3)}<voice>1</voice><staff>1</staff></note>${secondNote}`)),
        ],
        [
            'an explicit cue with damaged pitch and duration',
            wrap(
                bar24(
                    tone(
                        '<pitch><step>F</step><step>G</step><octave>4</octave></pitch>',
                        `${lasting(2)}${lasting(3)}`,
                        {
                            mark: '<cue/>',
                        },
                    ) + secondNote,
                ),
            ),
        ],
        [
            'a grace note with damaged pitch',
            wrap(
                bar24(
                    tone('<pitch><step>F</step><step>G</step><octave>4</octave><octave>5</octave></pitch>', '', {
                        mark: '<grace/>',
                    }) +
                        tone(pitchOf('C', 4), lasting(2)) +
                        secondNote,
                ),
            ),
        ],
        [
            'a damaged note in a discarded part',
            wrap(
                bar24(tone(pitchOf('C', 4), lasting(2)) + secondNote),
                `<part id="P2"><measure number="1"><attributes><divisions>2</divisions></attributes>${tone(
                    '<pitch><step>F</step><step>G</step><octave>4</octave></pitch>',
                    `${lasting(2)}${lasting(3)}`,
                )}</measure></part>`,
            ),
        ],
    ])('stays silent in XML and MXL for %s', (_, xml) => {
        for (const [, read] of readers) {
            expect(flags(read(xml).warnings)).toEqual([]);
        }
    });

    it.each([
        ['unparseable duration', lasting('x')],
        ['zero duration', lasting(0)],
    ])('retains missing_duration without uncertain_timed_note for %s', (_, duration) => {
        const xml = wrap(bar24(tone(pitchOf('C', 4), duration) + secondNote));
        for (const [, read] of readers) {
            const score = read(xml);
            expect(score.warnings).toContain('missing_duration');
            expect(flags(score.warnings)).toEqual([]);
        }
    });

    it.each([
        ['duplicate duration', tone(pitchOf('C', 4), `${lasting(3)}${lasting(2)}`)],
        [
            'duplicate step',
            tone('<pitch><step>F</step><step>G</step><alter>1</alter><octave>4</octave></pitch>', lasting(2)),
        ],
        ['truncated fractional duration', tone(pitchOf('C', 4), lasting('2.5'))],
    ])('retains verified score refusal for %s', (_, damagedNote) => {
        const xml = `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${bar24(damagedNote + secondNote)}</part></score-partwise>`;
        for (const input of [
            { format: 'musicxml' as const, xml },
            { format: 'mxl' as const, bytes: mxl(xml) },
        ]) {
            expect(() => buildVerifiedScoreData(input)).toThrow(JobError);
            try {
                buildVerifiedScoreData(input);
            } catch (err) {
                expect((err as JobError).code).toBe(ERROR_CODES.musicXmlParseFailed);
            }
        }
    });
});

describe('pitched notes whose written pitch fails MIDI conversion', () => {
    const CODE = 'dropped_pitch';
    const ATTRS_58 =
        '<attributes><divisions>4</divisions><time><beats>5</beats><beat-type>8</beat-type></time><staves>2</staves></attributes>';

    const singlePiano = (measures: string, extraParts = ''): string => `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part>${extraParts ? '<score-part id="P2"><part-name>Violin</part-name></score-part>' : ''}</part-list>
  <part id="P1">${measures}</part>${extraParts}
</score-partwise>`;

    const pitchOf = (step: string, octave: number, extra = ''): string =>
        `<pitch><step>${step}</step>${extra}<octave>${octave}</octave></pitch>`;

    const tone = (
        body: string,
        duration: number | string,
        { voice = 1, staff = 1, mark = '', extra = '' } = {},
    ): string =>
        `<note>${mark}${body}${duration === '' ? '' : `<duration>${duration}</duration>`}<voice>${voice}</voice><staff>${staff}</staff>${extra}</note>`;

    const bar58 = (upper: string, lower?: string, { number = 1, withAttrs = true } = {}): string => {
        const bass =
            lower ??
            tone(pitchOf('C', 3), 6, { voice: 2, staff: 2 }) + tone(pitchOf('G', 3), 4, { voice: 2, staff: 2 });
        return `<measure number="${number}">${withAttrs ? ATTRS_58 : ''}${upper}<backup><duration>10</duration></backup>${bass}</measure>`;
    };

    const mxl = (xml: string): Buffer => {
        const zip = new AdmZip();
        zip.addFile(
            'META-INF/container.xml',
            Buffer.from('<container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>', 'utf8'),
        );
        zip.addFile('score.musicxml', Buffer.from(xml, 'utf8'));
        return zip.toBuffer();
    };

    const makeGeometry = (stacks: OmrGeometry['sheets'][number]['systems'][number]['stacks']): OmrGeometry => ({
        openingPickupSuspect: false,
        sheets: [
            {
                pageIndex: 0,
                widthPx: 1000,
                heightPx: 1400,
                systems: [
                    {
                        y0: 0.1,
                        y1: 0.3,
                        staves: [
                            { y0: 0.1, y1: 0.18 },
                            { y0: 0.22, y1: 0.3 },
                        ],
                        stacks,
                    },
                ],
            },
        ],
    });

    const oneBarGeometry = makeGeometry([
        {
            x0: 0.1,
            x1: 0.9,
            slots: [
                { x: 0.15, t: 0 },
                { x: 0.4, t: 240 },
                { x: 0.7, t: 720 },
            ],
        },
    ]);

    const twoBarGeometry = makeGeometry([
        {
            x0: 0.1,
            x1: 0.5,
            slots: [
                { x: 0.15, t: 0 },
                { x: 0.35, t: 720 },
            ],
        },
        {
            x0: 0.5,
            x1: 0.9,
            slots: [
                { x: 0.55, t: 0 },
                { x: 0.75, t: 720 },
            ],
        },
    ]);

    const flags = (warnings: string[]): string[] => warnings.filter((code) => code === CODE);
    const unflagged = <T extends { warnings: string[]; noteWarningMeasures?: MusicalScore['noteWarningMeasures'] }>(
        score: T,
    ): T => {
        const copy = { ...score, warnings: score.warnings.filter((code) => code !== CODE) };
        delete copy.noteWarningMeasures;
        return copy;
    };

    const readers: [string, (xml: string) => MusicalScore][] = [
        ['XML', parseMusicXmlString],
        ['MXL', (xml) => parseMxlFiles([mxl(xml)])],
    ];

    const expectMatchesRestTwin = (damagedXml: string, twinXml: string, geometry: OmrGeometry | null): void => {
        for (const [, read] of readers) {
            const score = read(damagedXml);
            const expected = read(twinXml);
            expect(flags(score.warnings)).toEqual([CODE]);
            expect(flags(expected.warnings)).toEqual([]);
            expect(unflagged(score)).toStrictEqual(expected);

            const built = buildScoreData(score, geometry);
            const expectedBuilt = buildScoreData(expected, geometry);
            expect(scoreDataSchema.parse(built).warnings).toContain(CODE);
            expect(flags(built.warnings)).toEqual([CODE]);
            expect(flags(expectedBuilt.warnings)).toEqual([]);
            expect(unflagged(built)).toStrictEqual(expectedBuilt);
        }
    };

    const reproXml = singlePiano(
        bar58(tone(pitchOf('C', 5), 2) + tone('<pitch><octave>4</octave></pitch>', 4) + tone(pitchOf('E', 5), 4)),
    );
    const reproRestTwin = singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone('<rest/>', 4) + tone(pitchOf('E', 5), 4)));

    it('warns dropped_pitch on the 5/8 two-staff repro and matches its rest twin with geometry in XML and MXL', () => {
        for (const [, read] of readers) {
            const score = read(reproXml);
            expect(score.notes).toHaveLength(4);
            expect(score.notes.filter((n) => n.h === 0).at(-1)).toMatchObject({ t: 720, p: 76, h: 0 });
            expect(score.warnings).toEqual([CODE]);
        }
        expectMatchesRestTwin(reproXml, reproRestTwin, oneBarGeometry);
    });

    it.each<[string, string]>([
        ['empty self-closing pitch', '<pitch/>'],
        ['empty pitch element', '<pitch></pitch>'],
        ['missing step', '<pitch><octave>4</octave></pitch>'],
        ['empty step', '<pitch><step/><octave>4</octave></pitch>'],
        ['whitespace-only step', '<pitch><step>   </step><octave>4</octave></pitch>'],
        ['unknown step', '<pitch><step>H</step><octave>4</octave></pitch>'],
        ['missing octave', '<pitch><step>C</step></pitch>'],
        ['empty octave', '<pitch><step>C</step><octave/></pitch>'],
        ['non-integer octave', '<pitch><step>C</step><octave>four</octave></pitch>'],
        ['non-numeric alter', '<pitch><step>C</step><alter>sharp</alter><octave>4</octave></pitch>'],
        ['out-of-range high B9', '<pitch><step>B</step><octave>9</octave></pitch>'],
        ['out-of-range high G#9', '<pitch><step>G</step><alter>1</alter><octave>9</octave></pitch>'],
        ['out-of-range low C-2', '<pitch><step>C</step><octave>-2</octave></pitch>'],
        ['out-of-range low Cb-1', '<pitch><step>C</step><alter>-1</alter><octave>-1</octave></pitch>'],
    ])('adds dropped_pitch and matches the rest twin for %s', (_, badPitch) => {
        const damagedXml = singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone(badPitch, 4) + tone(pitchOf('E', 5), 4)));
        expectMatchesRestTwin(damagedXml, reproRestTwin, oneBarGeometry);
    });

    it('matches a chord-rest twin when a chord member pitch fails conversion', () => {
        const chordMember = (body: string) => tone(body, 4, { mark: '<chord/>' });
        const upper = (member: string) =>
            tone(pitchOf('C', 5), 2) +
            tone(pitchOf('D', 5), 4) +
            member +
            tone(pitchOf('G', 5), 4, { mark: '<chord/>' }) +
            tone(pitchOf('E', 5), 4);
        const damagedXml = singlePiano(bar58(upper(chordMember('<pitch><octave>5</octave></pitch>'))));
        const twinXml = singlePiano(bar58(upper(chordMember('<rest/>'))));

        expectMatchesRestTwin(damagedXml, twinXml, oneBarGeometry);
        const score = parseMusicXmlString(damagedXml);
        expect(score.notes.filter((n) => n.h === 0 && n.t === 240).map((n) => n.p)).toEqual([74, 79]);
    });

    it.each<[string, string, string]>([
        [
            'damaged tie-stop alongside an intact tie chain',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 6, { extra: '<tie type="start"/>' }) +
                        tone(pitchOf('E', 5), 4, { extra: '<tie type="start"/>' }),
                    tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="start"/>' }),
                ) +
                    bar58(
                        tone('<pitch><octave>5</octave></pitch>', 6, { extra: '<tie type="stop"/>' }) +
                            tone(pitchOf('E', 5), 4, { extra: '<tie type="stop"/>' }),
                        tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="stop"/>' }),
                        { number: 2, withAttrs: false },
                    ),
            ),
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 6, { extra: '<tie type="start"/>' }) +
                        tone(pitchOf('E', 5), 4, { extra: '<tie type="start"/>' }),
                    tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="start"/>' }),
                ) +
                    bar58(
                        tone('<rest/>', 6) + tone(pitchOf('E', 5), 4, { extra: '<tie type="stop"/>' }),
                        tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="stop"/>' }),
                        { number: 2, withAttrs: false },
                    ),
            ),
        ],
        [
            'damaged tie-start preserving check_tie_stop and intact ties',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 6) +
                        tone('<pitch><octave>5</octave></pitch>', 4, { extra: '<tie type="start"/>' }),
                    tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="start"/>' }),
                ) +
                    bar58(
                        tone(pitchOf('E', 5), 6, { extra: '<tie type="stop"/>' }) + tone(pitchOf('F', 5), 4),
                        tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="stop"/>' }),
                        { number: 2, withAttrs: false },
                    ),
            ),
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 6) + tone('<rest/>', 4),
                    tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="start"/>' }),
                ) +
                    bar58(
                        tone(pitchOf('E', 5), 6, { extra: '<tie type="stop"/>' }) + tone(pitchOf('F', 5), 4),
                        tone(pitchOf('C', 3), 10, { voice: 2, staff: 2, extra: '<tie type="stop"/>' }),
                        { number: 2, withAttrs: false },
                    ),
            ),
        ],
    ])('preserves tie merging and tie warnings for %s', (label, damagedXml, twinXml) => {
        expectMatchesRestTwin(damagedXml, twinXml, twoBarGeometry);
        const parsed = parseMusicXmlString(damagedXml);
        expect(parsed.notes.find((n) => n.h === 1 && n.p === 48)).toMatchObject({ t: 0, d: plain(2400) });
        if (label.includes('damaged tie-start')) {
            expect(parsed.warnings).toContain('check_tie_stop');
        }
    });

    it('deduplicates repeated damage across voices, staves, bars, movements and page merges', () => {
        const multiDamageXml = singlePiano(
            bar58(
                tone('<pitch/>', 2) +
                    tone('<pitch><step>H</step><octave>4</octave></pitch>', 4) +
                    tone(pitchOf('E', 5), 4) +
                    '<backup><duration>10</duration></backup>' +
                    tone('<pitch><step>B</step><octave>9</octave></pitch>', 10, { voice: 3, staff: 1 }),
                tone('<pitch><octave>3</octave></pitch>', 6, { voice: 2, staff: 2 }) +
                    tone(pitchOf('G', 3), 4, { voice: 2, staff: 2 }),
            ) +
                bar58(
                    tone('<pitch><step>C</step><octave>-2</octave></pitch>', 6) + tone(pitchOf('F', 5), 4),
                    undefined,
                    { number: 2, withAttrs: false },
                ),
        );
        for (const [, read] of readers) {
            expect(flags(read(multiDamageXml).warnings)).toEqual([CODE]);
        }

        const damagedMxl = mxl(reproXml);
        const cleanMxl = mxl(reproRestTwin);
        const movements = parseMxlFiles([damagedMxl, cleanMxl, damagedMxl]);
        expect(flags(movements.warnings)).toEqual([CODE]);
        expect(movements.warnings).toContain('multiple_movements_concatenated');
        expect(movements.noteWarningMeasures).toEqual({ dropped_pitch: [0, 2] });

        const section = (file: Buffer, page: number) => ({
            pages: 'pdf' as const,
            score: buildScoreData(parseMxlFiles([file]), null),
            sheets: { from: page, to: page },
        });
        expect(
            flags(mergeScoreDataParts([section(cleanMxl, 1), section(damagedMxl, 2), section(damagedMxl, 3)]).warnings),
        ).toEqual([CODE]);
        expect(flags(mergeScoreDataParts([section(cleanMxl, 1), section(cleanMxl, 2)]).warnings)).toEqual([]);
    });

    it('preserves other warnings when a damaged pitch also has zero duration', () => {
        const damagedXml = singlePiano(
            `<measure number="1">${ATTRS_58}${tone(pitchOf('C', 5), 2)}${tone('<pitch><step>B</step><octave>9</octave></pitch>', 0)}</measure>`,
        );
        for (const [, read] of readers) {
            const score = read(damagedXml);
            expect(score.warnings).toContain(CODE);
            expect(score.warnings).toContain('measure_underfull');
            expect(score.warnings).not.toContain('missing_duration');

            const built = buildScoreData(score, null);
            expect(scoreDataSchema.parse(built).warnings).toEqual(
                expect.arrayContaining([CODE, 'measure_underfull', 'no_geometry']),
            );
        }
    });

    it.each<[string, string, string[]]>([
        [
            'valid notes including C0 and upper MIDI bound G9',
            singlePiano(bar58(tone(pitchOf('C', 0), 2) + tone(pitchOf('G', 9), 4) + tone(pitchOf('E', 5), 4))),
            [],
        ],
        [
            'lower MIDI bound C-1 (MIDI 0)',
            singlePiano(bar58(tone(pitchOf('C', -1), 2) + tone(pitchOf('D', 5), 4) + tone(pitchOf('E', 5), 4))),
            ['uncertain_timed_note'],
        ],
        ['an ordinary rest', reproRestTwin, []],
        [
            'a rest paired with a damaged pitch',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 2) +
                        tone('<rest/><pitch><octave>4</octave></pitch>', 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            [],
        ],
        [
            'a cue note with a damaged pitch',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 2) +
                        tone('<pitch><octave>4</octave></pitch>', 4, { mark: '<cue/>' }) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            [],
        ],
        [
            'a grace note with a damaged pitch',
            singlePiano(
                bar58(
                    tone('<pitch><octave>4</octave></pitch>', '', { mark: '<grace/>' }) +
                        tone(pitchOf('C', 5), 2) +
                        tone(pitchOf('D', 5), 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            [],
        ],
        [
            'an explicit unpitched note',
            singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone('<unpitched/>', 4) + tone(pitchOf('E', 5), 4))),
            [],
        ],
        [
            'a note with no pitch, rest or unpitched element',
            singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone('', 4) + tone(pitchOf('E', 5), 4))),
            [],
        ],
        [
            'a damaged pitch in a part discarded by selectPartTargets',
            singlePiano(
                bar58(tone(pitchOf('C', 5), 2) + tone(pitchOf('D', 5), 4) + tone(pitchOf('E', 5), 4)),
                `<part id="P2"><measure number="1">${ATTRS_58}${tone('<pitch><octave>4</octave></pitch>', 10)}</measure></part>`,
            ),
            ['multi_part_collapsed'],
        ],
    ])('leaves dropped_pitch off %s in XML and MXL', (_, xml, expectedWarnings) => {
        for (const [, read] of readers) {
            const score = read(xml);
            expect(flags(score.warnings)).toEqual([]);
            expect(score.warnings).toEqual(expectedWarnings);
        }
    });

    it.each<[string, string]>([
        ['the 5/8 ticket repro', reproXml],
        [
            'missing step',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 2) + tone('<pitch><octave>5</octave></pitch>', 4) + tone(pitchOf('E', 5), 4),
                ),
            ),
        ],
        ['empty pitch', singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone('<pitch/>', 4) + tone(pitchOf('E', 5), 4)))],
        [
            'out-of-range B9',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 2) +
                        tone('<pitch><step>B</step><octave>9</octave></pitch>', 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
        ],
    ])('still refuses %s in buildVerifiedScoreData across XML and MXL', (_, xml) => {
        for (const input of [
            { format: 'musicxml' as const, xml },
            { format: 'mxl' as const, bytes: mxl(xml) },
        ]) {
            expect(() => buildVerifiedScoreData(input)).toThrow(JobError);
            try {
                buildVerifiedScoreData(input);
            } catch (err) {
                expect((err as JobError).code).toBe(ERROR_CODES.musicXmlParseFailed);
            }
        }
    });

    it.each<[string, string, string[]]>([
        [
            'missing_duration without dropped_pitch',
            singlePiano(bar58(tone(pitchOf('C', 5), 2) + tone(pitchOf('D', 5), '') + tone(pitchOf('E', 5), 8))),
            ['missing_duration'],
        ],
        [
            'uncertain_timed_note without dropped_pitch',
            singlePiano(
                bar58(
                    tone('<pitch><step>C</step><step>D</step><octave>5</octave></pitch>', 2) +
                        tone(pitchOf('D', 5), 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            ['uncertain_timed_note'],
        ],
        [
            'missing_duration with dropped_pitch',
            singlePiano(
                bar58(
                    tone(pitchOf('C', 5), 2) +
                        tone(pitchOf('F', 5), '') +
                        tone('<pitch><octave>4</octave></pitch>', 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            ['missing_duration', CODE],
        ],
        [
            'uncertain_timed_note with dropped_pitch',
            singlePiano(
                bar58(
                    tone('<pitch><step>C</step><step>D</step><octave>5</octave></pitch>', 2) +
                        tone('<pitch><octave>4</octave></pitch>', 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            ['uncertain_timed_note', CODE],
        ],
        [
            'missing_duration, uncertain_timed_note and dropped_pitch together',
            singlePiano(
                bar58(
                    tone('<pitch><step>C</step><step>D</step><octave>5</octave></pitch>', 2) +
                        tone(pitchOf('F', 5), '') +
                        tone('<pitch><octave>4</octave></pitch>', 4) +
                        tone(pitchOf('E', 5), 4),
                ),
            ),
            ['uncertain_timed_note', 'missing_duration', CODE],
        ],
    ])('preserves %s in XML and MXL', (_, xml, expectedWarnings) => {
        for (const [, read] of readers) {
            const score = read(xml);
            expect(score.warnings).toEqual(expectedWarnings);

            const built = buildScoreData(score, oneBarGeometry);
            expect(scoreDataSchema.parse(built).warnings).toEqual(expectedWarnings);
        }
    });
});
