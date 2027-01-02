import AdmZip from 'adm-zip';
import { DOMParser } from '@xmldom/xmldom';

import { DEFAULT_VELOCITY, TICKS_PER_QUARTER } from './scoreData.js';
import type { ScoreClef, ScoreHold, ScoreKeySig, ScoreNote, ScoreTempo, ScoreTimeSig } from './scoreData.js';
import { ERROR_CODES, JobError } from './errors.js';
import { NOTE_WARNING_CODES } from './mergeScoreData.js';
import type { MovementTempoFacts, NoteWarningCode, NoteWarningMeasures } from './mergeScoreData.js';
import { barTicksOf, resolveTempos, underfullBars } from './timeline.js';
import type { BarFill, TempoBar } from './timeline.js';

/** Musical content extracted from MusicXML — geometry-free (that comes from the .omr). */
export interface MusicalScore {
    notes: ScoreNote[];
    /** In score order; geometry is zipped on later. */
    measures: Array<{ n: number; tick: number; dTicks: number }>;
    timeSignatures: ScoreTimeSig[];
    keySignatures: ScoreKeySig[];
    clefs: ScoreClef[];
    tempos: ScoreTempo[];
    holds: ScoreHold[];
    /** Pauses printed over rests, kept apart from `holds`. Never enters ScoreData. */
    restHolds?: ScoreHold[];
    /** One entry per movement, in score order. Never enters ScoreData. */
    movementTempos?: MovementTempoFacts[];
    /** Tempo marks per measure before they become rates, aligned with `measures`. Never enters ScoreData. */
    tempoBars?: TempoBar[];
    /** What decides each measure's padding, aligned with `measures`. Never enters ScoreData. */
    barFills?: BarFill[];
    /** Repeat structure per measure, aligned with `measures`. Never enters ScoreData. */
    repeats: MeasureRepeatMarks[];
    /** Notes per measure before ties are merged, aligned with `measures`. Never enters ScoreData. */
    measureTies?: MeasureTieData[];
    defaultBpm: number | null;
    totalTicks: number;
    warnings: string[];
    noteWarningMeasures?: NoteWarningMeasures;
    /** Unresolved tie-starts still open at end of the lead part (shard seam risk). */
    openTiesAtEnd: number;
    /** The lead part does not open with a fully readable time signature, so its first meter is a guess. */
    openingMeterUnverified: boolean;
}

const groupNoteWarnings = (
    found: readonly { code: NoteWarningCode; measure: number }[],
): Pick<MusicalScore, 'noteWarningMeasures'> => {
    const grouped: NoteWarningMeasures = {};
    for (const code of NOTE_WARNING_CODES) {
        const measures = new Set(found.filter((warning) => warning.code === code).map(({ measure }) => measure));
        if (measures.size > 0) {
            grouped[code] = [...measures].sort((a, b) => a - b);
        }
    }
    return found.length > 0 ? { noteWarningMeasures: grouped } : {};
};

const STEP_SEMITONES: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Sustained dynamic marks → velocity levels (perceptual spread pp…fff). */
const DYNAMIC_LEVELS: Record<string, number> = {
    pppp: 0.2,
    ppp: 0.26,
    pp: 0.34,
    p: 0.46,
    mp: 0.58,
    mf: 0.7,
    f: 0.82,
    ff: 0.92,
    fff: 1,
    ffff: 1,
};

/** One-note accents: sforzando family punches the next attack only. */
const ACCENT_DYNAMICS = new Set(['sf', 'sfz', 'sffz', 'fz', 'rf', 'rfz', 'fp', 'sfp']);

/**
 * Hairpins are printed as often in words as in wedges — this Schubert edition
 * uses both — so the text forms have to be read to get any dynamic shape at all.
 * Anchored at the start of the string so "poco a poco cresc." is the only kind
 * of miss, and a stray "dimenticato" is not a diminuendo.
 */
const TEXT_HAIRPIN_RE = /^\s*(decresc|decr|dim(?:in)?|calando|smorz|morendo|perdendosi|cresc)/i;

/** Where a wedge with no printed target lands, as a factor on where it started. */
const HAIRPIN_GROWTH = 1.35;
const HAIRPIN_DECAY = 0.72;
/** A morendo should fade, not vanish. */
const HAIRPIN_FLOOR = 0.26;
/** A hairpin whose end was never engraved cannot run forever. */
const UNCLOSED_HAIRPIN_BARS = 8;

/**
 * Italian tempo terms, as quarter-BPM.
 *
 * Most published editions mark tempo with a WORD and no metronome number —
 * every one of the six Schubert Moments musicaux does — so without this the
 * whole set plays at one fallback speed and Allegro vivace is indistinguishable
 * from Andantino. A defensible estimate beats that, provided it is disclosed.
 *
 * Read as quarter-BPM directly, with no compound-meter multiplier: "in 9/8 the
 * word describes the dotted beat" is right for fast compound meters and badly
 * wrong for slow ones, and erring slow is the safe direction for practice.
 */
const TEMPO_TERMS: Record<string, number> = {
    larghissimo: 24,
    grave: 40,
    largo: 50,
    lento: 54,
    larghetto: 63,
    adagio: 66,
    adagietto: 72,
    andante: 84,
    andantino: 94,
    moderato: 108,
    allegretto: 116,
    allegro: 132,
    vivace: 152,
    vivo: 152,
    presto: 172,
    prestissimo: 190,
};

const TEMPO_TERM_SOURCE =
    'larghissimo|grave|larghetto|largo|lento|adagietto|adagio|andantino|andante|moderato|allegretto|allegro|vivacissimo|vivace|vivo|prestissimo|presto';
/** Anchored: a heading starts with its tempo term. "dolce" is not a tempo. */
const TEMPO_HEADING_RE = new RegExp(
    `^\\s*(?:molto\\s+|assai\\s+|poco\\s+|non\\s+troppo\\s+)?(?:${TEMPO_TERM_SOURCE})\\b`,
    'i',
);
const TEMPO_TERM_RE = new RegExp(`\\b(${TEMPO_TERM_SOURCE})\\b`, 'gi');

/** Gradual tempo changes, which arrive as words and never as numbers. */
const RITARDANDO_RE = /^\s*(rit\b|rit\.|ritard|rall|allarg|slentando|calando\s+e)/i;
const ACCELERANDO_RE = /^\s*(accel|stringendo|affrett)/i;
const A_TEMPO_RE = /^\s*(a\s*tempo|tempo\s+prim|tempo\s+i\b)/i;

/**
 * Quarter-BPM for a tempo heading, or null. A compound heading averages its two
 * terms — "Allegro moderato" reads as neither Allegro nor Moderato.
 */
const tempoFromWords = (text: string): number | null => {
    if (!TEMPO_HEADING_RE.test(text)) {
        return null;
    }
    const found: number[] = [];
    for (const match of text.matchAll(TEMPO_TERM_RE)) {
        const bpm = TEMPO_TERMS[(match[1] ?? '').toLowerCase()];
        if (bpm !== undefined) {
            found.push(bpm);
        }
        if (found.length === 2) {
            break;
        }
    }
    if (found.length === 0) {
        return null;
    }
    return Math.round(found.reduce((sum, bpm) => sum + bpm, 0) / found.length);
};

/**
 * How much of its written value a note actually sounds. Nothing was ever
 * shortened before, and the engine adds a release tail on top, so consecutive
 * notes overlapped and every texture came out legato — a staccato Alberti bass
 * and a slurred nocturne had identical touch.
 *
 * A single winner applies, never a product: `staccato x slur` is not 0.5, it is
 * portato, which is its own row.
 */
const GATE_STACCATISSIMO = 0.25;
const GATE_STACCATO = 0.5;
const GATE_PORTATO = 0.7;
const GATE_DEFAULT = 0.9;
const GATE_LEGATO = 1;
/** Below this a gated note stops reading as a pitch at all. */
const MIN_SOUNDING_TICKS = 60;

/** Articulation, reduced to the two things playback can act on. */
interface ArtSet {
    gate: number;
    boost: number;
}

interface ChordTone extends ArtSet {
    hasExplicitGate: boolean;
}

const markNames = (noteEl: Elem, container: string): Set<string> => {
    const names = new Set<string>();
    const groups = noteEl.getElementsByTagName(container);
    for (let i = 0; i < groups.length; i++) {
        const group = groups.item(i) as Elem | null;
        if (!group) {
            continue;
        }
        for (const mark of childElements(group)) {
            names.add(mark.nodeName);
        }
    }
    return names;
};

interface SlurMark {
    type: 'start' | 'stop' | 'continue';
    /** Null when unreadable, so it can never be matched to another mark. */
    number: string | null;
}

const slurMarksOf = (noteEl: Elem): SlurMark[] => {
    const out: SlurMark[] = [];
    const slurs = noteEl.getElementsByTagName('slur');
    for (let i = 0; i < slurs.length; i++) {
        const slur = slurs.item(i) as Elem | null;
        const type = slur?.getAttribute('type');
        if (type === 'start' || type === 'stop' || type === 'continue') {
            const number = /^\s*0*([1-9]\d*)\s*$/.exec(slur?.getAttribute('number') ?? '1');
            out.push({ type, number: number?.[1] ?? null });
        }
    }
    return out;
};

/** Accents shape velocity only — a `>` on a staccato note stays short. */
const articulationOf = (arts: Set<string>, underSlur: boolean): ChordTone => {
    const short = arts.has('staccatissimo') || arts.has('spiccato');
    const gate = short
        ? GATE_STACCATISSIMO
        : arts.has('staccato')
          ? underSlur
              ? GATE_PORTATO // portato: dots under a slur are lifted, not clipped
              : GATE_STACCATO
          : arts.has('detached-legato')
            ? GATE_PORTATO
            : arts.has('tenuto')
              ? GATE_LEGATO
              : undefined;
    const boost = arts.has('strong-accent')
        ? 0.25
        : arts.has('accent')
          ? 0.15
          : short
            ? 0.05
            : arts.has('tenuto')
              ? 0.03
              : 0;
    return { gate: gate ?? (underSlur ? GATE_LEGATO : GATE_DEFAULT), hasExplicitGate: gate !== undefined, boost };
};

const resolveChordArticulations = (tones: ChordTone[]): void => {
    if (tones.length < 2) {
        return;
    }
    const gates = new Set<number>();
    let boost = 0;
    for (const tone of tones) {
        if (tone.hasExplicitGate) {
            gates.add(tone.gate);
        }
        boost = Math.max(boost, tone.boost);
    }
    const [sharedGate] = gates.size === 1 ? gates : [];
    for (const tone of tones) {
        tone.gate = sharedGate ?? tone.gate;
        tone.boost = boost;
    }
};

interface ScorePosition {
    measure: number;
    rel: number;
}

const comparePositions = (a: ScorePosition, b: ScorePosition): number => a.measure - b.measure || a.rel - b.rel;

interface SlurTone {
    marks: Set<string>;
    /** Shared with the note's event, and filled in once its slurs are resolved. */
    arts: ArtSet;
}

/** A note, rest or cue with its chord members, in document order. */
interface SlurSlot extends ScorePosition {
    order: number;
    staff: number;
    voice: string | null;
    slurs: SlurMark[];
    tones: SlurTone[];
}

interface PlacedSlur {
    mark: SlurMark;
    slot: SlurSlot;
}

const articulate = (tones: readonly SlurTone[], underSlur: boolean): void => {
    const resolved = tones.map(({ marks }) => articulationOf(marks, underSlur));
    resolveChordArticulations(resolved);
    tones.forEach(({ arts }, i) => Object.assign(arts, resolved[i]));
};

const isSlurEnd = ({ type }: SlurMark): boolean => type !== 'continue';

/**
 * The marks of each slur that one staff and number open and close exactly once, along with any
 * `continue` between them. Takes the marks in musical time; a stop on the tick of a start matches neither.
 */
const isolatedSlurs = (placed: readonly PlacedSlur[]): PlacedSlur[][] => {
    const slurs: PlacedSlur[][] = [];
    let open: PlacedSlur[] = [];
    let depth = 0;
    for (let from = 0, to = 0; from < placed.length; from = to) {
        const first = placed[from] as PlacedSlur;
        while (to < placed.length && comparePositions((placed[to] as PlacedSlur).slot, first.slot) === 0) {
            to++;
        }
        const tick = placed.slice(from, to);
        const starts = tick.filter(({ mark }) => mark.type === 'start').length;
        const stops = tick.filter(({ mark }) => mark.type === 'stop').length;
        if (depth === 0 && starts === 0) {
            continue;
        }
        open.push(...tick);
        depth = Math.max(0, depth - stops) + starts;
        if (depth === 0) {
            if (open.filter(({ mark }) => isSlurEnd(mark)).length === 2) {
                slurs.push(open);
            }
            open = [];
        }
    }
    return slurs;
};

const hasPositionWithin = (sorted: readonly ScorePosition[], from: ScorePosition, to: ScorePosition): boolean => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (comparePositions(sorted[middle] as ScorePosition, from) < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    const next = sorted[low];
    return next !== undefined && comparePositions(next, to) <= 0;
};

const voiceScopedSlurs = (slots: readonly SlurSlot[], unvoicedByStaff: Map<number, ScorePosition[]>): Set<SlurMark> => {
    const byNumber = new Map<string, PlacedSlur[]>();
    for (const slot of slots) {
        for (const mark of slot.slurs) {
            if (mark.number !== null) {
                const key = `${slot.staff}:${mark.number}`;
                const placed = byNumber.get(key) ?? [];
                placed.push({ mark, slot });
                byNumber.set(key, placed);
            }
        }
    }
    for (const positions of unvoicedByStaff.values()) {
        positions.sort(comparePositions);
    }

    const scoped = new Set<SlurMark>();
    for (const placed of byNumber.values()) {
        placed.sort((a, b) => comparePositions(a.slot, b.slot));
        for (const slur of isolatedSlurs(placed)) {
            const [start, stop] = slur.filter(({ mark }) => isSlurEnd(mark)) as [PlacedSlur, PlacedSlur];
            if (
                start.slot.voice !== null &&
                slur.every(({ slot }) => slot.voice === start.slot.voice) &&
                start.slot.order < stop.slot.order &&
                start.slot.tones.length <= 1 &&
                stop.slot.tones.length <= 1 &&
                start.slot.slurs.every(({ type }) => type !== 'stop') &&
                stop.slot.slurs.filter(isSlurEnd).length === 1 &&
                !hasPositionWithin(unvoicedByStaff.get(start.slot.staff) ?? [], start.slot, stop.slot)
            ) {
                scoped.add(start.mark).add(stop.mark);
            }
        }
    }
    return scoped;
};

/** Applies `marks` to the slurs open under `key`, and returns whether one covers the note carrying them. */
const trackSlurs = (open: Map<string, number>, key: string, marks: readonly SlurMark[]): boolean => {
    const depth = open.get(key) ?? 0;
    const starts = marks.filter(({ type }) => type === 'start').length;
    const stops = marks.filter(({ type }) => type === 'stop').length;
    open.set(key, Math.max(0, depth + starts - stops));
    return depth > 0 || starts > 0;
};

/**
 * Sets every note's articulation from the slurs over it. A slur covers only its own voice when its
 * marks leave no doubt which voice that is; any other covers its whole staff, in document order.
 */
const resolveSlurs = (slots: readonly SlurSlot[], unvoicedByStaff: Map<number, ScorePosition[]>): void => {
    const scoped = voiceScopedSlurs(slots, unvoicedByStaff);
    const open = new Map<string, number>();
    for (const { staff, voice, slurs, tones } of slots) {
        const underStaffSlur = trackSlurs(
            open,
            `${staff}`,
            slurs.filter((mark) => !scoped.has(mark)),
        );
        const underVoiceSlur =
            voice !== null &&
            trackSlurs(
                open,
                `${staff}:${voice}`,
                slurs.filter((mark) => scoped.has(mark)),
            );
        // A slur's LAST note is its release, so it is not "under"
        // the slur for gating — that is what lets a phrase end.
        const released = slurs.some(({ type }) => type === 'stop');
        articulate(tones, (underStaffSlur || underVoiceSlur) && !released);
    }
};

const gateDuration = (dur: number, gate: number): number =>
    Math.max(MIN_SOUNDING_TICKS, Math.min(dur, Math.round(dur * gate)));

/** Crushed grace-note length (≈115 ms at 120 bpm) — acciaccatura feel. */
const GRACE_TICKS = 110;

/** The passes of a repeat that a tie applies on, from its `time-only`; true when it applies on all of them. */
export type TiePasses = boolean | readonly number[];

const appliesOn = (ties: TiePasses, pass: number): boolean => (typeof ties === 'boolean' ? ties : ties.includes(pass));

/** How a grace note leads into its main note, or into a rest when it has none. */
export interface GraceLead {
    /** Where it is written, in ticks from the barline. */
    at: number;
    /** Its place among the `count` grace notes that share a main note, counted back from that note. */
    place: number;
    count: number;
    /** False when no main note follows it in print. */
    attached: boolean;
}

/** One written note, placed within its bar and not yet joined to the notes it is tied to. */
export interface TieAtom {
    /** Ticks from the barline; for a grace note, those of the main note it leads into. */
    rel: number;
    grace?: GraceLead;
    /** Written length, before articulation shortens it. */
    dur: number;
    p: number;
    h: 0 | 1;
    v?: number;
    gate: number;
    tieStart: TiePasses;
    tieStop: TiePasses;
    part: string;
    staff: number;
    voice: string;
    /** On a tie start: how far its bar overruns its meter, which the tie sounds through to reach its stop. */
    overrunBridge?: number;
}

export interface MeasureTieData {
    atoms: TieAtom[];
    pads: Array<{ part: string; pad: number }>;
}

export interface TieSegment {
    /** Index of the printed measure. */
    src: number;
    dTicks: number;
    destTick: number;
    /** True when the performance jumps here from a bar that is not the printed predecessor. */
    seamBefore: boolean;
    /** Which time through its repeat this is, from 1. */
    pass: number;
}

type TieStop = Pick<TieAtom, 'rel' | 'p' | 'tieStop' | 'part' | 'staff' | 'voice'>;

interface PerformedBar {
    tick: number;
    pass: number;
    seamBefore: boolean;
    /** Where the performance next leaves the page's order; nothing may ring past it. */
    nextJump: number;
    /** Where the unbroken run of printed bars around this one ends. */
    runEnd: number;
    /** The bar's tie stops, known up front so that one voice cannot take the tie another is about to stop. */
    stops: readonly TieStop[];
}

interface OpenTie {
    note: ScoreNote;
    /** The latest link, which the next one has to match. */
    link: TieAtom;
    /** Set while the tie has crossed a jump and nothing has continued it yet. */
    jumpedAt?: number;
}

/** Where a note began, or where a grace note began or led to. */
interface Onset {
    tick: number;
    main: number;
    runEnd: number;
}

const TIE_SLACK_TICKS = 2;

const tieKey = (atom: TieStop): string => `${atom.part}:${atom.staff}:${atom.voice}:${atom.p}`;

/** Joins tied notes into single attacks, fed bar by bar in the order the bars sound. */
const createTieMerger = (minTick: number) => {
    const notes: ScoreNote[] = [];
    const unisons = new Map<string, { note: ScoreNote; atom: TieAtom }[]>();
    const openTies = new Map<string, OpenTie>();
    /** Where each voice's notes began and its grace notes led to, which later grace notes must not come before. */
    const onsets = new Map<string, Onset[]>();
    let bar: PerformedBar = {
        tick: minTick,
        pass: 1,
        seamBefore: false,
        nextJump: Infinity,
        runEnd: Infinity,
        stops: [],
    };

    const voiceKey = (atom: TieAtom): string => `${atom.part}:${atom.voice}`;

    const collapseUnisons = (): void => {
        const merged = new Set<ScoreNote>();
        for (const group of unisons.values()) {
            if (group.length < 2 || group.some(({ atom }) => atom.tieStart !== false || atom.tieStop !== false)) {
                continue;
            }
            const voices = new Set(group.map(({ atom }) => atom.voice));
            if (voices.size !== group.length) {
                continue;
            }
            const first = group[0]!.note;
            for (const { note } of group.slice(1)) {
                first.d = Math.max(first.d, note.d);
                if (first.v !== undefined || note.v !== undefined) {
                    first.v = Math.max(first.v ?? DEFAULT_VELOCITY, note.v ?? DEFAULT_VELOCITY);
                }
                merged.add(note);
            }
        }
        if (merged.size === 0) {
            return;
        }
        let kept = 0;
        for (const note of notes) {
            if (!merged.has(note)) {
                notes[kept++] = note;
            }
        }
        notes.length = kept;
    };

    /** Places a grace note before its main note, closer than usual when the note before is too short. */
    const fitGrace = (
        atom: TieAtom,
        { at, place, count }: GraceLead,
        barTick: number,
    ): { start: number; length: number; main: number } => {
        // The jump can come before the main note; the grace note then leads into the jump instead.
        const main = Math.min(barTick + atom.rel, bar.runEnd);
        const played = onsets.get(voiceKey(atom)) ?? [];
        // Grace notes on either side of a jump can share a main note's tick, but not a run of bars.
        const comesBefore = (onset: Onset): boolean =>
            onset.tick < barTick + at && !(onset.main === main && onset.runEnd === bar.runEnd);
        const previous = played.reduce(
            (latest, onset) => (comesBefore(onset) ? Math.max(latest, onset.tick) : latest),
            -Infinity,
        );
        const room = main - previous;
        const length = room > atom.dur * count ? atom.dur : Math.max(1, Math.floor(room / (count + 1)));
        return { start: main - length * place, length, main };
    };

    const gateNote = (note: ScoreNote, gate: number, cutAt: number): void => {
        note.d = Math.max(1, Math.min(gateDuration(note.d, gate), cutAt - note.t));
    };

    const closeUnresolved = (tie: OpenTie): void => {
        openTies.delete(tieKey(tie.link));
        gateNote(tie.note, GATE_DEFAULT, Math.min(bar.nextJump, tie.jumpedAt ?? Infinity));
    };

    // A tie chain is one sounding event: gate it once, from the marking that
    // closes it. Gating each link would also corrupt findOpenTie, which matches
    // on where an open note ENDS.
    const leaveOpenOrGate = (atom: TieAtom, note: ScoreNote): void => {
        if (appliesOn(atom.tieStart, bar.pass)) {
            const replaced = openTies.get(tieKey(atom));
            if (replaced) {
                closeUnresolved(replaced);
            }
            openTies.set(tieKey(atom), { note, link: atom });
        } else {
            gateNote(note, atom.gate, bar.nextJump);
        }
    };

    const endsAt = (tie: OpenTie, tick: number): boolean => Math.abs(tie.note.t + tie.note.d - tick) <= TIE_SLACK_TICKS;

    const hasExactStop = (tie: OpenTie): boolean =>
        bar.stops.some(
            (stop) =>
                appliesOn(stop.tieStop, bar.pass) &&
                tieKey(stop) === tieKey(tie.link) &&
                endsAt(tie, bar.tick + stop.rel),
        );

    const stopsNextInVoice = (tie: OpenTie, atoms: readonly TieAtom[]): boolean => {
        const earliest = tie.note.t + tie.note.d - bar.tick - TIE_SLACK_TICKS;
        const upcoming = atoms.filter((atom) => tieKey(atom) === tieKey(tie.link) && atom.rel >= earliest);
        const next = Math.min(...upcoming.map((atom) => atom.rel));
        return upcoming.some((atom) => atom.rel <= next + TIE_SLACK_TICKS && appliesOn(atom.tieStop, bar.pass));
    };

    // A tie-stop must continue a note of the same pitch that ends exactly where
    // this one starts. Match by key first, but fall back on that musical
    // adjacency — Audiveris renumbers voices across system breaks, and a missed
    // merge re-attacks a held note. A tie whose own voice stops it here is taken.
    const findOpenTie = (atom: TieAtom, start: number, isReserved: (tie: OpenTie) => boolean): OpenTie | undefined => {
        const sameKey = openTies.get(tieKey(atom));
        if (sameKey && (sameKey.jumpedAt === undefined || endsAt(sameKey, start))) {
            return sameKey;
        }
        let crossStaff: OpenTie | undefined;
        for (const tie of openTies.values()) {
            if (tie.link.part !== atom.part || tie.link.p !== atom.p || !endsAt(tie, start) || isReserved(tie)) {
                continue;
            }
            if (tie.link.staff === atom.staff) {
                return tie;
            }
            crossStaff ??= tie;
        }
        return crossStaff;
    };

    /** Lengthens the note this one is tied to; false when it needs an attack of its own. */
    const continueTie = (atom: TieAtom, isReserved: (tie: OpenTie) => boolean): boolean => {
        const start = bar.tick + atom.rel;
        const tie = appliesOn(atom.tieStop, bar.pass) ? findOpenTie(atom, start, isReserved) : undefined;
        if (!tie) {
            return false;
        }
        openTies.delete(tieKey(tie.link));
        const gap = start - (tie.note.t + tie.note.d);
        tie.note.d += gap === tie.link.overrunBridge ? gap + atom.dur : atom.dur;
        leaveOpenOrGate(atom, tie.note);
        return true;
    };

    /** `barTick` differs from the current bar's for a grace note written in an earlier bar. */
    const attack = (atom: TieAtom, barTick = bar.tick): void => {
        const onset = barTick + atom.rel;
        const { start, length, main } = atom.grace
            ? fitGrace(atom, atom.grace, barTick)
            : { start: onset, length: atom.dur, main: onset };
        const note: ScoreNote = {
            t: Math.max(minTick, start),
            d: length,
            p: atom.p,
            h: atom.h,
            ...(atom.v !== undefined ? { v: atom.v } : {}),
        };
        notes.push(note);
        const played = onsets.get(voiceKey(atom)) ?? [];
        played.push({ tick: start, main, runEnd: bar.runEnd }, { tick: main, main, runEnd: bar.runEnd });
        onsets.set(voiceKey(atom), played);
        if (!atom.grace) {
            const key = `${atom.part}:${atom.staff}:${note.h}:${note.t}:${note.p}`;
            const group = unisons.get(key);
            if (group) {
                group.push({ note, atom });
            } else {
                unisons.set(key, [{ note, atom }]);
            }
            leaveOpenOrGate(atom, note);
        }
    };

    const hasNear = (ticks: readonly number[]): boolean =>
        [...ticks].sort((a, b) => a - b).some((tick, i, sorted) => i > 0 && tick - sorted[i - 1]! <= TIE_SLACK_TICKS);

    const isContested = (atoms: readonly TieAtom[]): boolean => {
        const { part, p } = atoms[0]!;
        const starts = atoms.filter((atom) => appliesOn(atom.tieStart, bar.pass));
        const stops = atoms.filter((atom) => appliesOn(atom.tieStop, bar.pass));
        const incoming = [...openTies.values()].filter(({ link }) => link.part === part && link.p === p);
        return (
            hasNear(starts.map((atom) => atom.rel)) ||
            hasNear(stops.map((atom) => atom.rel)) ||
            hasNear([
                ...incoming.map(({ note }) => note.t + note.d),
                ...starts.map((atom) => bar.tick + atom.rel + atom.dur),
            ])
        );
    };

    const closeRestruckTies = (atoms: readonly TieAtom[], isReserved: (tie: OpenTie) => boolean): void => {
        for (const atom of atoms) {
            const own = openTies.get(tieKey(atom));
            const restrikes = !appliesOn(atom.tieStop, bar.pass);
            if (own && restrikes && endsAt(own, bar.tick + atom.rel) && !isReserved(own)) {
                closeUnresolved(own);
            }
        }
    };

    const mergeInTime = (atoms: readonly TieAtom[], continued: Set<TieAtom>): void => {
        const isReserved = (tie: OpenTie): boolean =>
            tie.jumpedAt === undefined ? stopsNextInVoice(tie, atoms) : hasExactStop(tie);
        for (const rel of [...new Set(atoms.map((atom) => atom.rel))].sort((a, b) => a - b)) {
            const together = atoms.filter((atom) => atom.rel === rel);
            closeRestruckTies(together, isReserved);
            for (const atom of together) {
                if (continueTie(atom, isReserved)) {
                    continued.add(atom);
                }
            }
            for (const atom of together) {
                if (!continued.has(atom)) {
                    attack(atom);
                }
            }
        }
    };

    return {
        notes,
        attack,
        /**
         * Sounds the bar's main notes, given in printed order, and returns those that continued a tie.
         * A `<backup>` can print a tie's stop before its start, so each pitch is merged in musical time
         * unless its ties are contested; then the printed order decides.
         */
        mergeBarNotes: (atoms: readonly TieAtom[]): Set<TieAtom> => {
            const continued = new Set<TieAtom>();
            const byPitch = new Map<string, TieAtom[]>();
            for (const atom of atoms) {
                const key = `${atom.part}:${atom.p}`;
                const group = byPitch.get(key);
                if (group) {
                    group.push(atom);
                } else {
                    byPitch.set(key, [atom]);
                }
            }
            for (const group of byPitch.values()) {
                if (!isContested(group)) {
                    mergeInTime(group, continued);
                    continue;
                }
                for (const atom of group) {
                    if (continueTie(atom, hasExactStop)) {
                        continued.add(atom);
                    } else {
                        attack(atom);
                    }
                }
            }
            return continued;
        },
        startBar: (next: PerformedBar): void => {
            if (next.seamBefore) {
                for (const tie of [...openTies.values()]) {
                    if (endsAt(tie, next.tick)) {
                        tie.jumpedAt = next.tick;
                    } else {
                        closeUnresolved(tie);
                    }
                }
            }
            bar = next;
        },
        endBar: (pads: MeasureTieData['pads']): void => {
            for (const tie of [...openTies.values()]) {
                if (tie.jumpedAt !== undefined) {
                    closeUnresolved(tie);
                }
            }
            // A tie-stop in the next bar has to land after the real sounding
            // content, not inside the pad.
            for (const { part, pad } of pads) {
                for (const tie of openTies.values()) {
                    if (tie.link.part === part) {
                        tie.note.d += pad;
                    }
                }
            }
        },
        /** Closes ties whose stop was never engraved, so they do not outlast their neighbours. */
        finish: (): number => {
            const unresolved = [...openTies.values()];
            unresolved.forEach(closeUnresolved);
            collapseUnisons();
            return unresolved.length;
        },
    };
};

/**
 * Leaves out each unattached grace note unless `order` jumps back from it to a
 * main note of its part, and says whether any was left out.
 */
export const dropUnreachedGraces = (
    measureTies: readonly MeasureTieData[],
    order: readonly number[],
): { measureTies: MeasureTieData[]; skipped: boolean } => {
    const leadsBack = (grace: TieAtom, writtenIn: number): boolean =>
        order
            .slice(order.indexOf(writtenIn) + 1)
            .some(
                (src) =>
                    src <= writtenIn &&
                    measureTies[src]?.atoms.some((atom) => atom.grace === undefined && atom.part === grace.part),
            );
    let skipped = false;
    const kept = measureTies.map(({ atoms, pads }, src) => ({
        atoms: atoms.filter((atom) => {
            const plays = atom.grace?.attached !== false || leadsBack(atom, src);
            skipped ||= !plays;
            return plays;
        }),
        pads,
    }));
    return { measureTies: kept, skipped };
};

/** Notes for the bars in performed order, one attack per tie chain on every pass. */
export const emitTiedNotes = (
    measureTies: readonly MeasureTieData[],
    segments: readonly TieSegment[],
    minTick: number,
): ScoreNote[] => {
    const merger = createTieMerger(minTick);
    const runEnds: number[] = [];
    for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i]!;
        const next = segments[i + 1];
        runEnds[i] = next && !next.seamBefore ? runEnds[i + 1]! : seg.destTick + seg.dTicks;
    }
    for (const [index, seg] of segments.entries()) {
        const ties = measureTies[seg.src];
        if (!ties) {
            continue;
        }
        const jumps = segments[index + 1]?.seamBefore ?? false;
        merger.startBar({
            tick: seg.destTick,
            pass: seg.pass,
            seamBefore: seg.seamBefore,
            nextJump: jumps ? seg.destTick + seg.dTicks : Infinity,
            runEnd: runEnds[index]!,
            stops: ties.atoms,
        });
        // A secondary part can overrun the lead's barline; a jump leaves before that is heard.
        const heard = ties.atoms.filter(
            (atom) => !jumps || (atom.grace ? atom.grace.at <= seg.dTicks : atom.rel < seg.dTicks),
        );
        merger.mergeBarNotes(heard.filter((atom) => !atom.grace));
        for (const atom of heard) {
            if (atom.grace) {
                merger.attack(atom);
            }
        }
        merger.endBar(ties.pads);
    }
    merger.finish();
    return merger.notes;
};

const clampVelocity = (v: number): number => Math.min(1, Math.max(0.1, v));
const roundVelocity = (v: number): number => Math.round(v * 100) / 100;

type Elem = NonNullable<ReturnType<DOMParser['parseFromString']>['documentElement']>;

const childElements = (parent: Elem, name?: string): Elem[] => {
    const out: Elem[] = [];
    for (let i = 0; i < parent.childNodes.length; i++) {
        const node = parent.childNodes[i];
        if (node && node.nodeType === 1 && (!name || node.nodeName === name)) {
            out.push(node as Elem);
        }
    }
    return out;
};

/**
 * By default xmldom also turns U+0085, U+2028 and U+2029 into newlines, which XML 1.0 does not, so a number
 * padded with one looks valid. U+0085 becomes U+2028 because `trim` and `\s` do not count it as a space.
 */
export const normalizeLineEndings = (xml: string): string => xml.replace(/\r\n?/g, '\n').replace(/\u0085/g, '\u2028');

const firstChild = (parent: Elem, name: string): Elem | null => childElements(parent, name)[0] ?? null;

/** Null when the child is missing or repeated. */
const soleChild = (parent: Elem, name: string): Elem | null => {
    const [only, ...rivals] = childElements(parent, name);
    return only && rivals.length === 0 ? only : null;
};

const childText = (parent: Elem, name: string): string | null => {
    const el = firstChild(parent, name);
    return el ? (el.textContent ?? '').trim() : null;
};

const childInt = (parent: Elem, name: string): number | null => {
    const text = childText(parent, name);
    if (text === null || text === '') {
        return null;
    }
    const value = Number.parseInt(text, 10);
    return Number.isFinite(value) ? value : null;
};

const isWholeNumber = (text: string | null): boolean => text !== null && /^\d+$/.test(text);

/** "1, 2" or "1,3" — the passes of a repeat that an ending or a tie covers. */
const passNumbers = (text: string | null): number[] =>
    (text ?? '')
        .split(',')
        .map((pass) => Number.parseInt(pass.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);

const tiePasses = (noteEl: Elem, type: 'start' | 'stop'): TiePasses => {
    const passes = childElements(noteEl, 'tie')
        .filter((tie) => tie.getAttribute('type') === type)
        .map((tie) => passNumbers(tie.getAttribute('time-only')));
    return passes.some((only) => only.length === 0) || (passes.length > 0 && passes.flat());
};

/** MIDI pitch from a <pitch> element (null for unpitched). */
const midiFromPitch = (pitch: Elem): number | null => {
    const step = childText(pitch, 'step');
    const octave = childInt(pitch, 'octave');
    if (!step || octave === null) {
        return null;
    }
    const semitone = STEP_SEMITONES[step.toUpperCase()];
    if (semitone === undefined) {
        return null;
    }
    const alterText = childText(pitch, 'alter');
    const alter = alterText ? Math.round(Number.parseFloat(alterText)) : 0;
    const midi = (octave + 1) * 12 + semitone + alter;
    return midi >= 0 && midi <= 127 ? midi : null;
};

/** Extract the (first) score XML from a compressed .mxl container. */
const MAX_MXL_ENTRY_BYTES = 8 * 1024 * 1024;

export const extractMxl = (mxlBytes: Buffer): string => {
    if (mxlBytes.byteLength > MAX_MXL_ENTRY_BYTES * 2) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'MusicXML archive too large');
    }
    const zip = new AdmZip(mxlBytes);
    const container = zip.getEntry('META-INF/container.xml');
    if (container) {
        if (container.header.size > MAX_MXL_ENTRY_BYTES) {
            throw new JobError(ERROR_CODES.musicXmlParseFailed, 'MusicXML entry too large');
        }
        const doc = new DOMParser().parseFromString(container.getData().toString('utf8'), 'text/xml');
        const rootfiles = doc.getElementsByTagName('rootfile');
        const first = rootfiles.item(0);
        const path = first?.getAttribute('full-path');
        if (path) {
            const entry = zip.getEntry(path);
            if (entry) {
                if (entry.header.size > MAX_MXL_ENTRY_BYTES) {
                    throw new JobError(ERROR_CODES.musicXmlParseFailed, 'MusicXML entry too large');
                }
                return entry.getData().toString('utf8');
            }
        }
    }
    const fallback = zip
        .getEntries()
        .find((entry) => entry.entryName.toLowerCase().endsWith('.xml') && !entry.entryName.startsWith('META-INF'));
    if (!fallback) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'No score XML inside .mxl');
    }
    if (fallback.header.size > MAX_MXL_ENTRY_BYTES) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'MusicXML entry too large');
    }
    return fallback.getData().toString('utf8');
};

interface PartParseTarget {
    part: Elem;
    /** Hand for single-staff parts (multi-staff parts derive hand from <staff>). */
    fallbackHand: 0 | 1;
}

/** Cleffy is piano-first — boost keyboard names, penalize vocal/OCR ghosts. */
const PIANO_NAME_RE = /\b(piano|pianoforte|pno\.?|kbd|keyboard|clavier)\b/i;
const SOLE_KEYBOARD_NAME_RE = /^(?:piano|pianoforte|pno\.?|keyboard|clavier)(?:\s+(?:ii?|1|2))?$/i;
const NOISE_NAME_RE = /\b(voice|vocal|soprano|alto|tenor|bass|choir|chorus|lyrics?)\b/i;
/** Parts below this fraction of the densest part's pitched notes are treated as noise. */
const NOISE_PITCHED_FRACTION = 0.1;

interface PartCandidate {
    part: Elem;
    index: number;
    name: string;
    staves: number;
    pitchedNotes: number;
    cuePitchedNotes: number;
    nameScore: number;
}

/**
 * Parse one exported MusicXML document (score-partwise) into musical content.
 * Time base: everything is normalized to 480 ticks/quarter regardless of the
 * file's <divisions>. Ties are merged; grace notes are skipped; repeats are
 * ignored (linear playthrough) with a warning.
 *
 * Part selection is piano-primary: prefer a grand-staff / Piano-named part over
 * document order so Audiveris "Voice" dummy parts (and art-song vocal lines)
 * do not become the play-along timeline.
 */
export const parseMusicXmlString = (xml: string, tickOffset = 0): MusicalScore => {
    const doc = new DOMParser({ normalizeLineEndings }).parseFromString(xml, 'text/xml');
    const root = doc.documentElement;
    if (!root || root.nodeName !== 'score-partwise') {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, `Unsupported root <${root?.nodeName ?? 'none'}>`);
    }

    const warnings = new Set<string>();
    const parts = childElements(root, 'part');
    if (parts.length === 0) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'No <part> elements');
    }

    const targets = selectPartTargets(root, parts, warnings);
    const lead = targets[0]?.part;
    if (!lead) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'No lead part');
    }
    const leadStaves = countDeclaredStaves(lead);

    // The lead part is the timeline authority: its measures define barlines.
    const leadContext: PartContext = { partId: '0', fallbackHand: 0, timeline: null, tickOffset, warnings };
    const asWritten = parsePart(lead, leadContext);
    const secondaries = targets.slice(1).map(({ part, fallbackHand }, index) =>
        parsePart(part, {
            partId: String(index + 1),
            fallbackHand,
            timeline: asWritten.measures,
            tickOffset,
            warnings,
        }),
    );
    // What a longer tie would run into is only known once every part is placed.
    const overrunBridges = findOverrunBridges(asWritten, secondaries);
    const leadResult =
        overrunBridges.size > 0 ? placeAndEmit(asWritten.raws, { ...leadContext, overrunBridges }) : asWritten;
    const notes = [...leadResult.notes];
    for (const secondary of secondaries) {
        notes.push(...secondary.notes);
        leadResult.measureTies.forEach((ties, measure) => {
            const added = secondary.measureTies[measure];
            ties.atoms.push(...(added?.atoms ?? []));
            ties.pads.push(...(added?.pads ?? []));
        });
    }

    if (leadStaves < 2 && targets.length === 1) {
        warnings.add('single_staff_all_rh');
    }
    if ([leadResult, ...secondaries].some(reattacksTieStop) && playsStraightThrough(root)) {
        warnings.add('check_tie_stop');
    }

    notes.sort((a, b) => a.t - b.t || a.h - b.h || a.p - b.p);
    const lastMeasure = leadResult.measures[leadResult.measures.length - 1];
    // The lead part's final barline is the end of the timeline, but a secondary
    // part can run past it — playback stops at totalTicks, so anything beyond
    // would silently never sound.
    let totalTicks = lastMeasure ? lastMeasure.tick + lastMeasure.dTicks : tickOffset;
    for (const note of notes) {
        totalTicks = Math.max(totalTicks, note.t + note.d);
    }
    const noteWarnings: { code: NoteWarningCode; measure: number }[] = [];
    for (const partResult of [leadResult, ...secondaries]) {
        for (let pos = 0; pos < partResult.raws.length; pos++) {
            const raw = partResult.raws[pos];
            const measureTick = partResult.measures[pos]?.tick;
            if (!raw || measureTick === undefined) {
                continue;
            }
            for (const { code, rel } of raw.noteWarnings) {
                const start = measureTick + rel;
                noteWarnings.push({
                    code,
                    measure: leadResult.measures.findIndex((m) => start >= m.tick && start < m.tick + m.dTicks),
                });
            }
        }
    }
    return {
        notes,
        measures: leadResult.measures,
        timeSignatures: leadResult.timeSignatures,
        keySignatures: leadResult.keySignatures,
        clefs: leadResult.clefs,
        tempos: leadResult.tempos,
        holds: leadResult.holds,
        restHolds: leadResult.restHolds,
        movementTempos: [leadResult.tempoFacts],
        tempoBars: leadResult.tempoBars,
        barFills: leadResult.barFills,
        repeats: leadResult.repeats,
        measureTies: leadResult.measureTies,
        defaultBpm: leadResult.defaultBpm,
        totalTicks,
        warnings: [...warnings],
        ...groupNoteWarnings(noteWarnings),
        openTiesAtEnd: leadResult.openTiesAtEnd,
        openingMeterUnverified: leadResult.openingMeterUnverified,
    };
};

const reattacksTieStop = ({ raws, unmatchedStops }: PartResult): boolean => {
    const [, ...afterOpeningBar] = raws;
    return afterOpeningBar.some((raw) => raw.events.some((ev) => ev.k === 'note' && unmatchedStops.has(ev)));
};

const JUMP_ELEMENTS = new Set(['repeat', 'ending', 'measure-repeat', 'segno', 'coda']);
const JUMP_ATTRIBUTES = ['segno', 'coda', 'dalsegno', 'tocoda', 'fine', 'forward-repeat', 'time-only'];

const playsStraightThrough = (root: Elem): boolean =>
    !Array.from(root.getElementsByTagName('*')).some(
        (element) =>
            JUMP_ELEMENTS.has(element.nodeName) ||
            JUMP_ATTRIBUTES.some((name) => element.hasAttribute(name)) ||
            (element.getAttribute('dacapo') ?? 'no') !== 'no',
    );

/**
 * Choose which MusicXML parts feed playback/fingering.
 *
 * 1. Grand staff (staves ≥ 2) or strongly Piano-named → richest such part alone.
 * 2. Else densest non-noise single-staff parts, pairing a second as LH when present.
 * 3. Noise = sparse pitched content (< 10% of max) and/or vocal-ish names when a
 *    denser part exists — never merge those notes into the piano timeline.
 *
 * In a two-part score, a part chosen by rule 1 whose pitches are all cues gives
 * way to the other part when that one is clearly a playable keyboard (#1733).
 */
const selectPartTargets = (root: Elem, parts: Elem[], warnings: Set<string>): PartParseTarget[] => {
    const names = partNameById(root);
    const candidates: PartCandidate[] = parts.map((part, index) => {
        const id = part.getAttribute('id') ?? '';
        const name = names.get(id) ?? '';
        const staves = countDeclaredStaves(part);
        const { pitchedNotes, cuePitchedNotes } = countPartPitches(part);
        let nameScore = 0;
        if (PIANO_NAME_RE.test(name)) {
            nameScore += 2;
        }
        if (NOISE_NAME_RE.test(name)) {
            nameScore -= 2;
        }
        return { part, index, name, staves, pitchedNotes, cuePitchedNotes, nameScore };
    });

    const maxPitched = Math.max(0, ...candidates.map((c) => c.pitchedNotes));
    const isNoise = (c: PartCandidate): boolean =>
        maxPitched > 0 && c.pitchedNotes < maxPitched * NOISE_PITCHED_FRACTION;

    const rank = (a: PartCandidate, b: PartCandidate): number =>
        b.pitchedNotes - a.pitchedNotes || b.nameScore - a.nameScore || b.staves - a.staves || a.index - b.index;

    const grands = candidates.filter((c) => c.staves >= 2 || (c.nameScore > 0 && !isNoise(c))).sort(rank);

    let selected: PartCandidate[];
    if (grands[0]) {
        // Piano product rule: one grand/piano timeline — do not pair leftover Voices.
        const winner = grands[0];
        const alternative =
            candidates.length === 2 && isCueOnly(winner) ? candidates.find((c) => c !== winner) : undefined;
        selected = [alternative && isPlayableKeyboard(alternative) ? alternative : winner];
    } else {
        const usable = candidates.filter((c) => !isNoise(c));
        const pool = (usable.length > 0 ? usable : candidates).slice().sort(rank);
        const lead = pool[0];
        if (!lead) {
            selected = candidates.slice(0, 1);
        } else if (lead.staves < 2) {
            const secondary = pool.find((c) => c.part !== lead.part && c.staves < 2);
            selected = secondary ? [lead, secondary] : [lead];
        } else {
            selected = [lead];
        }
    }

    if (parts.length > selected.length) {
        warnings.add('multi_part_collapsed');
    }

    return selected.map((c, i) => ({
        part: c.part,
        fallbackHand: (i === 0 ? 0 : 1) as 0 | 1,
    }));
};

/** Map score-part id → printed part-name (empty when absent). */
const partNameById = (root: Elem): Map<string, string> => {
    const map = new Map<string, string>();
    const partList = firstChild(root, 'part-list');
    if (!partList) {
        return map;
    }
    for (const scorePart of childElements(partList, 'score-part')) {
        const id = scorePart.getAttribute('id');
        if (!id) {
            continue;
        }
        map.set(id, (childText(scorePart, 'part-name') ?? '').trim());
    }
    return map;
};

const countDeclaredStaves = (part: Elem): number => {
    let staves = 1;
    for (const measure of childElements(part, 'measure')) {
        for (const attributes of childElements(measure, 'attributes')) {
            const declared = childInt(attributes, 'staves');
            if (declared !== null) {
                staves = Math.max(staves, declared);
            }
        }
    }
    return staves;
};

const countPartPitches = (part: Elem): Pick<PartCandidate, 'pitchedNotes' | 'cuePitchedNotes'> => {
    let pitchedNotes = 0;
    let cuePitchedNotes = 0;
    for (const measure of childElements(part, 'measure')) {
        for (const noteEl of childElements(measure, 'note')) {
            if (firstChild(noteEl, 'rest') || firstChild(noteEl, 'grace')) {
                continue;
            }
            if (firstChild(noteEl, 'pitch')) {
                pitchedNotes += 1;
                if (firstChild(noteEl, 'cue')) {
                    cuePitchedNotes += 1;
                }
            }
        }
    }
    return { pitchedNotes, cuePitchedNotes };
};

const isCueOnly = (c: PartCandidate): boolean => c.pitchedNotes > 0 && c.cuePitchedNotes === c.pitchedNotes;

const isPlayableKeyboard = (c: PartCandidate): boolean =>
    c.nameScore > 0 &&
    SOLE_KEYBOARD_NAME_RE.test(c.name) &&
    hasOneOrTwoStaves(c.part) &&
    hasUndamagedSoundingNote(c.part);

/** Every declared count must be exactly 1 or 2; a part that declares none has one staff. */
const hasOneOrTwoStaves = (part: Elem): boolean =>
    childElements(part, 'measure')
        .flatMap((measure) => childElements(measure, 'attributes'))
        .filter((attributes) => firstChild(attributes, 'staves') !== null)
        .every((attributes) => isIntegerWithin(soleChild(attributes, 'staves'), 1, 2));

/** A number as the score writes it, and as `childInt` reads it for playback: `12.75` plays as 12. */
interface PlayedNumber {
    written: number;
    exact: PositiveDecimal;
    played: number;
}

/** Null when the number is missing, repeated, damaged, too large or plays as less than 1. */
const playedNumber = (parent: Elem, name: string): PlayedNumber | null => {
    const element = soleChild(parent, name);
    const exact = element && exactPositiveDecimal(element);
    const played = childInt(parent, name);
    return exact && played !== null && played > 0 && Number.isSafeInteger(played)
        ? { written: Number(element.textContent), exact, played }
        : null;
};

const playsAtWrittenLength = (duration: PlayedNumber | null, divisions: PlayedNumber): boolean => {
    if (!duration) {
        return false;
    }
    const ticks = ticksOf(duration.played, divisions.played);
    return ticks > 0 && ticks === ticksOf(duration.written, divisions.written);
};

interface WrittenLength {
    duration: PlayedNumber;
    divisions: PlayedNumber;
}

/** Exact, because ticks hide small differences and dividing decimals can make equal lengths differ. */
const isLonger = (a: WrittenLength, b: WrittenLength): boolean => {
    const crossed = (x: WrittenLength, y: WrittenLength): bigint =>
        x.duration.exact.digits *
        y.divisions.exact.digits *
        10n ** BigInt(y.duration.exact.scale + x.divisions.exact.scale);
    return crossed(a, b) > crossed(b, a);
};

/**
 * Whether scanPart would emit at least one main note whose pitch, staff and length are read whole.
 * scanPart also plays `12abc` as 12, which is too weak a reason to switch parts. Decimal divisions are
 * the unit of every length after them, so there each one must survive being read as whole numbers.
 * A chord tone counts when it joins an undamaged note at least as long, as verified scores require.
 */
const hasUndamagedSoundingNote = (part: Elem): boolean => {
    let found = false;
    let staves = 1;
    let divisions: PlayedNumber | null = { written: 1, exact: { digits: 1n, scale: 0 }, played: 1 };
    for (const measure of childElements(part, 'measure')) {
        /** Length of the note a chord tone would join. */
        let joined: WrittenLength | null = null;
        for (const child of childElements(measure)) {
            if (child.nodeName === 'attributes') {
                staves = childInt(child, 'staves') ?? staves;
                if (firstChild(child, 'divisions')) {
                    divisions = playedNumber(child, 'divisions');
                }
            } else if (['note', 'backup', 'forward'].includes(child.nodeName)) {
                const duration = playedNumber(child, 'duration');
                const keepsLength = divisions !== null && playsAtWrittenLength(duration, divisions);
                if (!keepsLength && divisions?.written !== divisions?.played && firstChild(child, 'duration')) {
                    return false;
                }
                const length: WrittenLength | null =
                    duration && divisions && child.nodeName === 'note' && isUndamagedTimedNote(child, staves)
                        ? { duration, divisions }
                        : null;
                if (!firstChild(child, 'chord')) {
                    joined = length;
                }
                found ||=
                    keepsLength && isSounding(child) && length !== null && joined !== null && !isLonger(length, joined);
            }
        }
    }
    return found;
};

const isSounding = (note: Elem): boolean => firstChild(note, 'pitch') !== null && firstChild(note, 'cue') === null;

/** A cue or rest can pass too: a chord tone may join one. */
const isUndamagedTimedNote = (note: Elem, staves: number): boolean => {
    const [kind, ...rivals] = ['pitch', 'rest', 'unpitched'].flatMap((name) => childElements(note, name));
    return (
        kind !== undefined &&
        rivals.length === 0 &&
        firstChild(note, 'grace') === null &&
        (firstChild(note, 'staff') === null || isIntegerWithin(soleChild(note, 'staff'), 1, staves)) &&
        (kind.nodeName !== 'pitch' || isUndamagedPitch(kind))
    );
};

const isUndamagedPitch = (pitch: Elem): boolean => {
    const step = soleChild(pitch, 'step');
    const alter = soleChild(pitch, 'alter');
    return (
        step !== null &&
        isWrittenAs(step, STEP_RE) &&
        isIntegerWithin(soleChild(pitch, 'octave'), 0, 9) &&
        (alter ? isWrittenAs(alter, SIGNED_DECIMAL_RE) : firstChild(pitch, 'alter') === null) &&
        midiFromPitch(pitch) !== null
    );
};

const NON_NOTE_PADDING_SPACE_RE = /[^\S \t\r\n\u2028\u2029]/;

const hasSoleText = (el: Elem | null, pattern: RegExp): el is Elem => {
    if (el === null || childElements(el).length > 0) {
        return false;
    }
    const text = el.textContent ?? '';
    return pattern.test(text) && !NON_NOTE_PADDING_SPACE_RE.test(text);
};

const isUncertainTimedNote = (note: Elem): boolean => {
    const [kind, ...rivals] = ['pitch', 'unpitched'].flatMap((name) => childElements(note, name));
    if (!kind || kind.nodeName !== 'pitch' || rivals.length > 0) {
        return true;
    }
    const step = soleChild(kind, 'step');
    const octaveEl = soleChild(kind, 'octave');
    const alter = soleChild(kind, 'alter');
    const durationEl = soleChild(note, 'duration');
    if (
        !hasSoleText(step, STEP_RE) ||
        !hasSoleText(octaveEl, SIGNED_INTEGER_RE) ||
        (alter ? !hasSoleText(alter, SIGNED_DECIMAL_RE) : firstChild(kind, 'alter') !== null) ||
        !hasSoleText(durationEl, WHOLE_DECIMAL_RE)
    ) {
        return true;
    }
    const octave = Number(octaveEl.textContent);
    const duration = Number(durationEl.textContent);
    return (
        !Number.isSafeInteger(octave) || octave < 0 || octave > 9 || !Number.isSafeInteger(duration) || duration <= 0
    );
};

const isHidden = (el: Elem): boolean => el.getAttribute('print-object')?.trim().toLowerCase() === 'no';

const hasVisibleRestFermata = (note: Elem, rest: Elem): boolean =>
    !isHidden(note) &&
    !isHidden(rest) &&
    childElements(note, 'notations').some(
        (notations) => !isHidden(notations) && childElements(notations, 'fermata').some((el) => !isHidden(el)),
    );

const hasValidDuration = (note: Elem): boolean => {
    const durationEl = soleChild(note, 'duration');
    return durationEl !== null && exactPositiveDecimal(durationEl) !== null;
};

const holdBeats = (durTicks: number): number => Math.min(4, Math.max(0.5, durTicks / TICKS_PER_QUARTER));

const longestHoldPerTick = (holds: readonly ScoreHold[]): ScoreHold[] => {
    const byTick = new Map<number, ScoreHold>();
    for (const hold of holds) {
        const existing = byTick.get(hold.tick);
        if (!existing || hold.beats > existing.beats) {
            byTick.set(hold.tick, hold);
        }
    }
    return [...byTick.values()].sort((a, b) => a.tick - b.tick);
};

interface PartContext {
    /** Keeps this part's ties apart from the other parts'. */
    partId: string;
    fallbackHand: 0 | 1;
    /** Barline authority from the lead part (secondary parts snap to it). */
    timeline: Array<{ n: number; tick: number; dTicks: number }> | null;
    overrunBridges?: ReadonlyMap<NoteEvent, number>;
    tickOffset: number;
    warnings: Set<string>;
}

interface PartResult {
    raws: readonly RawMeasure[];
    meterVerdicts: readonly MeterVerdict[];
    /** Tie stops that found no tie to continue and so were attacked. */
    unmatchedStops: ReadonlySet<NoteEvent>;
    notes: ScoreNote[];
    measures: Array<{ n: number; tick: number; dTicks: number }>;
    timeSignatures: ScoreTimeSig[];
    keySignatures: ScoreKeySig[];
    clefs: ScoreClef[];
    tempos: ScoreTempo[];
    holds: ScoreHold[];
    restHolds: ScoreHold[];
    tempoFacts: MovementTempoFacts;
    tempoBars: TempoBar[];
    barFills: BarFill[];
    repeats: MeasureRepeatMarks[];
    measureTies: MeasureTieData[];
    defaultBpm: number | null;
    openTiesAtEnd: number;
    openingMeterUnverified: boolean;
}

/**
 * A mark's staff, when the writer said which: `null` means unattributed.
 * Deliberately NOT collapsed to staff 1 — that default is what destroys the
 * only signal distinguishing "this writer separates the hands" from "this
 * writer doesn't".
 */
type EventStaff = number | null;

/**
 * One thing that happens inside a measure, positioned at `rel` ticks from the
 * barline. Directions sit at the cursor where they were met, so a dynamic
 * written after a <backup> lands near the start of the bar rather than after
 * the whole upper staff.
 */
type RawEvent =
    | {
          k: 'note';
          rel: number;
          dur: number;
          midi: number;
          staff: number;
          voice: string;
          chord: boolean;
          tieStart: TiePasses;
          tieStop: TiePasses;
          /** True when any of its ties has a `time-only`, readable or not. */
          tieLimited: boolean;
          arts: ArtSet;
          fermata: boolean;
      }
    | { k: 'restFermata'; rel: number; dur: number }
    | { k: 'grace'; rel: number; midi: number; staff: number; voice: string }
    | { k: 'dyn'; rel: number; staff: EventStaff; v: number }
    | { k: 'accentDyn'; rel: number; staff: EventStaff; toPiano: boolean }
    | { k: 'wedge'; rel: number; staff: EventStaff; dir: 'crescendo' | 'diminuendo' | 'stop'; num: number }
    | { k: 'tempo'; rel: number; offsetTicks?: number; qbpm: number; src: 'sound' | 'metronome' | 'word' }
    | { k: 'gradual'; rel: number; kind: 'rit' | 'accel' | 'atempo' }
    /** `exact` is false when `num` or `den` is only the leading digits of a damaged field, such as `4?`. */
    | { k: 'time'; rel: number; num: number; den: number; exact: boolean }
    | { k: 'key'; rel: number; fifths: number }
    | { k: 'clef'; rel: number; staff: 0 | 1; sign: 'G' | 'F' | 'C'; line: number };

type NoteEvent = Extract<RawEvent, { k: 'note' }>;
type TimeEvent = Extract<RawEvent, { k: 'time' }>;

/**
 * Repeat structure engraved on a measure's barlines. Service-side only — this
 * never reaches ScoreData, which stores the performance, not the notation.
 */
export interface MeasureRepeatMarks {
    /** `|:` — where a backward repeat returns to. */
    repeatForward: boolean;
    /** `:|` */
    repeatBackward: boolean;
    /** <repeat times>, i.e. total passes; 2 unless stated, null when stated but unsupported. */
    repeatTimes: number | null;
    /** Volta passes this bar belongs to, e.g. [1] or [1,3]; null when not in one. */
    endingStart: number[] | null;
    /** A volta bracket closes here. */
    endingStop: boolean;
}

const NO_REPEAT_MARKS: MeasureRepeatMarks = {
    repeatForward: false,
    repeatBackward: false,
    repeatTimes: 2,
    endingStart: null,
    endingStop: false,
};

export const isSupportedRepeatTimes = (times: number | null): times is number =>
    times !== null && Number.isInteger(times) && times >= 2 && times <= 16;

const REPEAT_TIMES_RE = /^\s*\+?\d+\s*$/;

const parseRepeatTimes = (text: string): number | null => {
    const times = REPEAT_TIMES_RE.test(text) ? Number(text) : null;
    return isSupportedRepeatTimes(times) ? times : null;
};

/**
 * Bar lengths in ticks by staff, for the staves with a meter of their own and for the rest.
 * Null from a damaged, unreadable or mid-bar signature until the next clean one.
 */
interface StaffMeters {
    shared: number | null;
    own: ReadonlyMap<number, number | null>;
}

/** Pass-1 output for one <measure>. Nothing here is padded or velocity-resolved. */
interface RawMeasure {
    /** Position in the part's <measure> list — how secondary parts index the timeline. */
    index: number;
    /** Display number as printed (pickups are 0). */
    n: number;
    isPickup: boolean;
    /** Real content length, BEFORE any padding — the meter check's evidence. */
    contentTicks: number;
    /** Signature in force after this measure's own <attributes>. */
    sig: { num: number; den: number };
    meters: StaffMeters;
    voiceEnds: ReadonlyMap<string, number>;
    staffEnds: ReadonlyMap<number, number>;
    unnamedForwardEnd: number;
    /** Document order, preserved: resolution may reorder, scanning must not. */
    events: RawEvent[];
    noteWarnings: { code: NoteWarningCode; rel: number }[];
    repeat: MeasureRepeatMarks;
}

/** The optional <staff> child of a <direction>; null when unattributed. */
const directionStaff = (direction: Elem): EventStaff => childInt(direction, 'staff');

const STANDALONE_SOUND_TEMPO_RE = /^\s*\+?(\d+(\.\d*)?|\.\d+)\s*$/;

const standaloneSoundTempo = (sound: Elem): number | null => {
    if (firstChild(sound, 'offset') !== null || sound.hasAttribute('time-only')) {
        return null;
    }
    const tempoAttr = sound.getAttribute('tempo');
    if (tempoAttr === null || !STANDALONE_SOUND_TEMPO_RE.test(tempoAttr)) {
        return null;
    }
    const parsed = Number(tempoAttr);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return null;
    }
    return Math.round(parsed);
};

const SIGNED_INTEGER_RE = /^\s*[+-]?\d+\s*$/;
const SIGNED_DECIMAL_RE = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)\s*$/;
const STEP_RE = /^\s*[A-G]\s*$/;
const WHOLE_DECIMAL_RE = /^\s*\+?\d+(\.0*)?\s*$/;
/** XML numbers may be padded only with these four; `\s` also matches no-break and other Unicode spaces. */
const NON_XML_SPACE_RE = /[^\S \t\r\n]/;

/** Whether the element holds only text that `pattern` allows. */
const isWrittenAs = (element: Elem, pattern: RegExp): boolean => {
    const text = element.textContent ?? '';
    return childElements(element).length === 0 && pattern.test(text) && !NON_XML_SPACE_RE.test(text);
};

/** Null unless the element holds only a safe integer written as `pattern` allows. */
const exactInteger = (element: Elem, pattern: RegExp): number | null => {
    if (!isWrittenAs(element, pattern)) {
        return null;
    }
    const value = Number(element.textContent);
    return Number.isSafeInteger(value) ? value : null;
};

const isIntegerWithin = (element: Elem | null, min: number, max: number): boolean => {
    const value = element && exactInteger(element, SIGNED_INTEGER_RE);
    return value !== null && value >= min && value <= max;
};

/** Null when damaged: `childInt` still reads `8?` as 8 for notes, but an offset must not rely on it. */
const exactDivisions = (declarations: readonly Elem[]): number | null => {
    const [declared, ...rivals] = declarations;
    return declared && rivals.length === 0 ? exactInteger(declared, WHOLE_DECIMAL_RE) || null : null;
};

/** @see https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/offset/ */
const directionTempoOffsetTicks = (direction: Elem, divisions: number | null): number | undefined => {
    const [sound, ...otherSounds] = childElements(direction, 'sound');
    const [offset, ...otherOffsets] = childElements(direction, 'offset');
    if (!sound || !offset || otherSounds.length > 0 || otherOffsets.length > 0) {
        return undefined;
    }
    if (
        standaloneSoundTempo(sound) === null ||
        // MusicXML does not define `time-only` on these two, so there it is damage.
        [direction, offset].some((element) => element.hasAttribute('time-only')) ||
        NON_XML_SPACE_RE.test(sound.getAttribute('tempo') ?? '') ||
        offset.getAttribute('sound') !== 'yes'
    ) {
        return undefined;
    }
    const count = exactInteger(offset, SIGNED_INTEGER_RE);
    if (count === null || divisions === null) {
        return undefined;
    }
    // Reduced first: `count * TICKS_PER_QUARTER` can pass the safe integers when the result does not.
    const shared = gcd(TICKS_PER_QUARTER, divisions);
    const ticks = (count / (divisions / shared)) * (TICKS_PER_QUARTER / shared);
    return count % (divisions / shared) === 0 && Number.isSafeInteger(ticks) ? ticks : undefined;
};

const readTime = (time: Elem, rel: number): TimeEvent | null => {
    const num = childInt(time, 'beats');
    const den = childInt(time, 'beat-type');
    if (!num || !den) {
        return null;
    }
    const exact =
        childElements(time, 'beats').length === 1 &&
        childElements(time, 'beat-type').length === 1 &&
        isWholeNumber(childText(time, 'beats')) &&
        isWholeNumber(childText(time, 'beat-type'));
    return { k: 'time', rel, num, den, exact };
};

/** The meters in force after `times`. One without a staff `number` replaces every staff's. */
const declareMeters = (before: StaffMeters, times: readonly Elem[], rel: number): StaffMeters => {
    const declared = times.map((time) => {
        const number = time.getAttribute('number');
        const staff = isWholeNumber(number) ? Number(number) : null;
        const event = readTime(time, rel);
        const readable = event !== null && isUsableMeter(event) && (number === null || staff !== null);
        return { staff, ticks: readable ? barTicksOf(event) : null };
    });
    const soleMeterFor = (staff: number | null): number | null => {
        const [meter, ...rivals] = declared.filter((each) => each.staff === staff);
        return meter && rivals.length === 0 ? meter.ticks : null;
    };
    const resets = declared.some(({ staff }) => staff === null);
    const own = new Map(resets ? [] : before.own);
    for (const { staff } of declared) {
        if (staff !== null) {
            own.set(staff, soleMeterFor(staff));
        }
    }
    return { shared: resets ? soleMeterFor(null) : before.shared, own };
};

/**
 * Pass 1 — the only place that knows about document order. Emits measure-RELATIVE
 * onsets: absolute ticks depend on padding, padding depends on the signature, and
 * the signature is exactly what meter reconciliation wants to change.
 */
const scanPart = (part: Elem, ctx: PartContext): RawMeasure[] => {
    const raws: RawMeasure[] = [];
    let divisions = 1;
    let offsetDivisions: number | null = divisions;
    let currentSig = { num: 4, den: 4 };
    let meters: StaffMeters = { shared: null, own: new Map() };
    let runningNumber: number | null = null;
    /** Spans the whole part — phrasing runs across barlines. */
    const slurSlots: SlurSlot[] = [];
    const unvoicedByStaff = new Map<number, ScorePosition[]>();

    const measureElems = childElements(part, 'measure');
    for (let index = 0; index < measureElems.length; index++) {
        const measure = measureElems[index];
        if (!measure) {
            continue;
        }
        const events: RawEvent[] = [];
        const noteWarnings: RawMeasure['noteWarnings'] = [];
        const repeat: MeasureRepeatMarks = { ...NO_REPEAT_MARKS };
        let cursor = 0;
        let maxCursor = 0;
        let lastNoteStart = 0;
        let slot: SlurSlot | null = null;
        const orphanChordTones: SlurTone[] = [];
        const voiceEnds = new Map<string, number>();
        const staffEnds = new Map<number, number>();
        let unnamedForwardEnd = 0;
        const extendVoice = (voice: string, end: number): void => {
            voiceEnds.set(voice, Math.max(voiceEnds.get(voice) ?? 0, end));
        };
        const extendStaff = (staff: number, end: number): void => {
            staffEnds.set(staff, Math.max(staffEnds.get(staff) ?? 0, end));
        };

        for (const child of childElements(measure)) {
            switch (child.nodeName) {
                case 'attributes': {
                    const declaredDivisions = childInt(child, 'divisions');
                    if (declaredDivisions && declaredDivisions > 0) {
                        divisions = declaredDivisions;
                    }
                    const declarations = childElements(child, 'divisions');
                    if (declarations.length > 0) {
                        offsetDivisions = exactDivisions(declarations);
                    }
                    const times = childElements(child, 'time');
                    const event = times[0] ? readTime(times[0], cursor) : null;
                    if (event) {
                        currentSig = { num: event.num, den: event.den };
                        events.push(event);
                    }
                    meters = declareMeters(meters, times, cursor);
                    const key = firstChild(child, 'key');
                    if (key) {
                        const fifths = childInt(key, 'fifths');
                        if (fifths !== null && fifths >= -7 && fifths <= 7) {
                            events.push({ k: 'key', rel: cursor, fifths });
                        }
                    }
                    for (const clefEl of childElements(child, 'clef')) {
                        const signRaw = (childText(clefEl, 'sign') ?? '').toUpperCase();
                        if (signRaw !== 'G' && signRaw !== 'F' && signRaw !== 'C') {
                            continue;
                        }
                        const numberAttr = clefEl.getAttribute('number');
                        const staffNum = numberAttr ? Number.parseInt(numberAttr, 10) : 1;
                        const staff: 0 | 1 = staffNum >= 2 ? 1 : 0;
                        const line = childInt(clefEl, 'line') ?? (signRaw === 'F' ? 4 : signRaw === 'C' ? 3 : 2);
                        events.push({ k: 'clef', rel: cursor, staff, sign: signRaw, line });
                    }
                    break;
                }
                case 'direction': {
                    const sound = firstChild(child, 'sound');
                    // <sound tempo> is quarter-BPM by definition — prefer it; a printed
                    // metronome mark is per BEAT UNIT and converts.
                    let qbpm: number | null = null;
                    let tempoSrc: 'sound' | 'metronome' = 'sound';
                    const tempoAttr = sound?.getAttribute('tempo');
                    if (tempoAttr) {
                        const parsed = Number.parseFloat(tempoAttr);
                        if (Number.isFinite(parsed) && parsed > 0) {
                            qbpm = Math.round(parsed);
                        }
                    }
                    if (qbpm === null) {
                        const tied = tiedMetronomeBpm(child);
                        if (tied !== null) {
                            qbpm = tied;
                            tempoSrc = 'metronome';
                        } else {
                            const metronome = child.getElementsByTagName('metronome').item(0) as Elem | null;
                            const perMinute = metronome ? childText(metronome, 'per-minute') : null;
                            const parsed = perMinute ? Number.parseFloat(perMinute) : NaN;
                            if (Number.isFinite(parsed) && parsed > 0) {
                                qbpm = Math.round(parsed * beatUnitToQuarters(metronome));
                                tempoSrc = 'metronome';
                            }
                        }
                    }
                    if (qbpm !== null) {
                        const offsetTicks = directionTempoOffsetTicks(child, offsetDivisions);
                        events.push({ k: 'tempo', rel: cursor, offsetTicks, qbpm, src: tempoSrc });
                    }

                    const wordsForTempo = child.getElementsByTagName('words').item(0) as Elem | null;
                    const wordText = wordsForTempo ? (wordsForTempo.textContent ?? '') : '';
                    if (wordText) {
                        if (RITARDANDO_RE.test(wordText)) {
                            events.push({ k: 'gradual', rel: cursor, kind: 'rit' });
                        } else if (ACCELERANDO_RE.test(wordText)) {
                            events.push({ k: 'gradual', rel: cursor, kind: 'accel' });
                        } else if (A_TEMPO_RE.test(wordText)) {
                            events.push({ k: 'gradual', rel: cursor, kind: 'atempo' });
                        } else if (qbpm === null) {
                            const worded = tempoFromWords(wordText);
                            if (worded !== null) {
                                events.push({ k: 'tempo', rel: cursor, qbpm: worded, src: 'word' });
                            }
                        }
                    }

                    const staff = directionStaff(child);
                    const wedgeEl = child.getElementsByTagName('wedge').item(0) as Elem | null;
                    if (wedgeEl) {
                        const type = (wedgeEl.getAttribute('type') ?? '').toLowerCase();
                        const numAttr = Number.parseInt(wedgeEl.getAttribute('number') ?? '1', 10);
                        const num = Number.isFinite(numAttr) ? numAttr : 1;
                        if (type === 'crescendo' || type === 'diminuendo' || type === 'stop') {
                            events.push({ k: 'wedge', rel: cursor, staff, dir: type, num });
                        }
                    } else {
                        const wordsEl = child.getElementsByTagName('words').item(0) as Elem | null;
                        const text = wordsEl ? (wordsEl.textContent ?? '') : '';
                        const hairpin = TEXT_HAIRPIN_RE.exec(text);
                        if (hairpin) {
                            events.push({
                                k: 'wedge',
                                rel: cursor,
                                staff,
                                dir: /^cresc/i.test(hairpin[1] ?? '') ? 'crescendo' : 'diminuendo',
                                num: 1,
                            });
                        }
                    }

                    const dynamics = child.getElementsByTagName('dynamics').item(0) as Elem | null;
                    if (dynamics) {
                        for (const mark of childElements(dynamics)) {
                            const level = DYNAMIC_LEVELS[mark.nodeName];
                            if (level !== undefined) {
                                events.push({ k: 'dyn', rel: cursor, staff, v: level });
                                break;
                            }
                            if (ACCENT_DYNAMICS.has(mark.nodeName)) {
                                events.push({
                                    k: 'accentDyn',
                                    rel: cursor,
                                    staff,
                                    toPiano: mark.nodeName === 'fp' || mark.nodeName === 'sfp',
                                });
                                break;
                            }
                        }
                    } else {
                        // <sound dynamics> is a percentage of a standard forte.
                        const soundDynamics = sound?.getAttribute('dynamics');
                        const pct = soundDynamics ? Number.parseFloat(soundDynamics) : NaN;
                        if (Number.isFinite(pct) && pct > 0) {
                            events.push({
                                k: 'dyn',
                                rel: cursor,
                                staff,
                                v: roundVelocity(clampVelocity((pct / 100) * 0.82)),
                            });
                        }
                    }
                    break;
                }
                case 'sound': {
                    const qbpm = standaloneSoundTempo(child);
                    if (qbpm !== null) {
                        events.push({ k: 'tempo', rel: cursor, qbpm, src: 'sound' });
                    }
                    break;
                }
                case 'backup': {
                    const dur = childInt(child, 'duration') ?? 0;
                    cursor = Math.max(0, cursor - ticksOf(dur, divisions));
                    break;
                }
                case 'forward': {
                    const dur = childInt(child, 'duration') ?? 0;
                    cursor += ticksOf(dur, divisions);
                    const voice = childText(child, 'voice');
                    if (voice) {
                        extendVoice(voice, cursor);
                    } else {
                        unnamedForwardEnd = Math.max(unnamedForwardEnd, cursor);
                    }
                    const staff = childInt(child, 'staff');
                    if (staff !== null) {
                        extendStaff(staff, cursor);
                    }
                    maxCursor = Math.max(maxCursor, cursor);
                    break;
                }
                case 'barline': {
                    const repeatEl = firstChild(child, 'repeat');
                    if (repeatEl) {
                        ctx.warnings.add('repeats_ignored');
                        const direction = (repeatEl.getAttribute('direction') ?? '').toLowerCase();
                        if (direction === 'forward') {
                            repeat.repeatForward = true;
                        } else if (direction === 'backward') {
                            repeat.repeatBackward = true;
                            if (repeatEl.hasAttribute('times') && repeat.repeatTimes !== null) {
                                repeat.repeatTimes = parseRepeatTimes(repeatEl.getAttribute('times') ?? '');
                            }
                        }
                    }
                    const endingEl = firstChild(child, 'ending');
                    if (endingEl) {
                        const type = (endingEl.getAttribute('type') ?? '').toLowerCase();
                        if (type === 'start') {
                            const passes = passNumbers(endingEl.getAttribute('number'));
                            repeat.endingStart = passes.length > 0 ? passes : [1];
                        } else if (type === 'stop' || type === 'discontinue') {
                            // "discontinue" is an open-ended bracket; for playback
                            // purposes it ends here just the same.
                            repeat.endingStop = true;
                        }
                    }
                    break;
                }
                case 'note': {
                    const isCue = firstChild(child, 'cue') !== null;
                    if (firstChild(child, 'grace')) {
                        if (!isCue) {
                            const gracePitch = firstChild(child, 'pitch');
                            const graceMidi = gracePitch ? midiFromPitch(gracePitch) : null;
                            if (graceMidi !== null) {
                                events.push({
                                    k: 'grace',
                                    rel: cursor,
                                    midi: graceMidi,
                                    staff: childInt(child, 'staff') ?? 1,
                                    voice: childText(child, 'voice') ?? '1',
                                });
                            }
                        }
                        break;
                    }
                    const isChord = firstChild(child, 'chord') !== null;
                    const durTicks = ticksOf(childInt(child, 'duration') ?? 0, divisions);
                    const start = isChord ? lastNoteStart : cursor;
                    const restEl = firstChild(child, 'rest');
                    const isRest = restEl !== null || isCue;
                    const namedVoice = childText(child, 'voice');
                    const voice = namedVoice ?? '1';
                    extendVoice(voice, start + durTicks);

                    const noteStaff = childInt(child, 'staff') ?? 1;
                    extendStaff(noteStaff, start + durTicks);
                    if (!isChord) {
                        slot = {
                            order: slurSlots.length,
                            measure: index,
                            rel: start,
                            staff: noteStaff,
                            voice: namedVoice || null,
                            slurs: isCue ? [] : slurMarksOf(child),
                            tones: [],
                        };
                        slurSlots.push(slot);
                    }

                    if (!isRest) {
                        if (!namedVoice) {
                            const positions = unvoicedByStaff.get(noteStaff) ?? [];
                            positions.push({ measure: index, rel: start });
                            unvoicedByStaff.set(noteStaff, positions);
                        }
                        const arts: ArtSet = { gate: GATE_DEFAULT, boost: 0 };
                        (slot?.tones ?? orphanChordTones).push({ marks: markNames(child, 'articulations'), arts });
                        const pitch = firstChild(child, 'pitch');
                        const midi = pitch ? midiFromPitch(pitch) : null;
                        if (midi !== null && durTicks > 0) {
                            if (isUncertainTimedNote(child)) {
                                ctx.warnings.add('uncertain_timed_note');
                                noteWarnings.push({ code: 'uncertain_timed_note', rel: start });
                            }
                            events.push({
                                k: 'note',
                                rel: start,
                                dur: durTicks,
                                midi,
                                staff: noteStaff,
                                voice,
                                chord: isChord,
                                tieStart: tiePasses(child, 'start'),
                                tieStop: tiePasses(child, 'stop'),
                                tieLimited: childElements(child, 'tie').some((tie) => tie.hasAttribute('time-only')),
                                arts,
                                fermata: child.getElementsByTagName('fermata').length > 0,
                            });
                        } else if (midi !== null) {
                            ctx.warnings.add('missing_duration');
                        } else if (pitch !== null) {
                            ctx.warnings.add('dropped_pitch');
                            noteWarnings.push({ code: 'dropped_pitch', rel: start });
                        }
                    } else if (
                        restEl !== null &&
                        !isCue &&
                        !isChord &&
                        durTicks > 0 &&
                        hasValidDuration(child) &&
                        hasVisibleRestFermata(child, restEl)
                    ) {
                        events.push({ k: 'restFermata', rel: start, dur: durTicks });
                    }
                    if (!isChord) {
                        lastNoteStart = start;
                        cursor += durTicks;
                        maxCursor = Math.max(maxCursor, cursor);
                    }
                    break;
                }
                default:
                    break;
            }
        }

        articulate(orphanChordTones, false);

        const numberAttr = measure.getAttribute('number');
        const parsedNumber = numberAttr ? Number.parseInt(numberAttr, 10) : NaN;
        const displayNumber: number = Number.isFinite(parsedNumber) ? parsedNumber : (runningNumber ?? 0) + 1;
        runningNumber = displayNumber;

        raws.push({
            index,
            n: displayNumber,
            isPickup: measure.getAttribute('implicit') === 'yes' || displayNumber === 0,
            contentTicks: maxCursor,
            sig: { ...currentSig },
            meters,
            voiceEnds,
            staffEnds,
            unnamedForwardEnd,
            events,
            noteWarnings,
            repeat,
        });
    }

    resolveSlurs(slurSlots, unvoicedByStaff);
    return raws;
};

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * Ratios a time-signature misread actually produces (9/8 read as 6/8, 4/4 as
 * 2/4, …). A disagreement that is not one of these is far likelier to be
 * damaged bars than a wrong signature, so we refuse to act on it.
 */
const METER_RATIOS: ReadonlyArray<readonly [number, number]> = [
    [3, 2],
    [2, 3],
    [2, 1],
    [1, 2],
    [4, 3],
    [3, 4],
];

const MAX_METER_NUM = 32;
const OPENING_METER_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32]);
const CORRECTION_DENOMINATORS = new Set([1, 2, 4, 8, 16]);

const isUsableMeter = (ev: TimeEvent): boolean =>
    ev.rel === 0 && ev.exact && ev.num > 0 && ev.num <= MAX_METER_NUM && OPENING_METER_DENOMINATORS.has(ev.den);

const opensWithUsableMeter = (raw: RawMeasure | undefined): boolean =>
    raw?.events.some((ev) => ev.k === 'time' && isUsableMeter(ev)) ?? false;

/** Apply a ratio to a signature, preferring to move the numerator. */
const resignature = (
    sig: { num: number; den: number },
    rn: number,
    rd: number,
): { num: number; den: number } | null => {
    if ((sig.num * rn) % rd === 0) {
        const num = (sig.num * rn) / rd;
        if (num > 0 && num <= MAX_METER_NUM) {
            return { num, den: sig.den };
        }
    }
    if ((sig.den * rd) % rn === 0) {
        const den = (sig.den * rd) / rn;
        if (CORRECTION_DENOMINATORS.has(den)) {
            return { num: sig.num, den };
        }
    }
    return null;
};

/** Effective signature for a contiguous run of measures sharing one declared one. */
interface MeterVerdict {
    /** Inclusive positions into the RawMeasure array. */
    from: number;
    to: number;
    sig: { num: number; den: number };
    corrected: boolean;
    suspect: boolean;
}

const MIN_METER_VOTES = 8;
/** A correct signature is rarely exceeded by a quarter of its own bars. */
const MIN_OVER_SHARE = 0.25;
/** The over-length bars must cluster, not scatter. */
const MIN_OVER_MODAL_COUNT = 6;
const MIN_UNDER_SHARE = 0.75;
const MIN_UNDER_MODAL_SHARE = 0.6;

const modalLength = (values: readonly number[]): { modal: number; count: number } => {
    const counts = new Map<number, number>();
    for (const v of values) {
        counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let modal = 0;
    let count = 0;
    for (const [len, c] of counts) {
        if (c > count || (c === count && len < modal)) {
            count = c;
            modal = len;
        }
    }
    return { modal, count };
};

const staffAgrees = (raw: RawMeasure, spanHasMultiStaff: boolean): boolean => {
    if (raw.staffEnds.size === 0 || (raw.staffEnds.size === 1 && spanHasMultiStaff)) {
        return false;
    }
    for (const end of raw.staffEnds.values()) {
        if (end !== raw.contentTicks) {
            return false;
        }
    }
    return true;
};

const judgeUnderLength = (
    voters: readonly RawMeasure[],
    spanHasMultiStaff: boolean,
    expected: number,
    exact: number,
    declared: { num: number; den: number },
): boolean => {
    const n = voters.length;
    const underVotes: number[] = [];
    for (const raw of voters) {
        if (raw.contentTicks < expected && staffAgrees(raw, spanHasMultiStaff)) {
            underVotes.push(raw.contentTicks);
        }
    }
    if (underVotes.length / n < MIN_UNDER_SHARE) {
        return false;
    }
    const { modal, count: modalCount } = modalLength(underVotes);
    if (modalCount < MIN_OVER_MODAL_COUNT || modalCount / n < MIN_UNDER_MODAL_SHARE || exact >= modalCount) {
        return false;
    }
    const g = gcd(modal, expected);
    const rn = modal / g;
    const rd = expected / g;
    const known = METER_RATIOS.some(([a, b]) => a < b && a === rn && b === rd);
    return known && resignature(declared, rn, rd) !== null;
};

/**
 * Decide what signature a span of measures is really in.
 *
 * The discriminator is deliberately NOT "the modal bar length disagrees with the
 * signature". Measured on Schubert D. 780 No. 2 — printed 9/8, read by Audiveris
 * as 6/8 — the span's 94 bars split 49 longer than the declared 1440 ticks, 35
 * at exactly 1440, 9 shorter, with only 18 at the true 2160. The mode is
 * therefore the WRONG length, because OMR under-reads far more bars than it
 * over-reads; a modal test would leave that movement broken.
 *
 * What is distinctive is the over-length population. Dropping notes shortens a
 * bar, so a genuinely correct signature is seldom exceeded; a wrong one is
 * exceeded constantly, and those excesses cluster at the true bar length.
 */
const judgeSpan = (raws: readonly RawMeasure[], from: number, to: number, warnings: Set<string>): MeterVerdict => {
    const declared = raws[from]?.sig ?? { num: 4, den: 4 };
    const fallback: MeterVerdict = { from, to, sig: declared, corrected: false, suspect: false };
    const expected = barTicksOf(declared);

    // Pickups are legitimately short, and so is the final bar of a part.
    const voters: RawMeasure[] = [];
    let spanHasMultiStaff = false;
    for (let i = from; i <= to; i++) {
        const raw = raws[i];
        if (!raw) {
            continue;
        }
        if (raw.staffEnds.size >= 2) {
            spanHasMultiStaff = true;
        }
        if (raw.isPickup || raw.contentTicks <= 0 || i === raws.length - 1) {
            continue;
        }
        voters.push(raw);
    }
    const n = voters.length;
    if (n < MIN_METER_VOTES) {
        return fallback;
    }

    const over = voters.filter((raw) => raw.contentTicks > expected).map((raw) => raw.contentTicks);
    const exact = voters.filter((raw) => raw.contentTicks === expected).length;
    if (over.length / n < MIN_OVER_SHARE || over.length <= exact) {
        if (judgeUnderLength(voters, spanHasMultiStaff, expected, exact, declared)) {
            warnings.add('meter_suspect');
            return { ...fallback, suspect: true };
        }
        return fallback;
    }

    // Modal length among the over-length bars — the candidate true bar length.
    const { modal, count: modalCount } = modalLength(over);

    const g = gcd(modal, expected);
    const rn = modal / g;
    const rd = expected / g;
    const known = METER_RATIOS.some(([a, b]) => a === rn && b === rd);
    const corrected = modalCount >= MIN_OVER_MODAL_COUNT && known ? resignature(declared, rn, rd) : null;

    if (!corrected) {
        // Noticed and did not act — worth far more to the reader than silence.
        warnings.add('meter_suspect');
        return { ...fallback, suspect: true };
    }
    warnings.add('meter_corrected');
    return { from, to, sig: corrected, corrected: true, suspect: false };
};

/**
 * Split a part into contiguous runs sharing a declared signature and judge each.
 * Correction only ever changes a bar's LENGTH, never the bar count — that is
 * what keeps buildScoreData's positional measure↔geometry zip valid.
 */
const reconcileMeter = (raws: readonly RawMeasure[], warnings: Set<string>): MeterVerdict[] => {
    const verdicts: MeterVerdict[] = [];
    if (raws.length === 0) {
        return verdicts;
    }
    let from = 0;
    for (let i = 1; i <= raws.length; i++) {
        const prev = raws[i - 1]?.sig;
        const cur = raws[i]?.sig;
        if (prev && cur && cur.num === prev.num && cur.den === prev.den) {
            continue;
        }
        verdicts.push(judgeSpan(raws, from, i - 1, warnings));
        from = i;
    }
    return verdicts;
};

/** Per-measure effective signature, expanded from the span verdicts. */
const effectiveSigs = (raws: readonly RawMeasure[], verdicts: readonly MeterVerdict[]) => {
    const sigs = raws.map((raw) => raw.sig);
    for (const verdict of verdicts) {
        for (let i = verdict.from; i <= verdict.to; i++) {
            sigs[i] = verdict.sig;
        }
    }
    return sigs;
};

/** Where a measure sits once padding is settled. */
interface MeasurePlacement {
    tick: number;
    dTicks: number;
    /** Ticks inserted after the real content — open ties stretch across it. */
    pad: number;
}

/**
 * Pad and lay out measures. Pure with respect to notes, so absolute ticks are
 * known before velocities are resolved — which is what lets dynamics be looked
 * up by musical position instead of by document order.
 */
const placeMeasures = (
    raws: readonly RawMeasure[],
    sigs: ReadonlyArray<{ num: number; den: number }>,
    fills: readonly BarFill[],
    ctx: PartContext,
): MeasurePlacement[] => {
    const out: MeasurePlacement[] = [];
    const underfull = underfullBars(fills);
    let measureStart = ctx.tickOffset;

    for (let pos = 0; pos < raws.length; pos++) {
        const raw = raws[pos];
        if (!raw) {
            continue;
        }
        const sig = sigs[pos] ?? raw.sig;
        if (ctx.timeline) {
            const slot = ctx.timeline[raw.index];
            if (slot) {
                measureStart = slot.tick;
            }
        }
        const expected = barTicksOf(sig);
        // Pickups stay content-length (MusicXML implicit / measure 0); other bars
        // snap underfull content up to the active signature so later ticks don't skew.
        const contentLen = raw.contentTicks;
        let length = contentLen;
        let pad = 0;
        if (ctx.timeline) {
            length = ctx.timeline[raw.index]?.dTicks ?? length;
            // Lead timeline may be longer after underfull padding — extend open
            // ties so secondary-part cross-bar ties still sound past the pad.
            if (length > contentLen) {
                pad = length - contentLen;
            }
        } else if (length <= 0) {
            length = expected;
        } else if (underfull.has(pos)) {
            pad = expected - length;
            ctx.warnings.add('measure_underfull');
            length = expected;
        } else if (!raw.isPickup && length > expected) {
            ctx.warnings.add('measure_overfull');
            // Keep content length so note onsets stay consistent with the timeline.
        }

        out.push({ tick: measureStart, dTicks: length, pad });
        measureStart += length;
    }
    return out;
};

const MAX_OVERRUN_BRIDGE_TICKS = 480;

const endOf = (note: NoteEvent): number => note.rel + note.dur;

const notesIn = (raw: RawMeasure): NoteEvent[] => raw.events.filter((ev) => ev.k === 'note');

const printsRepeat = ({ repeat }: RawMeasure): boolean =>
    repeat.repeatForward || repeat.repeatBackward || repeat.endingStart !== null || repeat.endingStop;

const oneVoiceSoundsFrom = (raw: RawMeasure, from: number): boolean => {
    const reached = new Map<string, number>();
    for (const note of notesIn(raw).sort((a, b) => a.rel - b.rel)) {
        const end = reached.get(note.voice) ?? from;
        if (note.rel <= end) {
            reached.set(note.voice, Math.max(end, endOf(note)));
        }
    }
    return [...reached.values()].some((end) => end >= raw.contentTicks);
};

/** The bar length of each staff with notes in this bar. */
const metersSounding = (raw: RawMeasure): Array<number | null> =>
    notesIn(raw).map(({ staff }) => {
        const own = raw.meters.own.get(staff);
        return own === undefined ? raw.meters.shared : own;
    });

/**
 * The lead part's tie starts that end at their bar's nominal barline while
 * another voice delays the next downbeat, each with the ticks of that delay.
 * Anything ambiguous is left out, and its tie then adds only written lengths.
 */
const findOverrunBridges = (lead: PartResult, secondaries: readonly PartResult[]): Map<NoteEvent, number> => {
    const bridges = new Map<NoteEvent, number>();
    const parts = [lead, ...secondaries];
    if (parts.some(({ raws }) => raws.some(printsRepeat))) {
        return bridges;
    }
    const { raws } = lead;
    const tickOf = (part: PartResult, pos: number): number => part.measures[pos]?.tick ?? 0;

    /** Whether another note of the pitch is played or written at any point of the longer tie. */
    const pitchRecurs = (start: NoteEvent, stop: NoteEvent, pos: number): boolean => {
        const from = tickOf(lead, pos) + start.rel;
        const to = tickOf(lead, pos + 1) + endOf(stop);
        const overlaps = (tick: number, length: number): boolean => tick < to && tick + length > from;
        const played = parts.flatMap(({ notes }) => notes.filter((n) => n.p === start.midi && overlaps(n.t, n.d)));
        const writtenBeside = (part: PartResult): boolean =>
            part.raws.some((raw, at) =>
                notesIn(raw).some(
                    (note) =>
                        note.midi === start.midi &&
                        note !== start &&
                        note !== stop &&
                        overlaps(tickOf(part, at) + note.rel, note.dur),
                ),
            );
        // The tied note itself is the one that is always played.
        return played.length > 1 || parts.some(writtenBeside);
    };
    const hasRivalStop = (stop: NoteEvent, pos: number): boolean =>
        parts.some((part) =>
            part.raws[pos]?.events.some(
                (ev) => ev.k === 'note' && ev.midi === stop.midi && part.unmatchedStops.has(ev),
            ),
        );

    for (const { from, to, sig, corrected, suspect } of lead.meterVerdicts) {
        const expected = barTicksOf(sig);
        for (let pos = from; pos <= to && !corrected && !suspect; pos++) {
            const raw = raws[pos];
            const next = raws[pos + 1];
            if (!raw || !next || raw.isPickup || next.isPickup) {
                continue;
            }
            const overrun = raw.contentTicks - expected;
            if (overrun <= TIE_SLACK_TICKS || overrun > MAX_OVERRUN_BRIDGE_TICKS) {
                continue;
            }
            if (metersSounding(raw).some((ticks) => ticks !== expected) || metersSounding(next).includes(null)) {
                continue;
            }
            for (const start of notesIn(raw)) {
                const stop = notesIn(next).find(
                    (note) =>
                        note.rel === 0 &&
                        note.midi === start.midi &&
                        note.staff === start.staff &&
                        note.voice === start.voice &&
                        note.tieStop === true &&
                        note.tieStart === false,
                );
                if (!stop || start.tieStart !== true || start.tieStop !== false || endOf(start) !== expected) {
                    continue;
                }
                const ownVoiceIsDone = raw.voiceEnds.get(start.voice) === expected && raw.unnamedForwardEnd <= expected;
                const graceIntervenes =
                    raw.events.some((ev) => ev.k === 'grace' && ev.voice === start.voice && ev.rel >= expected) ||
                    next.events.some((ev) => ev.k === 'grace' && ev.voice === start.voice && ev.rel === 0);
                if (
                    !start.tieLimited &&
                    !stop.tieLimited &&
                    ownVoiceIsDone &&
                    !graceIntervenes &&
                    oneVoiceSoundsFrom(raw, expected) &&
                    !pitchRecurs(start, stop, pos) &&
                    !hasRivalStop(stop, pos + 1)
                ) {
                    bridges.set(start, overrun);
                }
            }
        }
    }
    return bridges;
};

/**
 * A staff's dynamic shape over time: `points` hold until the next one.
 * (`ramps` are filled in by hairpin interpolation.)
 */
interface DynamicCurve {
    points: Array<{ tick: number; v: number }>;
    ramps: Array<{ from: number; to: number; vFrom: number; vTo: number }>;
}

const velocityAt = (curve: DynamicCurve | undefined, tick: number): number | undefined => {
    if (!curve) {
        return undefined;
    }
    for (const ramp of curve.ramps) {
        if (tick > ramp.from && tick < ramp.to && ramp.to > ramp.from) {
            const t = (tick - ramp.from) / (ramp.to - ramp.from);
            return roundVelocity(clampVelocity(ramp.vFrom + t * (ramp.vTo - ramp.vFrom)));
        }
    }
    let value: number | undefined;
    for (const point of curve.points) {
        if (point.tick > tick) {
            break;
        }
        value = point.v;
    }
    return value;
};

interface DynamicMark {
    tick: number;
    staff: EventStaff;
    /** Sustained level, or undefined for a bare sf-family accent. */
    v?: number;
    accent: boolean;
    wedge?: { dir: 'crescendo' | 'diminuendo' | 'stop'; num: number };
}

/** Value of the step-wise part of a curve at a tick — ramps not consulted. */
const pointValueAt = (points: ReadonlyArray<{ tick: number; v: number }>, tick: number): number | undefined => {
    let value: number | undefined;
    for (const point of points) {
        if (point.tick > tick) {
            break;
        }
        value = point.v;
    }
    return value;
};

/**
 * Turn one staff's wedge starts/stops into interpolated ramps.
 *
 * Ramps are linear in velocity. The engine already applies a v^1.6 gain curve,
 * so linear-in-v is perceptually convex — slow to bloom, then rushing — which is
 * how a crescendo actually feels. A second curve here would double-count it.
 */
const buildRamps = (
    curve: DynamicCurve,
    wedges: ReadonlyArray<{ tick: number; dir: 'crescendo' | 'diminuendo' | 'stop'; num: number }>,
    endTick: number,
    barTicksAt: (tick: number) => number,
): void => {
    const open = new Map<number, { tick: number; dir: 'crescendo' | 'diminuendo' }>();
    const spans: Array<{ from: number; to: number; dir: 'crescendo' | 'diminuendo' }> = [];

    for (const wedge of wedges) {
        const existing = open.get(wedge.num);
        if (existing && wedge.tick > existing.tick) {
            // A stop closes it; a fresh start on the same number implicitly does too.
            spans.push({ from: existing.tick, to: wedge.tick, dir: existing.dir });
            open.delete(wedge.num);
        }
        if (wedge.dir !== 'stop') {
            open.set(wedge.num, { tick: wedge.tick, dir: wedge.dir });
        }
    }
    for (const [, remaining] of open) {
        // Never engraved an end — a text "cresc." never has one. The next printed
        // dynamic finishes it, which is exactly what "p cresc. ——— f" means; only
        // when nothing follows does it fall back to a plain musical length.
        const arrival = curve.points.find((p) => p.tick > remaining.tick);
        const limit = remaining.tick + UNCLOSED_HAIRPIN_BARS * barTicksAt(remaining.tick);
        const to = Math.min(endTick, limit, arrival?.tick ?? Number.POSITIVE_INFINITY);
        if (to > remaining.tick) {
            spans.push({ from: remaining.tick, to, dir: remaining.dir });
        }
    }
    spans.sort((a, b) => a.from - b.from);

    for (const span of spans) {
        const vFrom = pointValueAt(curve.points, span.from) ?? DEFAULT_VELOCITY;
        const slack = Math.max(1, Math.floor(barTicksAt(span.to) / 2));

        // The classic "p [<<<] f" engraves the f at, or just past, the wedge end.
        const target: { tick: number; v: number } | undefined = curve.points.find(
            (p) => p.tick >= span.to && p.tick <= span.to + slack,
        );
        let rampEnd = span.to;
        let vTo: number;
        if (target) {
            // Run the ramp all the way into the printed dynamic, or the value
            // would snap back to vFrom in the gap between them.
            rampEnd = Math.max(span.to, target.tick);
            vTo = target.v;
        } else {
            const grown = vFrom * (span.dir === 'crescendo' ? HAIRPIN_GROWTH : HAIRPIN_DECAY);
            vTo = roundVelocity(
                span.dir === 'crescendo' ? clampVelocity(grown) : Math.max(HAIRPIN_FLOOR, clampVelocity(grown)),
            );
            // Materialise the arrival, so the very next note holds it instead of
            // snapping back to where the hairpin started.
            curve.points.push({ tick: span.to, v: vTo });
            curve.points.sort((a, b) => a.tick - b.tick);
        }
        if (rampEnd <= span.from) {
            continue;
        }

        // A dynamic printed inside the hairpin is a waypoint: lerp to it, then on.
        const waypoints = curve.points.filter((p) => p.tick > span.from && p.tick < rampEnd);
        let cursorTick = span.from;
        let cursorV = vFrom;
        for (const point of waypoints) {
            curve.ramps.push({ from: cursorTick, to: point.tick, vFrom: cursorV, vTo: point.v });
            cursorTick = point.tick;
            cursorV = point.v;
        }
        curve.ramps.push({ from: cursorTick, to: rampEnd, vFrom: cursorV, vTo });
    }
    curve.ramps.sort((a, b) => a.from - b.from);
};

interface DynamicsResolution {
    curves: Map<number, DynamicCurve>;
    /** `${staff}:${onsetTick}` for attacks a sf-family mark punches. */
    accents: Set<string>;
}

/**
 * The largest gap still unambiguously ONE gesture. Cross-staff marks are
 * engraved on the same beat but land on different voices, so OMR quantization
 * can offset them by a sixteenth. Not a full beat: in 2/4, a right-hand f on
 * beat 1 and a left-hand p on beat 2 is a real two-gesture reading.
 */
const momentWindow = (sig: { num: number; den: number }): number =>
    Math.max(60, Math.min(240, Math.floor(barTicksOf(sig) / 4)));

/**
 * Resolve printed dynamics into a per-staff curve.
 *
 * The hard part is not the lookup, it is deciding whether a mark belongs to one
 * hand or to the texture. Scoping strictly per staff would leave the left hand
 * silent-dynamics whenever Audiveris attributes everything to staff 1 — worse
 * than the bug being fixed. Deciding per event flaps: a bar with two marks goes
 * independent, the next bar's single mark broadcasts and clobbers what was just
 * established.
 *
 * So classify the PART once — a writer either distinguishes the hands or does
 * not — and, when it does, make independence sticky.
 */
const resolveDynamics = (
    raws: readonly RawMeasure[],
    placements: readonly MeasurePlacement[],
    sigs: ReadonlyArray<{ num: number; den: number }>,
    staffCount: number,
    warnings: Set<string>,
): DynamicsResolution => {
    const staves = Array.from({ length: Math.max(1, staffCount) }, (_, i) => i + 1);
    const curves = new Map<number, DynamicCurve>(staves.map((s) => [s, { points: [], ramps: [] }]));
    const accents = new Set<string>();

    const marks: Array<DynamicMark & { pos: number }> = [];
    const onsets = new Map<number, number[]>();
    for (let pos = 0; pos < raws.length; pos++) {
        const raw = raws[pos];
        const place = placements[pos];
        if (!raw || !place) {
            continue;
        }
        for (const ev of raw.events) {
            if (ev.k === 'dyn') {
                marks.push({ tick: place.tick + ev.rel, staff: ev.staff, v: ev.v, accent: false, pos });
            } else if (ev.k === 'accentDyn') {
                marks.push({
                    tick: place.tick + ev.rel,
                    staff: ev.staff,
                    ...(ev.toPiano ? { v: DYNAMIC_LEVELS['p'] } : {}),
                    accent: true,
                    pos,
                });
            } else if (ev.k === 'wedge') {
                marks.push({
                    tick: place.tick + ev.rel,
                    staff: ev.staff,
                    accent: false,
                    wedge: { dir: ev.dir, num: ev.num },
                    pos,
                });
            } else if (ev.k === 'note') {
                const list = onsets.get(ev.staff) ?? [];
                list.push(place.tick + ev.rel);
                onsets.set(ev.staff, list);
            }
        }
    }
    if (marks.length === 0) {
        return { curves, accents };
    }
    marks.sort((a, b) => a.tick - b.tick);
    for (const list of onsets.values()) {
        list.sort((a, b) => a - b);
    }

    // Tier 1 — does this writer distinguish the hands at all?
    const attributed = new Set<number>();
    for (const mark of marks) {
        if (mark.staff !== null) {
            attributed.add(mark.staff);
        }
    }
    const perStaff = attributed.size >= 2;
    if (!perStaff && staffCount >= 2 && marks.length >= 4) {
        // "All null" and "all on staff 1" are indistinguishable from a score with
        // one dynamic line, so broadcasting is the only safe reading — but say so.
        warnings.add('dynamics_not_staff_split');
    }

    /** Earliest attack at or just after a mark, so an accent lands on a real chord. */
    const attackAt = (staff: number, tick: number, window: number): number | null => {
        const list = onsets.get(staff);
        if (!list) {
            return null;
        }
        let lo = 0;
        let hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if ((list[mid] ?? 0) < tick) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        const found = list[lo];
        return found !== undefined && found - tick <= window ? found : null;
    };

    const wedges = new Map<number, Array<{ tick: number; dir: 'crescendo' | 'diminuendo' | 'stop'; num: number }>>(
        staves.map((s) => [s, []]),
    );

    const applyTo = (staff: number, mark: DynamicMark, window: number): void => {
        if (mark.v !== undefined) {
            curves.get(staff)?.points.push({ tick: mark.tick, v: mark.v });
        }
        if (mark.accent) {
            const onset = attackAt(staff, mark.tick, window);
            if (onset !== null) {
                accents.add(`${staff}:${onset}`);
            }
        }
        if (mark.wedge) {
            wedges.get(staff)?.push({ tick: mark.tick, dir: mark.wedge.dir, num: mark.wedge.num });
        }
    };

    /** Staves that have been given a dynamic of their own, and keep it. */
    const independent = new Set<number>();

    for (let i = 0; i < marks.length;) {
        const first = marks[i];
        if (!first) {
            break;
        }
        const window = momentWindow(sigs[first.pos] ?? raws[first.pos]?.sig ?? { num: 4, den: 4 });
        let j = i;
        while (j < marks.length && (marks[j]?.tick ?? 0) - first.tick <= window) {
            j += 1;
        }
        const moment = marks.slice(i, j);
        i = j;

        if (!perStaff) {
            for (const mark of moment) {
                for (const staff of staves) {
                    applyTo(staff, mark, window);
                }
            }
            continue;
        }

        const momentStaves = new Set(moment.filter((m) => m.staff !== null).map((m) => m.staff as number));
        const hasUnattributed = moment.some((m) => m.staff === null);

        if (hasUnattributed) {
            // In a file that attributes when it means to, an unattributed mark is
            // a whole-texture marking — it overrides an established separation.
            for (const mark of moment) {
                for (const staff of staves) {
                    applyTo(staff, mark, window);
                }
            }
            independent.clear();
            continue;
        }

        if (momentStaves.size >= 2) {
            for (const mark of moment) {
                applyTo(mark.staff as number, mark, window);
            }
            for (const staff of momentStaves) {
                independent.add(staff);
            }
            continue;
        }

        // One attributed staff. It applies there, and reaches any staff that has
        // not been given a dynamic of its own — so a later lone staff-1 ff does
        // not silently overwrite the left hand's established p.
        for (const mark of moment) {
            const own = mark.staff as number;
            applyTo(own, mark, window);
            for (const staff of staves) {
                if (staff !== own && !independent.has(staff)) {
                    applyTo(staff, mark, window);
                }
            }
        }
    }

    const last = placements[placements.length - 1];
    const endTick = last ? last.tick + last.dTicks : 0;
    const barTicksAt = (tick: number): number => {
        for (let pos = placements.length - 1; pos >= 0; pos--) {
            const place = placements[pos];
            if (place && place.tick <= tick) {
                return barTicksOf(sigs[pos] ?? raws[pos]?.sig ?? { num: 4, den: 4 });
            }
        }
        return barTicksOf(sigs[0] ?? { num: 4, den: 4 });
    };

    for (const [staff, curve] of curves) {
        curve.points.sort((a, b) => a.tick - b.tick);
        buildRamps(curve, wedges.get(staff) ?? [], endTick, barTicksAt);
    }
    return { curves, accents };
};

interface PendingGrace {
    /** Where it is written, in ticks from the barline. */
    rel: number;
    midi: number;
    hand: 0 | 1;
    staff: number;
    voice: string;
    writtenIn: { tick: number; dTicks: number; atoms: TieAtom[] };
}

/**
 * Pass 2 — assign absolute ticks, merge ties, pad, and resolve velocities.
 * Events are walked in document order, which is what dynamics currently key off;
 * their `rel` positions are carried through so that resolution can move to a
 * (tick, staff) lookup without touching the scanner again.
 */
const placeAndEmit = (raws: readonly RawMeasure[], ctx: PartContext): PartResult => {
    const openingMeterUnverified = !opensWithUsableMeter(raws[0]);
    const merger = createTieMerger(ctx.tickOffset);
    const measureTies: MeasureTieData[] = [];
    const unmatchedStops = new Set<NoteEvent>();
    const measures: Array<{ n: number; tick: number; dTicks: number }> = [];
    const timeSignatures: ScoreTimeSig[] = [];
    const keySignatures: ScoreKeySig[] = [];
    const clefs: ScoreClef[] = [];
    const tempoBars: TempoBar[] = [];
    const holds: ScoreHold[] = [];
    const restHolds: ScoreHold[] = [];

    /** Grace notes buffered until their principal note arrives. */
    let pendingGraces: PendingGrace[] = [];
    /** The tick a grace note is written at. A bar can overrun its barline, but no grace note leads out of it later. */
    const writtenAt = ({ rel, writtenIn }: PendingGrace, mainIn?: PendingGrace['writtenIn']): number =>
        writtenIn.tick + (writtenIn === mainIn ? rel : Math.min(rel, writtenIn.dTicks));
    /** `main` is the tick of the main note, or of the rest that `grace` leads into; `lead.at` is a tick too. */
    const crush = (grace: PendingGrace, main: number, sustained: number | undefined, lead: GraceLead): TieAtom => ({
        rel: main - grace.writtenIn.tick,
        grace: { ...lead, at: lead.at - grace.writtenIn.tick },
        dur: GRACE_TICKS,
        p: grace.midi,
        h: grace.hand,
        v: roundVelocity(clampVelocity((sustained ?? DEFAULT_VELOCITY) * 0.8)),
        gate: GATE_LEGATO,
        tieStart: false,
        tieStop: false,
        part: ctx.partId,
        staff: grace.staff,
        voice: grace.voice,
    });

    // Secondary parts take their barlines from the lead, so only the lead's
    // signatures are worth second-guessing.
    const verdicts = ctx.timeline ? [] : reconcileMeter(raws, ctx.warnings);
    const sigs = effectiveSigs(raws, verdicts);
    const barFills = raws.map((raw, pos): BarFill => ({
        opensMovement: pos === 0,
        contentTicks: raw.contentTicks,
        expectedTicks: barTicksOf(sigs[pos] ?? raw.sig),
        isPickup: raw.isPickup,
        repeatForward: raw.repeat.repeatForward,
        repeatBackward: raw.repeat.repeatBackward,
    }));
    const placements = placeMeasures(raws, sigs, barFills, ctx);

    let staffCount = 1;
    for (const raw of raws) {
        for (const ev of raw.events) {
            if (ev.k === 'note' && ev.staff > staffCount) {
                staffCount = ev.staff;
            }
        }
    }
    const { curves, accents } = resolveDynamics(raws, placements, sigs, staffCount, ctx.warnings);
    const curveFor = (staff: number): DynamicCurve | undefined => curves.get(staff) ?? curves.get(1);
    const mainNote = (ev: NoteEvent, measureStart: number): TieAtom => {
        const start = measureStart + ev.rel;
        const sustained = velocityAt(curveFor(ev.staff), start);
        // Velocity is now a pure function of (staff, tick), so every
        // member of a chord gets the same value for free. An sf-family
        // direction and a printed accent on the same attack take the
        // LARGER boost, never the sum — stacking them overshoots.
        const boost = Math.max(accents.has(`${ev.staff}:${start}`) ? 0.2 : 0, ev.arts.boost);
        const velocity = boost > 0 ? roundVelocity(clampVelocity((sustained ?? DEFAULT_VELOCITY) + boost)) : sustained;
        const overrunBridge = ctx.overrunBridges?.get(ev);
        return {
            rel: ev.rel,
            dur: ev.dur,
            p: ev.midi,
            h: ev.staff >= 2 ? 1 : ctx.fallbackHand,
            ...(velocity !== undefined ? { v: velocity } : {}),
            gate: ev.arts.gate,
            tieStart: ev.tieStart,
            tieStop: ev.tieStop,
            part: ctx.partId,
            staff: ev.staff,
            voice: ev.voice,
            ...(overrunBridge !== undefined ? { overrunBridge } : {}),
        };
    };

    for (let pos = 0; pos < raws.length; pos++) {
        const raw = raws[pos];
        const place = placements[pos];
        if (!raw || !place) {
            continue;
        }
        const sig = sigs[pos] ?? raw.sig;
        const measureStart = place.tick;
        const atoms: TieAtom[] = [];
        const tempoMarks: TempoBar['marks'] = [];
        const written = { tick: measureStart, dTicks: place.dTicks, atoms };
        merger.startBar({
            tick: measureStart,
            pass: 1,
            seamBefore: false,
            nextJump: Infinity,
            runEnd: Infinity,
            stops: raw.events.flatMap((ev) => (ev.k === 'note' ? [{ ...ev, p: ev.midi, part: ctx.partId }] : [])),
        });
        const mainNotes = new Map(
            raw.events.flatMap((ev) => (ev.k === 'note' ? [[ev, mainNote(ev, measureStart)] as const] : [])),
        );
        const continued = merger.mergeBarNotes([...mainNotes.values()]);

        for (const ev of raw.events) {
            switch (ev.k) {
                case 'time': {
                    if (!ctx.timeline) {
                        // Publish the RECONCILED signature, never both it and the
                        // declared one — the client clicks its metronome and counts
                        // its count-in off this, and 6/8 against a 9/8 timeline is
                        // worse than either alone.
                        const last = timeSignatures[timeSignatures.length - 1];
                        if (!last || last.num !== sig.num || last.den !== sig.den) {
                            timeSignatures.push({ tick: measureStart, num: sig.num, den: sig.den });
                        }
                    }
                    break;
                }
                case 'key': {
                    if (!ctx.timeline) {
                        const last = keySignatures[keySignatures.length - 1];
                        if (!last || last.fifths !== ev.fifths) {
                            keySignatures.push({ tick: measureStart, fifths: ev.fifths });
                        }
                    }
                    break;
                }
                case 'clef': {
                    if (!ctx.timeline) {
                        const last = [...clefs].reverse().find((c) => c.staff === ev.staff);
                        if (!last || last.sign !== ev.sign || last.line !== ev.line) {
                            clefs.push({ tick: measureStart, staff: ev.staff, sign: ev.sign, line: ev.line });
                        }
                    }
                    break;
                }
                case 'tempo': {
                    const target = ev.rel + (ev.offsetTicks ?? 0);
                    const rel = target >= 0 && target < place.dTicks ? target : ev.rel;
                    tempoMarks.push({ rel, kind: 'abs', bpm: ev.qbpm, src: ev.src });
                    break;
                }
                case 'gradual': {
                    tempoMarks.push({ rel: ev.rel, kind: ev.kind });
                    break;
                }
                case 'dyn':
                case 'accentDyn':
                    // Already resolved into per-staff curves by musical position.
                    break;
                case 'grace': {
                    // Buffer graces; they crush in just before their principal.
                    if (pendingGraces.filter((grace) => grace.voice === ev.voice).length < 8) {
                        pendingGraces.push({
                            rel: ev.rel,
                            midi: ev.midi,
                            hand: ev.staff >= 2 ? 1 : ctx.fallbackHand,
                            staff: ev.staff,
                            voice: ev.voice,
                            writtenIn: written,
                        });
                    }
                    break;
                }
                case 'note': {
                    const start = measureStart + ev.rel;
                    const atom = mainNotes.get(ev)!;
                    atoms.push(atom);
                    if (continued.has(atom)) {
                        break;
                    }
                    if (ev.tieStop !== false) {
                        unmatchedStops.add(ev);
                    }

                    if (!ev.chord) {
                        // Crush buffered graces just before this attack, stealing
                        // time from what came before (they may reach back across
                        // the barline — that's correct). A <backup> can put another
                        // voice's earlier note next; that is not their main note.
                        const leadsHere = (grace: PendingGrace): boolean => writtenAt(grace, written) <= start;
                        const graces = pendingGraces.filter(leadsHere);
                        const sustained = velocityAt(curveFor(ev.staff), start);
                        graces.forEach((grace, i) => {
                            const graceAtom = crush(grace, start, sustained, {
                                at: writtenAt(grace, written),
                                place: graces.length - i,
                                count: graces.length,
                                attached: true,
                            });
                            // A grace note repeats with the bar it is written in, which a jump
                            // can part from the bar its main note is in.
                            grace.writtenIn.atoms.push(graceAtom);
                            merger.attack(graceAtom, grace.writtenIn.tick);
                        });
                        pendingGraces = pendingGraces.filter((grace) => !leadsHere(grace));
                    }
                    if (ev.fermata) {
                        // Hold on ARRIVING at the onset, so the note itself still
                        // starts on time and everything sounding across it rings on.
                        holds.push({ tick: start, beats: holdBeats(ev.dur) });
                    }
                    break;
                }
                case 'restFermata':
                    restHolds.push({ tick: measureStart + ev.rel, beats: holdBeats(ev.dur) });
                    break;
                default:
                    break;
            }
        }

        const pads = place.pad > 0 ? [{ part: ctx.partId, pad: place.pad }] : [];
        merger.endBar(pads);
        measureTies.push({ atoms, pads });

        measures.push({ n: raw.n, tick: place.tick, dTicks: place.dTicks });
        tempoBars.push({ opensMovement: tempoBars.length === 0, dTicks: place.dTicks, sig, marks: tempoMarks });
    }
    const openTiesAtEnd = merger.finish();

    if (pendingGraces.length > 0) {
        // Graces with no principal note to attach to (OMR tail damage).
        ctx.warnings.add('grace_notes_skipped');
        // A repeat can still jump from one back to a main note. It then sounds where it
        // is written, so that a rest after it stays silent.
        for (const grace of pendingGraces) {
            const at = writtenAt(grace);
            const together = pendingGraces.filter((other) => writtenAt(other) === at);
            const place = together.length - together.indexOf(grace);
            const sustained = velocityAt(curveFor(grace.staff), at - GRACE_TICKS * place);
            grace.writtenIn.atoms.push(
                crush(grace, at, sustained, { at, place, count: together.length, attached: false }),
            );
        }
    }

    if (timeSignatures.length === 0 && !ctx.timeline) {
        const finalSig = sigs[sigs.length - 1] ?? { num: 4, den: 4 };
        timeSignatures.push({ tick: ctx.tickOffset, num: finalSig.num, den: finalSig.den });
    }

    const { tempos, facts: tempoFacts } = resolveTempos(ctx.timeline ? [] : tempoBars, ctx.tickOffset, ctx.warnings);

    return {
        raws,
        meterVerdicts: verdicts,
        unmatchedStops,
        notes: merger.notes,
        measures,
        timeSignatures,
        keySignatures,
        clefs,
        tempos,
        holds: longestHoldPerTick(holds),
        restHolds: longestHoldPerTick(restHolds),
        tempoFacts,
        tempoBars,
        barFills,
        repeats: raws.map((raw) => raw.repeat),
        measureTies,
        defaultBpm: tempos[0]?.bpm ?? null,
        openTiesAtEnd,
        openingMeterUnverified,
    };
};

const parsePart = (part: Elem, ctx: PartContext): PartResult => placeAndEmit(scanPart(part, ctx), ctx);

const ticksOf = (duration: number, divisions: number): number =>
    Math.max(0, Math.round((duration * TICKS_PER_QUARTER) / Math.max(1, divisions)));

/** Quarters spanned by a MusicXML <beat-unit> (+ optional <beat-unit-dot>s). */
const BEAT_UNIT_QUARTERS: Record<string, number> = {
    whole: 4,
    half: 2,
    quarter: 1,
    eighth: 0.5,
    '16th': 0.25,
    '32nd': 0.125,
    '64th': 0.0625,
    '128th': 0.03125,
};

const beatUnitToQuarters = (metronome: Elem | null): number => {
    if (!metronome) {
        return 1;
    }
    const unit = (childText(metronome, 'beat-unit') ?? 'quarter').toLowerCase();
    let factor = BEAT_UNIT_QUARTERS[unit] ?? 1;
    let add = factor / 2;
    for (let i = 0; i < childElements(metronome, 'beat-unit-dot').length; i++) {
        factor += add;
        add /= 2;
    }
    return factor;
};

const XML_WHITESPACE_RE = /^[ \t\r\n]*$/;

type DyadicQuarters = { num: bigint; shift: number };
type PositiveDecimal = { digits: bigint; scale: number };

const addDyadic = (a: DyadicQuarters, b: DyadicQuarters): DyadicQuarters =>
    a.shift >= b.shift
        ? { num: a.num + (b.num << BigInt(a.shift - b.shift)), shift: a.shift }
        : { num: (a.num << BigInt(b.shift - a.shift)) + b.num, shift: b.shift };

const hasNonWhitespaceText = (parent: Elem): boolean => {
    for (let i = 0; i < parent.childNodes.length; i++) {
        const node = parent.childNodes[i];
        if (node && (node.nodeType === 3 || node.nodeType === 4) && !XML_WHITESPACE_RE.test(node.nodeValue ?? '')) {
            return true;
        }
    }
    return false;
};

const dottedBeatUnitQuarters = (unitEl: Elem, dots: readonly Elem[]): DyadicQuarters | null => {
    const raw = unitEl.textContent ?? '';
    if (childElements(unitEl).length > 0 || NON_XML_SPACE_RE.test(raw)) {
        return null;
    }
    const unit = raw.trim().toLowerCase();
    const base = Object.hasOwn(BEAT_UNIT_QUARTERS, unit) ? BEAT_UNIT_QUARTERS[unit] : undefined;
    if (base === undefined) {
        return null;
    }
    for (const dot of dots) {
        if (childElements(dot).length > 0 || (dot.textContent ?? '') !== '') {
            return null;
        }
    }
    const dotCount = dots.length;
    return {
        num: BigInt(base * 32) * ((1n << BigInt(dotCount + 1)) - 1n),
        shift: 5 + dotCount,
    };
};

const beatUnitTiedGroupQuarters = (group: Elem): DyadicQuarters | null => {
    if (hasNonWhitespaceText(group)) {
        return null;
    }
    const [unitEl, ...dots] = childElements(group);
    if (!unitEl || unitEl.nodeName !== 'beat-unit' || dots.some((el) => el.nodeName !== 'beat-unit-dot')) {
        return null;
    }
    return dottedBeatUnitQuarters(unitEl, dots);
};

const exactPositiveDecimal = (element: Elem): PositiveDecimal | null => {
    const text = element.textContent ?? '';
    if (childElements(element).length > 0 || !STANDALONE_SOUND_TEMPO_RE.test(text) || NON_XML_SPACE_RE.test(text)) {
        return null;
    }
    const value = Number(text);
    if (!Number.isFinite(value) || value <= 0) {
        return null;
    }
    const normalized = text.trim().replace(/^\+/, '');
    const dot = normalized.indexOf('.');
    if (dot === -1) {
        return { digits: BigInt(normalized), scale: 0 };
    }
    const frac = normalized.slice(dot + 1).replace(/0+$/, '');
    return { digits: BigInt(normalized.slice(0, dot) + frac), scale: frac.length };
};

/** @see https://www.w3.org/2021/06/musicxml40/musicxml-reference/elements/beat-unit-tied/ */
const tiedMetronomeBpm = (direction: Elem): number | null => {
    const allMetronomes = direction.getElementsByTagName('metronome');
    if (allMetronomes.length !== 1) {
        return null;
    }
    const metronome = allMetronomes.item(0) as Elem | null;
    if (
        !metronome ||
        metronome.parentNode?.nodeName !== 'direction-type' ||
        metronome.parentNode.parentNode !== direction ||
        hasNonWhitespaceText(metronome)
    ) {
        return null;
    }
    const children = childElements(metronome);
    const primaryUnit = children[0];
    if (!primaryUnit || primaryUnit.nodeName !== 'beat-unit') {
        return null;
    }
    let index = 1;
    const primaryDots: Elem[] = [];
    for (let el = children[index]; el?.nodeName === 'beat-unit-dot'; el = children[++index]) {
        primaryDots.push(el);
    }
    const primaryQuarters = dottedBeatUnitQuarters(primaryUnit, primaryDots);
    if (primaryQuarters === null) {
        return null;
    }
    let totalQuarters = primaryQuarters;
    let tiedCount = 0;
    for (let el = children[index]; el?.nodeName === 'beat-unit-tied'; el = children[++index]) {
        const tiedQuarters = beatUnitTiedGroupQuarters(el);
        if (tiedQuarters === null) {
            return null;
        }
        totalQuarters = addDyadic(totalQuarters, tiedQuarters);
        tiedCount++;
    }
    const perMinuteEl = children[index];
    if (tiedCount === 0 || !perMinuteEl || perMinuteEl.nodeName !== 'per-minute' || index !== children.length - 1) {
        return null;
    }
    const rate = exactPositiveDecimal(perMinuteEl);
    if (rate === null) {
        return null;
    }
    const numerator = rate.digits * totalQuarters.num;
    const denominator = (10n ** BigInt(rate.scale)) << BigInt(totalQuarters.shift);
    const qbpm = Number((numerator * 2n + denominator) / (denominator * 2n));
    return Number.isFinite(qbpm) ? qbpm : null;
};

/**
 * Parse one or more exported .mxl files (Audiveris writes one per detected
 * movement) into a single tick-continuous MusicalScore.
 */
export const parseMxlFiles = (files: Buffer[]): MusicalScore => {
    if (files.length === 0) {
        throw new JobError(ERROR_CODES.musicXmlParseFailed, 'No MusicXML produced');
    }
    const measureTies: MeasureTieData[] = [];
    const movementTempos: MovementTempoFacts[] = [];
    const tempoBars: TempoBar[] = [];
    const barFills: BarFill[] = [];
    const restHolds: ScoreHold[] = [];
    const combined: MusicalScore = {
        notes: [],
        measures: [],
        timeSignatures: [],
        keySignatures: [],
        clefs: [],
        tempos: [],
        holds: [],
        restHolds,
        movementTempos,
        tempoBars,
        barFills,
        repeats: [],
        measureTies,
        defaultBpm: null,
        totalTicks: 0,
        warnings: [],
        openTiesAtEnd: 0,
        openingMeterUnverified: false,
    };
    const warnings = new Set<string>();
    const noteWarnings: { code: NoteWarningCode; measure: number }[] = [];
    for (const [index, file] of files.entries()) {
        const parsed = parseMusicXmlString(extractMxl(file), combined.totalTicks);
        const firstMeasure = combined.measures.length;
        for (const facts of parsed.movementTempos ?? []) {
            movementTempos.push({
                ...facts,
                firstMeasure,
                lastRelativeBeforeRate:
                    facts.lastRelativeBeforeRate === null ? null : facts.lastRelativeBeforeRate + firstMeasure,
                markedDownbeats: facts.markedDownbeats.map((bar) => bar + firstMeasure),
            });
        }
        for (const code of NOTE_WARNING_CODES) {
            for (const measure of parsed.noteWarningMeasures?.[code] ?? []) {
                noteWarnings.push({ code, measure: measure < 0 ? measure : measure + firstMeasure });
            }
        }
        tempoBars.push(...(parsed.tempoBars ?? []));
        barFills.push(...(parsed.barFills ?? []));
        combined.notes.push(...parsed.notes);
        combined.measures.push(...parsed.measures);
        combined.timeSignatures.push(...parsed.timeSignatures);
        combined.keySignatures.push(...parsed.keySignatures);
        combined.clefs.push(...parsed.clefs);
        // Each movement carries its own tempo: this is what stops an Allegro
        // vivace and an Andantino playing at identical speeds.
        combined.tempos.push(...parsed.tempos);
        combined.holds.push(...parsed.holds);
        restHolds.push(...(parsed.restHolds ?? []));
        combined.repeats.push(...parsed.repeats);
        // A tie left open in one movement must not be continued by the next.
        const inMovement = <T extends { part: string }>(item: T): T => ({ ...item, part: `${index}:${item.part}` });
        for (const { atoms, pads } of parsed.measureTies ?? []) {
            measureTies.push({ atoms: atoms.map(inMovement), pads: pads.map(inMovement) });
        }
        combined.defaultBpm = combined.defaultBpm ?? parsed.defaultBpm;
        combined.totalTicks = parsed.totalTicks;
        combined.openTiesAtEnd = parsed.openTiesAtEnd;
        if (index === 0) {
            combined.openingMeterUnverified = parsed.openingMeterUnverified;
        }
        parsed.warnings.forEach((warning) => warnings.add(warning));
    }
    if (files.length > 1) {
        warnings.add('multiple_movements_concatenated');
    }
    combined.warnings = [...warnings];
    combined.notes.sort((a, b) => a.t - b.t || a.h - b.h || a.p - b.p);
    return { ...combined, ...groupNoteWarnings(noteWarnings) };
};
