import { getStrokeOutlinePoints, getStrokePoints } from 'perfect-freehand';

import { canvasFont, SYSTEM_FONT_FAMILY } from '@/features/import/textFit';
import { ensureMusicFontLoaded, isMusicFontReady, textDrawSpec, textNoteLines } from '@/features/viewer/ink/musicFont';
import { isTextPayload, type Annotation, type StrokePayload } from '@/types/models';

/** Ink alpha/composite for the highlighter so it reads over dark scans. */
export const HIGHLIGHT_ALPHA = 0.35;

export const FREEHAND_OPTIONS = {
    thinning: 0.55,
    smoothing: 0.5,
    streamline: 0.4,
} as const;

/**
 * Outline polygon → smooth SVG path string (quadratic midpoint curves).
 * Adapted from the perfect-freehand README — the library does not export it.
 * Emits EXPLICIT `Q` segments only (no `T` shorthand): pdf-lib's SVG path
 * parser mangles smooth-continuation commands. This feeds the PDF export
 * worker; `outlinePath` is the same curve for the canvas, and the two must stay
 * the same so screen ink and exported ink are geometrically identical.
 */
export const getSvgPathFromStroke = (points: number[][]): string => {
    const len = points.length;
    if (len < 4) {
        return '';
    }
    const px = (i: number): number => points[i % len]?.[0] ?? 0;
    const py = (i: number): number => points[i % len]?.[1] ?? 0;
    const mid = (i: number): [number, number] => [(px(i) + px(i + 1)) / 2, (py(i) + py(i + 1)) / 2];

    const [m0x, m0y] = mid(0);
    let result = `M${m0x.toFixed(2)},${m0y.toFixed(2)}`;
    for (let i = 1; i <= len; i++) {
        const [mx, my] = mid(i);
        result += ` Q${px(i).toFixed(2)},${py(i).toFixed(2)} ${mx.toFixed(2)},${my.toFixed(2)}`;
    }
    result += ' Z';
    return result;
};

/** `getSvgPathFromStroke` as a Path2D, without writing and parsing the string (most of a build's cost). */
export const outlinePath = (points: number[][]): Path2D => {
    const path = new Path2D();
    const len = points.length;
    if (len < 4) {
        return path;
    }
    const px = (i: number): number => points[i % len]?.[0] ?? 0;
    const py = (i: number): number => points[i % len]?.[1] ?? 0;
    path.moveTo((px(0) + px(1)) / 2, (py(0) + py(1)) / 2);
    for (let i = 1; i <= len; i++) {
        path.quadraticCurveTo(px(i), py(i), (px(i) + px(i + 1)) / 2, (py(i) + py(i + 1)) / 2);
    }
    path.closePath();
    return path;
};

/** Unflatten [x,y,p,…] into perfect-freehand input, scaled to page pixels. */
export const strokeInputPoints = (payload: StrokePayload, pageWpx: number, pageHpx: number): number[][] => {
    const out: number[][] = [];
    for (let i = 0; i < payload.pts.length - 2; i += 3) {
        out.push([(payload.pts[i] ?? 0) * pageWpx, (payload.pts[i + 1] ?? 0) * pageHpx, payload.pts[i + 2] ?? 0.5]);
    }
    return out;
};

/** A fill path, the page pixel size it was built at, and the page widths it may be scaled to. */
interface BuiltPath {
    path: Path2D;
    width: number;
    height: number;
    /** Scaled to any width from `minWidth` up to (not including) `maxWidth`, it is what a build there gives. */
    minWidth: number;
    maxWidth: number;
}

/** perfect-freehand leaves out the points this close to a stroke's end, in px whatever the stroke's size. */
const END_SKIP_PX = 3;

const buildPath = (payload: StrokePayload, pageWpx: number, pageHpx: number): BuiltPath => {
    const options = {
        ...FREEHAND_OPTIONS,
        size: Math.max(1, payload.w * pageWpx),
        simulatePressure: payload.sp === 1,
    };
    const points = getStrokePoints(strokeInputPoints(payload, pageWpx, pageHpx), options);
    const built = { path: outlinePath(getStrokeOutlinePoints(points, options)), width: pageWpx, height: pageHpx };
    if (payload.w * pageWpx < 1 || payload.pts.length <= 3) {
        // The 1px minimum width, and a dot's length, are fixed in px: this size only.
        return { ...built, minWidth: pageWpx, maxWidth: pageWpx };
    }
    // Everything else about the outline scales with the page, so it holds for
    // the widths at which the same points are left out at the end.
    let minWidth = 1 / payload.w;
    let maxWidth = Infinity;
    const length = points.at(-1)?.runningLength ?? 0;
    for (let i = points.length - 2; i >= 0; i--) {
        const toEnd = length - points[i]!.runningLength;
        const crossing = (pageWpx * END_SKIP_PX) / toEnd;
        if (toEnd >= END_SKIP_PX) {
            minWidth = Math.max(minWidth, crossing);
            break;
        }
        maxWidth = crossing;
    }
    return { ...built, minWidth, maxWidth };
};

/** Build the fill path for a stroke/highlight at a given page pixel size. */
export const buildStrokePath = (payload: StrokePayload, pageWpx: number, pageHpx: number): Path2D =>
    buildPath(payload, pageWpx, pageHpx).path;

const fits = (built: BuiltPath, pageWpx: number, pageHpx: number): boolean => {
    if (built.width === pageWpx && built.height === pageHpx) {
        return true;
    }
    // Canvas sizes are floored to whole px, so one page's shape is off by up to a px a side.
    const wobble = 1 / Math.min(pageWpx, pageHpx) + 1 / Math.min(built.width, built.height);
    const shape = (built.height * pageWpx) / (built.width * pageHpx);
    return pageWpx >= built.minWidth && pageWpx < built.maxWidth && Math.abs(shape - 1) <= wobble;
};

/**
 * Stroke paths by annotation id, valid for one version of the mark on one page
 * shape. Building a path is what a repaint costs, so a page repaint must find
 * its marks here, and at a new zoom too: a path is reused, scaled, at every
 * width where a build would give the same outline (BuiltPath), and rebuilt
 * where it would not. A page's shape can change under a loaded document while
 * its pdf is still streaming; an outline is as thick across as down only for
 * the shape it was built for, so that rebuilds too. Entries are dropped by
 * `retainOnly` after a full repaint, so the cache holds what the page shows
 * and nothing it no longer does.
 */
export class StrokePathCache {
    private cache = new Map<string, BuiltPath & { version: string }>();

    get(annotation: Annotation, pageWpx: number, pageHpx: number): BuiltPath | null {
        if (isTextPayload(annotation.payload)) {
            return null;
        }
        const hit = this.cache.get(annotation.id);
        if (hit && hit.version === annotation.updatedAt && fits(hit, pageWpx, pageHpx)) {
            return hit;
        }
        const built = { ...buildPath(annotation.payload, pageWpx, pageHpx), version: annotation.updatedAt };
        this.cache.set(annotation.id, built);
        return built;
    }

    /** Forget every mark not in `ids`. */
    retainOnly(ids: ReadonlySet<string>): void {
        for (const id of this.cache.keys()) {
            if (!ids.has(id)) {
                this.cache.delete(id);
            }
        }
    }

    get size(): number {
        return this.cache.size;
    }
}

const samePayloadValue = (a: unknown, b: unknown): boolean => {
    if (a === b) {
        return true;
    }
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
};

/**
 * True when two versions of a mark draw identically: same id, kind, colour and
 * payload. Most store notifications change nothing on screen — the server's
 * ack stamping createdBy, the realtime echo of this device's own stroke with a
 * new seq — and the ink layer uses this to skip them.
 */
export const sameInk = (a: Annotation, b: Annotation): boolean => {
    if (a === b) {
        return true;
    }
    if (a.id !== b.id || a.kind !== b.kind || a.color !== b.color) {
        return false;
    }
    if (a.payload === b.payload) {
        return true;
    }
    const pa = a.payload as unknown as Record<string, unknown>;
    const pb = b.payload as unknown as Record<string, unknown>;
    const keys = Object.keys(pa);
    if (keys.length !== Object.keys(pb).length) {
        return false;
    }
    return keys.every((key) => samePayloadValue(pa[key], pb[key]));
};

/** Draw one annotation onto a page-sized canvas context (bitmap px coords). */
export const drawAnnotation = (
    ctx: CanvasRenderingContext2D,
    annotation: Annotation,
    pageWpx: number,
    pageHpx: number,
    cache?: StrokePathCache,
): void => {
    if (isTextPayload(annotation.payload)) {
        const { x, y, text, size, hw } = annotation.payload;
        const fontPx = Math.max(6, size * pageWpx);
        let spec = textDrawSpec(text, hw === 1, annotation.payload);
        if (spec.music && !isMusicFontReady()) {
            // Canvas never triggers a CSS font load; ask for it and draw the
            // ASCII spelling meanwhile (the ready hook repaints the page).
            void ensureMusicFontLoaded();
            spec = { family: SYSTEM_FONT_FAMILY, style: 'italic', glyphs: text, music: false };
        }
        ctx.save();
        ctx.fillStyle = annotation.color;
        ctx.font = canvasFont(spec, fontPx);
        ctx.textBaseline = 'top';
        // Wrapped at the page's right edge, as the editor wrapped it.
        const lines = textNoteLines(annotation.payload, spec);
        lines.forEach((line, i) => {
            ctx.fillText(line, x * pageWpx, y * pageHpx + i * fontPx * 1.25);
        });
        ctx.restore();
        return;
    }

    const cached = cache?.get(annotation, pageWpx, pageHpx);
    ctx.save();
    if (annotation.kind === 'highlight') {
        ctx.globalAlpha = HIGHLIGHT_ALPHA;
        ctx.globalCompositeOperation = 'multiply';
    }
    ctx.fillStyle = annotation.color;
    if (cached) {
        ctx.scale(pageWpx / cached.width, pageHpx / cached.height);
    }
    ctx.fill(cached?.path ?? buildStrokePath(annotation.payload, pageWpx, pageHpx));
    ctx.restore();
};
