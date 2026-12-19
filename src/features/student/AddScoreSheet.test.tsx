import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { UPLOAD_ACCEPT } from '@/features/import/prepareUpload';
import { AddScoreSheet } from '@/features/student/AddScoreSheet';
import { AddScoreRefusal } from '@/features/student/addScore';
import type * as AddScoreModule from '@/features/student/addScore';
import type * as PrepareUploadModule from '@/features/import/prepareUpload';
import { dialogPanelModule } from '@/ui/lazyPrimitives';

const prepareUploadFile = vi.fn();
const countPdfPages = vi.fn();
const addMyScore = vi.fn();

vi.mock('@/features/import/prepareUpload', async (importActual) => ({
    ...(await importActual<typeof PrepareUploadModule>()),
    prepareUploadFile: (...args: unknown[]) => prepareUploadFile(...args),
}));
vi.mock('@/features/library/documentsService', () => ({
    countPdfPages: (...args: unknown[]) => countPdfPages(...args),
}));
vi.mock('@/features/student/addScore', async (importActual) => ({
    ...(await importActual<typeof AddScoreModule>()),
    addMyScore: (...args: unknown[]) => addMyScore(...args),
}));

beforeAll(() => dialogPanelModule.load());

const photo = new File(['image bytes'], 'Etude.png', { type: 'image/png' });
const converted = new File(['%PDF-1.7 bytes'], 'Etude.pdf', { type: 'application/pdf' });

const onAdded = vi.fn();

beforeEach(() => {
    prepareUploadFile.mockReset().mockResolvedValue({ file: converted, convertedFromImage: true });
    countPdfPages.mockReset().mockResolvedValue(1);
    addMyScore.mockReset().mockResolvedValue({ originalId: 'orig-1', copyId: 'copy-1' });
    onAdded.mockReset();
});

afterEach(() => {
    cleanup();
});

const renderSheet = async () => {
    render(<AddScoreSheet onClose={() => {}} onAdded={onAdded} />);
    await screen.findByRole('dialog', { name: 'Add a score' });
};

const fileInput = () => screen.getByLabelText('Choose a PDF or photo', { selector: 'input' });

const addButton = () => screen.getByRole('button', { name: 'Add to my pieces' });

const pickPhoto = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.upload(fileInput(), photo);
    await screen.findByText('Etude.pdf');
};

describe('AddScoreSheet', () => {
    it('the file input accepts UPLOAD_ACCEPT', async () => {
        await renderSheet();
        expect(fileInput()).toHaveAttribute('accept', UPLOAD_ACCEPT);
        expect(addButton()).toBeDisabled();
    });

    it('a picked photo is prepared and added', async () => {
        const user = userEvent.setup();
        await renderSheet();
        await pickPhoto(user);

        expect(prepareUploadFile).toHaveBeenCalledWith(photo);
        expect(screen.getByText(/^1 page ·/)).toBeInTheDocument();
        expect(screen.getByLabelText('Title')).toHaveValue('Etude');

        await user.click(addButton());
        expect(addMyScore).toHaveBeenCalledWith({ file: converted, title: 'Etude', pages: 1 }, expect.any(Function));
        expect(onAdded).toHaveBeenCalledTimes(1);
        expect(onAdded).toHaveBeenCalledWith('copy-1');
    });

    it('a failed upload shows its error and adds nothing', async () => {
        const user = userEvent.setup();
        addMyScore.mockRejectedValue(new Error('Upload failed: network down'));
        await renderSheet();
        await pickPhoto(user);

        await user.click(addButton());
        expect(await screen.findByText('Upload failed: network down')).toBeInTheDocument();
        expect(onAdded).not.toHaveBeenCalled();
        expect(addButton()).toBeEnabled();
    });

    it('plan full shows the teacher-plan message', async () => {
        const user = userEvent.setup();
        addMyScore.mockRejectedValue(new AddScoreRefusal('plan_full'));
        await renderSheet();
        await pickPhoto(user);

        await user.click(addButton());
        expect(await screen.findByText(/^Your teacher's plan has no room for another score/)).toBeInTheDocument();
        expect(onAdded).not.toHaveBeenCalled();
    });

    it('the 21st score shows the 20-score message', async () => {
        const user = userEvent.setup();
        addMyScore.mockRejectedValue(new AddScoreRefusal('student_limit'));
        await renderSheet();
        await pickPhoto(user);

        await user.click(addButton());
        expect(await screen.findByText(/^You have added 20 scores, the most you can add/)).toBeInTheDocument();
        expect(onAdded).not.toHaveBeenCalled();
    });

    it('a refused file shows its message and adds nothing', async () => {
        const user = userEvent.setup();
        prepareUploadFile.mockRejectedValue(new Error('That file is 60.0 MB — the limit is 50 MB.'));
        await renderSheet();

        await user.upload(fileInput(), new File(['%PDF-1.7'], 'Huge.pdf', { type: 'application/pdf' }));
        expect(await screen.findByText('That file is 60.0 MB — the limit is 50 MB.')).toBeInTheDocument();
        expect(addMyScore).not.toHaveBeenCalled();
        expect(addButton()).toBeDisabled();
    });
});
