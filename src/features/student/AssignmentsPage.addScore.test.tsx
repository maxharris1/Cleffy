import type { Session } from '@supabase/supabase-js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as sessionModule from '@/features/auth/session';
import { AssignmentsPage } from '@/features/student/AssignmentsPage';
import type { AssignedScore } from '@/features/student/studentApi';
import { dialogPanelModule } from '@/ui/lazyPrimitives';

const fetchMyAssignments = vi.fn();
const fetchMyAddedScores = vi.fn();
const prepareStudentScore = vi.fn();
const addMyScore = vi.fn();

vi.mock('@/features/student/studentApi', () => ({
    fetchMyAssignments: (...args: unknown[]) => fetchMyAssignments(...args),
    fetchMyRosterProfile: async () => null,
    fetchSignInStillValid: async () => true,
}));

vi.mock('@/features/student/addedScores', () => ({
    fetchMyAddedScores: (...args: unknown[]) => fetchMyAddedScores(...args),
}));

vi.mock('@/features/student/addScore', () => ({
    prepareStudentScore: (...args: unknown[]) => prepareStudentScore(...args),
    addMyScore: (...args: unknown[]) => addMyScore(...args),
}));

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => ({ session: studentSession, loading: false, lastEvent: null }),
}));

const studentSession = {
    access_token: 'access-token',
    user: {
        id: 'student-added-1',
        is_anonymous: false,
        app_metadata: { user_type: 'student' },
        user_metadata: { display_name: 'Ana' },
    },
} as unknown as Session;

const pdf = new File(['%PDF-1.7 bytes'], 'Arabesque.pdf', { type: 'application/pdf' });

const addedCopy: AssignedScore = {
    assignment: {
        id: 'assignment-copy-1',
        document_id: 'copy-1',
        student_user_id: 'student-added-1',
        assigned_by: 'teacher-1',
        note: null,
        due_at: null,
        access: 'edit',
        created_at: '2026-08-01T00:00:00Z',
        updated_at: '2026-08-01T00:00:00Z',
    },
    document: {
        id: 'copy-1',
        owner_id: 'teacher-1',
        title: 'Arabesque',
        storage_path: 'copy-1/original.pdf',
        page_count: 3,
        content_rev: 0,
        thumb_rev: null,
        created_at: '2026-08-01T00:00:00Z',
        updated_at: '2026-08-01T00:00:00Z',
        archived_at: null,
    },
};

const renderPage = () =>
    render(
        <MemoryRouter initialEntries={['/assignments']}>
            <Routes>
                <Route path="/assignments" element={<AssignmentsPage />} />
            </Routes>
        </MemoryRouter>,
    );

const addThroughSheet = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Add a score' }));
    await screen.findByRole('dialog', { name: 'Add a score' });
    await user.upload(screen.getByLabelText('Choose a PDF or photo', { selector: 'input' }), pdf);
    await screen.findByText('Arabesque.pdf');
    await user.click(screen.getByRole('button', { name: 'Add to my pieces' }));
};

const expectAddedRow = async () => {
    const row = await screen.findByRole('link', { name: /Arabesque/ });
    expect(row).toHaveAttribute('href', '/doc/copy-1');
    expect(row).toHaveTextContent('Can edit');
    expect(row).toHaveTextContent('You added');
    expect(row).toHaveTextContent('Added today · your teacher can see it');
    expect(screen.queryByRole('dialog', { name: 'Add a score' })).not.toBeInTheDocument();
};

beforeAll(() => dialogPanelModule.load());

beforeEach(() => {
    vi.clearAllMocks();
    fetchMyAssignments.mockResolvedValue([]);
    fetchMyAddedScores.mockResolvedValue(new Map());
    prepareStudentScore.mockResolvedValue({ file: pdf, pages: 3, bytes: pdf.size, title: 'Arabesque' });
    addMyScore.mockImplementation(async () => {
        fetchMyAssignments.mockResolvedValue([addedCopy]);
        fetchMyAddedScores.mockResolvedValue(new Map([['copy-1', new Date().toISOString()]]));
        return { originalId: 'orig-1', copyId: 'copy-1' };
    });
});

afterEach(() => {
    cleanup();
});

describe('AssignmentsPage › Add a score', () => {
    it('an added PDF appears as an editable copy with You added, without a reload', async () => {
        const user = userEvent.setup();
        const { container } = renderPage();
        const page = container.firstElementChild;
        await screen.findByText('Nothing here yet');
        expect(screen.queryByText('You added')).not.toBeInTheDocument();

        await addThroughSheet(user);

        await expectAddedRow();
        expect(fetchMyAssignments).toHaveBeenCalledTimes(2);
        expect(fetchMyAddedScores).toHaveBeenCalledTimes(2);
        expect(container.firstElementChild).toBe(page);
    });

    it('a refresh already in flight when the sheet finishes still leaves the new row on screen', async () => {
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('Nothing here yet');

        let answerStaleRefresh: (scores: AssignedScore[]) => void = () => undefined;
        fetchMyAssignments.mockImplementationOnce(
            () =>
                new Promise<AssignedScore[]>((resolve) => {
                    answerStaleRefresh = resolve;
                }),
        );
        fireEvent.focus(window);
        await waitFor(() => expect(fetchMyAssignments).toHaveBeenCalledTimes(2));

        await addThroughSheet(user);
        answerStaleRefresh([]);

        await expectAddedRow();
        expect(fetchMyAssignments).toHaveBeenCalledTimes(3);
    });

    it('a failed upload leaves no deleted copy on the list once the sheet closes', async () => {
        const user = userEvent.setup();
        renderPage();
        await screen.findByText('Nothing here yet');

        let failUpload: () => void = () => undefined;
        addMyScore.mockImplementationOnce(async () => {
            fetchMyAssignments.mockResolvedValue([addedCopy]);
            fetchMyAddedScores.mockResolvedValue(new Map([['copy-1', new Date().toISOString()]]));
            await new Promise<void>((resolve) => {
                failUpload = resolve;
            });
            fetchMyAssignments.mockResolvedValue([]);
            fetchMyAddedScores.mockResolvedValue(new Map());
            throw new Error('Upload failed');
        });

        await addThroughSheet(user);
        fireEvent.focus(window);
        await waitFor(() => expect(fetchMyAssignments).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.getAllByText('You added').length).toBeGreaterThan(0));

        failUpload();
        await screen.findByText('Upload failed');
        await user.click(screen.getByRole('button', { name: 'Cancel' }));

        await screen.findByText('Nothing here yet');
        expect(screen.queryByText('You added')).not.toBeInTheDocument();
        expect(fetchMyAssignments).toHaveBeenCalledTimes(3);
    });

    it('closing the sheet without adding keeps the list as it was', async () => {
        const user = userEvent.setup();
        fetchMyAssignments.mockResolvedValue([addedCopy]);
        fetchMyAddedScores.mockResolvedValue(new Map([['copy-1', new Date().toISOString()]]));
        renderPage();
        await screen.findByRole('link', { name: /Arabesque/ });

        await user.click(screen.getByRole('button', { name: 'Add a score' }));
        await screen.findByRole('dialog', { name: 'Add a score' });
        await user.click(screen.getByRole('button', { name: 'Cancel' }));

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a score' })).not.toBeInTheDocument());
        expect(screen.getByRole('link', { name: /Arabesque/ })).toHaveTextContent('You added');
        expect(addMyScore).not.toHaveBeenCalled();
    });
});
