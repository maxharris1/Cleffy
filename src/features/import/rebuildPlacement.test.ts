import { decodePDFRawStream, PDFArray, PDFDocument, PDFName, PDFNull, PDFRawStream, type PDFPage } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { rotatedViewportDims, type PageRotation } from '@/features/export/pdfMapping';
import {
    computePatchPlacement,
    resolveVisibleBox,
    type PatchPlacement,
    type PdfBox,
} from '@/features/import/rebuildPlacement';
import { rebuild } from '@/features/import/rebuildWorker';

type Point = [x: number, y: number];

const ROTATIONS = [0, 90, 180, 270] as const;

const pdfToDisplay = (rot: PageRotation, box: PdfBox, [pdfX, pdfY]: Point): Point => {
    const x = pdfX - box.x;
    const y = pdfY - box.y;
    switch (rot) {
        case 0:
            return [x, box.height - y];
        case 90:
            return [y, x];
        case 180:
            return [box.width - x, y];
        case 270:
            return [box.height - y, box.width - x];
    }
};

/** PDF-space image corners [BL, BR, TR, TL] after pdf-lib's CCW rotation around the anchor. */
const imageCorners = ({ x, y, width, height, rotateDeg }: PatchPlacement): Point[] => {
    const rad = (rotateDeg * Math.PI) / 180;
    const right: Point = [Math.cos(rad) * width, Math.sin(rad) * width];
    const up: Point = [-Math.sin(rad) * height, Math.cos(rad) * height];
    return [
        [x, y],
        [x + right[0], y + right[1]],
        [x + right[0] + up[0], y + right[1] + up[1]],
        [x + up[0], y + up[1]],
    ];
};

const expectPointsClose = (actual: Point[], expected: Point[]) => {
    expect(actual).toHaveLength(expected.length);
    expected.forEach(([x, y], i) => {
        expect(actual[i]?.[0]).toBeCloseTo(x, 6);
        expect(actual[i]?.[1]).toBeCloseTo(y, 6);
    });
};

describe('resolveVisibleBox', () => {
    const media: PdfBox = { x: 0, y: 0, width: 400, height: 320 };
    const fromCorners = (x1: number, y1: number, x2: number, y2: number): PdfBox => ({
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
    });

    it.each<[string, PdfBox | null | undefined, PdfBox | null | undefined, PdfBox]>([
        ['an inset crop', media, fromCorners(40, 0, 400, 320), fromCorners(40, 0, 400, 320)],
        ['an asymmetric crop', media, fromCorners(40, 15, 390, 290), fromCorners(40, 15, 390, 290)],
        [
            'a negative page origin',
            fromCorners(-50, -20, 350, 300),
            fromCorners(-30, 10, 300, 280),
            fromCorners(-30, 10, 300, 280),
        ],
        [
            'a crop that only partly overlaps the media box',
            fromCorners(20, 30, 420, 350),
            fromCorners(-10, 100, 300, 500),
            fromCorners(20, 100, 300, 350),
        ],
        [
            'a reversed media box',
            fromCorners(400, 320, 0, 0),
            fromCorners(40, 0, 400, 320),
            fromCorners(40, 0, 400, 320),
        ],
        ['a reversed crop', media, fromCorners(390, 290, 40, 15), fromCorners(40, 15, 390, 290)],
        [
            'both boxes reversed',
            fromCorners(400, 320, 0, 0),
            fromCorners(390, 290, 40, 15),
            fromCorners(40, 15, 390, 290),
        ],
        ['an undefined crop', fromCorners(20, 30, 420, 350), undefined, fromCorners(20, 30, 420, 350)],
        ['a null crop on a reversed media box', fromCorners(420, 350, 20, 30), null, fromCorners(20, 30, 420, 350)],
        ['a disjoint crop', media, fromCorners(500, 400, 600, 500), media],
        ['a crop that only touches an edge', media, fromCorners(400, 0, 500, 320), media],
        ['a zero-area crop', media, fromCorners(40, 40, 40, 200), media],
        ['a non-finite crop', media, { x: 40, y: 0, width: NaN, height: 320 }, media],
        ['a missing media box', undefined, undefined, fromCorners(0, 0, 612, 792)],
        ['a zero-area media box', fromCorners(0, 0, 0, 320), undefined, fromCorners(0, 0, 612, 792)],
    ])('resolves %s', (_name, mediaBox, cropBox, expected) => {
        expect(resolveVisibleBox(mediaBox, cropBox)).toEqual(expected);
    });
});

describe('computePatchPlacement', () => {
    const bboxNorm = { x: 0.25, y: 0.125, w: 0.1, h: 0.05 };

    it('places a mark a quarter across a cropped page over the mark, not the media-box quarter', () => {
        const media: PdfBox = { x: 0, y: 0, width: 400, height: 320 };
        const visible = resolveVisibleBox(media, { x: 40, y: 0, width: 360, height: 320 });

        expect(computePatchPlacement(0, visible, bboxNorm).x).toBeCloseTo(130, 6);
        expect(computePatchPlacement(0, media, bboxNorm).x).toBeCloseTo(100, 6);
    });

    const pages: [string, PdfBox][] = [
        ['uncropped', { x: 0, y: 0, width: 600, height: 800 }],
        ['offset, asymmetric', { x: 37, y: -21, width: 350, height: 275 }],
    ];
    for (const [name, box] of pages) {
        it.each(ROTATIONS)(`lands every patch corner in display order on an ${name} page (rot %i)`, (rot) => {
            const { vw, vh } = rotatedViewportDims(rot, box.width, box.height);
            const placement = computePatchPlacement(rot, box, bboxNorm);
            expect(placement.rotateDeg).toBe(rot);

            const left = bboxNorm.x * vw;
            const right = (bboxNorm.x + bboxNorm.w) * vw;
            const top = bboxNorm.y * vh;
            const bottom = (bboxNorm.y + bboxNorm.h) * vh;
            expectPointsClose(
                imageCorners(placement).map((corner) => pdfToDisplay(rot, box, corner)),
                [
                    [left, bottom],
                    [right, bottom],
                    [right, top],
                    [left, top],
                ],
            );
        });
    }

    it.each<[PageRotation, PatchPlacement]>([
        [0, { x: 150, y: 660, width: 60, height: 40, rotateDeg: 0 }],
        [90, { x: 105, y: 200, width: 80, height: 30, rotateDeg: 90 }],
        [180, { x: 450, y: 140, width: 60, height: 40, rotateDeg: 180 }],
        [270, { x: 495, y: 600, width: 80, height: 30, rotateDeg: 270 }],
    ])('keeps the uncropped 600×800 placement unchanged (rot %i)', (rot, expected) => {
        const placement = computePatchPlacement(rot, { x: 0, y: 0, width: 600, height: 800 }, bboxNorm);
        expect(placement.rotateDeg).toBe(expected.rotateDeg);
        expect(placement.x).toBeCloseTo(expected.x, 6);
        expect(placement.y).toBeCloseTo(expected.y, 6);
        expect(placement.width).toBeCloseTo(expected.width, 6);
        expect(placement.height).toBeCloseTo(expected.height, 6);
    });
});

describe('rebuild', () => {
    const TINY_PNG = Uint8Array.from(
        Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
            'base64',
        ),
    );
    const MEDIA = [0, 0, 400, 320];
    const CROP = [40, 0, 400, 320];

    const makePdf = async (setBoxes: (page: PDFPage) => void): Promise<ArrayBuffer> => {
        const doc = await PDFDocument.create();
        const page = doc.addPage([400, 320]);
        setBoxes(page);
        return Uint8Array.from(await doc.save()).buffer;
    };

    const drawnImageOrigin = (doc: PDFDocument): Point => {
        const contents = doc.getPage(0).node.Contents();
        const streams =
            contents instanceof PDFArray ? contents.asArray().map((ref) => doc.context.lookup(ref)) : [contents];
        const text = streams
            .filter((stream) => stream instanceof PDFRawStream)
            .map((stream) => Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1'))
            .join('\n');
        let [a, b, c, d, e, f] = [1, 0, 0, 1, 0, 0];
        for (const match of text.slice(0, text.indexOf(' Do')).matchAll(/^(.+) cm$/gm)) {
            const [ma = 0, mb = 0, mc = 0, md = 0, me = 0, mf = 0] = (match[1] ?? '').split(' ').map(Number);
            [a, b, c, d, e, f] = [
                ma * a + mb * c,
                ma * b + mb * d,
                mc * a + md * c,
                mc * b + md * d,
                me * a + mf * c + e,
                me * b + mf * d + f,
            ];
        }
        return [e, f];
    };

    const rebuildWithPatch = async (bytes: ArrayBuffer) =>
        PDFDocument.load(
            await rebuild({
                bytes,
                patches: [{ page: 0, bboxNorm: { x: 0.25, y: 0.5, w: 0.05, h: 0.1 }, png: TINY_PNG }],
                stripAnnots: [],
            }),
        );

    it('draws over the mark when the page carries its own CropBox', async () => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node }) => node.set(PDFName.of('CropBox'), doc.context.obj(CROP))),
        );

        const [x, y] = drawnImageOrigin(out);
        expect(x).toBeCloseTo(130, 6);
        expect(y).toBeCloseTo(128, 6);
        const { node } = out.getPage(0);
        expect(String(node.get(PDFName.of('MediaBox')))).toBe('[ 0 0 400 320 ]');
        expect(String(node.get(PDFName.of('CropBox')))).toBe('[ 40 0 400 320 ]');
    });

    it('draws over the mark when both boxes are inherited, and leaves them on the parent', async () => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node }) => {
                const parent = doc.catalog.Pages();
                parent.set(PDFName.of('MediaBox'), doc.context.obj(MEDIA));
                parent.set(PDFName.of('CropBox'), doc.context.register(doc.context.obj(CROP)));
                node.delete(PDFName.of('MediaBox'));
            }),
        );

        expect(drawnImageOrigin(out)[0]).toBeCloseTo(130, 6);
        const { node } = out.getPage(0);
        expect(node.get(PDFName.of('MediaBox'))).toBeUndefined();
        expect(node.get(PDFName.of('CropBox'))).toBeUndefined();
        expect(String(out.catalog.Pages().lookup(PDFName.of('CropBox')))).toBe('[ 40 0 400 320 ]');
    });

    // PDF.js stops at the nearest entry even when it is null, so the parent's value must not apply.
    it.each<[string, unknown, Point]>([
        ['CropBox', CROP, [100, 128]],
        ['MediaBox', MEDIA, [153, 316.8]],
        ['Rotate', 90, [100, 128]],
    ])('does not inherit a %s the page sets to null', async (key, inherited, expected) => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node }) => {
                doc.catalog.Pages().set(PDFName.of(key), doc.context.obj(inherited as number));
                node.set(PDFName.of(key), PDFNull);
            }),
        );

        expectPointsClose([drawnImageOrigin(out)], [expected]);
    });

    it('does not inherit a root CropBox past a null on an intermediate Pages node', async () => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node, ref }) => {
                const root = doc.catalog.Pages();
                root.set(PDFName.of('CropBox'), doc.context.obj(CROP));
                const middle = doc.context.register(
                    doc.context.obj({
                        Type: 'Pages',
                        Kids: [ref],
                        Count: 1,
                        CropBox: null,
                        Parent: node.get(PDFName.of('Parent')),
                    }),
                );
                root.set(PDFName.of('Kids'), doc.context.obj([middle]));
                node.set(PDFName.of('Parent'), middle);
            }),
        );

        expectPointsClose([drawnImageOrigin(out)], [[100, 128]]);
    });

    it('still applies an inherited Rotate the page does not override', async () => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node }) => {
                doc.catalog.Pages().set(PDFName.of('Rotate'), doc.context.obj(90));
                node.set(PDFName.of('CropBox'), doc.context.obj(CROP));
            }),
        );

        expectPointsClose([drawnImageOrigin(out)], [[256, 80]]);
    });

    it.each([
        ['not an array', 'Nope'],
        ['short', [40, 0, 400]],
        ['non-numeric', [40, 0, 'Nope', 320]],
    ])('falls back to the MediaBox when the CropBox is %s', async (_name, crop) => {
        const out = await rebuildWithPatch(
            await makePdf(({ doc, node }) => node.set(PDFName.of('CropBox'), doc.context.obj(crop as string))),
        );

        expect(drawnImageOrigin(out)[0]).toBeCloseTo(100, 6);
    });
});
