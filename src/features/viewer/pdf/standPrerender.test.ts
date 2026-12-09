// @vitest-environment jsdom
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PageLayout } from '@/features/viewer/geometry';
import { clearPrerenderedPages, prerenderPdfPage, takePrerenderedCanvas } from '@/features/viewer/pdf/standPrerender';

const LAYOUT: PageLayout = {
    width: 600,
    height: 800,
    top: 0,
    left: 0,
};

const makeDoc = (): PDFDocumentProxy =>
    ({
        getPage: vi.fn(async () => ({
            getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
            render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        })),
    }) as unknown as PDFDocumentProxy;

describe('standPrerender', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders into a bounded offscreen cache, pops once, and evicts oldest past 2 entries', async () => {
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            drawImage: vi.fn(),
        } as unknown as CanvasRenderingContext2D);

        const doc = makeDoc();
        prerenderPdfPage(doc, 1, LAYOUT, 1, 1);
        await vi.waitFor(() => expect(doc.getPage).toHaveBeenCalledWith(2));

        // Second entry + third entry triggers eviction of page 1 (cap = 2).
        prerenderPdfPage(doc, 2, LAYOUT, 1, 1);
        prerenderPdfPage(doc, 3, LAYOUT, 1, 1);
        await vi.waitFor(() => expect(doc.getPage).toHaveBeenCalledTimes(3));
        await Promise.resolve();

        expect(takePrerenderedCanvas(doc, 1, 1)).toBeNull();
        const hit2 = takePrerenderedCanvas(doc, 2, 1);
        expect(hit2).not.toBeNull();
        expect(hit2?.width).toBe(600);
        // Pop is one-shot.
        expect(takePrerenderedCanvas(doc, 2, 1)).toBeNull();

        clearPrerenderedPages(doc);
        expect(takePrerenderedCanvas(doc, 3, 1)).toBeNull();
    });
});
