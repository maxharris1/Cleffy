import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { useEffect, useRef } from 'react';
import { trialTiming } from '@/lib/scoreTrial';
import { observePreview } from './firstPagePreview';

/** In parallel with the real render, on the authorized page and worker.
 * No second fetch, no retained canvas, no change to full-page completion. */
export const PageDraft = ({ doc }: { doc: PDFDocumentProxy }) => {
    const ref = useRef<HTMLCanvasElement | null>(null);
    useEffect(() => {
        const canvas = ref.current;
        if (!canvas) return;
        let active = true;
        let task: RenderTask | undefined;
        trialTiming('draft-start');
        void (async () => {
            const page = await doc.getPage(1);
            if (!active) return;
            const bounds = page.getViewport({ scale: 1 });
            const scale = 320 / Math.max(bounds.width, bounds.height);
            if (!Number.isFinite(scale) || scale <= 0) return;
            const viewport = page.getViewport({ scale });
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            task = page.render({ canvas, canvasContext: ctx, viewport, background: 'white' });
            await task.promise;
            if (!active || ctx.isContextLost?.()) return;
            canvas.style.visibility = 'visible';
            trialTiming('draft-ready');
            observePreview(canvas);
        })().catch(() => {
            if (active) trialTiming('draft-miss');
        });
        return () => {
            active = false;
            task?.cancel();
            canvas.width = canvas.height = 0;
        };
    }, [doc]);
    return (
        <canvas
            ref={ref}
            data-page-preview=""
            aria-hidden="true"
            style={{ visibility: 'hidden' }}
            className="pointer-events-none absolute inset-0 h-full w-full"
        />
    );
};
