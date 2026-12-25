import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { freeEntitlements } from '@/features/billing/entitlementsService';
import {
    IDLE_LESSON_CALL_CONTEXT,
    LessonCallContext,
    type LessonCallContextValue,
} from '@/features/call/lessonCallContext';
import { StudentDetailPage } from '@/features/roster/StudentDetailPage';
import type { Entitlements, ManagedStudentRow } from '@/types/database';
import { ToastHost } from '@/ui/ToastHost';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const findRosterStudent = vi.fn();

vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/features/roster/rosterService', () => ({
    findRosterStudent: (id: string) => findRosterStudent(id),
    readAssignments: async () => [],
    withTitles: async () => [],
    documentThumbRevs: async () => new Map(),
    fetchStudentTimeline: async () => [],
}));
vi.mock('@/features/student/teacherAddedScores', () => ({ fetchAddedOriginals: async () => new Map() }));

const teacher: Entitlements = {
    ...freeEntitlements('teacher-1'),
    tier: 'teacher',
    status: 'active',
    source: 'subscription',
};

const currentCall = { state: { status: 'ringing' }, rosterId: 'roster-1', remoteName: 'Ana Reyes' } as const;

async function openStudent({
    call = {},
    student = {},
    plan = {},
}: {
    call?: Partial<LessonCallContextValue>;
    student?: Partial<ManagedStudentRow>;
    plan?: Partial<Entitlements>;
} = {}) {
    findRosterStudent.mockImplementation(async (id: string) => ({
        id,
        teacher_id: teacher.user_id,
        student_user_id: 'student-user-1',
        display_name: 'Ana Reyes',
        claimed_at: '2026-08-01',
        archived_at: null,
        ...student,
    }));
    const context = { userId: teacher.user_id, entitlements: { ...teacher, ...plan } };
    const page = (value: Partial<LessonCallContextValue>) => (
        <MemoryRouter initialEntries={['/students/roster-1']}>
            <LessonCallContext.Provider value={{ ...IDLE_LESSON_CALL_CONTEXT, ...value }}>
                <Routes>
                    <Route element={<Outlet context={context} />}>
                        <Route path="/students/:studentId" element={<StudentDetailPage />} />
                    </Route>
                </Routes>
                <ToastHost />
            </LessonCallContext.Provider>
        </MemoryRouter>
    );
    const view = render(page(call));
    const header = await screen.findByRole('banner');
    expect(within(header).getByRole('link', { name: 'Assign a score' })).toBeVisible();
    return { ...within(header), updateCall: (value: Partial<LessonCallContextValue>) => view.rerender(page(value)) };
}

afterEach(() => {
    flags.lessonCall = true;
    vi.unstubAllGlobals();
});

describe('Student page call controls', () => {
    it('starts with the roster ID and preview stream only after pre-join confirmation', async () => {
        const pending = Promise.withResolvers<void>();
        const start = vi.fn(() => pending.promise);
        const stream = { getTracks: () => [], getVideoTracks: () => [], getAudioTracks: () => [] };
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
        const header = await openStudent({ call: { start } });
        fireEvent.click(header.getByRole('button', { name: 'Start call' }));
        const sheet = within(await screen.findByRole('dialog', { name: 'Call Ana' }));
        const confirm = sheet.getByRole('button', { name: 'Call Ana' });
        expect(confirm).toBeDisabled();
        fireEvent.click(await sheet.findByRole('button', { name: 'Allow camera and microphone' }));
        await waitFor(() => expect(confirm).toBeEnabled());
        expect(start).not.toHaveBeenCalled();
        fireEvent.click(confirm);
        expect(start).toHaveBeenCalledExactlyOnceWith('roster-1', stream);
        header.updateCall({ ...currentCall, state: { status: 'starting' } });
        expect(sheet.getByRole('button', { name: 'Cancel' })).toBeVisible();
        await act(async () => pending.resolve());
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(header.getByRole('button', { name: 'In call with Ana' })).toBeEnabled();
    });

    it('copies the join URL without student identifiers while ringing and confirms who to text', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const header = await openStudent({ call: currentCall });
        fireEvent.click(header.getByRole('button', { name: 'Copy join link' }));
        expect(writeText).toHaveBeenCalledExactlyOnceWith(`${location.origin}/assignments?call=join`);
        expect(await screen.findByText('Join link copied. Text it to Ana.')).toBeVisible();
    });

    it('reports a failed clipboard write', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } });
        const header = await openStudent({ call: currentCall });
        fireEvent.click(header.getByRole('button', { name: 'Copy join link' }));
        expect(await screen.findByText('Could not copy the join link.')).toBeVisible();
    });

    it('shows the first name and opens the End call sheet for this student', async () => {
        const end = vi.fn();
        const header = await openStudent({ call: { ...currentCall, state: { status: 'connected' }, end } });
        fireEvent.click(header.getByRole('button', { name: 'In call with Ana' }));
        const sheet = within(await screen.findByRole('dialog', { name: 'Lesson call' }));
        fireEvent.click(sheet.getByRole('button', { name: 'End call' }));
        expect(end).toHaveBeenCalledOnce();
    });

    it('disables Start call and names the student already on the call', async () => {
        const header = await openStudent({ call: { ...currentCall, rosterId: 'roster-2', remoteName: 'Leo Martin' } });
        const button = header.getByRole('button', { name: 'Start call' });
        expect(button).toBeDisabled();
        expect(button).toHaveAccessibleDescription('End your call with Leo Martin first');
        expect(header.getByText('End your call with Leo Martin first')).toBeVisible();
        expect(header.queryByRole('button', { name: 'Copy join link' })).not.toBeInTheDocument();
    });

    it.each([
        ['Teacher trial', { status: 'trialing' }],
        ['Teacher grant', { source: 'grant', status: null }],
        ['Academy seat', { tier: 'academy', source: 'studio_member' }],
    ] as const)('enables Start call for %s after a previous call ended', async (_, plan) => {
        const header = await openStudent({ plan, call: { ...currentCall, state: { status: 'ended' } } });
        expect(header.getByRole('button', { name: 'Start call' })).toBeEnabled();
        expect(header.queryByRole('button', { name: 'Copy join link' })).not.toBeInTheDocument();
    });

    it.each([
        ['Free', { plan: { tier: 'free' } }],
        ['Personal', { plan: { tier: 'personal' } }],
        ['another account’s plan', { plan: { user_id: 'teacher-2' } }],
        ['an archived student', { student: { archived_at: '2026-08-02' } }],
        ['an unclaimed student', { student: { claimed_at: null } }],
    ] as const)('hides call controls for %s', async (_, options) => {
        const header = await openStudent(options);
        expect(header.queryByRole('button')).not.toBeInTheDocument();
    });

    it('hides call controls when lesson calls are off', async () => {
        flags.lessonCall = false;
        const header = await openStudent();
        expect(header.queryByRole('button')).not.toBeInTheDocument();
    });
});
