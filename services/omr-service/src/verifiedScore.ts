import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import type { Document, Element } from '@xmldom/xmldom';
import AdmZip from 'adm-zip';

import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { extractMxl, normalizeLineEndings, parseMusicXmlString } from './musicxml.js';
import type { MusicalScore } from './musicxml.js';
import { TICKS_PER_QUARTER } from './scoreData.js';
import type { ScoreData } from './scoreData.js';

export type VerifiedScoreInput = { format: 'musicxml'; xml: string } | { format: 'mxl'; bytes: Buffer };

const malformed = (message: string): JobError => new JobError(ERROR_CODES.musicXmlParseFailed, message);

const XML_CHARACTERS = /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;

const XML_TAG = (() => {
    const [name, space] = [`[^\\s<>/&"'=!?]+`, '[ \\t\\r\\n]'];
    const attribute = `${space}+${name}${space}*=${space}*(?:"[^"<]*"|'[^'<]*')`;
    return new RegExp(`<(?:/${name}${space}*|${name}(?:${attribute})*${space}*/?)>`, 'g');
})();

/** Well-formedness errors that xmldom accepts without reporting them. */
const checkWellFormed = (xml: string): void => {
    const markup = xml.replace(
        /<!\[CDATA\[[\s\S]*?\]\]>|<!--(?:-?[^-])*-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^[>"']|"[^"]*"|'[^']*')*(\[[\s\S]*?\]\s*)?>/g,
        (section) => (section.startsWith('<![CDATA[') ? 'CDATA' : ''),
    );
    const characters = Array.from(markup.matchAll(/&#(x?)([\da-f]+);/gi), ([, hex, digits]) =>
        String.fromCodePoint(Number.parseInt(digits ?? '', hex ? 16 : 10)),
    );
    if (!XML_CHARACTERS.test(xml) || !XML_CHARACTERS.test(characters.join(''))) {
        throw malformed('XML contains a character it does not allow');
    }
    const fault =
        /&(?!#?\w+;).{0,20}|^[ \t\r\n]*[^ \t\r\n<].{0,20}|[^ \t\r\n>][ \t\r\n]*$/.exec(markup) ??
        /<.{0,20}|\]\]>/.exec(markup.replace(XML_TAG, '\n'));
    if (fault) {
        throw malformed(`XML is not well-formed near '${fault[0]}'`);
    }
};

/** xmldom recovers from most well-formedness errors by default; here they are fatal. */
const parseStrictXml = (source: string): Document => {
    const xml = source.replace(/^\uFEFF/, '');
    checkWellFormed(xml);
    return new DOMParser({
        normalizeLineEndings,
        onError: (_level, message) => {
            // Raised for any U+FFFD, which is legal XML (a title in another encoding).
            if (!message.startsWith('Unicode replacement character')) {
                throw new Error(message);
            }
        },
    }).parseFromString(xml, 'text/xml');
};

/** extractMxl falls back to any XML entry when the declared root is missing; here that is an error. */
const extractDeclaredRoot = (bytes: Buffer): string => {
    const xml = extractMxl(bytes);
    const zip = new AdmZip(bytes);
    const container = zip.getEntry('META-INF/container.xml');
    const root =
        container &&
        parseStrictXml(container.getData().toString('utf8'))
            .getElementsByTagName('rootfile')
            .item(0)
            ?.getAttribute('full-path');
    if (!root || !zip.getEntry(root)) {
        throw malformed(`Archive does not contain its declared score: ${root || 'none declared'}`);
    }
    return xml;
};

const childrenOf = (parent: Element, ...names: string[]): Element[] =>
    Array.from(parent.childNodes).filter((node): node is Element => names.includes(node.nodeName));

/** Null when absent. The parser reads only the first of a repeated field, so a repeat is an error. */
const textOf = (parent: Element, name: string): string | null => {
    const [field, ...extra] = childrenOf(parent, name);
    if (extra.length > 0) {
        throw malformed(`Repeated <${name}> in <${parent.nodeName}>`);
    }
    return field?.textContent?.trim() ?? null;
};

/** Marks the parser finds by presence or attribute, each allowed once in its parent. */
const SINGLE_MARKS: Record<string, string[]> = {
    'score-partwise': ['part-list'],
    'score-part': ['part-name'],
    note: ['grace', 'cue', 'chord', 'voice'],
    direction: ['sound'],
    'direction-type': ['metronome', 'wedge'],
    barline: ['repeat', 'ending'],
};

const checkSingleMarks = (doc: Document): void => {
    for (const [parentName, names] of Object.entries(SINGLE_MARKS)) {
        for (const parent of Array.from(doc.getElementsByTagName(parentName))) {
            for (const name of names) {
                textOf(parent, name);
            }
        }
    }
};

const checkText = (parent: Element, name: string, pattern: RegExp): void => {
    const text = textOf(parent, name) ?? '';
    if (!pattern.test(text)) {
        throw malformed(`Invalid <${name}> in <${parent.nodeName}>: '${text}'`);
    }
};

/** The parser reads these with parseInt, so a fraction would be truncated rather than played. */
const POSITIVE_INTEGER = /^\+?0*[1-9]\d*(\.0*)?$/;

const positiveInteger = (parent: Element, name: string): number => {
    checkText(parent, name, POSITIVE_INTEGER);
    return Number(textOf(parent, name));
};

const SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const checkPitch = (pitch: Element): void => {
    const step = textOf(pitch, 'step') ?? '';
    const octave = textOf(pitch, 'octave') ?? '';
    const alter = textOf(pitch, 'alter') ?? '0';
    const valid = /^[A-G]$/.test(step) && /^\d$/.test(octave) && /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(alter);
    const midi = valid ? (Number(octave) + 1) * 12 + (SEMITONES[step] ?? 0) + Math.round(Number(alter)) : -1;
    if (midi < 0 || midi > 127) {
        throw malformed(`Invalid <pitch>: step '${step}', octave '${octave}', alter '${alter}'`);
    }
};

const checkStaff = (parent: Element, staves: number): void => {
    if (childrenOf(parent, 'staff').length > 0 && positiveInteger(parent, 'staff') > staves) {
        throw malformed(`<${parent.nodeName}> is on staff ${textOf(parent, 'staff')} of ${staves}`);
    }
};

const checkNote = (note: Element, divisions: number): void => {
    const [kind, ...extra] = childrenOf(note, 'pitch', 'unpitched', 'rest');
    if (!kind || extra.length > 0) {
        throw malformed('A <note> needs exactly one of <pitch>, <unpitched> or <rest>');
    }
    if (kind.nodeName === 'pitch') {
        checkPitch(kind);
    }
    if (childrenOf(note, 'grace').length > 0) {
        if (childrenOf(note, 'duration').length > 0) {
            throw malformed('A grace <note> cannot have a <duration>');
        }
    } else {
        const duration = positiveInteger(note, 'duration');
        if (Math.round((duration * TICKS_PER_QUARTER) / divisions) === 0) {
            throw malformed(`Note too short to play: ${duration}/${divisions} of a quarter`);
        }
    }
};

/** Null when the mark names no staff. */
const staffNumber = (mark: Element, staves: number): number | null => {
    const text = mark.getAttribute('number');
    if (text !== null && (!/^\s*\+?0*[1-9]\d*\s*$/.test(text) || Number(text) > staves)) {
        throw malformed(`<${mark.nodeName}> is on staff '${text}' of ${staves}`);
    }
    return text === null ? null : Number(text);
};

/** Several time or key signatures at once must each name a different staff. */
const checkOnePerStaff = (attributes: Element, name: 'time' | 'key', staves: number): void => {
    const numbers = childrenOf(attributes, name).map((field) => staffNumber(field, staves));
    if (numbers.length > 1 && (numbers.includes(null) || new Set(numbers).size < numbers.length)) {
        throw malformed(`More than one <${name}> for the same staff`);
    }
};

/** Returns the bar length in whole notes. */
const readMeter = (time: Element): number => {
    checkText(time, 'beats', /^[1-9]\d*(\s*\+\s*[1-9]\d*)*$/);
    checkText(time, 'beat-type', /^(1|2|4|8|16|32|64|128)$/);
    const beats = (textOf(time, 'beats') ?? '').split('+').reduce((sum, group) => sum + Number(group), 0);
    for (const field of childrenOf(time, 'beats')) {
        // The parser would read "3+2" as 3.
        field.textContent = String(beats);
    }
    return beats / Number(textOf(time, 'beat-type'));
};

interface PartState {
    divisions: number;
    staves: number;
    /** Bar length in force on each staff, in whole notes. */
    meters: Array<number | undefined>;
}

/** The parser gives a whole bar one meter, so a staff's meter can change only once, at the start. */
const changeMeter = (time: Element, part: PartState, changed: Set<number>, atBarStart: boolean): void => {
    const meter = readMeter(time);
    const number = staffNumber(time, part.staves);
    for (let staff = number ?? 1; staff <= (number ?? part.staves); staff++) {
        if (part.meters[staff - 1] !== meter && (!atBarStart || changed.has(staff))) {
            throw malformed('A <time> changes the meter inside a measure');
        }
        part.meters[staff - 1] = meter;
        changed.add(staff);
    }
};

const checkAttributes = (attributes: Element, part: PartState, changed: Set<number>, atBarStart: boolean): void => {
    checkOnePerStaff(attributes, 'time', part.staves);
    checkOnePerStaff(attributes, 'key', part.staves);
    for (const time of childrenOf(attributes, 'time')) {
        if (childrenOf(time, 'senza-misura').length > 0) {
            // The parser would keep the previous meter and pad the bar to fill it.
            throw malformed('Unmeasured time (<senza-misura>) is not supported');
        }
        changeMeter(time, part, changed, atBarStart);
    }
    for (const key of childrenOf(attributes, 'key')) {
        if (childrenOf(key, 'key-step').length === 0) {
            checkText(key, 'fifths', /^[+-]?\d+$/);
        } else if (childrenOf(key, 'fifths').length > 0) {
            throw malformed('A <key> cannot have both <fifths> and <key-step>');
        }
    }
    for (const clef of childrenOf(attributes, 'clef')) {
        checkText(clef, 'sign', /^(G|F|C|percussion|TAB|jianpu|none)$/);
        if (childrenOf(clef, 'line').length > 0) {
            checkText(clef, 'line', /^[+-]?\d+$/);
        }
        staffNumber(clef, part.staves);
    }
};

/** Attributes the parser reads by numeric prefix, or ignores when it does not know the value. */
const ATTRIBUTE_RULES: Array<[element: string, attribute: string, pattern: RegExp, use?: 'required']> = [
    ['measure', 'implicit', /^(yes|no)$/],
    ['sound', 'tempo', /^\s*\+?(?=[\d.]*[1-9])(\d+(\.\d*)?|\.\d+)\s*$/],
    ['sound', 'dynamics', /^\s*\+?(\d+(\.\d*)?|\.\d+)\s*$/],
    ['wedge', 'type', /^(crescendo|diminuendo|stop|continue)$/, 'required'],
    ['wedge', 'number', /^\d+$/],
    ['tie', 'type', /^(start|stop)$/, 'required'],
    ['slur', 'type', /^(start|stop|continue)$/, 'required'],
    ['repeat', 'direction', /^(forward|backward)$/, 'required'],
    // Outside 2 to 16 passes the parser plays two.
    ['repeat', 'times', /^([2-9]|1[0-6])$/],
    ['ending', 'type', /^(start|stop|discontinue)$/, 'required'],
    ['ending', 'number', /^\s*([1-9]\d*(\s*,\s*[1-9]\d*)*\s*)?$/, 'required'],
];

const PLAYBACK_JUMPS = ['dacapo', 'dalsegno', 'tocoda'] as const;

const checkMarks = (part: Element): void => {
    for (const [element, attribute, pattern, use] of ATTRIBUTE_RULES) {
        for (const mark of Array.from(part.getElementsByTagName(element))) {
            const value = mark.getAttribute(attribute);
            if (value === null ? use === 'required' : !pattern.test(value)) {
                throw malformed(`Invalid ${attribute} on <${element}>: '${value ?? 'missing'}'`);
            }
        }
    }
    for (const sound of Array.from(part.getElementsByTagName('sound'))) {
        for (const attribute of PLAYBACK_JUMPS) {
            const value = sound.getAttribute(attribute);
            if (value !== null && !(attribute === 'dacapo' && value === 'no')) {
                throw malformed(`Unsupported playback jump: ${attribute} on <sound>`);
            }
        }
    }
    for (const metronome of Array.from(part.getElementsByTagName('metronome'))) {
        if (childrenOf(metronome, 'per-minute').length > 0) {
            // A number or a range, with optional words before it: "c. 96", "92-96".
            checkText(metronome, 'per-minute', /^[^\d-]*(?=[\d.]*[1-9])\d+(\.\d*)?(\s*[-–]\s*\d+(\.\d*)?)?\)?$/);
            checkText(metronome, 'beat-unit', /^(whole|half|quarter|eighth|16th|32nd|64th|128th)$/);
        }
    }
};

/** Cues are printed for reference and never sound: keep their time as a rest. */
const silenceCue = (note: Element, doc: Document): void => {
    for (const pitch of childrenOf(note, 'pitch')) {
        note.replaceChild(doc.createElement('rest'), pitch);
    }
    // A slur on a cue must not change how the real notes are articulated.
    for (const mark of childrenOf(note, 'notations')) {
        note.removeChild(mark);
    }
};

/** Returns the bar length in whole notes. */
const checkMeasure = (measure: Element, part: PartState): number => {
    let quarters = 0;
    let previous: 'grace' | 'timed' | null = null;
    /** Length of the note that chord notes join. */
    let joined = 0;
    const changedMeters = new Set<number>();
    for (const child of childrenOf(measure, 'attributes', 'direction', 'note', 'backup', 'forward')) {
        if (child.nodeName === 'attributes') {
            for (const name of ['divisions', 'staves'] as const) {
                if (childrenOf(child, name).length > 0) {
                    part[name] = positiveInteger(child, name);
                }
            }
            part.meters = part.meters.slice(0, part.staves);
            checkAttributes(child, part, changedMeters, Math.abs(quarters) < 1e-6);
            continue;
        }
        checkStaff(child, part.staves);
        if (child.nodeName === 'note') {
            checkNote(child, part.divisions);
            const kind = childrenOf(child, 'grace').length > 0 ? 'grace' : 'timed';
            const length = kind === 'timed' ? positiveInteger(child, 'duration') / part.divisions : 0;
            if (childrenOf(child, 'chord').length === 0) {
                previous = kind;
                joined = length;
                quarters += length;
            } else if (previous !== kind) {
                throw malformed('A <chord/> note has no note to join');
            } else if (length > joined) {
                throw malformed('A <chord/> note is longer than the note it joins');
            }
        } else if (child.nodeName !== 'direction') {
            const length = positiveInteger(child, 'duration') / part.divisions;
            quarters += child.nodeName === 'backup' ? -length : length;
            previous = null;
            if (quarters < -1e-6) {
                throw malformed('A <backup> goes past the start of its measure');
            }
        }
    }
    const [meter, ...others] = new Set(part.meters.filter((length) => length !== undefined));
    if (meter === undefined) {
        // The parser would assume 4/4.
        throw malformed('A measure has no time signature in force');
    }
    if (others.length > 0) {
        throw malformed('Staves in meters of different lengths cannot be played together');
    }
    return meter;
};

/**
 * The shared parser skips or guesses at values it cannot read, which suits
 * optical output. An authored score must fail instead of losing notes or timing,
 * so check every value the parser reads before parsing.
 */
const checkScoreXml = (xml: string): string => {
    const doc = parseStrictXml(xml);
    checkSingleMarks(doc);
    /** The parser lays paired parts on one timeline, so each bar needs one length across parts. */
    const barLengths: number[] = [];
    for (const part of doc.documentElement ? childrenOf(doc.documentElement, 'part') : []) {
        checkMarks(part);
        const state: PartState = { divisions: 1, staves: 1, meters: [] };
        for (const [index, measure] of childrenOf(part, 'measure').entries()) {
            const length = checkMeasure(measure, state);
            barLengths[index] ??= length;
            if (barLengths[index] !== length) {
                throw malformed('Parts in meters of different lengths cannot be played together');
            }
        }
        for (const cue of Array.from(part.getElementsByTagName('cue'))) {
            silenceCue(cue.parentNode as Element, doc);
        }
    }
    return new XMLSerializer().serializeToString(doc);
};

const readScoreXml = (input: VerifiedScoreInput): string => {
    switch (input.format) {
        case 'musicxml':
            return input.xml;
        case 'mxl':
            return extractDeclaredRoot(input.bytes);
        default: {
            const unsupported: never = input;
            throw malformed(
                `Unsupported verified score format: ${String((unsupported as { format?: unknown }).format)}`,
            );
        }
    }
};

const parseVerifiedScore = (input: VerifiedScoreInput): MusicalScore => {
    try {
        return parseMusicXmlString(checkScoreXml(readScoreXml(input)));
    } catch (error) {
        if (error instanceof JobError) {
            throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw malformed(`Unreadable verified score: ${detail}`);
    }
};

/**
 * Build ScoreData from a trusted, authored score instead of an optical result.
 * No page mapping is accepted, so every measure stays unanchored. Throws a
 * JobError when the input is malformed or has no playable notes.
 */
export const buildVerifiedScoreData = (input: VerifiedScoreInput): ScoreData =>
    buildScoreData(parseVerifiedScore(input), null);
