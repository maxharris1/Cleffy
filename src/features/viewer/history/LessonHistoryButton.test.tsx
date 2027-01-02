import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalAnnotationSnapshot, SnapshotDay } from '@/features/viewer/history/snapshotTypes';
import type { AnnotationStore } from '@/sync/annotationStore';

const toast = vi.hoisted(() => ({
    success: vi.fn(),
    saved: vi.fn(),
    shared: vi.fn(),
    error: vi.fn(),
    promise: vi.fn(<T,>(promise: Promise<T>) => promise),
}));
vi.mock('@/ui/toast', async (importOriginal) => ({ ...(await importOriginal<object>()), toast }));

const listSnapshotDays = vi.fn();
const getSnapshot = vi.fn();
vi.mock('@/features/viewer/history/snapshotService', () => ({
    SNAPSHOT_PULL_LIMIT: 30,
    listSnapshotDays: (...args: unknown[]) => listSnapshotDays(...args),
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

const DAY: SnapshotDay = { id: 'snap-1', capturedOn: '2026-10-22', markCount: null };

const storeWith = (restoreFromSnapshot: () => Promise<void>) =>
    ({
        docId: 'doc-1',
        overlayMode: null,
        restoreFromSnapshot,
        setHistoryOverlay: vi.fn(),
    }) as unknown as AnnotationStore;

beforeEach(() => {
    listSnapshotDays.mockResolvedValue({ days: [DAY], complete: true });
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

    it('counts marks only for the days this device holds', async () => {
        listSnapshotDays.mockResolvedValue({
            days: [
                { ...DAY, markCount: 12 },
                { id: 'snap-0', capturedOn: '2026-10-21', markCount: null },
            ],
            complete: true,
        });
        render(<LessonHistoryButton store={storeWith(vi.fn())} canRestore />);
        await userEvent.setup().click(screen.getByRole('button', { name: 'History' }));

        expect(await screen.findAllByRole('listitem')).toHaveLength(2);
        expect(screen.getAllByText(/marks$/).map((p) => p.textContent)).toEqual(['12 marks']);
    });

    it('says when only saved days are listed, and does not claim there is no history', async () => {
        listSnapshotDays.mockResolvedValue({ days: [], complete: false });
        render(<LessonHistoryButton store={storeWith(vi.fn())} canRestore />);
        await userEvent.setup().click(screen.getByRole('button', { name: 'History' }));

        expect(await screen.findByText(/Only days saved on this device/)).toBeInTheDocument();
        expect(screen.queryByText(/No daily starting points yet/)).not.toBeInTheDocument();
    });

    it('shows that a day is opening, and says so when it cannot be loaded', async () => {
        let fail: (err: Error) => void = () => undefined;
        getSnapshot.mockReturnValue(new Promise((_, reject) => (fail = reject)));
        const store = storeWith(vi.fn());
        render(<LessonHistoryButton store={store} canRestore />);
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'History' }));
        await user.click(await screen.findByRole('button', { name: 'View' }));
        expect(screen.getByRole('button', { name: 'Opening…' })).toBeDisabled();

        fail(new Error('Could not load this day.'));

        expect(await screen.findByText('Could not load this day.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'View' })).toBeEnabled();
        expect(store.setHistoryOverlay).not.toHaveBeenCalled();
    });

    it.each(['View', 'Restore'] as const)('changes nothing if closed while %s is downloading', async (action) => {
        let arrive: (snap: LocalAnnotationSnapshot) => void = () => undefined;
        getSnapshot.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
        const restoreFromSnapshot = vi.fn(async () => undefined);
        const store = storeWith(restoreFromSnapshot);
        const { unmount } = render(<LessonHistoryButton store={store} canRestore />);
        if (action === 'Restore') {
            await restore();
        } else {
            const user = userEvent.setup();
            await user.click(screen.getByRole('button', { name: 'History' }));
            await user.click(await screen.findByRole('button', { name: 'View' }));
        }
        expect(getSnapshot).toHaveBeenCalled();

        unmount();
        arrive(SNAPSHOT);
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(store.setHistoryOverlay).not.toHaveBeenCalled();
        expect(restoreFromSnapshot).not.toHaveBeenCalled();
    });

    it('restores nothing if the confirmation is escaped while the day is downloading', async () => {
        let arrive: (snap: LocalAnnotationSnapshot) => void = () => undefined;
        getSnapshot.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
        const restoreFromSnapshot = vi.fn(async () => undefined);
        render(<LessonHistoryButton store={storeWith(restoreFromSnapshot)} canRestore />);
        await restore();

        await userEvent.setup().keyboard('{Escape}');
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
        arrive(SNAPSHOT);

        await waitFor(() => expect(screen.getByRole('button', { name: 'View' })).toBeEnabled());
        expect(restoreFromSnapshot).not.toHaveBeenCalled();
        expect(toast.success).not.toHaveBeenCalled();
    });
});
