import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScoreCopy } from '@/features/roster/copyIndex';
import type { ManagedStudentRow } from '@/types/database';

import { ShareScoreNotice } from './FollowNotice';
import { IDLE_LESSON_CALL_CONTEXT, LessonCallContext, type LessonCallContextValue } from './lessonCallContext';

vi.mock('@/ui/toast', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    toast: { success: vi.fn(), error: vi.fn() },
}));

const roster = vi.hoisted(() => ({
    listRoster: vi.fn(),
    listAssignmentsForStudents: vi.fn(),
    assignCopies: vi.fn(),
    countLiveMarks: vi.fn(),
}));
vi.mock('@/features/roster/rosterService', () => roster);

const student = (id: string, displayName: string): ManagedStudentRow => ({
    id,
    teacher_id: 'owner',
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
});

const teacherInCall = (overrides: Partial<LessonCallContextValue> = {}): LessonCallContextValue => ({
    ...IDLE_LESSON_CALL_CONTEXT,
    call: { ...IDLE_LESSON_CALL_CONTEXT.call, state: { status: 'connected' } },
    state: { status: 'connected' },
    role: 'teacher',
    rosterId: 'ana',
    remoteName: 'Ana Lopez',
    announceViewing: vi.fn(),
    ...overrides,
});

const renderNotice = (value: LessonCallContextValue, copies: ScoreCopy[] = []) =>
    render(
        <MemoryRouter>
            <LessonCallContext.Provider value={value}>
                <ShareScoreNotice documentId="original-1" documentTitle="Clair de lune" copies={copies} />
            </LessonCallContext.Provider>
        </MemoryRouter>,
    );

beforeEach(() => {
    vi.clearAllMocks();
    roster.listRoster.mockResolvedValue([student('ana', 'Ana Lopez'), student('bo', 'Bo Diddley')]);
    roster.listAssignmentsForStudents.mockResolvedValue(new Map());
    roster.assignCopies.mockResolvedValue(['copy-1']);
    roster.countLiveMarks.mockResolvedValue(0);
});

afterEach(cleanup);

describe('ShareScoreNotice', () => {
    it('teacher sees the share notice and Share opens the assign flow for that student only', async () => {
        const user = userEvent.setup();
        const value = teacherInCall();
        renderNotice(value);

        expect(screen.getByText('Ana doesn’t have Clair de lune')).toBeInTheDocument();
        expect(
            screen.getByText(
                'They can’t follow you here until it’s shared. Sharing gives them their own copy, the same as assigning it from their page.',
            ),
        ).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Share with Ana' }));
        expect(await screen.findByRole('checkbox', { name: /Ana Lopez/ })).toBeChecked();
        expect(screen.getByRole('checkbox', { name: /Bo Diddley/ })).not.toBeChecked();
        await user.click(screen.getByRole('button', { name: 'Assign' }));

        await waitFor(() => expect(roster.assignCopies).toHaveBeenCalledTimes(1));
        expect(roster.assignCopies).toHaveBeenCalledWith('original-1', ['ana-user'], expect.anything());
        await waitFor(() => expect(value.announceViewing).toHaveBeenCalledTimes(1));
        expect(screen.queryByText('Ana doesn’t have Clair de lune')).not.toBeInTheDocument();
    });

    it('Not now hides the notice', async () => {
        const user = userEvent.setup();
        renderNotice(teacherInCall());
        await user.click(screen.getByRole('button', { name: 'Not now' }));
        expect(screen.queryByText(/doesn’t have/)).not.toBeInTheDocument();
        expect(roster.assignCopies).not.toHaveBeenCalled();
    });

    it('shows nothing when the student holds a copy, off a call, or for a student', () => {
        const anaCopy: ScoreCopy = {
            id: 'copy-1',
            originalId: 'original-1',
            kind: 'group',
            members: [
                { studentUserId: 'bo-user', rosterId: 'bo', name: 'Bo Diddley' },
                { studentUserId: 'ana-user', rosterId: 'ana', name: 'Ana Lopez' },
            ],
        };
        const cases: Array<[LessonCallContextValue, ScoreCopy[]]> = [
            [teacherInCall(), [anaCopy]],
            [teacherInCall({ call: IDLE_LESSON_CALL_CONTEXT.call }), []],
            [teacherInCall({ role: 'student' }), []],
        ];
        for (const [value, copies] of cases) {
            const { container, unmount } = renderNotice(value, copies);
            expect(container).toBeEmptyDOMElement();
            unmount();
        }
    });
});
