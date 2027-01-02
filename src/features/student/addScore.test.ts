import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AddScoreRefusal, addMyScore, prepareStudentScore } from '@/features/student/addScore';

const rpc = vi.fn();
const prepareUploadFile = vi.fn();
const uploadPdfToStorage = vi.fn();
const countPdfPages = vi.fn();

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ rpc: (...args: unknown[]) => rpc(...args) }),
}));
vi.mock('@/features/import/prepareUpload', () => ({
    prepareUploadFile: (...args: unknown[]) => prepareUploadFile(...args),
}));
vi.mock('@/lib/storageUpload', () => ({
    uploadPdfToStorage: (...args: unknown[]) => uploadPdfToStorage(...args),
}));
vi.mock('@/features/library/documentsService', () => ({
    countPdfPages: (...args: unknown[]) => countPdfPages(...args),
}));

const CREATED = { original_id: 'orig-1', copy_id: 'copy-1', storage_path: 'orig-1/original.pdf' };

const pdf = (name: string) => new File(['%PDF-1.7 bytes'], name, { type: 'application/pdf' });

const rpcAnswers = (answers: Record<string, { data?: unknown; error?: unknown }>) => {
    rpc.mockImplementation((name: string) => Promise.resolve({ data: null, error: null, ...answers[name] }));
};

const rpcNames = () => rpc.mock.calls.map(([name]) => name);

beforeEach(() => {
    rpc.mockReset();
    prepareUploadFile.mockReset();
    uploadPdfToStorage.mockReset().mockResolvedValue(undefined);
    countPdfPages.mockReset().mockResolvedValue(3);
    rpcAnswers({ student_add_score: { data: [CREATED] } });
});

describe('prepareStudentScore', () => {
    it.each([
        ['Etude.png', 'image/png'],
        ['Etude.jpg', 'image/jpeg'],
        ['Etude.webp', 'image/webp'],
        ['Etude.heic', 'image/heic'],
    ])(
        'a PNG, JPEG, WebP or HEIC is uploaded as the one-page PDF prepareUploadFile returns (%s)',
        async (name, type) => {
            const picked = new File(['image bytes'], name, { type });
            const converted = pdf('Etude.pdf');
            prepareUploadFile.mockResolvedValue({ file: converted, convertedFromImage: true });
            countPdfPages.mockResolvedValue(1);

            const prepared = await prepareStudentScore(picked);
            expect(prepareUploadFile).toHaveBeenCalledWith(picked);
            expect(prepared).toEqual({ file: converted, pages: 1, bytes: converted.size, title: 'Etude' });

            await addMyScore(prepared);
            expect(uploadPdfToStorage).toHaveBeenCalledWith(CREATED.storage_path, converted, undefined);
            expect(rpc).toHaveBeenCalledWith('student_finish_added_score', { p_original: 'orig-1', p_pages: 1 });
        },
    );

    it('a refused file calls nothing', async () => {
        prepareUploadFile.mockRejectedValue(new Error('That file is empty.'));

        await expect(prepareStudentScore(new File([], 'empty.pdf'))).rejects.toThrow('That file is empty.');
        expect(rpc).not.toHaveBeenCalled();
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('refuses a PDF pdf.js cannot read before any network call', async () => {
        prepareUploadFile.mockResolvedValue({ file: pdf('Broken.pdf'), convertedFromImage: false });
        countPdfPages.mockResolvedValue(null);

        await expect(prepareStudentScore(pdf('Broken.pdf'))).rejects.toThrow(
            'We could not read that PDF. Try another file.',
        );
        expect(rpc).not.toHaveBeenCalled();
    });
});

describe('addMyScore', () => {
    it('a PDF runs create, upload, finish in order', async () => {
        const file = pdf('Sonata.pdf');
        const onProgress = vi.fn();

        const result = await addMyScore({ file, title: 'Sonata', pages: 3 }, onProgress);

        expect(result).toEqual({ originalId: 'orig-1', copyId: 'copy-1' });
        expect(rpc).toHaveBeenNthCalledWith(1, 'student_add_score', { p_title: 'Sonata' });
        expect(uploadPdfToStorage).toHaveBeenCalledWith('orig-1/original.pdf', file, onProgress);
        expect(rpc).toHaveBeenNthCalledWith(2, 'student_finish_added_score', { p_original: 'orig-1', p_pages: 3 });
        const steps = [
            ...rpc.mock.calls.map(([name], i) => ({ step: name, at: rpc.mock.invocationCallOrder[i] })),
            { step: 'upload', at: uploadPdfToStorage.mock.invocationCallOrder[0] },
        ].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
        expect(steps.map(({ step }) => step)).toEqual(['student_add_score', 'upload', 'student_finish_added_score']);
    });

    it('a failed upload cancels the added score and rejects', async () => {
        uploadPdfToStorage.mockRejectedValue(new Error('Upload failed: network'));

        await expect(addMyScore({ file: pdf('Sonata.pdf'), title: 'Sonata', pages: 3 })).rejects.toThrow(
            'Upload failed: network',
        );
        expect(rpc).toHaveBeenCalledWith('student_cancel_added_score', { p_original: 'orig-1' });
        expect(rpcNames()).not.toContain('student_finish_added_score');
    });

    it('plan full and the 20-score cap reject with distinct refusals', async () => {
        const attempt = async (error: object) => {
            rpcAnswers({ student_add_score: { error } });
            return addMyScore({ file: pdf('Sonata.pdf'), title: 'Sonata', pages: 3 }).catch((err: unknown) => err);
        };

        const planFull = await attempt({
            code: 'P0001',
            message: 'limit_reached',
            details: '{"code":"limit_reached","metric":"cloud_scores","limit":3,"tier":"free"}',
        });
        const studentLimit = await attempt({
            code: 'P0001',
            message: 'student_add_limit_reached',
            details: '{"code":"student_add_limit_reached","limit":20}',
        });

        expect(planFull).toBeInstanceOf(AddScoreRefusal);
        expect(planFull).toMatchObject({ kind: 'plan_full' });
        expect(studentLimit).toBeInstanceOf(AddScoreRefusal);
        expect(studentLimit).toMatchObject({ kind: 'student_limit' });
        expect((planFull as Error).message).not.toBe((studentLimit as Error).message);
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('any other create error rejects with the server message', async () => {
        rpcAnswers({ student_add_score: { error: { message: 'not_a_roster_student' } } });

        const err = await addMyScore({ file: pdf('Sonata.pdf'), title: 'Sonata', pages: 3 }).catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(AddScoreRefusal);
        expect((err as Error).message).toBe('not_a_roster_student');
    });

    it('a failed finish still resolves the add and never cancels', async () => {
        rpcAnswers({
            student_add_score: { data: [CREATED] },
            student_finish_added_score: { error: { message: 'boom' } },
        });

        await expect(addMyScore({ file: pdf('Sonata.pdf'), title: 'Sonata', pages: 3 })).resolves.toEqual({
            originalId: 'orig-1',
            copyId: 'copy-1',
        });
        expect(rpcNames()).not.toContain('student_cancel_added_score');
    });
});
