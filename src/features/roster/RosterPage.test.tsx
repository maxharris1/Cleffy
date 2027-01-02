import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LimitReachedError } from '@/features/billing/limitErrors';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { getDb } from '@/sync/db';
import { RosterPage } from '@/features/roster/RosterPage';
import { persistAssignmentChange, persistAssignmentCount, readRosterCacheBasis } from '@/features/roster/rosterCache';
import type { RosterAssignment } from '@/features/roster/rosterService';
import type { ManagedStudentRow } from '@/types/database';

const listRoster = vi.fn();
const listAssignmentsForStudents = vi.fn();
const provisionStudent = vi.fn();

vi.mock('@/features/roster/rosterService', () => ({
    listRoster: (...args: unknown[]) => listRoster(...args),
    listAssignmentsForStudents: (...args: unknown[]) => listAssignmentsForStudents(...args),
    provisionStudent: (...args: unknown[]) => provisionStudent(...args),
    attestationFor: (country: string, countryName: string) => ({ country, countryName, attested: true }),
    attestationProblem: (country: string, confirmed: boolean) =>
        !country
            ? 'Choose the country the student lives in.'
            : !confirmed
              ? 'Confirm the student meets the minimum age for their country.'
              : null,
}));

/** A freshly provisioned code student: a card printed, nothing claimed yet. */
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

const rosterAssignment = (documentId: string, documentTitle: string, studentUserId: string): RosterAssignment => ({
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
    },
    documentTitle,
    copyOf: null,
});

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const openPricing = vi.fn();
const openTeacherTrial = vi.fn();
const trialButton = 'Try Teacher free for 14 days';

const outletContext: LibraryOutletContext = {
    userId: 'teacher-1',
    userLabel: 'Ada Teacher',
    uploadPct: null,
    uploading: false,
    onUpload: vi.fn(),
    onImportImslp: vi.fn(),
    clearUploadError: vi.fn(),
    uploadLimit: null,
    tier: 'free',
    canManageStudents: true,
    openPricing,
    openTeacherTrial,
};

const ContextFrame = () => <Outlet context={{ ...outletContext }} />;

const rosterRoutes = () => (
    <MemoryRouter initialEntries={['/students']}>
        <Routes>
            <Route element={<ContextFrame />}>
                <Route path="/students" element={<RosterPage />} />
                <Route path="/students/:studentId" element={<p>Student page</p>} />
            </Route>
        </Routes>
    </MemoryRouter>
);

const renderRoster = () => render(rosterRoutes());

/** The age attestation, as the add form and the restore dialog both ask it. */
const attest = async (user: ReturnType<typeof userEvent.setup>, scope: HTMLElement = document.body) => {
    await user.selectOptions(within(scope).getByLabelText('Student’s country'), 'DE');
    await user.click(within(scope).getByRole('checkbox', { name: /at least 16 years old/ }));
};

const openAdd = async (user: ReturnType<typeof userEvent.setup>) => {
    const buttons = await screen.findAllByRole('button', { name: 'Add student' });
    await user.click(buttons[0]!);
    return screen.findByRole('dialog', { name: 'Add a student' });
};

const ATTESTED = { country: 'DE', countryName: 'Germany', attested: true };

const fillValidAdd = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, name: string) => {
    await user.type(within(dialog).getByLabelText('Student name'), name);
    await attest(user, dialog);
};

const codeResult = (displayName: string) => ({
    student: { id: 's1', studentUserId: 's1-user', displayName },
    loginCode: 'ABCD-EFGH-JKMN',
});

beforeEach(() => {
    vi.clearAllMocks();
    // A snapshot an earlier test left saving must not land in this test's cache.
    outletContext.userId = `teacher-${crypto.randomUUID()}`;
    listRoster.mockResolvedValue([]);
    listAssignmentsForStudents.mockResolvedValue(new Map());
});

afterEach(() => {
    cleanup();
});

describe('RosterPage', () => {
    it('lists the roster as links to each student’s page, with assignment counts and archived students', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Ada Lovelace', { username: 'ada_lovelace', claimed_at: '2026-08-02T00:00:00Z' }),
            student('s2', 'Bo Diddley', { archived_at: '2026-08-20T00:00:00Z' }),
        ]);
        listAssignmentsForStudents.mockResolvedValue(
            new Map([['s1-user', [rosterAssignment('doc-1', 'Prelude and Fugue', 's1-user')]]]),
        );
        renderRoster();

        const ada = await screen.findByRole('link', { name: /Ada Lovelace/ });
        expect(ada).toHaveAttribute('href', '/students/s1');
        expect(screen.getByRole('link', { name: /Bo Diddley/ })).toHaveTextContent('Archived');
        expect(await screen.findByText('1 score')).toBeInTheDocument();
        expect(screen.getByText('No scores')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Student actions' })).not.toBeInTheDocument();
        expect(ada).not.toHaveAttribute('aria-expanded');
    });

    it('opens the student’s page when their row is followed', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValue([student('s1', 'Ada Lovelace')]);
        renderRoster();

        await user.click(await screen.findByRole('link', { name: /Ada Lovelace/ }));
        expect(await screen.findByText('Student page')).toBeInTheDocument();
    });

    it('shows the earliest upcoming due date from the one batched assignments query', async () => {
        const soon = new Date();
        soon.setDate(soon.getDate() + 3);
        const later = new Date();
        later.setDate(later.getDate() + 10);
        const past = new Date();
        past.setDate(past.getDate() - 5);
        const due = (doc: string, at: Date): RosterAssignment => {
            const row = rosterAssignment(doc, doc, 's1-user');
            return { ...row, assignment: { ...row.assignment, due_at: at.toISOString() } };
        };
        listRoster.mockResolvedValue([student('s1', 'Ada Lovelace'), student('s2', 'Bo Diddley')]);
        listAssignmentsForStudents.mockResolvedValue(
            new Map([['s1-user', [due('a', later), due('b', past), due('c', soon)]]]),
        );
        renderRoster();

        const expected = soon.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
        const ada = await screen.findByRole('link', { name: /Ada Lovelace/ });
        await waitFor(() => expect(ada).toHaveTextContent(`Next due ${expected}`));
        expect(screen.getByRole('link', { name: /Bo Diddley/ })).not.toHaveTextContent('Next due');
        expect(listAssignmentsForStudents).toHaveBeenCalledOnce();
    });

    it('tells the teacher each student gets their own copy of what is assigned', async () => {
        renderRoster();

        expect(
            await screen.findByText(
                'Each student gets their own sign-in and their own copy of every score you assign. Open a student to see their scores and notes.',
            ),
        ).toBeInTheDocument();
    });

    it('heads the roster with its known counts, a zero still-to-set-up included', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Ada Lovelace', { username: 'ada_lovelace', claimed_at: '2026-08-02T00:00:00Z' }),
        ]);
        renderRoster();

        expect(await screen.findByText('1 student · 0 still to set up')).toBeInTheDocument();
    });

    it('leaves the counts out of the head when a first load fails with nothing cached', async () => {
        await getDb().rosterCache.clear();
        listRoster.mockRejectedValue(new Error('network down'));
        listAssignmentsForStudents.mockRejectedValue(new Error('network down'));
        renderRoster();

        expect(await screen.findByText('network down')).toBeInTheDocument();
        expect(screen.queryByText(/^\d+ students?( ·|$)/)).not.toBeInTheDocument();
        expect(screen.queryByText(/still to set up/)).not.toBeInTheDocument();
    });

    it('serves the cached roster with its counts when the network fails, error beside it', async () => {
        await getDb().rosterCache.put({
            userId: outletContext.userId,
            students: [student('s1', 'Ada Lovelace', { claimed_at: '2026-08-02T00:00:00Z' })],
            assignmentCounts: [['s1-user', 3]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        listRoster.mockRejectedValue(new Error('network down'));
        listAssignmentsForStudents.mockRejectedValue(new Error('network down'));
        try {
            renderRoster();

            // The cached roster stays up, with the error beside it, not instead of it.
            expect(await screen.findByRole('link', { name: /Ada Lovelace/ })).toBeInTheDocument();
            expect(await screen.findByText('network down')).toBeInTheDocument();
            // Counts come from the snapshot rather than an affirmative "No scores".
            expect(screen.getByText('3 scores')).toBeInTheDocument();
        } finally {
            await getDb().rosterCache.clear();
        }
    });

    it('opens Add student in a dialog, never inline on the page, and Cancel closes it', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValue([student('s1', 'Ada Lovelace')]);
        renderRoster();

        await screen.findByRole('link', { name: /Ada Lovelace/ });
        expect(screen.queryByLabelText('Student name')).not.toBeInTheDocument();

        const dialog = await openAdd(user);
        expect(dialog).toHaveClass('max-w-[540px]');
        expect(within(dialog).getByLabelText('Student name')).toBeInTheDocument();
        expect(within(dialog).queryByLabelText(/parent email/i)).not.toBeInTheDocument();
        expect(dialog).not.toHaveTextContent(/parent email/i);
        expect(within(dialog).getByRole('group', { name: 'How will they sign in?' })).toBeInTheDocument();
        expect(within(dialog).getByText(/can’t have a Cleffy account/)).toBeInTheDocument();

        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a student' })).not.toBeInTheDocument());
    });

    it('offers Add student from the empty roster’s own empty state', async () => {
        const user = userEvent.setup();
        renderRoster();

        expect(await screen.findByText('No students yet')).toBeInTheDocument();
        const buttons = screen.getAllByRole('button', { name: 'Add student' });
        expect(buttons).toHaveLength(2);
        await user.click(buttons[1]!);
        expect(await screen.findByRole('dialog', { name: 'Add a student' })).toBeInTheDocument();
    });

    it('provisions a code student and swaps the dialog for the setup card, shown once', async () => {
        const user = userEvent.setup();
        provisionStudent.mockResolvedValue({
            student: { id: 's1', studentUserId: 's1-user', displayName: 'Ada Lovelace' },
            loginCode: 'ABCD-EFGH-JKMN',
        });
        renderRoster();

        const dialog = await openAdd(user);
        await fillValidAdd(user, dialog, 'Ada Lovelace');
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));

        expect(provisionStudent).toHaveBeenCalledWith('Ada Lovelace', {
            method: 'code',
            attestation: ATTESTED,
        });
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        expect(within(card).getByText('ABCD-EFGH-JKMN')).toBeInTheDocument();
        expect(card).toHaveClass('max-w-[480px]');
        expect(screen.queryByRole('dialog', { name: 'Add a student' })).not.toBeInTheDocument();
    });

    it('asks for the student’s own address only once the invite method is chosen', async () => {
        const user = userEvent.setup();
        provisionStudent.mockResolvedValue({
            student: { id: 's1', studentUserId: 's1-user', displayName: 'Ada Lovelace' },
            invited: true,
            studentEmail: 'ada@example.com',
        });
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        expect(within(dialog).queryByLabelText('Student email')).not.toBeInTheDocument();

        await user.click(within(dialog).getByRole('radio', { name: /Email invite/ }));
        expect(dialog).not.toHaveTextContent(/parent email/i);
        await user.type(within(dialog).getByLabelText('Student email'), 'ada@example.com');
        await attest(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));

        expect(provisionStudent).toHaveBeenCalledWith('Ada Lovelace', {
            method: 'email',
            studentEmail: 'ada@example.com',
            attestation: ATTESTED,
        });
        const sent = await screen.findByRole('dialog', { name: 'Invite sent' });
        expect(within(sent).getByText('ada@example.com')).toBeInTheDocument();
        expect(within(sent).getByText(/Archive this student and add them again/)).toBeInTheDocument();
    });

    it('asks for the student’s name before anything else', async () => {
        const user = userEvent.setup();
        renderRoster();

        const dialog = await openAdd(user);
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        expect(within(dialog).getByRole('status')).toHaveTextContent('Enter the student’s name.');
        expect(provisionStudent).not.toHaveBeenCalled();
    });

    it('will not add a student until the teacher vouches for their age', async () => {
        const user = userEvent.setup();
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        expect(within(dialog).getByRole('status')).toHaveTextContent('Choose the country the student lives in.');

        await user.selectOptions(within(dialog).getByLabelText('Student’s country'), 'FR');
        // The sentence names that country's age, not a fixed one.
        expect(within(dialog).getByRole('checkbox', { name: /at least 15 years old/ })).not.toBeChecked();
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        expect(within(dialog).getByRole('status')).toHaveTextContent(
            'Confirm the student meets the minimum age for their country.',
        );
        expect(provisionStudent).not.toHaveBeenCalled();
    });

    it('will not send an invite without an address to send it to', async () => {
        const user = userEvent.setup();
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        await user.click(within(dialog).getByRole('radio', { name: /Email invite/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));

        expect(within(dialog).getByRole('status')).toHaveTextContent('Enter the student’s email address.');
        expect(provisionStudent).not.toHaveBeenCalled();
    });

    it('keeps the dialog open with the server’s error under the fields when an add fails', async () => {
        const user = userEvent.setup();
        provisionStudent.mockRejectedValue(new Error('Could not reach the server.'));
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        await attest(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));

        expect(await within(dialog).findByText('Could not reach the server.')).toBeInTheDocument();
        expect(within(dialog).getByLabelText('Student name')).toHaveValue('Ada Lovelace');
    });

    it('keeps an add exclusive until the server answers, however the dialog is dismissed', async () => {
        const user = userEvent.setup();
        const pending = deferred<ReturnType<typeof codeResult>>();
        provisionStudent.mockReturnValue(pending.promise);
        renderRoster();

        const dialog = await openAdd(user);
        await fillValidAdd(user, dialog, 'Ada Lovelace');
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        await user.keyboard('{Escape}');

        const reopened = screen.queryByRole('dialog', { name: 'Add a student' }) ?? (await openAdd(user));
        const nameField = within(reopened).getByLabelText('Student name');
        if (!(nameField as HTMLInputElement).disabled) {
            await user.clear(nameField);
            await fillValidAdd(user, reopened, 'Bo Diddley');
        }
        await user.click(within(reopened).getByRole('button', { name: /Add student|Adding…/ }));

        expect(provisionStudent).toHaveBeenCalledTimes(1);
        await act(async () => {
            pending.resolve(codeResult('Ada Lovelace'));
        });
        expect(await screen.findByRole('dialog', { name: 'Setup card' })).toBeInTheDocument();
    });

    it('shows a failed roster refresh after an add on the page once the setup card is closed', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Roster refresh failed'));
        provisionStudent.mockResolvedValue(codeResult('Ada Lovelace'));
        renderRoster();

        const dialog = await openAdd(user);
        await fillValidAdd(user, dialog, 'Ada Lovelace');
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(card).getByRole('button', { name: 'Done' }));

        expect(await screen.findByText('Roster refresh failed')).toBeInTheDocument();
    });

    it('takes an open add dialog away when a fresh entitlement drops students from the plan', async () => {
        const user = userEvent.setup();
        const { rerender } = renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        outletContext.canManageStudents = false;
        try {
            rerender(rosterRoutes());
            await waitFor(() => expect(screen.queryByLabelText('Student name')).not.toBeInTheDocument());
        } finally {
            outletContext.canManageStudents = true;
        }
    });

    it('shows the next due once the first assignment read lands, even after an add refreshed the roster', async () => {
        const user = userEvent.setup();
        const existing = student('s0', 'Existing Student');
        await getDb().rosterCache.put({
            userId: outletContext.userId,
            students: [existing],
            assignmentCounts: [['s0-user', 1]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const firstAssignments = deferred<Map<string, RosterAssignment[]>>();
        listAssignmentsForStudents.mockReturnValue(firstAssignments.promise);
        listRoster.mockResolvedValue([existing]);
        provisionStudent.mockImplementation(async () => {
            listRoster.mockResolvedValue([existing, student('s1', 'Ada Lovelace')]);
            return codeResult('Ada Lovelace');
        });
        try {
            renderRoster();
            await screen.findByRole('link', { name: /Existing Student/ });

            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, 'Ada Lovelace');
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            const card = await screen.findByRole('dialog', { name: 'Setup card' });
            await user.click(within(card).getByRole('button', { name: 'Done' }));
            await screen.findByRole('link', { name: /Ada Lovelace/ });

            const due = rosterAssignment('doc-1', 'Prelude', 's0-user');
            due.assignment.due_at = new Date(Date.now() + 3 * 86_400_000).toISOString();
            await act(async () => {
                firstAssignments.resolve(new Map([['s0-user', [due]]]));
            });

            expect(screen.getByRole('link', { name: /Existing Student/ })).toHaveTextContent(/Next due/);
        } finally {
            await getDb().rosterCache.clear();
        }
    });

    it('shows no error from an older roster refresh that fails after a newer one succeeded', async () => {
        const user = userEvent.setup();
        const firstRefresh = deferred<ManagedStudentRow[]>();
        listRoster
            .mockResolvedValueOnce([])
            .mockReturnValueOnce(firstRefresh.promise)
            .mockResolvedValueOnce([student('s1', 'Ada Lovelace'), student('s2', 'Bo Diddley')]);
        provisionStudent
            .mockResolvedValueOnce(codeResult('Ada Lovelace'))
            .mockResolvedValueOnce(codeResult('Bo Diddley'));
        renderRoster();

        for (const name of ['Ada Lovelace', 'Bo Diddley']) {
            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, name);
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            const card = await screen.findByRole('dialog', { name: 'Setup card' });
            await user.click(within(card).getByRole('button', { name: 'Done' }));
        }
        await screen.findByRole('link', { name: /Bo Diddley/ });
        await act(async () => {
            firstRefresh.reject(new Error('Could not refresh roster'));
        });

        expect(screen.getByRole('link', { name: /Ada Lovelace/ })).toBeInTheDocument();
        expect(screen.queryByText('Could not refresh roster')).not.toBeInTheDocument();
    });

    it('shows the first assignment read after a failed first roster read and a successful add refresh', async () => {
        const user = userEvent.setup();
        await getDb().rosterCache.clear();
        const firstAssignments = deferred<Map<string, RosterAssignment[]>>();
        listAssignmentsForStudents.mockReturnValue(firstAssignments.promise);
        listRoster.mockRejectedValueOnce(new Error('network down'));
        provisionStudent.mockImplementation(async () => {
            listRoster.mockResolvedValue([student('s1', 'Ada Lovelace')]);
            return codeResult('Ada Lovelace');
        });
        try {
            renderRoster();
            await screen.findByText('network down');

            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, 'Ada Lovelace');
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            const card = await screen.findByRole('dialog', { name: 'Setup card' });
            await user.click(within(card).getByRole('button', { name: 'Done' }));
            const ada = await screen.findByRole('link', { name: /Ada Lovelace/ });

            const due = rosterAssignment('doc-1', 'Prelude', 's1-user');
            due.assignment.due_at = new Date(Date.now() + 3 * 86_400_000).toISOString();
            await act(async () => {
                firstAssignments.resolve(new Map([['s1-user', [due]]]));
            });

            expect(ada).toHaveTextContent(/Next due/);
            expect(ada).toHaveTextContent('1 score');
            expect(ada).not.toHaveTextContent('No scores');
        } finally {
            await getDb().rosterCache.clear();
        }
    });

    it('clears a refresh error once a later add’s refresh succeeds', async () => {
        const user = userEvent.setup();
        const firstRefresh = deferred<ManagedStudentRow[]>();
        const secondProvision = deferred<ReturnType<typeof codeResult>>();
        listRoster
            .mockResolvedValueOnce([])
            .mockReturnValueOnce(firstRefresh.promise)
            .mockResolvedValueOnce([student('s1', 'Ada Lovelace'), student('s2', 'Bo Diddley')]);
        provisionStudent.mockResolvedValueOnce(codeResult('Ada Lovelace')).mockReturnValueOnce(secondProvision.promise);
        renderRoster();

        const first = await openAdd(user);
        await fillValidAdd(user, first, 'Ada Lovelace');
        await user.click(within(first).getByRole('button', { name: 'Add student' }));
        const card = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(card).getByRole('button', { name: 'Done' }));

        const second = await openAdd(user);
        await fillValidAdd(user, second, 'Bo Diddley');
        await user.click(within(second).getByRole('button', { name: 'Add student' }));
        await act(async () => {
            firstRefresh.reject(new Error('Could not refresh roster'));
        });
        await act(async () => {
            secondProvision.resolve(codeResult('Bo Diddley'));
        });
        const secondCard = await screen.findByRole('dialog', { name: 'Setup card' });
        await user.click(within(secondCard).getByRole('button', { name: 'Done' }));

        expect(await screen.findByRole('link', { name: /Bo Diddley/ })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /Ada Lovelace/ })).toBeInTheDocument();
        expect(screen.queryByText('Could not refresh roster')).not.toBeInTheDocument();
    });

    it('caches the count from a first assignment read that lands after an add refreshed the roster', async () => {
        const user = userEvent.setup();
        const existing = student('s0', 'Existing Student');
        await getDb().rosterCache.put({
            userId: outletContext.userId,
            students: [existing],
            assignmentCounts: [['s0-user', 2]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const firstAssignments = deferred<Map<string, RosterAssignment[]>>();
        listAssignmentsForStudents.mockReturnValue(firstAssignments.promise);
        listRoster.mockResolvedValue([existing]);
        provisionStudent.mockImplementation(async () => {
            listRoster.mockResolvedValue([existing, student('s1', 'Ada Lovelace')]);
            return codeResult('Ada Lovelace');
        });
        try {
            const { unmount } = renderRoster();
            await screen.findByRole('link', { name: /Existing Student/ });

            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, 'Ada Lovelace');
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            const card = await screen.findByRole('dialog', { name: 'Setup card' });
            await user.click(within(card).getByRole('button', { name: 'Done' }));
            await screen.findByRole('link', { name: /Ada Lovelace/ });
            await waitFor(async () =>
                expect((await getDb().rosterCache.get(outletContext.userId))?.students).toHaveLength(2),
            );

            await act(async () => {
                firstAssignments.resolve(new Map([['s0-user', [rosterAssignment('doc-1', 'Prelude', 's0-user')]]]));
            });
            await waitFor(async () =>
                expect((await getDb().rosterCache.get(outletContext.userId))?.assignmentCounts).toContainEqual([
                    's0-user',
                    1,
                ]),
            );
            unmount();

            listRoster.mockReturnValue(new Promise(() => undefined));
            listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
            renderRoster();
            const remounted = await screen.findByRole('link', { name: /Existing Student/ });
            expect(remounted).toHaveTextContent('1 score');
        } finally {
            await getDb().rosterCache.clear();
        }
    });

    it('keeps known counts when the roster read lands before the cache and the assignment read fails', async () => {
        const ada = student('s1', 'Ada Lovelace');
        await getDb().rosterCache.put({
            userId: outletContext.userId,
            students: [ada],
            assignmentCounts: [['s1-user', 3]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const firstAssignments = deferred<Map<string, RosterAssignment[]>>();
        listAssignmentsForStudents.mockReturnValue(firstAssignments.promise);
        listRoster.mockResolvedValue([ada]);
        try {
            renderRoster();
            const row = await screen.findByRole('link', { name: /Ada Lovelace/ });
            await act(async () => {
                firstAssignments.reject(new Error('network down'));
            });

            expect(row).toHaveTextContent('3 scores');
        } finally {
            await getDb().rosterCache.clear();
        }
    });

    it.each([
        ['', false, 2],
        [' or a later add’s snapshot', true, 2],
        [' even when the cache already held its result', false, 1],
    ])(
        'does not let a delayed assignment read%s overwrite a later acknowledged count change',
        async (_, thenAdd, seededCount) => {
            const user = userEvent.setup();
            const existing = student('s0', 'Existing Student');
            await getDb().rosterCache.put({
                userId: outletContext.userId,
                students: [existing],
                assignmentCounts: [['s0-user', seededCount]],
                assignmentRevs: [['s0-user', 'prior-rev']],
                cachedAt: '2026-08-29T00:00:00Z',
            });
            const firstAssignments = deferred<Map<string, RosterAssignment[]>>();
            listAssignmentsForStudents.mockReturnValue(firstAssignments.promise);
            listRoster.mockResolvedValue([existing]);
            provisionStudent.mockImplementation(async () => {
                listRoster.mockResolvedValue([existing, student('s1', 'Ada Lovelace')]);
                return codeResult('Ada Lovelace');
            });
            try {
                const { unmount } = renderRoster();
                await screen.findByRole('link', { name: /Existing Student/ });

                const dialog = await openAdd(user);
                await fillValidAdd(user, dialog, 'Ada Lovelace');
                await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
                const card = await screen.findByRole('dialog', { name: 'Setup card' });
                await user.click(within(card).getByRole('button', { name: 'Done' }));
                await screen.findByRole('link', { name: /Ada Lovelace/ });
                await waitFor(async () =>
                    expect((await getDb().rosterCache.get(outletContext.userId))?.students).toHaveLength(2),
                );

                await persistAssignmentChange(outletContext.userId, 's0-user', {
                    basis: await readRosterCacheBasis(outletContext.userId),
                    from: 2,
                    to: 1,
                });
                await persistAssignmentCount(
                    outletContext.userId,
                    's0-user',
                    1,
                    await readRosterCacheBasis(outletContext.userId),
                );
                expect((await getDb().rosterCache.get(outletContext.userId))?.assignmentCounts).toContainEqual([
                    's0-user',
                    1,
                ]);

                await act(async () => {
                    firstAssignments.resolve(
                        new Map([
                            [
                                's0-user',
                                [
                                    rosterAssignment('doc-1', 'Prelude', 's0-user'),
                                    rosterAssignment('doc-2', 'Gavotte', 's0-user'),
                                ],
                            ],
                        ]),
                    );
                });
                await getDb().transaction('r', getDb().rosterCache, () => undefined);

                if (thenAdd) {
                    provisionStudent.mockImplementation(async () => {
                        listRoster.mockResolvedValue([
                            existing,
                            student('s1', 'Ada Lovelace'),
                            student('s2', 'Bo Diddley'),
                        ]);
                        return codeResult('Bo Diddley');
                    });
                    const again = await openAdd(user);
                    await fillValidAdd(user, again, 'Bo Diddley');
                    await user.click(within(again).getByRole('button', { name: 'Add student' }));
                    const secondCard = await screen.findByRole('dialog', { name: 'Setup card' });
                    await user.click(within(secondCard).getByRole('button', { name: 'Done' }));
                    await waitFor(async () =>
                        expect((await getDb().rosterCache.get(outletContext.userId))?.students).toHaveLength(3),
                    );
                }
                unmount();

                listRoster.mockReturnValue(new Promise(() => undefined));
                listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
                renderRoster();
                const remounted = await screen.findByRole('link', { name: /Existing Student/ });
                expect(remounted).toHaveTextContent('1 score');
            } finally {
                await getDb().rosterCache.clear();
            }
        },
    );

    it('keeps an issued setup card up when a fresh entitlement drops students from the plan', async () => {
        const user = userEvent.setup();
        provisionStudent.mockResolvedValue(codeResult('Ada Lovelace'));
        const { rerender } = renderRoster();

        const dialog = await openAdd(user);
        await fillValidAdd(user, dialog, 'Ada Lovelace');
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        await screen.findByRole('dialog', { name: 'Setup card' });
        outletContext.canManageStudents = false;
        try {
            rerender(rosterRoutes());
            expect(screen.getByRole('dialog', { name: 'Setup card' })).toHaveTextContent('ABCD-EFGH-JKMN');
        } finally {
            outletContext.canManageStudents = true;
        }
    });

    it('keeps the chosen sign-in method and country for the next student, and asks for the rest again', async () => {
        const user = userEvent.setup();
        provisionStudent.mockResolvedValue({
            student: { id: 's1', studentUserId: 's1-user', displayName: 'Ada Lovelace' },
            invited: true,
            studentEmail: 'ada@example.com',
        });
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        await user.click(within(dialog).getByRole('radio', { name: /Email invite/ }));
        await user.type(within(dialog).getByLabelText('Student email'), 'ada@example.com');
        await attest(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
        const sent = await screen.findByRole('dialog', { name: 'Invite sent' });
        await user.click(within(sent).getByRole('button', { name: 'Done' }));

        const next = await openAdd(user);
        expect(within(next).getByRole('radio', { name: /Email invite/ })).toBeChecked();
        expect(within(next).getByLabelText('Student’s country')).toHaveValue('DE');
        expect(within(next).getByLabelText('Student name')).toHaveValue('');
        expect(within(next).getByLabelText('Student email')).toHaveValue('');
        expect(within(next).getByRole('checkbox', { name: /at least 16 years old/ })).not.toBeChecked();
    });

    it('says who has not set up their account yet, and what everyone else types to sign in', async () => {
        listRoster.mockResolvedValue([
            student('s1', 'Ada Lovelace', { username: 'ada_lovelace', claimed_at: '2026-08-02T00:00:00Z' }),
            student('s2', 'Bo Diddley'),
            student('s3', 'Clara Schumann', {
                auth_method: 'email',
                student_email: 'clara@example.com',
                claimed_at: '2026-08-03T00:00:00Z',
            }),
        ]);
        renderRoster();

        const claimed = await screen.findByRole('link', { name: /Ada Lovelace/ });
        expect(claimed).toHaveTextContent('@ada_lovelace');
        expect(claimed).toHaveTextContent('Set up');
        expect(claimed).not.toHaveTextContent('Invited');
        // Nothing to type yet: the card is out but the code has not been spent.
        expect(screen.getByRole('link', { name: /Bo Diddley/ })).toHaveTextContent('Invited');
        expect(screen.getByRole('link', { name: /Clara Schumann/ })).toHaveTextContent('clara@example.com');
        expect(screen.getByText('3 students · 1 still to set up')).toBeInTheDocument();
    });

    it('offers an upgrade instead of an error when the server refuses the roster', async () => {
        // A teacher whose plan lapsed mid-session still has the page open: the
        // refusal arrives from the server, not from a client-side check.
        const user = userEvent.setup();
        provisionStudent.mockRejectedValue(
            new LimitReachedError({ code: 'limit_reached', metric: 'students', limit: 0, tier: 'free' }),
        );
        renderRoster();

        const dialog = await openAdd(user);
        await user.type(within(dialog).getByLabelText('Student name'), 'Ada Lovelace');
        await attest(user, dialog);
        await user.click(within(dialog).getByRole('button', { name: 'Add student' }));

        expect(await within(dialog).findByText(/doesn’t include a student roster/)).toBeInTheDocument();
        // The typed name survives, so upgrading and pressing Add again costs nothing.
        expect(within(dialog).getByLabelText('Student name')).toHaveValue('Ada Lovelace');

        await user.click(within(dialog).getByRole('button', { name: 'See plans' }));
        expect(openPricing).toHaveBeenCalled();
    });

    describe.each([true, false, null])('roster trial eligibility %s', (eligible) => {
        beforeEach(() => {
            outletContext.trialEligible = eligible;
            outletContext.canManageStudents = false;
        });

        afterEach(() => {
            outletContext.canManageStudents = true;
            delete outletContext.trialEligible;
        });

        const checkUpgrade = async (scope: HTMLElement) => {
            expect(
                within(scope).queryByRole('button', { name: eligible ? 'See plans' : trialButton }),
            ).not.toBeInTheDocument();
            await userEvent.click(within(scope).getByRole('button', { name: eligible ? trialButton : 'See plans' }));
            expect(openTeacherTrial).toHaveBeenCalledTimes(eligible ? 1 : 0);
            expect(openPricing).toHaveBeenCalledTimes(eligible ? 0 : 1);
        };

        const checkNotice = async () => {
            const notice = screen.getByRole('status');
            expect(notice).toHaveTextContent('Your plan doesn’t include a student roster');
            const upgrade = 'Upgrade to Teacher to add students.';
            const offer =
                'Teacher adds a roster, assignments and practice notes. Share links keep working on every plan.';
            expect(notice).toHaveTextContent(eligible ? offer : upgrade);
            expect(notice).not.toHaveTextContent(eligible ? upgrade : offer);
            await checkUpgrade(notice);
            if (eligible) {
                await userEvent.click(within(notice).getByRole('button', { name: 'Not now' }));
                expect(screen.queryByRole('status')).not.toBeInTheDocument();
            } else {
                expect(within(notice).queryByRole('button', { name: 'Not now' })).not.toBeInTheDocument();
            }
        };

        it('keeps existing students reachable under the roster limit notice', async () => {
            listRoster.mockResolvedValue([student('s1', 'Ada Lovelace')]);
            renderRoster();

            expect(await screen.findByRole('link', { name: /Ada Lovelace/ })).toHaveAttribute('href', '/students/s1');
            expect(screen.queryByRole('button', { name: 'Add student' })).not.toBeInTheDocument();
            await checkNotice();
        });

        it('keeps the 402 notice after closing the refused add form', async () => {
            outletContext.canManageStudents = true;
            provisionStudent.mockRejectedValueOnce(
                new LimitReachedError({ code: 'limit_reached', metric: 'students', limit: 0, tier: 'free' }),
            );
            const user = userEvent.setup();
            renderRoster();
            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, 'Ada Lovelace');
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

            await checkNotice();
        });

        it('shows the 402 notice when a pending add is refused after the plan drops students', async () => {
            outletContext.canManageStudents = true;
            listRoster.mockResolvedValue([student('s0', 'Existing Student')]);
            const pending = deferred<ReturnType<typeof codeResult>>();
            provisionStudent.mockReturnValue(pending.promise);
            const { rerender } = renderRoster();
            const user = userEvent.setup();
            const dialog = await openAdd(user);
            await fillValidAdd(user, dialog, 'Ada Lovelace');
            await user.click(within(dialog).getByRole('button', { name: 'Add student' }));
            outletContext.canManageStudents = false;
            rerender(rosterRoutes());
            await act(async () => {
                pending.reject(
                    new LimitReachedError({ code: 'limit_reached', metric: 'students', limit: 0, tier: 'free' }),
                );
            });

            await checkNotice();
        });

        it('opens plans from NoRosterOnPlan when there are no students', async () => {
            renderRoster();

            expect(await screen.findByText('Your plan doesn’t include students')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Add student' })).not.toBeInTheDocument();
            await checkUpgrade(document.body);
        });
    });
});
