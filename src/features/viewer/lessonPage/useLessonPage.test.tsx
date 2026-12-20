import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listNoteRecipients } from '@/features/notes/notesService';
import { useLessonPage } from '@/features/viewer/lessonPage/useLessonPage';
import type { LessonPageRow } from '@/types/database';

const listLessonPages = vi.fn();

vi.mock('@/features/notes/lessonPagesService', () => ({
    listLessonPages: (...args: unknown[]) => listLessonPages(...args),
    createLessonPage: vi.fn(),
}));

vi.mock('@/features/notes/notesService', () => ({
    listNoteRecipients: vi.fn().mockResolvedValue([]),
}));

const row = (id: string): LessonPageRow => ({
    id,
    document_id: 'doc-1',
    student_user_id: null,
    author_id: 'teacher-1',
    noted_on: '2026-12-19',
    position: 1,
    paper: 'blank',
    student_can_draw: false,
    shared: false,
    title: null,
    last_written_at: null,
    created_at: '2026-12-19T09:00:00Z',
    updated_at: '2026-12-19T09:00:00Z',
});

beforeEach(() => {
    listLessonPages.mockReset();
    vi.mocked(listNoteRecipients).mockClear();
});

describe('useLessonPage', () => {
    it('skips teacher recipients for students on initial load and refetch', async () => {
        const page = { ...row('a'), shared: true, student_user_id: 'ana' };
        listLessonPages.mockResolvedValueOnce([]).mockResolvedValue([page]);
        const { result } = renderHook(() => useLessonPage('doc-1', 'a', 'viewer'));
        await waitFor(() => expect(result.current).toMatchObject({ status: 'ready', page, recipients: [] }));
        expect(listNoteRecipients).not.toHaveBeenCalled();
    });

    it('drops the owner’s cached private page when switching to a student role', async () => {
        listLessonPages.mockResolvedValueOnce([row('a')]).mockResolvedValue([]);
        const { result, rerender } = renderHook((owner) => useLessonPage('doc-1', 'a', owner ? 'owner' : 'viewer'), {
            initialProps: true,
        });
        await waitFor(() => expect(result.current.status).toBe('ready'));
        rerender(false);
        expect(result.current.status).toBe('loading');
        await waitFor(() => expect(result.current.status).toBe('error'));
        expect(listNoteRecipients).toHaveBeenCalledTimes(1);
    });

    it('opens a page saved after the open page loaded', async () => {
        listLessonPages.mockResolvedValueOnce([row('a')]).mockResolvedValue([row('a'), row('b')]);
        const { result, rerender } = renderHook(({ id }) => useLessonPage('doc-1', id), { initialProps: { id: 'a' } });
        await waitFor(() => expect(result.current.status).toBe('ready'));

        rerender({ id: 'b' });

        await waitFor(() => expect(result.current).toMatchObject({ status: 'ready', page: { id: 'b' } }));
    });

    it('still reports a page that is gone after asking again', async () => {
        listLessonPages.mockResolvedValue([row('a')]);
        const { result, rerender } = renderHook(({ id }) => useLessonPage('doc-1', id), { initialProps: { id: 'a' } });
        await waitFor(() => expect(result.current.status).toBe('ready'));

        rerender({ id: 'gone' });

        await waitFor(() =>
            expect(result.current).toEqual({ status: 'error', message: 'This lesson page is no longer here.' }),
        );
        expect(listLessonPages).toHaveBeenCalledTimes(2);
    });
});
