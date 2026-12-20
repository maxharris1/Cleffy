import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createLessonPage,
    deleteLessonPage,
    listLessonPages,
    updateLessonPage,
} from '@/features/notes/lessonPagesService';
import { listNoteRecipients } from '@/features/notes/notesService';
import { LessonPagePane } from '@/features/viewer/lessonPage/LessonPagePane';
import { drawStroke, mockPageViewport, teacherStroke } from '@/features/viewer/lessonPage/lessonPageTestUtils';
import * as paper from '@/features/viewer/lessonPage/paperPdf';
import {
    ViewerBackendProvider,
    type ViewerBackend,
    type ViewerSyncHandle,
} from '@/features/viewer/ViewerBackendContext';
import type { TypedSupabaseClient } from '@/lib/supabase';
import { useViewerStore } from '@/state/store';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import { presenceSchema, type PresencePeer } from '@/sync/wire';
import type { LessonPageRow } from '@/types/database';

vi.mock('@/features/notes/lessonPagesService', () => ({
    listLessonPages: vi.fn(),
    createLessonPage: vi.fn(),
    updateLessonPage: vi.fn(),
    deleteLessonPage: vi.fn(),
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
    mockPageViewport();
    db = new ScribblerDb(`pane-test-${crypto.randomUUID()}`);
});

afterEach(() => {
    cleanup();
    db.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    resetInkRecoveryForTests();
});

const Harness = ({
    first,
    ...props
}: {
    first: string;
    readOnly?: boolean;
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
    readOnly = false,
    handle = null as ViewerSyncHandle | null,
} = {}) => {
    vi.mocked(listLessonPages).mockResolvedValue([page]);
    vi.mocked(listNoteRecipients).mockResolvedValue(recipients);
    const onClose = vi.fn();
    const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
    render(
        <ViewerBackendProvider value={backend}>
            <Harness first={page.id} readOnly={readOnly} peers={peers} handle={handle} onClose={onClose} />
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
        expect(screen.getByRole('button', { name: 'Page settings' })).toBeInTheDocument();
    });

    it('hides Page settings for a read-only owner', async () => {
        setup({ readOnly: true });
        await screen.findByText('Only you draw');
        expect(screen.queryByText('Page settings')).toBeNull();
    });

    const drawOnBlankPage = async () => {
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => () => undefined) };
        const { page, onClose } = setup({
            page: lessonPage({ paper: 'blank', student_user_id: null }),
            recipients: [],
            handle,
        });
        await screen.findByTestId('paper', undefined, { timeout: 15_000 });
        const store = vi.mocked(handle.attachPage).mock.calls[0]![0];
        await store.load();
        act(() => useViewerStore.getState().setTool('pen'));
        drawStroke();
        await waitFor(async () => expect(await db.ops.count()).toBe(1));
        await userEvent.click(screen.getByRole('button', { name: 'Page settings' }));
        await screen.findByRole('dialog', { name: 'Page settings' });
        return { page, onClose, handle, store };
    };

    it('renders the saved row in the header and on staff paper with the same store and stroke', async () => {
        const pdf = vi.spyOn(paper, 'paperPdf');
        const { page, handle, store } = await drawOnBlankPage();
        expect(pdf).toHaveBeenLastCalledWith('blank');
        const strokes = structuredClone(store.liveAnnotations());
        expect(strokes).toMatchObject([{ kind: 'stroke', lessonPageId: page.id }]);
        vi.mocked(updateLessonPage).mockResolvedValue({ ...page, paper: 'staff', title: 'Scales' });

        await userEvent.click(screen.getByRole('button', { name: 'Staff paper' }));
        expect(updateLessonPage).toHaveBeenCalledWith(page.id, { paper: 'staff' });
        expect(await screen.findByText('Scales · Tue, Dec 15')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Staff paper', pressed: true })).toBeEnabled();
        await userEvent.click(screen.getByRole('button', { name: 'Done' }));

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(await screen.findByText('Scales · Today, Tue Dec 15 · page 1 of 1')).toBeInTheDocument();
        await screen.findByTestId('paper');
        expect(pdf).toHaveBeenLastCalledWith('staff');
        expect(handle.attachPage).toHaveBeenCalledTimes(2);
        const attached = vi.mocked(handle.attachPage).mock.lastCall![0];
        expect(attached).toBe(store);
        expect(attached.liveAnnotations()).toEqual(strokes);
    });

    it('choosing Only you under Who can see it makes drawing Only you and the chip reads Only you', async () => {
        const { page } = setup({ page: lessonPage({ student_can_draw: true }) });
        expect(await screen.findByText('Ana can draw')).toBeInTheDocument();
        expect(screen.getByText('Visible to Ana')).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Page settings' }));
        const dialog = await screen.findByRole('dialog', { name: 'Page settings' });
        vi.mocked(updateLessonPage).mockResolvedValue({ ...page, shared: false, student_can_draw: false });

        const group = (name: string) => within(within(dialog).getAllByRole('group', { name })[0]!);
        await userEvent.click(group('Who can see it').getByRole('button', { name: 'Only you' }));
        expect(updateLessonPage).toHaveBeenCalledWith(page.id, { shared: false, student_can_draw: false });
        await waitFor(() => expect(group('Who can see it').getByRole('button', { name: 'Only you' })).toBeEnabled());
        expect(group('Who can draw').getByRole('button', { name: 'Only you', pressed: true })).toBeDisabled();
        await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));

        expect(screen.getByText('Only you')).toBeInTheDocument();
        expect(screen.queryByText('Visible to Ana')).toBeNull();
        expect(screen.queryByText('Ana can draw')).toBeNull();
    });

    it('closes after confirmed deletion and removes only this page’s ink and queued changes', async () => {
        const { page, store, onClose } = await drawOnBlankPage();
        const other = new AnnotationStore(db, DOC, 'another-page');
        await other.create({ ...store.liveAnnotations()[0]!, id: 'other' });

        await userEvent.click(screen.getByRole('button', { name: 'Delete page' }));
        const confirm = await screen.findByRole('alertdialog', { name: 'Delete this page?' });
        expect(deleteLessonPage).not.toHaveBeenCalled();
        await userEvent.click(within(confirm).getByRole('button', { name: 'Delete page' }));

        expect(deleteLessonPage).toHaveBeenCalledWith(page.id);
        expect(onClose).toHaveBeenCalledOnce();
        await waitFor(async () => {
            expect(store.liveAnnotations()).toEqual([]);
            expect(await db.annotations.toArray()).toMatchObject([{ lessonPageId: 'another-page' }]);
            expect(await db.ops.toArray()).toMatchObject([{ annotationId: 'other' }]);
        });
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
        expect(screen.queryByText('Only you')).not.toBeInTheDocument();
        expect(screen.queryByText('Private')).not.toBeInTheDocument();
        expect(screen.queryByText(/is watching/)).not.toBeInTheDocument();
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
    });

    it.each([
        {
            name: 'default shared copy',
            fields: { shared: true, student_can_draw: false },
            recipients: [{ studentUserId: 'ana', displayName: 'Ana' }],
            present: ['Only you draw', 'Visible to Ana'],
            accent: null,
            absent: ['Ana can draw', 'Only you', 'Private'],
        },
        {
            name: 'shared drawing on single-student copy',
            fields: { shared: true, student_can_draw: true },
            recipients: [{ studentUserId: 'ana', displayName: 'Ana' }],
            present: ['Ana can draw', 'Visible to Ana'],
            accent: 'Ana can draw',
            absent: ['Only you draw', 'Only you', 'Private'],
        },
        {
            name: 'private page on single-student copy',
            fields: { shared: false, student_can_draw: false },
            recipients: [{ studentUserId: 'ana', displayName: 'Ana' }],
            present: ['Only you'],
            accent: null,
            absent: ['Only you draw', 'Visible to Ana', 'Private'],
        },
        {
            name: 'default page with several students',
            fields: { student_user_id: null, shared: true, student_can_draw: false },
            recipients: [
                { studentUserId: 'ana', displayName: 'Ana' },
                { studentUserId: 'ben', displayName: 'Ben' },
            ],
            present: ['Only you draw', 'Visible to your students'],
            accent: null,
            absent: ['Your students can draw', 'Only you', 'Private'],
        },
        {
            name: 'shared drawing with several students',
            fields: { student_user_id: null, shared: true, student_can_draw: true },
            recipients: [
                { studentUserId: 'ana', displayName: 'Ana' },
                { studentUserId: 'ben', displayName: 'Ben' },
            ],
            present: ['Your students can draw', 'Visible to your students'],
            accent: 'Your students can draw',
            absent: ['Only you draw', 'Only you', 'Private'],
        },
        {
            name: 'private page with several students',
            fields: { student_user_id: null, shared: false, student_can_draw: false },
            recipients: [
                { studentUserId: 'ana', displayName: 'Ana' },
                { studentUserId: 'ben', displayName: 'Ben' },
            ],
            present: ['Only you'],
            accent: null,
            absent: ['Only you draw', 'Visible to your students', 'Private'],
        },
        {
            name: 'solo copy with shared false',
            fields: { student_user_id: null, shared: false, student_can_draw: false },
            recipients: [],
            present: [],
            accent: null,
            absent: ['Only you draw', 'Visible to', 'Only you', 'Private'],
        },
    ])('renders the header chips for $name', async ({ fields, recipients, present, accent, absent }) => {
        setup({ page: lessonPage(fields), recipients, peers: [] });

        expect(await screen.findByText('Lesson page · Today, Tue Dec 15 · page 1 of 1')).toBeInTheDocument();
        for (const text of present) {
            expect(screen.getByText(text)).toBeInTheDocument();
        }
        if (accent) {
            expect(screen.getByText(accent)).toHaveClass('bg-accent-soft', 'text-accent');
        }
        for (const text of absent) {
            expect(screen.queryByText(text, { exact: text !== 'Visible to' })).not.toBeInTheDocument();
        }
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

    const setupStudent = async (
        page: LessonPageRow,
        initialPeers: PresencePeer[],
        role: 'viewer' | 'editor' = 'viewer',
    ) => {
        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => () => undefined) };
        vi.mocked(listLessonPages).mockResolvedValue([page]);
        vi.mocked(listNoteRecipients).mockResolvedValue([{ studentUserId: 'ana', displayName: 'Ana' }]);
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        const pane = (peers: PresencePeer[]) => (
            <ViewerBackendProvider value={backend}>
                <LessonPagePane
                    documentId={DOC}
                    lessonPageId={page.id}
                    onOpenPage={vi.fn()}
                    onClose={vi.fn()}
                    handle={handle}
                    peers={peers}
                    authorId="ana"
                    role={role}
                />
            </ViewerBackendProvider>
        );
        const { rerender } = render(pane(initialPeers));
        await screen.findByTestId('paper', undefined, { timeout: 15_000 });
        const [store, ink] = vi.mocked(handle.attachPage).mock.calls[0]!;
        await store.load();
        return { ink, setPeers: (peers: PresencePeer[]) => rerender(pane(peers)) };
    };

    const footer = 'Only your teacher can draw on this page. It stays in your Notes after the lesson.';
    const expectNoOwnerControls = () => {
        expect(
            screen.queryByText(/Only you draw|Ana can draw|Visible to Ana|Private|is watching|page 1 of/),
        ).toBeNull();
        expect(screen.queryByText('Only you')).toBeNull();
        expect(screen.queryByRole('button', { name: '+ Add page' })).toBeNull();
        expect(screen.queryByLabelText('Page settings')).toBeNull();
        expect(screen.queryByText('Page settings')).toBeNull();
    };

    it.each([
        ['viewer', false],
        ['viewer', true],
        ['editor', false],
        ['editor', true],
    ] as const)('hides Page settings for a student with role %s and drawing set to %s', async (role, drawable) => {
        await setupStudent(lessonPage({ student_can_draw: drawable }), [], role);
        expectNoOwnerControls();
    });

    it('reports the loaded page and unmounts its ink when a refresh revokes access', async () => {
        const page = lessonPage();
        vi.mocked(listLessonPages).mockResolvedValueOnce([page]).mockResolvedValue([]);
        const onPageLoaded = vi.fn();
        const onUnavailable = vi.fn();
        const backend: ViewerBackend = { db, supabase: {} as TypedSupabaseClient, connect: vi.fn() };
        const pane = (refreshKey: number) => (
            <ViewerBackendProvider value={backend}>
                <LessonPagePane
                    documentId={DOC}
                    lessonPageId={page.id}
                    onOpenPage={vi.fn()}
                    onClose={vi.fn()}
                    handle={null}
                    peers={[]}
                    authorId="ana"
                    role="viewer"
                    refreshKey={refreshKey}
                    onPageLoaded={onPageLoaded}
                    onUnavailable={onUnavailable}
                />
            </ViewerBackendProvider>
        );
        const { rerender } = render(pane(0));
        await waitFor(() => expect(onPageLoaded).toHaveBeenCalledWith(page));
        rerender(pane(1));
        await waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
        expect(onPageLoaded).toHaveBeenLastCalledWith(null);
        expect(screen.queryByRole('region', { name: 'Lesson page' })).toBeNull();
    });

    it('keeps the read-only footer when the teacher closes the page and drops the writing status', async () => {
        const page = lessonPage({ student_can_draw: false });
        const teacher = { ...anaPeer, userId: 'teacher-1', name: 'Teacher' };
        const writing = presenceSchema.parse({ ...teacher, lessonPageId: page.id });
        const { ink, setPeers } = await setupStudent(page, [anaPeer, writing]);

        expect(screen.getByText(footer)).toBeInTheDocument();
        expect(screen.getByText('Today · Tue, Dec 15 · your teacher is writing')).toBeInTheDocument();
        expect(screen.queryByText('Drawing here')).toBeNull();
        for (const name of ['Pen', 'Highlighter', 'Eraser', 'Text note']) {
            expect(screen.queryByRole('button', { name })).toBeNull();
        }
        expectNoOwnerControls();

        const stroke = teacherStroke(page.id);
        act(() => ink.applyRemoteInk(stroke));
        expect(screen.getByText('Teacher')).toBeInTheDocument();
        act(() => ink.remoteInkCommitted(stroke.strokeId));
        expect(screen.queryByText('Teacher')).toBeNull();

        setPeers([teacher]);
        expect(screen.getByText('Today · Tue, Dec 15')).toBeInTheDocument();
        expect(screen.queryByText(/your teacher is writing/)).toBeNull();
        expect(screen.getByText(footer)).toBeInTheDocument();
    });

    it('lets a permitted student draw only on the lesson page and hides the read-only footer', async () => {
        const page = lessonPage({ student_can_draw: true });
        await setupStudent(page, [anaPeer]);
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Pen' })).toBeInTheDocument();
        expect(screen.queryByText(footer)).toBeNull();
        expectNoOwnerControls();

        act(() => useViewerStore.getState().setTool('pen'));
        drawStroke();
        await waitFor(async () => expect(await db.annotations.count()).toBe(1));
        expect(await db.annotations.toArray()).toMatchObject([
            { docId: DOC, lessonPageId: page.id, page: 0, kind: 'stroke' },
        ]);
        expect(await db.ops.toArray()).toMatchObject([{ type: 'create', userId: 'ana' }]);
        const score = new AnnotationStore(db, DOC);
        score.setAuthor('ana');
        await score.load();
        expect(score.liveAnnotations()).toEqual([]);
    });
});
