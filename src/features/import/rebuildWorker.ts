/// <reference lib="webworker" />
// Rebuilds the PDF with cleanup patches (and stripped, now-native PDF
// annotations) off the main thread — same worker shape as exportWorker.

import {
    degrees,
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFName,
    PDFNumber,
    PDFRef,
    type PDFObject,
    type PDFPage,
} from 'pdf-lib';

import { normalizeRotation } from '@/features/export/pdfMapping';
import { computePatchPlacement, resolveVisibleBox, type PdfBox } from '@/features/import/rebuildPlacement';

export type RebuildPatchMsg =
    | {
          page: number;
          bboxNorm: { x: number; y: number; w: number; h: number };
          /** Pre-encoded PNG bytes (fallback when OffscreenCanvas is unavailable). */
          png: Uint8Array;
      }
    | {
          page: number;
          bboxNorm: { x: number; y: number; w: number; h: number };
          /** Raw RGBA pixels, transferred — PNG-encoded here, off the main thread. */
          rgba: ArrayBuffer;
          width: number;
          height: number;
      };

export interface StripAnnotMsg {
    page: number;
    subtype: string;
    /** PDF-space rect of the annotation to remove (matched with tolerance). */
    rect: [number, number, number, number];
}

export interface RebuildRequest {
    bytes: ArrayBuffer;
    patches: RebuildPatchMsg[];
    stripAnnots: StripAnnotMsg[];
}

export type RebuildResponse = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

const RECT_EPSILON = 0.5;

/** PNG-encode a raw RGBA patch with OffscreenCanvas (never sent unless the main thread has it too). */
const encodePatchPng = async (patch: { rgba: ArrayBuffer; width: number; height: number }): Promise<Uint8Array> => {
    const canvas = new OffscreenCanvas(patch.width, patch.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        throw new Error('Could not create a canvas for the cleanup patch.');
    }
    ctx.putImageData(new ImageData(new Uint8ClampedArray(patch.rgba), patch.width, patch.height), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer());
};

const rectOfDict = (dict: PDFDict): [number, number, number, number] | null => {
    const rect = dict.lookup(PDFName.of('Rect'));
    if (!(rect instanceof PDFArray) || rect.size() < 4) {
        return null;
    }
    const nums = rect.asArray().map((el) => {
        const v = el as { asNumber?: () => number };
        try {
            return typeof v.asNumber === 'function' ? v.asNumber() : NaN;
        } catch {
            return NaN;
        }
    });
    if (nums.some((n) => Number.isNaN(n))) {
        return null;
    }
    return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
};

const rectsMatch = (a: [number, number, number, number], b: [number, number, number, number]): boolean =>
    a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= RECT_EPSILON);

/**
 * Nearest own or inherited page entry. An explicit null ends the search, as in
 * PDF.js; pdf-lib's getInheritableAttribute skips it and returns the parent's value.
 */
const readInherited = (page: PDFPage, name: 'MediaBox' | 'CropBox' | 'Rotate'): PDFObject | undefined => {
    const entries: PDFObject[] = [];
    page.node.ascend((node) => {
        const entry = node.get(PDFName.of(name), true);
        if (entry) {
            entries.push(entry);
        }
    });
    return page.doc.context.lookup(entries[0]);
};

/** Own or inherited page box. pdf-lib's own box accessors throw on malformed entries, which PDF.js ignores. */
const readPageBox = (page: PDFPage, name: 'MediaBox' | 'CropBox'): PdfBox | undefined => {
    const box = readInherited(page, name);
    if (!(box instanceof PDFArray) || box.size() !== 4) {
        return undefined;
    }
    const [x1, y1, x2, y2] = box.asArray().map((_, i) => {
        const value = box.lookup(i);
        return value instanceof PDFNumber ? value.asNumber() : NaN;
    }) as [number, number, number, number];
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
};

export const rebuild = async ({ bytes, patches, stripAnnots }: RebuildRequest): Promise<Uint8Array> => {
    // Some IMSLP scans are owner-password encrypted; loading still works.
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const pages = doc.getPages();

    // 1. Strip exactly the accepted born-digital annotations (subtype+rect match).
    const byPage = new Map<number, StripAnnotMsg[]>();
    for (const strip of stripAnnots) {
        const list = byPage.get(strip.page) ?? [];
        list.push(strip);
        byPage.set(strip.page, list);
    }
    for (const [pageIndex, strips] of byPage) {
        const page = pages[pageIndex];
        if (!page) {
            continue;
        }
        const annots = page.node.lookup(PDFName.of('Annots'));
        if (!(annots instanceof PDFArray)) {
            continue;
        }
        const survivors: (PDFRef | PDFDict)[] = [];
        for (const el of annots.asArray()) {
            const dict = el instanceof PDFRef ? doc.context.lookup(el) : el;
            if (!(dict instanceof PDFDict)) {
                survivors.push(el as PDFRef);
                continue;
            }
            const subtype = dict.lookup(PDFName.of('Subtype'));
            const subtypeName = subtype instanceof PDFName ? subtype.decodeText() : '';
            const rect = rectOfDict(dict);
            const matches = rect !== null && strips.some((s) => s.subtype === subtypeName && rectsMatch(rect, s.rect));
            if (!matches) {
                survivors.push(el as PDFRef | PDFDict);
            }
        }
        if (survivors.length === 0) {
            page.node.delete(PDFName.of('Annots'));
        } else {
            page.node.set(PDFName.of('Annots'), doc.context.obj(survivors));
        }
    }

    // 2. Draw the paper-color patches over accepted raster ink.
    for (const patch of patches) {
        const page = pages[patch.page];
        if (!page) {
            continue;
        }
        const image = await doc.embedPng('png' in patch ? patch.png : await encodePatchPng(patch));
        const rotate = readInherited(page, 'Rotate');
        const rot = normalizeRotation(rotate instanceof PDFNumber ? rotate.asNumber() : 0);
        const visibleBox = resolveVisibleBox(readPageBox(page, 'MediaBox'), readPageBox(page, 'CropBox'));
        const placement = computePatchPlacement(rot, visibleBox, patch.bboxNorm);
        page.drawImage(image, {
            x: placement.x,
            y: placement.y,
            width: placement.width,
            height: placement.height,
            rotate: degrees(placement.rotateDeg),
        });
    }

    const before = doc.getPageCount();
    const out = await doc.save();
    if (doc.getPageCount() !== before) {
        throw new Error('Rebuild changed the page count — aborting');
    }
    return out;
};

if (typeof self !== 'undefined') {
    self.onmessage = (event: MessageEvent<RebuildRequest>) => {
        void (async () => {
            try {
                const bytes = await rebuild(event.data);
                const response: RebuildResponse = { ok: true, bytes };
                (self as unknown as Worker).postMessage(response, [bytes.buffer as ArrayBuffer]);
            } catch (err) {
                const response: RebuildResponse = {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                };
                (self as unknown as Worker).postMessage(response);
            }
        })();
    };
}
