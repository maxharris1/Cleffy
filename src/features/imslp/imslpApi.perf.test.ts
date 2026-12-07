import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: vi.fn(async () => ({
                data: { session: { access_token: 'tok-123' } },
                error: null,
            })),
        },
        functions: { invoke: invokeMock },
    }),
    requireSupabaseConfig: () => ({ url: 'https://proj.supabase.co', anonKey: 'anon-key' }),
}));

import {
    clearImslpWorkCache,
    fetchImslpWork,
    importImslpPdfToStorage,
    prefetchImslpWork,
} from '@/features/imslp/imslpApi';

const WORK_RESPONSE = {
    title: 'Nocturnes,_Op.9_(Chopin,_Frédéric)',
    workUrl: 'https://imslp.org/wiki/Nocturnes,_Op.9_(Chopin,_Fr%C3%A9d%C3%A9ric)',
    editions: [
        {
            filename: 'PMLP02312-Chopin.pdf',
            description: 'Complete Score',
            publisher: 'Breitkopf',
            year: '1880',
            editor: null,
            arranger: null,
            size: 120_000,
            pages: 12,
            license: 'Public Domain',
            licenseStatus: 'pd' as const,
            downloadable: true,
        },
    ],
};

describe('imslpApi work cache, prefetch, and import handoff', () => {
    beforeEach(() => {
        clearImslpWorkCache();
        invokeMock.mockReset();
    });

    afterEach(() => {
        clearImslpWorkCache();
        vi.unstubAllGlobals();
    });

    it('serves repeated fetchImslpWork calls from the 5-minute LRU cache', async () => {
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });

        const first = await fetchImslpWork(WORK_RESPONSE.title);
        const second = await fetchImslpWork(WORK_RESPONSE.title);

        expect(first.title).toBe(WORK_RESPONSE.title);
        expect(second).toEqual(first);
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent in-flight fetches and hover prefetches for the same work', async () => {
        let resolveInvoke!: (res: { data: typeof WORK_RESPONSE; error: null }) => void;
        invokeMock.mockImplementation(
            () =>
                new Promise<{ data: typeof WORK_RESPONSE; error: null }>((resolve) => {
                    resolveInvoke = resolve;
                }),
        );

        prefetchImslpWork(WORK_RESPONSE.title);
        const p1 = fetchImslpWork(WORK_RESPONSE.title);
        const p2 = fetchImslpWork(WORK_RESPONSE.title);

        expect(invokeMock).toHaveBeenCalledTimes(1);
        resolveInvoke({ data: WORK_RESPONSE, error: null });

        const [w1, w2] = await Promise.all([p1, p2]);
        expect(w1.title).toBe(WORK_RESPONSE.title);
        expect(w2.title).toBe(WORK_RESPONSE.title);
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it('passes through document and signedUrl from imslp-download on 200 OK', async () => {
        const docRow = {
            id: 'doc-imslp-1',
            owner_id: 'u-1',
            title: 'Nocturne',
            composer: 'Chopin',
            storage_path: 'imslp/aa/hash.pdf',
            page_count: null,
            file_size_bytes: 120_000,
            source_document_id: null,
            archived_at: null,
            created_at: '2026-12-07T00:00:00Z',
            updated_at: '2026-12-07T00:00:00Z',
        };
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({
                            ok: true,
                            filename: 'PMLP02312-Chopin.pdf',
                            byteLength: 120_000,
                            storagePath: docRow.storage_path,
                            document: docRow,
                            signedUrl: 'http://kong:8000/storage/v1/object/sign/scores/imslp.pdf?token=abc',
                        }),
                        { status: 200 },
                    ),
            ),
        );

        const result = await importImslpPdfToStorage({
            filename: 'PMLP02312-Chopin.pdf',
            documentId: docRow.id,
            title: 'Nocturne',
            acceptedDisclaimer: true,
            workTitle: WORK_RESPONSE.title,
        });

        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.document?.id).toBe(docRow.id);
            expect(result.signedUrl).toBe('https://proj.supabase.co/storage/v1/object/sign/scores/imslp.pdf?token=abc');
        }
    });
});
