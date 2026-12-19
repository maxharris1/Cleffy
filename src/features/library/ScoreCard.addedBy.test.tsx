import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScoreCard } from '@/features/library/ScoreCard';
import type { ScoreActions } from '@/features/library/scoreRow';
import type { DocumentRow } from '@/types/database';

const listRoster = vi.fn();
const from = vi.fn();

vi.mock('@/lib/supabase', () => ({ getSupabase: () => ({ from }) }));

vi.mock('@/features/roster/rosterService', async (importActual) => ({
    ...(await importActual<object>()),
    listRoster: (...args: unknown[]) => listRoster(...args),
}));

vi.mock('@/features/library/useScoreThumbnail', () => ({ useScoreThumbnail: () => null }));

const chain = (result: Promise<unknown>) => {
    const query = {
        select: () => query,
        not: () => query,
        is: () => query,
        eq: () => query,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
            result.then(resolve, reject),
    };
    return query;
};

const actions = {
    toggleFavorite: vi.fn(),
    rename: vi.fn(),
    share: vi.fn(),
    remove: vi.fn(),
    leave: vi.fn(),
} as unknown as ScoreActions;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let ownerSeq = 0;
let ownerId = '';

const docRow = (id: string, extra: Partial<DocumentRow> = {}): DocumentRow =>
    ({
        id,
        owner_id: ownerId,
        title: `Score ${id}`,
        storage_path: `${ownerId}/${id}.pdf`,
        page_count: 2,
        content_rev: 0,
        thumb_rev: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        archived_at: null,
        copy_kind: null,
        copy_of: null,
        ...extra,
    }) as DocumentRow;

const renderCard = (doc: DocumentRow, isOwner = true) =>
    render(
        <MemoryRouter>
            <ScoreCard doc={doc} stripComposer={false} isFavorite={false} isOwner={isOwner} actions={actions} />
        </MemoryRouter>,
    );

beforeEach(() => {
    ownerSeq += 1;
    ownerId = `teacher-${ownerSeq}`;
    from.mockImplementation(() =>
        chain(Promise.resolve({ data: [{ id: 'orig-1', added_by_student: 's1-user' }], error: null })),
    );
    listRoster.mockResolvedValue([{ id: 's1', student_user_id: 's1-user', display_name: 'Ana Reyes' }]);
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe('ScoreCard From {first name} badge', () => {
    it('an original a student added shows From {first name}; others show no badge', async () => {
        renderCard(docRow('orig-1'));
        renderCard(docRow('own-upload'));
        renderCard(docRow('copy-1', { copy_kind: 'student', copy_of: 'orig-1' }));
        const [badge, ...others] = await screen.findAllByText('From Ana');
        expect(others).toHaveLength(0);
        expect(badge?.closest('.library-card')?.textContent).toContain('Score orig-1');
        cleanup();

        from.mockClear();
        ownerId = 'someone-else';
        renderCard(docRow('orig-1'), false);
        await settle();
        expect(screen.queryByText(/^From /)).toBeNull();
        expect(from).not.toHaveBeenCalled();
    });

    it('reads once per teacher, and again for a score created after that read', async () => {
        renderCard(docRow('orig-1'));
        renderCard(docRow('own-upload'));
        await screen.findByText('From Ana');
        expect(from).toHaveBeenCalledTimes(1);

        from.mockImplementation(() =>
            chain(
                Promise.resolve({
                    data: [
                        { id: 'orig-1', added_by_student: 's1-user' },
                        { id: 'orig-2', added_by_student: 's1-user' },
                    ],
                    error: null,
                }),
            ),
        );
        renderCard(docRow('orig-2', { created_at: new Date(Date.now() + 60_000).toISOString() }));
        await waitFor(() => expect(screen.getAllByText('From Ana')).toHaveLength(2));
        expect(from).toHaveBeenCalledTimes(2);
    });

    it('a failed read shows no badge and does not throw', async () => {
        from.mockImplementation(() => chain(Promise.reject(new Error('offline'))));
        renderCard(docRow('orig-1'));
        await settle();
        expect(from).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(/^From /)).toBeNull();
        expect(listRoster).not.toHaveBeenCalled();
    });

    it('a remount after a failed read reads again and shows the badge', async () => {
        from.mockImplementation(() => chain(Promise.reject(new Error('offline'))));
        renderCard(docRow('orig-1'));
        await settle();
        expect(screen.queryByText(/^From /)).toBeNull();
        cleanup();

        from.mockImplementation(() =>
            chain(Promise.resolve({ data: [{ id: 'orig-1', added_by_student: 's1-user' }], error: null })),
        );
        renderCard(docRow('orig-1'));
        await waitFor(() => screen.getByText('From Ana'));
        expect(from).toHaveBeenCalledTimes(2);
    });

    it('a card that stays mounted after a failed read reads again on reconnect', async () => {
        from.mockImplementation(() => chain(Promise.reject(new Error('offline'))));
        const doc = docRow('orig-1');
        const { rerender } = renderCard(doc);
        await settle();
        expect(screen.queryByText(/^From /)).toBeNull();

        from.mockImplementation(() =>
            chain(Promise.resolve({ data: [{ id: 'orig-1', added_by_student: 's1-user' }], error: null })),
        );
        rerender(
            <MemoryRouter>
                <ScoreCard doc={{ ...doc }} stripComposer={false} isFavorite={false} isOwner actions={actions} />
            </MemoryRouter>,
        );
        await settle();
        expect(from).toHaveBeenCalledTimes(1);

        window.dispatchEvent(new Event('online'));
        await waitFor(() => screen.getByText('From Ana'));
        expect(from).toHaveBeenCalledTimes(2);
    });

    it('a card whose read succeeded does not read again on reconnect', async () => {
        renderCard(docRow('orig-1'));
        await screen.findByText('From Ana');
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(from).toHaveBeenCalledTimes(1);
        expect(screen.getByText('From Ana')).toBeTruthy();
    });
});
