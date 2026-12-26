import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import type { AnnotationStore } from '@/sync/annotationStore';

const toast = vi.hoisted(() => ({
    success: vi.fn(),
    saved: vi.fn(),
    shared: vi.fn(),
    error: vi.fn(),
    promise: vi.fn(<T,>(promise: Promise<T>) => promise),
}));
vi.mock('@/ui/toast', async (importOriginal) => ({ ...(await importOriginal<object>()), toast }));

const listSnapshots = vi.fn();
const getSnapshot = vi.fn();
vi.mock('@/features/viewer/history/snapshotService', () => ({
    SNAPSHOT_PULL_LIMIT: 30,
    listSnapshots: (...args: unknown[]) => listSnapshots(...args),
    getSnapshot: (...args: unknown[]) => getSnapshot(...args),
}));

import { LessonHistoryButton } from '@/features/viewer/history/LessonHistoryButton';
import { OnInkContext } from '@/ui/onInk';

const SNAPSHOT: LocalAnnotationSnapshot = {
    id: 'snap-1',
    docId: 'doc-1',
    capturedOn: '2026-10-22',
    label: null,
    payload: [],
    createdAt: '2026-10-22T08:00:00Z',
    createdBy: null,
    pending: 0,
};

const storeWith = (restoreFromSnapshot: () => Promise<void>) =>
    ({
        docId: 'doc-1',
        overlayMode: null,
        restoreFromSnapshot,
        setHistoryOverlay: vi.fn(),
    }) as unknown as AnnotationStore;

beforeEach(() => {
    listSnapshots.mockResolvedValue([SNAPSHOT]);
    getSnapshot.mockResolvedValue(SNAPSHOT);
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const restore = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(
        [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Restore') as HTMLButtonElement,
    );
};

describe('LessonHistoryButton', () => {
    it('opens at the Lesson history reference width', async () => {
        render(<LessonHistoryButton store={storeWith(vi.fn(async () => undefined))} canRestore />);
        await userEvent.setup().click(screen.getByRole('button', { name: 'History' }));
        expect(await screen.findByRole('dialog', { name: 'Lesson history' })).toHaveClass('max-w-[460px]');
    });

    it('keeps View and Restore together as one unshrinking pair in each day row', async () => {
        render(<LessonHistoryButton store={storeWith(vi.fn(async () => undefined))} canRestore />);
        await userEvent.setup().click(screen.getByRole('button', { name: 'History' }));
        const pair = (await screen.findByRole('button', { name: 'View' })).parentElement as HTMLElement;

        expect(screen.getByRole('button', { name: 'Restore' }).parentElement).toBe(pair);
        expect(pair).toHaveClass('flex', 'shrink-0');
        expect(pair).not.toHaveClass('flex-wrap');
    });

    it('confirms a restore with a toast as the dialog closes', async () => {
        const restoreFromSnapshot = vi.fn(async () => undefined);
        render(<LessonHistoryButton store={storeWith(restoreFromSnapshot)} canRestore />);

        await restore();

        await waitFor(() =>
            expect(toast.success).toHaveBeenCalledWith('Marks restored', {
                description: expect.stringContaining('Undo brings back what was there.'),
            }),
        );
        expect(restoreFromSnapshot).toHaveBeenCalledWith([]);
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lesson history' })).not.toBeInTheDocument());
    });

    it('keeps a failed restore in the dialog, without a toast', async () => {
        const restoreFromSnapshot = vi.fn(async () => {
            throw new Error('Restore failed: storage full');
        });
        render(<LessonHistoryButton store={storeWith(restoreFromSnapshot)} canRestore />);

        await restore();

        expect(await screen.findByText('Restore failed: storage full')).toBeInTheDocument();
        expect(toast.success).not.toHaveBeenCalled();
    });

    it('keeps a restore the server refuses in the dialog, usable again, without a toast', async () => {
        const store = {
            ...storeWith(vi.fn()),
            docId: 'c0ffee00-0000-4000-8000-0000000000b1',
            restoreSync: null,
        } as unknown as AnnotationStore;
        const onRestore = vi.fn();
        render(<LessonHistoryButton store={store} canRestore onRestore={onRestore} />);

        await restore();

        expect(
            await screen.findByText('This score is still connecting, so nothing was restored. Try again in a moment.'),
        ).toBeInTheDocument();
        expect(toast.success).not.toHaveBeenCalled();
        expect(onRestore).not.toHaveBeenCalled();
        expect(store.restoreFromSnapshot).not.toHaveBeenCalled();
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled();
    });

    it("uses the header's 15px, weight 500 type when it sits in the ink header", () => {
        render(
            <OnInkContext.Provider value>
                <LessonHistoryButton store={storeWith(vi.fn())} canRestore />
            </OnInkContext.Provider>,
        );
        expect(screen.getByRole('button', { name: 'History' })).toHaveClass('text-[15px]!', 'font-medium!');
    });

    it('notifies the viewer to reveal the score on open/view and on confirmed restore', async () => {
        const onRevealScore = vi.fn();
        const onRestore = vi.fn();
        const store = storeWith(vi.fn(async () => undefined));
        render(<LessonHistoryButton store={store} canRestore onRevealScore={onRevealScore} onRestore={onRestore} />);

        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'History' }));
        expect(onRevealScore).toHaveBeenCalledTimes(1);

        await user.click(await screen.findByRole('button', { name: 'View' }));
        await waitFor(() => expect(store.setHistoryOverlay).toHaveBeenCalledWith([]));
        expect(onRevealScore).toHaveBeenCalledTimes(2);
        expect(onRestore).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'History' }));
        await user.click(await screen.findByRole('button', { name: 'Restore' }));
        const cancelDialog = await screen.findByRole('alertdialog');
        await user.click(
            [...cancelDialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement,
        );
        expect(onRestore).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Restore' }));
        const confirmDialog = await screen.findByRole('alertdialog');
        await user.click(
            [...confirmDialog.querySelectorAll('button')].find((b) => b.textContent === 'Restore') as HTMLButtonElement,
        );
        await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(1));
    });
});
