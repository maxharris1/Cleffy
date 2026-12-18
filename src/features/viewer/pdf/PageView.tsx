import { RenderingCancelledException, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import { memo, useEffect, useRef, useState } from 'react';

import { bitmapDims, INK_MAX_DPR, type PageLayout } from '@/features/viewer/geometry';
import type { CanvasRegistry } from '@/features/viewer/ink/CanvasRegistry';
import { takePrerenderedCanvas } from '@/features/viewer/pdf/standPrerender';
import { PageDraft } from './PageDraft';
import { observePreview } from './firstPagePreview';
import { rememberPage, restorePage } from './recentPage';
import { scoreTrial, trialTiming } from '@/lib/scoreTrial';
import { perfImportSummaryIfDev, perfMark } from '@/lib/perf';

export interface PageViewProps {
    doc: PDFDocumentProxy;
    pageIndex: number;
    layout: PageLayout;
    scale: number;
    /**
     * Backing pixels per CSS pixel for the PDF raster — the device ratio,
     * already reduced by the viewport's bitmap budget. Ink canvases use at
     * most INK_MAX_DPR of it.
     */
    pixelRatio: number;
    registry: CanvasRegistry;
    /** Already-decoded cover image URL shown beneath Page 1 until the first PDF raster finishes. */
    previewSrc?: string;
    draft?: boolean;
    recentKey?: string;
    /** Let the viewport start offscreen work after a visible page settles. */
    onRasterSettled?: () => void;
}

/**
 * One page of the score: a three-canvas stack (plan §canvas/input) —
 * 1. pdf canvas: pdf.js raster, redrawn only when the settled scale changes;
 * 2. committed canvas: all committed annotations, repainted by InkController;
 * 3. live canvas: the in-flight stroke (local or remote), cleared per frame.
 * Positioned absolutely by the parent in scaled CSS px.
 */
export const PageView = memo((props: PageViewProps) => {
    const { doc, pageIndex, layout, scale, pixelRatio, registry, previewSrc, recentKey, onRasterSettled } = props;
    const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const hasPaintedRef = useRef(false);
    const opaque = scoreTrial === 'raster' && pageIndex === 0;
    const [painted, setPainted] = useState(false);
    const [renderFailed, setRenderFailed] = useState(false);

    // Free PDF canvas backing store on unmount (required on iOS Safari).
    useEffect(() => {
        const canvas = pdfCanvasRef.current;
        return () => {
            if (canvas) {
                if (canvas.dataset.pageIndex === '0') trialTiming('canvas-detach');
                canvas.width = 0;
                canvas.height = 0;
            }
            hasPaintedRef.current = false;
        };
    }, []);

    // Streaming discovers page sizes in batches. A sibling changing size
    // can move this page without changing a single pixel of its raster or ink.
    const { width, height } = layout;
    // pdf.js raster (instant blit from standPrerender if available; double-buffered
    // on resizes/zoom settles so the page never flashes white).
    useEffect(() => {
        const canvas = pdfCanvasRef.current;
        if (!canvas) {
            return;
        }
        let renderTask: RenderTask | null = null;
        let paintFrame: number | null = null;
        let offscreen: HTMLCanvasElement | null = null;
        let cancelled = false;
        setRenderFailed(false);

        const dims = bitmapDims({ width, height }, scale, pixelRatio);
        // The first context creation controls the backing store. An opaque
        // canvas starts black so keep it behind the existing paper/preview
        // until the first raster is complete, including asynchronous scans.
        const initialCtx = opaque ? canvas.getContext('2d', { alpha: false }) : canvas.getContext('2d');
        if (
            pageIndex === 0 &&
            recentKey &&
            initialCtx &&
            !hasPaintedRef.current &&
            restorePage(recentKey, dims.pxPerBase, canvas, initialCtx)
        ) {
            trialTiming('page-restored');
            hasPaintedRef.current = true;
            setPainted(true);
            onRasterSettled?.();
            const frame = requestAnimationFrame(() => perfMark('pdf-page1-painted'));
            return () => cancelAnimationFrame(frame);
        }
        const pre = takePrerenderedCanvas(doc, pageIndex, dims.pxPerBase);
        if (pre && initialCtx && typeof initialCtx.drawImage === 'function') {
            canvas.width = pre.width;
            canvas.height = pre.height;
            initialCtx.drawImage(pre, 0, 0);
            pre.width = 0;
            pre.height = 0;
            hasPaintedRef.current = true;
            setPainted(true);
            onRasterSettled?.();
            return;
        }
        if (pre) {
            pre.width = 0;
            pre.height = 0;
        }

        (async () => {
            try {
                const page = await doc.getPage(pageIndex + 1);
                if (cancelled) {
                    return;
                }
                const viewport = page.getViewport({ scale: dims.pxPerBase });
                const targetWidth = Math.floor(viewport.width);
                const targetHeight = Math.floor(viewport.height);
                const visibleCtx = canvas.getContext('2d');
                if (!visibleCtx) {
                    onRasterSettled?.();
                    return;
                }
                const canDoubleBuffer = hasPaintedRef.current && typeof visibleCtx.drawImage === 'function';
                let drawCanvas = canvas;
                let drawCtx = visibleCtx;
                if (canDoubleBuffer) {
                    offscreen = document.createElement('canvas');
                    offscreen.width = targetWidth;
                    offscreen.height = targetHeight;
                    const offCtx = offscreen.getContext('2d');
                    if (offCtx) {
                        drawCanvas = offscreen;
                        drawCtx = offCtx;
                    } else {
                        offscreen.width = 0;
                        offscreen.height = 0;
                        offscreen = null;
                    }
                }
                if (!offscreen) {
                    canvas.width = targetWidth;
                    canvas.height = targetHeight;
                }
                // PDFs without an explicit background are transparent — paint the
                // paper white ourselves so scans and vector pages look the same.
                if (pageIndex === 0) trialTiming('raster-start');
                renderTask = page.render({
                    canvasContext: drawCtx,
                    viewport,
                    canvas: drawCanvas,
                    background: 'rgba(255,255,255,1)',
                });
                await renderTask.promise;
                if (cancelled) {
                    return;
                }
                if (offscreen) {
                    canvas.width = targetWidth;
                    canvas.height = targetHeight;
                    visibleCtx.drawImage(offscreen, 0, 0);
                    offscreen.width = 0;
                    offscreen.height = 0;
                    offscreen = null;
                }
                hasPaintedRef.current = true;
                setPainted(true);
                onRasterSettled?.();
                if (pageIndex === 0) {
                    trialTiming('raster-done');
                    paintFrame = requestAnimationFrame(() => {
                        perfMark('pdf-page1-painted');
                        perfImportSummaryIfDev();
                        if (recentKey) rememberPage(recentKey, dims.pxPerBase, canvas);
                    });
                }
            } catch (err) {
                if (!(err instanceof RenderingCancelledException) && !cancelled) {
                    // Leave the canvas blank but surface a product-level failure.
                    console.warn(`PDF page ${pageIndex + 1} failed to render`, err);
                    setRenderFailed(true);
                    onRasterSettled?.();
                }
            }
        })();

        return () => {
            cancelled = true;
            renderTask?.cancel();
            if (paintFrame !== null) {
                cancelAnimationFrame(paintFrame);
            }
            if (offscreen) {
                offscreen.width = 0;
                offscreen.height = 0;
                offscreen = null;
            }
        };
    }, [doc, pageIndex, width, height, scale, pixelRatio, onRasterSettled, opaque, recentKey]);

    // Annotation canvases: sized like the raster but at ink resolution, then
    // registered — the ink controller listens on the registry and paints
    // committed strokes scaled to whatever size the canvas has.
    useEffect(() => {
        const committed = committedCanvasRef.current;
        const live = liveCanvasRef.current;
        if (!committed || !live) {
            return;
        }
        const dims = bitmapDims({ width, height }, scale, Math.min(pixelRatio, INK_MAX_DPR));
        committed.width = dims.width;
        committed.height = dims.height;
        live.width = dims.width;
        live.height = dims.height;
        registry.register(pageIndex, { committed, live });

        return () => {
            registry.unregister(pageIndex);
            committed.width = 0;
            committed.height = 0;
            live.width = 0;
            live.height = 0;
        };
    }, [registry, pageIndex, width, height, scale, pixelRatio]);

    return (
        <div
            className="absolute bg-white shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_20px_40px_-24px_rgba(28,25,23,0.5)] sm:shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_30px_60px_-30px_rgba(28,25,23,0.45)]"
            style={{
                top: layout.top * scale,
                left: layout.left * scale,
                width: layout.width * scale,
                height: layout.height * scale,
            }}
        >
            {previewSrc && !painted ? (
                <img
                    src={previewSrc}
                    onLoad={scoreTrial === 'cover' ? (event) => observePreview(event.currentTarget) : undefined}
                    alt=""
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 h-full w-full object-cover object-top"
                />
            ) : null}
            <canvas
                ref={pdfCanvasRef}
                style={
                    (opaque || (scoreTrial === 'cover' && previewSrc)) && !painted && !renderFailed
                        ? { visibility: 'hidden' }
                        : undefined
                }
                className="absolute inset-0 h-full w-full"
                data-page-index={pageIndex}
            />
            {props.draft && pageIndex === 0 && !painted && !renderFailed ? <PageDraft doc={doc} /> : null}
            <canvas ref={committedCanvasRef} className="absolute inset-0 h-full w-full" data-ink-layer="committed" />
            <canvas ref={liveCanvasRef} className="absolute inset-0 h-full w-full" data-ink-layer="live" />
            {renderFailed ? (
                <div
                    className="absolute inset-0 z-10 flex items-center justify-center bg-white/90 p-4 text-center"
                    role="alert"
                >
                    <p className="text-sm text-red-700">Page {pageIndex + 1} couldn&apos;t render</p>
                </div>
            ) : null}
        </div>
    );
});

PageView.displayName = 'PageView';
