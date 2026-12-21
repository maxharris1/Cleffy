import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listNoteRecipients } from '@/features/notes/notesService';
import { useLessonPage } from '@/features/viewer/lessonPage/useLessonPage';
import type { LessonPageRow } from '@/types/database';

const listLessonPages = vi.fn();
const updateLessonPage = vi.fn();
const deleteLessonPage = vi.fn();

vi.mock('@/features/notes/lessonPagesService', () => ({
    listLessonPages: (...args: unknown[]) => listLessonPages(...args),
    createLessonPage: vi.fn(),
    updateLessonPage: (...args: unknown[]) => updateLessonPage(...args),
    deleteLessonPage: (...args: unknown[]) => deleteLessonPage(...args),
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
    updateLessonPage.mockReset();
    deleteLessonPage.mockReset();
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
        await waitFor(() => expect(result.current.status).toBe('unavailable'));
        expect(listNoteRecipients).toHaveBeenCalledTimes(1);
    });

    it.each([
        { reason: 'missing', rows: [] },
        { reason: 'private', rows: [{ ...row('a'), student_user_id: 'ana' }] },
        { reason: 'solo', rows: [{ ...row('a'), shared: true }] },
        { reason: 'reassigned', rows: [{ ...row('a'), shared: true, student_user_id: 'leo' }] },
    ])('keeps the page through a failed refresh until confirmed $reason', async ({ rows }) => {
        const page = { ...row('a'), shared: true, student_user_id: 'ana' };
        listLessonPages
            .mockResolvedValueOnce([page])
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValue(rows);
        const { result, rerender } = renderHook(
            (refreshKey) => useLessonPage('doc-1', 'a', 'viewer', { authorId: 'ana', refreshKey }),
            { initialProps: 0 },
        );
        await waitFor(() => expect(result.current.status).toBe('ready'));
        rerender(1);
        expect(result.current.status).toBe('ready');
        await waitFor(() => expect(listLessonPages).toHaveBeenCalledTimes(2));
        expect(result.current.status).toBe('ready');
        rerender(2);
        expect(result.current.status).toBe('ready');
        await waitFor(() => expect(result.current.status).toBe('unavailable'));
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

    it('updatePage saves through updateLessonPage, returns the updated row, and replaces it in state', async () => {
        const initial = { ...row('a'), shared: true, student_can_draw: true, student_user_id: 'ana' };
        const other = { ...row('b'), position: 2 };
        listLessonPages.mockResolvedValue([initial, other]);
        const withStaff: LessonPageRow = { ...initial, paper: 'staff' };
        const madePrivate: LessonPageRow = { ...withStaff, shared: false, student_can_draw: false };
        updateLessonPage.mockResolvedValueOnce(withStaff).mockResolvedValueOnce(madePrivate);

        const { result } = renderHook(() => useLessonPage('doc-1', 'a'));
        await waitFor(() => expect(result.current.status).toBe('ready'));

        let saved: LessonPageRow | undefined;
        await act(async () => {
            if (result.current.status !== 'ready') throw new Error('expected ready');
            saved = await result.current.updatePage({ paper: 'staff' });
        });
        expect(updateLessonPage).toHaveBeenCalledWith('a', { paper: 'staff' });
        expect(saved).toEqual(withStaff);
        expect(saved?.id).toBe('a');
        expect(saved?.paper).toBe('staff');
        expect(result.current).toMatchObject({ status: 'ready', page: withStaff, dayPages: [withStaff, other] });

        await act(async () => {
            if (result.current.status !== 'ready') throw new Error('expected ready');
            await result.current.updatePage({ shared: false, student_can_draw: false });
        });
        expect(updateLessonPage).toHaveBeenLastCalledWith('a', { shared: false, student_can_draw: false });
        expect(result.current).toMatchObject({ status: 'ready', page: madePrivate, dayPages: [madePrivate, other] });
    });

    it('updatePage leaves state untouched when updateLessonPage rejects', async () => {
        const initial = row('a');
        listLessonPages.mockResolvedValue([initial]);
        updateLessonPage.mockRejectedValueOnce(new Error('save failed'));

        const { result } = renderHook(() => useLessonPage('doc-1', 'a'));
        await waitFor(() => expect(result.current.status).toBe('ready'));

        await expect(
            act(async () => {
                if (result.current.status !== 'ready') throw new Error('expected ready');
                await result.current.updatePage({ paper: 'staff' });
            }),
        ).rejects.toThrow('save failed');
        expect(result.current).toMatchObject({ status: 'ready', page: initial });
    });

    it('deletePage calls deleteLessonPage and drops the row without refetching', async () => {
        const initial = row('a');
        listLessonPages.mockResolvedValue([initial]);
        deleteLessonPage.mockResolvedValueOnce(undefined);

        const { result } = renderHook(() => useLessonPage('doc-1', 'a'));
        await waitFor(() => expect(result.current.status).toBe('ready'));

        await act(async () => {
            if (result.current.status !== 'ready') throw new Error('expected ready');
            await result.current.deletePage();
        });
        expect(deleteLessonPage).toHaveBeenCalledWith('a');
        expect(result.current).toEqual({ status: 'error', message: 'This lesson page is no longer here.' });
        expect(listLessonPages).toHaveBeenCalledTimes(1);
    });

    it('deletePage keeps the row when deleteLessonPage rejects', async () => {
        const initial = row('a');
        listLessonPages.mockResolvedValue([initial]);
        deleteLessonPage.mockRejectedValueOnce(new Error('delete failed'));

        const { result } = renderHook(() => useLessonPage('doc-1', 'a'));
        await waitFor(() => expect(result.current.status).toBe('ready'));

        await expect(
            act(async () => {
                if (result.current.status !== 'ready') throw new Error('expected ready');
                await result.current.deletePage();
            }),
        ).rejects.toThrow('delete failed');
        expect(result.current).toMatchObject({ status: 'ready', page: initial });
        expect(listLessonPages).toHaveBeenCalledTimes(1);
    });
});
