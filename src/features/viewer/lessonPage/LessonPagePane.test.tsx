import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLessonPage, listLessonPages } from '@/features/notes/lessonPagesService';
import { listNoteRecipients } from '@/features/notes/notesService';
import { LessonPagePane } from '@/features/viewer/lessonPage/LessonPagePane';
import {
    ViewerBackendProvider,
    type ViewerBackend,
    type ViewerSyncHandle,
} from '@/features/viewer/ViewerBackendContext';
import type { TypedSupabaseClient } from '@/lib/supabase';
import type { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import type { PresencePeer } from '@/sync/wire';
import type { LessonPageRow } from '@/types/database';

vi.mock('@/features/notes/lessonPagesService', () => ({
    listLessonPages: vi.fn(),
    createLessonPage: vi.fn(),
}));
vi.mock('@/features/notes/notesService', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    listNoteRecipients: vi.fn(),
}));
// pdf.js does not run in jsdom: the paper is laid out, never drawn.
vi.mock('@/features/viewer/pdf/pdfContext', () => ({
    usePdf: () => ({ doc: {}, pageSizes: [{ width: 612, height: 792 }], status: 'ready', error: null }),
}));
vi.mock('@/features/viewer/pdf/PdfProvider', () => ({
    PdfProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/viewer/pdf/PageView', () => ({ PageView: () => <div data-testid="paper" /> }));

const DOC = 'doc-1';

const lessonPage = (fields: Partial<LessonPageRow> = {}): LessonPageRow => ({
    id: crypto.randomUUID(),
    document_id: DOC,
    student_user_id: 'ana',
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
    ...fields,
});

const anaPeer: PresencePeer = { userId: 'ana', name: 'Ana', color: '#16a34a', page: 0, isAnonymous: false };

let db: ScribblerDb;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 10));
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    db = new ScribblerDb(`pane-test-${crypto.randomUUID()}`);
});

afterEach(() => {
    cleanup();
    db.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    resetInkRecoveryForTests();
});

const Harness = ({
    first,
    ...props
}: {
    first: string;
    peers: PresencePeer[];
    handle: ViewerSyncHandle | null;
    onClose: () => void;
}) => {
    const [open, setOpen] = useState(first);
    return <LessonPagePane documentId={DOC} lessonPageId={open} onOpenPage={setOpen} authorId="teacher-1" {...props} />;
};

const setup = ({
    page = lessonPage(),
    recipients = [{ studentUserId: 'ana', displayName: 'Ana' }],
    peers = [anaPeer],
    handle = null as ViewerSyncHandle | null,
} = {}) => {
    vi.mocked(listLessonPages).mockResolvedValue([page]);
    vi.mocked(listNoteRecipients).mockResolvedValue(recipients);
    const onClose = vi.fn();
    const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
    render(
        <ViewerBackendProvider value={backend}>
            <Harness first={page.id} peers={peers} handle={handle} onClose={onClose} />
        </ViewerBackendProvider>,
    );
    return { page, onClose };
};

describe('LessonPagePane', () => {
    it('shows the shared page header, chips and presence as on live-lesson.png', async () => {
        setup();

        expect(await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1')).toBeInTheDocument();
        expect(screen.getByText('Only you draw')).toBeInTheDocument();
        expect(screen.getByText('Visible to Ana')).toBeInTheDocument();
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
        expect(screen.getByText('Ana is watching')).toBeInTheDocument();
        expect(screen.queryByText('Page settings')).not.toBeInTheDocument();
    });

    it('a solo copy shows no chips or watching line and leads with the page title', async () => {
        setup({
            page: lessonPage({ student_user_id: null, title: 'Scales' }),
            recipients: [],
            peers: [anaPeer],
        });

        expect(await screen.findByText('Scales · Today, Tue Dec 15 · page 1 of 1')).toBeInTheDocument();
        expect(screen.queryByText('Only you draw')).not.toBeInTheDocument();
        expect(screen.queryByText(/Visible to/)).not.toBeInTheDocument();
        expect(screen.queryByText(/is watching/)).not.toBeInTheDocument();
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
    });

    it('Add page creates page 2 of the same day and reads page 2 of 2', async () => {
        const first = lessonPage();
        vi.mocked(createLessonPage).mockImplementation(async (input) =>
            lessonPage({ noted_on: input.notedOn, position: 2 }),
        );
        setup({ page: first });
        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');
        expect(createLessonPage).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole('button', { name: '+ Add page' }));

        expect(await screen.findByText('Lesson page · Today, Tue Dec 15 · page 2 of 2')).toBeInTheDocument();
        expect(createLessonPage).toHaveBeenCalledTimes(1);
        expect(createLessonPage).toHaveBeenCalledWith({
            documentId: DOC,
            studentUserId: 'ana',
            paper: 'staff',
            studentCanDraw: false,
            shared: true,
            title: null,
            notedOn: first.noted_on,
        });
    });

    it('shows the page skeleton while the page loads', () => {
        vi.mocked(listLessonPages).mockReturnValue(new Promise(() => undefined));
        vi.mocked(listNoteRecipients).mockResolvedValue([]);
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        render(
            <ViewerBackendProvider value={backend}>
                <Harness first="page-1" peers={[]} handle={null} onClose={vi.fn()} />
            </ViewerBackendProvider>,
        );

        expect(screen.getByRole('status')).toHaveTextContent('Loading the lesson page');
        expect(document.querySelector('.animate-pulse')).not.toBeNull();
    });

    it("shows the ink save notice when the page's marks cannot be saved", async () => {
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => () => undefined) };
        const { page } = setup({ handle });
        await waitFor(() => expect(handle.attachPage).toHaveBeenCalled(), { timeout: 15_000 });
        const store: AnnotationStore = vi.mocked(handle.attachPage).mock.calls[0]![0];
        expect(store.lessonPageId).toBe(page.id);
        await store.load();

        vi.spyOn(db.ops, 'bulkAdd').mockRejectedValue(
            new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
        );
        await act(() =>
            store
                .create({
                    id: crypto.randomUUID(),
                    docId: DOC,
                    lessonPageId: page.id,
                    page: 0,
                    kind: 'stroke',
                    color: '#111111',
                    payload: { pts: [0.1, 0.1, 0.5, 0.2], w: 0.005 },
                    createdBy: null,
                    createdAt: new Date(0).toISOString(),
                    updatedAt: new Date(0).toISOString(),
                    deletedAt: null,
                    seq: 0,
                })
                .catch(() => undefined),
        );

        expect(await screen.findByText('Some marks couldn’t be saved on this device.')).toBeInTheDocument();
    });

    it('closes from the ×', async () => {
        const { onClose } = setup();
        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');

        await userEvent.click(screen.getByRole('button', { name: 'Close lesson page' }));

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('stays closed when Add page finishes after the ×', async () => {
        const first = lessonPage();
        const second = lessonPage({ position: 2 });
        let finish: (row: LessonPageRow) => void = () => undefined;
        vi.mocked(createLessonPage).mockReturnValue(new Promise((resolve) => (finish = resolve)));
        vi.mocked(listLessonPages).mockResolvedValueOnce([first]).mockResolvedValue([first, second]);
        vi.mocked(listNoteRecipients).mockResolvedValue([{ studentUserId: 'ana', displayName: 'Ana' }]);
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        const Parent = () => {
            const [open, setOpen] = useState<string | null>(first.id);
            return open ? (
                <LessonPagePane
                    documentId={DOC}
                    lessonPageId={open}
                    onOpenPage={setOpen}
                    onClose={() => setOpen(null)}
                    handle={null}
                    peers={[]}
                    authorId="teacher-1"
                />
            ) : null;
        };
        render(
            <ViewerBackendProvider value={backend}>
                <Parent />
            </ViewerBackendProvider>,
        );
        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');

        await userEvent.click(screen.getByRole('button', { name: '+ Add page' }));
        await userEvent.click(screen.getByRole('button', { name: 'Close lesson page' }));
        expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();
        await act(async () => finish(second));

        expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();
    });

    it("keeps another document's new page out of the open document", async () => {
        const pageA = lessonPage();
        const pageB = lessonPage({ document_id: 'doc-2' });
        const addedToA = lessonPage({ position: 2 });
        let finish: (row: LessonPageRow) => void = () => undefined;
        vi.mocked(createLessonPage).mockReturnValue(new Promise((resolve) => (finish = resolve)));
        vi.mocked(listLessonPages).mockImplementation(async (documentId) => (documentId === DOC ? [pageA] : [pageB]));
        vi.mocked(listNoteRecipients).mockResolvedValue([{ studentUserId: 'ana', displayName: 'Ana' }]);
        const onOpenPage = vi.fn();
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        const pane = (page: LessonPageRow) => (
            <ViewerBackendProvider value={backend}>
                <LessonPagePane
                    documentId={page.document_id}
                    lessonPageId={page.id}
                    onOpenPage={onOpenPage}
                    onClose={vi.fn()}
                    handle={null}
                    peers={[]}
                    authorId="teacher-1"
                />
            </ViewerBackendProvider>
        );
        const { rerender } = render(pane(pageA));
        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');
        await userEvent.click(screen.getByRole('button', { name: '+ Add page' }));

        rerender(pane(pageB));
        await waitFor(() => expect(listLessonPages).toHaveBeenCalledWith('doc-2'));
        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');
        await act(async () => finish(addedToA));

        expect(screen.getByText('Lesson page · Today, Tue Dec 15 · page 1 of 1')).toBeInTheDocument();
        expect(onOpenPage).not.toHaveBeenCalled();
    });

    it('hides drawing controls when read-only or when student_can_draw is false, and allows a permitted student to draw', async () => {
        const locked = lessonPage({ student_user_id: 'ana', student_can_draw: false, shared: true });
        vi.mocked(listLessonPages).mockResolvedValue([locked]);
        vi.mocked(listNoteRecipients).mockResolvedValue([]);
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        const view = render(
            <ViewerBackendProvider value={backend}>
                <LessonPagePane
                    documentId={DOC}
                    lessonPageId={locked.id}
                    onOpenPage={vi.fn()}
                    onClose={vi.fn()}
                    handle={null}
                    peers={[]}
                    authorId="ana"
                    role="viewer"
                />
            </ViewerBackendProvider>,
        );

        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');
        expect(screen.queryByText('Drawing here')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Pen' })).not.toBeInTheDocument();
        view.unmount();

        const writable = lessonPage({ student_user_id: 'ana', student_can_draw: true, shared: true });
        vi.mocked(listLessonPages).mockResolvedValue([writable]);
        render(
            <ViewerBackendProvider value={backend}>
                <LessonPagePane
                    documentId={DOC}
                    lessonPageId={writable.id}
                    onOpenPage={vi.fn()}
                    onClose={vi.fn()}
                    handle={null}
                    peers={[]}
                    authorId="ana"
                    role="viewer"
                />
            </ViewerBackendProvider>,
        );

        await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1');
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
        expect(await screen.findByRole('button', { name: 'Pen' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
    });
});
