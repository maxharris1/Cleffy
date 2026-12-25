import type { Session } from '@supabase/supabase-js';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { freeEntitlements } from '@/features/billing/entitlementsService';
import { LimitReachedError } from '@/features/billing/limitErrors';
import { useEntitlements } from '@/features/billing/useEntitlements';
import * as exportClaim from '@/features/export/exportClaim';
import * as notebookExport from '@/features/export/exportNotebookPdf';
import * as exportPdf from '@/features/export/exportPdf';
import { loadDocumentBytes } from '@/features/library/documentsService';
import * as pages from '@/features/notes/lessonPagesService';
import { NotesPanel } from '@/features/notes/NotesPanel';
import * as notes from '@/features/notes/notesService';
import { getSupabase } from '@/lib/supabase';
import type { DocumentRow, LessonPageRow, PracticeNoteRow } from '@/types/database';

vi.mock('@/features/notes/notesService');
vi.mock('@/features/notes/lessonPagesService', { spy: true });
vi.mock('@/features/billing/useEntitlements');
vi.mock('@/features/billing/pricing', () => ({ isBillingConfigured: () => true }));
vi.mock('@/features/library/documentsService', () => ({ loadDocumentBytes: vi.fn() }));
vi.mock('@/features/export/exportClaim', { spy: true });
vi.mock('@/features/export/exportNotebookPdf', { spy: true });
vi.mock('@/features/export/exportPdf', { spy: true });
vi.mock('@/lib/supabase', () => ({ getSupabase: vi.fn() }));
vi.mock('@/features/viewer/lessonPage/LessonPageSurface', () => ({
    LessonPageSurface: ({ page }: { page: LessonPageRow }) => <div>{page.id}</div>,
}));

const today = '2026-12-15';
const lastWeek = '2026-12-10';
const row = {
    document_id: 'score',
    author_id: 'owner',
    student_user_id: 'ana',
    shared: true,
    created_at: '2026-12-15T10:00:00Z',
    updated_at: '2026-12-15T10:00:00Z',
};
const note = (noted_on: string, body: string): PracticeNoteRow => ({ ...row, id: body, noted_on, body });
const page = (noted_on: string, id: string, position = 1): LessonPageRow => ({
    ...row,
    id,
    noted_on,
    position,
    title: null,
    last_written_at: null,
    student_can_draw: false,
    paper: position === 1 ? 'staff' : 'blank',
});

const session = { user: { id: 'owner' } } as Session;
const doc = { id: 'score', title: 'Minuet in G' } as DocumentRow;
const onClose = vi.fn();
const onOpenPage = vi.fn();
const renderPanel = (docked = true, role: 'owner' | 'member' = 'owner', userId: string | null = null) => {
    render(
        <NotesPanel
            documentId="score"
            scoreExport={{ doc, session, role: role === 'owner' ? 'owner' : 'viewer' }}
            scoreTitle="Minuet in G"
            role={role}
            docked={docked}
            userId={userId}
            onClose={onClose}
            onOpenPage={onOpenPage}
        />,
    );
    return userEvent.setup();
};
const button = (name: string) => screen.getByRole('button', { name });
const openNotebook = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Open notebook' }));
    await screen.findByRole('dialog', { name: 'Notebook · Minuet in G' });
};

const supabaseRpc = vi.fn();
const usage = vi.fn();
const plan = (limit: number) => {
    const entitlements = freeEntitlements('owner');
    vi.mocked(useEntitlements).mockReturnValue({
        entitlements: { ...entitlements, limits: { ...entitlements.limits, pdf_exports: limit } },
        loading: false,
        eligibilityPending: false,
        eligibilityFailed: false,
        refresh: vi.fn(),
    });
};

const mockEmptyAnnotationsQuery = () => {
    const range = vi.fn().mockResolvedValue({ data: [], error: null });
    const orderId = vi.fn().mockReturnValue({ range });
    const orderSeq = vi.fn().mockReturnValue({ order: orderId });
    const isDeleted = vi.fn().mockReturnValue({ order: orderSeq });
    const inPages = vi.fn().mockReturnValue({ is: isDeleted });
    const select = vi.fn().mockReturnValue({ in: inPages, eq: usage });
    const from = vi.fn().mockReturnValue({ select });
    vi.mocked(getSupabase).mockReturnValue({ from, rpc: supabaseRpc } as never);
};

beforeEach(() => {
    vi.clearAllMocks();
    mockEmptyAnnotationsQuery();
    plan(10);
    usage.mockResolvedValue({ data: [{ metric: 'pdf_exports', count: 1 }], error: null });
    vi.mocked(exportPdf.deliverPdf).mockResolvedValue('downloaded');
    vi.mocked(exportClaim.claimPdfExport).mockResolvedValue({
        ok: false,
        limit: new LimitReachedError({ code: 'limit_reached', metric: 'pdf_exports', limit: 1, tier: 'free' }),
    });
    vi.mocked(notes.todayIsoDate).mockReturnValue(today);
    vi.mocked(notes.listNoteRecipients).mockResolvedValue([{ studentUserId: 'ana', displayName: 'Ana' }]);
    vi.mocked(notes.listNotes).mockResolvedValue([
        { ...note('2026-12-03', 'Recital plans'), shared: false },
        note(today, 'Hands together'),
        note(lastWeek, 'Count in three'),
    ]);
    vi.mocked(pages.listLessonPages).mockResolvedValue([
        page(lastWeek, 'second', 2),
        page('2026-11-26', 'oldest'),
        page(today, 'newest'),
        page(lastWeek, 'first'),
    ]);
    vi.mocked(pages.listPageInk).mockResolvedValue(new Map());
});

afterEach(cleanup);

describe('Notebook', () => {
    it('orders four lessons newest first and keeps the selection and footer in step when paging', async () => {
        const user = renderPanel();
        await openNotebook(user);
        expect(screen.getByText("Ana's copy · 4 lessons")).toBeInTheDocument();
        expect(screen.getByText('Lessons, newest first')).toBeInTheDocument();
        const days = within(screen.getByRole('navigation', { name: 'Lessons' })).getAllByRole('button');
        expect(days).toHaveLength(4);
        expect(days[0]).toHaveAccessibleName(/^Today · Tue, Dec 15/);
        expect(days[1]).toHaveAccessibleName(/^Thu, Dec 10/);
        expect(days[2]).toHaveAccessibleName(/^Thu, Dec 3/);
        expect(days[3]).toHaveAccessibleName(/^Thu, Nov 26/);
        expect(button('‹ Newer')).toBeDisabled();
        expect(screen.getByText('Lesson 1 of 4')).toBeInTheDocument();
        expect(screen.getByText('Hands together')).toBeInTheDocument();
        expect(screen.getByText('Visible to Ana')).toBeInTheDocument();
        await user.click(button('Older ›'));
        expect(days[1]).toHaveAttribute('aria-current', 'true');
        expect(screen.getByText('Lesson 2 of 4')).toBeInTheDocument();
        expect(screen.getByText('Count in three')).toBeInTheDocument();
        await user.click(days[3]!);
        expect(button('Older ›')).toBeDisabled();
        expect(screen.getByText('Lesson 4 of 4')).toBeInTheDocument();
        await user.click(button('‹ Newer'));
        expect(screen.getByText('Recital plans')).toBeInTheDocument();
        expect(screen.getByText('Only you')).toBeInTheDocument();
        expect(screen.queryByText('Open to write')).toBeNull();
    });

    it('shows the page and typed note counts for mixed, private and page-only days', async () => {
        await openNotebook(renderPanel());
        const days = within(screen.getByRole('navigation', { name: 'Lessons' })).getAllByRole('button');
        expect(days[0]).toHaveAccessibleName('Today · Tue, Dec 15 1 page · 1 typed note');
        expect(days[1]).toHaveAccessibleName('Thu, Dec 10 2 pages · 1 typed note');
        expect(days[2]).toHaveAccessibleName('Thu, Dec 3 1 typed note · Only you');
        expect(days[3]).toHaveAccessibleName('Thu, Nov 26 1 page');
    });

    it('turns pages within a lesson in position order and opens the displayed page to write', async () => {
        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Older ›'));
        expect(screen.getByText('Lesson page 1 of 2 · Staff paper')).toBeInTheDocument();
        expect(await screen.findByText('first')).toBeInTheDocument();
        expect(button('Previous page')).toBeDisabled();
        await user.click(button('Next page'));
        expect(screen.getByText('Lesson page 2 of 2 · Blank')).toBeInTheDocument();
        expect(await screen.findByText('second')).toBeInTheDocument();
        expect(button('Next page')).toBeDisabled();
        expect(screen.getByText('Lesson 2 of 4')).toBeInTheDocument();
        await user.click(button('Open to write'));
        expect(onOpenPage).toHaveBeenCalledWith('second');
    });

    it('resets the page number on a day change and keeps solo pages under their start dates', async () => {
        vi.mocked(notes.listNoteRecipients).mockResolvedValue([]);
        vi.mocked(notes.listNotes).mockResolvedValue([]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([
            { ...page(lastWeek, 'old'), student_user_id: null, shared: false, last_written_at: row.updated_at },
            { ...page(today, 'first'), student_user_id: null, shared: false },
            { ...page(today, 'second', 2), student_user_id: null, shared: false },
        ]);
        const user = renderPanel();
        await openNotebook(user);
        expect(screen.getByText('Your copy · 2 days')).toBeInTheDocument();
        await user.click(button('Next page'));
        await user.click(button('Older ›'));
        expect(screen.getByText('Day 2 of 2')).toBeInTheDocument();
        expect(screen.getByText('Lesson page 1 of 1 · Staff paper')).toBeInTheDocument();
        expect(screen.queryByText(/Only you|Visible to/)).toBeNull();
        await user.click(button('Open to write'));
        expect(onOpenPage).toHaveBeenCalledWith('old');
    });

    it('saves a typed note on the open lesson day', async () => {
        const user = renderPanel();
        vi.mocked(notes.createNote).mockResolvedValue(note(lastWeek, 'Slowly'));
        await openNotebook(user);
        await user.click(button('Older ›'));
        await user.click(button('Type a note'));
        expect(screen.getByLabelText('Lesson day')).toHaveValue(lastWeek);
        await user.type(screen.getByLabelText('New note'), 'Slowly');
        await user.click(button('Save'));
        expect(notes.createNote).toHaveBeenCalledWith('score', 'Slowly', lastWeek, true, 'ana');
        expect(await screen.findByText('Slowly')).toBeInTheDocument();
        expect(screen.getByText('2 pages · 2 typed notes')).toBeInTheDocument();
    });

    it('shows a newly saved solo note from the sheet without badges and returns to the score', async () => {
        vi.mocked(notes.listNoteRecipients).mockResolvedValue([]);
        vi.mocked(notes.listNotes).mockResolvedValue([]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([]);
        vi.mocked(notes.createNote).mockResolvedValue({
            ...note(today, 'Bars 1–8'),
            student_user_id: null,
            shared: false,
        });
        const user = renderPanel(false);
        await user.click(await screen.findByRole('button', { name: /Type a note/ }));
        await user.type(screen.getByLabelText('New note'), 'Bars 1–8');
        await user.click(button('Save'));
        await openNotebook(user);
        expect(screen.getByText('Notebook · Minuet in G')).toBeInTheDocument();
        expect(screen.getByText('Your copy · 1 day')).toBeInTheDocument();
        expect(screen.getByText('Days, newest first')).toBeInTheDocument();
        expect(screen.getByText('Today · Tue, Dec 15')).toBeInTheDocument();
        expect(screen.getByText('Bars 1–8')).toBeInTheDocument();
        expect(screen.getByText('Day 1 of 1')).toBeInTheDocument();
        expect(screen.queryByText(/Only you|Visible to/)).toBeNull();
        expect(button('Export PDF')).toBeInTheDocument();
        expect(button('‹ Newer')).toBeDisabled();
        await user.click(button('‹ Back to score'));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('shows an empty notebook without paging controls', async () => {
        vi.mocked(notes.listNotes).mockResolvedValue([]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([]);
        await openNotebook(renderPanel());
        expect(screen.getByText('No notes yet')).toBeInTheDocument();
        expect(screen.queryByText('Older ›')).toBeNull();
    });

    it('opens read-only for a student with only the shared lessons', async () => {
        vi.mocked(pages.listLessonPages).mockResolvedValue([
            page(lastWeek, 'second', 2),
            { ...page('2026-11-26', 'oldest'), shared: false },
            page(today, 'newest'),
            page(lastWeek, 'first'),
        ]);
        const user = renderPanel(false, 'member');
        await openNotebook(user);
        expect(notes.listNoteRecipients).not.toHaveBeenCalled();
        expect(screen.getByText('Your copy · 2 lessons')).toBeInTheDocument();
        const days = within(screen.getByRole('navigation', { name: 'Lessons' })).getAllByRole('button');
        expect(days).toHaveLength(2);
        expect(days[0]).toHaveAccessibleName('Today · Tue, Dec 15 1 page · 1 typed note');
        expect(days[1]).toHaveAccessibleName('Thu, Dec 10 2 pages · 1 typed note');
        expect(screen.getByText('Hands together')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Type a note' })).toBeNull();
        expect(screen.queryByText(/Only you|Visible to|Open to write|Recital plans/)).toBeNull();
        await user.click(button('Older ›'));
        expect(screen.getByText('Count in three')).toBeInTheDocument();
        await user.click(button('Next page'));
        expect(screen.getByText('Lesson page 2 of 2 · Blank')).toBeInTheDocument();
        await user.click(button('Open page'));
        expect(onOpenPage).toHaveBeenCalledWith('second');
        expect(button('Older ›')).toBeDisabled();
    });

    it('header Export PDF opens the dialog with Whole notebook selected and the score off', async () => {
        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Export PDF'));

        const dialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });
        expect(within(dialog).getByText("Notebook for Ana's copy of Minuet in G")).toBeInTheDocument();
        expect(within(dialog).getByRole('radio', { name: /Whole notebook/ })).toBeChecked();
        expect(within(dialog).getByText('4 lessons, Nov 26 to Dec 15')).toBeInTheDocument();
        expect(within(dialog).getByRole('radio', { name: /This lesson only/ })).not.toBeChecked();
        expect(within(dialog).getByText('Today, Tue Dec 15 · 1 page, 1 typed note')).toBeInTheDocument();
        expect(
            within(dialog).getByRole('checkbox', { name: 'Include notes and pages only you can see' }),
        ).not.toBeChecked();
        expect(
            within(dialog).getByRole('checkbox', { name: /Put the marked-up score at the front/ }),
        ).not.toBeChecked();
        expect(
            within(dialog).getByText(
                'Each lesson starts on a new sheet under its date. Typed notes print as text, and pages print as they look.',
            ),
        ).toBeInTheDocument();

        await user.click(within(dialog).getByRole('radio', { name: /This lesson only/ }));
        await user.click(within(dialog).getByRole('checkbox', { name: 'Include notes and pages only you can see' }));
        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Export notes as PDF' })).toBeNull());
        expect(notebookExport.exportNotebookPdf).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Minuet in G',
                scope: 'day',
                selectedDate: today,
                includePrivate: true,
            }),
        );
        expect(exportPdf.deliverPdf).toHaveBeenCalledTimes(1);
    });

    it('solo owner sees solo wording without the private-items checkbox and exports with includePrivate true', async () => {
        vi.mocked(notes.listNoteRecipients).mockResolvedValue([]);
        vi.mocked(notes.listNotes).mockResolvedValue([
            { ...note(today, 'Slow bars 1–8'), student_user_id: null, shared: false },
            { ...note(lastWeek, 'Check fingering'), student_user_id: null, shared: false },
        ]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([]);

        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Export PDF'));

        const dialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });
        expect(within(dialog).getByText('Notebook for your copy of Minuet in G')).toBeInTheDocument();
        expect(within(dialog).getByText('2 days, Dec 10 to Dec 15')).toBeInTheDocument();
        expect(within(dialog).getByRole('radio', { name: /Today only/ })).toBeInTheDocument();
        expect(within(dialog).queryByRole('checkbox', { name: /Include notes/ })).toBeNull();
        expect(
            within(dialog).getByText(
                'Each day starts on a new sheet under its date. Typed notes print as text, and pages print as they look.',
            ),
        ).toBeInTheDocument();

        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Export notes as PDF' })).toBeNull());
        expect(notebookExport.exportNotebookPdf).toHaveBeenCalledWith(
            expect.objectContaining({
                scope: 'all',
                includePrivate: true,
            }),
        );

        await user.click(button('Older ›'));
        await user.click(button('Export PDF'));
        const olderDialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });
        expect(within(olderDialog).getByRole('radio', { name: /This day only/ })).toBeInTheDocument();
    });

    it('a student sees no private-items checkbox and exports with includePrivate false', async () => {
        const user = renderPanel(false, 'member', 'ana');
        await openNotebook(user);
        await user.click(button('Export PDF'));

        const dialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });
        expect(within(dialog).getByText('Notebook for your copy of Minuet in G')).toBeInTheDocument();
        expect(within(dialog).queryByRole('checkbox', { name: /Include notes/ })).toBeNull();
        expect(
            within(dialog).getByRole('checkbox', { name: /Put the marked-up score at the front/ }),
        ).not.toBeChecked();

        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Export notes as PDF' })).toBeNull());
        expect(notebookExport.exportNotebookPdf).toHaveBeenCalledWith(
            expect.objectContaining({
                scope: 'all',
                includePrivate: false,
                studentUserId: 'ana',
            }),
        );
    });

    it('shows Exporting… while building, keeps the dialog open with an error on failure, and stays open when cancelled', async () => {
        let resolveBuild!: (file: File) => void;
        const pendingBuild = new Promise<File>((resolve) => {
            resolveBuild = resolve;
        });
        vi.mocked(notebookExport.exportNotebookPdf).mockReturnValueOnce(pendingBuild);
        vi.mocked(exportPdf.deliverPdf).mockResolvedValueOnce('cancelled');

        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Export PDF'));
        const dialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });

        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));
        const busyButton = await within(dialog).findByRole('button', { name: 'Exporting…' });
        expect(busyButton).toBeDisabled();

        resolveBuild(
            new File([new Uint8Array([37, 80, 68, 70])], 'Minuet in G notebook.pdf', { type: 'application/pdf' }),
        );
        await within(dialog).findByRole('button', { name: 'Export PDF' });
        expect(screen.getByRole('dialog', { name: 'Export notes as PDF' })).toBeInTheDocument();
        expect(within(dialog).queryByRole('alert')).toBeNull();

        vi.mocked(notebookExport.exportNotebookPdf).mockRejectedValueOnce(new Error('Network unavailable'));
        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));
        expect(await within(dialog).findByText('Network unavailable')).toBeInTheDocument();
        expect(screen.getByRole('dialog', { name: 'Export notes as PDF' })).toBeInTheDocument();
    });

    it('a notes-only export makes no claim', async () => {
        vi.mocked(notes.listNoteRecipients).mockResolvedValue([]);
        vi.mocked(notes.listNotes).mockResolvedValue([
            { ...note(today, 'Gentle rubato in bar 4'), student_user_id: null, shared: false },
        ]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([]);

        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Export PDF'));
        const dialog = await screen.findByRole('dialog', { name: 'Export notes as PDF' });
        await user.click(within(dialog).getByRole('button', { name: 'Export PDF' }));

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Export notes as PDF' })).toBeNull());
        expect(exportPdf.deliverPdf).toHaveBeenCalledTimes(1);
        const deliveredFile = vi.mocked(exportPdf.deliverPdf).mock.calls[0]?.[0];
        expect(deliveredFile?.name).toBe('Minuet in G notebook.pdf');
        expect(deliveredFile?.type).toBe('application/pdf');
        expect(exportClaim.claimPdfExport).not.toHaveBeenCalled();
        expect(supabaseRpc).not.toHaveBeenCalled();
        expect(exportPdf.buildAnnotatedPdf).not.toHaveBeenCalled();
        expect(exportClaim.markExportDelivered).not.toHaveBeenCalled();
        expect(screen.queryByText(/limit|upgrade|exports left/i)).toBeNull();
    });
});

describe('Notebook score export', () => {
    const openExport = async () => {
        const user = renderPanel();
        await openNotebook(user);
        await user.click(button('Export PDF'));
        const dialog = within(await screen.findByRole('dialog', { name: 'Export notes as PDF' }));
        const checkbox = dialog.getByRole('checkbox', { name: /Put the marked-up score at the front/ });
        return { user, dialog, checkbox, submit: () => user.click(dialog.getByRole('button', { name: 'Export PDF' })) };
    };

    const bytes = new ArrayBuffer(8);
    beforeEach(async () => {
        vi.mocked(notes.listNoteRecipients).mockResolvedValue([]);
        vi.mocked(pages.listLessonPages).mockResolvedValue([]);
        vi.mocked(loadDocumentBytes).mockResolvedValue(bytes);
        const score = await PDFDocument.create();
        score.addPage([300, 400]);
        score.addPage([500, 600]);
        vi.mocked(exportPdf.buildAnnotatedPdf).mockResolvedValue(
            new File([(await score.save()) as BlobPart], 'score.pdf'),
        );
        vi.mocked(exportClaim.claimPdfExport).mockResolvedValue({ ok: true });
    });

    it.each([
        ['Whole notebook', [300, 500, 612, 612, 612]],
        ['Today only', [300, 500, 612]],
    ] as const)('puts both score pages first and claims once for %s', async (scope, widths) => {
        const { user, dialog, checkbox, submit } = await openExport();
        expect(checkbox).not.toBeChecked();
        await user.click(dialog.getByRole('radio', { name: new RegExp(scope) }));
        await user.click(checkbox);
        expect(await dialog.findByText('Counts as 1 PDF export · 9 of 10 left this month')).toBeVisible();
        await submit();
        await waitFor(() => expect(exportPdf.deliverPdf).toHaveBeenCalledTimes(1));
        expect(loadDocumentBytes).toHaveBeenCalledWith(
            doc,
            expect.objectContaining({ userId: 'owner', role: 'owner' }),
        );
        expect(exportPdf.buildAnnotatedPdf).toHaveBeenCalledWith(
            'score',
            bytes,
            doc.title,
            expect.objectContaining({ userId: 'owner' }),
        );
        expect(exportClaim.claimPdfExport).toHaveBeenCalledExactlyOnceWith(session, 'score', 'owner');
        expect(exportClaim.claimPdfExport).toHaveBeenCalledBefore(vi.mocked(exportPdf.deliverPdf));
        expect(exportClaim.markExportDelivered).toHaveBeenCalledExactlyOnceWith('owner');
        const [file] = vi.mocked(exportPdf.deliverPdf).mock.calls[0]!;
        const pdf = await PDFDocument.load(await file.arrayBuffer());
        expect(pdf.getPages().map((page) => page.getWidth())).toEqual(widths);
    });

    it('shows the full allowance when the month has no counter yet', async () => {
        usage.mockResolvedValue({ data: [], error: null });
        const { dialog } = await openExport();
        expect(await dialog.findByText('Counts as 1 PDF export · 10 of 10 left this month')).toBeVisible();
    });

    it('disables the score at zero and still downloads notes without claiming', async () => {
        usage.mockResolvedValue({ data: [{ metric: 'pdf_exports', count: 10 }], error: null });
        const { checkbox, dialog, submit } = await openExport();
        expect(await dialog.findByText('No PDF exports left this month')).toBeVisible();
        expect(checkbox).toBeDisabled();
        expect(checkbox).not.toBeChecked();
        await submit();
        await waitFor(() => expect(exportPdf.deliverPdf).toHaveBeenCalledOnce());
        expect(exportClaim.claimPdfExport).not.toHaveBeenCalled();
    });

    it('shows the limit and plans without delivery when the claim refuses', async () => {
        vi.mocked(exportClaim.claimPdfExport).mockResolvedValue({
            ok: false,
            limit: new LimitReachedError({ code: 'limit_reached', metric: 'pdf_exports', limit: 10, tier: 'free' }),
        });
        const { user, checkbox, dialog, submit } = await openExport();
        await user.click(checkbox);
        await submit();
        expect(await dialog.findByRole('status')).toHaveTextContent(
            'You have used your 10 free PDF exports this month',
        );
        expect(dialog.getByRole('button', { name: 'See plans' })).toBeVisible();
        expect(checkbox).not.toBeChecked();
        expect(checkbox).toBeDisabled();
        expect(exportPdf.deliverPdf).not.toHaveBeenCalled();
        expect(exportClaim.markExportDelivered).not.toHaveBeenCalled();
    });

    it('omits the count line for unlimited exports', async () => {
        plan(-1);
        const { dialog, checkbox } = await openExport();
        expect(checkbox).toBeEnabled();
        expect(dialog.queryByText(/Counts as|exports left/)).toBeNull();
    });

    it('shows only the cost when usage fails and withholds delivery on a meter error', async () => {
        usage.mockResolvedValue({ data: null, error: { message: 'Offline' } });
        vi.mocked(exportClaim.claimPdfExport).mockResolvedValue({
            ok: false,
            message: exportClaim.EXPORT_OFFLINE_MESSAGE,
        });
        const { user, checkbox, dialog, submit } = await openExport();
        await user.click(checkbox);
        expect(dialog.getByText('Counts as 1 PDF export')).toBeVisible();
        await submit();
        expect(await dialog.findByText(exportClaim.EXPORT_OFFLINE_MESSAGE)).toBeVisible();
        expect(exportPdf.deliverPdf).not.toHaveBeenCalled();
        expect(exportClaim.markExportDelivered).not.toHaveBeenCalled();
    });

    it('does not spend an export if the notebook cannot be appended to the score', async () => {
        vi.mocked(exportPdf.buildAnnotatedPdf).mockResolvedValueOnce(new File(['invalid'], 'broken.pdf'));
        const { user, checkbox, dialog, submit } = await openExport();
        await user.click(checkbox);
        await submit();
        expect(await dialog.findByRole('status')).toHaveTextContent(/PDF/);
        expect(exportClaim.claimPdfExport).not.toHaveBeenCalled();
        expect(exportPdf.deliverPdf).not.toHaveBeenCalled();
    });

    it('says so and does not spend an export when the PDF library cannot be loaded', async () => {
        const error = new TypeError('Failed to fetch dynamically imported module: https://x/assets/pdf-lib-old.js');
        const { user, checkbox, dialog, submit } = await openExport();
        await user.click(checkbox);
        // A thenable, because Vitest wraps an error the factory itself throws.
        vi.doMock('pdf-lib', () => ({ then: () => Promise.reject(error) }) as never);
        try {
            await submit();
            expect(
                await dialog.findByText('Part of Cleffy could not be loaded. Check your connection, then reload.'),
            ).toBeVisible();
        } finally {
            vi.doUnmock('pdf-lib');
        }
        expect(exportClaim.claimPdfExport).not.toHaveBeenCalled();
        expect(exportPdf.deliverPdf).not.toHaveBeenCalled();
        expect(dialog.getByRole('button', { name: 'Export PDF' })).toBeEnabled();
    });

    it('never claims a failed build and keeps the claim for a cancelled share', async () => {
        vi.mocked(exportPdf.buildAnnotatedPdf).mockRejectedValueOnce(new Error('Missing score'));
        vi.mocked(exportPdf.deliverPdf).mockResolvedValueOnce('cancelled');
        const { user, checkbox, dialog, submit } = await openExport();
        await user.click(checkbox);
        await submit();
        expect(await dialog.findByText('Missing score')).toBeVisible();
        expect(exportClaim.claimPdfExport).not.toHaveBeenCalled();
        await submit();
        expect(await dialog.findByText(exportClaim.EXPORT_NOT_SENT_MESSAGE)).toBeVisible();
        expect(exportClaim.claimPdfExport).toHaveBeenCalledOnce();
        expect(exportClaim.markExportDelivered).not.toHaveBeenCalled();
    });
});
