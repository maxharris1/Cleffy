import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InkController } from '@/features/viewer/ink/InkController';
import { LessonPageSurface } from '@/features/viewer/lessonPage/LessonPageSurface';
import { drawStroke, mockPageViewport, pen, teacherStroke } from '@/features/viewer/lessonPage/lessonPageTestUtils';
import * as paperModule from '@/features/viewer/lessonPage/paperPdf';
import { useLessonPageStore } from '@/features/viewer/lessonPage/useLessonPageStore';
import {
    ViewerBackendProvider,
    type ViewerBackend,
    type ViewerSyncHandle,
} from '@/features/viewer/ViewerBackendContext';
import type { TypedSupabaseClient } from '@/lib/supabase';
import { useViewerStore } from '@/state/store';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { SyncEngine, type AnnotationsApi } from '@/sync/syncEngine';
import type { AnnotationRow, LessonPageRow } from '@/types/database';

// pdf.js does not run in jsdom: the paper is laid out, never drawn.
vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes: [{ width: 612, height: 792 }], status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PdfProvider', () => ({
    PdfProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => <div data-testid="paper" /> }));
vi.mock('@/features/viewer/lessonPage/paperPdf', async (importOriginal) => {
    const actual = await importOriginal<typeof paperModule>();
    return { ...actual, paperPdf: vi.fn(actual.paperPdf) };
});

beforeEach(mockPageViewport);

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const lessonPage = (docId: string): LessonPageRow => ({
    id: crypto.randomUUID(),
    document_id: docId,
    student_user_id: 'student-1',
    author_id: 'teacher-1',
    noted_on: '2026-12-15',
    position: 1,
    paper: 'staff',
    student_can_draw: false,
    shared: true,
    title: null,
    last_written_at: null,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
});

const Surface = ({
    page,
    handle,
    readOnly = false,
}: {
    page: LessonPageRow;
    handle: ViewerSyncHandle | null;
    readOnly?: boolean;
}) => (
    <LessonPageSurface page={page} store={useLessonPageStore(page, 'teacher-1')} handle={handle} readOnly={readOnly} />
);

const setup = (
    handle: ViewerSyncHandle | null = null,
    db = new ScribblerDb(`surface-test-${crypto.randomUUID()}`),
    docId = crypto.randomUUID(),
    readOnly = false,
) => {
    const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
    const page = lessonPage(docId);
    const view = render(
        <ViewerBackendProvider value={backend}>
            <Surface key={page.id} page={page} handle={handle} readOnly={readOnly} />
        </ViewerBackendProvider>,
    );
    return { db, docId, page, ...view };
};

describe('LessonPageSurface', { timeout: 20_000 }, () => {
    it("saves a stroke drawn on the page with the page's id and never on the score", async () => {
        const { db, docId, page, findByTestId } = setup();
        await findByTestId('paper', undefined, { timeout: 15_000 });
        act(() => useViewerStore.getState().setTool('pen'));

        drawStroke();

        await waitFor(async () => expect(await db.annotations.count()).toBe(1));
        const [row] = await db.annotations.toArray();
        expect(row).toMatchObject({ docId, lessonPageId: page.id, page: 0, kind: 'stroke' });
        const score = new AnnotationStore(db, docId);
        await score.load();
        expect(score.liveAnnotations()).toEqual([]);
        expect(score.get(row!.id)).toBeUndefined();
        db.close();
    });

    it('tracks the Teacher cursor on this page until commit, cancellation, reconnect or expiry', async () => {
        const db = new ScribblerDb(`cursor-test-${crypto.randomUUID()}`);
        const page = lessonPage(crypto.randomUUID());
        const store = new AnnotationStore(db, page.document_id, page.id);
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => () => undefined) };
        render(<LessonPageSurface page={page} store={store} handle={handle} readOnly remoteCursorLabel="Teacher" />);
        await screen.findByTestId('paper', undefined, { timeout: 15_000 });
        await store.load();
        const [, ink] = vi.mocked(handle.attachPage).mock.calls[0]!;
        const stroke = teacherStroke(page.id);
        vi.useFakeTimers();
        try {
            act(() => ink.applyRemoteInk({ ...stroke, lessonPageId: crypto.randomUUID() }));
            expect(screen.queryByText('Teacher')).toBeNull();
            act(() => ink.applyRemoteInk(stroke));
            const cursor = screen.getByText('Teacher');
            expect(cursor).toHaveStyle({ left: '400px', top: '180px' });
            act(() => ink.applyRemoteInk({ ...stroke, strokeId: 's2', pts: [0.7, 0.4, 0.5] }));
            expect(cursor.style.left).not.toBe('400px');
            act(() => ink.applyRemoteInk({ ...stroke, strokeId: 's2', pts: [], cancel: true }));
            expect(screen.getByText('Teacher').style.left).toBe('400px');
            act(() => ink.applyRemoteInk({ ...stroke, pts: [0.5, 0.6, 0.5] }));
            expect(screen.getByText('Teacher')).toHaveStyle({ left: '400px', top: '360px' });
            act(() => ink.remoteInkCommitted(stroke.strokeId));
            expect(screen.queryByText('Teacher')).toBeNull();

            act(() => ink.applyRemoteInk(stroke));
            expect(screen.getByText('Teacher')).toBeInTheDocument();
            act(() => ink.clearRemoteInk());
            expect(screen.queryByText('Teacher')).toBeNull();
            act(() => ink.applyRemoteInk(stroke));
            expect(screen.getByText('Teacher')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(15_000);
            });
            expect(screen.queryByText('Teacher')).toBeNull();
        } finally {
            vi.useRealTimers();
            db.close();
        }
    });

    it('attaches the page to a given sync handle and detaches on unmount', async () => {
        const detach = vi.fn();
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => detach) };
        const { db, page, findByTestId, unmount } = setup(handle);
        await findByTestId('paper', undefined, { timeout: 15_000 });

        expect(handle.attachPage).toHaveBeenCalledTimes(1);
        const [store, ink] = vi.mocked(handle.attachPage).mock.calls[0]!;
        expect(store.lessonPageId).toBe(page.id);
        expect(ink).toBeInstanceOf(InkController);

        unmount();
        expect(detach).toHaveBeenCalledTimes(1);
        db.close();
    });

    it('shows a stroke the engine synced for the page while its paper was loading', async () => {
        const db = new ScribblerDb(`surface-test-${crypto.randomUUID()}`);
        const docId = crypto.randomUUID();
        const score = new AnnotationStore(db, docId);
        await score.load();
        const server: AnnotationRow[] = [];
        const api = {
            fetchSince: async () => ({ data: server, error: null }),
        } as unknown as AnnotationsApi;
        const engine = new SyncEngine({ db, store: score, api, docId, getUserId: () => 'teacher-1' });
        const attachPage = vi.fn<ViewerSyncHandle['attachPage']>((store) => engine.attachPage(store));
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage };
        let paperReady!: (bytes: ArrayBuffer) => void;
        vi.mocked(paperModule.paperPdf).mockReturnValueOnce(new Promise((resolve) => (paperReady = resolve)));
        const loads: Promise<void>[] = [];
        const load = AnnotationStore.prototype.load;
        vi.spyOn(AnnotationStore.prototype, 'load').mockImplementation(function (this: AnnotationStore) {
            const loading = load.call(this);
            loads.push(loading);
            return loading;
        });

        const { page, findByTestId } = setup(handle, db, docId);
        await Promise.all(loads);
        server.push({
            id: crypto.randomUUID(),
            document_id: docId,
            lesson_page_id: page.id,
            page: 0,
            kind: 'stroke',
            color: '#111111',
            payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
            created_by: 'teacher-1',
            created_at: new Date(0).toISOString(),
            updated_at: new Date(0).toISOString(),
            deleted_at: null,
            seq: 1,
        });
        await engine.pullSince();
        expect(await db.annotations.get(server[0]!.id)).toMatchObject({ lessonPageId: page.id });

        act(() => paperReady(new ArrayBuffer(0)));
        await findByTestId('paper', undefined, { timeout: 15_000 });

        const [attached] = attachPage.mock.calls[0]!;
        await waitFor(() => expect(attached.getPage(0).has(server[0]!.id)).toBe(true));
        expect(score.get(server[0]!.id)).toBeUndefined();
        engine.stop();
        db.close();
    });

    it("warns, and leaves no unhandled rejection, when the page's marks cannot be read", async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const db = new ScribblerDb(`surface-test-${crypto.randomUUID()}`);
        db.close();
        const { findByTestId } = setup(null, db);
        await findByTestId('paper', undefined, { timeout: 15_000 });

        await waitFor(() =>
            expect(warn).toHaveBeenCalledWith('Could not load the marks on this page', expect.anything()),
        );
    });

    it('refuses pen strokes and hides the toolbar when readOnly is true', async () => {
        const { db, findByTestId } = setup(null, undefined, undefined, true);
        await findByTestId('paper', undefined, { timeout: 15_000 });
        expect(screen.queryByRole('button', { name: 'Pen' })).not.toBeInTheDocument();
        act(() => useViewerStore.getState().setTool('pen'));

        drawStroke();

        act(() => useViewerStore.getState().setTool('text'));
        pen('pointerdown', 350, 200);
        pen('pointerup', 350, 200);
        expect(screen.queryByRole('textbox', { name: 'Text note' })).not.toBeInTheDocument();

        expect(await db.annotations.count()).toBe(0);
        db.close();
    });

    it('opens the Text note editor on tap and saves a text note to the page store', async () => {
        const { db, docId, page, findByTestId } = setup();
        await findByTestId('paper', undefined, { timeout: 15_000 });
        act(() => useViewerStore.getState().setTool(null));

        const textButton = screen.getByRole('button', { name: 'Text note' });
        await userEvent.click(textButton);
        expect(textButton).toHaveAttribute('aria-pressed', 'true');

        pen('pointerdown', 350, 200);
        pen('pointerup', 350, 200);

        const editor = await screen.findByRole('textbox', { name: 'Text note' });
        fireEvent.change(editor, { target: { value: 'Dolce' } });
        fireEvent.keyDown(editor, { key: 'Enter' });

        await waitFor(async () => expect(await db.annotations.count()).toBe(1));
        const [row] = await db.annotations.toArray();
        expect(row).toMatchObject({
            docId,
            lessonPageId: page.id,
            page: 0,
            kind: 'text',
            payload: expect.objectContaining({ text: 'Dolce' }),
        });
        const score = new AnnotationStore(db, docId);
        await score.load();
        expect(score.liveAnnotations()).toEqual([]);
        db.close();
    });
});
