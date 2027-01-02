import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb } from '@/sync/db';
import type { CachedPdf } from '@/sync/db';
import type * as InkRecovery from '@/sync/inkRecovery';
import type { DocumentRow } from '@/types/database';

vi.mock('@/lib/supabase', () => ({
    getSupabase: vi.fn(),
    isSupabaseConfigured: () => true,
}));
// Pass-through spies: which of the two the purge asks for (decision 65(1)).
const heldInk = vi.hoisted(() => ({ close: vi.fn(), forget: vi.fn() }));
vi.mock('@/sync/inkRecovery', async (importOriginal) => {
    const actual = await importOriginal<typeof InkRecovery>();
    return {
        ...actual,
        closeDocInk: (docId: string) => {
            heldInk.close(docId);
            actual.closeDocInk(docId);
        },
        forgetDocInk: (docId: string) => {
            heldInk.forget(docId);
            actual.forgetDocInk(docId);
        },
    };
});
vi.mock('@/lib/storageUpload', () => ({
    TUS_THRESHOLD_BYTES: 6 * 1024 * 1024,
    uploadPdfToStorage: vi.fn(async () => undefined),
}));

// fake-indexeddb's structured clone strips jsdom Blob methods, so the Dexie
// layer is replaced by an in-memory map that keeps real Blobs readable.
const memCache = vi.hoisted(() => new Map<string, unknown>());
// pdfMeta: each cached copy's metadata, written beside its bytes (sync/pdfCache.ts).
const memMeta = vi.hoisted(() => new Map<string, unknown>());
const memThumbs = vi.hoisted(() => new Map<string, unknown>());
// userId -> { entitlements }: the cached plan the cap refusal's wording falls back on.
const memEntitlements = vi.hoisted(() => new Map<string, unknown>());
const libraryListClear = vi.hoisted(() => vi.fn(() => Promise.resolve()));
// Flipped on to simulate WebKit refusing an IndexedDB write (private browsing).
const cacheFailure = vi.hoisted(() => ({ put: null as Error | null, get: null as Error | null }));
// Holds the pdfCache write until it resolves.
const cacheGate = vi.hoisted(() => ({ put: null as Promise<void> | null }));
// The upload/replace paths kick off a thumbnail render; stubbed so these tests
// never pull pdf.js in.
vi.mock('@/features/library/thumbnailService', () => ({
    getThumbnail: vi.fn(() => Promise.resolve(null)),
    forgetMemoryThumbnails: vi.fn(),
}));
vi.mock('@/sync/db', () => {
    const table = (impl: Record<string, unknown>) => impl;
    return {
        getDb: () => ({
            pdfCache: table({
                get: (id: string) =>
                    cacheFailure.get ? Promise.reject(cacheFailure.get) : Promise.resolve(memCache.get(id)),
                where: () => ({
                    equals: (id: string) => ({
                        count: () =>
                            cacheFailure.get
                                ? Promise.reject(cacheFailure.get)
                                : Promise.resolve(memCache.has(id) ? 1 : 0),
                    }),
                }),
                put: async (row: { docId: string }) => {
                    if (cacheFailure.put) {
                        throw cacheFailure.put;
                    }
                    if (cacheGate.put) {
                        await cacheGate.put;
                    }
                    memCache.set(row.docId, row);
                    return row.docId;
                },
                delete: (id: string) => {
                    memCache.delete(id);
                    return Promise.resolve();
                },
                clear: () => {
                    memCache.clear();
                    return Promise.resolve();
                },
            }),
            pdfMeta: table({
                get: (id: string) =>
                    cacheFailure.get ? Promise.reject(cacheFailure.get) : Promise.resolve(memMeta.get(id)),
                put: (row: { docId: string }) => {
                    if (cacheFailure.put) {
                        return Promise.reject(cacheFailure.put);
                    }
                    memMeta.set(row.docId, row);
                    return Promise.resolve(row.docId);
                },
                add: (row: { docId: string }) => {
                    if (memMeta.has(row.docId)) {
                        return Promise.reject(new Error('ConstraintError'));
                    }
                    memMeta.set(row.docId, row);
                    return Promise.resolve(row.docId);
                },
                delete: (id: string) => {
                    memMeta.delete(id);
                    return Promise.resolve();
                },
                clear: () => {
                    memMeta.clear();
                    return Promise.resolve();
                },
            }),
            syncState: table({ delete: () => Promise.resolve() }),
            annotations: table({
                where: () => ({ equals: () => ({ delete: () => Promise.resolve(0) }) }),
            }),
            ops: table({
                where: () => ({
                    equals: () => ({
                        delete: () => Promise.resolve(0),
                        filter: () => ({ modify: () => Promise.resolve(0) }),
                    }),
                }),
            }),
            annotationSnapshots: table({
                where: () => ({ equals: () => ({ delete: () => Promise.resolve(0) }) }),
            }),
            scoreCache: table({ delete: () => Promise.resolve() }),
            fingeringRegions: table({
                where: () => ({ equals: () => ({ delete: () => Promise.resolve(0) }) }),
            }),
            thumbnails: table({
                put: (row: { docId: string }) => {
                    memThumbs.set(row.docId, row);
                    return Promise.resolve(row.docId);
                },
                delete: (id: string) => {
                    memThumbs.delete(id);
                    return Promise.resolve();
                },
            }),
            libraryList: table({ clear: libraryListClear }),
            entitlements: table({ get: (id: string) => Promise.resolve(memEntitlements.get(id)) }),
            // The scope callback is always last, after however many tables.
            transaction: (...args: unknown[]) => Promise.resolve((args[args.length - 1] as () => unknown)()),
        }),
    };
});
// The Edge call is the unit under the IMSLP import; its own behaviour is
// pinned in imslpApi.test.ts.
vi.mock('@/features/imslp/imslpApi', () => ({
    importImslpPdfToStorage: vi.fn(),
}));
const pdfjs = vi.hoisted(() => ({
    pages: null as number | null,
    gate: null as { opened: () => void; release: Promise<void> } | null,
}));
vi.mock('pdfjs-dist', () => ({
    getDocument: () => {
        const gate = pdfjs.gate;
        gate?.opened();
        const count = () =>
            pdfjs.pages === null
                ? Promise.reject(new Error('Invalid PDF'))
                : Promise.resolve({ numPages: pdfjs.pages });
        return { promise: gate ? gate.release.then(count) : count(), destroy: () => Promise.resolve() };
    },
}));
vi.mock('@/features/viewer/pdf/pdfWorker', () => ({ createPdfWorker: () => ({ destroy: () => undefined }) }));
vi.mock('@/features/import/prepareUpload', () => ({
    prepareUploadFile: vi.fn(async (file: File) => ({ file, convertedFromImage: false })),
    UPLOAD_ACCEPT: '',
}));

import { FREE_LIMITS } from '@/features/billing/entitlementsService';
import { isLimitReachedError } from '@/features/billing/limitErrors';
import { perfReport } from '@/lib/perf';
import {
    deleteDocument,
    fetchLibraryPage,
    fetchDocumentAndRole,
    importDocumentFromImslp,
    leaveSharedDocument,
    listDocuments,
    cacheDocumentBytes,
    cacheStreamedDocument,
    loadDocumentBytes,
    loadDocumentOffline,
    loadDocumentSource,
    prefetchScoreUrl,
    purgeLocalDocument,
    replaceDocumentPdf,
    resetStorageCleanupSweep,
    sweepPendingStorageCleanup,
    uploadDocument,
} from '@/features/library/documentsService';
import { libraryMutationEpoch } from '@/features/library/libraryCache';
import { importImslpPdfToStorage } from '@/features/imslp/imslpApi';
import { uploadPdfToStorage } from '@/lib/storageUpload';
import { getSupabase } from '@/lib/supabase';
import { consumeViewerHandoff, resetViewerHandoff } from '@/features/viewer/viewerHandoff';
import { cancelBackgroundPdfCache, getCachedPdf, readCachedPdfBytes } from '@/sync/pdfCache';

/**
 * A copy already on the device, written as an earlier build left it: the row
 * alone, its metadata read from it on first use. Any stale metadata goes, as
 * a real write of the row would have replaced it.
 */
const putCache = (row: CachedPdf) => {
    memMeta.delete(row.docId);
    return getDb().pdfCache.put(row);
};

const doc = (over: Partial<DocumentRow> = {}): DocumentRow => ({
    id: 'a4ccff59-6f2f-4dc7-a2a8-5c8f2b6f1de1',
    owner_id: 'user-1',
    title: 'Sonata',
    storage_path: 'a4ccff59-6f2f-4dc7-a2a8-5c8f2b6f1de1/original.pdf',
    page_count: 3,
    content_rev: 0,
    thumb_rev: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    archived_at: null,
    ...over,
});

interface StubOptions {
    downloadBytes?: string;
    downloadError?: string;
    backupError?: string | null;
    listNames?: string[];
    /** Objects under the document's folder in the thumbnails bucket. */
    thumbListNames?: string[];
    /** Sequential download payloads; later calls fall back to downloadBytes. */
    downloadSequence?: string[];
    updatedRow?: DocumentRow;
    insertedRow?: DocumentRow;
    insertError?: string;
    /** PostgREST `details` on the insert error (the cap trigger's JSON DETAIL). */
    insertDetails?: string | null;
    deleteError?: string;
    updateError?: string;
    /** Holds the answer to a table update until it resolves. */
    updateGate?: Promise<void>;
    /** Rows the documents delete reports; 0 is how RLS answers a refused delete. */
    deletedRows?: number;
    /** After a zero-row delete: whether the row is still visible to the caller. */
    stillVisible?: boolean;
    /** Storage remove() fails outright. */
    removeError?: string;
    /** Storage remove() "succeeds" without removing anything (a refused delete). */
    removeRefused?: boolean;
    removeKeeps?: string[];
    /** Storage list() fails. */
    listError?: string;
    /** Storage list() never answers (a hung request on a bad connection). */
    listHangs?: boolean;
    tombstoneDeleteError?: string;
    /** What finish_document_storage_cleanup answers (true: cleared). */
    tombstoneCleared?: boolean;
    /** Rows document_storage_cleanup returns to the sweep. */
    tombstones?: Array<{
        document_id: string;
        storage_path: string;
        thumb_rev: number | null;
        held_by_copies?: boolean;
    }>;
    /** library_documents() page, or its error. */
    rpcResult?: { documents: DocumentRow[]; has_more: boolean } | null;
    rpcError?: { code?: string; message: string };
    /** What every other supabase.rpc() call answers (or rejects with, if an Error). */
    rpcAnswer?: { data: unknown; error: { message: string } | null } | Error;
    restRows?: DocumentRow[];
    /** createSignedUrl answers with this error. */
    signError?: string;
    /** What a `select().eq('id', id).maybeSingle()` read of the row returns. */
    selectedRow?: DocumentRow | null | ((id: string) => DocumentRow | null);
    /** Copies a `documents` select finds on the original's own PDF. */
    copyRows?: Array<{ id: string }>;
    /** Storage copy() fails with this message. */
    copyError?: string;
}

/** A query-builder stand-in that can be awaited directly or chained further. */
const thenable = <T, X extends object>(result: T, extra: X): Promise<T> & X =>
    Object.assign(Promise.resolve(result), extra);

const makeStub = (options: StubOptions = {}) => {
    const calls = {
        download: vi.fn(),
        createSignedUrl: vi.fn(),
        upload: vi.fn(),
        remove: vi.fn(),
        removeFrom: vi.fn(),
        list: vi.fn(),
        update: vi.fn(),
        upsert: vi.fn(),
        insert: vi.fn(),
        delete: vi.fn(),
        rpc: vi.fn(),
        or: vi.fn(),
        /** Order-sensitive log of server effects: 'row:delete', 'storage:remove:<bucket>', … */
        events: [] as string[],
    };
    const folders: Record<string, string[]> = {
        scores: [...(options.listNames ?? [])],
        thumbnails: [...(options.thumbListNames ?? [])],
    };
    const storageApi = (bucket: string) => ({
        download: (path: string) => {
            calls.download(path);
            if (options.downloadError) {
                return Promise.resolve({ data: null, error: { message: options.downloadError } });
            }
            const n = calls.download.mock.calls.length - 1;
            const payload = options.downloadSequence?.[n] ?? options.downloadBytes ?? 'fresh-bytes';
            return Promise.resolve({
                data: new Blob([payload], { type: 'application/pdf' }),
                error: null,
            });
        },
        upload: (path: string, _body: unknown, opts: unknown) => {
            calls.upload(path, opts);
            return Promise.resolve({
                data: null,
                error:
                    options.backupError !== undefined && options.backupError !== null
                        ? { message: options.backupError }
                        : null,
            });
        },
        remove: (paths: string[]) => {
            calls.remove(paths);
            calls.removeFrom(bucket, paths);
            calls.events.push(`storage:remove:${bucket}`);
            if (options.removeError) {
                return Promise.resolve({ data: null, error: { message: options.removeError } });
            }
            if (!options.removeRefused) {
                const kept = new Set(options.removeKeeps ?? []);
                const names = new Set(
                    paths.map((path) => path.split('/').slice(1).join('/')).filter((name) => !kept.has(name)),
                );
                folders[bucket] = (folders[bucket] ?? []).filter((name) => !names.has(name));
            }
            return Promise.resolve({ data: [], error: null });
        },
        list: (prefix: string) => {
            calls.list(prefix);
            if (options.listHangs) {
                return new Promise(() => undefined);
            }
            if (options.listError) {
                return Promise.resolve({ data: null, error: { message: options.listError } });
            }
            return Promise.resolve({
                data: (folders[bucket] ?? []).map((name) => ({ name })),
                error: null,
            });
        },
        copy: (from: string, to: string) => {
            calls.events.push(`storage:copy:${from}->${to}`);
            return Promise.resolve({ data: null, error: options.copyError ? { message: options.copyError } : null });
        },
        createSignedUrl: (path: string) => {
            calls.createSignedUrl(path);
            return Promise.resolve(
                options.signError
                    ? { data: null, error: { message: options.signError } }
                    : { data: { signedUrl: `https://storage.test/sign/${path}` }, error: null },
            );
        },
    });
    const supabase = {
        storage: { from: (bucket: string) => storageApi(bucket) },
        rpc: (fn: string, args: unknown) => {
            calls.rpc(fn, args);
            if (fn === 'commit_pdf_replacement') {
                return {
                    single: () =>
                        Promise.resolve({ data: options.updatedRow ?? null, error: options.rpcError ?? null }),
                };
            }
            if (fn === 'finish_document_storage_cleanup') {
                calls.events.push('tombstone:finish');
                return Promise.resolve(
                    options.tombstoneDeleteError
                        ? { data: null, error: { message: options.tombstoneDeleteError } }
                        : { data: options.tombstoneCleared ?? true, error: null },
                );
            }
            if (fn === 'repoint_copy_pdf') {
                calls.events.push(`rpc:repoint_copy_pdf:${(args as { p_copy: string }).p_copy}`);
            }
            if (fn !== 'library_documents') {
                const result = options.rpcAnswer ?? { data: null, error: null };
                return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
            }
            return Promise.resolve({
                data: options.rpcError ? null : (options.rpcResult ?? { documents: [], has_more: false }),
                error: options.rpcError ?? null,
            });
        },
        from: (table: string) => ({
            select: () => {
                // documents REST listing (listDocuments), the visibility
                // re-check after a zero-row delete and the IMSLP import's
                // read-back of its row; tombstones for the sweep.
                const rows =
                    table === 'document_storage_cleanup' ? (options.tombstones ?? []) : (options.restRows ?? []);
                let eqValue = '';
                const filters: [string, unknown][] = [];
                const builder = thenable(
                    { data: options.copyRows ?? [], error: null },
                    {
                        order: () => builder,
                        gt: () => builder,
                        eq: (column: string, value: string) => {
                            eqValue = value;
                            filters.push([column, value]);
                            return builder;
                        },
                        or: (filter: string) => {
                            calls.or(filter);
                            return builder;
                        },
                        limit: (count: number) =>
                            Promise.resolve({
                                data:
                                    table === 'document_storage_cleanup'
                                        ? rows
                                              .filter((row) =>
                                                  filters.every(
                                                      ([column, value]) =>
                                                          !(column in row) ||
                                                          (row as Record<string, unknown>)[column] === value,
                                                  ),
                                              )
                                              .slice(0, count)
                                        : (options.copyRows ?? rows),
                                error: null,
                            }),
                        maybeSingle: () =>
                            Promise.resolve({
                                data:
                                    options.selectedRow !== undefined
                                        ? typeof options.selectedRow === 'function'
                                            ? options.selectedRow(eqValue)
                                            : options.selectedRow
                                        : options.stillVisible
                                          ? { id: 'x' }
                                          : null,
                                error: null,
                            }),
                    },
                );
                return builder;
            },
            insert: (row: Record<string, unknown>) => {
                calls.insert(table, row);
                return {
                    select: () => ({
                        single: () =>
                            Promise.resolve({
                                data: options.insertError
                                    ? null
                                    : (options.insertedRow ??
                                      doc({
                                          id: String(row.id),
                                          owner_id: String(row.owner_id),
                                          title: String(row.title),
                                          storage_path: String(row.storage_path),
                                      })),
                                error: options.insertError
                                    ? { message: options.insertError, details: options.insertDetails ?? null }
                                    : null,
                            }),
                    }),
                };
            },
            update: (patch: Record<string, unknown>) => {
                calls.update(table, patch);
                return {
                    eq: () => {
                        const error = options.updateError ? { message: options.updateError } : null;
                        const answer = { data: null, error };
                        return Object.assign(
                            options.updateGate ? options.updateGate.then(() => answer) : Promise.resolve(answer),
                            {
                                select: () =>
                                    thenable(
                                        { data: error ? null : [{ id: 'x' }], error },
                                        {
                                            single: () =>
                                                Promise.resolve({
                                                    data: options.updatedRow ?? doc({ content_rev: 1 }),
                                                    error: null,
                                                }),
                                        },
                                    ),
                            },
                        );
                    },
                };
            },
            upsert: (row: Record<string, unknown>, opts: unknown) => {
                calls.upsert(table, row, opts);
                return Promise.resolve({ data: null, error: null });
            },
            delete: () => ({
                eq: () => {
                    calls.delete(table);
                    if (table === 'documents') {
                        calls.events.push('row:delete');
                    } else if (table === 'document_storage_cleanup') {
                        // Clients hold no DELETE on tombstones (20261022100900).
                        calls.events.push('tombstone:delete');
                    }
                    const error = options.deleteError ? { message: options.deleteError } : null;
                    const rows = Array.from({ length: options.deletedRows ?? 1 }, () => ({ id: 'x' }));
                    return thenable(
                        { data: null, error },
                        { select: () => Promise.resolve({ data: error ? null : rows, error }) },
                    );
                },
            }),
        }),
    };
    vi.mocked(getSupabase).mockReturnValue(supabase as never);
    return calls;
};

beforeEach(async () => {
    vi.mocked(uploadPdfToStorage).mockReset();
    libraryListClear.mockClear();
    cacheFailure.put = null;
    cacheFailure.get = null;
    memEntitlements.clear();
    await getDb().pdfCache.clear();
    await getDb().pdfMeta.clear();
});

describe('loadDocumentBytes content_rev staleness', () => {
    it('serves the cache when it matches the row revision (no download)', async () => {
        const calls = makeStub();
        const d = doc({ content_rev: 1 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const bytes = await loadDocumentBytes(d);
        expect(new TextDecoder().decode(bytes)).toBe('cached-bytes');
        expect(calls.download).not.toHaveBeenCalled();
    });

    it('records no import marks on an ordinary download', async () => {
        performance.clearMarks();
        makeStub();
        await loadDocumentBytes(doc({ content_rev: 1 }));
        expect(perfReport()).toEqual([]);
    });

    it('re-downloads when the cache is older than the row revision', async () => {
        const calls = makeStub({ downloadBytes: 'cleaned-bytes' });
        const d = doc({ content_rev: 2 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const bytes = await loadDocumentBytes(d);
        expect(new TextDecoder().decode(bytes)).toBe('cleaned-bytes');
        expect(calls.download).toHaveBeenCalledTimes(1);
        const cached = await getDb().pdfCache.get(d.id);
        expect(cached?.contentRev).toBe(2);
    });

    // Safari in private browsing has no disk to back an IndexedDB Blob and
    // rejects the write. The bytes are already downloaded by then, so the
    // score must still open — this used to surface as
    // "Error preparing Blob/File data to be stored in object store".
    it('returns downloaded bytes when the browser refuses to cache them', async () => {
        const calls = makeStub({ downloadBytes: 'fresh-bytes' });
        cacheFailure.put = new Error('Error preparing Blob/File data to be stored in object store');
        const bytes = await loadDocumentBytes(doc({ content_rev: 1 }));
        expect(new TextDecoder().decode(bytes)).toBe('fresh-bytes');
        expect(calls.download).toHaveBeenCalledTimes(1);
    });

    // A browser with IndexedDB switched off entirely (Safari, all cookies
    // blocked) throws on the read — that is a cache miss, not a failed open.
    it('downloads when the cache cannot even be read', async () => {
        const calls = makeStub({ downloadBytes: 'fresh-bytes' });
        cacheFailure.get = new Error('UnknownError: IndexedDB is unavailable');
        cacheFailure.put = new Error('UnknownError: IndexedDB is unavailable');
        const bytes = await loadDocumentBytes(doc({ content_rev: 1 }));
        expect(new TextDecoder().decode(bytes)).toBe('fresh-bytes');
        expect(calls.download).toHaveBeenCalledTimes(1);
    });

    // Cache hits still work when the row predates the ArrayBuffer switch.
    it('reads a legacy Blob row written by an earlier build', async () => {
        const calls = makeStub();
        const d = doc({ content_rev: 1 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['legacy-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const bytes = await loadDocumentBytes(d);
        expect(new TextDecoder().decode(bytes)).toBe('legacy-bytes');
        expect(calls.download).not.toHaveBeenCalled();
    });

    it('stores downloaded bytes as an ArrayBuffer, never a Blob', async () => {
        makeStub({ downloadBytes: 'fresh-bytes' });
        const d = doc({ content_rev: 1 });
        await loadDocumentBytes(d);
        const cached = await getDb().pdfCache.get(d.id);
        expect(cached?.bytes).toBeInstanceOf(ArrayBuffer);
    });

    it('falls back to a stale cache when offline', async () => {
        makeStub({ downloadError: 'network down' });
        const d = doc({ content_rev: 2 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const bytes = await loadDocumentBytes(d);
        expect(new TextDecoder().decode(bytes)).toBe('cached-bytes');
    });
});

describe('loadDocumentBytes remembers the role for offline opens', () => {
    it('stores the confirmed role with bytes cached on a first open', async () => {
        makeStub({ downloadBytes: 'fresh-bytes' });
        const d = doc({ content_rev: 0 });

        await loadDocumentBytes(d, { userId: 'user-1', role: 'editor' });

        // The next open without a network edits, rather than viewing only.
        const offline = await loadDocumentOffline(d.id, 'user-1');
        expect(offline?.cachedRole).toBe('editor');
        expect(offline?.role).toBe('editor');
    });

    it('updates the stored role on a cache hit, and keeps it when none is given', async () => {
        const calls = makeStub();
        const d = doc({ content_rev: 1 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
            myRole: 'editor',
            userId: 'user-1',
        });

        await loadDocumentBytes(d, { userId: 'user-1', role: 'viewer' });
        expect((await getCachedPdf(d.id))?.myRole).toBe('viewer');
        await loadDocumentBytes(d, { userId: 'user-1' });
        expect((await getCachedPdf(d.id))?.myRole).toBe('viewer');
        expect(calls.download).not.toHaveBeenCalled();
    });

    it('updates the stored role on a warm open that hands its bytes over', async () => {
        makeStub();
        const d = doc({ content_rev: 1 });
        await putCache({
            docId: d.id,
            bytes: new ArrayBuffer(4),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
            myRole: 'owner',
            userId: 'user-1',
        });

        await loadDocumentBytes(d, {
            preloaded: { bytes: new ArrayBuffer(4), contentRev: 1, archivedAt: null },
            userId: 'user-1',
            role: 'editor',
        });
        expect((await getCachedPdf(d.id))?.myRole).toBe('editor');
    });
});

describe('loadDocumentBytes preloaded bytes (warm open)', () => {
    it('returns the caller’s buffer without a second cache read when the revision is current', async () => {
        const calls = makeStub();
        const d = doc({ content_rev: 1 });
        const held = new TextEncoder().encode('held-bytes').buffer as ArrayBuffer;
        // Nothing in the cache map at all: a second read would come back empty
        // and the old path would have gone to the network.
        const bytes = await loadDocumentBytes(d, {
            preloaded: { bytes: held, contentRev: 1, archivedAt: null },
        });
        expect(bytes).toBe(held);
        expect(calls.download).not.toHaveBeenCalled();
    });

    it('ignores preloaded bytes older than the row and downloads the newer revision', async () => {
        const calls = makeStub({ downloadBytes: 'cleaned-bytes' });
        const d = doc({ content_rev: 2 });
        const held = new TextEncoder().encode('held-bytes').buffer as ArrayBuffer;
        const bytes = await loadDocumentBytes(d, {
            preloaded: { bytes: held, contentRev: 1, archivedAt: null },
        });
        expect(new TextDecoder().decode(bytes)).toBe('cleaned-bytes');
        expect(calls.download).toHaveBeenCalledTimes(1);
    });

    it('refreshes the cached archive flag when the row disagrees with the preloaded one', async () => {
        makeStub();
        const d = doc({ content_rev: 1, archived_at: '2026-08-30T00:00:00Z' });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
            archivedAt: null,
        });
        const held = new TextEncoder().encode('held-bytes').buffer as ArrayBuffer;
        await loadDocumentBytes(d, { preloaded: { bytes: held, contentRev: 1, archivedAt: null } });
        expect((await getCachedPdf(d.id))?.archivedAt).toBe('2026-08-30T00:00:00Z');
    });
});

describe('loadDocumentSource (viewer open)', () => {
    it('streams a score this device has not cached, from the URL minted alongside the row', async () => {
        const calls = makeStub();
        const d = doc();
        const prefetch = prefetchScoreUrl(d.id);
        expect(prefetch.path).toBe(d.storage_path);
        // Signing has started before the row is handed to the source loader.
        expect(calls.createSignedUrl).toHaveBeenCalled();
        const source = await loadDocumentSource(d, { prefetch, userId: 'user-1', role: 'owner' });
        expect(source).toEqual({ doc: d, url: `https://storage.test/sign/${d.storage_path}` });
        // Nothing downloaded, and nothing cached until the stream ends.
        expect(calls.download).not.toHaveBeenCalled();
        expect(memCache.has(d.id)).toBe(false);
    });

    it('signs a known shared path and discards a speculative private URL on a shared row', async () => {
        makeStub();
        const d = doc({ storage_path: `00000000-0000-0000-0000-000000000000/${'a'.repeat(64)}.pdf` });
        const unknownPath = prefetchScoreUrl(d.id);
        expect(await unknownPath.url).toBe(`https://storage.test/sign/${d.id}/original.pdf`);
        expect(await loadDocumentSource(d, { prefetch: unknownPath })).toEqual({
            doc: d,
            url: `https://storage.test/sign/${d.storage_path}`,
        });
        const knownPath = prefetchScoreUrl(d.id, d.storage_path);
        expect(knownPath.path).toBe(d.storage_path);
        expect(await knownPath.url).toBe(`https://storage.test/sign/${d.storage_path}`);
        expect(await loadDocumentSource(d, { prefetch: knownPath })).toEqual({ doc: d, url: await knownPath.url });
    });

    it('mints a URL for the row’s own path when the early one was for another', async () => {
        makeStub();
        const d = doc({ storage_path: 'a4ccff59-6f2f-4dc7-a2a8-5c8f2b6f1de1/renamed.pdf' });
        const source = await loadDocumentSource(d, { prefetch: prefetchScoreUrl(d.id) });
        expect(source).toEqual({ doc: d, url: `https://storage.test/sign/${d.storage_path}` });
    });

    it('opens the cached bytes of the current revision without the network', async () => {
        const calls = makeStub();
        const d = doc({ content_rev: 1 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['cached-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const source = await loadDocumentSource(d, { prefetch: prefetchScoreUrl(d.id) });
        expect(new TextDecoder().decode(source.bytes)).toBe('cached-bytes');
        expect(calls.download).not.toHaveBeenCalled();
    });

    it('streams the new revision when the cached copy is older', async () => {
        makeStub();
        const d = doc({ content_rev: 2 });
        await putCache({
            docId: d.id,
            bytes: new Blob(['old-bytes']),
            title: d.title,
            cachedAt: '2026-08-01T00:00:00Z',
            contentRev: 1,
        });
        const source = await loadDocumentSource(d);
        expect(source.url).toBe(`https://storage.test/sign/${d.storage_path}`);
    });

    it('downloads the file whole when no URL can be minted', async () => {
        const calls = makeStub({ downloadBytes: 'whole-bytes', signError: 'not allowed' });
        const d = doc();
        const source = await loadDocumentSource(d, { prefetch: prefetchScoreUrl(d.id), userId: 'user-1' });
        expect(new TextDecoder().decode(source.bytes)).toBe('whole-bytes');
        expect(calls.download).toHaveBeenCalledTimes(1);
        expect((await getCachedPdf(d.id))?.userId).toBe('user-1');
    });
});

describe('cacheDocumentBytes (a finished stream)', () => {
    it('stores the bytes as the offline copy with the role, revision and owner', async () => {
        makeStub();
        const d = doc({ content_rev: 3, archived_at: '2026-09-01T00:00:00Z' });
        await cacheDocumentBytes(d, new TextEncoder().encode('streamed').buffer, { userId: 'user-1', role: 'editor' });
        const row = memCache.get(d.id) as CachedPdf;
        expect(new TextDecoder().decode(row.bytes as ArrayBuffer)).toBe('streamed');
        expect(row).toMatchObject({ contentRev: 3, myRole: 'editor', userId: 'user-1', archivedAt: d.archived_at });
    });
});

describe('cacheStreamedDocument (a first open closed mid-download)', () => {
    /** A download the test finishes; records whether it was stopped. */
    const pendingDownload = () => {
        let finish: (bytes: ArrayBuffer) => void = () => undefined;
        const complete = new Promise<ArrayBuffer>((resolve) => {
            finish = resolve;
        });
        const abort = vi.fn();
        return { complete, abort, finish: (text: string) => finish(new TextEncoder().encode(text).buffer) };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        makeStub();
        cancelBackgroundPdfCache();
    });

    it('lets the download finish after the viewer closed and keeps it as the offline copy', async () => {
        const d = doc({ content_rev: 2 });
        const download = pendingDownload();
        cacheStreamedDocument(d, download, { userId: 'user-1', role: 'owner' });
        expect(memCache.has(d.id)).toBe(false);

        download.finish('late-bytes');
        await settle();

        const row = memCache.get(d.id) as CachedPdf;
        expect(new TextDecoder().decode(row.bytes as ArrayBuffer)).toBe('late-bytes');
        expect(row).toMatchObject({ contentRev: 2, myRole: 'owner', userId: 'user-1' });
        expect(download.abort).not.toHaveBeenCalled();
    });

    it('keeps a copy of the same or a newer revision that landed meanwhile', async () => {
        const d = doc({ content_rev: 2 });
        const download = pendingDownload();
        cacheStreamedDocument(d, download, { userId: 'user-1' });
        await putCache({ docId: d.id, bytes: new TextEncoder().encode('newer').buffer, contentRev: 3 } as CachedPdf);

        download.finish('older');
        await settle();

        expect(new TextDecoder().decode((memCache.get(d.id) as CachedPdf).bytes as ArrayBuffer)).toBe('newer');
    });

    it('gives the role to a same-revision copy an export wrote without one', async () => {
        // An export during the stream downloaded and cached the file itself;
        // the next offline open needs the role to be editable.
        makeStub({ downloadBytes: 'export-bytes' });
        const d = doc({ content_rev: 0 });
        await loadDocumentBytes(d, { userId: 'user-1' });
        const download = pendingDownload();
        cacheStreamedDocument(d, download, { userId: 'user-1', role: 'owner' });

        download.finish('streamed');
        await settle();

        const row = memCache.get(d.id) as CachedPdf;
        expect(new TextDecoder().decode(row.bytes as ArrayBuffer)).toBe('export-bytes');
        expect((await loadDocumentOffline(d.id, 'user-1'))?.cachedRole).toBe('owner');
    });

    it('leaves another account’s copy, and a role already stored, as they are', async () => {
        const d = doc({ content_rev: 0 });
        await putCache({ docId: d.id, bytes: new ArrayBuffer(1), contentRev: 0, userId: 'user-2' } as CachedPdf);
        const first = pendingDownload();
        cacheStreamedDocument(d, first, { userId: 'user-1', role: 'owner' });
        first.finish('streamed');
        await settle();
        expect((await getCachedPdf(d.id))?.myRole).toBeUndefined();

        await putCache({
            docId: d.id,
            bytes: new ArrayBuffer(1),
            contentRev: 0,
            userId: 'user-1',
            myRole: 'viewer',
        } as CachedPdf);
        const second = pendingDownload();
        cacheStreamedDocument(d, second, { userId: 'user-1', role: 'owner' });
        second.finish('streamed');
        await settle();
        expect((await getCachedPdf(d.id))?.myRole).toBe('viewer');
    });

    it('is stopped by purging the score, and writes nothing back', async () => {
        const d = doc();
        const download = pendingDownload();
        cacheStreamedDocument(d, download, { userId: 'user-1' });

        await purgeLocalDocument(d.id);
        expect(download.abort).toHaveBeenCalledTimes(1);
        download.finish('after-purge');
        await settle();

        expect(memCache.has(d.id)).toBe(false);
    });

    it('is stopped by clearing every background download (sign-out)', async () => {
        const download = pendingDownload();
        cacheStreamedDocument(doc(), download);
        cancelBackgroundPdfCache();
        expect(download.abort).toHaveBeenCalledTimes(1);
        download.finish('after-sign-out');
        await settle();
        expect(memCache.size).toBe(0);
    });
});

/**
 * Storage by path and the documents rows a replacement reads, with PostgREST's
 * 1,000-row cap and the server's refusal to overwrite a PDF a copy still reads.
 */
const fakeCopiesBackend = (documentId: string, copyIds: string[], { repointBumpsRev = true } = {}) => {
    const sharedPath = `${documentId}/original.pdf`;
    const files = new Map<string, string>([[sharedPath, 'before']]);
    const copies = new Map(copyIds.map((id) => [id, sharedPath]));
    const revs = new Map<string, number>();
    const rpcs: string[] = [];
    const backend = {
        files,
        rpcs,
        onBackupUpload: () => undefined as void,
        onUpload: () => undefined as void,
        assign: (id: string) => {
            copies.set(id, sharedPath);
        },
        read: (id: string) => files.get(copies.get(id) ?? ''),
        row: (id: string): Partial<DocumentRow> => ({ storage_path: copies.get(id), content_rev: revs.get(id) ?? 0 }),
        upload: async (path: string, file: Blob) => {
            backend.onUpload();
            if ([...copies.values()].includes(path)) {
                throw new Error('A copy still reads this PDF: move it onto its own file first');
            }
            files.set(path, await file.text());
        },
        client: {
            from: () => {
                const filters: Array<(id: string, path: string) => boolean> = [];
                const query = {
                    select: () => query,
                    eq: (column: string, value: string) => {
                        if (column === 'storage_path') {
                            filters.push((_, path) => path === value);
                        }
                        if (column === 'id') {
                            filters.push((id) => id === value);
                        }
                        return query;
                    },
                    maybeSingle: () => {
                        const id = [...copies.keys()].find((key) =>
                            filters.every((keep) => keep(key, copies.get(key)!)),
                        );
                        return Promise.resolve({ data: id ? backend.row(id) : null, error: null });
                    },
                    order: () => query,
                    gt: (_: string, value: string) => {
                        filters.push((id) => id > value);
                        return query;
                    },
                    limit: (count: number) => {
                        const rows = [...copies]
                            .filter(([id, path]) => filters.every((keep) => keep(id, path)))
                            .map(([id]) => ({ id }))
                            .sort((a, b) => a.id.localeCompare(b.id));
                        return Promise.resolve({ data: rows.slice(0, Math.min(count, 1000)), error: null });
                    },
                    upsert: () => Promise.resolve({ error: null }),
                };
                return query;
            },
            storage: {
                from: () => ({
                    upload: (path: string) => {
                        backend.onBackupUpload();
                        files.set(path, 'backup');
                        return Promise.resolve({ error: null });
                    },
                    copy: (from: string, to: string) => {
                        files.set(to, files.get(from) ?? '');
                        return Promise.resolve({ error: null });
                    },
                    download: (path: string) => {
                        const text = files.get(path);
                        return Promise.resolve(
                            text === undefined
                                ? { data: null, error: { message: 'Object not found' } }
                                : { data: new Blob([text]), error: null },
                        );
                    },
                    createSignedUrl: (path: string) =>
                        Promise.resolve({ data: { signedUrl: `signed:${path}` }, error: null }),
                }),
            },
            rpc: (name: string, args: { p_copy?: string }) => {
                rpcs.push(name);
                if (name === 'repoint_copy_pdf' && args.p_copy) {
                    copies.set(args.p_copy, `${args.p_copy}/original.pdf`);
                    revs.set(args.p_copy, (revs.get(args.p_copy) ?? 0) + (repointBumpsRev ? 1 : 0));
                }
                return thenable(
                    { data: null, error: null },
                    { single: () => Promise.resolve({ data: doc({ content_rev: 1 }), error: null }) },
                );
            },
        },
    };
    return backend;
};

describe('replaceDocumentPdf', () => {
    it.each([true, false])(
        'commits replacement server-side even with a stale private path (shared path known: %s)',
        async (known) => {
            const sharedPath = `00000000-0000-0000-0000-000000000000/${'a'.repeat(64)}.pdf`;
            const d = known ? doc({ storage_path: sharedPath }) : doc();
            const privatePath = `${d.id}/original.pdf`;
            const calls = makeStub({ updatedRow: doc({ storage_path: privatePath, content_rev: 1 }) });
            const updated = await replaceDocumentPdf(d, new ArrayBuffer(4), new Uint8Array([1, 2, 3]));
            expect(vi.mocked(uploadPdfToStorage)).toHaveBeenCalledWith(privatePath, expect.anything(), undefined);
            expect(calls.rpc).toHaveBeenCalledWith('commit_pdf_replacement', { p_document_id: d.id, p_content_rev: 0 });
            expect(updated.storage_path).toBe(privatePath);
            expect(calls.upload.mock.calls.every(([path]) => path !== sharedPath)).toBe(true);
        },
    );

    it('backs up the original once, uploads the replacement, bumps content_rev, refreshes the cache', async () => {
        const calls = makeStub({ updatedRow: doc({ content_rev: 1 }) });
        const d = doc();
        const original = new TextEncoder().encode('original').buffer as ArrayBuffer;
        const updated = await replaceDocumentPdf(d, original, new TextEncoder().encode('cleaned'));

        expect(calls.upload).toHaveBeenCalledWith(
            `${d.id}/pre-import-original.pdf`,
            expect.objectContaining({ upsert: false }),
        );
        expect(vi.mocked(uploadPdfToStorage)).toHaveBeenCalledWith(d.storage_path, expect.anything(), undefined);
        expect(calls.rpc).toHaveBeenCalledWith('commit_pdf_replacement', { p_document_id: d.id, p_content_rev: 0 });
        expect(updated.content_rev).toBe(1);

        const cached = await getDb().pdfCache.get(d.id);
        expect(cached?.contentRev).toBe(1);
        expect(new TextDecoder().decode(cached?.bytes as ArrayBuffer)).toBe('cleaned');

        expect(calls.upsert).toHaveBeenCalledWith(
            'document_imports',
            expect.objectContaining({ status: 'imported' }),
            expect.anything(),
        );
    });

    it('tolerates an existing backup (first import wins)', async () => {
        makeStub({ backupError: 'The resource already exists', updatedRow: doc({ content_rev: 2 }) });
        const d = doc({ content_rev: 1 });
        const updated = await replaceDocumentPdf(
            d,
            new TextEncoder().encode('original').buffer as ArrayBuffer,
            new TextEncoder().encode('cleaned2'),
        );
        expect(updated.content_rev).toBe(2);
    });

    it('moves each copy on the original’s own PDF onto its own file before uploading over it', async () => {
        const d = doc();
        const calls = makeStub({ copyRows: [{ id: 'copy-a' }, { id: 'copy-b' }], updatedRow: doc({ content_rev: 1 }) });
        vi.mocked(uploadPdfToStorage).mockImplementationOnce(async (path) => {
            calls.events.push(`upload:${path}`);
        });
        await replaceDocumentPdf(d, new ArrayBuffer(4), new Uint8Array([1, 2, 3]));
        expect(calls.events).toEqual([
            `storage:copy:${d.id}/original.pdf->copy-a/original.pdf`,
            'rpc:repoint_copy_pdf:copy-a',
            `storage:copy:${d.id}/original.pdf->copy-b/original.pdf`,
            'rpc:repoint_copy_pdf:copy-b',
            `upload:${d.id}/original.pdf`,
        ]);
    });

    it('treats a copy’s file that already exists as moved, and still repoints it', async () => {
        const d = doc();
        const calls = makeStub({
            copyRows: [{ id: 'copy-a' }],
            copyError: 'The resource already exists',
            updatedRow: doc({ content_rev: 1 }),
        });
        await replaceDocumentPdf(d, new ArrayBuffer(4), new Uint8Array([1, 2, 3]));
        expect(calls.events).toContain('rpc:repoint_copy_pdf:copy-a');
        expect(vi.mocked(uploadPdfToStorage)).toHaveBeenCalledWith(
            `${d.id}/original.pdf`,
            expect.anything(),
            undefined,
        );
    });

    it('uploads nothing when a copy cannot be moved, so no copy points at a replaced file', async () => {
        const calls = makeStub({ copyRows: [{ id: 'copy-a' }], copyError: 'permission denied' });
        vi.mocked(uploadPdfToStorage).mockClear();
        await expect(replaceDocumentPdf(doc(), new ArrayBuffer(4), new Uint8Array([1, 2, 3]))).rejects.toThrow(
            /permission denied/,
        );
        expect(vi.mocked(uploadPdfToStorage)).not.toHaveBeenCalled();
        expect(calls.rpc).not.toHaveBeenCalledWith('repoint_copy_pdf', expect.anything());
        expect(calls.rpc).not.toHaveBeenCalledWith('commit_pdf_replacement', expect.anything());
    });

    it('uploads nothing when a copy cannot be repointed', async () => {
        makeStub({
            copyRows: [{ id: 'copy-a' }],
            rpcAnswer: { data: null, error: { message: 'The copy’s own PDF is missing' } },
        });
        vi.mocked(uploadPdfToStorage).mockClear();
        await expect(replaceDocumentPdf(doc(), new ArrayBuffer(4), new Uint8Array([1, 2, 3]))).rejects.toThrow(
            /own PDF is missing/,
        );
        expect(vi.mocked(uploadPdfToStorage)).not.toHaveBeenCalled();
    });

    it('keeps the PDF of a student assigned while the original backup uploads', async () => {
        const d = doc();
        const backend = fakeCopiesBackend(d.id, []);
        backend.onBackupUpload = () => backend.assign('copy-late');
        vi.mocked(getSupabase).mockReturnValue(backend.client as never);
        vi.mocked(uploadPdfToStorage).mockImplementation(backend.upload);

        await replaceDocumentPdf(d, new ArrayBuffer(4), new TextEncoder().encode('after'));

        expect(backend.read('copy-late')).toBe('before');
        expect(backend.files.get(`${d.id}/original.pdf`)).toBe('after');
    });

    it('keeps every PDF when the teacher has accumulated more copies than one REST page', async () => {
        const d = doc();
        const ids = Array.from({ length: 1001 }, (_, n) => `copy-${String(n).padStart(4, '0')}`);
        const backend = fakeCopiesBackend(d.id, ids);
        vi.mocked(getSupabase).mockReturnValue(backend.client as never);
        vi.mocked(uploadPdfToStorage).mockImplementation(backend.upload);

        await replaceDocumentPdf(d, new ArrayBuffer(4), new TextEncoder().encode('after'));

        expect(ids.filter((id) => backend.read(id) !== 'before')).toEqual([]);
        expect(backend.files.get(`${d.id}/original.pdf`)).toBe('after');
    });

    it('stops when the server keeps refusing the overwrite', async () => {
        const d = doc();
        const backend = fakeCopiesBackend(d.id, []);
        let late = 0;
        backend.onUpload = () => backend.assign(`copy-late-${(late += 1)}`);
        vi.mocked(getSupabase).mockReturnValue(backend.client as never);
        vi.mocked(uploadPdfToStorage).mockImplementation(backend.upload);

        await expect(replaceDocumentPdf(d, new ArrayBuffer(4), new TextEncoder().encode('after'))).rejects.toThrow(
            /copy still reads/,
        );
        expect(backend.files.get(`${d.id}/original.pdf`)).toBe('before');
        expect(backend.rpcs).not.toContain('commit_pdf_replacement');
    });

    it('fails hard when the backup fails for real reasons', async () => {
        makeStub({ backupError: 'permission denied' });
        await expect(replaceDocumentPdf(doc(), new ArrayBuffer(4), new Uint8Array([1, 2, 3]))).rejects.toThrow(
            /backup/,
        );
    });
});

describe('reading a copy whose original was replaced', () => {
    const text = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);
    const original = doc();
    const heldCopy = doc({ id: 'copy-a', storage_path: original.storage_path, copy_kind: 'student' });

    const replaceWithCopy = async (repointBumpsRev: boolean) => {
        const backend = fakeCopiesBackend(original.id, [heldCopy.id], { repointBumpsRev });
        vi.mocked(getSupabase).mockReturnValue(backend.client as never);
        vi.mocked(uploadPdfToStorage).mockImplementation(backend.upload);
        await replaceDocumentPdf(original, new ArrayBuffer(4), new TextEncoder().encode('after'));
        return { backend, fresh: { ...heldCopy, ...backend.row(heldCopy.id) } };
    };

    it.each([true, false])(
        'reads the copy’s own PDF through a row held from before the replacement, and reopens it (revision bumped: %s)',
        async (repointBumpsRev) => {
            const { backend, fresh } = await replaceWithCopy(repointBumpsRev);

            const read = text(await loadDocumentBytes(heldCopy, { userId: 'user-1', role: 'owner' }));
            const reopen = text(await loadDocumentBytes(fresh, { userId: 'user-1', role: 'owner' }));

            expect({ stored: backend.read(heldCopy.id), read, reopen }).toEqual({
                stored: 'before',
                read: 'before',
                reopen: 'before',
            });
        },
    );

    it.each([true, false])(
        'opens a copy held from before the replacement from its own bytes, not a stream of the replaced PDF (revision bumped: %s)',
        async (repointBumpsRev) => {
            const { backend, fresh } = await replaceWithCopy(repointBumpsRev);
            cancelBackgroundPdfCache();

            const source = await loadDocumentSource(heldCopy, { userId: 'user-1', role: 'owner' });
            const reopen = text(await loadDocumentBytes(fresh, { userId: 'user-1', role: 'owner' }));

            expect({
                path: source.doc.storage_path,
                opened: source.bytes ? text(source.bytes) : backend.files.get(source.url.replace(/^signed:/, '')),
                reopen,
            }).toEqual({
                path: fresh.storage_path,
                opened: 'before',
                reopen: 'before',
            });
        },
    );

    it('opens a copy whose original is replaced while it is being read from its own bytes', async () => {
        const backend = fakeCopiesBackend(original.id, [heldCopy.id]);
        const storageFrom = backend.client.storage.from;
        let replacing: Promise<unknown> | null = null;
        backend.client.storage.from = () => {
            const bucket = storageFrom();
            return {
                ...bucket,
                download: async (path: string) => {
                    if (path === original.storage_path && !replacing) {
                        replacing = replaceDocumentPdf(original, new ArrayBuffer(4), new TextEncoder().encode('after'));
                        await replacing;
                    }
                    return bucket.download(path);
                },
                createSignedUrl: async (path: string) => {
                    replacing ??= replaceDocumentPdf(original, new ArrayBuffer(4), new TextEncoder().encode('after'));
                    await replacing;
                    return bucket.createSignedUrl(path);
                },
            };
        };
        vi.mocked(getSupabase).mockReturnValue(backend.client as never);
        vi.mocked(uploadPdfToStorage).mockImplementation(backend.upload);

        const source = await loadDocumentSource(heldCopy, { userId: 'user-1', role: 'owner' });
        const opened = source.bytes
            ? text(source.bytes)
            : backend.files.get(String(source.url).replace(/^signed:/, ''));

        expect(opened).toBe('before');
    });

    it('reads a copy held from before the replacement when the replaced PDF is no longer readable to it', async () => {
        const { backend } = await replaceWithCopy(true);
        backend.files.delete(original.storage_path);

        const read = text(await loadDocumentBytes(heldCopy, { userId: 'user-1', role: 'owner' }));

        expect(read).toBe('before');
    });

    it('does not open the replaced PDF through a held row when the copy’s current row cannot be read', async () => {
        const { backend } = await replaceWithCopy(true);
        const rowLookupFails = {
            select: () => rowLookupFails,
            eq: () => rowLookupFails,
            maybeSingle: () => Promise.resolve({ data: null, error: { message: 'Failed to fetch' } }),
        };
        backend.client.from = () => rowLookupFails as never;

        const read = loadDocumentBytes(heldCopy, { userId: 'user-1', role: 'owner' }).then(text);
        const source = loadDocumentSource(heldCopy, { userId: 'user-1', role: 'owner' }).then((s) =>
            s.bytes ? text(s.bytes) : s.url,
        );

        await expect(read).rejects.toThrow(/copy/);
        await expect(source).rejects.toThrow(/copy/);
        expect(await getCachedPdf(heldCopy.id)).toBeNull();
    });

    it.each([true, false])(
        'opens and keeps a copy of an IMSLP score from its immutable shared PDF when the copy’s row cannot be read (URL signed: %s)',
        async (signs) => {
            const imslpCopy = doc({
                id: 'copy-imslp',
                storage_path: `00000000-0000-0000-0000-000000000000/${'a'.repeat(64)}.pdf`,
                copy_kind: 'student',
            });
            const rowLookupFails = {
                select: () => rowLookupFails,
                eq: () => rowLookupFails,
                maybeSingle: () => Promise.resolve({ data: null, error: { message: 'Failed to fetch' } }),
            };
            vi.mocked(getSupabase).mockReturnValue({
                from: () => rowLookupFails,
                storage: {
                    from: () => ({
                        download: () => Promise.resolve({ data: new Blob(['preserved']), error: null }),
                        createSignedUrl: (path: string) =>
                            Promise.resolve(
                                signs
                                    ? { data: { signedUrl: `signed:${path}` }, error: null }
                                    : { data: null, error: { message: 'Failed to fetch' } },
                            ),
                    }),
                },
            } as never);

            const source = await loadDocumentSource(imslpCopy, { userId: 'user-1', role: 'owner' });
            await cacheDocumentBytes(imslpCopy, new TextEncoder().encode('preserved').buffer as ArrayBuffer);
            const cached = await getCachedPdf(imslpCopy.id);

            expect({
                opened: source.bytes ? text(source.bytes) : source.url,
                cached: cached && text(await readCachedPdfBytes(cached.bytes)),
            }).toEqual({
                opened: signs ? `signed:${imslpCopy.storage_path}` : 'preserved',
                cached: 'preserved',
            });
        },
    );

    it('does not store bytes read through the held row as the copy’s, from a viewer’s finished stream', async () => {
        await replaceWithCopy(true);

        await cacheDocumentBytes(heldCopy, new TextEncoder().encode('after').buffer, { userId: 'user-1' });

        expect(await getCachedPdf(heldCopy.id)).toBeNull();
    });

    describe('an assigned IMSLP copy whose assignment moved onto its own newer PDF', () => {
        const imslpPath = `00000000-0000-0000-0000-000000000000/${'b'.repeat(64)}.pdf`;
        const assigned = doc({ id: 'copy-imslp', storage_path: imslpPath, copy_kind: 'student' });
        const stamp = { userId: 'user-1', role: 'owner' } as const;
        const encode = (value: string) => new TextEncoder().encode(value);
        const cachedCopy = async () => {
            const cached = await getCachedPdf(assigned.id);
            return cached && { bytes: text(await readCachedPdfBytes(cached.bytes)), rev: cached.contentRev };
        };

        const assignedImslpCopy = () => {
            const files = new Map([[imslpPath, 'imslp']]);
            const server = {
                row: { storage_path: imslpPath, content_rev: 0 },
                rowLookupFails: false,
                storageFails: false,
                onDownload: (): Promise<void> | void => undefined,
                files,
            };
            const storageDown = { data: null, error: { message: 'Failed to fetch' } };
            const rows = {
                select: () => rows,
                eq: () => rows,
                order: () => rows,
                gt: () => rows,
                limit: () => Promise.resolve({ data: [], error: null }),
                maybeSingle: () =>
                    Promise.resolve(
                        server.rowLookupFails
                            ? { data: null, error: { message: 'Failed to fetch' } }
                            : { data: { ...server.row }, error: null },
                    ),
                upsert: () => Promise.resolve({ error: null }),
            };
            vi.mocked(getSupabase).mockReturnValue({
                from: () => rows,
                storage: {
                    from: () => ({
                        upload: (path: string) => {
                            files.set(path, 'backup');
                            return Promise.resolve({ error: null });
                        },
                        download: async (path: string) => {
                            await server.onDownload();
                            const file = files.get(path);
                            return server.storageFails
                                ? storageDown
                                : file === undefined
                                  ? { data: null, error: { message: 'Object not found' } }
                                  : { data: new Blob([file]), error: null };
                        },
                        createSignedUrl: (path: string) =>
                            Promise.resolve(
                                server.storageFails
                                    ? storageDown
                                    : { data: { signedUrl: `signed:${path}` }, error: null },
                            ),
                    }),
                },
                rpc: () => {
                    server.row = { storage_path: `${assigned.id}/original.pdf`, content_rev: 1 };
                    return thenable(
                        { data: null, error: null },
                        { single: () => Promise.resolve({ data: { ...assigned, ...server.row }, error: null }) },
                    );
                },
            } as never);
            vi.mocked(uploadPdfToStorage).mockImplementation(async (path: string, file: Blob) => {
                files.set(path, await file.text());
            });
            return server;
        };

        const cleanTheCopy = () => replaceDocumentPdf(assigned, encode('imslp').buffer, encode('student-cleaned'));

        it.each([
            ['completed', false],
            ['completed', true],
            ['abandoned', false],
            ['abandoned', true],
        ] as const)(
            'preserves the current offline PDF after its older IMSLP download is %s (copy row lookup fails: %s)',
            async (end, rowLookupFails) => {
                const server = assignedImslpCopy();
                let finish: (bytes: ArrayBuffer) => void = () => undefined;
                const complete = new Promise<ArrayBuffer>((resolve) => {
                    finish = resolve;
                });
                if (end === 'abandoned') {
                    cacheStreamedDocument(assigned, { complete, abort: vi.fn() }, stamp);
                }

                const current = await cleanTheCopy();
                const before = await cachedCopy();
                server.rowLookupFails = rowLookupFails;
                if (end === 'completed') {
                    await cacheDocumentBytes(assigned, encode('imslp').buffer as ArrayBuffer, stamp);
                } else {
                    finish(encode('imslp').buffer as ArrayBuffer);
                    await new Promise((resolve) => setTimeout(resolve, 0));
                }

                expect({ current: current.content_rev, before, after: await cachedCopy() }).toEqual({
                    current: 1,
                    before: { bytes: 'student-cleaned', rev: 1 },
                    after: { bytes: 'student-cleaned', rev: 1 },
                });
            },
        );

        it.each([true, false])(
            'reads the newer private PDF through a held IMSLP row (old IMSLP object readable: %s)',
            async (imslpReadable) => {
                const server = assignedImslpCopy();
                await cleanTheCopy();
                memCache.delete(assigned.id);
                if (!imslpReadable) {
                    server.files.delete(imslpPath);
                }

                const source = await loadDocumentSource(assigned, stamp);
                const read = text(await loadDocumentBytes(assigned, stamp));

                expect({
                    opened: source.bytes
                        ? text(source.bytes)
                        : server.files.get(String(source.url).replace(/^signed:/, '')),
                    read,
                    cached: await cachedCopy(),
                }).toEqual({
                    opened: 'student-cleaned',
                    read: 'student-cleaned',
                    cached: { bytes: 'student-cleaned', rev: 1 },
                });
            },
        );

        it.each([false, true])(
            'follows the moved row with an older offline IMSLP copy (warm-open bytes: %s)',
            async (warm) => {
                const server = assignedImslpCopy();
                await cacheDocumentBytes(assigned, encode('imslp').buffer as ArrayBuffer, stamp);
                const privatePath = `${assigned.id}/original.pdf`;
                server.files.set(privatePath, 'private');
                server.row = { storage_path: privatePath, content_rev: 1 };
                const preloaded = warm
                    ? { bytes: encode('imslp').buffer as ArrayBuffer, contentRev: 0, archivedAt: null }
                    : undefined;

                const source = await loadDocumentSource(assigned, { ...stamp, preloaded });
                const read = text(await loadDocumentBytes(assigned, { ...stamp, preloaded }));

                expect({
                    open: source.bytes ? text(source.bytes) : server.files.get(source.url.replace(/^signed:/, '')),
                    read,
                }).toEqual({ open: 'private', read: 'private' });
            },
        );

        it('recovers the private PDF after a moved-row download temporarily fails', async () => {
            const server = assignedImslpCopy();
            await cacheDocumentBytes(assigned, encode('old IMSLP').buffer as ArrayBuffer, stamp);
            const privatePath = `${assigned.id}/original.pdf`;
            server.files.set(privatePath, 'new private');
            server.row = { storage_path: privatePath, content_rev: 1 };
            server.storageFails = true;

            const fallback = await loadDocumentSource(assigned, stamp);
            server.storageFails = false;
            const recovered = await loadDocumentSource(fallback.doc, {
                ...stamp,
                preloaded: {
                    bytes: fallback.bytes!,
                    contentRev: fallback.doc.content_rev ?? 0,
                    archivedAt: fallback.doc.archived_at,
                },
            });

            expect({
                fallback: {
                    bytes: fallback.bytes && text(fallback.bytes),
                    path: fallback.doc.storage_path,
                    rev: fallback.doc.content_rev,
                },
                recovered: recovered.bytes
                    ? text(recovered.bytes)
                    : server.files.get(recovered.url.replace(/^signed:/, '')),
            }).toEqual({
                fallback: { bytes: 'old IMSLP', path: imslpPath, rev: 0 },
                recovered: 'new private',
            });
        });

        it('reports the revision that supplied fallback bytes another open cached during the download', async () => {
            const server = assignedImslpCopy();
            await cacheDocumentBytes(assigned, encode('old IMSLP').buffer as ArrayBuffer, stamp);
            const privatePath = `${assigned.id}/original.pdf`;
            const moved = { ...assigned, storage_path: privatePath, content_rev: 1 };
            server.row = { storage_path: privatePath, content_rev: 1 };
            server.storageFails = true;
            let started!: () => void;
            const downloadStarted = new Promise<void>((resolve) => (started = resolve));
            let release!: () => void;
            server.onDownload = () => {
                started();
                return new Promise<void>((resolve) => (release = resolve));
            };

            const opening = loadDocumentSource(moved, stamp);
            await downloadStarted;
            await cacheDocumentBytes(moved, encode('private-r1').buffer as ArrayBuffer, stamp);
            release();
            const opened = await opening;

            expect({
                openedBytes: opened.bytes && text(opened.bytes),
                path: opened.doc.storage_path,
                revision: opened.doc.content_rev,
            }).toEqual({ openedBytes: 'private-r1', path: privatePath, revision: 1 });
        });
    });
});

describe('deleteDocument', () => {
    it('lets the score’s held ink go: the user’s own delete is their choice (decision 65(1))', async () => {
        makeStub({ listNames: ['original.pdf'] });
        heldInk.close.mockClear();
        heldInk.forget.mockClear();
        const d = doc();
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(heldInk.forget).toHaveBeenCalledWith(d.id);
        expect(heldInk.close).not.toHaveBeenCalled();
    });

    it('a purge for lost access keeps the held ink for Export or Discard (decision 65(1))', async () => {
        heldInk.close.mockClear();
        heldInk.forget.mockClear();
        await purgeLocalDocument('lost-doc');
        expect(heldInk.close).toHaveBeenCalledWith('lost-doc');
        expect(heldInk.forget).not.toHaveBeenCalled();
    });

    it('removes every object in the folder (import backups included)', async () => {
        const calls = makeStub({ listNames: ['original.pdf', 'pre-import-original.pdf'] });
        const d = doc();
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', [
            `${d.id}/original.pdf`,
            `${d.id}/pre-import-original.pdf`,
        ]);
    });

    it('removes the published covers along with the PDF', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], thumbListNames: ['0.jpg', '2.jpg'] });
        const d = doc();
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(calls.removeFrom).toHaveBeenCalledWith('thumbnails', [`${d.id}/0.jpg`, `${d.id}/2.jpg`]);
    });

    it('does not touch the thumbnails bucket when nothing was ever published', async () => {
        const calls = makeStub({ listNames: ['original.pdf'] });
        await (
            await deleteDocument(doc())
        ).storageCleanup;
        expect(calls.removeFrom).not.toHaveBeenCalledWith('thumbnails', expect.anything());
    });

    it('removes the stamped cover when list returns empty', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], thumbListNames: [] });
        const d = doc({ thumb_rev: 2 });
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(calls.removeFrom).toHaveBeenCalledWith('thumbnails', [`${d.id}/2.jpg`]);
    });

    /**
     * The producer half of the library-cache contract: the epoch moves at
     * the attempt edge, BEFORE the server write (so a bootstrap racing it is
     * outranked), and again at the commit edge (so a bootstrap dispatched
     * mid-write is outranked too). A refused delete takes only the attempt
     * edge: it must not look like a committed mutation.
     */
    it('bumps the epoch on both edges of a successful delete', async () => {
        makeStub();
        const before = libraryMutationEpoch();
        await (
            await deleteDocument(doc())
        ).storageCleanup;
        expect(libraryMutationEpoch()).toBe(before + 2);
        expect(libraryListClear).not.toHaveBeenCalled();
    });

    it('keeps the library snapshots when the delete is refused', async () => {
        makeStub({ deleteError: 'permission denied' });
        const before = libraryMutationEpoch();
        await expect(deleteDocument(doc())).rejects.toThrow('Could not delete');
        expect(libraryMutationEpoch()).toBe(before + 1);
        expect(libraryListClear).not.toHaveBeenCalled();
    });

    it('drops the cached thumbnail along with the other local caches', async () => {
        makeStub();
        const d = doc();
        await getDb().thumbnails.put({
            docId: d.id,
            contentRev: 0,
            maxSide: 512,
            blob: new Blob(['png'], { type: 'image/png' }),
            width: 181,
            height: 256,
            createdAt: '2026-08-01T00:00:00Z',
        });
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(memThumbs.has(d.id)).toBe(false);
    });
});

describe('leaveSharedDocument', () => {
    const stubRpc = (error: { message: string; details?: string } | null) => {
        const rpc = vi.fn(() => Promise.resolve({ data: null, error }));
        vi.mocked(getSupabase).mockReturnValue({ rpc } as never);
        return rpc;
    };

    it('leaves on the server, then purges this device’s copy, moving the epoch on both edges', async () => {
        const rpc = stubRpc(null);
        const d = doc({ owner_id: 'someone-else' });
        await putCache({ docId: d.id, bytes: new ArrayBuffer(4), title: d.title, cachedAt: 'x', userId: 'user-1' });
        const before = libraryMutationEpoch();

        await leaveSharedDocument(d.id);

        expect(rpc).toHaveBeenCalledWith('leave_document', { p_document: d.id });
        expect(memCache.has(d.id)).toBe(false);
        expect(libraryMutationEpoch()).toBe(before + 2);
    });

    it('keeps the cached copy when the server refuses, and explains an assigned score', async () => {
        stubRpc({ message: 'this score was assigned by your teacher', details: '{"code":"assigned_score"}' });
        const d = doc({ owner_id: 'teacher-9' });
        await putCache({ docId: d.id, bytes: new ArrayBuffer(4), title: d.title, cachedAt: 'x', userId: 'user-1' });
        const before = libraryMutationEpoch();

        await expect(leaveSharedDocument(d.id)).rejects.toThrow('Your teacher assigned this score');

        expect(memCache.has(d.id)).toBe(true);
        expect(libraryMutationEpoch()).toBe(before + 1);
    });
});

describe('deleteDocument ordering (row first, bytes after)', () => {
    it('keeps the shared original when deleting a library reference and its private backups', async () => {
        const sharedPath = `00000000-0000-0000-0000-000000000000/${'b'.repeat(64)}.pdf`;
        const d = doc({ storage_path: sharedPath });
        const calls = makeStub({ listNames: ['pre-import-original.pdf'] });
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', [`${d.id}/pre-import-original.pdf`]);
        expect(calls.remove.mock.calls.every(([paths]) => !paths.includes(sharedPath))).toBe(true);
        expect(calls.events).toContain('tombstone:finish');
    });

    it('deletes the row before any stored file is touched, then has the server clear the tombstone', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], thumbListNames: ['0.jpg'] });
        await (
            await deleteDocument(doc())
        ).storageCleanup;
        expect(calls.events).toEqual([
            'row:delete',
            'storage:remove:scores',
            'storage:remove:thumbnails',
            'tombstone:finish',
        ]);
        expect(calls.rpc).toHaveBeenCalledWith('finish_document_storage_cleanup', { p_document_id: doc().id });
    });

    it('reports the folder not yet empty when the server keeps the tombstone (files remain)', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const calls = makeStub({ listNames: ['original.pdf'], tombstoneCleared: false });
        const { storageCleanup } = await deleteDocument(doc());
        await expect(storageCleanup).resolves.toBe(false);
        expect(calls.events).toContain('tombstone:finish');
        expect(calls.events).not.toContain('tombstone:delete');
        warn.mockRestore();
    });

    it('leaves the PDF alone when the row delete fails, so the score still opens', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], deleteError: 'network down' });
        await expect(deleteDocument(doc())).rejects.toThrow('Could not delete: network down');
        expect(calls.remove).not.toHaveBeenCalled();
    });

    it('treats a zero-row delete of a still-visible score as refused and touches nothing', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], deletedRows: 0, stillVisible: true });
        const before = libraryMutationEpoch();
        await expect(deleteDocument(doc())).rejects.toThrow(/only the score’s owner/);
        expect(calls.remove).not.toHaveBeenCalled();
        expect(libraryMutationEpoch()).toBe(before + 1);
    });

    it('finishes the cleanup when another device already deleted the row', async () => {
        const calls = makeStub({ listNames: ['original.pdf'], deletedRows: 0, stillVisible: false });
        const d = doc();
        await putCache({ docId: d.id, bytes: new ArrayBuffer(4), title: 'Sonata', cachedAt: 'x' });
        await (
            await deleteDocument(d)
        ).storageCleanup;
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', [`${d.id}/original.pdf`]);
        expect(memCache.has(d.id)).toBe(false);
    });

    it('still reports success when the storage cleanup fails, keeping the tombstone for a retry', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const calls = makeStub({ listNames: ['original.pdf'], removeError: 'storage unavailable' });
        const before = libraryMutationEpoch();
        const { storageCleanup } = await deleteDocument(doc());
        await expect(storageCleanup).resolves.toBe(false);
        expect(libraryMutationEpoch()).toBe(before + 2);
        expect(calls.events).not.toContain('tombstone:finish');
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('keeps the tombstone when Storage silently removed nothing', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const calls = makeStub({ listNames: ['original.pdf', 'pre-import-original.pdf'], removeRefused: true });
        await (
            await deleteDocument(doc())
        ).storageCleanup;
        expect(calls.events).not.toContain('tombstone:finish');
        warn.mockRestore();
    });

    it('reclaims the other files and asks the server to finish when only a PDF a copy shares is left', async () => {
        const calls = makeStub({
            listNames: ['original.pdf', 'pre-import-original.pdf'],
            removeKeeps: ['original.pdf'],
        });
        const d = doc();
        const { storageCleanup } = await deleteDocument(d);
        await expect(storageCleanup).resolves.toBe(true);
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', [
            `${d.id}/original.pdf`,
            `${d.id}/pre-import-original.pdf`,
        ]);
        expect(calls.rpc).toHaveBeenCalledWith('finish_document_storage_cleanup', { p_document_id: d.id });
    });

    it('keeps the tombstone when a backup survives beside the PDF', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const calls = makeStub({
            listNames: ['original.pdf', 'pre-import-original.pdf'],
            removeKeeps: ['original.pdf', 'pre-import-original.pdf'],
        });
        await expect((await deleteDocument(doc())).storageCleanup).resolves.toBe(false);
        expect(calls.events).not.toContain('tombstone:finish');
        warn.mockRestore();
    });

    it('keeps the tombstone when the folder cannot be re-listed to prove it empty', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const calls = makeStub({ listError: 'refused' });
        const d = doc();
        await (
            await deleteDocument(d)
        ).storageCleanup;
        // The stamped path is still removed even though the listing failed.
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', [d.storage_path]);
        expect(calls.events).not.toContain('tombstone:finish');
        warn.mockRestore();
    });
});

describe('deleteDocument does not wait on Storage', () => {
    it('resolves once the row is gone even while the storage cleanup hangs', async () => {
        const calls = makeStub({ listHangs: true });
        const d = doc();
        await putCache({ docId: d.id, bytes: new ArrayBuffer(4), title: 'Sonata', cachedAt: 'x' });
        const result = await deleteDocument(d);
        expect(calls.events).toEqual(['row:delete']);
        // The local half is finished before the dialog is told the delete is done.
        expect(memCache.has(d.id)).toBe(false);
        let settled = false;
        void result.storageCleanup.then(() => {
            settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        expect(calls.events).not.toContain('tombstone:finish');
    });
});

describe('purge of a re-created id', () => {
    beforeEach(() => {
        resetStorageCleanupSweep();
    });

    it('leaves a live score’s files alone and just drops the obsolete tombstone', async () => {
        const calls = makeStub({
            stillVisible: true,
            listNames: ['original.pdf'],
            tombstones: [{ document_id: 'doc-a', storage_path: 'doc-a/original.pdf', thumb_rev: 1 }],
        });
        await sweepPendingStorageCleanup('user-1');
        expect(calls.remove).not.toHaveBeenCalled();
        expect(calls.events).toEqual(['tombstone:finish']);
    });
});

describe('sweepPendingStorageCleanup', () => {
    beforeEach(() => {
        resetStorageCleanupSweep();
    });

    it('retries a bounded batch drawn from the candidates, not always the same oldest few', async () => {
        const tombstones = Array.from({ length: 30 }, (_, i) => ({
            document_id: `doc-${i}`,
            storage_path: `doc-${i}/original.pdf`,
            thumb_rev: null,
        }));
        const calls = makeStub({ tombstones });
        const random = vi.spyOn(Math, 'random');
        // Newest first: the draw, not the age order, picks the batch.
        tombstones.forEach((_, i) => random.mockReturnValueOnce(1 - i / 30));
        await sweepPendingStorageCleanup('user-1');
        random.mockRestore();
        const purged = calls.removeFrom.mock.calls.filter(([bucket]) => bucket === 'scores');
        expect(purged).toHaveLength(20);
        expect(purged[0]?.[1]).toEqual(['doc-29/original.pdf']);
        expect(purged.map(([, paths]) => paths)).not.toContainEqual(['doc-0/original.pdf']);
    });

    it('reaches an eligible folder behind a full page of folders held by copies', async () => {
        const held = Array.from({ length: 100 }, (_, i) => ({
            document_id: `held-${i}`,
            storage_path: `held-${i}/original.pdf`,
            thumb_rev: null,
            held_by_copies: true,
        }));
        const calls = makeStub({
            tombstones: [
                ...held,
                {
                    document_id: 'eligible',
                    storage_path: 'eligible/original.pdf',
                    thumb_rev: null,
                    held_by_copies: false,
                },
            ],
        });
        await sweepPendingStorageCleanup('user-1');
        const purged = calls.removeFrom.mock.calls.filter(([bucket]) => bucket === 'scores');
        expect(purged).toEqual([['scores', ['eligible/original.pdf']]]);
    });

    it('purges every leftover folder once per account per page load', async () => {
        const calls = makeStub({
            tombstones: [
                { document_id: 'doc-a', storage_path: 'doc-a/original.pdf', thumb_rev: null },
                { document_id: 'doc-b', storage_path: 'doc-b/original.pdf', thumb_rev: 3 },
            ],
        });
        await sweepPendingStorageCleanup('user-1');
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', ['doc-a/original.pdf']);
        expect(calls.removeFrom).toHaveBeenCalledWith('scores', ['doc-b/original.pdf']);
        expect(calls.removeFrom).toHaveBeenCalledWith('thumbnails', ['doc-b/3.jpg']);
        expect(calls.events.filter((e) => e === 'tombstone:finish')).toHaveLength(2);

        calls.removeFrom.mockClear();
        await sweepPendingStorageCleanup('user-1');
        expect(calls.removeFrom).not.toHaveBeenCalled();
    });
});

describe('fetchLibraryPage', () => {
    const row = doc({ id: 'd9', title: 'Zelda', updated_at: '2026-01-01T00:00:00.123456+00:00' });

    it('continues a recent page from (updated_at, id), passed back verbatim', async () => {
        const calls = makeStub({ rpcResult: { documents: [doc()], has_more: true } });
        const page = await fetchLibraryPage({ after: row, viewerId: 'u1' });
        expect(page).toEqual({ documents: [doc()], hasMore: true });
        expect(calls.rpc).toHaveBeenCalledWith('library_documents', {
            p_sort: 'recent',
            p_after_updated_at: '2026-01-01T00:00:00.123456+00:00',
            p_after_title: null,
            p_after_id: 'd9',
            p_query: null,
            p_tag_id: null,
            p_favorites_only: false,
            p_limit: 100,
        });
    });

    it('continues an A–Z page from (title, id) and sends the trimmed query and filters', async () => {
        const calls = makeStub();
        await fetchLibraryPage({
            sort: 'title',
            after: row,
            query: '  bach ',
            tagId: 't1',
            favoritesOnly: true,
            viewerId: 'u1',
        });
        expect(calls.rpc).toHaveBeenCalledWith(
            'library_documents',
            expect.objectContaining({
                p_sort: 'title',
                p_after_updated_at: null,
                p_after_title: 'Zelda',
                p_after_id: 'd9',
                p_query: 'bach',
                p_tag_id: 't1',
                p_favorites_only: true,
            }),
        );
    });

    it('pages over REST when the database predates library_documents', async () => {
        const calls = makeStub({
            rpcError: { code: 'PGRST202', message: 'Could not find the function' },
            restRows: [doc()],
        });
        const page = await fetchLibraryPage({ after: row, viewerId: 'u1' });
        expect(page).toEqual({ documents: [doc()], hasMore: false });
        expect(calls.or).toHaveBeenCalledWith(
            'updated_at.lt."2026-01-01T00:00:00.123456+00:00",and(updated_at.eq."2026-01-01T00:00:00.123456+00:00",id.lt.d9)',
        );
    });

    it("hides the viewer's own copies when Load more falls back to REST", async () => {
        const ownCopy = doc({ id: 'own-copy', owner_id: 'teacher-1', copy_kind: 'student' });
        const givenCopy = doc({ id: 'given-copy', owner_id: 'teacher-2', copy_kind: 'group' });
        const restUrls: URL[] = [];
        const fakeFetch = (input: RequestInfo | URL): Promise<Response> => {
            const url = new URL(String(input));
            if (url.pathname.endsWith('/rpc/library_documents')) {
                return Promise.resolve(
                    Response.json({ code: 'PGRST202', message: 'Could not find the function' }, { status: 404 }),
                );
            }
            restUrls.push(url);
            const hidesOwnCopies = url.searchParams.getAll('or').includes('(copy_kind.is.null,owner_id.neq.teacher-1)');
            return Promise.resolve(Response.json(hidesOwnCopies ? [givenCopy] : [ownCopy, givenCopy]));
        };
        const client = createClient('http://supabase.test', 'anon-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: fakeFetch as typeof fetch },
        });
        vi.mocked(getSupabase).mockReturnValue(client as never);

        const page = await fetchLibraryPage({ sort: 'recent', after: row, viewerId: 'teacher-1' });

        expect(page.documents.map((d) => d.id)).toEqual(['given-copy']);
        expect(restUrls).toHaveLength(1);
        expect(restUrls[0]?.searchParams.getAll('or')).toEqual([
            '(copy_kind.is.null,owner_id.neq.teacher-1)',
            '(updated_at.lt."2026-01-01T00:00:00.123456+00:00",and(updated_at.eq."2026-01-01T00:00:00.123456+00:00",id.lt.d9))',
        ]);
    });

    it('does not pretend a filtered search succeeded when the RPC is missing', async () => {
        makeStub({ rpcError: { code: 'PGRST202', message: 'Could not find the function' } });
        await expect(fetchLibraryPage({ query: 'bach', viewerId: 'u1' })).rejects.toThrow('Could not load scores');
    });

    it('surfaces any other RPC failure', async () => {
        makeStub({ rpcError: { code: '57014', message: 'timeout' } });
        await expect(fetchLibraryPage({ viewerId: 'u1' })).rejects.toThrow('Could not load scores: timeout');
    });
});

describe('listDocuments', () => {
    it('reports more when the server returns one row past the page', async () => {
        const rows = Array.from({ length: 101 }, (_, i) => doc({ id: `d${i}` }));
        const calls = makeStub({ restRows: rows });
        const page = await listDocuments();
        expect(page.documents).toHaveLength(100);
        expect(page.hasMore).toBe(true);
        expect(calls.or).not.toHaveBeenCalled();
    });

    it("hides the viewer's own copies, keeping copies they were given", async () => {
        const calls = makeStub({ restRows: [] });
        await listDocuments(null, 'teacher-1');
        expect(calls.or).toHaveBeenCalledWith('copy_kind.is.null,owner_id.neq.teacher-1');
    });
});

describe('loadDocumentBytes with progress', () => {
    const streamResponse = (parts: string[], contentLength: number | null) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const part of parts) {
                    controller.enqueue(encoder.encode(part));
                }
                controller.close();
            },
        });
        const headers = new Headers(contentLength === null ? {} : { 'content-length': String(contentLength) });
        return new Response(body, { status: 200, headers });
    };

    it('streams the download, reports progress, and caches the bytes', async () => {
        makeStub();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamResponse(['abc', 'defg'], 7));
        const progress: Array<{ loaded: number; total: number }> = [];
        const d = doc();
        const bytes = await loadDocumentBytes(d, { onProgress: (p) => progress.push(p) });
        expect(new TextDecoder().decode(bytes)).toBe('abcdefg');
        expect(fetchSpy).toHaveBeenCalledWith(`https://storage.test/sign/${d.storage_path}`);
        expect(progress[0]).toEqual({ loaded: 0, total: 7 });
        expect(progress).toContainEqual({ loaded: 3, total: 7 });
        expect(progress[progress.length - 1]).toEqual({ loaded: 7, total: 7 });
        expect(memCache.has(d.id)).toBe(true);
        fetchSpy.mockRestore();
    });

    it('still returns every byte when Content-Length understates the body', async () => {
        makeStub();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamResponse(['abc', 'defg'], 2));
        const bytes = await loadDocumentBytes(doc(), { onProgress: () => undefined });
        expect(new TextDecoder().decode(bytes)).toBe('abcdefg');
        expect(bytes.byteLength).toBe(7);
        fetchSpy.mockRestore();
    });

    it('trims the buffer to the bytes received when the length is unknown', async () => {
        makeStub();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamResponse(['abc'], null));
        const bytes = await loadDocumentBytes(doc(), { onProgress: () => undefined });
        expect(bytes.byteLength).toBe(3);
        fetchSpy.mockRestore();
    });

    it('reports an unknown total as 0 so the bar can go indeterminate', async () => {
        makeStub();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(streamResponse(['abc'], null));
        const progress: Array<{ loaded: number; total: number }> = [];
        await loadDocumentBytes(doc(), { onProgress: (p) => progress.push(p) });
        expect(progress).toContainEqual({ loaded: 3, total: 0 });
        fetchSpy.mockRestore();
    });

    it('throws a download error rather than returning nothing when there is no cached copy', async () => {
        makeStub();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 403 }));
        await expect(loadDocumentBytes(doc(), { onProgress: () => undefined })).rejects.toThrow(
            'Could not download score: HTTP 403',
        );
        fetchSpy.mockRestore();
    });
});

describe('uploadDocument commit edge', () => {
    const pdf = () => new File(['%PDF-1.4'], 'sonata.pdf', { type: 'application/pdf' });

    it('does not commit the library mutation until storage succeeds, and seeds the cache as owner', async () => {
        makeStub();
        const before = libraryMutationEpoch();
        vi.mocked(uploadPdfToStorage).mockImplementation(async () => {
            expect(libraryMutationEpoch()).toBe(before + 1);
            expect(libraryListClear).not.toHaveBeenCalled();
        });
        const { document } = await uploadDocument(pdf(), 'user-1');
        expect(libraryMutationEpoch()).toBe(before + 2);
        expect(libraryListClear).not.toHaveBeenCalled();
        const cached = await getDb().pdfCache.get(document.id);
        expect(cached?.myRole).toBe('owner');
        expect(cached?.userId).toBe('user-1');
    });

    it('commits after rolling back a row whose storage upload failed', async () => {
        const calls = makeStub();
        vi.mocked(uploadPdfToStorage).mockRejectedValueOnce(new Error('storage down'));
        const before = libraryMutationEpoch();
        await expect(uploadDocument(pdf(), 'user-1')).rejects.toThrow('storage down');
        expect(calls.delete).toHaveBeenCalledWith('documents');
        expect(libraryMutationEpoch()).toBe(before + 2);
        expect(libraryListClear).not.toHaveBeenCalled();
    });
});

describe('uploadDocument page count', () => {
    const pdf = (size = 8) => new File([new Uint8Array(size)], 'sonata.pdf', { type: 'application/pdf' });
    const overThreshold = 6 * 1024 * 1024 + 1;
    const gate = () => {
        let open: () => void = () => undefined;
        const opened = new Promise<void>((resolve) => {
            open = resolve;
        });
        return { open, opened };
    };
    /** Long enough for a count that was wrongly started to have reached pdf.js. */
    const settle = async () => {
        await Promise.all([import('pdfjs-dist'), import('@/features/viewer/pdf/pdfDocumentOptions')]);
        await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const countStarted = vi.fn();

    beforeEach(() => {
        countStarted.mockReset();
        pdfjs.pages = 3;
        pdfjs.gate = { opened: countStarted, release: Promise.resolve() };
        resetViewerHandoff();
    });
    afterEach(() => {
        pdfjs.pages = null;
        pdfjs.gate = null;
        cacheGate.put = null;
        resetViewerHandoff();
    });

    it('counts a small file while it uploads, and writes the count only once the upload succeeds', async () => {
        const calls = makeStub();
        const upload = gate();
        vi.mocked(uploadPdfToStorage).mockReturnValue(upload.opened);

        const uploading = uploadDocument(pdf(), 'user-1');
        await vi.waitFor(() => expect(countStarted).toHaveBeenCalledTimes(1));
        await settle();
        expect(calls.update).not.toHaveBeenCalled();
        expect(memCache.size).toBe(0);

        upload.open();
        const { document } = await uploading;
        expect(document.page_count).toBe(3);
        expect(calls.update).toHaveBeenCalledExactlyOnceWith('documents', { page_count: 3 });
        expect(countStarted).toHaveBeenCalledTimes(1);
    });

    it('does not read or count a large file until its upload has finished', async () => {
        const calls = makeStub();
        const upload = gate();
        vi.mocked(uploadPdfToStorage).mockReturnValue(upload.opened);
        const file = pdf(overThreshold);
        const read = vi.spyOn(file, 'arrayBuffer');

        const uploading = uploadDocument(file, 'user-1');
        await vi.waitFor(() => expect(uploadPdfToStorage).toHaveBeenCalled());
        await settle();
        expect(read).not.toHaveBeenCalled();
        expect(countStarted).not.toHaveBeenCalled();

        upload.open();
        await uploading;
        expect(countStarted).toHaveBeenCalledTimes(1);
        expect(calls.update).toHaveBeenCalledExactlyOnceWith('documents', { page_count: 3 });
    });

    it.each([
        ['the count succeeds', false],
        ['the file cannot be read', true],
    ])('a failed upload removes the row and leaves nothing behind when %s', async (_name, readFails) => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const calls = makeStub();
            const upload = gate();
            vi.mocked(uploadPdfToStorage).mockReturnValue(
                upload.opened.then(() => {
                    throw new Error('storage down');
                }),
            );
            const file = pdf();
            const read = vi.spyOn(file, 'arrayBuffer');
            if (readFails) {
                read.mockRejectedValue(new Error('file gone'));
            }

            const uploading = uploadDocument(file, 'user-1');
            const refused = expect(uploading).rejects.toThrow('storage down');
            await vi.waitFor(() => expect(read).toHaveBeenCalled());
            await settle();
            upload.open();
            await refused;
            await settle();

            expect(calls.delete).toHaveBeenCalledExactlyOnceWith('documents');
            expect(calls.update).not.toHaveBeenCalled();
            expect(memCache.size).toBe(0);
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('still opens a score whose pages could not be counted', async () => {
        const calls = makeStub();
        pdfjs.pages = null;
        const { document } = await uploadDocument(pdf(), 'user-1');
        expect(document.page_count).toBeNull();
        expect(calls.update).not.toHaveBeenCalled();
        const handoff = consumeViewerHandoff(document.id);
        expect(handoff?.doc.page_count).toBeNull();
        expect(handoff?.bytes?.byteLength).toBe(8);
        expect(memCache.has(document.id)).toBe(true);
    });

    it('never starts pdf.js for a refused insert', async () => {
        makeStub({ insertError: 'limit_reached', insertDetails: null });
        const file = pdf();
        const read = vi.spyOn(file, 'arrayBuffer');
        const err = await uploadDocument(file, 'user-1').catch((e: unknown) => e);
        await settle();
        expect(isLimitReachedError(err)).toBe(true);
        expect(read).not.toHaveBeenCalled();
        expect(countStarted).not.toHaveBeenCalled();
        expect(uploadPdfToStorage).not.toHaveBeenCalled();
    });

    it('logs a refused page_count write, and still resolves and caches', async () => {
        makeStub({ updateError: 'service unavailable' });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const { document } = await uploadDocument(pdf(), 'user-1');
            expect(warn).toHaveBeenCalledWith('Could not persist page_count', 'service unavailable');
            expect(memCache.has(document.id)).toBe(true);
        } finally {
            warn.mockRestore();
        }
    });

    it('waits for both the page_count write and the offline copy, started together', async () => {
        const update = gate();
        const cache = gate();
        const calls = makeStub({ updateGate: update.opened });
        cacheGate.put = cache.opened;
        const done = vi.fn();

        const uploading = uploadDocument(pdf(), 'user-1');
        void uploading.then(done);
        await vi.waitFor(() => expect(calls.update).toHaveBeenCalled());
        cache.open();
        // The offline copy lands while the update is still unanswered.
        await vi.waitFor(() => expect(memCache.size).toBe(1));
        await settle();
        expect(done).not.toHaveBeenCalled();
        update.open();
        await uploading;
    });

    it('does not return before the offline copy is written', async () => {
        const cache = gate();
        const calls = makeStub();
        cacheGate.put = cache.opened;
        const done = vi.fn();

        const uploading = uploadDocument(pdf(), 'user-1');
        void uploading.then(done);
        await vi.waitFor(() => expect(calls.update).toHaveBeenCalled());
        await settle();
        expect(done).not.toHaveBeenCalled();
        cache.open();
        const { document } = await uploading;
        expect(memCache.has(document.id)).toBe(true);
    });
});

describe('cloud-score cap refusal wording', () => {
    const pdf = () => new File(['%PDF-1.4'], 'sonata.pdf', { type: 'application/pdf' });

    it('quotes the owner’s own finite cap when the trigger’s DETAIL is missing', async () => {
        memEntitlements.set('user-1', {
            userId: 'user-1',
            entitlements: {
                user_id: 'user-1',
                tier: 'free',
                status: null,
                source: 'none',
                current_period_end: null,
                limits: FREE_LIMITS,
            },
        });
        makeStub({ insertError: 'limit_reached', insertDetails: null });
        const err = await uploadDocument(pdf(), 'user-1').catch((e: unknown) => e);
        expect(isLimitReachedError(err)).toBe(true);
        expect(isLimitReachedError(err) ? err.limit : 'n/a').toBe(FREE_LIMITS.cloud_scores);
    });

    it('does not claim the free cap for a paying owner when DETAIL is missing', async () => {
        memEntitlements.set('user-1', {
            userId: 'user-1',
            entitlements: {
                user_id: 'user-1',
                tier: 'teacher',
                status: 'active',
                source: 'subscription',
                current_period_end: '2999-01-01T00:00:00Z',
                limits: { ...FREE_LIMITS, cloud_scores: -1 },
            },
        });
        makeStub({ insertError: 'limit_reached', insertDetails: null });
        const err = await uploadDocument(pdf(), 'user-1').catch((e: unknown) => e);
        expect(isLimitReachedError(err) ? err.limit : 'n/a').toBeNull();
        expect(isLimitReachedError(err) ? err.tier : 'n/a').toBe('teacher');
        expect((err as Error).message).not.toMatch(/free cloud scores/);
    });
});

describe('importDocumentFromImslp', () => {
    const fallback = {
        ok: false as const,
        code: 'bot_check' as const,
        message: 'IMSLP requires a browser verification',
        openUrl: 'https://imslp.org/wiki/Special:ImagefromIndex/a.pdf',
        filename: 'a.pdf',
    };

    beforeEach(() => {
        vi.mocked(importImslpPdfToStorage).mockReset();
        pdfjs.pages = null;
        pdfjs.gate = null;
        performance.clearMarks();
    });

    const stored = async (req: { documentId: string }) => ({
        ok: true as const,
        filename: 'a.pdf',
        byteLength: 10,
        storagePath: `${req.documentId}/original.pdf`,
    });

    it('marks each phase after the Edge call: row read, download, offline copy, page count and its write', async () => {
        vi.mocked(importImslpPdfToStorage).mockImplementation(stored);
        pdfjs.pages = 3;
        const calls = makeStub({
            selectedRow: (id) => doc({ id, storage_path: `${id}/original.pdf`, page_count: null }),
        });

        await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);

        expect(calls.update).toHaveBeenCalled();
        expect(perfReport().map((row) => row.mark)).toEqual([
            'imslp-fetch-doc-done',
            'imslp-storage-dl-done',
            'imslp-dexie-put-done',
            'imslp-page-count-done',
            'imslp-page-count-db-done',
        ]);
    });

    it('keeps the import but marks no page-count write when the documents update returns an error', async () => {
        vi.mocked(importImslpPdfToStorage).mockImplementation(stored);
        pdfjs.pages = 3;
        const calls = makeStub({
            selectedRow: (id) => doc({ id, storage_path: `${id}/original.pdf`, page_count: null }),
            updateError: 'service unavailable',
        });

        const result = await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);

        expect(result.ok).toBe(true);
        expect(calls.update).toHaveBeenCalledWith('documents', { page_count: 3 });
        expect(perfReport().map((row) => row.mark)).not.toContain('imslp-page-count-db-done');
    });

    const fakePostgrestDocumentsClient = () => {
        makeStub();
        const stub = getSupabase();
        const rows = new Map<string, DocumentRow>();
        const ops: string[] = [];
        const patches: string[] = [];
        const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            const url = new URL(request.url);
            const id = url.searchParams.get('id')?.replace(/^eq\./, '') ?? '';
            const matched = rows.has(id) ? [rows.get(id) as DocumentRow] : [];
            const representation = request.headers.get('Prefer')?.includes('return=representation') ?? false;
            const answer = (body: unknown[]) => {
                if (request.headers.get('Accept')?.includes('application/vnd.pgrst.object+json')) {
                    return body.length === 1
                        ? Response.json(body[0])
                        : Response.json({ code: 'PGRST116', message: 'JSON object requested' }, { status: 406 });
                }
                return Response.json(body);
            };
            if (request.method === 'GET') {
                ops.push(`read ${matched.length}`);
                return answer(matched);
            }
            if (request.method === 'DELETE') {
                rows.delete(id);
                ops.push(`delete ${matched.length}`);
                return representation
                    ? answer(matched.map((row) => ({ id: row.id })))
                    : new Response(null, { status: 204 });
            }
            if (request.method === 'PATCH') {
                patches.push(url.pathname);
                const patch = (await request.json()) as Partial<DocumentRow>;
                const updated = matched.map((row) => ({ ...row, ...patch }));
                updated.forEach((row) => rows.set(row.id, row));
                ops.push(`update ${updated.length}`);
                return representation
                    ? answer(updated.map((row) => ({ id: row.id })))
                    : new Response(null, { status: 204 });
            }
            return new Response(null, { status: 405 });
        };
        const real = createClient('https://db.test', 'anon-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { fetch: transport },
        });
        vi.mocked(getSupabase).mockReturnValue({
            ...stub,
            from: (table: string) => (table === 'documents' ? real.from(table) : stub.from(table)),
        } as never);
        vi.mocked(importImslpPdfToStorage).mockImplementation(async (req) => {
            rows.set(
                req.documentId,
                doc({ id: req.documentId, storage_path: `${req.documentId}/original.pdf`, page_count: null }),
            );
            return stored(req);
        });
        return { rows, ops, patches };
    };

    const holdPageCount = () => {
        let opened = () => undefined as void;
        let release = () => undefined as void;
        const reached = new Promise<void>((resolve) => (opened = resolve));
        pdfjs.gate = { opened: () => opened(), release: new Promise<void>((resolve) => (release = resolve)) };
        return { reached, release: () => release() };
    };

    it('marks no page-count write when the score was deleted before its pages were counted', async () => {
        const { rows, ops, patches } = fakePostgrestDocumentsClient();
        const gate = holdPageCount();

        const importing = importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);
        await gate.reached;
        const [row] = [...rows.values()];
        const { storageCleanup } = await deleteDocument(row as DocumentRow);
        await storageCleanup;
        pdfjs.pages = 3;
        gate.release();
        const result = await importing;

        expect(ops).toEqual(['read 1', 'delete 1', 'read 0', 'update 0']);
        expect(rows.size).toBe(0);
        expect(result.ok).toBe(true);
        expect(perfReport().map((mark) => mark.mark)).not.toContain('imslp-page-count-db-done');
        expect(patches).toEqual(['/rest/v1/documents']);
    });

    it('marks the page-count write when the score is still there once its pages are counted', async () => {
        const { rows, ops, patches } = fakePostgrestDocumentsClient();
        pdfjs.pages = 3;

        const result = await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);

        expect(ops).toEqual(['read 1', 'update 1']);
        expect([...rows.values()].map((row) => row.page_count)).toEqual([3]);
        expect(result.ok).toBe(true);
        expect(
            perfReport()
                .map((mark) => mark.mark)
                .at(-1),
        ).toBe('imslp-page-count-db-done');
        expect(patches).toEqual(['/rest/v1/documents']);
    });

    it('marks no page-count write when pdf.js could not count the pages', async () => {
        vi.mocked(importImslpPdfToStorage).mockImplementation(stored);
        makeStub({ selectedRow: (id) => doc({ id, storage_path: `${id}/original.pdf`, page_count: null }) });

        await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);

        expect(perfReport().map((row) => row.mark)).toEqual([
            'imslp-fetch-doc-done',
            'imslp-storage-dl-done',
            'imslp-dexie-put-done',
            'imslp-page-count-done',
        ]);
    });

    it('creates no row itself: the function creates the score once the PDF is stored', async () => {
        vi.mocked(importImslpPdfToStorage).mockImplementation(async (req) => ({
            ok: true,
            filename: 'a.pdf',
            byteLength: 10,
            storagePath: `${req.documentId}/original.pdf`,
        }));
        // The read-back returns the row the function created.
        const calls = makeStub({
            selectedRow: (id) => doc({ id, storage_path: `${id}/original.pdf`, page_count: null }),
        });

        const result = await importDocumentFromImslp('a.pdf', 'Sonata (Composer)', 'user-1', true);

        expect(calls.insert).not.toHaveBeenCalled();
        const sent = vi.mocked(importImslpPdfToStorage).mock.calls[0]?.[0];
        expect(sent).toMatchObject({ filename: 'a.pdf', title: 'Sonata (Composer)', workTitle: 'Sonata (Composer)' });
        expect(result).toMatchObject({ ok: true, document: { id: sent?.documentId } });
    });

    it('hands a refused download to the fallback with nothing to roll back', async () => {
        vi.mocked(importImslpPdfToStorage).mockResolvedValue(fallback);
        const calls = makeStub();
        const before = libraryMutationEpoch();
        const result = await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);
        expect(result).toEqual({ ok: false, fallback });
        expect(calls.insert).not.toHaveBeenCalled();
        expect(calls.delete).not.toHaveBeenCalled();
        expect(calls.remove).not.toHaveBeenCalled();
        // Nothing committed: only the opening edge moved.
        expect(libraryMutationEpoch()).toBe(before + 1);
    });

    it('never deletes a score that was imported, even if reading it back fails', async () => {
        vi.mocked(importImslpPdfToStorage).mockResolvedValue({
            ok: true,
            filename: 'a.pdf',
            byteLength: 10,
            storagePath: 'x/original.pdf',
        });
        const calls = makeStub({ selectedRow: null });
        await expect(importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true)).rejects.toThrow(
            /refresh your library/i,
        );
        expect(calls.delete).not.toHaveBeenCalled();
        expect(calls.remove).not.toHaveBeenCalled();
    });

    it('never asks for a smart-import refund: the function refunds its own failures', async () => {
        vi.mocked(importImslpPdfToStorage).mockResolvedValue(fallback);
        const calls = makeStub();
        await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true);
        vi.mocked(importImslpPdfToStorage).mockResolvedValue({
            ok: true,
            filename: 'a.pdf',
            byteLength: 10,
            storagePath: 'x/original.pdf',
        });
        await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true).catch(() => undefined);
        expect(calls.rpc).not.toHaveBeenCalled();
    });

    it('passes the stage callback and the cancel signal through to the Edge call', async () => {
        vi.mocked(importImslpPdfToStorage).mockResolvedValue(fallback);
        makeStub();
        const controller = new AbortController();
        const onStage = vi.fn();
        await importDocumentFromImslp('a.pdf', 'Sonata', 'user-1', true, { onStage, signal: controller.signal });
        expect(importImslpPdfToStorage).toHaveBeenCalledWith(
            expect.objectContaining({ onStage, signal: controller.signal, acceptedDisclaimer: true }),
        );
    });
});

describe('loadDocumentOffline', () => {
    const id = 'a4ccff59-6f2f-4dc7-a2a8-5c8f2b6f1de1';
    const row = (over: Partial<CachedPdf> = {}): CachedPdf => ({
        docId: id,
        bytes: new Blob(['cached-bytes']),
        title: 'Sonata',
        cachedAt: '2026-08-01T00:00:00Z',
        myRole: 'owner',
        userId: 'user-1',
        ...over,
    });

    it('returns the cached score when userId matches', async () => {
        await putCache(row());
        const offline = await loadDocumentOffline(id, 'user-1');
        expect(offline?.role).toBe('owner');
        expect(offline?.cachedRole).toBe('owner');
        expect(offline?.doc.title).toBe('Sonata');
    });

    it('returns null when userId mismatches', async () => {
        await putCache(row());
        expect(await loadDocumentOffline(id, 'user-2')).toBeNull();
    });

    it('returns null for a legacy row with no userId', async () => {
        await putCache(row({ userId: undefined }));
        expect(await loadDocumentOffline(id, 'user-1')).toBeNull();
    });

    it('defaults a missing stored role to viewer and reports cachedRole null', async () => {
        await putCache(row({ myRole: undefined }));
        const offline = await loadDocumentOffline(id, 'user-1');
        expect(offline?.role).toBe('viewer');
        expect(offline?.cachedRole).toBeNull();
    });

    it("keeps a copy's shared PDF path from the cached row", async () => {
        await putCache(row({ myRole: 'editor', storagePath: 'original-id/original.pdf' }));
        const offline = await loadDocumentOffline(id, 'user-1');
        expect(offline?.doc.storage_path).toBe('original-id/original.pdf');
    });

    it('derives the path from the id for a row cached without one', async () => {
        await putCache(row());
        const offline = await loadDocumentOffline(id, 'user-1');
        expect(offline?.doc.storage_path).toBe(`${id}/original.pdf`);
    });

    it("keeps a student copy's kind from the bytes it cached, and none for a row cached before it was stored", async () => {
        makeStub();
        const copy = doc({ id, copy_kind: 'student', storage_path: `${id}/original.pdf` });
        await cacheDocumentBytes(copy, new TextEncoder().encode('copy').buffer, { userId: 'user-1', role: 'owner' });
        expect((await loadDocumentOffline(id, 'user-1'))?.doc.copy_kind).toBe('student');

        await putCache(row());
        expect((await loadDocumentOffline(id, 'user-1'))?.doc.copy_kind).toBeNull();
    });
});

describe('one caller-scoped viewer confirmation', () => {
    const setup = (reply: unknown[]) => {
        const urls: URL[] = [];
        const client = createClient('https://db.test', 'anon-key', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: {
                fetch: async (input) => {
                    const url = new URL(String(input));
                    urls.push(url);
                    if (url.searchParams.has('document_members.user_id')) return Response.json(reply);
                    return Response.json(url.pathname.endsWith('/documents') ? [doc()] : [{ role: 'viewer' }]);
                },
            },
        });
        vi.mocked(getSupabase).mockReturnValue(client as never);
        return urls;
    };
    it.each(['owner', 'editor', 'viewer', null])('returns only the document and own %s role', async (role) => {
        const row = doc();
        const urls = setup([{ ...row, document_members: role ? [{ user_id: 'u', role }] : [] }]);
        expect(await fetchDocumentAndRole(row.id, 'u')).toEqual([
            { status: 'fulfilled', value: row },
            { status: 'fulfilled', value: role },
        ]);
        expect(urls).toHaveLength(1);
        expect(urls[0]?.searchParams.get('id')).toBe('eq.' + row.id);
        expect(urls[0]?.searchParams.get('document_members.user_id')).toBe('eq.u');
        expect(urls[0]?.searchParams.get('select')).toBe('*,document_members(user_id,role)');
    });
    it('honors a missing document without retrying it', async () => {
        const urls = setup([]);
        expect(await fetchDocumentAndRole(doc().id, 'u')).toEqual([
            { status: 'fulfilled', value: null },
            { status: 'fulfilled', value: null },
        ]);
        expect(urls).toHaveLength(1);
    });
    it('never takes the role of a different member', async () => {
        const urls = setup([{ ...doc(), document_members: [{ user_id: 'other', role: 'owner' }] }]);
        const [, role] = await fetchDocumentAndRole(doc().id, 'u');
        expect(role).toEqual({ status: 'fulfilled', value: 'viewer' });
        expect(urls).toHaveLength(3);
    });
});
