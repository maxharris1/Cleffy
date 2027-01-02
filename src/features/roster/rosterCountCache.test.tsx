import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { BrowserRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { buildCopyIndex } from '@/features/roster/copyIndex';
import type * as copyIndexModule from '@/features/roster/copyIndex';
import { RosterPage } from '@/features/roster/RosterPage';
import type { RosterAssignment, ThumbRevs } from '@/features/roster/rosterService';
import { StudentDetailPage } from '@/features/roster/StudentDetailPage';
import { getDb } from '@/sync/db';
import type { AssignmentRow, ManagedStudentRow } from '@/types/database';

let rows: RosterAssignment[] = [];

const listRoster = vi.fn();
const listAssignmentsForStudents = vi.fn();
const documentThumbRevs = vi.fn();
const unassignScore = vi.fn();

vi.mock('@/features/roster/copyIndex', async (importActual) => ({
    ...(await importActual<typeof copyIndexModule>()),
    fetchCopyIndex: async () => buildCopyIndex([], [], []),
}));

vi.mock('@/features/roster/rosterService', () => ({
    listRoster: (...args: unknown[]) => listRoster(...args),
    findRosterStudent: async (studentId: string) =>
        ((await listRoster()) as ManagedStudentRow[]).find((row) => row.id === studentId) ?? null,
    readAssignments: async (studentUserId: string) =>
        rows.map(({ assignment }) => assignment).filter((row) => row.student_user_id === studentUserId),
    withTitles: async (assignments: AssignmentRow[]) =>
        assignments.map((assignment) => ({ assignment, documentTitle: 'Untitled score', copyOf: null })),
    listAssignmentsForStudents: (...args: unknown[]) => listAssignmentsForStudents(...args),
    documentThumbRevs: (...args: unknown[]) => documentThumbRevs(...args),
    unassignScore: (...args: unknown[]) => unassignScore(...args),
    assignScore: vi.fn(),
    fetchStudentTimeline: async () => [],
    provisionStudent: vi.fn(),
    resetStudentAccess: vi.fn(),
    archiveStudent: vi.fn(),
    restoreStudent: vi.fn(),
    deleteStudent: vi.fn(),
    attestationFor: (country: string, countryName: string) => ({ country, countryName, attested: true }),
    attestationProblem: () => null,
}));

vi.mock('@/features/library/ScoreThumb', () => ({
    ScoreThumb: ({ docId }: { docId: string }) => <span data-testid="thumb">{docId}</span>,
}));

const leo: ManagedStudentRow = {
    id: 's1',
    teacher_id: 'teacher-1',
    student_user_id: 's1-user',
    display_name: 'Leo Martin',
    parent_email: null,
    auth_method: 'code',
    username: 'leo_plays',
    student_email: null,
    claimed_at: '2026-08-02T00:00:00Z',
    archived_at: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    country: null,
    age_attested_at: null,
    age_attested_min_age: null,
};

const assigned = (documentId: string, documentTitle: string): RosterAssignment => ({
    assignment: {
        id: `assignment-${documentId}`,
        document_id: documentId,
        student_user_id: 's1-user',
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
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
};

const grouped = (): Map<string, RosterAssignment[]> => {
    const map = new Map<string, RosterAssignment[]>();
    for (const row of rows) {
        map.set(row.assignment.student_user_id, [...(map.get(row.assignment.student_user_id) ?? []), row]);
    }
    return map;
};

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
    openPricing: vi.fn(),
};

const renderAt = (path: string) => {
    window.history.replaceState(null, '', path);
    return render(
        <StrictMode>
            <BrowserRouter>
                <Routes>
                    <Route element={<Outlet context={outletContext} />}>
                        <Route path="/students" element={<RosterPage />} />
                        <Route path="/students/:studentId" element={<StudentDetailPage />} />
                    </Route>
                </Routes>
            </BrowserRouter>
        </StrictMode>,
    );
};

const cachedCount = async () =>
    new Map((await getDb().rosterCache.get('teacher-1'))?.assignmentCounts).get('s1-user') ?? 0;

beforeEach(async () => {
    await getDb().rosterCache.clear();
    rows = [assigned('doc-1', 'Für Elise'), assigned('doc-2', 'Minuet in G')];
    listRoster.mockResolvedValue([leo]);
    listAssignmentsForStudents.mockImplementation(async () => grouped());
    documentThumbRevs.mockResolvedValue(new Map());
    unassignScore.mockImplementation(async (documentId: string, studentUserId: string) => {
        rows = rows.filter(
            ({ assignment }) =>
                !(assignment.document_id === documentId && assignment.student_user_id === studentUserId),
        );
    });
});

afterEach(async () => {
    cleanup();
    vi.clearAllMocks();
    await getDb().rosterCache.clear();
});

describe('roster count cache across the detail page and the roster', () => {
    it('keeps the roster’s newer count when the detail page’s refresh lands after it unmounted', async () => {
        const user = userEvent.setup();
        const heldThumbs = deferred<Map<string, ThumbRevs>>();
        const view = renderAt('/students/s1');

        const item = within((await screen.findAllByRole('listitem'))[1]!);
        const loads = documentThumbRevs.mock.calls.length;
        documentThumbRevs.mockReturnValueOnce(heldThumbs.promise);
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await waitFor(() => expect(documentThumbRevs).toHaveBeenCalledTimes(loads + 1));

        await user.click(screen.getByRole('link', { name: 'Students' }));
        await user.click(await screen.findByRole('link', { name: /Leo Martin/ }));
        await user.click(await screen.findByRole('button', { name: 'Unassign' }));
        await waitFor(async () => expect(await cachedCount()).toBe(0));

        await act(async () => {
            heldThumbs.resolve(new Map());
        });
        await cachedCount();
        view.unmount();

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        renderAt('/students');

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(await cachedCount()).toBe(0);
        expect(screen.getByText('No scores')).toBeInTheDocument();
    });

    it('keeps the roster’s newer count when the detail page’s unassign is acknowledged after it unmounted', async () => {
        const user = userEvent.setup();
        const heldAck = deferred<void>();
        unassignScore.mockImplementationOnce(async (documentId: string) => {
            rows = rows.filter(({ assignment }) => assignment.document_id !== documentId);
            await heldAck.promise;
        });
        const view = renderAt('/students/s1');

        const item = within((await screen.findAllByRole('listitem'))[1]!);
        await user.click(item.getByRole('button', { name: 'Unassign' }));

        await user.click(screen.getByRole('link', { name: 'Students' }));
        await user.click(await screen.findByRole('link', { name: /Leo Martin/ }));
        await user.click(await screen.findByRole('button', { name: 'Unassign' }));
        expect(await screen.findByText(/Nothing assigned yet/)).toBeInTheDocument();
        await waitFor(async () => expect(await cachedCount()).toBe(0));

        await act(async () => {
            heldAck.resolve();
        });
        await cachedCount();
        view.unmount();

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        renderAt('/students');

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(await cachedCount()).toBe(0);
        expect(screen.getByText('No scores')).toBeInTheDocument();
    });

    it('shows the detail page’s unassign on the roster while the detail refresh is still pending', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await screen.findAllByRole('listitem'))[1]!);
        documentThumbRevs.mockReturnValueOnce(new Promise(() => undefined));
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await waitFor(async () => expect(await cachedCount()).toBe(1));

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        await user.click(screen.getByRole('link', { name: 'Students' }));

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(screen.getByText('1 score')).toBeInTheDocument();
    });

    it('shows the detail page’s unassign on a remounted roster after the roster saved a snapshot while it was pending', async () => {
        const seededAt = '2026-08-29T00:00:00Z';
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: seededAt,
        });
        const user = userEvent.setup();
        const heldCommit = deferred<void>();
        unassignScore.mockImplementationOnce(async (documentId: string) => {
            await heldCommit.promise;
            rows = rows.filter(({ assignment }) => assignment.document_id !== documentId);
        });
        const view = renderAt('/students/s1');

        const item = within((await screen.findAllByRole('listitem'))[1]!);
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await user.click(screen.getByRole('link', { name: 'Students' }));
        await waitFor(async () => {
            const snapshot = await getDb().rosterCache.get('teacher-1');
            expect(snapshot?.cachedAt).not.toBe(seededAt);
            expect(snapshot?.assignmentCounts).toEqual([['s1-user', 2]]);
        });

        documentThumbRevs.mockReturnValueOnce(new Promise(() => undefined));
        await act(async () => {
            heldCommit.resolve();
        });
        await waitFor(() => expect(documentThumbRevs).toHaveBeenLastCalledWith([expect.any(String)]));
        expect(rows).toHaveLength(1);
        view.unmount();

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        renderAt('/students');

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(screen.getByText('1 score')).toBeInTheDocument();
        expect(await cachedCount()).toBe(1);
    });

    it('shows the detail page’s unassign on the roster after another tab saved a roster snapshot', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const user = userEvent.setup();
        renderAt('/students/s1');

        const item = within((await screen.findAllByRole('listitem'))[1]!);
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-30T00:00:00Z',
        });
        documentThumbRevs.mockReturnValueOnce(new Promise(() => undefined));
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await waitFor(() => expect(documentThumbRevs).toHaveBeenLastCalledWith([expect.any(String)]));

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        await user.click(screen.getByRole('link', { name: 'Students' }));

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(screen.getByText('1 score')).toBeInTheDocument();
        expect(await cachedCount()).toBe(1);
    });
    it('shows the detail page’s unassign on the roster when the roster’s snapshot was stale before the detail page loaded', async () => {
        rows = [...rows, assigned('doc-3', 'Gymnopédie No. 1')];
        const roster = renderAt('/students');
        expect(await screen.findByText('3 scores')).toBeInTheDocument();
        await waitFor(async () => expect(await cachedCount()).toBe(3));
        roster.unmount();
        rows = rows.filter(({ assignment }) => assignment.document_id !== 'doc-3');

        const user = userEvent.setup();
        renderAt('/students/s1');
        const item = within((await screen.findAllByRole('listitem'))[1]!);
        documentThumbRevs.mockReturnValueOnce(new Promise(() => undefined));
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await waitFor(() => expect(documentThumbRevs).toHaveBeenLastCalledWith(['doc-1']));
        expect(rows).toHaveLength(1);

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        await user.click(screen.getByRole('link', { name: 'Students' }));

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(screen.getByText('1 score')).toBeInTheDocument();
        expect(await cachedCount()).toBe(1);
    });

    it('shows the detail page’s unassign on the roster when a snapshot saved without revisions was stale before the detail page loaded', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 3]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const user = userEvent.setup();
        renderAt('/students/s1');
        const item = within((await screen.findAllByRole('listitem'))[1]!);
        documentThumbRevs.mockReturnValueOnce(new Promise(() => undefined));
        await user.click(item.getByRole('button', { name: 'Unassign' }));
        await waitFor(() => expect(documentThumbRevs).toHaveBeenLastCalledWith(['doc-1']));
        expect(rows).toHaveLength(1);

        listRoster.mockReturnValue(new Promise(() => undefined));
        listAssignmentsForStudents.mockReturnValue(new Promise(() => undefined));
        await user.click(screen.getByRole('link', { name: 'Students' }));

        expect(await screen.findByRole('link', { name: /Leo Martin/ })).toBeInTheDocument();
        expect(screen.getByText('1 score')).toBeInTheDocument();
        expect(await cachedCount()).toBe(1);
    });
});
