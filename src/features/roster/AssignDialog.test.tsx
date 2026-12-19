import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AssignDialog } from '@/features/roster/AssignDialog';
import type { RosterAssignment } from '@/features/roster/rosterService';
import type { ManagedStudentRow } from '@/types/database';

const toast = vi.hoisted(() => ({
    success: vi.fn(),
    saved: vi.fn(),
    shared: vi.fn(),
    error: vi.fn(),
    promise: vi.fn(<T,>(promise: Promise<T>) => promise),
}));
vi.mock('@/ui/toast', async (importOriginal) => ({ ...(await importOriginal<object>()), toast }));

const listRoster = vi.fn();
const listAssignmentsForStudents = vi.fn();
const assignCopies = vi.fn();
const countLiveMarks = vi.fn();

vi.mock('@/features/roster/rosterService', () => ({
    listRoster: (...args: unknown[]) => listRoster(...args),
    listAssignmentsForStudents: (...args: unknown[]) => listAssignmentsForStudents(...args),
    assignCopies: (...args: unknown[]) => assignCopies(...args),
    countLiveMarks: (...args: unknown[]) => countLiveMarks(...args),
}));

const student = (id: string, displayName: string, archivedAt: string | null = null): ManagedStudentRow => ({
    id,
    teacher_id: 'teacher-1',
    student_user_id: `${id}-user`,
    display_name: displayName,
    parent_email: null,
    auth_method: 'code',
    username: null,
    student_email: null,
    claimed_at: null,
    archived_at: archivedAt,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    country: null,
    age_attested_at: null,
    age_attested_min_age: null,
});

const rosterAssignment = (originalId: string, studentUserId: string): RosterAssignment => ({
    assignment: {
        id: `assignment-copy-of-${originalId}`,
        document_id: `copy-of-${originalId}`,
        student_user_id: studentUserId,
        assigned_by: 'teacher-1',
        note: 'Bars 12–24, hands separately',
        due_at: '2026-09-01T23:59:59Z',
        access: 'edit',
        created_at: '2026-08-01T00:00:00Z',
        updated_at: '2026-08-01T00:00:00Z',
    },
    documentTitle: 'Prelude and Fugue',
    copyOf: originalId,
});

const renderDialog = (onClose: () => void = vi.fn(), preselectStudentId?: string) =>
    render(
        <MemoryRouter>
            <AssignDialog
                documentId="doc-1"
                documentTitle="Prelude and Fugue"
                onClose={onClose}
                preselectStudentId={preselectStudentId}
            />
        </MemoryRouter>,
    );

/** The teacher's assignments as the server holds them; assignCopies writes copies into it. */
let held: Map<string, RosterAssignment[]>;

const hold = (studentUserId: string, entry: RosterAssignment) => {
    held.set(studentUserId, [...(held.get(studentUserId) ?? []), entry]);
};

const copyAssignment = (copyId: string, originalId: string, studentUserId: string): RosterAssignment => {
    const entry = rosterAssignment(originalId, studentUserId);
    return { ...entry, assignment: { ...entry.assignment, id: `assignment-${copyId}`, document_id: copyId } };
};

beforeEach(() => {
    vi.clearAllMocks();
    held = new Map();
    listRoster.mockResolvedValue([student('s1', 'Ada Lovelace'), student('s2', 'Bo Diddley')]);
    listAssignmentsForStudents.mockImplementation(async () => new Map(held));
    assignCopies.mockImplementation(
        async (documentId: string, studentUserIds: string[], { kind }: { kind: string }) => {
            const fresh = studentUserIds.filter(
                (id) => !(held.get(id) ?? []).some((entry) => entry.copyOf === documentId),
            );
            const groups = kind === 'group' ? (fresh.length > 0 ? [fresh] : []) : fresh.map((id) => [id]);
            return groups.map((members, index) => {
                const copyId = `copy-${index + 1}`;
                members.forEach((id) => hold(id, copyAssignment(copyId, documentId, id)));
                return copyId;
            });
        },
    );
    countLiveMarks.mockResolvedValue(0);
});

afterEach(() => {
    cleanup();
});

describe('AssignDialog', () => {
    it('ticks the student named by preselectStudentId', async () => {
        renderDialog(vi.fn(), 's2');

        const bo = await screen.findByRole('checkbox', { name: /Bo Diddley/ });
        expect(bo).toBeChecked();
        expect(bo).toBeEnabled();
        expect(screen.getByRole('checkbox', { name: /Ada Lovelace/ })).not.toBeChecked();
        expect(screen.getByRole('button', { name: 'Assign' })).toBeEnabled();
    });

    it.each([
        ['an archived', 's3'],
        ['an unknown', 'nobody'],
    ])('ticks nobody for %s preselectStudentId', async (_label, preselectStudentId) => {
        listRoster.mockResolvedValue([
            student('s1', 'Ada Lovelace'),
            student('s2', 'Bo Diddley'),
            student('s3', 'Cy Twombly', '2026-08-02T00:00:00Z'),
        ]);
        renderDialog(vi.fn(), preselectStudentId);

        await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        for (const box of screen.getAllByRole('checkbox')) {
            expect(box).not.toBeChecked();
        }
        expect(screen.queryByText(/Cy Twombly/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
    });

    it('shows an already-assigned preselected student as Assigned and ticks nobody new', async () => {
        hold('s1-user', rosterAssignment('doc-1', 's1-user'));
        renderDialog(vi.fn(), 's1');

        const ada = await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(ada).toBeChecked();
        expect(ada).toBeDisabled();
        expect(screen.getByText('Assigned')).toBeInTheDocument();
        expect(screen.getByRole('checkbox', { name: /Bo Diddley/ })).not.toBeChecked();
        expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
    });

    it('never shows the roster before it knows who already has the score', async () => {
        let releaseAssignments: (value: Map<string, RosterAssignment[]>) => void = () => undefined;
        listAssignmentsForStudents.mockReturnValue(
            new Promise<Map<string, RosterAssignment[]>>((resolve) => {
                releaseAssignments = resolve;
            }),
        );

        renderDialog();

        // The roster load has landed by now; the list must still be waiting.
        await waitFor(() => expect(listRoster).toHaveBeenCalled());
        expect(await screen.findByText('Loading your roster…')).toBeInTheDocument();
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();

        releaseAssignments(new Map([['s1-user', [rosterAssignment('doc-1', 's1-user')]]]));

        const ada = await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(ada).toBeChecked();
        expect(ada).toBeDisabled();
        expect(screen.getByRole('checkbox', { name: /Bo Diddley/ })).toBeEnabled();
        expect(screen.getByText('Assigned')).toBeInTheDocument();
    });

    it('swaps the Assign label for Assigning… in place while it saves', async () => {
        const user = userEvent.setup();
        assignCopies.mockReturnValue(new Promise(() => undefined));
        renderDialog();

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

        const assigning = await screen.findByRole('button', { name: 'Assigning…' });
        expect(assigning).toBeDisabled();
        expect(within(assigning).getByText('Assign to 2 students')).toHaveAttribute('aria-hidden', 'true');
    });

    it('assigns only the students who did not already have the score', async () => {
        const user = userEvent.setup();
        listAssignmentsForStudents.mockResolvedValue(new Map([['s1-user', [rosterAssignment('doc-1', 's1-user')]]]));
        renderDialog();

        await user.click(await screen.findByRole('checkbox', { name: /Bo Diddley/ }));
        await user.click(screen.getByRole('button', { name: 'Assign' }));

        await waitFor(() => expect(assignCopies).toHaveBeenCalledTimes(1));
        expect(assignCopies).toHaveBeenCalledWith('doc-1', ['s2-user'], {
            kind: 'student',
            access: 'edit',
            includeMarks: false,
            note: null,
            dueAt: null,
        });
    });

    it('confirms one student by name, in the same tick as the close', async () => {
        const user = userEvent.setup();
        const onClose = vi.fn(() => {
            // The toast has been fired by the time the dialog is told to close.
            expect(toast.success).toHaveBeenCalledTimes(1);
        });
        renderDialog(onClose);

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('button', { name: 'Assign' }));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(toast.success).toHaveBeenCalledWith('Assigned to Ada Lovelace', { description: 'Prelude and Fugue' });
    });

    it('counts several students', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValue([
            student('s1', 'Ada Lovelace'),
            student('s2', 'Bo Diddley'),
            student('s3', 'Clara Schumann'),
        ]);
        renderDialog();

        for (const name of [/Ada Lovelace/, /Bo Diddley/, /Clara Schumann/]) {
            await user.click(await screen.findByRole('checkbox', { name }));
        }
        await user.click(screen.getByRole('button', { name: 'Assign to 3 students' }));

        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith('Assigned to 3 students', { description: 'Prelude and Fugue' }),
        );
    });

    it('recognizes an assignment written onto the original before the copy model', async () => {
        const legacy = rosterAssignment('doc-1', 's1-user');
        hold('s1-user', { ...legacy, assignment: { ...legacy.assignment, document_id: 'doc-1' }, copyOf: null });
        renderDialog();

        const ada = await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(ada).toBeChecked();
        expect(ada).toBeDisabled();
    });

    it('does not confirm a shared copy when another tab already gave everyone their own', async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        renderDialog(onClose);

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
        await user.click(screen.getByRole('radio', { name: /One shared copy/ }));
        hold('s1-user', copyAssignment('other-tab-1', 'doc-1', 's1-user'));
        hold('s2-user', copyAssignment('other-tab-2', 'doc-1', 's2-user'));
        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

        expect(await screen.findByText('Nothing assigned: 2 students already have a copy.')).toBeInTheDocument();
        expect(toast.success).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole('checkbox', { name: /Ada Lovelace/ })).toBeDisabled();
        expect(screen.getByRole('checkbox', { name: /Bo Diddley/ })).toBeDisabled();
    });

    it.each([
        { mode: 'a copy each', radio: /A copy each/, headline: 'Assigned to 2 students' },
        { mode: 'one shared copy', radio: /One shared copy/, headline: 'Shared copy assigned' },
    ])(
        'confirms $mode from the write alone, not from a later read another tab changed',
        async ({ radio, headline }) => {
            const user = userEvent.setup();
            const write = assignCopies.getMockImplementation()!;
            assignCopies.mockImplementation(async (...args: Parameters<typeof write>) => {
                const copies = await write(...args);
                held.delete('s2-user');
                return copies;
            });
            renderDialog();

            await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
            await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
            await user.click(screen.getByRole('radio', { name: radio }));
            await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

            await waitFor(() =>
                expect(toast.success).toHaveBeenCalledWith(headline, { description: 'Prelude and Fugue' }),
            );
        },
    );

    it.each([
        { outcome: 'nothing was left to assign', fail: false },
        { outcome: 'the write failed', fail: true },
    ])('keeps the latest roster when an older refresh after $outcome lands last', async ({ fail }) => {
        const user = userEvent.setup();
        if (fail) {
            assignCopies.mockRejectedValue(new Error('offline'));
        }
        renderDialog();
        const ada = await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        const bo = screen.getByRole('checkbox', { name: /Bo Diddley/ });

        await user.click(ada);
        hold('s1-user', copyAssignment('other-tab-1', 'doc-1', 's1-user'));
        const adaOnly = new Map(held);
        let releaseFirst: () => void = () => undefined;
        listAssignmentsForStudents.mockImplementationOnce(
            () =>
                new Promise<Map<string, RosterAssignment[]>>((resolve) => {
                    releaseFirst = () => resolve(adaOnly);
                }),
        );
        await user.click(screen.getByRole('button', { name: 'Assign' }));
        await waitFor(() => expect(listAssignmentsForStudents).toHaveBeenCalledTimes(2));

        await user.click(bo);
        hold('s2-user', copyAssignment('other-tab-2', 'doc-1', 's2-user'));
        await user.click(screen.getByRole('button', { name: /^Assign/ }));
        await waitFor(() => expect(bo).toBeDisabled());

        await act(async () => releaseFirst());

        expect(ada).toBeChecked();
        expect(ada).toBeDisabled();
        expect(bo).toBeChecked();
        expect(bo).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
    });

    it('counts the students a copy each skipped, without guessing which', async () => {
        const user = userEvent.setup();
        renderDialog();

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
        hold('s2-user', copyAssignment('other-tab', 'doc-1', 's2-user'));
        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith('Assigned to 1 student', {
                description: 'Prelude and Fugue. 1 skipped.',
            }),
        );
    });

    it('confirms a shared copy that skipped someone without claiming who got it', async () => {
        const user = userEvent.setup();
        const onAssigned = vi.fn();
        render(
            <MemoryRouter>
                <AssignDialog
                    documentId="doc-1"
                    documentTitle="Prelude and Fugue"
                    onClose={vi.fn()}
                    onAssigned={onAssigned}
                />
            </MemoryRouter>,
        );

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
        await user.click(screen.getByRole('radio', { name: /One shared copy/ }));
        hold('s2-user', copyAssignment('other-tab', 'doc-1', 's2-user'));
        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith('Shared copy assigned', { description: 'Prelude and Fugue' }),
        );
        expect(onAssigned).toHaveBeenCalledTimes(1);
    });

    it('assigns the whole batch in one call and does not confirm it when that fails', async () => {
        const user = userEvent.setup();
        assignCopies.mockRejectedValue(new Error('offline'));
        const onClose = vi.fn();
        renderDialog(onClose);

        await user.click(await screen.findByRole('checkbox', { name: /Ada Lovelace/ }));
        await user.click(screen.getByRole('checkbox', { name: /Bo Diddley/ }));
        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));

        expect(await screen.findByText('offline')).toBeInTheDocument();
        expect(assignCopies).toHaveBeenCalledTimes(1);
        expect(assignCopies).toHaveBeenCalledWith('doc-1', ['s1-user', 's2-user'], expect.anything());
        expect(toast.success).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('says plainly that Edit reaches the teacher’s own marks too', async () => {
        const user = userEvent.setup();
        renderDialog();

        await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(
            screen.getByText('Each of them can add, change and erase marks on their own copy, including yours.'),
        ).toBeInTheDocument();
        await user.click(screen.getByRole('radio', { name: /One shared copy/ }));
        expect(
            screen.getByText('Everyone can add, change and erase marks on the shared copy, including yours.'),
        ).toBeInTheDocument();
        expect(screen.queryByText(/their own fingerings/)).not.toBeInTheDocument();
        // Students sign in with a username or email now; the code works once.
        expect(screen.queryByText(/sign in with their code/)).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'View only' }));
        expect(screen.getByText('They can read and play from it, but not mark it up.')).toBeInTheDocument();
    });

    it('tints every checked row, the students who already have the score included', async () => {
        const user = userEvent.setup();
        listAssignmentsForStudents.mockResolvedValue(new Map([['s1-user', [rosterAssignment('doc-1', 's1-user')]]]));
        renderDialog();

        const ada = await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        const bo = screen.getByRole('checkbox', { name: /Bo Diddley/ });
        expect(bo.closest('label')).not.toHaveClass('bg-accent/7');
        await user.click(bo);

        expect(ada).toBeDisabled();
        expect(within(ada.closest('label') as HTMLElement).getByText('Assigned')).toBeInTheDocument();
        expect(ada.closest('label')).toHaveClass('bg-accent/7');
        expect(bo.closest('label')).toHaveClass('bg-accent/7');
    });

    it('anchors each visually hidden checkbox in its own row, so tabbing to it scrolls the list', async () => {
        renderDialog();

        await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        for (const box of screen.getAllByRole('checkbox')) {
            expect(box).toHaveClass('sr-only');
            expect(box.closest('label')).toHaveClass('relative');
        }
    });

    it('offers a copy each by default, or one shared copy', async () => {
        renderDialog();

        const group = await screen.findByRole('group', { name: 'What do they get?' });
        const each = within(group).getByRole('radio', { name: /A copy each/ });
        const shared = within(group).getByRole('radio', { name: /One shared copy/ });
        expect(each).toBeChecked();
        expect(shared).not.toBeChecked();
        expect(within(group).getByText('Each student marks their own. Your original stays clean.')).toBeInTheDocument();
        expect(within(group).getByText('A group lesson: everyone marks the same page.')).toBeInTheDocument();
        for (const radio of [each, shared]) {
            expect(radio.closest('label')).toHaveClass('min-h-11');
        }
    });

    it('lays the two copy cards side by side in one wrapping row, the picked one highlighted', async () => {
        const user = userEvent.setup();
        renderDialog();

        const group = await screen.findByRole('group', { name: 'What do they get?' });
        const each = within(group).getByRole('radio', { name: /A copy each/ });
        const shared = within(group).getByRole('radio', { name: /One shared copy/ });
        const eachCard = each.closest('label');
        const sharedCard = shared.closest('label');
        const row = eachCard?.parentElement;
        expect(sharedCard?.parentElement).toBe(row);
        expect(row).toHaveClass('flex', 'flex-wrap', 'gap-2.5');
        expect(row).not.toHaveClass('flex-col');
        for (const card of [eachCard, sharedCard]) {
            expect(card).toHaveClass('flex-[1_1_180px]', 'rounded-[14px]', 'border-[1.5px]', 'p-3.5');
        }
        expect(eachCard).toHaveClass('border-accent', 'bg-[#f6f5fe]');
        expect(sharedCard).toHaveClass('border-field-line', 'bg-white');

        await user.click(shared);
        expect(sharedCard).toHaveClass('border-accent', 'bg-[#f6f5fe]');
        expect(eachCard).toHaveClass('border-field-line', 'bg-white');
    });

    it('sums up what the assignment makes for the picked students', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValue([student('s1', 'Chloe Park'), student('s2', 'Leo Diaz')]);
        renderDialog();

        await user.click(await screen.findByRole('checkbox', { name: /Chloe Park/ }));
        expect(screen.getByText('Makes 1 copy: one for Chloe.')).toBeInTheDocument();
        await user.click(screen.getByRole('checkbox', { name: /Leo Diaz/ }));
        expect(screen.getByText('Makes 2 copies: one for Chloe, one for Leo.')).toBeInTheDocument();

        await user.click(screen.getByRole('radio', { name: /One shared copy/ }));
        expect(screen.getByText('Makes one copy shared by 2 students.')).toBeInTheDocument();
        expect(screen.queryByText(/one for Chloe/)).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Assign to 2 students' }));
        await waitFor(() =>
            expect(assignCopies).toHaveBeenCalledWith(
                'doc-1',
                ['s1-user', 's2-user'],
                expect.objectContaining({ kind: 'group' }),
            ),
        );
    });

    it('says nothing about copies until a student is picked', async () => {
        renderDialog();

        await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(screen.queryByText(/^Makes /)).not.toBeInTheDocument();
    });

    it('offers to include the teacher’s marks only when the original has some', async () => {
        renderDialog();

        await screen.findByRole('checkbox', { name: /Ada Lovelace/ });
        expect(countLiveMarks).toHaveBeenCalledWith('doc-1');
        expect(screen.queryByRole('checkbox', { name: 'Include my marks' })).not.toBeInTheDocument();
    });

    it('sends the include-my-marks choice, unchecked by default', async () => {
        const user = userEvent.setup();
        countLiveMarks.mockResolvedValue(3);
        listRoster.mockResolvedValue([student('s1', 'Chloe Park'), student('s2', 'Leo Diaz')]);
        renderDialog();

        const include = await screen.findByRole('checkbox', { name: 'Include my marks' });
        expect(include).not.toBeChecked();
        await user.click(include);
        await user.click(screen.getByRole('checkbox', { name: /Chloe Park/ }));
        await user.click(screen.getByRole('button', { name: 'Assign' }));

        await waitFor(() =>
            expect(assignCopies).toHaveBeenCalledWith(
                'doc-1',
                ['s1-user'],
                expect.objectContaining({ includeMarks: true }),
            ),
        );
    });

    it('opens at the design width of 520 px', async () => {
        renderDialog();

        expect(await screen.findByRole('dialog', { name: 'Assign to students' })).toHaveClass('max-w-[520px]');
    });
});
