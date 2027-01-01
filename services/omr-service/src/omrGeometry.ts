import AdmZip from 'adm-zip';
import { DOMParser } from '@xmldom/xmldom';

import { TICKS_PER_QUARTER } from './scoreData.js';

/**
 * Measure/system pixel geometry from an Audiveris .omr project file.
 *
 * The .omr is a zip: book.xml plus one sheet#N/sheet#N.xml per input page
 * (verified against Audiveris 5.6.1 output). Inside a sheet:
 *
 *   <sheet><picture width="2482" height="3512"/>
 *     <page id="1" measure-count="8">
 *       <system id="1">
 *         <stack id="0" left="239" right="481" special="PICKUP" .../>
 *         <stack id="3" left="2366" right="2420" special="CAUTIONARY" .../>  ← courtesy sig, skip
 *         <part><staff><lines><line><point x=".." y=".."/> …
 *         <sig><inters><head pitch="-5" staff="1"><bounds x=".." y=".." w=".." h=".."/> …
 *
 * Everything is normalized against the sheet raster dimensions here, so the
 * numbers line up with the app's 0–1 page coordinates with no DPI math.
 */

export interface OmrSlot {
    /** Page-normalized x of the chord column. */
    x: number;
    /** Ticks from the measure start (Audiveris time-offset is a fraction of a whole note). */
    t: number;
}

export interface OmrStack {
    x0: number;
    x1: number;
    /** Engraved chord columns, ascending in time — the playhead's anchors. */
    slots: OmrSlot[];
}

export interface OmrSystem {
    y0: number;
    y1: number;
    /** Per-staff bands (score order), page-normalized — kept for fingering bboxes. */
    staves: Array<{ y0: number; y1: number }>;
    stacks: OmrStack[];
}

export interface OmrSheet {
    /** 0-based page index in the source PDF (sheet number - 1). */
    pageIndex: number;
    widthPx: number;
    heightPx: number;
    systems: OmrSystem[];
}

export interface OmrGeometry {
    sheets: OmrSheet[];
    /** The score's first attack looks like the note glyph of a metronome mark read as a pickup. */
    openingPickupSuspect: boolean;
}

interface ParsedSheet {
    sheet: OmrSheet;
    openingPickupSuspect: boolean;
}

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

const intAttr = (el: Elem, name: string): number | null => {
    const raw = el.getAttribute(name);
    if (raw === null || raw === '') {
        return null;
    }
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : null;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

interface Box {
    x: number;
    y: number;
    w: number;
    h: number;
}

const boundsOf = (inter: Elem): Box | null => {
    const bounds = childElements(inter, 'bounds')[0];
    if (!bounds) {
        return null;
    }
    const [x, y, w, h] = ['x', 'y', 'w', 'h'].map((name) => intAttr(bounds, name));
    return x == null || y == null || w == null || h == null ? null : { x, y, w, h };
};

const overlaps = (a: Box, b: Box, margin: number): boolean =>
    a.x - margin < b.x + b.w && b.x < a.x + a.w + margin && a.y - margin < b.y + b.h && b.y < a.y + a.h + margin;

/** Audiveris staff pitch counts half-interlines down from the middle line; the top line is -4. */
const FIRST_PITCH_ABOVE_STAFF = -5;
const SLOT_TOLERANCE_INTERLINES = 1;
const METRONOME_MARGIN_INTERLINES = 0.25;

/** Measured at the lines' left ends, so a skewed scan does not inflate it. */
const interlineOf = (staff: Elem): number | null => {
    const ys = childElements(staff, 'lines')
        .flatMap((lines) => childElements(lines, 'line'))
        .flatMap((line) => childElements(line, 'point').slice(0, 1))
        .map((point) => intAttr(point, 'y'))
        .filter((y) => y !== null);
    return ys.length === 5 ? (Math.max(...ys) - Math.min(...ys)) / 4 : null;
};

const isMetronome = (inter: Elem): boolean =>
    inter.nodeName === 'metronome' || (inter.nodeName === 'sentence' && inter.getAttribute('role') === 'Metronome');

const looksLikeMetronomePickup = (system: Elem, openingSlotX: number): boolean => {
    const topStaff = childElements(system, 'part').flatMap((part) => childElements(part, 'staff'))[0];
    const interline = topStaff ? interlineOf(topStaff) : null;
    if (!topStaff || !interline) {
        return false;
    }
    const inters = childElements(system, 'sig')
        .flatMap((sig) => childElements(sig, 'inters'))
        .flatMap((group) => childElements(group));

    const openingHeads = inters.flatMap((inter) => {
        const box = inter.nodeName === 'head' ? boundsOf(inter) : null;
        const atSlot = box && Math.abs(box.x + box.w / 2 - openingSlotX) <= SLOT_TOLERANCE_INTERLINES * interline;
        return atSlot ? [{ inter, box }] : [];
    });
    const [opening] = openingHeads;
    if (!opening || openingHeads.length > 1) {
        return false;
    }
    const pitch = intAttr(opening.inter, 'pitch');
    if (
        opening.inter.getAttribute('staff') !== topStaff.getAttribute('id') ||
        pitch === null ||
        pitch > FIRST_PITCH_ABOVE_STAFF
    ) {
        return false;
    }
    return inters.some((inter) => {
        const box = isMetronome(inter) ? boundsOf(inter) : null;
        return box !== null && overlaps(box, opening.box, METRONOME_MARGIN_INTERLINES * interline);
    });
};

const parseSheetXml = (xml: string, pageIndex: number): ParsedSheet | null => {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const root = doc.documentElement;
    if (!root) {
        return null;
    }
    const picture = root.getElementsByTagName('picture').item(0);
    const width = picture ? intAttr(picture as unknown as Elem, 'width') : null;
    const height = picture ? intAttr(picture as unknown as Elem, 'height') : null;
    if (!width || !height) {
        return null;
    }

    const systems: OmrSystem[] = [];
    let openingPickupSuspect = false;
    for (const page of childElements(root, 'page')) {
        for (const system of collectSystems(page)) {
            const stacks: OmrStack[] = [];
            for (const stack of childElements(system, 'stack')) {
                const special = stack.getAttribute('special');
                if (special === 'CAUTIONARY') {
                    continue; // courtesy time signature at a system end — not a measure
                }
                const left = intAttr(stack, 'left');
                const right = intAttr(stack, 'right');
                if (left === null || right === null || right <= left) {
                    continue;
                }
                stacks.push({
                    x0: clamp01(left / width),
                    x1: clamp01(right / width),
                    slots: parseStackSlots(stack, left, right, width),
                });
            }

            const staffSpans: Array<{ top: number; bottom: number }> = [];
            for (const part of childElements(system, 'part')) {
                for (const staff of childElements(part, 'staff')) {
                    const ys: number[] = [];
                    for (const lines of childElements(staff, 'lines')) {
                        for (const line of childElements(lines, 'line')) {
                            for (const point of childElements(line, 'point')) {
                                const y = intAttr(point, 'y');
                                if (y !== null) {
                                    ys.push(y);
                                }
                            }
                        }
                    }
                    if (ys.length > 0) {
                        staffSpans.push({ top: Math.min(...ys), bottom: Math.max(...ys) });
                    }
                }
            }
            if (stacks.length === 0 || staffSpans.length === 0) {
                continue;
            }
            const openingSlot = stacks[0]?.slots[0];
            if (systems.length === 0 && openingSlot) {
                openingPickupSuspect = looksLikeMetronomePickup(system, openingSlot.x * width);
            }
            const top = Math.min(...staffSpans.map((s) => s.top));
            const bottom = Math.max(...staffSpans.map((s) => s.bottom));
            const avgStaffHeight = staffSpans.reduce((sum, s) => sum + (s.bottom - s.top), 0) / staffSpans.length || 40;
            // Pad by one staff height so ledger lines and dynamics sit inside the band.
            const pad = avgStaffHeight;
            systems.push({
                y0: clamp01((top - pad) / height),
                y1: clamp01((bottom + pad) / height),
                staves: staffSpans.map((s) => ({
                    y0: clamp01(s.top / height),
                    y1: clamp01(s.bottom / height),
                })),
                stacks,
            });
        }
    }

    return { sheet: { pageIndex, widthPx: width, heightPx: height, systems }, openingPickupSuspect };
};

/** Audiveris time-offset is a rational fraction of a WHOLE note ("3/8", "0"). */
const rationalToTicks = (raw: string | null): number | null => {
    if (raw === null || raw === '') {
        return null;
    }
    const [numText, denText] = raw.split('/');
    const num = Number.parseInt(numText ?? '', 10);
    const den = denText === undefined ? 1 : Number.parseInt(denText, 10);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num < 0) {
        return null;
    }
    return Math.round((num / den) * 4 * TICKS_PER_QUARTER);
};

/**
 * The stack's <slot> children are the engraved chord columns: x-offset px
 * from the stack's left edge, time-offset as a fraction of a whole note.
 * Only a strictly-increasing, in-bounds sequence is trusted — a garbled slot
 * list degrades that measure back to linear playhead interpolation.
 */
const MAX_SLOTS_PER_MEASURE = 64;

const parseStackSlots = (stack: Elem, leftPx: number, rightPx: number, widthPx: number): OmrSlot[] => {
    const slots: OmrSlot[] = [];
    for (const slot of childElements(stack, 'slot')) {
        const xOffset = intAttr(slot, 'x-offset');
        const ticks = rationalToTicks(slot.getAttribute('time-offset'));
        if (xOffset === null || ticks === null) {
            continue;
        }
        const xPx = leftPx + xOffset;
        if (xPx < leftPx || xPx > rightPx) {
            continue;
        }
        slots.push({ x: clamp01(xPx / widthPx), t: ticks });
        if (slots.length >= MAX_SLOTS_PER_MEASURE) {
            break;
        }
    }
    for (let i = 1; i < slots.length; i++) {
        const prev = slots[i - 1];
        const cur = slots[i];
        if (!prev || !cur || cur.t <= prev.t || cur.x < prev.x) {
            return []; // out of order — don't trust any of it
        }
    }
    return slots;
};

/** Systems can nest under intermediate elements; collect them in document order. */
const collectSystems = (page: Elem): Elem[] => {
    const direct = childElements(page, 'system');
    if (direct.length > 0) {
        return direct;
    }
    const all = (
        page as unknown as { getElementsByTagName: (n: string) => { length: number; item: (i: number) => unknown } }
    ).getElementsByTagName('system');
    const out: Elem[] = [];
    for (let i = 0; i < all.length; i++) {
        out.push(all.item(i) as Elem);
    }
    return out;
};

/**
 * Parse the .omr zip. Returns null when nothing usable was found (the caller
 * degrades to geometry-less ScoreData rather than failing the analysis).
 */
export const parseOmrGeometry = (omrBytes: Buffer): OmrGeometry | null => {
    let zip: AdmZip;
    try {
        zip = new AdmZip(omrBytes);
    } catch {
        return null;
    }
    const parsed: ParsedSheet[] = [];
    for (const entry of zip.getEntries()) {
        const match = /^sheet#(\d+)\/sheet#\1\.xml$/.exec(entry.entryName);
        if (!match || !match[1]) {
            continue;
        }
        const pageIndex = Number.parseInt(match[1], 10) - 1;
        try {
            const sheet = parseSheetXml(entry.getData().toString('utf8'), pageIndex);
            if (sheet) {
                parsed.push(sheet);
            }
        } catch {
            // A malformed sheet degrades that page only.
        }
    }
    parsed.sort((a, b) => a.sheet.pageIndex - b.sheet.pageIndex);
    if (parsed.length === 0) {
        return null;
    }
    const opening = parsed.find(({ sheet }) => sheet.systems.length > 0);
    return {
        sheets: parsed.map(({ sheet }) => sheet),
        openingPickupSuspect: opening?.openingPickupSuspect ?? false,
    };
};
