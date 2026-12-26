import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RosterAssignment } from '@/features/roster/rosterService';

import { FollowNotice } from './FollowNotice';
import { IDLE_LESSON_CALL_CONTEXT, LessonCallContext } from './lessonCallContext';
import { mapTeacherDocument, useFollowTeacher } from './useFollowTeacher';
import type { Viewing } from './useLessonCall';

const listAssignmentsForStudent = vi.hoisted(() => vi.fn());
vi.mock('@/features/roster/rosterService', () => ({ listAssignmentsForStudent }));

const assignment = (documentId: string, copyOf: string | null): RosterAssignment => ({
    assignment: {
        id: `a-${documentId}`,
        document_id: documentId,
        student_user_id: 'student-1',
        assigned_by: 'owner',
        note: null,
        due_at: null,
        access: 'edit',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
    },
    documentTitle: 'Clair de lune',
    copyOf,
});

interface HarnessProps {
    teacherViewing: Viewing | null;
    localDocumentId?: string | null;
    running?: boolean;
}

const Harness = ({ teacherViewing, localDocumentId = null, running = true }: HarnessProps) => {
    const follow = useFollowTeacher({
        studentUserId: 'student-1',
        teacherViewing,
        teacherName: 'Ms. Clara',
        running,
        localDocumentId,
    });
    const location = useLocation();
    return (
        <LessonCallContext.Provider value={{ ...IDLE_LESSON_CALL_CONTEXT, follow }}>
            <p data-testid="url">{location.pathname + location.search}</p>
            <FollowNotice />
            <p data-testid="strip">{follow.strip ? `${follow.strip.teacherName} is on ${follow.strip.title}` : ''}</p>
        </LessonCallContext.Provider>
    );
};

const renderHarness = (props: HarnessProps) => {
    const tree = (next: HarnessProps) => (
        <MemoryRouter initialEntries={['/assignments']}>
            <Routes>
                <Route path="*" element={<Harness {...next} />} />
            </Routes>
        </MemoryRouter>
    );
    const view = render(tree(props));
    return { rerender: (next: HarnessProps) => view.rerender(tree(next)) };
};

const settle = () => act(async () => {});

beforeEach(() => {
    listAssignmentsForStudent.mockReset().mockResolvedValue([assignment('copy-1', 'original-1')]);
});

afterEach(cleanup);

describe('mapTeacherDocument', () => {
    const mine = [
        { id: 'copy-1', copyOf: 'original-1' },
        { id: 'group-copy', copyOf: 'original-2' },
    ];

    it('maps the student copy to itself, an original to the copy of it, and anything else to null', () => {
        expect(mapTeacherDocument('copy-1', mine)).toBe('copy-1');
        expect(mapTeacherDocument('original-1', mine)).toBe('copy-1');
        expect(mapTeacherDocument('original-2', mine)).toBe('group-copy');
        expect(mapTeacherDocument('someone-elses-copy', mine)).toBeNull();
    });
});

describe('useFollowTeacher', () => {
    it("maps the teacher's original to the student's copy and Open it navigates there", async () => {
        renderHarness({ teacherViewing: { documentId: 'original-1', title: 'Clair de lune' } });
        await settle();

        expect(listAssignmentsForStudent).toHaveBeenCalledWith('student-1');
        expect(screen.getByRole('status')).toHaveTextContent('Ms. Clara opened Clair de lune');
        fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
        expect(screen.getByTestId('url')).toHaveTextContent(/^\/doc\/copy-1$/);
    });

    it('a call:viewing message never navigates by itself', async () => {
        const { rerender } = renderHarness({ teacherViewing: { documentId: 'original-1', title: 'Clair de lune' } });
        await settle();
        rerender({ teacherViewing: { documentId: 'copy-1', lessonPageId: 'page-1', title: 'Clair de lune' } });
        await settle();

        expect(screen.getByRole('status')).toHaveTextContent('Ms. Clara opened Clair de lune');
        expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/);
        fireEvent.click(screen.getByRole('button', { name: 'Open it' }));
        expect(screen.getByTestId('url')).toHaveTextContent(/^\/doc\/copy-1\?lessonPage=page-1$/);
    });

    it('an unmapped document shows no prompt and no strip', async () => {
        renderHarness({ teacherViewing: { documentId: 'not-mine', title: 'Secret score' } });
        await settle();

        expect(listAssignmentsForStudent).toHaveBeenCalled();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.getByTestId('strip')).toBeEmptyDOMElement();
        expect(screen.getByTestId('url')).toHaveTextContent(/^\/assignments$/);
    });

    it('shows the strip while scores differ and hides it once they match', async () => {
        const viewing = { documentId: 'original-1', title: 'Clair de lune' };
        const { rerender } = renderHarness({ teacherViewing: viewing, localDocumentId: 'other' });
        await settle();
        expect(screen.getByTestId('strip')).toHaveTextContent('Ms. Clara is on Clair de lune');

        rerender({ teacherViewing: viewing, localDocumentId: 'copy-1' });
        expect(screen.getByTestId('strip')).toBeEmptyDOMElement();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();

        rerender({ teacherViewing: { documentId: null }, localDocumentId: 'other' });
        expect(screen.getByTestId('strip')).toBeEmptyDOMElement();

        rerender({ teacherViewing: viewing, localDocumentId: 'other', running: false });
        await settle();
        expect(screen.getByTestId('strip')).toBeEmptyDOMElement();
    });

    it('dismiss hides the prompt until the teacher moves again', async () => {
        const { rerender } = renderHarness({ teacherViewing: { documentId: 'original-1', title: 'Clair de lune' } });
        await settle();
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(screen.getByTestId('strip')).toHaveTextContent('Ms. Clara is on Clair de lune');

        rerender({ teacherViewing: { documentId: 'original-1', title: 'Clair de lune' } });
        await settle();
        expect(screen.getByRole('status')).toHaveTextContent('Ms. Clara opened Clair de lune');
    });
});
