import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import type { Document, Element } from '@xmldom/xmldom';
import AdmZip from 'adm-zip';

import { buildScoreData } from './buildScoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { extractMxl, parseMusicXmlString } from './musicxml.js';
import type { MusicalScore } from './musicxml.js';
import { TICKS_PER_QUARTER } from './scoreData.js';
import type { ScoreData } from './scoreData.js';

export type VerifiedScoreInput = { format: 'musicxml'; xml: string } | { format: 'mxl'; bytes: Buffer };

const malformed = (message: string): JobError => new JobError(ERROR_CODES.musicXmlParseFailed, message);

/** xmldom recovers from most well-formedness errors by default; here they are fatal. */
const parseStrictXml = (xml: string): Document =>
    new DOMParser({
        onError: (_level, message) => {
            // Raised for any U+FFFD, which is legal XML (a title in another encoding).
            if (!message.startsWith('Unicode replacement character')) {
                throw new Error(message);
            }
        },
    }).parseFromString(xml, 'text/xml');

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

const textOf = (parent: Element, name: string): string | null =>
    childrenOf(parent, name)[0]?.textContent?.trim() ?? null;

/** The parser reads these with parseInt, so a fraction would be truncated rather than played. */
const positiveInteger = (parent: Element, name: string): number => {
    const text = textOf(parent, name) ?? '';
    const value = /^\+?\d+(\.0*)?$/.test(text) ? Number(text) : 0;
    if (value <= 0) {
        throw malformed(`Invalid <${name}> in <${parent.nodeName}>: '${text}'`);
    }
    return value;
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

const checkNote = (note: Element, divisions: number): void => {
    const [kind, ...extra] = childrenOf(note, 'pitch', 'unpitched', 'rest');
    if (!kind || extra.length > 0) {
        throw malformed('A <note> needs exactly one of <pitch>, <unpitched> or <rest>');
    }
    if (kind.nodeName === 'pitch') {
        checkPitch(kind);
    }
    if (childrenOf(note, 'staff').length > 0) {
        positiveInteger(note, 'staff');
    }
    if (childrenOf(note, 'grace').length === 0) {
        const duration = positiveInteger(note, 'duration');
        if (Math.round((duration * TICKS_PER_QUARTER) / divisions) === 0) {
            throw malformed(`Note too short to play: ${duration}/${divisions} of a quarter`);
        }
    }
};

const checkAttributes = (attributes: Element): void => {
    for (const { nodeName } of childrenOf(attributes, 'divisions', 'staves')) {
        positiveInteger(attributes, nodeName);
    }
    for (const time of childrenOf(attributes, 'time')) {
        if (childrenOf(time, 'senza-misura').length > 0) {
            continue;
        }
        positiveInteger(time, 'beat-type');
        const beats = textOf(time, 'beats') ?? '';
        if (!/^[1-9]\d*(\s*\+\s*[1-9]\d*)*$/.test(beats)) {
            throw malformed(`Invalid <beats>: '${beats}'`);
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

/**
 * The shared parser skips notes it cannot read, which suits optical output. An
 * authored score must fail instead of losing notes, so check it before parsing.
 */
const checkScoreXml = (xml: string): string => {
    const doc = parseStrictXml(xml);
    const parts = doc.documentElement ? childrenOf(doc.documentElement, 'part') : [];
    for (const part of parts) {
        let divisions = 1;
        for (const child of childrenOf(part, 'measure').flatMap((measure) =>
            childrenOf(measure, 'attributes', 'note', 'backup', 'forward'),
        )) {
            if (child.nodeName === 'attributes') {
                checkAttributes(child);
                divisions = Number(textOf(child, 'divisions') ?? divisions);
            } else if (child.nodeName === 'note') {
                checkNote(child, divisions);
                if (childrenOf(child, 'cue').length > 0) {
                    silenceCue(child, doc);
                }
            } else {
                positiveInteger(child, 'duration');
            }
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
