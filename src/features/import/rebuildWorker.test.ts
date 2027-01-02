/**
 * The rebuild worker's output as PDF.js renders it, on synthetic PDFs.
 *
 * QA: this command also writes two paired fixtures to the named folder:
 * - cropped-alignment-{original,rebuilt}.pdf: the red stroke is gone from the
 *   rebuilt score and the black stem beside it is intact.
 * - cropped-rotation-{original,rebuilt}.pdf: four pages at 0, 90, 180 and 270
 *   degrees; in the rebuilt file each page's black target is hidden under a
 *   four-color patch (TL=Red, TR=Green, BL=Blue, BR=Yellow).
 *
 *   CLEFFY_REBUILD_FIXTURE_DIR=/tmp/cleffy-rebuild-fixtures npx vitest run src/features/import/rebuildWorker.test.ts --maxWorkers=2
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, rgb, type PDFPage } from 'pdf-lib';
// Sets globalThis.pdfjsWorker, with which pdf.js runs its worker code on this thread.
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';

import { type PageRotation } from '@/features/export/pdfMapping';
import { computePatchPlacement, type PdfBox } from '@/features/import/rebuildPlacement';
import { rebuild, type RebuildPatchMsg, type StripAnnotMsg } from '@/features/import/rebuildWorker';

const pngChunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const chunk = Buffer.alloc(body.length + 8);
    chunk.writeUInt32BE(data.length, 0);
    body.copy(chunk, 4);
    chunk.writeUInt32BE(crc32(body), body.length + 4);
    return chunk;
};

const encodeRgbaPng = (width: number, height: number, rgba: Uint8Array): Uint8Array => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 6], 8); // 8 bits per channel, RGBA
    const rows = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) {
        rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
    }
    return Uint8Array.from(
        Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            pngChunk('IHDR', header),
            pngChunk('IDAT', deflateSync(rows)),
            pngChunk('IEND', new Uint8Array()),
        ]),
    );
};

const WHITE_PNG = encodeRgbaPng(12, 68, new Uint8Array(12 * 68 * 4).fill(255));

interface NodeCanvasFactoryLike {
    create(width: number, height: number): { canvas: unknown; context: CanvasRenderingContext2D };
    destroy(entry: { canvas: unknown; context: CanvasRenderingContext2D }): void;
}

interface RenderedPage {
    width: number;
    height: number;
    pixels: Buffer;
}

const renderPdfPage = async (bytes: Uint8Array, pageIndex = 0): Promise<RenderedPage> => {
    // pdf.js detaches the buffer it is given.
    const task = pdfjs.getDocument({ data: bytes.slice(0) });
    try {
        const pdf = await task.promise;
        const page = await pdf.getPage(pageIndex + 1);
        const viewport = page.getViewport({ scale: 1 });
        const { width, height } = viewport;
        const factory = pdf.canvasFactory as NodeCanvasFactoryLike;
        const entry = factory.create(width, height);
        try {
            await page.render({
                canvas: null,
                canvasContext: entry.context,
                viewport,
                background: 'rgba(255,255,255,1)',
                annotationMode: pdfjs.AnnotationMode.DISABLE,
            }).promise;
            return { width, height, pixels: Buffer.from(entry.context.getImageData(0, 0, width, height).data) };
        } finally {
            factory.destroy(entry);
        }
    } finally {
        await task.destroy();
    }
};

const pixelAt = ({ width, pixels }: RenderedPage, x: number, y: number): number[] => [
    ...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3),
];

const BLACK = [0, 0, 0];
const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const WHITE = [255, 255, 255];

type BoxCorners = [x1: number, y1: number, x2: number, y2: number];

interface PageSpec {
    rotation: PageRotation;
    media: BoxCorners;
    crop?: BoxCorners;
    target: PdfBox;
}

const quadPatchPng = (width: number, height: number): Uint8Array => {
    const rgba = new Uint8Array(width * height * 4);
    const halfW = width / 2;
    const halfH = height / 2;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const color = y < halfH ? (x < halfW ? RED : GREEN) : x < halfW ? BLUE : YELLOW;
            const offset = (y * width + x) * 4;
            rgba.set(color, offset);
            rgba[offset + 3] = 255;
        }
    }
    return encodeRgbaPng(width, height, rgba);
};

const locateColor = ({ width, height, pixels }: RenderedPage, [r, g, b]: number[]): PdfBox | null => {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) {
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
        }
    }
    return maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
};

const writeFixtures = (name: string, original: Uint8Array, rebuilt: Uint8Array) => {
    const fixtureDir = process.env.CLEFFY_REBUILD_FIXTURE_DIR;
    if (!fixtureDir) {
        return;
    }
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, `${name}-original.pdf`), original);
    writeFileSync(join(fixtureDir, `${name}-rebuilt.pdf`), rebuilt);
};

const pageLayout = async (bytes: Uint8Array) =>
    (await PDFDocument.load(bytes)).getPages().map((page) => ({
        media: page.getMediaBox(),
        crop: page.getCropBox(),
        rotation: page.getRotation().angle,
    }));

const makeBoxedPdf = async (specs: PageSpec[]): Promise<Uint8Array> => {
    const doc = await PDFDocument.create();
    for (const { rotation, media, crop, target } of specs) {
        const page = doc.addPage();
        page.node.set(PDFName.of('MediaBox'), doc.context.obj(media));
        if (crop) {
            page.node.set(PDFName.of('CropBox'), doc.context.obj(crop));
        }
        if (rotation !== 0) {
            page.setRotation(degrees(rotation));
        }
        page.drawRectangle({
            x: target.x,
            y: target.y,
            width: target.width,
            height: target.height,
            color: rgb(0, 0, 0),
        });
    }
    return doc.save();
};

const buildQuadPatches = async (
    original: Uint8Array,
    pageCount: number,
): Promise<{ patches: RebuildPatchMsg[]; targets: PdfBox[]; viewports: [number, number][] }> => {
    const patches: RebuildPatchMsg[] = [];
    const targets: PdfBox[] = [];
    const viewports: [number, number][] = [];
    for (let page = 0; page < pageCount; page++) {
        const rendered = await renderPdfPage(original, page);
        const target = locateColor(rendered, BLACK);
        if (!target) {
            throw new Error(`No black target rendered on page ${page}`);
        }
        viewports.push([rendered.width, rendered.height]);
        targets.push(target);
        patches.push({
            page,
            bboxNorm: {
                x: target.x / rendered.width,
                y: target.y / rendered.height,
                w: target.width / rendered.width,
                h: target.height / rendered.height,
            },
            png: quadPatchPng(target.width, target.height),
        });
    }
    return { patches, targets, viewports };
};

const expectQuadPatch = (rendered: RenderedPage, expectedViewport: [number, number], target: PdfBox) => {
    expect([rendered.width, rendered.height]).toEqual(expectedViewport);
    expect(locateColor(rendered, BLACK)).toBeNull();

    const halfW = target.width / 2;
    const halfH = target.height / 2;
    expect(locateColor(rendered, RED)).toEqual({ x: target.x, y: target.y, width: halfW, height: halfH });
    expect(locateColor(rendered, GREEN)).toEqual({ x: target.x + halfW, y: target.y, width: halfW, height: halfH });
    expect(locateColor(rendered, BLUE)).toEqual({ x: target.x, y: target.y + halfH, width: halfW, height: halfH });
    expect(locateColor(rendered, YELLOW)).toEqual({
        x: target.x + halfW,
        y: target.y + halfH,
        width: halfW,
        height: halfH,
    });

    expect(pixelAt(rendered, target.x + 1, target.y + 1)).toEqual(RED);
    expect(pixelAt(rendered, target.x + target.width - 2, target.y + 1)).toEqual(GREEN);
    expect(pixelAt(rendered, target.x + 1, target.y + target.height - 2)).toEqual(BLUE);
    expect(pixelAt(rendered, target.x + target.width - 2, target.y + target.height - 2)).toEqual(YELLOW);

    expect(pixelAt(rendered, target.x - 1, target.y + halfH)).toEqual(WHITE);
    expect(pixelAt(rendered, target.x + target.width, target.y + halfH)).toEqual(WHITE);
    expect(pixelAt(rendered, target.x + halfW, target.y - 1)).toEqual(WHITE);
    expect(pixelAt(rendered, target.x + halfW, target.y + target.height)).toEqual(WHITE);
};

const PAGE_SIZE: [number, number] = [400, 320];
const UNCROPPED: PdfBox = { x: 0, y: 0, width: 400, height: 320 };
const CROPPED: PdfBox = { x: 40, y: 0, width: 360, height: 320 };

const drawStem = (page: PDFPage) => page.drawRectangle({ x: 98.5, y: 120, width: 3, height: 60, color: rgb(0, 0, 0) });
const drawStroke = (page: PDFPage) =>
    page.drawRectangle({ x: 128.5, y: 120, width: 3, height: 60, color: rgb(1, 0, 0) });

const addPage = (doc: PDFDocument, box: PdfBox): PDFPage => {
    const page = doc.addPage(PAGE_SIZE);
    if (box !== UNCROPPED) {
        page.setCropBox(box.x, box.y, box.width, box.height);
    }
    return page;
};

const makeScore = async (box: PdfBox, ...marks: ((page: PDFPage) => void)[]): Promise<Uint8Array> => {
    const doc = await PDFDocument.create();
    const page = addPage(doc, box);
    marks.forEach((draw) => draw(page));
    return doc.save();
};

const strokePatch = (box: PdfBox) => ({
    page: 0,
    bboxNorm: { x: (124 - box.x) / box.width, y: 136 / box.height, w: 12 / box.width, h: 68 / box.height },
    png: WHITE_PNG,
});

const runRebuild = (bytes: Uint8Array, patches: RebuildPatchMsg[], stripAnnots: StripAnnotMsg[] = []) =>
    rebuild({ bytes: Uint8Array.from(bytes).buffer, patches, stripAnnots });

const rebuildFromMediaBoxOrigin = async (
    bytes: Uint8Array,
    { bboxNorm, png }: ReturnType<typeof strokePatch>,
): Promise<Uint8Array> => {
    const doc = await PDFDocument.load(bytes);
    const page = doc.getPage(0);
    const { x, y, width, height } = computePatchPlacement(0, { x: 0, y: 0, ...page.getSize() }, bboxNorm);
    page.drawImage(await doc.embedPng(png), { x, y, width, height });
    return doc.save();
};

describe('rebuild, rendered with pdf.js', () => {
    it('covers the accepted mark on a cropped page, where MediaBox-origin placement erased the stem', async () => {
        const original = await makeScore(CROPPED, drawStem, drawStroke);
        const patch = strokePatch(CROPPED);
        const legacy = await rebuildFromMediaBoxOrigin(original, patch);
        const rebuilt = await runRebuild(original, [patch]);

        writeFixtures('cropped-alignment', original, rebuilt);

        const before = await renderPdfPage(original);
        expect([before.width, before.height]).toEqual([360, 320]);
        expect(pixelAt(before, 60, 170)).toEqual(BLACK);
        expect(pixelAt(before, 90, 170)).toEqual(RED);

        const misplaced = await renderPdfPage(legacy);
        expect(pixelAt(misplaced, 60, 170)).toEqual(WHITE);
        expect(pixelAt(misplaced, 90, 170)).toEqual(RED);
        const strokeOnly = await renderPdfPage(await makeScore(CROPPED, drawStroke));
        expect(misplaced.pixels.equals(strokeOnly.pixels)).toBe(true);

        const after = await renderPdfPage(rebuilt);
        expect(pixelAt(after, 60, 170)).toEqual(BLACK);
        expect(pixelAt(after, 90, 170)).toEqual(WHITE);
        const stemOnly = await renderPdfPage(await makeScore(CROPPED, drawStem));
        expect(after.pixels.equals(stemOnly.pixels)).toBe(true);
    });

    it('covers the accepted mark on an uncropped page', async () => {
        const original = await makeScore(UNCROPPED, drawStem, drawStroke);
        const before = await renderPdfPage(original);
        expect(pixelAt(before, 100, 170)).toEqual(BLACK);
        expect(pixelAt(before, 130, 170)).toEqual(RED);

        const after = await renderPdfPage(await runRebuild(original, [strokePatch(UNCROPPED)]));
        expect(pixelAt(after, 100, 170)).toEqual(BLACK);
        expect(pixelAt(after, 130, 170)).toEqual(WHITE);
        const stemOnly = await renderPdfPage(await makeScore(UNCROPPED, drawStem));
        expect(after.pixels.equals(stemOnly.pixels)).toBe(true);
    });

    it('keeps page count, boxes, rotation and unpatched pages', async () => {
        const doc = await PDFDocument.create();
        const patched = addPage(doc, CROPPED);
        drawStem(patched);
        drawStroke(patched);
        const rotatedCrop: PdfBox = { x: 20, y: 30, width: 300, height: 250 };
        const rotated = addPage(doc, rotatedCrop);
        rotated.setRotation(degrees(90));
        drawStroke(rotated);
        drawStem(addPage(doc, UNCROPPED));
        const original = await doc.save();
        const rebuilt = await runRebuild(original, [strokePatch(CROPPED)]);

        const expected = [
            { media: UNCROPPED, crop: CROPPED, rotation: 0 },
            { media: UNCROPPED, crop: rotatedCrop, rotation: 90 },
            { media: UNCROPPED, crop: UNCROPPED, rotation: 0 },
        ];
        expect(await pageLayout(original)).toEqual(expected);
        expect(await pageLayout(rebuilt)).toEqual(expected);

        expect(pixelAt(await renderPdfPage(rebuilt, 0), 90, 170)).toEqual(WHITE);
        expect(pixelAt(await renderPdfPage(original, 1), 150 - rotatedCrop.y, 130 - rotatedCrop.x)).toEqual(RED);
        expect(pixelAt(await renderPdfPage(original, 2), 100, 170)).toEqual(BLACK);
        for (const pageIndex of [1, 2]) {
            const before = await renderPdfPage(original, pageIndex);
            const after = await renderPdfPage(rebuilt, pageIndex);
            expect([after.width, after.height]).toEqual([before.width, before.height]);
            expect(after.pixels.equals(before.pixels)).toBe(true);
        }
    });

    it('strips only the accepted annotations', async () => {
        const doc = await PDFDocument.create();
        const annotate = (page: PDFPage, annots: [subtype: string, rect: number[]][]) =>
            page.node.set(
                PDFName.of('Annots'),
                doc.context.obj(
                    annots.map(([Subtype, Rect]) =>
                        doc.context.register(doc.context.obj({ Type: 'Annot', Subtype, Rect })),
                    ),
                ),
            );
        const rect: StripAnnotMsg['rect'] = [100, 100, 150, 120];
        annotate(addPage(doc, UNCROPPED), [
            ['FreeText', [100.4, 99.6, 150.4, 119.6]],
            ['FreeText', [100.6, 100, 150, 120]],
            ['Ink', rect],
            ['Link', [200, 200, 250, 220]],
        ]);
        annotate(addPage(doc, UNCROPPED), [['FreeText', rect]]);
        annotate(addPage(doc, UNCROPPED), [['FreeText', rect]]);

        const rebuilt = await runRebuild(
            await doc.save(),
            [],
            [0, 1].map((page) => ({ page, subtype: 'FreeText', rect })),
        );

        const annotsOf = (page: PDFPage) =>
            page.node
                .lookupMaybe(PDFName.of('Annots'), PDFArray)
                ?.asArray()
                .map((ref) => {
                    const annot = page.doc.context.lookup(ref, PDFDict);
                    return `${annot.get(PDFName.of('Subtype'))} ${annot.get(PDFName.of('Rect'))}`;
                });
        const [partly, emptied, untouched] = (await PDFDocument.load(rebuilt)).getPages().map(annotsOf);
        expect(partly).toEqual([
            '/FreeText [ 100.6 100 150 120 ]',
            '/Ink [ 100 100 150 120 ]',
            '/Link [ 200 200 250 220 ]',
        ]);
        expect(emptied).toBeUndefined();
        expect(untouched).toEqual(['/FreeText [ 100 100 150 120 ]']);
    });

    it('places a non-square four-color patch over the target at 0, 90, 180 and 270 degrees', async () => {
        const media: BoxCorners = [30, 50, 430, 370];
        const crop: BoxCorners = [45, 62, 405, 350];
        const target: PdfBox = { x: 110, y: 120, width: 80, height: 40 };
        const rotations: PageRotation[] = [0, 90, 180, 270];
        const expectedViewports: [number, number][] = [
            [360, 288],
            [288, 360],
            [360, 288],
            [288, 360],
        ];

        const original = await makeBoxedPdf(rotations.map((rotation) => ({ rotation, media, crop, target })));
        const { patches, targets, viewports } = await buildQuadPatches(original, rotations.length);
        expect(viewports).toEqual(expectedViewports);

        const rebuilt = await runRebuild(original, patches);
        writeFixtures('cropped-rotation', original, rebuilt);
        expect(await pageLayout(rebuilt)).toEqual(await pageLayout(original));

        for (let page = 0; page < rotations.length; page++) {
            expectQuadPatch(await renderPdfPage(rebuilt, page), expectedViewports[page]!, targets[page]!);
        }
    });

    it.each<[string, PageSpec, [number, number]]>([
        [
            'CropBox partly overlapping MediaBox',
            {
                rotation: 0,
                media: [20, 30, 420, 350],
                crop: [-10, 100, 300, 500],
                target: { x: 80, y: 150, width: 64, height: 36 },
            },
            [280, 250],
        ],
        [
            'reversed CropBox corners',
            {
                rotation: 0,
                media: [30, 50, 430, 370],
                crop: [405, 350, 45, 62],
                target: { x: 110, y: 120, width: 80, height: 40 },
            },
            [360, 288],
        ],
        [
            'reversed MediaBox corners at 90 degrees',
            {
                rotation: 90,
                media: [430, 370, 30, 50],
                crop: [45, 62, 405, 350],
                target: { x: 110, y: 120, width: 80, height: 40 },
            },
            [288, 360],
        ],
        [
            'no CropBox',
            {
                rotation: 0,
                media: [25, 40, 425, 360],
                target: { x: 100, y: 110, width: 80, height: 40 },
            },
            [400, 320],
        ],
        [
            'CropBox disjoint from MediaBox',
            {
                rotation: 0,
                media: [25, 40, 425, 360],
                crop: [500, 400, 620, 520],
                target: { x: 100, y: 110, width: 80, height: 40 },
            },
            [400, 320],
        ],
    ])('keeps the patch over the target with %s', async (_label, spec, expectedViewport) => {
        const original = await makeBoxedPdf([spec]);
        const { patches, targets, viewports } = await buildQuadPatches(original, 1);
        expect(viewports).toEqual([expectedViewport]);

        const rebuilt = await runRebuild(original, patches);
        expectQuadPatch(await renderPdfPage(rebuilt, 0), expectedViewport, targets[0]!);
    });
});
