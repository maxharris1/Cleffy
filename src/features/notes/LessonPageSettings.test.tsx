import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LessonPageSettings } from '@/features/notes/LessonPageSettings';
import type { NoteRecipient } from '@/features/notes/notesService';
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

const ana = { studentUserId: 'ana', displayName: 'Ana' };

const setup = async (
    studentUserId: string | null = null,
    fields: Partial<LessonPageRow> = {},
    recipients: NoteRecipient[] = studentUserId ? [ana] : [],
) => {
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
        ...fields,
    };
    const actions = { onSave: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
    render(<LessonPageSettings page={page} recipients={recipients} {...actions} />);
    const dialog = await screen.findByRole('dialog', { name: 'Page settings' });
    return { ...actions, dialog };
};

const button = (name: string) => screen.getByRole('button', { name });
const inGroup = (group: string, name: string) =>
    within(screen.getAllByRole('group', { name: group })[0]!).getByRole('button', { name });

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

    it("shows Who can draw, Who can see it and Paper in order with Ana's copy", async () => {
        const { dialog } = await setup('ana');
        const groups = within(dialog)
            .getAllByRole('group')
            .flatMap((group) => group.getAttribute('aria-label') ?? []);
        expect(groups).toEqual(['Who can draw', 'Who can see it', 'Paper']);
        expect(inGroup('Who can draw', 'Only you')).toHaveAttribute('aria-pressed', 'true');
        expect(inGroup('Who can draw', 'You and Ana')).toHaveAttribute('aria-pressed', 'false');
        expect(inGroup('Who can see it', 'You and Ana')).toHaveAttribute('aria-pressed', 'true');
        expect(dialog).toHaveTextContent(
            'Let Ana draw when you want them to try notation or mark up an exercise. You can switch back at any time; their marks stay.',
        );
        expect(dialog).toHaveTextContent(
            'Only you hides the page from Ana right away, live lesson included. Choosing it also sets Who can draw to Only you.',
        );
    });

    it('reads Ana as your students when several students share the copy', async () => {
        const { dialog } = await setup(null, { shared: true }, [ana, { studentUserId: 'ben', displayName: 'Ben' }]);
        expect(inGroup('Who can draw', 'You and your students')).toBeInTheDocument();
        expect(inGroup('Who can see it', 'You and your students')).toBeInTheDocument();
        expect(dialog).toHaveTextContent('Let your students draw');
        expect(dialog).toHaveTextContent('hides the page from your students right away');
    });

    it('lets Ana draw with one immediate save', async () => {
        const { onSave } = await setup('ana');
        onSave.mockResolvedValue({});
        await userEvent.click(inGroup('Who can draw', 'You and Ana'));
        expect(onSave).toHaveBeenCalledWith({ student_can_draw: true });
    });

    it('Only you under Who can see it also sets drawing to Only you, and both return on a failed save', async () => {
        const { onSave } = await setup('ana', { student_can_draw: true });
        let fail!: (error: Error) => void;
        onSave.mockReturnValue(new Promise((_, reject) => (fail = reject)));
        await userEvent.click(inGroup('Who can see it', 'Only you'));
        expect(onSave).toHaveBeenCalledWith({ shared: false, student_can_draw: false });
        expect(inGroup('Who can see it', 'Only you')).toHaveAttribute('aria-pressed', 'true');
        expect(inGroup('Who can draw', 'Only you')).toHaveAttribute('aria-pressed', 'true');

        await act(async () => fail(new Error('Sharing change failed')));
        expect(toast.error).toHaveBeenCalledWith('Sharing change failed');
        expect(inGroup('Who can see it', 'You and Ana')).toHaveAttribute('aria-pressed', 'true');
        expect(inGroup('Who can draw', 'You and Ana')).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps Who can draw on Only you while the page is private, and sharing again leaves drawing off', async () => {
        const { onSave } = await setup('ana', { shared: false });
        expect(inGroup('Who can draw', 'You and Ana')).toBeDisabled();
        expect(inGroup('Who can draw', 'Only you')).toHaveAttribute('aria-pressed', 'true');
        onSave.mockResolvedValue({});
        await userEvent.click(inGroup('Who can see it', 'You and Ana'));
        expect(onSave).toHaveBeenCalledWith({ shared: true });
    });
});
