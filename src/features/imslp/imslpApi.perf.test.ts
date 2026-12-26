import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAccountMemory } from '@/lib/accountMemory';

const invokeMock = vi.hoisted(() => vi.fn());
const project = vi.hoisted(() => ({ url: 'https://proj.supabase.co' }));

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
    requireSupabaseConfig: () => ({ url: project.url, anonKey: 'anon-key' }),
}));

import {
    canPrefetchImslpWork,
    cachedSearch,
    cachedWork,
    searchImslp,
    clearImslpWorkCache,
    fetchImslpWork,
    importImslpPdfToStorage,
    isPopularImslpWork,
    PREFETCH_MAX_CONCURRENT,
    PREFETCH_MAX_PER_MINUTE,
    prefetchImslpWork,
    workCacheKey,
} from '@/features/imslp/imslpApi';
import { POPULAR_WORKS } from '@/features/imslp/popularWorks';

const POPULAR_TITLE = POPULAR_WORKS[0]!.title;
const POPULAR_TITLES = POPULAR_WORKS.slice(0, 8).map((w) => w.title);
const NON_POPULAR_TITLE = 'Obscure_Unwarmed_Work_Op.999_(Nobody,_Test)';

const makeWorkResponse = (title: string) => ({
    title,
    composer: 'Test Composer',
    imslpUrl: `https://imslp.org/wiki/${encodeURIComponent(title)}`,
    editions: [
        {
            filename: 'PMLP02312-Test.pdf',
            description: 'Complete Score',
            publisher: 'Breitkopf',
            year: 1880,
            plate: null,
            urtext: false,
            arrangement: false,
            size: 120_000,
            mime: 'application/pdf',
            openUrl: 'https://imslp.org/wiki/File:PMLP02312-Test.pdf',
            license: 'pd' as const,
            downloadable: true,
        },
    ],
});

const WORK_RESPONSE = makeWorkResponse(POPULAR_TITLE);

describe('imslpApi work cache, prefetch, and import handoff', () => {
    beforeEach(() => {
        clearImslpWorkCache();
        invokeMock.mockReset();
    });

    afterEach(() => {
        project.url = 'https://proj.supabase.co';
        clearImslpWorkCache();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it('workCacheKey uses MediaWiki canonical normalization without collapsing post-initial case', () => {
        expect(workCacheKey('  fur_Elise  ')).toBe('Fur Elise');
        expect(workCacheKey('Fur Elise')).toBe('Fur Elise');
        expect(workCacheKey('Prelude_in_C,_BWV_846a')).not.toBe(workCacheKey('Prelude_in_C,_BWV_846A'));
        expect(workCacheKey('Nocturnes,_Op.9_(Chopin,_Frédéric)')).toBe('Nocturnes, Op.9 (Chopin, Frédéric)');
    });

    it('serves repeated fetchImslpWork calls from the 5-minute LRU cache', async () => {
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });

        const first = await fetchImslpWork(POPULAR_TITLE);
        const second = await fetchImslpWork(POPULAR_TITLE);

        expect(first.title).toBe(POPULAR_TITLE);
        expect(second).toEqual(first);
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it('only prefetches popular works (sending cacheOnly: true) and skips non-popular search hits', () => {
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });

        expect(isPopularImslpWork(POPULAR_TITLE)).toBe(true);
        expect(isPopularImslpWork(NON_POPULAR_TITLE)).toBe(false);
        expect(canPrefetchImslpWork(POPULAR_TITLE)).toBe(true);
        expect(canPrefetchImslpWork(NON_POPULAR_TITLE)).toBe(false);

        prefetchImslpWork(NON_POPULAR_TITLE);
        expect(invokeMock).not.toHaveBeenCalled();

        prefetchImslpWork(POPULAR_TITLE);
        expect(invokeMock).toHaveBeenCalledTimes(1);
        expect(invokeMock).toHaveBeenCalledWith('imslp-work', {
            body: { title: POPULAR_TITLE, cacheOnly: true },
        });
    });

    it('allows canPrefetchImslpWork for a non-popular work once it is already cached', async () => {
        invokeMock.mockResolvedValue({ data: makeWorkResponse(NON_POPULAR_TITLE), error: null });
        expect(canPrefetchImslpWork(NON_POPULAR_TITLE)).toBe(false);

        await fetchImslpWork(NON_POPULAR_TITLE);
        expect(canPrefetchImslpWork(NON_POPULAR_TITLE)).toBe(true);
    });

    it('enforces max 1 concurrent prefetch and max 6 prefetches per minute', async () => {
        expect(PREFETCH_MAX_CONCURRENT).toBe(1);
        expect(PREFETCH_MAX_PER_MINUTE).toBe(6);

        let resolveFirst!: (res: { data: ReturnType<typeof makeWorkResponse>; error: null }) => void;
        invokeMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                }),
        );

        // First prefetch starts; second while first is in flight is dropped by concurrency cap.
        prefetchImslpWork(POPULAR_TITLES[0]!);
        prefetchImslpWork(POPULAR_TITLES[1]!);
        expect(invokeMock).toHaveBeenCalledTimes(1);

        resolveFirst({ data: makeWorkResponse(POPULAR_TITLES[0]!), error: null });
        await Promise.resolve();
        await Promise.resolve();

        // Remaining 7 distinct popular works sequentially: total capped at 6 per minute.
        invokeMock.mockImplementation(async (_fn: string, opts: { body: { title: string } }) => ({
            data: makeWorkResponse(opts.body.title),
            error: null,
        }));
        for (let i = 1; i < POPULAR_TITLES.length; i++) {
            prefetchImslpWork(POPULAR_TITLES[i]!);
            await Promise.resolve();
            await Promise.resolve();
        }
        expect(invokeMock).toHaveBeenCalledTimes(PREFETCH_MAX_PER_MINUTE);
    });

    it('deduplicates concurrent in-flight fetches with a cache-hit hover prefetch', async () => {
        let resolveInvoke!: (res: { data: typeof WORK_RESPONSE; error: null }) => void;
        invokeMock.mockImplementation(
            () =>
                new Promise<{ data: typeof WORK_RESPONSE; error: null }>((resolve) => {
                    resolveInvoke = resolve;
                }),
        );

        prefetchImslpWork(POPULAR_TITLE);
        const p1 = fetchImslpWork(POPULAR_TITLE);
        const p2 = fetchImslpWork(POPULAR_TITLE);

        expect(invokeMock).toHaveBeenCalledTimes(1);
        resolveInvoke({ data: WORK_RESPONSE, error: null });

        const [w1, w2] = await Promise.all([p1, p2]);
        expect(w1.title).toBe(POPULAR_TITLE);
        expect(w2.title).toBe(POPULAR_TITLE);
        expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it('dedupes cacheOnly misses and falls through cleanly on a real click', async () => {
        invokeMock.mockResolvedValueOnce({ data: { cached: false }, error: null });
        prefetchImslpWork(POPULAR_TITLE);
        await Promise.resolve();
        await Promise.resolve();

        // Re-hovering the same uncached work is deduped (does not re-invoke).
        prefetchImslpWork(POPULAR_TITLE);
        expect(invokeMock).toHaveBeenCalledTimes(1);

        // Real click still performs the live fetch without cacheOnly.
        invokeMock.mockResolvedValueOnce({ data: WORK_RESPONSE, error: null });
        const detail = await fetchImslpWork(POPULAR_TITLE);
        expect(detail.title).toBe(POPULAR_TITLE);
        expect(invokeMock).toHaveBeenCalledTimes(2);
        expect(invokeMock).toHaveBeenNthCalledWith(2, 'imslp-work', {
            body: { title: POPULAR_TITLE },
        });
    });

    it('ensures a prefetch 429 or error never blocks or poisons a real click', async () => {
        let resolvePrefetch!: (res: { data: null; error: { message: string; context: Response } }) => void;
        invokeMock
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolvePrefetch = resolve;
                    }),
            )
            .mockResolvedValueOnce({ data: WORK_RESPONSE, error: null });

        prefetchImslpWork(POPULAR_TITLE);
        const clickPromise = fetchImslpWork(POPULAR_TITLE);

        // Prefetch returns 429 rate-limited response.
        resolvePrefetch({
            data: null,
            error: {
                message: 'Too many requests',
                context: new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 }),
            },
        });

        const detail = await clickPromise;
        expect(detail.title).toBe(POPULAR_TITLE);
        expect(invokeMock).toHaveBeenCalledTimes(2);
        expect(invokeMock).toHaveBeenNthCalledWith(2, 'imslp-work', {
            body: { title: POPULAR_TITLE },
        });
    });

    it('does not publish late work or evict the next account’s request for the same title', async () => {
        const releases: Array<() => void> = [];
        invokeMock.mockImplementation(
            () => new Promise((resolve) => releases.push(() => resolve({ data: WORK_RESPONSE, error: null }))),
        );
        const previous = fetchImslpWork('same');
        clearAccountMemory();
        const fresh = fetchImslpWork('same');
        releases[0]!();
        await expect(previous).rejects.toMatchObject({ name: 'AbortError' });
        expect(cachedWork('same')).toBeNull();
        const duplicate = fetchImslpWork('same');
        releases[1]!();
        await Promise.all([fresh, duplicate]);
        expect(invokeMock).toHaveBeenCalledTimes(2);
        expect(cachedWork('same')).toEqual(WORK_RESPONSE);
        clearAccountMemory();
        expect(cachedWork('same')).toBeNull();
    });

    it('stops a superseded search before sending it after an asynchronous session read', async () => {
        const request = vi.fn();
        vi.stubGlobal('fetch', request);
        const controller = new AbortController();
        const pending = searchImslp('old', { signal: controller.signal });
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(request).not.toHaveBeenCalled();
        expect(cachedSearch('old', {})).toBeNull();
    });

    it('skips speculative requests on data saver and forgets a stale prefetch', async () => {
        vi.stubGlobal('navigator', { connection: { saveData: true } });
        prefetchImslpWork(POPULAR_TITLE);
        expect(invokeMock).not.toHaveBeenCalled();
        vi.stubGlobal('navigator', {});
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });
        prefetchImslpWork(POPULAR_TITLE);
        const click = fetchImslpWork(POPULAR_TITLE);
        clearAccountMemory();
        await expect(click).rejects.toMatchObject({ name: 'AbortError' });
        expect(invokeMock).toHaveBeenCalledTimes(1);
        expect(cachedWork(POPULAR_TITLE)).toBeNull();
    });

    it('only routes the configured project, and synchronous hits respect filters and expiry', async () => {
        vi.useFakeTimers();
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://proj.supabase.co');
        vi.stubEnv('VITE_IMSLP_PROD_REGION', 'us-west-2');
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });
        await fetchImslpWork('regional');
        expect(invokeMock.mock.calls[0]?.[0]).toBe('imslp-work?forceFunctionRegion=us-west-2');
        expect(cachedWork('regional')).toEqual(WORK_RESPONSE);
        const search = vi.fn(async (_url: string) => Response.json({ results: [] }));
        vi.stubGlobal('fetch', search);
        const response = await searchImslp('regional');
        expect(search.mock.calls[0]?.[0]).toContain('imslp-search?forceFunctionRegion=us-west-2');
        expect(cachedSearch('regional', {})).toBe(response);
        expect(cachedSearch('regional', { filters: { instruments: ['piano'] } })).toBeNull();
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://other.supabase.co');
        await fetchImslpWork('development');
        expect(invokeMock.mock.calls[1]?.[0]).toBe('imslp-work');
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://proj.supabase.co');
        vi.stubEnv('VITE_IMSLP_PROD_REGION', 'auto');
        await fetchImslpWork('automatic');
        expect(invokeMock.mock.calls[2]?.[0]).toBe('imslp-work');
        vi.advanceTimersByTime(300_000);
        expect(cachedSearch('regional', {})).toBeNull();
        expect(cachedWork('regional')).toBeNull();
    });

    it('isolates dev placement from production, local overrides and ambiguous URLs', async () => {
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://prod.supabase.co');
        vi.stubEnv('VITE_IMSLP_PROD_REGION', 'us-west-2');
        vi.stubEnv('VITE_SUPABASE_DEV_URL', 'https://proj.supabase.co');
        vi.stubEnv('VITE_IMSLP_DEV_REGION', 'us-east-1');
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });
        await fetchImslpWork('dev');
        expect(invokeMock.mock.calls[0]?.[0]).toBe('imslp-work?forceFunctionRegion=us-east-1');
        vi.stubEnv('VITE_SUPABASE_DEV_URL', 'https://other.supabase.co');
        await fetchImslpWork('local');
        expect(invokeMock.mock.calls[1]?.[0]).toBe('imslp-work');
        vi.stubEnv('VITE_SUPABASE_DEV_URL', 'https://proj.supabase.co');
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://proj.supabase.co');
        await fetchImslpWork('ambiguous');
        expect(invokeMock.mock.calls[2]?.[0]).toBe('imslp-work');
    });

    it('routes only dev search and download near the database and never retries a lost write', async () => {
        project.url = 'https://qdbnlrgylelelvwbkvnm.supabase.co';
        vi.stubEnv('VITE_SUPABASE_DEV_URL', project.url);
        vi.stubEnv('VITE_SUPABASE_PROD_URL', 'https://prod.supabase.co');
        vi.stubEnv('VITE_IMSLP_DEV_REGION', undefined);
        const request = vi.fn(async (_url: string) => Response.json({ results: [] }));
        vi.stubGlobal('fetch', request);
        invokeMock.mockResolvedValue({ data: WORK_RESPONSE, error: null });
        await fetchImslpWork('regional-metadata');
        expect(invokeMock.mock.calls[0]?.[0]).toBe('imslp-work');
        await searchImslp('regional-search');
        const base = project.url + '/functions/v1/';
        expect(request.mock.calls[0]?.[0]).toBe(base + 'imslp-search?forceFunctionRegion=us-west-2');
        const add = () =>
            importImslpPdfToStorage({
                filename: 'PMLP02312-Chopin.pdf',
                documentId: 'doc-imslp-1',
                title: 'Nocturne',
                acceptedDisclaimer: true,
                workTitle: POPULAR_TITLE,
            });
        request.mockRejectedValue(new TypeError('connection lost'));
        await expect(add()).rejects.toThrow('connection lost');
        expect(request.mock.calls[1]?.[0]).toBe(base + 'imslp-download?forceFunctionRegion=us-west-2');
        vi.stubEnv('VITE_IMSLP_DEV_REGION', 'auto');
        await expect(add()).rejects.toThrow('connection lost');
        expect(request.mock.calls[2]?.[0]).toBe(base + 'imslp-download');
        vi.stubEnv('VITE_IMSLP_DEV_REGION', undefined);
        vi.stubEnv('VITE_SUPABASE_PROD_URL', project.url);
        await expect(add()).rejects.toThrow('connection lost');
        expect(request.mock.calls[3]?.[0]).toBe(base + 'imslp-download');
        expect(request).toHaveBeenCalledTimes(4);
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
            workTitle: POPULAR_TITLE,
        });

        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.document?.id).toBe(docRow.id);
            expect(result.signedUrl).toBe('https://proj.supabase.co/storage/v1/object/sign/scores/imslp.pdf?token=abc');
        }
    });
});
