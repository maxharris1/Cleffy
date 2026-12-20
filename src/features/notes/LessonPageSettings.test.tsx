import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LessonPageSettings } from '@/features/notes/LessonPageSettings';
import type { LessonPageRow } from '@/types/database';
import { toast } from '@/ui/toast';

vi.mock('@/ui/toast', () => ({ toast: { error: vi.fn() } }));

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 10));
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
});

const setup = async (studentUserId: string | null = null) => {
    const page: LessonPageRow = {
        id: 'page-1',
        document_id: 'doc-1',
        student_user_id: studentUserId,
        author_id: 'teacher',
        noted_on: '2026-12-15',
        position: 1,
        paper: 'blank',
        student_can_draw: false,
        shared: !!studentUserId,
        title: null,
        last_written_at: null,
        created_at: '2026-12-15T15:00:00Z',
        updated_at: '2026-12-15T15:00:00Z',
    };
    const recipients = studentUserId ? [{ studentUserId, displayName: 'Ana' }] : [];
    const actions = { onSave: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
    render(<LessonPageSettings page={page} recipients={recipients} {...actions} />);
    const dialog = await screen.findByRole('dialog', { name: 'Page settings' });
    return { ...actions, dialog };
};

const button = (name: string) => screen.getByRole('button', { name });

describe('LessonPageSettings', () => {
    it('shows the fixed lesson day and names the student copy', async () => {
        const { dialog } = await setup('ana');
        expect(dialog).toHaveTextContent("Lesson page · Tue, Dec 15 · Ana's copy");
        expect(dialog.querySelector('input[type=date]')).toBeNull();
    });

    it('keeps the solo copy on its saved paper when an immediate change fails', async () => {
        const { onSave, onClose, dialog } = await setup();
        expect(within(dialog).getByText('Lesson page · Tue, Dec 15')).toBeInTheDocument();
        expect(dialog).not.toHaveTextContent(/Who can draw|Who can see it/);
        expect(dialog).toHaveTextContent('Changing the paper keeps everything written on it.');
        let fail!: (error: Error) => void;
        onSave.mockReturnValue(new Promise((_, reject) => (fail = reject)));
        await userEvent.click(button('Staff paper'));
        expect(onSave).toHaveBeenCalledWith({ paper: 'staff' });
        expect(button('Staff paper')).toHaveAttribute('aria-pressed', 'true');
        for (const name of ['Blank', 'Staff paper', 'Delete page', 'Done']) {
            expect(button(name)).toBeDisabled();
        }
        await userEvent.keyboard('{Escape}');
        expect(onClose).not.toHaveBeenCalled();

        await act(async () => fail(new Error('Paper change failed')));
        expect(toast.error).toHaveBeenCalledWith('Paper change failed');
        expect(button('Blank')).toHaveAttribute('aria-pressed', 'true');
        await userEvent.click(button('Done'));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('keeps settings open on cancel or a failed delete', async () => {
        const { onDelete, onClose } = await setup();
        await userEvent.click(button('Delete page'));
        await userEvent.click(button('Cancel'));
        expect(onDelete).not.toHaveBeenCalled();

        onDelete.mockRejectedValue(new Error('Delete failed'));
        await userEvent.click(button('Delete page'));
        const confirm = screen.getByRole('alertdialog', { name: 'Delete this page?' });
        await userEvent.click(within(confirm).getByRole('button', { name: 'Delete page' }));
        expect(toast.error).toHaveBeenCalledWith('Delete failed');
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(button('Delete page')).toBeEnabled();
        expect(onClose).not.toHaveBeenCalled();
    });
});
