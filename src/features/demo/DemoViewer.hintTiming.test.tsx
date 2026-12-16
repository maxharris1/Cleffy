import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DemoViewer } from '@/features/demo/DemoViewer';
import { useViewerStore } from '@/state/store';
import { ScribblerDb } from '@/sync/db';
import type * as DbModule from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import { useViewport } from '@/test/touchLayout';

interface FakePdfDoc {
    numPages: number;
    getPage: (pageNumber: number) => Promise<{
        getViewport: () => { width: number; height: number };
        render: () => { promise: Promise<void>; cancel: () => void };
    }>;
}

const makeFakeDoc = (): FakePdfDoc => ({
    numPages: 1,
    getPage: async () => ({
        getViewport: () => ({ width: 612, height: 792 }),
        render: () => ({ promise: Promise.resolve(), cancel: () => undefined }),
    }),
});

const deferredDoc = () => {
    let resolve!: (doc: FakePdfDoc) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<FakePdfDoc>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    promise.catch(() => undefined);
    return { promise, resolve, reject };
};

const h = vi.hoisted(() => ({
    db: null as ScribblerDb | null,
    pending: [] as Array<ReturnType<typeof deferredDoc>>,
}));

vi.mock('@/sync/db', async (importOriginal) => ({
    ...(await importOriginal<typeof DbModule>()),
    getDb: () => h.db,
}));

vi.mock('pdfjs-dist', () => ({
    PDFDataRangeTransport: class {},
    getDocument: () => {
        const next = h.pending.shift() ?? deferredDoc();
        return { promise: next.promise, destroy: async () => undefined };
    },
}));

vi.mock('@/features/viewer/pdf/pdfWorker', () => ({
    createPdfWorker: () => ({ destroy: () => undefined }),
}));

vi.mock('@/lib/webEvents', () => ({ track: vi.fn() }));

const MOUSE_HINT = 'Draw anywhere — Pencil, finger or mouse.';
const TOUCH_HINT = 'Draw anywhere with your finger. To scroll the page, tap Scroll in the toolbar.';

const hint = () => screen.queryByText(/^Draw anywhere/);

beforeEach(() => {
    h.db = new ScribblerDb(`demo-hint-timing-${crypto.randomUUID()}`);
    h.pending = [];
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect() {}
            unobserve() {}
        },
    );
    useViewerStore.setState({ penSeen: false, touchSeen: false, standMode: false });
    window.sessionStorage.clear();
    window.localStorage.clear();
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetInkRecoveryForTests();
    useViewerStore.getState().setFingerDraws(false);
    useViewerStore.setState({ penSeen: false, touchSeen: false, standMode: false });
});

describe('DemoViewer, hint timing with real PdfProvider and PdfViewport', () => {
    it('never names Scroll while the PDF is loading or after it fails to open', async () => {
        useViewport({ width: 390, coarse: true });
        const pdf = deferredDoc();
        h.pending.push(pdf);

        render(
            <MemoryRouter>
                <DemoViewer bytes={new ArrayBuffer(8)} />
            </MemoryRouter>,
        );

        await screen.findByText(/Loading score/);
        // Let the annotation store hydrate from Dexie while the PDF is still pending.
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
        });
        expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument();
        expect(hint()).not.toBeInTheDocument();

        await act(async () => pdf.reject(new Error('PDF unavailable')));

        await screen.findByText(/Could not open this PDF/);
        expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument();
        expect(hint()).not.toBeInTheDocument();
    });

    it('shows the touch hint once the score and toolbar are visible, and hides it if a reload enters loading', async () => {
        useViewport({ width: 390, coarse: true });
        const firstPdf = deferredDoc();
        const secondPdf = deferredDoc();
        h.pending.push(firstPdf, secondPdf);

        const { rerender } = render(
            <MemoryRouter>
                <DemoViewer bytes={new ArrayBuffer(8)} />
            </MemoryRouter>,
        );

        await screen.findByText(/Loading score/);
        expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument();
        expect(hint()).not.toBeInTheDocument();

        await act(async () => firstPdf.resolve(makeFakeDoc()));

        expect(await screen.findByRole('button', { name: 'Finger scrolls' })).toBeInTheDocument();
        const copy = await screen.findByText(/^Draw anywhere/);
        expect(copy.textContent).toBe(TOUCH_HINT);

        // Passing a new ArrayBuffer returns PdfProvider to loading and unmounts the toolbar.
        rerender(
            <MemoryRouter>
                <DemoViewer bytes={new ArrayBuffer(16)} />
            </MemoryRouter>,
        );

        await screen.findByText(/Loading score/);
        expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument();
        expect(hint()).not.toBeInTheDocument();

        await act(async () => secondPdf.resolve(makeFakeDoc()));

        expect(await screen.findByRole('button', { name: 'Finger scrolls' })).toBeInTheDocument();
        expect((await screen.findByText(/^Draw anywhere/)).textContent).toBe(TOUCH_HINT);
    });

    it('hides the touch hint while stand mode hides the toolbar, and restores it on exit', async () => {
        useViewport({ width: 390, coarse: true });
        const pdf = deferredDoc();
        h.pending.push(pdf);

        render(
            <MemoryRouter>
                <DemoViewer bytes={new ArrayBuffer(8)} />
            </MemoryRouter>,
        );

        await act(async () => pdf.resolve(makeFakeDoc()));
        expect(await screen.findByRole('button', { name: 'Finger scrolls' })).toBeInTheDocument();
        expect((await screen.findByText(/^Draw anywhere/)).textContent).toBe(TOUCH_HINT);

        act(() => useViewerStore.getState().setStandMode(true));

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument());
        expect(hint()).not.toBeInTheDocument();

        act(() => useViewerStore.getState().setStandMode(false));

        expect(await screen.findByRole('button', { name: 'Finger scrolls' })).toBeInTheDocument();
        expect((await screen.findByText(/^Draw anywhere/)).textContent).toBe(TOUCH_HINT);
    });

    it('waits for the score before showing the mouse hint on a fine pointer', async () => {
        useViewport({ width: 1280, coarse: false });
        const pdf = deferredDoc();
        h.pending.push(pdf);

        render(
            <MemoryRouter>
                <DemoViewer bytes={new ArrayBuffer(8)} />
            </MemoryRouter>,
        );

        await screen.findByText(/Loading score/);
        expect(hint()).not.toBeInTheDocument();

        await act(async () => pdf.resolve(makeFakeDoc()));

        const copy = await screen.findByText(/^Draw anywhere/);
        expect(copy.textContent).toBe(MOUSE_HINT);
        expect(screen.queryByRole('button', { name: 'Finger scrolls' })).not.toBeInTheDocument();
    });
});
