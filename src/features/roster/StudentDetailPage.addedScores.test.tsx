import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as copyIndexModule from '@/features/roster/copyIndex';
import { buildCopyIndex } from '@/features/roster/copyIndex';
import type { RosterAssignment } from '@/features/roster/rosterService';
import { StudentDetailPage } from '@/features/roster/StudentDetailPage';
import type { Entitlements, ManagedStudentRow } from '@/types/database';

const readAssignments = vi.fn();
const withTitles = vi.fn();
const fetchCopyIndex = vi.fn();
const fetchAddedOriginals = vi.fn();

const ana: ManagedStudentRow = {
    id: 's1',
    teacher_id: 'teacher-1',
    student_user_id: 's1-user',
    display_name: 'Ana Reyes',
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
};

vi.mock('@/features/roster/copyIndex', async (importActual) => ({
    ...(await importActual<typeof copyIndexModule>()),
    fetchCopyIndex: (...args: unknown[]) => fetchCopyIndex(...args),
}));

vi.mock('@/features/student/teacherAddedScores', () => ({
    STUDENT_ADD_LIMIT: 20,
    fetchAddedOriginals: (...args: unknown[]) => fetchAddedOriginals(...args),
}));

vi.mock('@/features/roster/rosterService', () => ({
    findRosterStudent: async (studentId: string) => (studentId === ana.id ? ana : null),
    readAssignments: (...args: unknown[]) => readAssignments(...args),
    withTitles: (...args: unknown[]) => withTitles(...args),
    documentThumbRevs: async () => new Map(),
    fetchStudentTimeline: async () => [],
}));

vi.mock('@/features/library/ScoreThumb', () => ({
    ScoreThumb: ({ docId }: { docId: string }) => <span data-testid="thumb">{docId}</span>,
}));

const assigned = (documentId: string, documentTitle: string): RosterAssignment => ({
    assignment: {
        id: `assignment-${documentId}`,
        document_id: documentId,
        student_user_id: ana.student_user_id,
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

const planWith = (cloudScores: number) =>
    ({ tier: 'studio', limits: { cloud_scores: cloudScores } }) as unknown as Entitlements;

const renderWith = (entitlements: Entitlements | null) =>
    render(
        <MemoryRouter initialEntries={['/students/s1']}>
            <Routes>
                <Route element={<Outlet context={{ userId: 'teacher-1', entitlements }} />}>
                    <Route path="/students/:studentId" element={<StudentDetailPage />} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );

const scoreRow = async (title: string) => (await screen.findByRole('link', { name: title })).closest('li')!;

const asideBody = async () =>
    (await screen.findByRole('heading', { level: 2, name: 'Scores Ana added' })).closest('section')!.querySelector('p')!
        .textContent;

beforeEach(() => {
    const scores = [assigned('copy-1', 'Arabesque No. 1'), assigned('copy-2', 'Minuet in G')];
    readAssignments.mockResolvedValue(scores.map(({ assignment }) => assignment));
    withTitles.mockResolvedValue(scores);
    fetchCopyIndex.mockResolvedValue(
        buildCopyIndex(
            [
                { document_id: 'copy-1', student_user_id: ana.student_user_id },
                { document_id: 'copy-2', student_user_id: ana.student_user_id },
            ],
            [
                { id: 'copy-1', copy_of: 'orig-1', copy_kind: 'student' },
                { id: 'copy-2', copy_of: 'orig-2', copy_kind: 'student' },
            ],
            [ana],
        ),
    );
    fetchAddedOriginals.mockResolvedValue(new Map([['orig-1', new Date().toISOString()]]));
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe('StudentDetailPage added scores', () => {
    it('an added score shows Added by and the aside counts it', async () => {
        renderWith(planWith(-1));

        expect(await within(await scoreRow('Arabesque No. 1')).findByText('Added by Ana · today')).toBeInTheDocument();
        expect(within(await scoreRow('Minuet in G')).queryByText(/Added by/)).not.toBeInTheDocument();
        expect(await asideBody()).toBe(
            "1 of 20. They count toward your plan, which has unlimited scores. You can remove any of them from the score's menu.",
        );
        expect(fetchAddedOriginals).toHaveBeenCalledWith('s1-user');
    });

    it('a capped plan drops the unlimited clause', async () => {
        renderWith(planWith(25));

        expect(await asideBody()).toBe(
            "1 of 20. They count toward your plan. You can remove any of them from the score's menu.",
        );
    });

    it('a student who added nothing shows no badge or aside', async () => {
        fetchAddedOriginals.mockResolvedValue(new Map());
        renderWith(planWith(-1));

        expect(await screen.findAllByText('Own copy')).toHaveLength(2);
        expect(screen.queryByText(/Added by/)).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Scores Ana added' })).not.toBeInTheDocument();
    });

    it('a failed read of added scores leaves the list as it was', async () => {
        fetchAddedOriginals.mockRejectedValue(new Error('offline'));
        renderWith(planWith(-1));

        expect(await screen.findAllByText('Own copy')).toHaveLength(2);
        expect(screen.queryByText(/Added by/)).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Scores Ana added' })).not.toBeInTheDocument();
    });
});
