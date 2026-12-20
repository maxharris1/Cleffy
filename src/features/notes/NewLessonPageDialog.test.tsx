import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLessonPage } from '@/features/notes/lessonPagesService';
import { NewLessonPageDialog } from '@/features/notes/NewLessonPageDialog';
import type { NoteRecipient } from '@/features/notes/notesService';
import type { LessonPageRow } from '@/types/database';

vi.mock('@/features/notes/lessonPagesService', () => ({ createLessonPage: vi.fn() }));

const ANA: NoteRecipient = { studentUserId: 'ana-user', displayName: 'Ana' };

const savedPage = (fields: Partial<LessonPageRow> = {}): LessonPageRow => ({
    id: 'page-1',
    document_id: 'doc-1',
    student_user_id: null,
    author_id: 'owner-1',
    noted_on: '2026-12-15',
    position: 1,
    paper: 'blank',
    student_can_draw: false,
    shared: false,
    title: null,
    last_written_at: null,
    created_at: '2026-12-15T15:00:00Z',
    updated_at: '2026-12-15T15:00:00Z',
    ...fields,
});

const Location = () => {
    const location = useLocation();
    return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

const Host = ({ recipients, onClose }: { recipients: NoteRecipient[]; onClose: () => void }) => {
    const [open, setOpen] = useState(true);
    return open ? (
        <NewLessonPageDialog
            documentId="doc-1"
            scoreTitle="Minuet in G"
            recipients={recipients}
            onClose={() => {
                onClose();
                setOpen(false);
            }}
        />
    ) : null;
};

const renderDialog = (recipients: NoteRecipient[], onClose = vi.fn()) => {
    render(
        <MemoryRouter initialEntries={['/doc/doc-1']}>
            <Host recipients={recipients} onClose={onClose} />
            <Location />
        </MemoryRouter>,
    );
    return { onClose };
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 10, 0));
    vi.mocked(createLessonPage).mockReset();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe('NewLessonPageDialog, solo copy', () => {
    it('asks only for paper and an optional name, then opens the new page in the viewer', async () => {
        vi.mocked(createLessonPage).mockResolvedValue(savedPage({ id: 'page-9', paper: 'staff', title: 'Scales' }));
        renderDialog([]);

        const dialog = await screen.findByRole('dialog', { name: 'New page' });
        expect(dialog).toHaveTextContent('Saved with your copy of Minuet in G');
        expect(screen.getByRole('radio', { name: 'Blank' })).toBeChecked();
        expect(screen.getByLabelText('Name (optional)')).toHaveAttribute('placeholder', 'Practice page, Tue Dec 15');
        expect(screen.queryByLabelText('Who can draw')).toBeNull();
        expect(screen.queryByLabelText('Who can see it')).toBeNull();
        expect(screen.queryByLabelText('Lesson day')).toBeNull();

        const user = userEvent.setup();
        await user.click(screen.getByRole('radio', { name: 'Staff paper' }));
        await user.type(screen.getByLabelText('Name (optional)'), '  Scales ');
        await user.click(screen.getByRole('button', { name: 'Create page' }));

        expect(createLessonPage).toHaveBeenCalledWith({
            documentId: 'doc-1',
            studentUserId: null,
            paper: 'staff',
            studentCanDraw: false,
            shared: false,
            title: 'Scales',
            notedOn: '2026-12-15',
        });
        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/doc/doc-1?lessonPage=page-9'));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('saves an empty name as no title', async () => {
        vi.mocked(createLessonPage).mockResolvedValue(savedPage());
        renderDialog([]);

        await userEvent.setup().click(await screen.findByRole('button', { name: 'Create page' }));

        expect(createLessonPage).toHaveBeenCalledWith(expect.objectContaining({ title: null, paper: 'blank' }));
    });
});

describe('NewLessonPageDialog, copy with a student', () => {
    it('opens on Blank, Only you drawing, You and Ana seeing, today as the lesson day and no name field', async () => {
        renderDialog([ANA]);

        const dialog = await screen.findByRole('dialog', { name: 'New lesson page' });
        expect(dialog).toHaveTextContent("For Ana's copy of Minuet in G");
        expect(screen.getByRole('radio', { name: 'Blank' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Staff paper' })).not.toBeChecked();
        expect(screen.getByLabelText('Who can draw')).toHaveDisplayValue('Only you');
        expect(screen.getByLabelText('Who can see it')).toHaveDisplayValue('You and Ana');
        expect(screen.getByLabelText('Lesson day')).toHaveValue('Today, Tue Dec 15');
        expect(screen.getByLabelText('Lesson day')).toHaveAttribute('readonly');
        expect(screen.queryByLabelText('Name (optional)')).toBeNull();
    });

    it('Cancel closes without creating a page', async () => {
        const { onClose } = renderDialog([ANA]);

        await userEvent.setup().click(await screen.findByRole('button', { name: 'Cancel' }));

        expect(onClose).toHaveBeenCalledOnce();
        expect(createLessonPage).not.toHaveBeenCalled();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('Create page saves the chosen settings for the student and opens the page', async () => {
        vi.mocked(createLessonPage).mockResolvedValue(savedPage({ id: 'page-2', student_user_id: 'ana-user' }));
        renderDialog([ANA]);
        const user = userEvent.setup();

        await user.click(await screen.findByRole('radio', { name: 'Staff paper' }));
        await user.selectOptions(screen.getByLabelText('Who can draw'), 'You and Ana');
        await user.click(screen.getByRole('button', { name: 'Create page' }));

        expect(createLessonPage).toHaveBeenCalledOnce();
        expect(createLessonPage).toHaveBeenCalledWith({
            documentId: 'doc-1',
            studentUserId: 'ana-user',
            paper: 'staff',
            studentCanDraw: true,
            shared: true,
            title: null,
            notedOn: '2026-12-15',
        });
        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/doc/doc-1?lessonPage=page-2'));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('choosing Only you under Who can see it forces Only you under Who can draw', async () => {
        vi.mocked(createLessonPage).mockResolvedValue(savedPage());
        renderDialog([ANA]);
        const user = userEvent.setup();
        const draw = await screen.findByLabelText('Who can draw');

        await user.selectOptions(draw, 'You and Ana');
        await user.selectOptions(screen.getByLabelText('Who can see it'), 'Only you');

        expect(draw).toHaveDisplayValue('Only you');
        expect(within(draw).getByRole('option', { name: 'You and Ana' })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: 'Create page' }));
        expect(createLessonPage).toHaveBeenCalledWith(
            expect.objectContaining({ studentCanDraw: false, shared: false }),
        );
    });

    it('disables Create page while saving and keeps the dialog open with the error', async () => {
        let fail: (error: Error) => void = () => {};
        vi.mocked(createLessonPage).mockReturnValue(
            new Promise((_, reject) => {
                fail = reject;
            }),
        );
        const { onClose } = renderDialog([ANA]);
        const create = await screen.findByRole('button', { name: 'Create page' });

        await userEvent.setup().click(create);
        expect(create).toBeDisabled();

        fail(new Error('Could not add that page: offline'));
        expect(await screen.findByText('Could not add that page: offline')).toBeInTheDocument();
        expect(create).toBeEnabled();
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByTestId('location')).toHaveTextContent('/doc/doc-1');
        expect(screen.getByTestId('location')).not.toHaveTextContent('lessonPage');
    });
});
