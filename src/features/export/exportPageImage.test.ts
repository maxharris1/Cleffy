// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadExportMarks } from '@/features/export/exportAnnotations';
import { buildAnnotatedPagePng } from '@/features/export/exportPageImage';
import { createPdfWorker } from '@/features/viewer/pdf/pdfWorker';
import { installStaleChunkRecovery, resetStaleChunkStateForTests } from '@/lib/staleChunk';

const getDocument = vi.hoisted(() => vi.fn());
vi.mock('pdfjs-dist', () => ({ getDocument }));
vi.mock('@/features/viewer/pdf/pdfWorker', () => ({ createPdfWorker: vi.fn() }));
vi.mock('@/features/export/exportAnnotations', () => ({
    loadExportMarks: vi.fn(),
    exportNotice: () => null,
}));

const render = vi.fn(() => ({ promise: Promise.resolve() }));
const getPage = vi.fn(() =>
    Promise.resolve({
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
        render,
    }),
);
const destroyTask = vi.fn(() => Promise.resolve());
const worker = { destroy: vi.fn() };
const reload = vi.fn();
let uninstall: () => void;

const build = () => buildAnnotatedPagePng('doc', new ArrayBuffer(8), 1, 'Minuet in G', 'ana');

beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    resetStaleChunkStateForTests();
    uninstall = installStaleChunkRecovery(window, reload);
    vi.mocked(loadExportMarks).mockResolvedValue({ annotations: [] } as never);
    vi.mocked(createPdfWorker).mockReturnValue(worker as never);
    getDocument.mockReturnValue({ promise: Promise.resolve({ getPage }), destroy: destroyTask });
    // jsdom has no canvas.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['png'])));
});

afterEach(() => {
    uninstall();
    resetStaleChunkStateForTests();
    vi.doMock('pdfjs-dist', () => ({ getDocument }));
    vi.restoreAllMocks();
});

describe('buildAnnotatedPagePng', () => {
    it('loads pdf.js, draws the asked-for page and shuts the worker down', async () => {
        const file = await build();

        expect(file.name).toBe('Minuet in G p2.png');
        expect(file.type).toBe('image/png');
        expect(getDocument).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ worker }));
        expect(getPage).toHaveBeenCalledExactlyOnceWith(2);
        expect(render).toHaveBeenCalledOnce();
        expect(destroyTask).toHaveBeenCalledOnce();
        expect(worker.destroy).toHaveBeenCalledOnce();
    });

    it('rejects when the pdf.js chunk is gone, without reloading the page that holds the ink', async () => {
        const error = new TypeError('Failed to fetch dynamically imported module: https://x/assets/pdf-old.js');
        // As Vite's preload helper does: the event, then a rejection with the same error.
        // A thenable, because Vitest wraps an error the factory itself throws.
        const failImport = () => {
            window.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: error }));
            return Promise.reject(error);
        };
        vi.doMock('pdfjs-dist', () => ({ then: failImport }) as never);

        await expect(build()).rejects.toBe(error);
        // The recovery decides one task after the event.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reload).not.toHaveBeenCalled();
        expect(createPdfWorker).not.toHaveBeenCalled();
    });
});
