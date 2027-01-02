import { normToPdfPoint, rotatedViewportDims, type PageRotation } from '@/features/export/pdfMapping';

/**
 * Where a cleanup patch lands in PDF user space. Patch pixels are in
 * ROTATED-viewport orientation (as displayed); pdf-lib's drawImage rotates
 * CCW around the anchor, so for every rotation the anchor is the patch's
 * DISPLAY-space bottom-left corner mapped through normToPdfPoint, with
 * rotate = the page rotation. (Same anchor-in-display-space strategy as
 * exportWorker's drawText; verified against the pdfMapping fixtures.)
 */
export interface PatchPlacement {
    x: number;
    y: number;
    width: number;
    height: number;
    rotateDeg: PageRotation;
}

/** A PDF user-space rect; negative dimensions mean reversed corner order. */
export interface PdfBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

const US_LETTER: PdfBox = { x: 0, y: 0, width: 612, height: 792 };

const normalizeBox = (box: PdfBox | null | undefined): PdfBox | null => {
    if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite)) {
        return null;
    }
    const width = Math.abs(box.width);
    const height = Math.abs(box.height);
    if (width === 0 || height === 0) {
        return null;
    }
    return { x: Math.min(box.x, box.x + box.width), y: Math.min(box.y, box.y + box.height), width, height };
};

/**
 * The page area PDF.js displays (`Page.view`), which patch coordinates are
 * normalized against: CropBox ∩ MediaBox, or the MediaBox when the crop is
 * missing, invalid or outside it. PDF.js reads a missing MediaBox as US Letter.
 */
export const resolveVisibleBox = (
    mediaBox: PdfBox | null | undefined,
    cropBox: PdfBox | null | undefined,
): PdfBox => {
    const media = normalizeBox(mediaBox) ?? US_LETTER;
    const crop = normalizeBox(cropBox);
    if (!crop) {
        return media;
    }
    const x = Math.max(media.x, crop.x);
    const y = Math.max(media.y, crop.y);
    const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
    const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : media;
};

export const computePatchPlacement = (
    rot: PageRotation,
    visibleBox: PdfBox,
    bboxNorm: { x: number; y: number; w: number; h: number },
): PatchPlacement => {
    const { vw, vh } = rotatedViewportDims(rot, visibleBox.width, visibleBox.height);
    const [x, y] = normToPdfPoint(rot, visibleBox.width, visibleBox.height, bboxNorm.x, bboxNorm.y + bboxNorm.h);
    return {
        x: visibleBox.x + x,
        y: visibleBox.y + y,
        width: bboxNorm.w * vw,
        height: bboxNorm.h * vh,
        rotateDeg: rot,
    };
};
