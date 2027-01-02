import { readFileSync } from 'node:fs';

import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runAudiveris } from './audiveris.js';
import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { parseMusicXmlString, parseMxlFiles } from './musicxml.js';
import { parseOmrGeometry } from './omrGeometry.js';
import { scoreDataSchema, TICKS_PER_QUARTER } from './scoreData.js';
import { buildVerifiedScoreData } from './verifiedScore.js';
import type { VerifiedScoreInput } from './verifiedScore.js';

vi.mock('./audiveris.js', () => ({ runAudiveris: vi.fn() }));

const fixture = (name: string): Buffer => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));

const tinyXml = fixture('tiny.musicxml').toString('utf8');

const TITLE = 'Cleffy Test Piece';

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

const metronome = (perMinute: number): string =>
    `<metronome><beat-unit>quarter</beat-unit><per-minute>${perMinute}</per-minute></metronome>`;

const timeSignature = (beats: string, staff?: string, beatType = '4'): string =>
    `<time${staff === undefined ? '' : ` number="${staff}"`}><beats>${beats}</beats><beat-type>${beatType}</beat-type></time>`;

const unmeasured = (marker = '<senza-misura/>'): string => `<attributes><time>${marker}</time></attributes>`;

/** A 5/4 pickup bar, then `opening` in bar 1, then 4/4 from bar 2. */
const afterFiveFour = (opening: string): string =>
    tinyXml
        .replace('<beats>4<', '<beats>3+2<')
        .replace('<measure number="1">', `$&${opening}`)
        .replace('<measure number="2">', `$&<attributes>${timeSignature('4')}</attributes>`);

/** Two one-bar parts, which the parser plays as two hands. */
const twoParts = (first: string, second: string): string =>
    `<score-partwise><part-list><score-part id="P1"><part-name>Right hand</part-name></score-part><score-part id="P2"><part-name>Left hand</part-name></score-part></part-list>${[
        first,
        second,
    ]
        .map(
            (time, index) =>
                `<part id="P${index + 1}"><measure number="1"><attributes>${time}</attributes>${wholeNote(index === 0 ? 'A' : 'C')}</measure></part>`,
        )
        .join('')}</score-partwise>`;

const staffSignatures = (...staves: string[]): string =>
    staves
        .map((staff) => `<key number="${staff}"><fifths>0</fifths></key>`)
        .concat(staves.map((staff) => timeSignature('4', staff)))
        .join('');

const chordTone = (duration: number): string =>
    `<note><chord/><pitch><step>B</step><octave>5</octave></pitch><duration>${duration}</duration></note>`;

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

const tiedNote = (pitch: string, duration: number, staff: 1 | 2, ...ties: Array<'start' | 'stop'>): string =>
    `<note><pitch><step>${pitch[0]}</step><octave>${pitch[1]}</octave></pitch><duration>${duration}</duration>${ties
        .map((type) => `<tie type="${type}"/>`)
        .join('')}<voice>${staff}</voice><staff>${staff}</staff></note>`;

const grandStaffBar = (number: number, right: string, left: string, open = '', close = ''): string =>
    `<measure number="${number}">${open}${right}<backup><duration>4</duration></backup>${left}${close}</measure>`;

/** |: 1 | 2 |1. 3 :|2. 4 | 5 |, where bar 2 ties both hands into each ending and ending 2 ties the left on. */
const TIED_ENDINGS_XML = `<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    ${grandStaffBar(
        1,
        tiedNote('C5', 4, 1),
        tiedNote('C3', 4, 2),
        `<attributes><divisions>1</divisions>${timeSignature('4')}<staves>2</staves></attributes>
         <barline location="left"><repeat direction="forward"/></barline>`,
    )}
    ${grandStaffBar(2, tiedNote('D5', 2, 1) + tiedNote('E5', 2, 1, 'start'), tiedNote('G2', 4, 2, 'start'))}
    ${grandStaffBar(
        3,
        tiedNote('E5', 2, 1, 'stop') + tiedNote('F5', 2, 1),
        tiedNote('G2', 2, 2, 'stop') + tiedNote('C3', 2, 2),
        '<barline location="left"><ending number="1" type="start"/></barline>',
        '<barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline>',
    )}
    ${grandStaffBar(
        4,
        tiedNote('E5', 1, 1, 'stop') + tiedNote('G5', 3, 1),
        tiedNote('G2', 4, 2, 'stop', 'start'),
        '<barline location="left"><ending number="2" type="start"/></barline>',
        '<barline location="right"><ending number="2" type="stop"/></barline>',
    )}
    ${grandStaffBar(5, tiedNote('C5', 4, 1), tiedNote('G2', 2, 2, 'stop') + tiedNote('C3', 2, 2))}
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

    it('attacks each tie chain once per pass when it crosses into alternate endings', () => {
        const score = buildVerifiedScoreData({ format: 'musicxml', xml: TIED_ENDINGS_XML });

        expect(scoreDataSchema.safeParse(score).success).toBe(true);
        expect(score.warnings).toContain('repeats_unrolled');
        expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 2, 0, 1, 3, 4]);
        expect(score.totalTicks).toBe(7 * 1920);
        // Worked out by hand: a bar is 1920 ticks and an unslurred note or chain sounds for 90% of its written length.
        expect(score.notes).toEqual([
            { t: 0, d: 1728, p: 72, h: 0 },
            { t: 0, d: 1728, p: 48, h: 1 },
            { t: 1920, d: 864, p: 74, h: 0 },
            { t: 1920, d: 2592, p: 43, h: 1 }, // G2: whole + half
            { t: 2880, d: 1728, p: 76, h: 0 }, // E5: half + half
            { t: 4800, d: 864, p: 77, h: 0 },
            { t: 4800, d: 864, p: 48, h: 1 },
            { t: 5760, d: 1728, p: 72, h: 0 },
            { t: 5760, d: 1728, p: 48, h: 1 },
            { t: 7680, d: 864, p: 74, h: 0 },
            { t: 7680, d: 4320, p: 43, h: 1 }, // G2: whole + whole + half
            { t: 8640, d: 1296, p: 76, h: 0 }, // E5: half + quarter
            { t: 10080, d: 1296, p: 79, h: 0 },
            { t: 11520, d: 1728, p: 72, h: 0 },
            { t: 12480, d: 864, p: 48, h: 1 },
        ]);
        expect(buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(TIED_ENDINGS_XML) })).toEqual(score);
    });

    describe('ties and grace notes on each pass of a repeat', () => {
        const FORWARD = '<barline location="left"><repeat direction="forward"/></barline>';
        const backward = (times = 2): string =>
            `<barline location="right"><repeat direction="backward" times="${times}"/></barline>`;
        const endingStart = (number: number): string =>
            `<barline location="left"><ending number="${number}" type="start"/></barline>`;
        const endingStop = (number: number, repeat = ''): string =>
            `<barline location="right"><ending number="${number}" type="stop"/>${repeat}</barline>`;
        const REPEAT_BACK = '<repeat direction="backward"/>';
        const move = (kind: 'backup' | 'forward', duration: number): string =>
            `<${kind}><duration>${duration}</duration></${kind}>`;
        const grace = (step: string): string =>
            `<note><grace/><pitch><step>${step}</step><octave>4</octave></pitch></note>`;
        const rest = (duration: number): string => `<note><rest/><duration>${duration}</duration></note>`;
        const tie = (type: 'start' | 'stop', timeOnly?: string): string =>
            `<tie type="${type}"${timeOnly === undefined ? '' : ` time-only="${timeOnly}"`}/>`;
        const played = (step: string, duration: number, ties = '', voice = 1, mark = 'tenuto'): string =>
            `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>${duration}</duration>${ties}<voice>${voice}</voice><notations><articulations><${mark}/></articulations></notations></note>`;

        /** Performs 4/4 bars of 1920 ticks. */
        const perform = (bars: string[]) => {
            const measures = bars.map(
                (content, index) =>
                    `<measure number="${index + 1}">${index === 0 ? `<attributes><divisions>1</divisions>${timeSignature('4')}</attributes>` : ''}${content}</measure>`,
            );
            const xml = `<score-partwise><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures.join('')}</part></score-partwise>`;
            return buildVerifiedScoreData({ format: 'musicxml', xml });
        };
        /** Every attack on `pitch` as [onset, duration]. */
        const attacks = (pitch: number, ...bars: string[]): Array<[number, number]> =>
            perform(bars)
                .notes.filter((note) => note.p === pitch)
                .map((note) => [note.t, note.d]);
        const warningsOf = (...bars: string[]): string[] => perform(bars).warnings;
        const C4 = 60;
        const D4 = 62;
        const F4 = 65;

        it.each([
            ['at the start of the next bar', [played('E', 4)], [1810, 3730]],
            ['after a rest in the next bar', [rest(2) + played('E', 2)], [1810, 4690]],
            ['two bars later', [rest(4), played('E', 4)], [1810, 5650]],
        ])(
            'plays a grace note before the backward repeat on each pass when its main note is %s',
            (_, after, onsets) => {
                const bars = [FORWARD + played('C', 4) + grace('D') + backward(), ...after];
                expect(attacks(D4, ...bars)).toEqual(onsets.map((onset) => [onset, 110]));
            },
        );

        it('plays grace notes before a final backward repeat, where only the jump leads to a main note', () => {
            const bars = [FORWARD + played('C', 4), played('E', 4) + grace('D') + grace('F') + backward()];
            expect(attacks(D4, ...bars)).toEqual([
                [3620, 110],
                [7460, 110],
            ]);
            expect(attacks(F4, ...bars)).toEqual([
                [3730, 110],
                [7570, 110],
            ]);
            expect(warningsOf(...bars)).not.toContain('grace_notes_skipped');
        });

        it('still leaves out a grace note with no main note when nothing repeats', () => {
            const bars = [played('C', 4), played('E', 4) + grace('D')];
            expect(attacks(D4, ...bars)).toEqual([]);
            expect(warningsOf(...bars)).toContain('grace_notes_skipped');
        });

        const restAfterGrace = played('E', 1) + grace('D') + rest(3);

        it.each([
            ['an earlier bar repeats', [FORWARD + played('C', 4) + backward(), restAfterGrace]],
            [
                'it closes the final ending',
                [
                    FORWARD + played('C', 4),
                    endingStart(1) + played('G', 4) + endingStop(1, REPEAT_BACK),
                    endingStart(2) + restAfterGrace + endingStop(2),
                ],
            ],
            [
                'the repeat it sits in has no main note to go back to',
                [played('C', 4), FORWARD + rest(1) + grace('D') + rest(3) + backward()],
            ],
        ])('leaves out a grace note with no main note after it when %s', (_, bars) => {
            expect(attacks(D4, ...bars)).toEqual([]);
            expect(warningsOf(...bars)).toContain('grace_notes_skipped');
        });

        it('keeps a written rest silent after a grace note that a repeat does lead on from', () => {
            const bars = [FORWARD + played('C', 4), restAfterGrace + backward()];
            expect(attacks(D4, ...bars)).toEqual([
                [2290, 110],
                [6130, 110],
            ]);
            expect(warningsOf(...bars)).not.toContain('grace_notes_skipped');
        });

        /** Every attack in the order it sounds. */
        const sounding = (...bars: string[]): Array<[number, number]> => {
            const { notes } = perform(bars);
            return notes.map((note): [number, number] => [note.p, note.t]).sort((a, b) => a[1] - b[1]);
        };
        // The bars' <divisions> make a duration of 1 a quarter, so a sixteenth redefines them for the rest of the part.
        const SIXTEENTHS = '<attributes><divisions>4</divisions></attributes>';
        const E4 = 64;
        const G4 = 67;
        const sixteenthWithGraces = played('E', 1) + grace('D') + grace('F');

        it.each([
            [
                'a rest follows and a repeat leads on',
                [FORWARD + SIXTEENTHS + played('C', 16), sixteenthWithGraces + rest(15) + backward()],
                [
                    [E4, 1920],
                    [D4, 1960],
                    [F4, 2000],
                    [E4, 5760],
                    [D4, 5800],
                    [F4, 5840],
                ],
            ],
            [
                'the main note follows in the bar',
                [SIXTEENTHS + played('C', 16), sixteenthWithGraces + played('G', 15)],
                [
                    [E4, 1920],
                    [D4, 1960],
                    [F4, 2000],
                    [G4, 2040],
                ],
            ],
            [
                'the main note is over the barline',
                [SIXTEENTHS + rest(15) + sixteenthWithGraces, played('G', 16)],
                [
                    [E4, 1800],
                    [D4, 1840],
                    [F4, 1880],
                    [G4, 1920],
                ],
            ],
            [
                'a repeat jumps before the main note, which a rest precedes on the last pass',
                [FORWARD + SIXTEENTHS + rest(15) + sixteenthWithGraces + backward(), rest(4) + played('G', 12)],
                [
                    [E4, 1800],
                    [D4, 1840],
                    [F4, 1880],
                    [E4, 3720],
                    [D4, 4100],
                    [F4, 4210],
                    [G4, 4320],
                ],
            ],
        ])('fits grace notes inside the short note before them when %s', (_, bars, expected) => {
            expect(sounding(...bars).filter(([pitch]) => pitch !== C4)).toEqual(expected);
        });

        it('keeps grace notes after a rest behind the grace notes before it', () => {
            const groups = played('E', 4) + grace('D') + rest(2) + grace('F') + grace('G') + grace('A') + rest(10);
            const bars = [FORWARD + SIXTEENTHS + played('C', 16), groups + backward()];
            expect(sounding(...bars).slice(0, 6)).toEqual([
                [C4, 0],
                [E4, 1920],
                [D4, 2290],
                [F4, 2460],
                [G4, 2520],
                [69, 2580],
            ]);
        });

        it.each([
            [
                'the bar it returns to opens with its main note',
                played('C', 16),
                [
                    [D4, 3730],
                    [F4, 3768],
                    [G4, 3804],
                    [C4, 3840],
                ],
            ],
            [
                'a short rest comes first there',
                rest(1) + played('C', 15),
                [
                    [D4, 3730],
                    [F4, 3740],
                    [G4, 3850],
                    [C4, 3960],
                ],
            ],
        ])('plays grace notes closing a repeat before those it returns to when %s', (_, opening, expected) => {
            const bars = [
                FORWARD + SIXTEENTHS + grace('F') + grace('G') + opening,
                played('E', 16) + grace('D') + backward(),
            ];
            expect(sounding(...bars).filter(([, tick]) => tick >= 3700 && tick < 4000)).toEqual(expected);
        });

        it('ends each fitted grace note where the next note starts', () => {
            const bars = [SIXTEENTHS + sixteenthWithGraces + played('G', 15)];
            expect(attacks(D4, ...bars)).toEqual([[40, 40]]);
            expect(attacks(F4, ...bars)).toEqual([[80, 40]]);
        });

        it.each([
            ['one grace note after a sixteenth', played('E', 1) + grace('D') + played('G', 15), [[10, 110]]],
            [
                'two grace notes after an eighth',
                played('E', 2) + grace('D') + grace('F') + played('G', 14),
                [[20, 110]],
            ],
        ])('keeps the usual length of %s, which already fit', (_, bar, expected) => {
            expect(attacks(D4, SIXTEENTHS + bar)).toEqual(expected);
        });

        it('fits grace notes that open a bar inside the note performed before them', () => {
            const bars = [
                FORWARD + SIXTEENTHS + rest(15) + played('E', 1),
                endingStart(1) + played('C', 16) + endingStop(1, REPEAT_BACK),
                endingStart(2) + grace('D') + grace('F') + played('G', 16) + endingStop(2),
            ];
            expect(attacks(D4, ...bars)).toEqual([[5680, 40]]);
            expect(attacks(F4, ...bars)).toEqual([[5720, 40]]);
        });

        it.each([
            ['the next bar holds its main note', [played('G', 4)], [3730]],
            ['nothing follows it', [], []],
        ])(
            'does not lead a closing grace note into the other hand at the start of its bar when %s',
            (_, after, onsets) => {
                const otherHand = move('backup', 4) + played('A', 2, '', 5) + played('B', 2, '', 5);
                const bars = [played('C', 4), played('E', 4) + grace('D') + otherHand, ...after];
                expect(attacks(D4, ...bars).map(([onset]) => onset)).toEqual(onsets);
            },
        );

        it('warns about a skipped grace note even when a repeat plays another one', () => {
            const bars = [FORWARD + played('C', 4) + grace('F') + backward(), rest(1) + grace('D') + rest(3)];
            expect(attacks(F4, ...bars)).toEqual([
                [1810, 110],
                [3730, 110],
            ]);
            expect(attacks(D4, ...bars)).toEqual([]);
            expect(warningsOf(...bars)).toContain('grace_notes_skipped');
        });

        it('plays grace notes before the brackets in order on the way into each ending', () => {
            const bars = [
                FORWARD + played('C', 4) + grace('D') + grace('F'),
                endingStart(1) + played('E', 4) + endingStop(1, REPEAT_BACK),
                endingStart(2) + played('G', 4) + endingStop(2),
            ];
            expect(attacks(D4, ...bars)).toEqual([
                [1700, 110],
                [5540, 110],
            ]);
            expect(attacks(F4, ...bars)).toEqual([
                [1810, 110],
                [5650, 110],
            ]);
        });

        it('plays a grace note that opens the first ending only on the way into that ending', () => {
            const bars = [
                FORWARD + played('C', 4),
                endingStart(1) + grace('D') + played('E', 4) + endingStop(1, REPEAT_BACK),
                endingStart(2) + played('G', 4) + endingStop(2),
            ];
            expect(attacks(D4, ...bars)).toEqual([[1810, 110]]);
        });

        it.each([
            ['both ends', '3', '2', [0, 1920, 3840, 5760, 9600]],
            ['only the end that starts it', undefined, '2', [0, 1920, 3840, 5760, 9600]],
            ['only the end that stops it', '3', undefined, [0, 1920, 3840, 5760, 9600]],
            ['a list of passes', '2, 3', '1,2', [0, 1920, 5760, 9600]],
            ['neither end', undefined, undefined, [0, 1920, 5760, 9600]],
        ])('joins a tie across the backward repeat on the passes named by %s', (_, stop, start, onsets) => {
            const bars = [
                FORWARD + played('C', 4, tie('stop', stop)),
                played('C', 4, tie('start', start)) + backward(3),
            ];
            expect(attacks(C4, ...bars).map(([onset]) => onset)).toEqual(onsets);
        });

        it('counts passes, not visits, for a time-only tie inside the second ending', () => {
            const bars = [
                FORWARD + played('C', 4, tie('start', '2')),
                endingStart(1) + played('C', 4, tie('stop')) + endingStop(1, REPEAT_BACK),
                endingStart(2) + played('C', 4, tie('stop', '2') + tie('start', '2')),
                played('C', 4, tie('stop', '2')) + endingStop(2),
            ];
            expect(attacks(C4, ...bars)).toEqual([
                [0, 1920],
                [1920, 1920],
                [3840, 5760],
            ]);
        });

        it('starts counting passes again for a bar after the repeat', () => {
            const bars = [
                FORWARD + played('E', 4) + backward(),
                played('C', 4, tie('start', '1')),
                played('C', 4, tie('stop', '1')),
            ];
            expect(attacks(C4, ...bars)).toEqual([[3840, 3840]]);
        });

        it('plays the first pass of a time-only tie when nothing repeats', () => {
            const tied = (pass: string): string[] => [
                played('C', 4, tie('start', pass)),
                played('C', 4, tie('stop', pass)),
            ];
            expect(attacks(C4, ...tied('1'))).toEqual([[0, 3840]]);
            expect(attacks(C4, ...tied('2'))).toEqual([
                [0, 1920],
                [1920, 1920],
            ]);
        });

        // Voice 1 holds a whole note while voice 2, renumbered to 3 in the next bar, ties a quarter into a short stop.
        const shortStop = played('C', 1, tie('stop'), 3, 'staccato');
        const longStop = played('C', 4, tie('stop'));
        const twoTies =
            played('C', 4, tie('start')) + move('backup', 4) + move('forward', 3) + played('C', 1, tie('start'), 2);
        const stopOrders: Array<[string, string]> = [
            ['renumbered', shortStop + move('backup', 1) + longStop],
            ['exact', longStop + move('backup', 4) + shortStop],
        ];

        it.each(stopOrders)('keeps each voice its own tie at a jump when the %s stop is written first', (_, stops) => {
            const onSecondPass = attacks(C4, FORWARD + stops, twoTies + backward()).filter(
                ([onset]) => onset >= 1920 && onset < 3840,
            );
            expect(onSecondPass).toEqual([
                [1920, 3840],
                [3360, 480],
            ]);
        });

        it.each(stopOrders)(
            'keeps each voice its own tie with no repeat when the %s stop is written first',
            (_, stops) => {
                expect(attacks(C4, twoTies, stops)).toEqual([
                    [0, 3840],
                    [1440, 480],
                ]);
            },
        );

        it('still joins a renumbered voice when no exact stop needs the tie', () => {
            const bars = [FORWARD + played('C', 4, tie('stop'), 3), played('C', 4, tie('start')) + backward()];
            expect(attacks(C4, ...bars).map(([onset]) => onset)).toEqual([0, 1920, 5760]);
        });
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
        ['a byte order mark', `\uFEFF${tinyXml}`],
        [
            'escaped, quoted and commented ampersands',
            tinyXml.replace(
                'Cleffy Test Piece',
                'A &amp; B &#38; &#x1D11E;<![CDATA[ & <!-- <? ]]>]]&gt;<!-- C & D --><?e F & G?>',
            ),
        ],
        ['a decimal tempo', tinyXml.replace('tempo="96"', 'tempo=" 96.0 "')],
        ['a tempo range beside the exact tempo', tinyXml.replace('>96</per-minute>', '>c. 92-96</per-minute>')],
        ['one time and key signature per staff', tinyXml.replace(/<key>.*?<\/time>/s, staffSignatures('1', '2'))],
        ['staff numbers with leading zeros', tinyXml.replace(/<key>.*?<\/time>/s, staffSignatures('01', '02'))],
        ['a clef number with a leading zero', tinyXml.replace('<clef number="2">', '<clef number="02">')],
        [
            'staves whose meters fill the same bar',
            tinyXml.replace('</time>', `</time>${timeSignature('2', '2', '2')}`).replace('<time>', '<time number="1">'),
        ],
        ['an additive meter', tinyXml.replace('<beats>4<', '<beats>3+1<')],
        [
            'a meter restated after the notes',
            tinyXml.replace('</measure>', `<attributes>${timeSignature('4')}</attributes></measure>`),
        ],
        ['a third staff', tinyXml.replace('<staves>2<', '<staves>3<').replaceAll('<staff>2<', '<staff>3<')],
    ])('still plays every note with %s', (_name, xml) => {
        expect(buildVerifiedScoreData({ format: 'musicxml', xml })).toEqual(
            buildVerifiedScoreData({ format: 'musicxml', xml: tinyXml }),
        );
    });

    it('sums an additive meter before the next one starts', () => {
        const score = buildVerifiedScoreData({
            format: 'musicxml',
            xml: afterFiveFour(`<attributes>${timeSignature('4')}</attributes>`),
        });

        expect(score.timeSignatures.map(({ num, den }) => [num, den])).toEqual([
            [5, 4],
            [4, 4],
            [3, 4],
        ]);
        expect(score.notes.find((note) => note.p === 81)?.t).toBe(5 * TICKS_PER_QUARTER);
    });

    it('plays parts together when their meters fill the same bar', () => {
        const xml = twoParts(timeSignature('4'), timeSignature('2', undefined, '2'));

        expect(buildVerifiedScoreData({ format: 'musicxml', xml }).notes.map((note) => note.t)).toEqual([0, 0]);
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

    it('plays a grace note and its chord before the beat', () => {
        const grace = (step: string, chord = ''): string =>
            `<note><grace/>${chord}<pitch><step>${step}</step><octave>5</octave></pitch></note>`;
        const half = (note: string): string => note.replace('<duration>4<', '<duration>2<');
        const xml = REPEAT_XML.replace(
            wholeNote('B'),
            half('<note><rest/><duration>4</duration></note>') +
                grace('D') +
                grace('F', '<chord/>') +
                half(wholeNote('B')),
        );

        const notes = buildVerifiedScoreData({ format: 'musicxml', xml }).notes;
        expect(notes.map((note) => note.p).sort()).toEqual([60, 69, 69, 71, 74, 77]);
    });

    it.each([4, 7, 8])('plays a chord note of duration %i with a note of duration 8', (duration) => {
        const xml = tinyXml.replace(/(<chord\/>.*?<\/note>)/, `$1${chordTone(duration)}`);

        const notes = buildVerifiedScoreData({ format: 'musicxml', xml }).notes;
        const base = notes.find((note) => note.p === 76 && note.t === TICKS_PER_QUARTER);
        const joined = notes.find((note) => note.p === 83 && note.t === TICKS_PER_QUARTER);
        expect(joined?.d).toBe(((base?.d ?? 0) * duration) / 8);
    });

    it('plays marks that repeat in separate directions', () => {
        const direction = (mark: string): string => `<direction>${mark}</direction>`;
        const type = (mark: string): string => direction(`<direction-type>${mark}</direction-type>`);
        const xml = REPEAT_XML.replace(wholeNote('A'), `${direction('<sound tempo="42"/>')}${wholeNote('A')}`).replace(
            wholeNote('C'),
            `${type(metronome(96))}${type('<wedge type="crescendo"/>')}${wholeNote('C')}${type('<wedge type="stop"/>')}`,
        );

        expect(buildVerifiedScoreData({ format: 'musicxml', xml }).tempos?.map((tempo) => tempo.bpm)).toEqual([42, 96]);
    });

    it('converts a dotted metronome mark when no exact tempo is given', () => {
        const xml = tinyXml
            .replace('<sound tempo="96"/>', '')
            .replace('<beat-unit>quarter</beat-unit>', '<beat-unit>quarter</beat-unit><beat-unit-dot/>');

        expect(buildVerifiedScoreData({ format: 'musicxml', xml }).defaultBpm).toBe(144);
    });

    it('reads standalone measure sound tempos in plain MusicXML and MXL', () => {
        const q = (step: string, octave = 4): string =>
            `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><voice>1</voice></note>`;
        const xml = `<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>4</divisions>${timeSignature('4')}</attributes>
      <sound tempo="72"/>
      ${q('C')}${q('D')}
      <sound tempo="105"/>
      ${q('E')}${q('F')}
    </measure>
    <measure number="2">
      <sound tempo="84.6"/>
      ${q('G')}${q('A')}${q('B')}${q('C', 5)}
    </measure>
  </part>
</score-partwise>`;

        const fromXml = buildVerifiedScoreData({ format: 'musicxml', xml });
        const fromMxl = buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(xml) });

        expect(scoreDataSchema.safeParse(fromXml).success).toBe(true);
        expect(fromXml.defaultBpm).toBe(72);
        expect(fromXml.tempos).toEqual([
            { tick: 0, bpm: 72, src: 'sound' },
            { tick: 960, bpm: 105, src: 'sound' },
            { tick: 1920, bpm: 85, src: 'sound' },
        ]);
        expect(fromMxl).toEqual(fromXml);
    });

    const soundMark = (tempo: number, mode: 'standalone' | 'direction'): string =>
        mode === 'standalone' ? `<sound tempo="${tempo}"/>` : `<direction><sound tempo="${tempo}"/></direction>`;

    const quarter = (step: string, octave: number, staff = 1): string =>
        `<note><pitch><step>${step}</step><octave>${octave}</octave></pitch><duration>4</duration><voice>${staff}</voice><staff>${staff}</staff></note>`;

    const singlePart = (measures: string): string =>
        `<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${measures}</part></score-partwise>`;

    it.each<[string, (mode: 'standalone' | 'direction') => string, Array<{ tick: number; bpm: number; src: 'sound' }>]>(
        [
            [
                'after a backup on a two-staff bar',
                (mode) =>
                    singlePart(
                        `<measure number="1"><attributes><divisions>4</divisions>${timeSignature('4')}<staves>2</staves></attributes>` +
                            `${soundMark(80, mode)}${quarter('C', 5, 1)}${quarter('D', 5, 1)}${quarter('E', 5, 1)}${quarter('F', 5, 1)}` +
                            `<backup><duration>16</duration></backup>` +
                            `${quarter('C', 3, 2)}${quarter('D', 3, 2)}${soundMark(112, mode)}${quarter('E', 3, 2)}${quarter('F', 3, 2)}</measure>`,
                    ),
                [
                    { tick: 0, bpm: 80, src: 'sound' },
                    { tick: 960, bpm: 112, src: 'sound' },
                ],
            ],
            [
                'inside a repeated bar with a tie across the ending boundary',
                (mode) =>
                    REPEAT_XML.replace(
                        wholeNote('A'),
                        `${soundMark(80, mode)}${tiedNote('A4', 2, 1)}${tiedNote('B4', 2, 1, 'start')}`,
                    )
                        .replace(
                            wholeNote('B'),
                            `${soundMark(110, mode)}${tiedNote('B4', 2, 1, 'stop')}${tiedNote('C5', 2, 1)}`,
                        )
                        .replace(
                            wholeNote('C'),
                            `${soundMark(96, mode)}${tiedNote('B4', 2, 1, 'stop')}${tiedNote('D5', 2, 1)}`,
                        ),
                [
                    { tick: 0, bpm: 80, src: 'sound' },
                    { tick: 1920, bpm: 110, src: 'sound' },
                    { tick: 3840, bpm: 80, src: 'sound' },
                    { tick: 5760, bpm: 96, src: 'sound' },
                ],
            ],
            [
                'with an opening tempo word',
                (mode) =>
                    singlePart(
                        `<measure number="1"><attributes><divisions>4</divisions>${timeSignature('4')}</attributes>` +
                            `<direction><direction-type><words>Allegro</words></direction-type></direction>` +
                            `${soundMark(76, mode)}${quarter('C', 4)}${quarter('D', 4)}${quarter('E', 4)}${quarter('F', 4)}</measure>`,
                    ),
                [{ tick: 0, bpm: 76, src: 'sound' }],
            ],
            [
                'with a later speed change in bar 2',
                (mode) =>
                    singlePart(
                        `<measure number="1"><attributes><divisions>4</divisions>${timeSignature('4')}</attributes>` +
                            `${soundMark(72, mode)}${quarter('C', 4)}${quarter('D', 4)}${quarter('E', 4)}${quarter('F', 4)}</measure>` +
                            `<measure number="2">${quarter('G', 4)}${quarter('A', 4)}${soundMark(108, mode)}${quarter('B', 4)}${quarter('C', 5)}</measure>`,
                    ),
                [
                    { tick: 0, bpm: 72, src: 'sound' },
                    { tick: 2880, bpm: 108, src: 'sound' },
                ],
            ],
        ],
    )('standalone sound tempo plays like the same sound in a direction: %s', (_name, buildXml, expectedTempos) => {
        const standalone = buildVerifiedScoreData({ format: 'musicxml', xml: buildXml('standalone') });
        const directed = buildVerifiedScoreData({ format: 'musicxml', xml: buildXml('direction') });

        expect(standalone.tempos).toEqual(expectedTempos);
        expect(standalone.tempos).toEqual(directed.tempos);
        expect(standalone.defaultBpm).toBe(directed.defaultBpm);
        expect(standalone.notes).toEqual(directed.notes);
        expect(standalone.timeSignatures).toEqual(directed.timeSignatures);
        expect(standalone.measures).toEqual(directed.measures);
        expect(standalone.warnings).toEqual(directed.warnings);
        expect(standalone).toEqual(directed);
    });

    const importBoth = (xml: string) => {
        const score = buildVerifiedScoreData({ format: 'musicxml', xml });
        expect(buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(xml) })).toEqual(score);
        expect(scoreDataSchema.safeParse(score).success).toBe(true);
        return score;
    };

    const secondsAt = (tempos: ReadonlyArray<{ tick: number; bpm: number }> | undefined, tick: number): number =>
        (tempos ?? []).reduce((seconds, tempo, i, all) => {
            const end = Math.min(tick, all[i + 1]?.tick ?? tick);
            return seconds + (Math.max(0, end - tempo.tick) * 60) / (tempo.bpm * TICKS_PER_QUARTER);
        }, 0);

    describe('tempo changes offset within a direction', () => {
        const START = '<direction><sound tempo="120"/></direction>';
        const WORDS = '<direction-type><words>Meno mosso</words></direction-type>';
        const SLOWER = '<sound tempo="60"/>';
        const placed = `<direction>${WORDS}${SLOWER}</direction>`;
        const offsetBy = (divisions: string, sound = SLOWER): string =>
            `<direction>${WORDS}<offset sound="yes">${divisions}</offset>${sound}</direction>`;

        type MarksBeforeBeat = Partial<Record<0 | 1 | 2 | 3, string>>;
        const bar = (number: number, divisions: number, lastStaff: MarksBeforeBeat = {}, staves = 1): string => {
            const line = (staff: number): string =>
                ([0, 1, 2, 3] as const)
                    .map((beat) => {
                        const mark = staff === staves ? (lastStaff[beat] ?? '') : '';
                        return mark + tiedNote(`C${6 - staff}`, divisions, staff as 1 | 2);
                    })
                    .join('');
            const lines = Array.from({ length: staves }, (_, i) => line(i + 1));
            const attributes = `<attributes><divisions>${divisions}</divisions>${timeSignature('4')}<staves>${staves}</staves></attributes>`;
            return `<measure number="${number}">${attributes}${lines.join(`<backup><duration>${divisions * 4}</duration></backup>`)}</measure>`;
        };
        const threeBars = (second: MarksBeforeBeat, staves = 1): string =>
            singlePart(bar(1, 8, { 0: START }, staves) + bar(2, 8, second, staves) + bar(3, 8, {}, staves));

        const parsed = (xml: string) => buildScoreData(parseMusicXmlString(xml), null);
        const expectTwins = (xml: string, twin: string) => {
            expect(parsed(xml)).toEqual(parsed(twin));
            const score = importBoth(xml);
            expect(score).toEqual(importBoth(twin));
            return score;
        };
        const changesAt = (...ticks: number[]) => [
            { tick: 0, bpm: 120, src: 'sound' },
            ...ticks.map((tick) => ({ tick, bpm: 60, src: 'sound' })),
        ];

        it('slows from 120 to 60 on beat three of bar two, ending at nine seconds', () => {
            const xml = threeBars({ 0: offsetBy('16') });

            for (const score of [parsed(xml), importBoth(xml)]) {
                expect(score.tempos).toEqual(changesAt(2880));
                expect(score.totalTicks).toBe(5760);
                expect(secondsAt(score.tempos, score.totalTicks)).toBeCloseTo(9, 9);
            }
        });

        it.each<[string, string, string, number[]]>([
            ['later in the bar', threeBars({ 0: offsetBy('16') }), threeBars({ 2: placed }), [2880]],
            ['earlier in the bar', threeBars({ 3: offsetBy('-16') }), threeBars({ 1: placed }), [2400]],
            ['back to the downbeat', threeBars({ 2: offsetBy('-16') }), threeBars({ 0: placed }), [1920]],
            ['on the second staff', threeBars({ 1: offsetBy('+8') }, 2), threeBars({ 2: placed }, 2), [2880]],
            [
                'after the divisions change',
                singlePart(bar(1, 4, { 0: START }) + bar(2, 12, { 0: offsetBy('24') }) + bar(3, 8)),
                singlePart(bar(1, 4, { 0: START }) + bar(2, 12, { 2: placed }) + bar(3, 8)),
                [2880],
            ],
            [
                'onto a later mark that restores the rate',
                threeBars({ 0: offsetBy('16'), 2: START }),
                threeBars({ 2: placed + START }),
                [],
            ],
            [
                'back onto an earlier mark, restoring the rate',
                threeBars({ 1: placed, 3: offsetBy('-16', '<sound tempo="120"/>') }),
                threeBars({ 1: placed + START }),
                [],
            ],
        ])('plays like the same mark written there: %s', (_name, xml, twin, ticks) => {
            expect(expectTwins(xml, twin).tempos).toEqual(changesAt(...ticks));
        });

        it.each([20_000_000_000_000, 15 * 2 ** 49])('keeps an exact one-beat offset at %d divisions', (divisions) => {
            const xml = singlePart(bar(1, divisions, { 0: START + offsetBy(String(divisions)) }));
            const twin = singlePart(bar(1, divisions, { 0: START, 1: placed }));
            expect(expectTwins(xml, twin).tempos).toEqual(changesAt(480));
        });

        const declaring = (divisions: string, second: MarksBeforeBeat): string =>
            threeBars(second).replace(/(?<=<measure number="2"><attributes>)<divisions>8<\/divisions>/, divisions);

        it.each(['8.0', '+8', '08', ' \n8\t'])("moves by divisions declared as '%s'", (text) => {
            const divisions = `<divisions>${text}</divisions>`;
            const xml = declaring(divisions, { 1: offsetBy(' \n8\t') });
            expect(expectTwins(xml, declaring(divisions, { 2: placed })).tempos).toEqual(changesAt(2880));
        });

        it.each([
            '<divisions>8?</divisions>',
            '<divisions>8.5</divisions>',
            '<divisions>8 8</divisions>',
            '<divisions>&#160;8</divisions>',
            '<divisions><b>8</b></divisions>',
            '<divisions>?</divisions>',
            '<divisions>0</divisions>',
            '<divisions>-8</divisions>',
            '<divisions/>',
            '<divisions>8</divisions><divisions>8</divisions>',
        ])('leaves the tempo where it is written after %s, until divisions are declared again', (divisions) => {
            expect(parsed(declaring(divisions, { 1: offsetBy('8') })).tempos).toEqual(changesAt(2400));

            const restated = '<attributes><divisions>8</divisions></attributes>';
            expect(parsed(declaring(divisions, { 1: restated + offsetBy('8') })).tempos).toEqual(changesAt(2880));
        });

        it('leaves the tempo where it is written in every bar that relies on damaged divisions', () => {
            const xml = declaring('<divisions>8?</divisions>', {}).replace(
                /(?<=<measure number="3"><attributes>)<divisions>8<\/divisions>(.*?<\/attributes>)/,
                `$1${offsetBy('8')}`,
            );
            expect(parsed(xml).tempos).toEqual(changesAt(3840));
        });

        it('moves only the tempo of a direction, and only the tempo of a score with page geometry', () => {
            const effects =
                '<direction-type><words>rit.</words></direction-type><direction-type><dynamics><p/></dynamics></direction-type><direction-type><wedge type="crescendo"/></direction-type>';
            expectTwins(
                threeBars({ 0: `<direction>${effects}<offset sound="yes">16</offset>${SLOWER}</direction>` }),
                threeBars({ 0: `<direction>${effects}</direction>`, 2: placed }),
            );
            expectTwins(
                threeBars({ 0: offsetBy('16', '<sound tempo="60" dynamics="40"/>') }),
                threeBars({ 0: '<direction><sound dynamics="40"/></direction>', 2: placed }),
            );

            const geometry = parseOmrGeometry(fixture('tiny.omr'));
            const tinyWith = (mark: string) =>
                buildScoreData(parseMusicXmlString(tinyXml.replace('<measure number="2">', `$&${mark}`)), geometry);
            const { tempos, ...moved } = tinyWith(offsetBy('4'));
            const { tempos: unmoved, ...rest } = tinyWith(placed);
            expect(moved).toEqual(rest);
            expect(tempos?.at(-1)?.tick).toBe((unmoved?.at(-1)?.tick ?? 0) + TICKS_PER_QUARTER);
        });

        it.each(['\u0085', '\u2028', '\u2029'])(
            'treats a literal %j as padding everywhere but in an offset',
            (space) => {
                const marked = (mark: string): string =>
                    threeBars({ 1: mark }).replaceAll('<duration>8<', `<duration>${space}8${space}<`);
                expectTwins(marked(offsetBy(`${space}8`)), threeBars({ 1: placed }));
                expectTwins(marked(offsetBy('8')), threeBars({ 2: placed }));
            },
        );

        const direction = (...children: string[]): string => `<direction>${WORDS}${children.join('')}</direction>`;
        const YES = '<offset sound="yes">16</offset>';
        const metronomeMark = `<direction-type>${metronome(60)}</direction-type>`;

        it.each<[string, string, string]>([
            ['no sound flag', direction('<offset>16</offset>', SLOWER), placed],
            ['sound="no"', direction('<offset sound="no">16</offset>', SLOWER), placed],
            ['an unknown sound flag', direction('<offset sound="YES">16</offset>', SLOWER), placed],
            ...['0', '+0', '-0', '16.5', '16.0', '.5', 'abc', '16px', '1e1', '', '9'.repeat(400)].map(
                (text): [string, string, string] => [`the offset '${text.slice(0, 8)}'`, offsetBy(text), placed],
            ),
            ...['&#160;8', '8&#160;', '&#x2003;8', '&#xFEFF;8'].map((text): [string, string, string] => [
                `the offset '${text}', padded with a space XML does not allow`,
                offsetBy(text),
                placed,
            ]),
            [
                'a tempo padded with a space XML does not allow',
                offsetBy('8', '<sound tempo="&#160;60"/>'),
                direction('<sound tempo="&#160;60"/>'),
            ],
            ['an offset before the barline', offsetBy('-9'), placed],
            ['an offset onto the next downbeat', offsetBy('24'), placed],
            ['an offset past the next downbeat', offsetBy('25'), placed],
            ['an element inside the offset', offsetBy('<b>16</b>'), placed],
            ['two offsets', direction(YES, YES, SLOWER), placed],
            ['a time-only sound', offsetBy('16', '<sound tempo="60" time-only="2"/>'), placed],
            ['a nested offset', direction('<sound tempo="60"><offset>4</offset></sound>'), placed],
            ['a nested and a direct offset', offsetBy('16', '<sound tempo="60"><offset>4</offset></sound>'), placed],
            ['a standalone sound with an offset', `<sound tempo="60">${YES}</sound>`, ''],
            ['a metronome mark', direction(metronomeMark, YES), direction(metronomeMark)],
            [
                'a metronome mark with a sound that has no tempo',
                direction(metronomeMark, YES, '<sound dynamics="80"/>'),
                direction(metronomeMark, '<sound dynamics="80"/>'),
            ],
        ])('leaves the tempo where it is written with %s', (_name, mark, unmoved) => {
            expectTwins(threeBars({ 1: mark }), threeBars({ 1: unmoved }));
        });

        it.each([
            ['direction', 8],
            ['direction', 20_000_000_000_000],
            ['offset', 8],
            ['offset', 20_000_000_000_000],
        ])('leaves the tempo where it is written with time-only on its %s at %d divisions', (element, divisions) => {
            const withMark = (mark: string): string => singlePart(bar(1, divisions, { 0: START, 1: mark }));
            const mark = offsetBy(String(divisions));
            const limited = mark.replace(`<${element}`, `$& time-only="2"`);

            expect(expectTwins(withMark(limited), withMark(placed)).tempos).toEqual(changesAt(480));
            expect(importBoth(withMark(mark)).tempos).toEqual(changesAt(960));
        });

        it.each<[string, string, string]>([
            ['two sounds', offsetBy('16', SLOWER + SLOWER), direction(SLOWER, SLOWER)],
            ...['0', '-60', '60abc', '1e2'].map((tempo): [string, string, string] => {
                const sound = `<sound tempo="${tempo}"/>`;
                return [`tempo="${tempo}"`, offsetBy('16', sound), direction(sound)];
            }),
        ])('never promotes input that import rejects: %s', (_name, mark, unmoved) => {
            const xml = threeBars({ 1: mark });
            expect(parsed(xml)).toEqual(parsed(threeBars({ 1: unmoved })));
            for (const input of [
                { format: 'musicxml', xml },
                { format: 'mxl', bytes: mxlOf(xml) },
            ] satisfies VerifiedScoreInput[]) {
                expect(() => buildVerifiedScoreData(input)).toThrow(
                    expect.objectContaining({ code: ERROR_CODES.musicXmlParseFailed }),
                );
            }
        });
    });

    describe('metronome marks with tied beat units', () => {
        const unit = (name: string, dots = 0): string =>
            `<beat-unit>${name}</beat-unit>${'<beat-unit-dot/>'.repeat(dots)}`;
        const tied = (name: string, dots = 0): string => `<beat-unit-tied>${unit(name, dots)}</beat-unit-tied>`;
        const tiedBody = (
            primary: [string, number?],
            groups: ReadonlyArray<[string, number?]>,
            perMinute: number | string,
        ): string =>
            `${unit(primary[0], primary[1] ?? 0)}${groups.map(([name, dots = 0]) => tied(name, dots)).join('')}<per-minute>${perMinute}</per-minute>`;
        const markDir = (body: string, extra = ''): string =>
            `<direction><direction-type><metronome>${body}</metronome></direction-type>${extra}</direction>`;
        const quarterDir = (bpm: number | string, extra = ''): string =>
            markDir(`${unit('quarter')}<per-minute>${bpm}</per-minute>`, extra);
        const eighth = `<note><pitch><step>C</step><octave>4</octave></pitch><duration>6</duration><voice>1</voice></note>`;
        const fiveEight = (bar1Mark: string, bar2AfterFirstEighth = ''): string =>
            singlePart(
                `<measure number="1"><attributes><divisions>12</divisions>${timeSignature('5', undefined, '8')}</attributes>${bar1Mark}${eighth.repeat(5)}</measure>` +
                    `<measure number="2">${eighth}${bar2AfterFirstEighth}${eighth.repeat(4)}</measure>` +
                    `<measure number="3">${eighth.repeat(5)}</measure>`,
            );
        const parsed = (xml: string) => buildScoreData(parseMusicXmlString(xml), null);
        const expectTwins = (xml: string, twin: string) => {
            expect(parsed(xml)).toEqual(parsed(twin));
            const score = importBoth(xml);
            expect(score).toEqual(importBoth(twin));
            return score;
        };

        it('changes to 120 quarter BPM at tick 1440 in 5/8, ending at 4.05 seconds', () => {
            const xml = fiveEight(quarterDir(100), markDir(tiedBody(['quarter'], [['eighth']], 80)));
            const twin = fiveEight(quarterDir(100), quarterDir(120));

            for (const score of [parsed(xml), importBoth(xml)]) {
                expect(score.tempos).toEqual([
                    { tick: 0, bpm: 100, src: 'metronome' },
                    { tick: 1440, bpm: 120, src: 'metronome' },
                ]);
                expect(score.totalTicks).toBe(3600);
                expect(secondsAt(score.tempos, score.totalTicks)).toBeCloseTo(4.05, 9);
            }
            expectTwins(xml, twin);
        });

        it.each<[string, string, string]>([
            ['at bar start', fiveEight(markDir(tiedBody(['quarter'], [['eighth']], 80))), fiveEight(quarterDir(120))],
            [
                'independently dotted primary unit',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter', 1], [['eighth']], 80))),
                fiveEight(quarterDir(100), quarterDir(160)),
            ],
            [
                'independently dotted tied unit',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter'], [['eighth', 1]], 80))),
                fiveEight(quarterDir(100), quarterDir(140)),
            ],
            [
                'both units dotted',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter', 1], [['eighth', 1]], 80))),
                fiveEight(quarterDir(100), quarterDir(180)),
            ],
            [
                'three-unit tied group',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter'], [['eighth'], ['16th']], 80))),
                fiveEight(quarterDir(100), quarterDir(140)),
            ],
            [
                'decimal rate',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter'], [['eighth']], '80.4'))),
                fiveEight(quarterDir(100), quarterDir(121)),
            ],
            [
                'decimal half-step product preserves exact .5 rounding',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter', 1], [['64th']], '65.6'))),
                fiveEight(quarterDir(100), quarterDir('102.5')),
            ],
            [
                'just below decimal half-step rounds down like its twin',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter', 1], [['64th']], '65.5999'))),
                fiveEight(quarterDir(100), quarterDir('102.49984375')),
            ],
            [
                'later same-tick replacement by a tied mark',
                fiveEight(quarterDir(100), quarterDir(90) + markDir(tiedBody(['quarter'], [['eighth']], 80))),
                fiveEight(quarterDir(100), quarterDir(120)),
            ],
            [
                'later same-tick replacement after a tied mark',
                fiveEight(quarterDir(100), markDir(tiedBody(['quarter'], [['eighth']], 80)) + quarterDir(90)),
                fiveEight(quarterDir(100), quarterDir(90)),
            ],
            [
                'sibling direction effects alongside a tied mark',
                fiveEight(
                    quarterDir(100),
                    `<direction><direction-type><metronome>${tiedBody(['quarter'], [['eighth']], 80)}</metronome></direction-type>` +
                        `<direction-type><words>rit.</words></direction-type>` +
                        `<direction-type><dynamics><p/></dynamics></direction-type>` +
                        `<direction-type><wedge type="crescendo"/></direction-type>` +
                        `<sound dynamics="40"/></direction>`,
                ),
                fiveEight(
                    quarterDir(100),
                    `<direction><direction-type><metronome>${unit('quarter')}<per-minute>120</per-minute></metronome></direction-type>` +
                        `<direction-type><words>rit.</words></direction-type>` +
                        `<direction-type><dynamics><p/></dynamics></direction-type>` +
                        `<direction-type><wedge type="crescendo"/></direction-type>` +
                        `<sound dynamics="40"/></direction>`,
                ),
            ],
        ])('matches explicit quarter-rate twin: %s', (_name, xml, twin) => {
            expectTwins(xml, twin);
        });

        it('keeps page geometry identical to the explicit quarter-rate twin on tiny.omr', () => {
            const geometry = parseOmrGeometry(fixture('tiny.omr'));
            const tinyWith = (mark: string) =>
                buildScoreData(parseMusicXmlString(tinyXml.replace('<measure number="2">', `$&${mark}`)), geometry);
            expect(tinyWith(markDir(tiedBody(['quarter'], [['eighth']], 80)))).toEqual(tinyWith(quarterDir(120)));
        });

        it.each<[string, string, string]>([
            [
                'sound tempo precedence over tied metronome',
                fiveEight(markDir(tiedBody(['quarter'], [['eighth']], 80), '<sound tempo="100"/>')),
                fiveEight('<direction><sound tempo="100"/></direction>'),
            ],
            [
                'ordinary dotted metronome mark',
                fiveEight(markDir(`${unit('quarter', 1)}<per-minute>80</per-minute>`)),
                fiveEight(quarterDir(120)),
            ],
            [
                'unsupported tied unit falls back to primary beat unit',
                fiveEight(markDir(tiedBody(['quarter'], [['256th']], 80))),
                fiveEight(quarterDir(80)),
            ],
            [
                'unsupported tied unit constructor falls back to primary beat unit',
                fiveEight(markDir(tiedBody(['quarter'], [['constructor']], 80))),
                fiveEight(quarterDir(80)),
            ],
            [
                'empty beat-unit-tied falls back to primary beat unit',
                fiveEight(markDir(`${unit('quarter')}<beat-unit-tied/><per-minute>80</per-minute>`)),
                fiveEight(quarterDir(80)),
            ],
            [
                'non-XML space in per-minute falls back to primary beat unit',
                fiveEight(markDir(`${unit('quarter')}${tied('eighth')}<per-minute>&#160;80</per-minute>`)),
                fiveEight(quarterDir(80)),
            ],
            [
                'range rate with tied group falls back to primary beat unit',
                fiveEight(markDir(tiedBody(['quarter'], [['eighth']], '80-84'))),
                fiveEight(quarterDir(80)),
            ],
            [
                'prose rate with tied group emits no tempo',
                fiveEight(markDir(tiedBody(['quarter'], [['eighth']], 'c. 80'))),
                fiveEight(''),
            ],
            [
                'metric relation without per-minute emits no tempo',
                fiveEight(markDir(`${unit('quarter')}${tied('eighth')}${unit('half')}`)),
                fiveEight(''),
            ],
            [
                'two metronomes in separate direction-types fall back to the first primary unit',
                fiveEight(
                    `<direction><direction-type><metronome>${tiedBody(['quarter'], [['eighth']], 80)}</metronome></direction-type>` +
                        `<direction-type><metronome>${unit('quarter')}<per-minute>60</per-minute></metronome></direction-type></direction>`,
                ),
                fiveEight(quarterDir(80)),
            ],
        ])('preserves fallback control: %s', (_name, xml, twin) => {
            expectTwins(xml, twin);
        });

        it.each<[string, string]>([
            ['unknown primary beat-unit', markDir(tiedBody(['oops'], [['eighth']], 80))],
            ['unsupported primary beat-unit 256th', markDir(tiedBody(['256th'], [['eighth']], 80))],
            ['zero per-minute', markDir(tiedBody(['quarter'], [['eighth']], 0))],
            ['negative per-minute', markDir(tiedBody(['quarter'], [['eighth']], -80))],
            ['partly numeric per-minute', markDir(tiedBody(['quarter'], [['eighth']], '80oops'))],
            ['word per-minute', markDir(tiedBody(['quarter'], [['eighth']], 'oops'))],
            [
                'repeated per-minute',
                markDir(`${unit('quarter')}${tied('eighth')}<per-minute>80</per-minute><per-minute>90</per-minute>`),
            ],
            [
                'repeated direct beat-unit with per-minute',
                markDir(`${unit('quarter')}${unit('eighth')}${tied('16th')}<per-minute>80</per-minute>`),
            ],
            [
                'two metronomes in one direction-type',
                `<direction><direction-type><metronome>${tiedBody(['quarter'], [['eighth']], 80)}</metronome><metronome>${unit('quarter')}<per-minute>60</per-minute></metronome></direction-type></direction>`,
            ],
        ])('continues rejecting invalid input on import: %s', (_name, mark) => {
            const xml = fiveEight(mark);
            expect(() => parseMusicXmlString(xml)).not.toThrow();
            for (const input of [
                { format: 'musicxml', xml },
                { format: 'mxl', bytes: mxlOf(xml) },
            ] satisfies VerifiedScoreInput[]) {
                expect(() => buildVerifiedScoreData(input)).toThrow(
                    expect.objectContaining({ code: ERROR_CODES.musicXmlParseFailed }),
                );
            }
        });
    });

    describe('tempo marks that cancel out on one beat', () => {
        const BAR_TICKS = 4 * TICKS_PER_QUARTER;
        const directed = (...rates: number[]): string => rates.map((rate) => soundMark(rate, 'direction')).join('');
        const FORWARD = '<barline location="left"><repeat direction="forward"/></barline>';
        const BACKWARD = '<barline location="right"><repeat direction="backward"/></barline>';

        const quarterBars = (count: number, marksAt: (q: number) => string, repeated = false): string =>
            singlePart(
                Array.from({ length: count }, (_, bar) => {
                    const beats = [0, 1, 2, 3].map((beat) => marksAt(bar * 4 + beat) + quarter('C', 4)).join('');
                    const attributes = `<attributes><divisions>4</divisions>${timeSignature('4')}</attributes>`;
                    return `<measure number="${bar + 1}">${bar === 0 ? attributes : ''}${repeated && bar === 0 ? FORWARD : ''}${beats}${repeated && bar === count - 1 ? BACKWARD : ''}</measure>`;
                }).join(''),
            );

        const secondsOf = (rates: readonly number[]): number => rates.reduce((seconds, bpm) => seconds + 60 / bpm, 0);

        const THREE_RATES = Array.from({ length: 512 }, (_, q) => 82 + (q % 3));
        const FOUR_RATES = Array.from({ length: 256 }, (_, q) => 82 + (q % 4));
        const changing =
            (rates: readonly number[], ...last: number[]) =>
            (q: number): string =>
                q < rates.length ? directed(rates[q]!) : q === rates.length ? directed(...last) : '';

        it('keeps one rate through a single bar', () => {
            const score = importBoth(quarterBars(1, changing([82], 131, 82)));

            expect(score.tempos).toEqual([{ tick: 0, bpm: 82, src: 'sound' }]);
            expect(score.defaultBpm).toBe(82);
            expect(secondsAt(score.tempos, score.totalTicks)).toBeCloseTo((4 * 60) / 82, 9);
        });

        it('admits 512 changes followed by a cancelled pair', () => {
            const score = importBoth(quarterBars(129, changing(THREE_RATES, 131, 83)));

            expect(score.tempos).toEqual(
                THREE_RATES.map((bpm, q) => ({ tick: q * TICKS_PER_QUARTER, bpm, src: 'sound' })),
            );
            expect(score.defaultBpm).toBe(82);
            expect(score.totalTicks).toBe(129 * BAR_TICKS);
            expect(secondsAt(score.tempos, 128 * BAR_TICKS)).toBeCloseTo(secondsOf(THREE_RATES), 9);
            expect(secondsAt(score.tempos, score.totalTicks)).toBeCloseTo(secondsOf(THREE_RATES) + (4 * 60) / 83, 9);
        });

        it('admits 256 changes and a cancelled pair in each pass of a repeat', () => {
            const score = importBoth(quarterBars(65, changing(FOUR_RATES, 131, 85), true));
            const passTicks = 65 * BAR_TICKS;
            const untilPair = secondsOf(FOUR_RATES);
            const pass = untilPair + (4 * 60) / 85;

            expect(score.warnings).toContain('repeats_unrolled');
            expect(score.totalTicks).toBe(2 * passTicks);
            expect(score.tempos).toHaveLength(512);
            expect(score.tempos).toEqual(
                [0, passTicks].flatMap((start) =>
                    FOUR_RATES.map((bpm, q) => ({ tick: start + q * TICKS_PER_QUARTER, bpm, src: 'sound' })),
                ),
            );
            expect(secondsAt(score.tempos, 64 * BAR_TICKS)).toBeCloseTo(untilPair, 9);
            expect(secondsAt(score.tempos, passTicks)).toBeCloseTo(pass, 9);
            expect(secondsAt(score.tempos, passTicks + 64 * BAR_TICKS)).toBeCloseTo(pass + untilPair, 9);
            expect(secondsAt(score.tempos, score.totalTicks)).toBeCloseTo(2 * pass, 9);
        });

        it.each<[string, string]>([
            ['513 changes', quarterBars(129, changing(THREE_RATES, 131))],
            ['513 changes, the last replacing another on its beat', quarterBars(129, changing(THREE_RATES, 131, 84))],
            ['257 changes in each pass of a repeat', quarterBars(65, changing(FOUR_RATES, 131), true)],
        ])('still rejects %s', (_name, xml) => {
            const inputs: VerifiedScoreInput[] = [
                { format: 'musicxml', xml },
                { format: 'mxl', bytes: mxlOf(xml) },
            ];
            for (const input of inputs) {
                expect(() => buildVerifiedScoreData(input)).toThrow(
                    expect.objectContaining({ code: ERROR_CODES.internal }),
                );
            }
        });

        it.each<[string, string, boolean]>([
            ['a printed number', directed(80), false],
            ['only a word', '', true],
        ])('leaves everything else in the score alone when its opening tempo is %s', (_name, printed, inferred) => {
            const text = (content: string): string =>
                `<direction><direction-type>${content}</direction-type></direction>`;
            const held = quarter('E', 4).replace(
                '</note>',
                '<notations><fermata/><articulations><staccato/></articulations></notations></note>',
            );
            const withPair = (pair: string): string => {
                const bars = [
                    `<attributes><divisions>4</divisions>${timeSignature('4')}</attributes>${FORWARD}${text('<words>Allegro</words>')}${printed}${text('<dynamics><p/></dynamics>')}${quarter('C', 4)}${pair}${quarter('D', 4)}${held}${quarter('F', 4)}`,
                    text('<words>rit.</words>') + quarter('G', 4).repeat(4),
                    text('<words>a tempo</words>') + quarter('A', 4).repeat(4) + BACKWARD,
                ];
                return singlePart(bars.map((content, i) => `<measure number="${i + 1}">${content}</measure>`).join(''));
            };
            const without = importBoth(withPair(''));
            const withCancelled = importBoth(
                withPair(printed ? directed(131, 80) : text('<words>Adagio</words>') + text('<words>Allegro</words>')),
            );

            expect(without.warnings).toContain('repeats_unrolled');
            expect(without.warnings.includes('tempo_inferred')).toBe(inferred);
            expect(without.holds).toHaveLength(2);
            expect(without.tempos?.some((tempo) => tempo.src === 'ramp')).toBe(true);
            expect(withCancelled).toEqual(without);
        });

        it.each<[string, string, 'word' | 'sound']>([
            ['word', '<direction><direction-type><words>Allegro</words></direction-type></direction>', 'word'],
            ['printed number', directed(120), 'sound'],
        ])('keeps an opening %s as the source through a rit. and "a tempo" on its beat', (_name, opening, src) => {
            const bend = ['rit.', 'a tempo']
                .map((text) => `<direction><direction-type><words>${text}</words></direction-type></direction>`)
                .join('');
            const plain = importBoth(quarterBars(1, (q) => (q === 0 ? opening : '')));
            const bent = importBoth(quarterBars(1, (q) => (q === 0 ? opening + bend : '')));

            expect(plain.tempos?.map((tempo) => tempo.src)).toEqual([src]);
            expect(plain.warnings.includes('tempo_inferred')).toBe(src === 'word');
            expect(bent).toEqual(plain);
        });
    });

    it.each<[string, string]>([
        ['an offset child', '<sound tempo="90"><offset>2</offset></sound>'],
        ['a time-only restriction', '<sound tempo="90" time-only="2"/>'],
        ['a missing tempo attribute', '<sound dynamics="80"/>'],
        ['a nonfinite tempo', `<sound tempo="${'9'.repeat(400)}"/>`],
    ])('ignores a standalone measure sound on the verified path when it has %s', (_label, soundXml) => {
        const xml = singlePart(
            `<measure number="1"><attributes><divisions>4</divisions>${timeSignature('4')}</attributes>${soundXml}${quarter('C', 4)}${quarter('D', 4)}${quarter('E', 4)}${quarter('F', 4)}</measure>`,
        );
        const score = buildVerifiedScoreData({ format: 'musicxml', xml });
        expect(score.tempos).toBeUndefined();
        expect(score.defaultBpm).toBeNull();
    });

    it.each<[string, string]>([
        ['trailing non-numeric text', '<sound tempo="72abc"/>'],
        ['non-numeric text', '<sound tempo="abc"/>'],
        ['an empty tempo', '<sound tempo=""/>'],
        ['a zero tempo', '<sound tempo="0"/>'],
        ['a negative tempo', '<sound tempo="-60"/>'],
    ])('rejects a malformed standalone measure sound on the verified path: %s', (_label, soundXml) => {
        const xml = singlePart(
            `<measure number="1"><attributes><divisions>4</divisions>${timeSignature('4')}</attributes>${soundXml}${quarter('C', 4)}${quarter('D', 4)}${quarter('E', 4)}${quarter('F', 4)}</measure>`,
        );
        expect(() => buildVerifiedScoreData({ format: 'musicxml', xml })).toThrow(JobError);
        try {
            buildVerifiedScoreData({ format: 'musicxml', xml });
        } catch (caught) {
            expect(caught).toMatchObject({ code: ERROR_CODES.musicXmlParseFailed });
        }
    });

    it('returns to the start of a bar whose durations do not divide evenly', () => {
        const seventeenth = '<note><rest/><duration>1</duration></note>'.repeat(17);
        const xml = REPEAT_XML.replace('<divisions>1<', '<divisions>17<').replace(
            wholeNote('A'),
            `${seventeenth}<backup><duration>17</duration></backup>${wholeNote('A')}`,
        );

        expect(buildVerifiedScoreData({ format: 'musicxml', xml }).notes[0]).toMatchObject({ p: 69, t: 0 });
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
                ['a bare ampersand', TITLE, 'Cleffy & Friends'],
                ['an unfinished reference', TITLE, 'Cleffy &#; Friends'],
                ['a bare ampersand in an attribute', 'implicit="yes"', 'implicit="yes" text="A & B"'],
                ['a control character', TITLE, 'Cleffy\u0001'],
                ['a reference to a control character', TITLE, 'Cleffy&#1;'],
                ['a reference beyond Unicode', TITLE, 'Cleffy&#x110000;'],
                ['a stray CDATA end', TITLE, 'Cleffy ]]> Friends'],
                ['a CDATA section after the root', /$/, '<![CDATA[x]]>'],
                ['a space inside a tag end', '<rest/>', '<rest/ >'],
                ['a comment that is never closed', '<voice>', '<!--voice>'],
                ['an end tag cut off by a line break', '</voice>', '</voice\n'],
                ['a staff beyond the declared staves', '<staff>1</staff>', '<staff>3</staff>'],
                ['a second staff nobody declared', '<staves>2</staves>', ''],
                ['a direction on an undeclared staff', '</direction>', '<staff>3</staff></direction>'],
                ['a repeated step', '<step>C</step>', '<step>C</step><step>Q</step>'],
                ['a repeated octave', '</octave>', '</octave><octave>x</octave>'],
                ['a repeated duration', '</duration>', '</duration><duration>oops</duration>'],
                ['a repeated staff', '</staff>', '</staff><staff>2</staff>'],
                ['repeated divisions', '</divisions>', '</divisions><divisions>oops</divisions>'],
                ['a repeated backup duration', /(<backup>.*?)(<\/backup>)/, '$1<duration>1</duration>$2'],
                ['a grace note with a duration', '<note>', '<note><grace/>'],
                ['a grace note with a bad duration', /<note>(.*?)<duration>4</, '<note><grace/>$1<duration>oops<'],
                ['a chord note with nothing to join', '<note>', '<note><chord/>'],
                ['a chord note after a backup', /<\/backup>\s*<note>/, '</backup><note><chord/>'],
                ['a chord note longer than the note it joins', /(?<=<chord\/>.*?<duration>)8/, '9'],
                ['a second longer chord note', /(<chord\/>.*?<\/note>)/, `$1${chordTone(9)}`],
                ['a repeated cue marker', '<note>', '<note><cue/><cue/>'],
                [
                    'a repeated grace marker',
                    '<note>',
                    '<note><grace/><grace/><pitch><step>D</step><octave>5</octave></pitch></note><note>',
                ],
                ['a repeated chord marker', '<chord/>', '<chord/><chord/>'],
                ['a repeated voice', '</voice>', '</voice><voice>2</voice>'],
                ['a bad tie', '<tie type="start"/>', '<tie type="oops"/>'],
                ['a partly numeric tempo', 'tempo="96"', 'tempo="42oops"'],
                ['a wordy tempo', 'tempo="96"', 'tempo="fast"'],
                ['an empty tempo', 'tempo="96"', 'tempo=""'],
                ['a zero tempo', 'tempo="96"', 'tempo="0"'],
                ['a negative tempo', 'tempo="96"', 'tempo="-96"'],
                ['two sounds with different tempos', '<sound tempo="96"/>', '<sound tempo="42"/><sound tempo="96"/>'],
                [
                    'a sound hiding the tempo after it',
                    '<sound tempo="96"/>',
                    '<sound dynamics="50"/><sound tempo="96"/>',
                ],
                ['two metronomes in one mark', '<metronome>', `${metronome(42)}<metronome>`],
                [
                    'two wedges in one mark',
                    /<metronome>.*?<\/metronome>/,
                    '<wedge type="crescendo"/><wedge type="stop"/>',
                ],
                ['a partly numeric metronome mark', '>96</per-minute>', '>42oops</per-minute>'],
                ['a metronome mark without a number', '>96</per-minute>', '>oops</per-minute>'],
                ['an unknown beat unit', '<beat-unit>quarter<', '<beat-unit>oops<'],
                ['a backup past the start of the bar', /<backup>\s*<duration>\d+/, '<backup><duration>99'],
                ['a second bad beat type', '</beat-type>', '</beat-type><beats>2</beats><beat-type>x</beat-type>'],
                ['two time signatures', '<time>', '<time><beats>2</beats><beat-type>4</beat-type></time><time>'],
                ['a staff with two time signatures', /(<time)(>.*?<\/time>)/, '$1 number="1"$2$1$2'],
                ['a time signature on staff 0', '<time>', `${timeSignature('5', '0')}<time number="1">`],
                [
                    'a time signature on a staff that is not a number',
                    '<time>',
                    `${timeSignature('5', 'x')}<time number="1">`,
                ],
                ['a time signature on an empty staff', '<time>', `${timeSignature('5', '')}<time number="1">`],
                ['a time signature on an undeclared staff', '<time>', `${timeSignature('5', '3')}<time number="1">`],
                ['one staff numbered two ways', '<time>', `${timeSignature('5', '01')}<time number="1">`],
                ['a lone time signature on staff 0', '<time>', '<time number="0">'],
                ['a key signature on staff 0', '<key>', '<key number="0"><fifths>3</fifths></key><key number="1">'],
                ['a clef on staff 0', '<clef number="1">', '<clef number="0">'],
                ['staves in meters of different lengths', '<time>', `${timeSignature('5', '1')}<time number="2">`],
                [
                    'a meter change on only one staff',
                    '<measure number="1">',
                    `<measure number="1"><attributes>${timeSignature('5', '2')}</attributes>`,
                ],
                [
                    'two meters at the start of a bar',
                    '</attributes>',
                    `</attributes><attributes>${timeSignature('5')}</attributes>`,
                ],
                [
                    'a meter change after the notes',
                    '</measure>',
                    `<attributes>${timeSignature('5')}</attributes></measure>`,
                ],
                ['a meter in two parts', '</beat-type>', '</beat-type><beats>1</beats><beat-type>4</beat-type>'],
                ['a beat type that is not a note value', '<beat-type>4<', '<beat-type>3<'],
                ['a time signature that is also unmeasured', '<time>', '<time><senza-misura/>'],
                ['two key signatures', '<key>', '<key><fifths>3</fifths></key><key>'],
                ['a key signature of both kinds', '<key>', '<key><key-step>F</key-step><key-alter>1</key-alter>'],
                ['a repeated part name', '<part-name>', '<part-name>Voice</part-name><part-name>'],
                ['a bad pickup flag', 'implicit="yes"', 'implicit="maybe"'],
                ['a bad key signature', '<fifths>0<', '<fifths>oops<'],
                ['a bad clef', '<sign>G<', '<sign>Q<'],
                ['a clef on an undeclared staff', '<clef number="2">', '<clef number="3">'],
                ['a bad sound level', 'tempo="96"', 'tempo="96" dynamics="50oops"'],
            ] as Array<[string, string | RegExp, string]>
        ).map(([name, from, to]): [string, VerifiedScoreInput, string] => {
            const xml = tinyXml.replace(from, to);
            expect(xml).not.toBe(tinyXml);
            return [name, { format: 'musicxml', xml }, PARSE_FAILED];
        }),
        ...(
            [
                ['a bad repeat direction', 'direction="backward"', 'direction="oops"'],
                ['a bad repeat count', 'direction="backward"', 'direction="backward" times="3oops"'],
                ['a repeat count the plan cannot perform', 'direction="backward"', 'direction="backward" times="99"'],
                ['a bad ending number', 'number="2" type="start"', 'number="2oops" type="start"'],
                [
                    'a chord note longer than its cue',
                    '<note><pitch><step>B<',
                    `${wholeNote('B').replace('<note>', '<note><cue/>')}${chordTone(5)}<note><pitch><step>B<`,
                ],
                [
                    'a repeated repeat',
                    '<repeat direction="backward"/>',
                    '<repeat direction="forward"/><repeat direction="backward"/>',
                ],
                [
                    'a repeated ending',
                    '<ending number="2" type="start"/>',
                    '<ending number="1" type="start"/><ending number="2" type="start"/>',
                ],
                ['a bad ending type', 'number="2" type="start"', 'number="2" type="oops"'],
            ] as Array<[string, string, string]>
        ).map(([name, from, to]): [string, VerifiedScoreInput, string] => {
            const xml = REPEAT_XML.replace(from, to);
            expect(xml).not.toBe(REPEAT_XML);
            return [name, { format: 'musicxml', xml }, PARSE_FAILED];
        }),
        ...(
            [
                ['an unmeasured bar after an additive meter', afterFiveFour(unmeasured())],
                ['an unmeasured bar marked twice', afterFiveFour(unmeasured('<senza-misura/><senza-misura/>'))],
                ['an unmeasured bar with a symbol', afterFiveFour(unmeasured('<senza-misura>X</senza-misura>'))],
                ['one unmeasured staff', afterFiveFour(unmeasured().replace('<time>', '<time number="1">'))],
                ['an unmeasured mark after the notes', tinyXml.replace('</measure>', `${unmeasured()}</measure>`)],
                ['an unmeasured second part', twoParts(timeSignature('4'), '<time><senza-misura/></time>')],
                ['no time signature', REPEAT_XML.replace(/<time>.*?<\/time>/, '')],
                [
                    'a first time signature after the first bar',
                    REPEAT_XML.replace(/<time>.*?<\/time>/, '').replace(
                        '<measure number="2">',
                        `$&<attributes>${timeSignature('4')}</attributes>`,
                    ),
                ],
                ['parts in meters of different lengths', twoParts(timeSignature('4'), timeSignature('5'))],
            ] as Array<[string, string]>
        ).flatMap(([name, xml]): Array<[string, VerifiedScoreInput, string]> => [
            [name, { format: 'musicxml', xml }, PARSE_FAILED],
            [`${name}, in an archive`, { format: 'mxl', bytes: mxlOf(xml) }, PARSE_FAILED],
        ]),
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

    describe('unsupported playback jumps', () => {
        const FIVE_BAR_STEPS = ['C', 'D', 'E', 'F', 'G'] as const;
        const fiveBars = (extras: Record<number, { start?: string; end?: string }> = {}): string =>
            singlePart(
                FIVE_BAR_STEPS.map((step, index) => {
                    const bar = index + 1;
                    const attrs =
                        bar === 1 ? `<attributes><divisions>1</divisions>${timeSignature('4')}</attributes>` : '';
                    const { start = '', end = '' } = extras[bar] ?? {};
                    return `<measure number="${bar}">${attrs}${start}${wholeNote(step)}${end}</measure>`;
                }).join(''),
            );
        const dir = (content: string): string => `<direction>${content}</direction>`;

        const daCapoStandaloneXml = fiveBars({
            3: { end: '<sound fine="yes"/>' },
            5: { end: '<sound dacapo="yes"/>' },
        });

        const jumpCases: Array<[string, string, 'dacapo' | 'dalsegno' | 'tocoda']> = [
            ['standalone dacapo="yes" with fine="yes"', daCapoStandaloneXml, 'dacapo'],
            [
                'directed dacapo="yes" with fine="yes"',
                fiveBars({
                    3: { end: dir('<sound fine="yes"/>') },
                    5: { end: dir('<sound dacapo="yes"/>') },
                }),
                'dacapo',
            ],
            [
                'standalone dalsegno with paired segno and valid tempo',
                fiveBars({
                    2: { start: '<sound segno="A"/>' },
                    5: { end: '<sound dalsegno="A" tempo="96"/>' },
                }),
                'dalsegno',
            ],
            [
                'directed dalsegno with paired segno and valid tempo',
                fiveBars({
                    2: { start: dir('<sound segno="A"/>') },
                    5: { end: dir('<sound dalsegno="A" tempo="96"/>') },
                }),
                'dalsegno',
            ],
            [
                'directed tocoda with paired coda',
                fiveBars({
                    3: { end: dir('<sound tocoda="coda1"/>') },
                    5: { start: dir('<sound coda="coda1"/>') },
                }),
                'tocoda',
            ],
            [
                'standalone tocoda with paired coda',
                fiveBars({
                    3: { end: '<sound tocoda="coda1"/>' },
                    5: { start: '<sound coda="coda1"/>' },
                }),
                'tocoda',
            ],
            [
                'directed dacapo="yes" with valid tempo and dynamics',
                fiveBars({
                    5: { end: dir('<sound dacapo="yes" tempo="120" dynamics="80"/>') },
                }),
                'dacapo',
            ],
            ['dacapo with padded yes value', fiveBars({ 5: { end: '<sound dacapo=" yes"/>' } }), 'dacapo'],
            ['empty dalsegno attribute', fiveBars({ 5: { end: '<sound dalsegno=""/>' } }), 'dalsegno'],
            ['empty tocoda attribute in direction', fiveBars({ 3: { end: dir('<sound tocoda=""/>') } }), 'tocoda'],
        ];

        it.each(
            jumpCases.flatMap(([name, xml, attr]): Array<[string, VerifiedScoreInput, string]> => [
                [name, { format: 'musicxml', xml }, attr],
                [`${name} (MXL)`, { format: 'mxl', bytes: mxlOf(xml) }, attr],
            ]),
        )('rejects unsupported jump without returning a score: %s', (_name, input, attr) => {
            let result: unknown;
            let error: unknown;
            try {
                result = buildVerifiedScoreData(input);
            } catch (caught) {
                error = caught;
            }
            expect(result).toBeUndefined();
            expect(error).toBeInstanceOf(JobError);
            expect(error).toMatchObject({ code: ERROR_CODES.musicXmlParseFailed });
            expect((error as Error).message).toContain(`Unsupported playback jump: ${attr} on <sound>`);
        });

        it('ignores jump text in prose directions and XML comments in both formats', () => {
            const plain = buildVerifiedScoreData({ format: 'musicxml', xml: fiveBars() });
            const xml = fiveBars({
                3: { end: dir('<direction-type><words>D.C. al Fine</words></direction-type>') },
                5: { end: '<!-- <sound dacapo="yes" dalsegno="A" tocoda="coda1"/> -->' },
            });
            const fromXml = buildVerifiedScoreData({ format: 'musicxml', xml });
            const fromMxl = buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(xml) });

            expect(fromXml).toEqual(plain);
            expect(fromMxl).toEqual(fromXml);
        });

        it.each<
            [
                string,
                string,
                (
                    score: ReturnType<typeof buildVerifiedScoreData>,
                    plain: ReturnType<typeof buildVerifiedScoreData>,
                ) => void,
            ]
        >([
            [
                'ordinary tempo and dynamics on sound',
                fiveBars({ 1: { start: dir('<sound tempo="84" dynamics="70"/>') } }),
                (score, plain) => {
                    expect(score.tempos).toEqual([{ tick: 0, bpm: 84, src: 'sound' }]);
                    expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 2, 3, 4]);
                    expect(score.warnings).toEqual(plain.warnings);
                    expect(score.notes).toEqual(plain.notes.map((note) => ({ ...note, v: 0.57 })));
                },
            ],
            [
                'legacy inactive dacapo="no" standalone and in a direction',
                fiveBars({
                    3: { end: '<sound dacapo="no"/>' },
                    5: { end: dir('<sound dacapo="no"/>') },
                }),
                (score, plain) => {
                    expect(score).toEqual(plain);
                },
            ],
            [
                'isolated destination markers without a jump',
                fiveBars({
                    2: { start: '<sound segno="A"/>' },
                    3: { end: dir('<sound fine="yes"/>') },
                    5: { start: '<sound coda="c"/>' },
                }),
                (score, plain) => {
                    expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 2, 3, 4]);
                    expect(score).toEqual(plain);
                },
            ],
            [
                'barline repeats with alternate endings',
                REPEAT_XML,
                (score) => {
                    expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 0, 2]);
                    expect(score.notes.map((note) => note.p)).toEqual([69, 71, 69, 60]);
                    expect(score.warnings).toContain('repeats_unrolled');
                },
            ],
            [
                'barline repeats with ties across alternate endings',
                TIED_ENDINGS_XML,
                (score) => {
                    expect(score.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 2, 0, 1, 3, 4]);
                    expect(score.warnings).toContain('repeats_unrolled');
                    expect(score.notes).toHaveLength(15);
                    expect(score.notes[3]).toEqual({ t: 1920, d: 2592, p: 43, h: 1 });
                    expect(score.notes[10]).toEqual({ t: 7680, d: 4320, p: 43, h: 1 });
                },
            ],
        ])('keeps playback unchanged: %s', (_name, xml, check) => {
            const plain = buildVerifiedScoreData({ format: 'musicxml', xml: fiveBars() });
            const fromXml = buildVerifiedScoreData({ format: 'musicxml', xml });
            const fromMxl = buildVerifiedScoreData({ format: 'mxl', bytes: mxlOf(xml) });

            expect(scoreDataSchema.safeParse(fromXml).success).toBe(true);
            expect(fromMxl).toEqual(fromXml);
            check(fromXml, plain);
        });

        it('leaves the optical parser path unchanged for scores carrying jump attributes', () => {
            const optical = buildScoreData(parseMusicXmlString(daCapoStandaloneXml), null);

            expect(optical.measures.map((measure) => measure.srcIndex)).toEqual([0, 1, 2, 3, 4]);
            expect(optical.notes.map((note) => note.p)).toEqual([60, 62, 64, 65, 67]);
        });
    });

    it('matches the optical parser on a synthetic single-part score with an explicit cue', () => {
        const xml = `<?xml version="1.0"?>
<score-partwise version="4.0">
  <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <attributes><divisions>2</divisions><time><beats>3</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>
      <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><cue/><pitch><step>B</step><octave>4</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><voice>1</voice><type>quarter</type><staff>1</staff></note>
      <backup><duration>6</duration></backup>
      <note><pitch><step>C</step><octave>3</octave></pitch><duration>6</duration><voice>2</voice><type>half</type><dot/><staff>2</staff></note>
    </measure>
  </part>
</score-partwise>`;
        const mxl = mxlOf(xml);
        const verifiedXml = buildVerifiedScoreData({ format: 'musicxml', xml });
        const verifiedMxl = buildVerifiedScoreData({ format: 'mxl', bytes: mxl });
        const opticalXml = buildScoreData(parseMusicXmlString(xml), null);
        const opticalMxl = buildScoreData(parseMxlFiles([mxl]), null);

        expect(verifiedMxl).toEqual(verifiedXml);
        expect(opticalXml).toEqual(verifiedXml);
        expect(opticalMxl).toEqual(verifiedXml);
    });
});
