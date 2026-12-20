import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as LessonPagesService from '@/features/notes/lessonPagesService';
import { NotesPanel } from '@/features/notes/NotesPanel';
import type { LessonPageRow, PracticeNoteRow } from '@/types/database';

const listNotes = vi.fn();
const listNoteRecipients = vi.fn();
const createNote = vi.fn();
const updateNote = vi.fn();
const deleteNote = vi.fn();
const listLessonPages = vi.fn();
const listPageInk = vi.fn();
const createLessonPage = vi.fn();
const onOpenPage = vi.fn();

/** Pinned so 'Today' and the note dates below cannot drift apart mid-run. */
const TODAY = '2026-08-26';
let today = TODAY;
const LAST_WEEK = '2026-08-19';
const SOLO_LINE = 'Only you can see these. They stay with this score.';

vi.mock('@/features/notes/notesService', () => ({
    listNotes: (...args: unknown[]) => listNotes(...args),
    listNoteRecipients: (...args: unknown[]) => listNoteRecipients(...args),
    createNote: (...args: unknown[]) => createNote(...args),
    updateNote: (...args: unknown[]) => updateNote(...args),
    deleteNote: (...args: unknown[]) => deleteNote(...args),
    todayIsoDate: () => today,
}));

vi.mock('@/features/notes/lessonPagesService', async (importOriginal) => ({
    ...(await importOriginal<typeof LessonPagesService>()),
    listLessonPages: (...args: unknown[]) => listLessonPages(...args),
    listPageInk: (...args: unknown[]) => listPageInk(...args),
    createLessonPage: (...args: unknown[]) => createLessonPage(...args),
}));

const note = (id: string, body: string, over: Partial<PracticeNoteRow> = {}): PracticeNoteRow => ({
    id,
    document_id: 'doc-1',
    student_user_id: 'student-1',
    author_id: 'teacher-1',
    noted_on: TODAY,
    body,
    shared: false,
    created_at: `${TODAY}T10:00:00Z`,
    updated_at: `${TODAY}T10:00:00Z`,
    ...over,
});

const page = (id: string, over: Partial<LessonPageRow> = {}): LessonPageRow => ({
    id,
    document_id: 'doc-1',
    student_user_id: 'student-1',
    author_id: 'teacher-1',
    noted_on: TODAY,
    position: 1,
    paper: 'staff',
    student_can_draw: false,
    shared: true,
    title: null,
    last_written_at: null,
    created_at: `${TODAY}T09:00:00Z`,
    updated_at: `${TODAY}T09:00:00Z`,
    ...over,
});

const ink = (entries: Record<string, { authors: string[]; days: string[] }>) =>
    new Map(
        Object.entries(entries).map(([id, entry]) => [
            id,
            { authors: new Set(entry.authors), days: new Set(entry.days) },
        ]),
    );

const ada = { studentUserId: 'student-1', displayName: 'Ada Lovelace' };
const bo = { studentUserId: 'student-2', displayName: 'Bo Diddley' };

const renderPanel = (role: 'owner' | 'member', docked = false, readOnly = false) =>
    render(
        <NotesPanel
            documentId="doc-1"
            scoreTitle="Minuet in G"
            role={role}
            docked={docked}
            readOnly={readOnly}
            onOpenPage={onOpenPage}
            onClose={vi.fn()}
        />,
    );

const rowOf = (text: string) => screen.getByText(text).closest('li') as HTMLElement;

beforeEach(() => {
    vi.clearAllMocks();
    today = TODAY;
    listNotes.mockResolvedValue([]);
    listNoteRecipients.mockResolvedValue([ada]);
    listLessonPages.mockResolvedValue([]);
    listPageInk.mockResolvedValue(new Map());
});

afterEach(() => {
    cleanup();
});

describe('NotesPanel — the teacher’s journal', () => {
    it('lists pages and typed notes together by day, newest first, each with Visible to Ada or Only you', async () => {
        listNotes.mockResolvedValue([
            note('n1', 'Shared: metronome at 60.', { shared: true, created_at: `${TODAY}T11:00:00Z` }),
            note('n2', 'Slow practice bars 9 to 16.', {
                noted_on: LAST_WEEK,
                shared: true,
                created_at: `${LAST_WEEK}T16:00:00Z`,
            }),
            note('n3', 'Talk to the parent about the recital.', { noted_on: '2026-08-12' }),
        ]);
        listLessonPages.mockResolvedValue([
            page('p2', { noted_on: LAST_WEEK, position: 2, created_at: `${LAST_WEEK}T15:10:00Z` }),
            page('p1', { noted_on: LAST_WEEK, position: 1, created_at: `${LAST_WEEK}T15:00:00Z` }),
            page('p3', { noted_on: TODAY, paper: 'blank', shared: false, created_at: `${TODAY}T10:00:00Z` }),
        ]);
        listPageInk.mockResolvedValue(
            ink({
                p1: { authors: ['teacher-1'], days: [LAST_WEEK] },
                p2: { authors: ['student-1'], days: [LAST_WEEK] },
            }),
        );
        renderPanel('owner');

        const lastWeekPages = await screen.findByText('Lesson page · 2 pages');
        expect(
            await within(lastWeekPages.closest('li') as HTMLElement).findByText(
                'Staff paper · You drew, Ada Lovelace drew',
            ),
        ).toBeInTheDocument();

        const today = screen.getByRole('region', { name: 'Today' });
        expect(within(today).getByRole('heading', { name: 'Today · Wed, Aug 26' })).toBeInTheDocument();
        expect(within(today).getByText('A few lines to practise before next time')).toBeInTheDocument();

        const days = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
        expect(days).toEqual(['Today · Wed, Aug 26', 'Wed, Aug 19', 'Wed, Aug 12']);
        const rows = screen.getAllByRole('listitem').map((row) => row.textContent);
        expect(rows.map((text) => text?.slice(0, 22))).toEqual([
            'Shared: metronome at 6',
            'Lesson page · 1 pageBl',
            'Slow practice bars 9 t',
            'Lesson page · 2 pagesS',
            'Talk to the parent abo',
        ]);
        expect(within(rowOf('Shared: metronome at 60.')).getByText('Visible to Ada Lovelace')).toBeInTheDocument();
        expect(within(rowOf('Lesson page · 1 page')).getByText('Only you')).toBeInTheDocument();
        expect(within(rowOf('Slow practice bars 9 to 16.')).getByText('Visible to Ada Lovelace')).toBeInTheDocument();
        expect(within(rowOf('Lesson page · 2 pages')).getByText('Visible to Ada Lovelace')).toBeInTheDocument();
        expect(within(rowOf('Talk to the parent about the recital.')).getByText('Only you')).toBeInTheDocument();
        expect(screen.queryByText(SOLO_LINE)).toBeNull();
    });

    it('opens the first page of a day when its row is pressed', async () => {
        listLessonPages.mockResolvedValue([page('p2', { position: 2 }), page('p1')]);
        renderPanel('owner');

        await userEvent.setup().click(await screen.findByRole('button', { name: /Lesson page · 2 pages/ }));

        expect(onOpenPage).toHaveBeenCalledWith('p1');
    });

    it('badges each page of a day when its pages have different audiences', async () => {
        listLessonPages.mockResolvedValue([page('p1', { shared: false }), page('p2', { position: 2 })]);
        renderPanel('owner');

        const row = (await screen.findByText('Lesson page · 2 pages')).closest('li') as HTMLElement;
        expect(within(row).getByRole('button', { name: /Page 1 of 2/ })).toHaveTextContent('Only you');
        expect(within(row).getByRole('button', { name: /Page 2 of 2/ })).toHaveTextContent('Visible to Ada Lovelace');
    });

    it('keeps one badge on a day whose pages share an audience', async () => {
        listLessonPages.mockResolvedValue([page('p1'), page('p2', { position: 2 })]);
        renderPanel('owner');

        const row = (await screen.findByText('Lesson page · 2 pages')).closest('li') as HTMLElement;
        expect(within(row).getAllByText('Visible to Ada Lovelace')).toHaveLength(1);
    });

    it('opens any page of a day from its row', async () => {
        listLessonPages.mockResolvedValue([page('p2', { position: 2 }), page('p1')]);
        renderPanel('owner');

        await userEvent.setup().click(await screen.findByRole('button', { name: /Page 2 of 2/ }));

        expect(onOpenPage).toHaveBeenCalledWith('p2');
    });

    it('never promises a shared page that names no student', async () => {
        listNoteRecipients.mockResolvedValue([ada, bo]);
        listLessonPages.mockResolvedValue([page('p1', { student_user_id: null, shared: true })]);
        renderPanel('owner');

        const row = (await screen.findByText('Lesson page · 1 page')).closest('li') as HTMLElement;
        expect(within(row).getByText('Only you')).toBeInTheDocument();
        expect(screen.queryByText(/Visible to/)).toBeNull();
    });

    it('New page on a group copy addresses the page to the chosen student', async () => {
        const user = userEvent.setup();
        listNoteRecipients.mockResolvedValue([ada, bo]);
        createLessonPage.mockResolvedValue(page('p-new', { student_user_id: 'student-2' }));
        renderPanel('owner');

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        await user.selectOptions(await screen.findByLabelText('Student'), 'Bo Diddley');
        expect(screen.getByLabelText('Who can see it')).toHaveDisplayValue('You and Bo Diddley');
        await user.click(screen.getByRole('button', { name: 'Create page' }));

        await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith('p-new'));
        expect(createLessonPage).toHaveBeenCalledWith(
            expect.objectContaining({ shared: true, studentUserId: 'student-2' }),
        );
    });

    it('keeps the chosen student and Only you when the layout changes under an open New page dialog', async () => {
        const user = userEvent.setup();
        listNoteRecipients.mockResolvedValue([ada, bo]);
        createLessonPage.mockResolvedValue(page('p-new', { student_user_id: 'student-2', shared: false }));
        const panel = (docked: boolean) => (
            <NotesPanel
                documentId="doc-1"
                scoreTitle="Minuet in G"
                role="owner"
                docked={docked}
                readOnly={false}
                onOpenPage={onOpenPage}
                onClose={vi.fn()}
            />
        );
        const { rerender } = render(panel(true));

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        await user.selectOptions(await screen.findByLabelText('Student'), 'Bo Diddley');
        await user.selectOptions(screen.getByLabelText('Who can see it'), 'Only you');
        rerender(panel(false));

        expect(await screen.findByLabelText('Student')).toHaveDisplayValue('Bo Diddley');
        expect(screen.getByLabelText('Who can see it')).toHaveDisplayValue('Only you');
        await user.click(screen.getByRole('button', { name: 'Create page' }));
        await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith('p-new'));
        expect(createLessonPage).toHaveBeenCalledWith(
            expect.objectContaining({ shared: false, studentUserId: 'student-2' }),
        );
    });

    it('takes down an open New page dialog when the score turns read-only', async () => {
        const user = userEvent.setup();
        const panel = (readOnly: boolean) => (
            <NotesPanel
                documentId="doc-1"
                scoreTitle="Minuet in G"
                role="owner"
                docked
                readOnly={readOnly}
                onOpenPage={onOpenPage}
                onClose={vi.fn()}
            />
        );
        const { rerender } = render(panel(false));

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        expect(await screen.findByRole('button', { name: 'Create page' })).toBeInTheDocument();
        rerender(panel(true));

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Create page' })).toBeNull());
        rerender(panel(false));
        expect(screen.queryByRole('button', { name: 'Create page' })).toBeNull();
        expect(createLessonPage).not.toHaveBeenCalled();
    });

    it('ignores a canceled page request that settles while the next one is saving', async () => {
        const user = userEvent.setup();
        listNoteRecipients.mockResolvedValue([ada, bo]);
        const held: { resolve: (row: LessonPageRow) => void; reject: (err: Error) => void }[] = [];
        createLessonPage.mockImplementation(
            () => new Promise<LessonPageRow>((resolve, reject) => held.push({ resolve, reject })),
        );
        renderPanel('owner', true);

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        await user.click(await screen.findByRole('button', { name: 'Create page' }));
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        await user.click(screen.getByRole('button', { name: /New page/ }));
        await user.selectOptions(await screen.findByLabelText('Student'), 'Bo Diddley');
        await user.selectOptions(screen.getByLabelText('Who can see it'), 'Only you');
        const create = screen.getByRole('button', { name: 'Create page' });
        await user.click(create);

        held[0]?.reject(new Error('Could not add that page: timeout'));
        await waitFor(() => expect(createLessonPage).toHaveBeenCalledTimes(2));
        await new Promise((tick) => setTimeout(tick, 0));
        expect(screen.queryByText('Could not add that page: timeout')).toBeNull();
        expect(create).toBeDisabled();
        await user.click(create);
        expect(createLessonPage).toHaveBeenCalledTimes(2);

        held[1]?.reject(new Error('Could not add that page: offline'));
        expect(await screen.findByText('Could not add that page: offline')).toBeInTheDocument();
        expect(create).toBeEnabled();
    }, 15_000);

    it('stays on the open New page when a canceled request succeeds late', async () => {
        const user = userEvent.setup();
        const held: ((row: LessonPageRow) => void)[] = [];
        createLessonPage.mockImplementation(() => new Promise<LessonPageRow>((resolve) => held.push(resolve)));
        renderPanel('owner', true);

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        await user.click(await screen.findByRole('button', { name: 'Create page' }));
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        await user.click(screen.getByRole('button', { name: /New page/ }));
        await user.click(await screen.findByRole('button', { name: 'Create page' }));

        held[0]?.(page('p-canceled'));
        await new Promise((tick) => setTimeout(tick, 0));
        expect(onOpenPage).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Create page' })).toBeDisabled();

        held[1]?.(page('p-new'));
        await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith('p-new'));
        expect(onOpenPage).toHaveBeenCalledTimes(1);
    }, 15_000);

    it('offers no New page on a read-only score', async () => {
        renderPanel('owner', false, true);

        expect(await screen.findByRole('button', { name: /Type a note/ })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /New page/ })).toBeNull();
    });

    it('starts the visibility checkbox checked on a copy with a student', async () => {
        const user = userEvent.setup();
        createNote.mockResolvedValue(note('n9', 'Bars 12–16, hands separately.', { shared: true }));
        renderPanel('owner');

        expect(screen.queryByLabelText('New note')).toBeNull();
        await user.click(await screen.findByRole('button', { name: /Type a note/ }));
        expect(screen.getByRole('checkbox', { name: 'Visible to Ada Lovelace' })).toBeChecked();
        await user.type(screen.getByLabelText('New note'), 'Bars 12–16, hands separately.');
        await user.click(screen.getByRole('button', { name: 'Save' }));

        expect(createNote).toHaveBeenCalledWith('doc-1', 'Bars 12–16, hands separately.', TODAY, true, 'student-1');
        const today = screen.getByRole('region', { name: 'Today' });
        expect(await within(today).findByText('Bars 12–16, hands separately.')).toBeInTheDocument();
        expect(screen.queryByLabelText('New note')).toBeNull();
    });

    it('writes a private note when the box is unticked', async () => {
        const user = userEvent.setup();
        listNoteRecipients.mockResolvedValue([ada, bo]);
        createNote.mockResolvedValue(note('n9', 'Private.'));
        renderPanel('owner');

        await user.click(await screen.findByRole('button', { name: /Type a note/ }));
        await user.type(screen.getByLabelText('New note'), 'Private.');
        await user.click(screen.getByRole('checkbox', { name: 'Visible to student' }));
        await user.click(screen.getByRole('button', { name: 'Save' }));

        expect(createNote).toHaveBeenCalledWith('doc-1', 'Private.', TODAY, false, 'student-1');
    });

    it('shares an existing private note from its actions', async () => {
        const user = userEvent.setup();
        const priv = note('n1', 'Still rushing the left hand.');
        listNotes.mockResolvedValue([priv]);
        updateNote.mockResolvedValue({ ...priv, shared: true });
        renderPanel('owner');

        await user.click(await screen.findByRole('button', { name: 'Note actions' }));
        await user.click(screen.getByRole('button', { name: 'Make visible to student' }));

        expect(updateNote).toHaveBeenCalledWith('n1', { shared: true });
        await waitFor(() => expect(screen.queryByText('Only you')).not.toBeInTheDocument());
        expect(within(rowOf('Still rushing the left hand.')).getByText('Visible to Ada Lovelace')).toBeInTheDocument();
    });

    it('draws "Visible to student" as the shared checkbox row: one native box behind a 20px check in a 44px row', async () => {
        const user = userEvent.setup();
        listNoteRecipients.mockResolvedValue([ada, bo]);
        renderPanel('owner');

        await user.click(await screen.findByRole('button', { name: /Type a note/ }));
        const box = screen.getByRole('checkbox', { name: 'Visible to student' });
        expect(screen.getAllByRole('checkbox')).toHaveLength(1);
        expect(box).toHaveClass('peer', 'sr-only');
        const row = box.closest('label') as HTMLElement;
        const mark = box.nextElementSibling as HTMLElement;
        expect(row).toHaveClass('min-h-11');
        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(mark).toHaveClass('size-5', 'peer-focus-visible:outline-2', 'peer-focus-visible:outline-offset-2');
        expect(box).toBeChecked();
        expect(mark.querySelector('svg')).not.toBeNull();
        expect(row).toHaveClass('bg-accent/7');

        await user.click(box);
        expect(box).not.toBeChecked();
        expect(mark.querySelector('svg')).toBeNull();
        expect(row).not.toHaveClass('bg-accent/7');

        box.focus();
        await user.keyboard(' ');
        expect(box).toBeChecked();
    });

    it('opens at the Practice notes reference width as a sheet, and as an aside when docked', async () => {
        renderPanel('owner');
        expect(await screen.findByRole('dialog', { name: 'Practice notes' })).toHaveClass('max-w-[480px]');
        cleanup();

        renderPanel('owner', true);
        const aside = await screen.findByRole('complementary', { name: 'Practice notes' });
        expect(aside).toHaveClass('max-w-[460px]');
        expect(within(aside).getByRole('heading', { level: 2, name: 'Practice notes' })).toBeInTheDocument();
        expect(within(aside).getByRole('button', { name: 'Close' })).toBeInTheDocument();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(await within(aside).findByRole('button', { name: 'Open notebook' })).toBeInTheDocument();
    });
});

describe('NotesPanel — a solo player’s own score', () => {
    beforeEach(() => {
        listNoteRecipients.mockResolvedValue([]);
    });

    it('shows the solo line and only the Today card when empty, with no checkbox and no badges', async () => {
        const user = userEvent.setup();
        listNotes.mockResolvedValue([note('n1', 'Bars 17 to 24 clean at 84.', { student_user_id: null })]);
        renderPanel('owner', true);

        expect(await screen.findByText(SOLO_LINE)).toBeInTheDocument();
        expect(screen.getByText("A few lines about today's practice")).toBeInTheDocument();
        expect(screen.getByText('Write or draw by hand, on blank or staff paper')).toBeInTheDocument();
        expect(screen.queryByText('Assign this score to a student to share notes with them.')).toBeNull();
        expect(screen.queryByText(/Visible to/)).toBeNull();
        expect(screen.queryByText('Only you')).toBeNull();

        await user.click(screen.getByRole('button', { name: /Type a note/ }));
        expect(screen.getByLabelText('New note')).toBeInTheDocument();
        expect(screen.queryByRole('checkbox')).toBeNull();
    });

    it('New page opens the page dialog and opens the created page', async () => {
        const user = userEvent.setup();
        createLessonPage.mockResolvedValue(page('p-new', { student_user_id: null, shared: false }));
        renderPanel('owner', true);

        await user.click(await screen.findByRole('button', { name: /New page/ }));
        await user.click(await screen.findByRole('button', { name: 'Create page' }));

        await waitFor(() => expect(onOpenPage).toHaveBeenCalledWith('p-new'));
        expect(createLessonPage).toHaveBeenCalledWith(expect.objectContaining({ studentUserId: null, notedOn: TODAY }));
    });

    it('a page started on an earlier day and written today stays under its start day with the new last-written date', async () => {
        listLessonPages.mockResolvedValue([
            page('old', {
                student_user_id: null,
                shared: false,
                noted_on: LAST_WEEK,
                title: 'Fingering ideas',
                created_at: `${LAST_WEEK}T15:00:00Z`,
                last_written_at: new Date(2026, 7, 26, 18).toISOString(),
            }),
            page('mid', {
                student_user_id: null,
                shared: false,
                noted_on: '2026-08-12',
                title: 'Scales',
                created_at: '2026-08-12T15:00:00Z',
                last_written_at: '2026-08-12T16:00:00Z',
            }),
        ]);
        listPageInk.mockResolvedValue(ink({ old: { authors: ['teacher-1'], days: [LAST_WEEK, '2026-08-22', TODAY] } }));
        renderPanel('owner', true);

        const row = (await screen.findByText('Fingering ideas · 1 page')).closest('li') as HTMLElement;
        const today = screen.getByRole('region', { name: 'Today' });
        expect(today).not.toContainElement(row);
        const lastWeek = screen.getByRole('heading', { name: 'Wed, Aug 19' }).closest('section') as HTMLElement;
        expect(lastWeek).toContainElement(row);
        expect(await within(row).findByText('Staff paper · written on 3 days, last Aug 26')).toBeInTheDocument();

        expect(within(today).getByText('Fingering ideas')).toBeInTheDocument();
        expect(within(today).getByText('Started Aug 19 · last written Wed, Aug 26')).toBeInTheDocument();
        await userEvent.setup().click(within(today).getByRole('button', { name: 'Keep writing' }));
        expect(onOpenPage).toHaveBeenCalledWith('old');
    });

    it('a page started today shows as the running page in the Today card', async () => {
        listLessonPages.mockResolvedValue([page('p1', { student_user_id: null, shared: false, paper: 'blank' })]);
        renderPanel('owner', true);

        const today = await screen.findByRole('region', { name: 'Today' });
        expect(await within(today).findByText('Practice page')).toBeInTheDocument();
        expect(within(today).getByText('Started Aug 26')).toBeInTheDocument();
        await userEvent.setup().click(within(today).getByRole('button', { name: 'Keep writing' }));
        expect(onOpenPage).toHaveBeenCalledWith('p1');
    });
});

describe('NotesPanel — Keep writing', () => {
    beforeEach(() => {
        listNoteRecipients.mockResolvedValue([]);
    });

    const solo = (id: string, over: Partial<LessonPageRow>) =>
        page(id, { student_user_id: null, shared: false, ...over });

    it('reopens the page created after a later write elsewhere', async () => {
        listLessonPages.mockResolvedValue([
            solo('a', { title: 'Morning', created_at: `${TODAY}T09:00:00Z` }),
            solo('old', {
                noted_on: LAST_WEEK,
                title: 'Last week',
                created_at: `${LAST_WEEK}T09:00:00Z`,
                last_written_at: `${TODAY}T10:00:00Z`,
            }),
            solo('c', { title: 'Late morning', position: 2, created_at: `${TODAY}T11:00:00Z` }),
        ]);
        renderPanel('owner', true);

        const today = await screen.findByRole('region', { name: 'Today' });
        expect(await within(today).findByText('Late morning')).toBeInTheDocument();
        await userEvent.setup().click(within(today).getByRole('button', { name: 'Keep writing' }));
        expect(onOpenPage).toHaveBeenCalledWith('c');
    });

    it('names the page it reopens', async () => {
        listLessonPages.mockResolvedValue([
            solo('s', { title: 'Scales', created_at: `${TODAY}T09:00:00Z` }),
            solo('arp', { title: 'Arpeggios', position: 2, created_at: `${TODAY}T10:00:00Z` }),
        ]);
        renderPanel('owner', true);

        const today = await screen.findByRole('region', { name: 'Today' });
        const card = (await within(today).findByRole('button', { name: 'Keep writing' })).parentElement as HTMLElement;
        expect(within(card).getByText('Arpeggios')).toBeInTheDocument();
        await userEvent.setup().click(within(card).getByRole('button', { name: 'Keep writing' }));
        expect(onOpenPage).toHaveBeenCalledWith('arp');
    });
});

describe('NotesPanel — the student’s view', () => {
    const DEC_15 = '2026-12-15';
    const DEC_10 = '2026-12-10';

    beforeEach(() => {
        today = DEC_15;
    });

    const sharedLessons = () => {
        listNotes.mockResolvedValue([
            note('n1', 'Hands together on bars 1 to 8 only, slow.', {
                noted_on: DEC_15,
                shared: true,
                created_at: `${DEC_15}T10:00:00Z`,
            }),
            note('n2', 'Slow practice bars 9 to 16.', {
                noted_on: DEC_10,
                shared: true,
                created_at: `${DEC_10}T16:00:00Z`,
            }),
            // The panel filters as well as the policy does, so a leak stays invisible.
            note('n3', 'Private: still rushing the left hand.', { noted_on: DEC_15 }),
        ]);
        listLessonPages.mockResolvedValue([
            page('today', { noted_on: DEC_15, created_at: `${DEC_15}T09:00:00Z` }),
            page('dec10-2', { noted_on: DEC_10, position: 2, paper: 'blank', created_at: `${DEC_10}T15:10:00Z` }),
            page('dec10-1', { noted_on: DEC_10, position: 1, paper: 'blank', created_at: `${DEC_10}T15:00:00Z` }),
            page('private', { noted_on: '2026-12-03', shared: false, created_at: '2026-12-03T15:00:00Z' }),
            page('nobody', { noted_on: '2026-11-26', student_user_id: null, created_at: '2026-11-26T15:00:00Z' }),
        ]);
        listPageInk.mockResolvedValue(
            ink({
                today: { authors: ['teacher-1'], days: [DEC_15] },
                'dec10-2': { authors: ['teacher-1', 'student-1'], days: [DEC_10] },
            }),
        );
    };

    it('lists shared pages and shared typed notes by day, newest first, and omits private ones', async () => {
        sharedLessons();
        renderPanel('member');

        const twoPages = await screen.findByText('Lesson page · 2 pages');
        expect(await within(rowOf('Lesson page · 2 pages')).findByText('Blank · you drew on it too')).toBeVisible();
        expect(twoPages).toBeInTheDocument();
        expect(within(rowOf('Lesson page')).getByText('Staff paper · tap to open')).toBeInTheDocument();

        expect(screen.getByText('Notes your teacher has shared with you.')).toBeInTheDocument();
        const headings = screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
        expect(headings).toEqual(['Today', 'Thu, Dec 10']);
        const todaySection = screen.getByRole('heading', { name: 'Today' }).closest('section') as HTMLElement;
        expect(within(todaySection).getByText('Lesson page')).toBeInTheDocument();
        expect(within(todaySection).getByText('Hands together on bars 1 to 8 only, slow.')).toBeInTheDocument();
        const dec10 = screen.getByRole('heading', { name: 'Thu, Dec 10' }).closest('section') as HTMLElement;
        expect(within(dec10).getByText('Lesson page · 2 pages')).toBeInTheDocument();
        expect(within(dec10).getByText('Slow practice bars 9 to 16.')).toBeInTheDocument();

        expect(screen.queryByText('Private: still rushing the left hand.')).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Thu, Dec 3' })).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Thu, Nov 26' })).not.toBeInTheDocument();

        const openNotebook = screen.getByRole('button', { name: 'Open notebook' });
        expect(openNotebook).toHaveClass('w-full');
        expect(screen.getAllByRole('button', { name: 'Open notebook' })).toHaveLength(1);
        expect(screen.getByText('Pages and notes your teacher keeps private never show here.')).toBeInTheDocument();

        expect(screen.queryByText('New page')).not.toBeInTheDocument();
        expect(screen.queryByText('Type a note')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('New note')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Note actions' })).not.toBeInTheDocument();
        expect(screen.queryByText(/^Visible to/)).not.toBeInTheDocument();
        expect(screen.queryByText('Only you')).not.toBeInTheDocument();
        expect(screen.queryByText('Page 1 of 2')).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'No notes from your teacher yet.' })).not.toBeInTheDocument();

        expect(listLessonPages).toHaveBeenCalledWith('doc-1');
        expect(listPageInk).toHaveBeenCalledWith('doc-1');
        expect(listNoteRecipients).not.toHaveBeenCalled();
    });

    it('opens the first page of a day from its row', async () => {
        sharedLessons();
        renderPanel('member');
        await userEvent.setup().click((await screen.findByText('Lesson page · 2 pages')).closest('button')!);
        expect(onOpenPage).toHaveBeenCalledWith('dec10-1');
    });

    it('shows a shared page with no typed notes instead of the empty state', async () => {
        listLessonPages.mockResolvedValue([page('p1', { noted_on: DEC_15 })]);
        renderPanel('member');
        expect(await screen.findByText('Lesson page')).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'No notes from your teacher yet.' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open notebook' })).toBeInTheDocument();
    });

    it('explains the silence when nothing has been shared, with no notebook to open', async () => {
        listNotes.mockResolvedValue([note('n1', 'Private only.')]);
        listLessonPages.mockResolvedValue([page('p1', { shared: false })]);
        renderPanel('member');
        expect(await screen.findByRole('heading', { name: 'No notes from your teacher yet.' })).toBeInTheDocument();
        expect(screen.getByText('Anything they write for you about this piece will show up here.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Open notebook' })).not.toBeInTheDocument();
        expect(screen.getByText('Pages and notes your teacher keeps private never show here.')).toBeInTheDocument();
        expect(screen.queryByText('Private only.')).not.toBeInTheDocument();
    });
});
