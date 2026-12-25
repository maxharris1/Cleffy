import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LimitReachedError } from '@/features/billing/limitErrors';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import type * as copyIndexModule from '@/features/roster/copyIndex';
import { buildCopyIndex } from '@/features/roster/copyIndex';
import { RosterPage } from '@/features/roster/RosterPage';
import type { RosterAssignment } from '@/features/roster/rosterService';
import { StudentDetailPage } from '@/features/roster/StudentDetailPage';
import { getDb } from '@/sync/db';
import type { AssignmentRow, ManagedStudentRow } from '@/types/database';

const listRoster = vi.fn();
const readAssignments = vi.fn();
const withTitles = vi.fn();
const listAssignmentsForStudents = vi.fn();
const documentThumbRevs = vi.fn();
const setAssignmentAccess = vi.fn();
const unassignScore = vi.fn();
const fetchStudentTimeline = vi.fn();
const resetStudentAccess = vi.fn();
const archiveStudent = vi.fn();
const deleteStudent = vi.fn();
const restoreStudent = vi.fn();
const fetchCopyIndex = vi.fn();

vi.mock('@/features/roster/copyIndex', async (importActual) => ({
    ...(await importActual<typeof copyIndexModule>()),
    fetchCopyIndex: (...args: unknown[]) => fetchCopyIndex(...args),
}));

vi.mock('@/features/roster/rosterService', () => ({
    findRosterStudent: async (studentId: string) =>
        ((await listRoster()) as ManagedStudentRow[]).find((row) => row.id === studentId) ?? null,
    listRoster: (...args: unknown[]) => listRoster(...args),
    readAssignments: (...args: unknown[]) => readAssignments(...args),
    withTitles: (...args: unknown[]) => withTitles(...args),
    listAssignmentsForStudents: (...args: unknown[]) => listAssignmentsForStudents(...args),
    documentThumbRevs: (...args: unknown[]) => documentThumbRevs(...args),
    setAssignmentAccess: (...args: unknown[]) => setAssignmentAccess(...args),
    unassignScore: (...args: unknown[]) => unassignScore(...args),
    fetchStudentTimeline: (...args: unknown[]) => fetchStudentTimeline(...args),
    resetStudentAccess: (...args: unknown[]) => resetStudentAccess(...args),
    archiveStudent: (...args: unknown[]) => archiveStudent(...args),
    deleteStudent: (...args: unknown[]) => deleteStudent(...args),
    restoreStudent: (...args: unknown[]) => restoreStudent(...args),
    attestationFor: (country: string, countryName: string) => ({ country, countryName, attested: true }),
    attestationProblem: (country: string, confirmed: boolean) =>
        !country
            ? 'Choose the country the student lives in.'
            : !confirmed
              ? 'Confirm the student meets the minimum age for their country.'
              : null,
}));

vi.mock('@/features/library/ScoreThumb', () => ({
    ScoreThumb: ({ docId }: { docId: string }) => <span data-testid="thumb">{docId}</span>,
}));

const student = (id: string, displayName: string, overrides: Partial<ManagedStudentRow> = {}): ManagedStudentRow => ({
    id,
    teacher_id: 'teacher-1',
    student_user_id: `${id}-user`,
    display_name: displayName,
    parent_email: null,
    auth_method: 'code',
    username: null,
    student_email: null,
    claimed_at: null,
    archived_at: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    country: null,
    age_attested_at: null,
    age_attested_min_age: null,
    ...overrides,
});

const assigned = (
    documentId: string,
    documentTitle: string,
    studentUserId: string,
    overrides: Partial<RosterAssignment['assignment']> = {},
): RosterAssignment => ({
    assignment: {
        id: `assignment-${documentId}`,
        document_id: documentId,
        student_user_id: studentUserId,
        assigned_by: 'teacher-1',
        note: null,
        due_at: null,
        access: 'edit',
        created_at: '2026-08-01T00:00:00Z',
        updated_at: '2026-08-01T00:00:00Z',
        ...overrides,
    },
    documentTitle,
    copyOf: null,
});

/** Serves these scores as the two reads the page makes: the assignment rows, then their titles. */
const serveAssignments = (scores: RosterAssignment[]) => {
    readAssignments.mockResolvedValue(scores.map(({ assignment }) => assignment));
    withTitles.mockImplementation(async (rows: AssignmentRow[]) =>
        scores.filter(({ assignment }) => rows.includes(assignment)),
    );
};

const inFuture = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

const scoreItems = async () =>
    within((await screen.findByRole('heading', { level: 2, name: /’s scores$/ })).closest('section')!).getAllByRole(
        'listitem',
    );

const section = async (name: string) =>
    within((await screen.findByRole('heading', { level: 2, name })).closest('section')!);

const rosterContext = {
    userId: 'teacher-1',
    tier: 'free',
    canManageStudents: true,
    openPricing: vi.fn(),
} as unknown as LibraryOutletContext;

const renderRoster = () =>
    render(
        <MemoryRouter initialEntries={['/students']}>
            <Routes>
                <Route element={<Outlet context={rosterContext} />}>
                    <Route path="/students" element={<RosterPage />} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );

const renderAt = (path: string) =>
    render(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route
                    element={
                        <main>
                            <Outlet context={{ userId: 'teacher-1' }} />
                        </main>
                    }
                >
                    <Route path="/students/:studentId" element={<StudentDetailPage />} />
                </Route>
                <Route path="/library" element={<p>library page</p>} />
                <Route path="/students" element={<p>roster page</p>} />
            </Routes>
        </MemoryRouter>,
    );

beforeEach(() => {
    listRoster.mockResolvedValue([student('s1', 'Leo Martin', { username: 'leo_plays', claimed_at: '2026-08-02' })]);
    serveAssignments([
        assigned('doc-1', 'Für Elise', 's1-user', { due_at: inFuture(3), note: 'Start at bar 9.' }),
        assigned('doc-2', 'Minuet in G', 's1-user', { access: 'view' }),
    ]);
    documentThumbRevs.mockResolvedValue(new Map());
    setAssignmentAccess.mockResolvedValue(undefined);
    unassignScore.mockResolvedValue(undefined);
    fetchStudentTimeline.mockResolvedValue([]);
    fetchCopyIndex.mockResolvedValue(buildCopyIndex([], [], []));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe('StudentDetailPage', () => {
    it('shows a loading state until the roster arrives', () => {
        listRoster.mockReturnValue(new Promise(() => undefined));
        renderAt('/students/s1');
        expect(screen.getByText('Loading student…')).toBeInTheDocument();
    });

    it('asks for the student before it unmounts, so no roster read lands after it', async () => {
        renderAt('/students/s1').unmount();
        const readsAtUnmount = listRoster.mock.calls.length;

        await getDb().rosterCache.get('teacher-1');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(readsAtUnmount).toBe(1);
        expect(listRoster).toHaveBeenCalledTimes(1);
    });

    it('heads the page with the name, the username, the count and the next due date', async () => {
        renderAt('/students/s1');

        expect(await screen.findByRole('heading', { level: 1, name: 'Leo Martin' })).toBeInTheDocument();
        expect(screen.getByText(/@leo_plays · 2 scores · next due/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Students' })).toHaveAttribute('href', '/students');
        expect(screen.getByRole('link', { name: 'Assign a score' })).toHaveAttribute('href', '/library?assign=s1');
        expect(screen.queryByText('Write a note')).not.toBeInTheDocument();
    });

    it('leaves out the parts of the line it has no data for', async () => {
        serveAssignments([]);
        listRoster.mockResolvedValue([student('s1', 'Leo Martin')]);
        renderAt('/students/s1');

        expect(await screen.findByText('0 scores')).toBeInTheDocument();
        expect(screen.queryByText(/@/)).not.toBeInTheDocument();
        expect(screen.queryByText(/next due/)).not.toBeInTheDocument();
    });

    it('lets a long username wrap on its own so it never stacks a short name’s avatar', async () => {
        listRoster.mockResolvedValue([student('s1', 'Leo Martin', { username: 'maximumwoodwindmusic' })]);
        renderAt('/students/s1');

        const heading = await screen.findByRole('heading', { level: 1, name: 'Leo Martin' });
        expect(screen.getByText(/^@maximumwoodwindmusic ·/).closest('[class*="overflow-wrap:break-word"]')).toBeNull();
        expect(heading.className).toContain('overflow-wrap:break-word');
    });

    it('lists each assignment with its links, due pill, note and controls', async () => {
        renderAt('/students/s1');

        expect(await screen.findByRole('heading', { level: 2, name: 'Leo Martin’s scores' })).toBeInTheDocument();
        const items = await scoreItems();
        expect(items).toHaveLength(2);
        const first = within(items[0]!);
        expect(first.getByRole('link', { name: 'Für Elise' })).toHaveAttribute('href', '/doc/doc-1');
        expect(first.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/doc/doc-1');
        expect(first.getByText(/^Due /)).toBeInTheDocument();
        expect(first.getByText('Start at bar 9.')).toBeInTheDocument();
        expect(first.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(items[1]!).getByRole('button', { name: 'View' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByText(/own copy/)).not.toBeInTheDocument();
    });

    it('labels each score as the student’s own copy or one shared with others', async () => {
        const leo = student('s1', 'Leo Martin');
        const chloe = student('s2', 'Chloe Durand');
        fetchCopyIndex.mockResolvedValue(
            buildCopyIndex(
                [
                    { document_id: 'doc-1', student_user_id: 's1-user' },
                    { document_id: 'doc-2', student_user_id: 's1-user' },
                    { document_id: 'doc-2', student_user_id: 's2-user' },
                ],
                [
                    { id: 'doc-1', copy_of: 'orig-1', copy_kind: 'student' },
                    { id: 'doc-2', copy_of: 'orig-2', copy_kind: 'group' },
                ],
                [chloe, leo],
            ),
        );
        renderAt('/students/s1');

        const items = await scoreItems();
        expect(await within(items[0]!).findByText('Own copy')).toBeInTheDocument();
        expect(within(items[1]!).getByText('Shared with Chloe')).toBeInTheDocument();
        expect(screen.getByText('Each one is their copy. Your original stays clean.')).toBeInTheDocument();
        expect(screen.queryByText(/\b(His|Her)\b/)).not.toBeInTheDocument();
    });

    it('lists the scores without labels when the copies cannot be read', async () => {
        fetchCopyIndex.mockRejectedValue(new Error('offline'));
        renderAt('/students/s1');

        expect(await scoreItems()).toHaveLength(2);
        expect(screen.queryByText('Own copy')).not.toBeInTheDocument();
    });

    it('leaves out the copy line when nothing is assigned', async () => {
        serveAssignments([]);
        renderAt('/students/s1');

        expect(
            await screen.findByText('Nothing assigned yet. Use Assign a score to pick one from your library.'),
        ).toBeInTheDocument();
        expect(screen.queryByText(/Your original stays clean/)).not.toBeInTheDocument();
    });

    it('shows a student with nothing assigned without waiting on the studio’s copies', async () => {
        serveAssignments([]);
        fetchCopyIndex.mockReturnValue(new Promise(() => undefined));
        renderAt('/students/s1');

        expect(await screen.findByText('Sign-in and details')).toBeInTheDocument();
        expect(fetchCopyIndex).not.toHaveBeenCalled();
    });

    it('starts the previews and the copies while the titles are still loading', async () => {
        withTitles.mockReturnValue(new Promise(() => undefined));
        renderAt('/students/s1');

        await waitFor(() => expect(withTitles).toHaveBeenCalledTimes(1));
        expect(documentThumbRevs).toHaveBeenCalledWith(['doc-1', 'doc-2']);
        expect(fetchCopyIndex).toHaveBeenCalledTimes(1);
        expect(screen.getByText('Loading student…')).toBeInTheDocument();
    });

    it('shows a failed title read, and a copy read that fails after it goes unnoticed', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        let failCopies!: (reason: Error) => void;
        fetchCopyIndex.mockReturnValue(
            new Promise((_, reject) => {
                failCopies = reject;
            }),
        );
        withTitles.mockRejectedValue(new Error('Could not load score titles: offline'));
        try {
            renderAt('/students/s1');
            const scores = await section('Leo Martin’s scores');
            expect(scores.getByText('Could not load score titles: offline')).toBeInTheDocument();

            failCopies(new Error('copies offline'));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(unhandled).not.toHaveBeenCalled();
            expect(scores.getByText('Could not load score titles: offline')).toBeInTheDocument();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('flips access on the existing assignment', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[0]!);
        await user.click(item.getByRole('button', { name: 'View' }));

        await waitFor(() => expect(setAssignmentAccess).toHaveBeenCalledWith('doc-1', 's1-user', 'view'));
    });

    it('unassigns a score and reloads the list', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[1]!);
        await user.click(item.getByRole('button', { name: 'Unassign' }));

        await waitFor(() => expect(unassignScore).toHaveBeenCalledWith('doc-2', 's1-user'));
        await waitFor(() => expect(listRoster).toHaveBeenCalledTimes(2));
    });

    it('shows the load error when the roster cannot be read', async () => {
        listRoster.mockRejectedValue(new Error('Could not load your roster: offline'));
        renderAt('/students/s1');

        expect(await screen.findByText('Could not load your roster: offline')).toBeInTheDocument();
    });

    it('renders the not-found page for an id that is not on this roster', async () => {
        renderAt('/students/someone-else');

        expect(await screen.findByRole('heading', { name: 'Tacet.' })).toBeInTheDocument();
        expect(screen.queryByText('Leo Martin')).not.toBeInTheDocument();
        expect(screen.getAllByRole('main')).toHaveLength(1);
    });

    it('renders the not-found page for an absent id even when assignments cannot be read', async () => {
        listRoster.mockResolvedValue([]);
        readAssignments.mockRejectedValue(new Error('Could not load assignments: offline'));
        renderAt('/students/s1');

        expect(await screen.findByRole('heading', { name: 'Tacet.' })).toBeInTheDocument();
        expect(screen.queryByText(/Could not load assignments/)).not.toBeInTheDocument();
    });

    it('asks only for this student’s assignments', async () => {
        renderAt('/students/s1');

        await scoreItems();
        expect(readAssignments).toHaveBeenCalledWith('s1-user');
    });

    it('drops an unassigned row even when the refresh after it fails', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[1]!);
        listRoster.mockRejectedValue(new Error('Could not load your roster: offline'));
        await user.click(item.getByRole('button', { name: 'Unassign' }));

        expect(await screen.findByText('Could not load your roster: offline')).toBeInTheDocument();
        expect(await scoreItems()).toHaveLength(1);
        expect(screen.queryByRole('link', { name: 'Minuet in G' })).not.toBeInTheDocument();
        expect(screen.getByText(/1 score\b/)).toBeInTheDocument();
    });

    it('keeps the remaining scores beside the error when the score read after an unassign fails', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[1]!);
        readAssignments.mockRejectedValue(new Error('Could not load assignments: offline'));
        await user.click(item.getByRole('button', { name: 'Unassign' }));

        expect(await screen.findByText('Could not load assignments: offline')).toBeInTheDocument();
        expect(await scoreItems()).toHaveLength(1);
        expect(screen.getAllByRole('link', { name: 'Für Elise' }).length).toBeGreaterThan(0);
        expect(screen.queryByRole('link', { name: 'Minuet in G' })).not.toBeInTheDocument();
        expect(screen.getByText(/1 score\b/)).toBeInTheDocument();
    });

    it('keeps a changed access beside the error when the score read after it fails', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[0]!);
        readAssignments.mockRejectedValue(new Error('Could not load assignments: offline'));
        await user.click(item.getByRole('button', { name: 'View' }));

        expect(await screen.findByText('Could not load assignments: offline')).toBeInTheDocument();
        expect(await scoreItems()).toHaveLength(2);
        expect(item.getByRole('button', { name: 'View' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps the scores on screen when the score read after a reset fails', async () => {
        resetStudentAccess.mockImplementation(async () => {
            readAssignments.mockRejectedValue(new Error('score list unavailable'));
            return { loginCode: 'ABCD-EFGH', username: null };
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        await scoreItems();
        await user.click(await screen.findByRole('button', { name: 'Reset access…' }));
        await user.click(
            within(await screen.findByRole('alertdialog')).getByRole('button', { name: /New code|Reset/ }),
        );
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(card).getByRole('button', { name: 'Done' }));

        expect(await screen.findByText('score list unavailable')).toBeInTheDocument();
        expect(await scoreItems()).toHaveLength(2);
    });

    it('shows the access a successful change set even when the refresh after it fails', async () => {
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[0]!);
        listRoster.mockRejectedValue(new Error('Could not load your roster: offline'));
        await user.click(item.getByRole('button', { name: 'View' }));

        expect(await screen.findByText('Could not load your roster: offline')).toBeInTheDocument();
        expect(item.getByRole('button', { name: 'View' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('rewrites the roster’s cached count when a score is unassigned', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [student('s1', 'Leo Martin')],
            assignmentCounts: [
                ['s1-user', 2],
                ['s2-user', 4],
            ],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await scoreItems())[1]!);
        listRoster.mockReturnValue(new Promise(() => undefined));
        await user.click(item.getByRole('button', { name: 'Unassign' }));

        await waitFor(async () => {
            const cached = await getDb().rosterCache.get('teacher-1');
            expect(new Map(cached?.assignmentCounts)).toEqual(
                new Map([
                    ['s1-user', 1],
                    ['s2-user', 4],
                ]),
            );
        });
        await getDb().rosterCache.clear();
    });
    it('corrects a stale cached count after an access change even when the score read after it fails', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [student('s1', 'Leo Martin')],
            assignmentCounts: [['s1-user', 2]],
            assignmentRevs: [['s1-user', 'prior-rev']],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        serveAssignments([assigned('doc-1', 'Für Elise', 's1-user')]);
        const user = userEvent.setup();
        const { unmount } = renderAt('/students/s1');

        const item = within((await scoreItems())[0]!);
        readAssignments.mockRejectedValue(new Error('Could not load assignments: offline'));
        await user.click(item.getByRole('button', { name: 'View' }));
        expect(await screen.findByText('Could not load assignments: offline')).toBeInTheDocument();
        await getDb().transaction('r', getDb().rosterCache, () => undefined);
        unmount();

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        renderRoster();

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toHaveTextContent('1 score');
        await getDb().rosterCache.clear();
    });

    it('lists practice notes with the day, piece, text and who can see each one', async () => {
        fetchStudentTimeline.mockResolvedValue([
            {
                note: {
                    id: 'n1',
                    document_id: 'doc-1',
                    noted_on: '2026-11-23',
                    body: 'Left hand lighter.',
                    shared: true,
                },
                documentTitle: 'Für Elise',
            },
            {
                note: { id: 'n2', document_id: 'doc-2', noted_on: '2026-11-19', body: 'Rushed bar 7.', shared: false },
                documentTitle: 'Minuet in G',
            },
        ]);
        renderAt('/students/s1');

        const notes = await section('Practice notes');
        const items = await notes.findAllByRole('listitem');
        expect(items).toHaveLength(2);
        const first = within(items[0]!);
        expect(first.getByText(/Nov 23/)).toBeInTheDocument();
        expect(first.getByRole('link', { name: 'Für Elise' })).toHaveAttribute('href', '/doc/doc-1');
        expect(first.getByText('Left hand lighter.')).toBeInTheDocument();
        expect(first.getByText('Visible to Leo')).toBeInTheDocument();
        expect(within(items[1]!).getByText('Only you')).toBeInTheDocument();
        expect(fetchStudentTimeline).toHaveBeenCalledWith('s1-user');
    });

    it('says so when there are no practice notes yet', async () => {
        renderAt('/students/s1');

        const notes = await section('Practice notes');
        expect(
            await notes.findByText('No notes yet — write one from the score while you teach and it lands here.'),
        ).toBeInTheDocument();
    });

    it('lists only the sign-in facts the student has', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Leo Martin', {
                username: 'leo_plays',
                claimed_at: '2026-11-23T12:00:00Z',
                parent_email: 'parent@example.com',
                country: 'US',
            }),
        ]);
        renderAt('/students/s1');

        const details = await section('Sign-in and details');
        const rows = details.getAllByRole('listitem').map((row) => row.textContent);
        expect(rows).toEqual([
            'Signs in withUsername · @leo_plays',
            expect.stringMatching(/^Set upYes, on Nov 23$/),
            'Parent emailparent@example.com',
            'CountryUnited States',
        ]);
    });

    it('drops the rows for facts the app does not have', async () => {
        listRoster.mockResolvedValue([student('s1', 'Leo Martin')]);
        renderAt('/students/s1');

        const details = await section('Sign-in and details');
        expect(details.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
            'Signs in withSetup code',
            'Set upNot yet',
        ]);
    });

    it('issues a new setup code after the confirmation and shows the card', async () => {
        resetStudentAccess.mockResolvedValue({ loginCode: 'ABCD-EFGH', username: null });
        listRoster.mockResolvedValue([student('s1', 'Leo Martin')]);
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'New setup code…' }));
        const prompt = await screen.findByRole('alertdialog', { name: 'Issue a new setup code?' });
        await user.click(within(prompt).getByRole('button', { name: 'New code' }));

        expect(resetStudentAccess).toHaveBeenCalledWith('s1');
        expect(await screen.findByRole('dialog', { name: 'Setup card' })).toBeInTheDocument();
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });

    it('archives after the confirmation and lands on the roster', async () => {
        archiveStudent.mockResolvedValue(undefined);
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Archive…' }));
        await user.click(
            within(await screen.findByRole('alertdialog', { name: 'Archive this student?' })).getByRole('button', {
                name: 'Archive',
            }),
        );

        expect(await screen.findByText('roster page')).toBeInTheDocument();
        expect(archiveStudent).toHaveBeenCalledWith('s1');
    });

    it('deletes after the confirmation and lands on the roster', async () => {
        deleteStudent.mockResolvedValue(undefined);
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Delete student…' }));
        await user.click(
            within(await screen.findByRole('alertdialog', { name: 'Delete this student?' })).getByRole('button', {
                name: 'Delete student',
            }),
        );

        expect(await screen.findByText('roster page')).toBeInTheDocument();
        expect(deleteStudent).toHaveBeenCalledWith('s1');
    });

    it('stays on the page with the error when an archive fails', async () => {
        archiveStudent.mockRejectedValue(new Error('Could not archive that student.'));
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Archive…' }));
        await user.click(
            within(await screen.findByRole('alertdialog', { name: 'Archive this student?' })).getByRole('button', {
                name: 'Archive',
            }),
        );

        expect(await screen.findByText('Could not archive that student.')).toBeInTheDocument();
        expect(screen.queryByText('roster page')).not.toBeInTheDocument();
    });

    it('offers Restore and Delete for an archived student', async () => {
        listRoster.mockResolvedValue([student('s1', 'Leo Martin', { archived_at: '2026-09-01T00:00:00Z' })]);
        renderAt('/students/s1');

        const details = await section('Sign-in and details');
        expect(details.getAllByRole('button').map((button) => button.textContent)).toEqual([
            'Restore…',
            'Delete student…',
        ]);
    });

    it('offers Restore on the page an archived student’s roster row leads to', async () => {
        listRoster.mockResolvedValue([student('s1', 'Leo Martin', { archived_at: '2026-09-01T00:00:00Z' })]);
        listAssignmentsForStudents.mockResolvedValue(new Map());
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/students']}>
                <Routes>
                    <Route element={<Outlet context={rosterContext} />}>
                        <Route path="/students" element={<RosterPage />} />
                        <Route path="/students/:studentId" element={<StudentDetailPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        await user.click(await screen.findByRole('link', { name: /Leo Martin/ }));

        const details = await section('Sign-in and details');
        expect(details.getByRole('button', { name: 'Restore…' })).toBeInTheDocument();
    });

    it('keeps an archived student’s Restore and Delete reachable when their scores cannot be read', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Leo Martin', { archived_at: '2026-09-01T00:00:00Z', country: 'DE' }),
        ]);
        listAssignmentsForStudents.mockRejectedValue(new Error('Could not load assignments'));
        readAssignments.mockRejectedValue(new Error('Could not load assignments'));
        restoreStudent.mockResolvedValue(undefined);
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/students']}>
                <Routes>
                    <Route element={<Outlet context={rosterContext} />}>
                        <Route path="/students" element={<RosterPage />} />
                        <Route path="/students/:studentId" element={<StudentDetailPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        await user.click(await screen.findByRole('link', { name: /Leo Martin/ }));

        const details = await section('Sign-in and details');
        expect(details.getAllByRole('button').map((button) => button.textContent)).toEqual([
            'Restore…',
            'Delete student…',
        ]);
        expect((await section('Leo Martin’s scores')).getByText('Could not load assignments')).toBeInTheDocument();

        await user.click(details.getByRole('button', { name: 'Restore…' }));
        const dialog = await screen.findByRole('dialog', { name: /Restore/ });
        await user.click(within(dialog).getByRole('checkbox'));
        await user.click(within(dialog).getByRole('button', { name: /Restore/ }));
        await waitFor(() =>
            expect(restoreStudent).toHaveBeenCalledWith('s1', {
                country: 'DE',
                countryName: 'Germany',
                attested: true,
            }),
        );
    });

    it('keeps the account actions of a student who can sign in when their scores cannot be read', async () => {
        readAssignments.mockRejectedValue(new Error('Could not load assignments'));
        renderAt('/students/s1');

        const details = await section('Sign-in and details');
        expect(details.getAllByRole('button').map((button) => button.textContent)).toEqual([
            'Reset access…',
            'Archive…',
            'Delete student…',
        ]);
        expect(await screen.findByText('Could not load assignments')).toBeInTheDocument();
        expect(screen.queryByText(/\d+ scores?/)).not.toBeInTheDocument();
    });

    it('restores only with a fresh attestation, starting from the country on file', async () => {
        const archived = student('s1', 'Leo Martin', {
            archived_at: '2026-08-02T00:00:00Z',
            country: 'DE',
            age_attested_at: '2026-08-01T00:00:00Z',
            age_attested_min_age: 16,
        });
        listRoster.mockResolvedValueOnce([archived]).mockResolvedValue([{ ...archived, archived_at: null }]);
        restoreStudent.mockResolvedValue(undefined);
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Restore…' }));
        const dialog = await screen.findByRole('dialog', { name: 'Restore this student?' });
        expect(dialog).toHaveTextContent(/with their assignments, marks and notes as they were/);
        expect(within(dialog).getByLabelText('Student’s country')).toHaveValue('DE');
        await user.click(within(dialog).getByRole('button', { name: 'Restore' }));
        expect(within(dialog).getByRole('status')).toHaveTextContent('Confirm the student meets the minimum age');
        expect(restoreStudent).not.toHaveBeenCalled();

        await user.click(within(dialog).getByRole('checkbox', { name: /at least 16 years old/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Restore' }));

        await waitFor(() =>
            expect(restoreStudent).toHaveBeenCalledWith('s1', {
                country: 'DE',
                countryName: 'Germany',
                attested: true,
            }),
        );
        expect(await screen.findByRole('button', { name: 'Archive…' })).toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: 'Restore this student?' })).not.toBeInTheDocument();
    });

    it('answers a refused Restore with the upgrade, keeping the student archived', async () => {
        listRoster.mockResolvedValue([student('s1', 'Leo Martin', { archived_at: '2026-08-02T00:00:00Z' })]);
        restoreStudent.mockRejectedValue(
            new LimitReachedError({ code: 'limit_reached', metric: 'students', limit: 0, tier: 'free' }),
        );
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Restore…' }));
        const dialog = await screen.findByRole('dialog', { name: 'Restore this student?' });
        await user.selectOptions(within(dialog).getByLabelText('Student’s country'), 'DE');
        await user.click(within(dialog).getByRole('checkbox', { name: /at least 16 years old/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Restore' }));

        await waitFor(() => expect(screen.getAllByRole('status')).toHaveLength(1));
        expect(screen.queryByRole('dialog', { name: 'Restore this student?' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Restore…' })).toBeInTheDocument();
    });

    it('shows a failed restore’s error on the page', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Leo Martin', { archived_at: '2026-08-02T00:00:00Z', country: 'DE' }),
        ]);
        restoreStudent.mockRejectedValue(new Error('Could not restore that student.'));
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Restore…' }));
        const dialog = await screen.findByRole('dialog', { name: 'Restore this student?' });
        await user.click(within(dialog).getByRole('checkbox', { name: /at least 16 years old/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Restore' }));

        expect(await screen.findByText('Could not restore that student.')).toBeInTheDocument();
    });
    it('leaves the roster snapshot showing a reset student as still to set up', async () => {
        const claimed = student('s1', 'Leo Martin', { claimed_at: '2026-08-02T00:00:00Z' });
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [claimed],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        listRoster.mockResolvedValue([claimed]);
        resetStudentAccess.mockImplementation(async () => {
            listRoster.mockResolvedValue([{ ...claimed, claimed_at: null }]);
            return { loginCode: 'ABCD-EFGH', username: null };
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Reset access…' }));
        await user.click(
            within(await screen.findByRole('alertdialog')).getByRole('button', { name: /New code|Reset/ }),
        );
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(card).getByRole('button', { name: 'Done' }));
        expect(await (await section('Sign-in and details')).findByText('Not yet')).toBeInTheDocument();
        cleanup();

        listRoster.mockRejectedValue(new Error('Could not load your roster: offline'));
        listAssignmentsForStudents.mockRejectedValue(new Error('offline'));
        renderRoster();

        expect(await screen.findByText('1 student · 1 still to set up')).toBeInTheDocument();
        await getDb().rosterCache.clear();
    });

    it('keeps a reset student’s refreshed row when the score read after it fails', async () => {
        const claimed = student('s1', 'Leo Martin', { claimed_at: '2026-08-15T12:00:00Z' });
        const other = student('s2', 'Zoe Park', { claimed_at: '2026-08-03T12:00:00Z' });
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [claimed, other],
            assignmentCounts: [
                ['s1-user', 2],
                ['s2-user', 4],
            ],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        await getDb().rosterCache.put({
            userId: 'teacher-2',
            students: [student('t2', 'Ada Cole', { teacher_id: 'teacher-2', claimed_at: '2026-08-04T12:00:00Z' })],
            assignmentCounts: [['t2-user', 1]],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        listRoster.mockResolvedValue([claimed, other]);
        resetStudentAccess.mockImplementation(async () => {
            listRoster.mockResolvedValue([{ ...claimed, claimed_at: null }, other]);
            readAssignments.mockRejectedValue(new Error('score list unavailable'));
            return { loginCode: 'ABCD-EFGH', username: null };
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Reset access…' }));
        await user.click(
            within(await screen.findByRole('alertdialog')).getByRole('button', { name: /New code|Reset/ }),
        );
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(card).getByRole('button', { name: 'Done' }));

        expect(await screen.findByText('score list unavailable')).toBeInTheDocument();
        expect(await (await section('Sign-in and details')).findByText('Not yet')).toBeInTheDocument();
        const cached = await getDb().rosterCache.get('teacher-1');
        expect(cached?.students.map((row) => [row.id, row.claimed_at])).toEqual([
            ['s1', null],
            ['s2', '2026-08-03T12:00:00Z'],
        ]);
        expect(new Map(cached?.assignmentCounts)).toEqual(
            new Map([
                ['s1-user', 2],
                ['s2-user', 4],
            ]),
        );
        const otherTeacher = await getDb().rosterCache.get('teacher-2');
        expect(otherTeacher?.students.map((row) => [row.id, row.claimed_at])).toEqual([['t2', '2026-08-04T12:00:00Z']]);
        expect(otherTeacher?.assignmentCounts).toEqual([['t2-user', 1]]);
        cleanup();

        listRoster.mockRejectedValue(new Error('Could not load your roster: offline'));
        listAssignmentsForStudents.mockRejectedValue(new Error('offline'));
        renderRoster();

        expect(await screen.findByText('2 students · 1 still to set up')).toBeInTheDocument();
        await getDb().rosterCache.clear();
    });

    it('keeps active students ahead of archived ones in the roster snapshot after an archive', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [student('s1', 'Leo Martin'), student('s2', 'Zoe Park')],
            assignmentCounts: [],
            cachedAt: '2026-08-01T00:00:00Z',
        });
        listRoster.mockResolvedValue([student('s1', 'Leo Martin'), student('s2', 'Zoe Park')]);
        archiveStudent.mockResolvedValue(undefined);
        const user = userEvent.setup();
        renderAt('/students/s1');

        await user.click(await screen.findByRole('button', { name: 'Archive…' }));
        await user.click(
            within(await screen.findByRole('alertdialog', { name: 'Archive this student?' })).getByRole('button', {
                name: 'Archive',
            }),
        );

        await screen.findByText('roster page');
        const cached = await getDb().rosterCache.get('teacher-1');
        expect(cached?.students.map((row) => [row.display_name, row.archived_at !== null])).toEqual([
            ['Zoe Park', false],
            ['Leo Martin', true],
        ]);
        await getDb().rosterCache.clear();
    });
});
