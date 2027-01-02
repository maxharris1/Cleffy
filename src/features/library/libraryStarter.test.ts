// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEMO_PDF_URL } from '@/features/demo/demoScore';
import {
    applyLibraryStarter,
    ensureLibraryStarter,
    LIBRARY_STARTER_PDF_URL,
    resetLibraryStarterForTests,
} from '@/features/library/libraryStarter';
import type { DocumentRow } from '@/types/database';

const rpc = vi.fn();
const remove = vi.fn();

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        rpc: (...args: unknown[]) => rpc(...args),
        from: () => ({
            delete: () => ({
                eq: (...args: unknown[]) => remove(...args),
            }),
        }),
    }),
}));

const uploadPdfToStorage = vi.fn();
vi.mock('@/lib/storageUpload', () => ({
    uploadPdfToStorage: (...args: unknown[]) => uploadPdfToStorage(...args),
}));

const countPdfPages = vi.fn();
vi.mock('@/features/library/documentsService', () => ({
    countPdfPages: (...args: unknown[]) => countPdfPages(...args),
}));

const putCachedPdf = vi.fn();
vi.mock('@/sync/pdfCache', () => ({
    putCachedPdf: (...args: unknown[]) => putCachedPdf(...args),
}));

const getThumbnail = vi.fn();
vi.mock('@/features/library/thumbnailService', () => ({
    getThumbnail: (...args: unknown[]) => getThumbnail(...args),
}));

const starter: DocumentRow = {
    id: '11111111-1111-4111-8111-111111111111',
    owner_id: 'teacher-1',
    title: 'Für Elise (Beethoven, Ludwig van)',
    storage_path: '11111111-1111-4111-8111-111111111111/original.pdf',
    page_count: null,
    content_rev: 0,
    thumb_rev: null,
    created_at: '2026-12-13T00:00:00.000Z',
    updated_at: '2026-12-13T00:00:00.000Z',
    archived_at: null,
    copy_kind: null,
};

const owned: DocumentRow = { ...starter, id: 'owned-1', title: 'Minuet in G', storage_path: 'owned-1/original.pdf' };

const claimSeed = () => ({ data: { action: 'seed' as const, document: starter }, error: null });
const claimNoop = () => ({ data: { action: 'noop' as const }, error: null });

const pdfResponse = () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { status: 200 });

afterEach(() => {
    vi.unstubAllGlobals();
});

beforeEach(() => {
    vi.clearAllMocks();
    resetLibraryStarterForTests();
    remove.mockResolvedValue({ error: null });
    countPdfPages.mockResolvedValue(3);
    putCachedPdf.mockResolvedValue(true);
    getThumbnail.mockResolvedValue(null);
    uploadPdfToStorage.mockResolvedValue(undefined);
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => pdfResponse()),
    );
    rpc.mockImplementation(async (fn: string) => {
        if (fn === 'claim_library_starter') {
            return claimSeed();
        }
        if (fn === 'set_document_page_count') {
            return { data: null, error: null };
        }
        if (fn === 'finish_library_starter') {
            return { data: true, error: null };
        }
        throw new Error(`unexpected rpc ${fn}`);
    });
});

describe('library starter', () => {
    it('uploads the bundled public-domain demo score', () => {
        expect(LIBRARY_STARTER_PDF_URL).toBe(DEMO_PDF_URL);
        expect(LIBRARY_STARTER_PDF_URL).toBe('/demo/fur-elise.pdf');
    });

    it('creates one owned score for an empty library and remembers the page count', async () => {
        const doc = await ensureLibraryStarter('teacher-1');

        expect(doc).toMatchObject({ id: starter.id, title: starter.title, page_count: 3 });
        expect(fetch).toHaveBeenCalledWith(LIBRARY_STARTER_PDF_URL);
        expect(uploadPdfToStorage).toHaveBeenCalledWith(starter.storage_path, expect.any(Blob));
        expect(rpc).toHaveBeenCalledWith('finish_library_starter', { p_document_id: starter.id });
        expect(rpc).toHaveBeenCalledWith('set_document_page_count', { doc: starter.id, pages: 3 });
        expect(putCachedPdf).toHaveBeenCalledWith(expect.objectContaining({ docId: starter.id, userId: 'teacher-1' }));
        expect(remove).not.toHaveBeenCalled();

        rpc.mockClear();
        await expect(ensureLibraryStarter('teacher-1')).resolves.toBeNull();
        expect(rpc).not.toHaveBeenCalled();
    });

    it('does not upload when the account has already been decided', async () => {
        rpc.mockResolvedValue(claimNoop());

        await expect(ensureLibraryStarter('teacher-1')).resolves.toBeNull();
        expect(fetch).not.toHaveBeenCalled();
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('tries again later when the migration is not applied yet', async () => {
        rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'missing' } });

        await expect(ensureLibraryStarter('teacher-1')).resolves.toBeNull();
        await expect(ensureLibraryStarter('teacher-1')).resolves.toBeNull();
        expect(rpc).toHaveBeenCalledTimes(2);
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('drops the row when the upload fails, and does not record the grant', async () => {
        uploadPdfToStorage.mockRejectedValue(new Error('disk full'));

        await expect(ensureLibraryStarter('teacher-1')).rejects.toThrow('disk full');
        expect(remove).toHaveBeenCalledWith('id', starter.id);
        expect(rpc).not.toHaveBeenCalledWith('finish_library_starter', expect.anything());
    });

    it('keeps the uploaded score when recording the grant fails', async () => {
        rpc.mockImplementation(async (fn: string) => {
            if (fn === 'claim_library_starter') {
                return claimSeed();
            }
            if (fn === 'set_document_page_count') {
                return { data: null, error: null };
            }
            if (fn === 'finish_library_starter') {
                return { data: null, error: { code: '500', message: 'offline' } };
            }
            throw new Error(fn);
        });

        await expect(ensureLibraryStarter('teacher-1')).rejects.toThrow('Could not keep the starter score');
        expect(remove).not.toHaveBeenCalled();
    });

    it('shows the seeded score in place of an empty library', async () => {
        await expect(applyLibraryStarter('teacher-1', [], false)).resolves.toEqual([{ ...starter, page_count: 3 }]);
    });

    it('leaves an empty library empty when the upload fails', async () => {
        uploadPdfToStorage.mockRejectedValue(new Error('disk full'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(applyLibraryStarter('teacher-1', [], false)).resolves.toEqual([]);
        } finally {
            warn.mockRestore();
        }
    });

    it('records the decision in the background when the library already has scores', async () => {
        rpc.mockResolvedValue(claimNoop());
        const existing = [owned];

        await expect(applyLibraryStarter('teacher-1', existing, false)).resolves.toBe(existing);
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('claim_library_starter'));
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('does not decide from a partial page', async () => {
        await expect(applyLibraryStarter('teacher-1', [], true)).resolves.toEqual([]);
        expect(rpc).not.toHaveBeenCalled();
    });

    it('keeps each account’s decision separate', async () => {
        rpc.mockResolvedValue(claimNoop());
        await ensureLibraryStarter('teacher-1');
        rpc.mockClear();

        await ensureLibraryStarter('teacher-2');
        expect(rpc).toHaveBeenCalledWith('claim_library_starter');
    });
});
