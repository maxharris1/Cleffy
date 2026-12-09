import { RenderingCancelledException, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';

import { bitmapDims, type PageLayout } from '@/features/viewer/geometry';

/**
 * Small per-document offscreen bitmap cache for Stand Mode's next page/spread.
 * Pre-renders the upcoming page(s) in the background so Bluetooth pedal or tap
 * page turns blit a ready bitmap onto the visible canvas in <1 ms instead of
 * waiting for pdf.js decode + operator-list replay.
 *
 * Strictly bounded (2 canvases per document) and zeroes evicted backing stores
 * so iOS Safari memory budgets stay intact.
 */
const MAX_CACHED_PER_DOC = 2;
const cache = new WeakMap<PDFDocumentProxy, Map<string, HTMLCanvasElement>>();

const cacheKey = (pageIndex: number, pxPerBase: number): string => `${pageIndex}:${Math.round(pxPerBase * 1000)}`;

const docMap = (doc: PDFDocumentProxy): Map<string, HTMLCanvasElement> => {
    let map = cache.get(doc);
    if (!map) {
        map = new Map();
        cache.set(doc, map);
    }
    return map;
};

const releaseCanvas = (canvas: HTMLCanvasElement): void => {
    canvas.width = 0;
    canvas.height = 0;
};

/** Pop a pre-rendered canvas for `(doc, pageIndex, pxPerBase)` if ready. */
export const takePrerenderedCanvas = (
    doc: PDFDocumentProxy,
    pageIndex: number,
    pxPerBase: number,
): HTMLCanvasElement | null => {
    const map = cache.get(doc);
    if (!map) {
        return null;
    }
    const key = cacheKey(pageIndex, pxPerBase);
    const hit = map.get(key) ?? null;
    if (hit) {
        map.delete(key);
    }
    return hit;
};

/**
 * Render `pageIndex` onto an offscreen canvas at `(scale, pixelRatio)` for
 * instant Stand Mode page turns. Returns a cancel function.
 */
export const prerenderPdfPage = (
    doc: PDFDocumentProxy,
    pageIndex: number,
    layout: PageLayout,
    scale: number,
    pixelRatio: number,
): (() => void) => {
    if (typeof document === 'undefined' || typeof doc.getPage !== 'function') {
        return () => undefined;
    }
    const dims = bitmapDims(layout, scale, pixelRatio);
    const key = cacheKey(pageIndex, dims.pxPerBase);
    if (cache.get(doc)?.has(key)) {
        return () => undefined;
    }

    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let offscreen: HTMLCanvasElement | null = null;

    void (async () => {
        try {
            const page = await doc.getPage(pageIndex + 1);
            if (cancelled) {
                return;
            }
            const viewport = page.getViewport({ scale: dims.pxPerBase });
            offscreen = document.createElement('canvas');
            offscreen.width = Math.floor(viewport.width);
            offscreen.height = Math.floor(viewport.height);
            const ctx = offscreen.getContext('2d');
            if (!ctx || typeof ctx.drawImage !== 'function') {
                releaseCanvas(offscreen);
                offscreen = null;
                return;
            }
            renderTask = page.render({
                canvasContext: ctx,
                viewport,
                canvas: offscreen,
                background: 'rgba(255,255,255,1)',
            });
            await renderTask.promise;
            if (cancelled) {
                if (offscreen) {
                    releaseCanvas(offscreen);
                    offscreen = null;
                }
                return;
            }
            const map = docMap(doc);
            const existing = map.get(key);
            if (existing) {
                releaseCanvas(existing);
                map.delete(key);
            }
            while (map.size >= MAX_CACHED_PER_DOC) {
                const oldestKey = map.keys().next().value;
                if (oldestKey === undefined) {
                    break;
                }
                const oldest = map.get(oldestKey);
                map.delete(oldestKey);
                if (oldest) {
                    releaseCanvas(oldest);
                }
            }
            map.set(key, offscreen);
            offscreen = null;
        } catch (err) {
            if (offscreen) {
                releaseCanvas(offscreen);
                offscreen = null;
            }
            if (!(err instanceof RenderingCancelledException) && !cancelled) {
                // Best-effort prefetch; PageView will render normally on turn.
            }
        }
    })();

    return () => {
        cancelled = true;
        renderTask?.cancel();
        if (offscreen) {
            releaseCanvas(offscreen);
            offscreen = null;
        }
    };
};

/** Release all cached offscreen canvases for a document (e.g. when leaving stand mode). */
export const clearPrerenderedPages = (doc: PDFDocumentProxy | null): void => {
    if (!doc) {
        return;
    }
    const map = cache.get(doc);
    if (!map) {
        return;
    }
    for (const canvas of map.values()) {
        releaseCanvas(canvas);
    }
    map.clear();
};
