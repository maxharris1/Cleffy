import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as pages from '@/features/notes/lessonPagesService';
import { NotesPanel } from '@/features/notes/NotesPanel';
import * as notes from '@/features/notes/notesService';
import type { LessonPageRow, PracticeNoteRow } from '@/types/database';

vi.mock('@/features/notes/notesService');
vi.mock('@/features/notes/lessonPagesService', { spy: true });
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

const onClose = vi.fn();
const onOpenPage = vi.fn();
const renderPanel = (docked = true, role: 'owner' | 'member' = 'owner') => {
    render(
        <NotesPanel
            documentId="score"
            scoreTitle="Minuet in G"
            role={role}
            docked={docked}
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

beforeEach(() => {
    vi.clearAllMocks();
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
        expect(screen.queryByText(/Only you|Visible to|Export PDF/)).toBeNull();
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
});
