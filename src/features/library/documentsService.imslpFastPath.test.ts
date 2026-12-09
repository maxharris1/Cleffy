import { beforeEach, describe, expect, it, vi } from 'vitest';

const importImslpPdfToStorageMock = vi.hoisted(() => vi.fn());
const countPdfPagesMock = vi.hoisted(() => vi.fn());
const downloadMock = vi.hoisted(() => vi.fn());
const rpcMock = vi.hoisted(() => vi.fn(async () => ({ error: null })));

vi.mock('@/features/imslp/imslpApi', () => ({
    importImslpPdfToStorage: importImslpPdfToStorageMock,
}));

vi.mock('@/features/library/pdfMeta', () => ({
    countPdfPages: countPdfPagesMock,
}));

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        storage: {
            from: () => ({
                download: downloadMock,
            }),
        },
        rpc: rpcMock,
    }),
}));

import { ensureDocumentPageCount, importDocumentFromImslp } from '@/features/library/documentsService';
import type { DocumentRow } from '@/types/database';

const DOC: DocumentRow = {
    id: '00000000-0000-4000-8000-000000000001',
    owner_id: 'user-1',
    title: 'Nocturne Op. 9',
    storage_path: 'imslp/aa/hash.pdf',
    page_count: null,
    content_rev: 0,
    thumb_rev: null,
    archived_at: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
};

describe('IMSLP fast-path import and page count shortcut', () => {
    beforeEach(() => {
        importImslpPdfToStorageMock.mockReset();
        countPdfPagesMock.mockReset();
        downloadMock.mockReset();
        rpcMock.mockClear();
    });

    it('returns document + signedUrl immediately without blocking storage.download or countPdfPages', async () => {
        importImslpPdfToStorageMock.mockResolvedValue({
            ok: true,
            filename: 'PMLP02312-Chopin.pdf',
            storagePath: DOC.storage_path,
            byteLength: 250_000,
            document: DOC,
            signedUrl: 'https://storage.local/signed/doc.pdf',
        });

        const res = await importDocumentFromImslp(
            'PMLP02312-Chopin.pdf',
            'Nocturnes,_Op.9_(Chopin,_Frédéric)',
            'user-1',
            true,
        );

        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.document.id).toBe(DOC.id);
            expect(res.signedUrl).toBe('https://storage.local/signed/doc.pdf');
        }
        expect(downloadMock).not.toHaveBeenCalled();
        expect(countPdfPagesMock).not.toHaveBeenCalled();
    });

    it('uses knownPageCount in ensureDocumentPageCount without spawning a second pdf.js worker', async () => {
        const updated = await ensureDocumentPageCount(DOC, new ArrayBuffer(8), 14);
        expect(updated.page_count).toBe(14);
        expect(countPdfPagesMock).not.toHaveBeenCalled();
        expect(rpcMock).toHaveBeenCalledWith('set_document_page_count', {
            doc: DOC.id,
            pages: 14,
        });
    });
});
