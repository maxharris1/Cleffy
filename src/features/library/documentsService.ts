import {
    importImslpPdfToStorage,
    type ImslpDownloadFallback,
    type ImslpDownloadStage,
} from '@/features/imslp/imslpApi';
import { prepareUploadFile } from '@/features/import/prepareUpload';
import { forgetMemoryThumbnails, getThumbnail } from '@/features/library/thumbnailService';
import { purgeSupersededThumbnails } from '@/features/library/thumbnailRemote';
import { uploadPdfToStorage, type UploadProgress } from '@/lib/storageUpload';
import { originalPath } from '@/lib/sharedOriginalPath';
import { trialTiming } from '@/lib/scoreTrial';
import { perfMark } from '@/lib/perf';
import { readAllRows } from '@/lib/readAllRows';
import { getSupabase } from '@/lib/supabase';
import { noteLibraryMutationCommitted, noteLibraryMutation } from '@/features/library/libraryCache';
import { readCachedEntitlements } from '@/features/billing/entitlementsService';
import { parsePostgrestLimitError, type LimitReachedError } from '@/features/billing/limitErrors';
import { leaveDocument } from '@/features/share/shareService';
import { documentIdBatches } from '@/features/roster/rosterService';
import { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import { stageViewerHandoff, type PrefetchedScoreDownload } from '@/features/viewer/viewerHandoff';
import { getDb } from '@/sync/db';
import { closeDocInk, forgetDocInk } from '@/sync/inkRecovery';
import {
    cancelBackgroundPdfCache,
    finishPdfCacheInBackground,
    getCachedPdf,
    getCachedPdfMeta,
    putCachedPdf,
    readCachedPdfBytes,
    updateCachedPdfMeta,
} from '@/sync/pdfCache';
import type { CachedPdfMeta } from '@/sync/db';
import type { LibrarySort } from '@/features/library/libraryView';
import type { CopyKind, DocumentRow, DocumentStorageCleanupRow, MemberRole } from '@/types/database';

export { isCloudDocId } from '@/sync/docIds';

export const LIBRARY_PAGE_SIZE = 100;

const DOCUMENT_COLUMNS =
    'id, owner_id, title, storage_path, page_count, content_rev, thumb_rev, created_at, updated_at, archived_at, copy_kind';

/**
 * The last row a page ended on; the next page starts strictly after it. The
 * row's own values are passed back untouched — updated_at in particular keeps
 * its microseconds, or rows sharing the truncated millisecond would be skipped.
 */
export type LibraryCursor = Pick<DocumentRow, 'id' | 'title' | 'updated_at'>;

export interface LibraryPage {
    documents: DocumentRow[];
    hasMore: boolean;
}

export interface LibraryPageRequest {
    sort?: LibrarySort;
    /** Title substring (case-insensitive); blank means no title filter. */
    query?: string;
    /** One of the caller's own tags. */
    tagId?: string | null;
    favoritesOnly?: boolean;
    after?: LibraryCursor | null;
    limit?: number;
    viewerId: string;
}

/** PostgREST quoting for a filter value that carries `.`, `:` or `+`. */
const quoted = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Plain REST listing in the library's recent order — the fallback when the
 * bootstrap RPC is unavailable. Ordered by (updated_at, id), both descending:
 * the id breaks ties, so a bulk update that stamps many rows with one
 * timestamp cannot make a page boundary skip or repeat a score.
 */
export const listDocuments = async (
    after: LibraryCursor | null = null,
    viewerId: string | null = null,
): Promise<LibraryPage> => {
    let request = getSupabase().from('documents').select(DOCUMENT_COLUMNS);
    if (viewerId) {
        request = request.or(`copy_kind.is.null,owner_id.neq.${viewerId}`);
    }
    if (after) {
        const ts = quoted(after.updated_at);
        request = request.or(`updated_at.lt.${ts},and(updated_at.eq.${ts},id.lt.${after.id})`);
    }
    const { data, error } = await request
        .order('updated_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(LIBRARY_PAGE_SIZE + 1);
    if (error) {
        throw new Error(`Could not load documents: ${error.message}`);
    }
    const hasMore = data.length > LIBRARY_PAGE_SIZE;
    return { documents: hasMore ? data.slice(0, LIBRARY_PAGE_SIZE) : data, hasMore };
};

export const fetchDocumentsByIds = async (ids: string[]): Promise<DocumentRow[]> => {
    const pages = await Promise.all(
        documentIdBatches(ids).map(async (batch) => {
            const { data, error } = await getSupabase().from('documents').select(DOCUMENT_COLUMNS).in('id', batch);
            if (error) {
                throw new Error(`Could not load documents: ${error.message}`);
            }
            return data;
        }),
    );
    return pages.flat();
};

/** PostgREST's "no such function" (schema cache) and Postgres's own. */
const isMissingFunction = (error: { code?: string } | null): boolean =>
    error?.code === 'PGRST202' || error?.code === '42883';

/**
 * One keyset page of the caller's library from library_documents(): the
 * rows after `after` in the requested order, optionally narrowed by title,
 * tag or favorites. Membership is enforced server-side, so a search reaches
 * every score the caller can open — not just the rows this page has loaded.
 */
export const fetchLibraryPage = async (request: LibraryPageRequest): Promise<LibraryPage> => {
    const sort = request.sort ?? 'recent';
    const query = request.query?.trim() ?? '';
    const after = request.after ?? null;
    const plain = sort === 'recent' && !query && !request.tagId && !request.favoritesOnly;
    const { data, error } = await getSupabase().rpc('library_documents', {
        p_sort: sort,
        p_after_updated_at: after && sort === 'recent' ? after.updated_at : null,
        p_after_title: after && sort === 'title' ? after.title : null,
        p_after_id: after?.id ?? null,
        p_query: query || null,
        p_tag_id: request.tagId ?? null,
        p_favorites_only: request.favoritesOnly ?? false,
        p_limit: request.limit ?? LIBRARY_PAGE_SIZE,
    });
    if (error || !data) {
        // A database still without 20261007120400 has no library_documents;
        // the unfiltered recent listing can still page over plain REST.
        if (plain && isMissingFunction(error)) {
            return listDocuments(after, request.viewerId);
        }
        throw new Error(`Could not load scores: ${error?.message ?? 'no response'}`);
    }
    return { documents: data.documents ?? [], hasMore: Boolean(data.has_more) };
};

export const fetchDocument = async (docId: string): Promise<DocumentRow | null> => {
    const { data, error } = await getSupabase().from('documents').select('*').eq('id', docId).maybeSingle();
    if (error) {
        throw new Error(`Could not load document: ${error.message}`);
    }
    return data;
};

export const fetchMyRole = async (docId: string, userId: string): Promise<MemberRole | null> => {
    const { data, error } = await getSupabase()
        .from('document_members')
        .select('*')
        .eq('document_id', docId)
        .eq('user_id', userId)
        .maybeSingle();
    if (error) {
        throw new Error(`Could not load membership: ${error.message}`);
    }
    return rememberRole(docId, userId, data?.role ?? null);
};

const rememberRole = async (docId: string, userId: string, role: MemberRole | null) => {
    if (role) {
        // Remember the role so an offline open gets the right editing mode.
        const cached = await getCachedPdfMeta(docId);
        if (cached && (cached.myRole !== role || cached.userId !== userId)) {
            await updateCachedPdfMeta(docId, { myRole: role, userId });
        }
    }
    return role;
};

// PostgREST left embedding applies the same RLS policies and gives the
// document and this member's role from one snapshot. Keep independent
// settled results so a failed local cache write never hides a server denial.
export const fetchDocumentAndRole = async (docId: string, userId: string) => {
    try {
        const { data, error } = await getSupabase()
            .from('documents')
            .select('*,document_members(user_id,role)')
            .eq('id', docId)
            .eq('document_members.user_id', userId)
            .maybeSingle()
            .overrideTypes<
                (DocumentRow & { document_members: { user_id: string; role: MemberRole }[] }) | null,
                { merge: false }
            >();
        if (!error) {
            if (!data) {
                trialTiming('joined-denied');
                return Promise.allSettled([Promise.resolve(null), Promise.resolve(null)] as const);
            }
            const { document_members: members, ...document } = data;
            const member = members?.[0];
            if (
                Array.isArray(members) &&
                (members.length === 0 ||
                    (members.length === 1 &&
                        member?.user_id === userId &&
                        ['owner', 'editor', 'viewer'].includes(member.role)))
            ) {
                trialTiming('joined');
                return Promise.allSettled([
                    Promise.resolve(document),
                    rememberRole(docId, userId, member?.role ?? null),
                ] as const);
            }
        }
    } catch {
        // The shared request failed. Preserve the existing independent reads.
    }
    trialTiming('join-fallback');
    return Promise.allSettled([fetchDocument(docId), fetchMyRole(docId, userId)] as const);
};

/**
 * Whether this account's Academy seat is read-only right now (past its
 * academy's seat limit: caller_seat_read_only). The server then refuses every
 * write it makes, on any score, and its live ink; the viewer shows view only.
 * False for anyone who is not a read-only seat.
 */
export const fetchSeatReadOnly = async (): Promise<boolean> => {
    const { data, error } = await getSupabase().rpc('caller_seat_read_only');
    if (error) {
        throw new Error(`Could not load seat: ${error.message}`);
    }
    return data === true;
};

export interface OfflineDocFallback {
    doc: DocumentRow;
    role: MemberRole;
    /**
     * Role that was actually stored on the cache row. Null when the row had
     * none — the display `role` then defaults to viewer, and a true-offline
     * confirm must not lift provisional on a guessed role.
     */
    cachedRole: MemberRole | null;
    bytes: ArrayBuffer;
}

export const documentRowFromCache = (cached: {
    id: string;
    title: string;
    cachedAt: string;
    contentRev?: number;
    archivedAt?: string | null;
    storagePath?: string;
    copyKind?: CopyKind | null;
}): DocumentRow => ({
    id: cached.id,
    owner_id: '',
    title: cached.title,
    storage_path: cached.storagePath ?? `${cached.id}/original.pdf`,
    page_count: null,
    content_rev: cached.contentRev ?? 0,
    thumb_rev: null,
    created_at: cached.cachedAt,
    updated_at: cached.cachedAt,
    archived_at: cached.archivedAt ?? null,
    copy_kind: cached.copyKind ?? null,
});

/**
 * Open a previously-cached document without the network: synthesizes the
 * document row from the cache and uses the last-known role (defaulting to
 * viewer — a missing role must not grant writes). Rows stamped for another
 * account, or written before userId existed, are treated as a miss.
 */
export const loadDocumentOffline = async (docId: string, userId: string): Promise<OfflineDocFallback | null> => {
    const cached = await getCachedPdf(docId);
    if (!cached || !cached.userId || cached.userId !== userId) {
        return null;
    }
    const cachedRole = cached.myRole ?? null;
    return {
        doc: documentRowFromCache({
            id: docId,
            title: cached.title,
            cachedAt: cached.cachedAt,
            // The real revision, so a warm open can tell whether the server's
            // answer is the same bytes it already painted.
            contentRev: cached.contentRev,
            archivedAt: cached.archivedAt,
            storagePath: cached.storagePath,
            copyKind: cached.copyKind,
        }),
        role: cachedRole ?? 'viewer',
        cachedRole,
        bytes: await readCachedPdfBytes(cached.bytes),
    };
};

/** Count pages client-side (pdf.js) so the library can show it up front. */
export const countPdfPages = async (bytes: ArrayBuffer): Promise<number | null> => {
    try {
        const [{ getDocument }, { createPdfWorker }, { pdfDocumentOptions }] = await Promise.all([
            import('pdfjs-dist'),
            import('@/features/viewer/pdf/pdfWorker'),
            import('@/features/viewer/pdf/pdfDocumentOptions'),
        ]);
        const worker = createPdfWorker();
        const task = getDocument({ data: bytes.slice(0), worker, ...pdfDocumentOptions });
        try {
            const doc = await task.promise;
            return doc.numPages;
        } finally {
            await task.destroy().catch(() => undefined);
            worker.destroy();
        }
    } catch {
        return null;
    }
};

/** Backfill documents.page_count when missing (needed before play-along analyze). */
export const ensureDocumentPageCount = async (
    doc: DocumentRow,
    bytes: ArrayBuffer,
    knownPageCount?: number | null,
): Promise<DocumentRow> => {
    if (typeof doc.page_count === 'number' && doc.page_count > 0) {
        return doc;
    }
    const pageCount =
        typeof knownPageCount === 'number' && knownPageCount > 0 ? knownPageCount : await countPdfPages(bytes);
    if (pageCount === null || pageCount < 1) {
        return doc;
    }
    // Owners and editors may backfill via security-definer RPC (direct UPDATE
    // is owner-only under documents_update RLS).
    const { error } = await getSupabase().rpc('set_document_page_count', { doc: doc.id, pages: pageCount });
    if (error) {
        console.warn('Could not persist page_count', error.message);
        return doc;
    }
    return { ...doc, page_count: pageCount };
};

/**
 * The cloud-score cap arrives as a trigger exception. Its DETAIL names the cap,
 * but if that payload is ever missing the wording falls back to the owner's
 * last-known plan -- read only on this error path, and a miss just means the
 * neutral "your plan's limit" rather than a guessed free-tier number.
 */
const cloudScoreCapRefusal = async (
    error: { code?: string | null; message?: string | null; details?: string | null },
    ownerId: string,
): Promise<LimitReachedError | null> => {
    const entitlements = await readCachedEntitlements(ownerId).catch(() => null);
    return parsePostgrestLimitError(error, entitlements);
};

export interface UploadResult {
    document: DocumentRow;
}

/**
 * Upload flow (order matters for RLS): insert the documents row FIRST — the
 * owner-membership trigger fires and the storage policies key off membership
 * of the path's leading folder — then upload bytes, then patch page_count.
 * On upload failure the row is rolled back so the library never shows a
 * bytes-less score.
 *
 * Accepts PDFs and images: images are normalized into single-page PDFs
 * before anything touches the network (the bucket is PDF-only).
 */
export const uploadDocument = async (
    pickedFile: File,
    ownerId: string,
    onProgress?: (progress: UploadProgress) => void,
): Promise<UploadResult> => {
    noteLibraryMutation();
    const { file } = await prepareUploadFile(pickedFile);
    const supabase = getSupabase();
    const id = crypto.randomUUID();
    const storagePath = `${id}/original.pdf`;
    const title = file.name.replace(/\.pdf$/i, '');

    const { data: document, error: insertError } = await supabase
        .from('documents')
        .insert({ id, owner_id: ownerId, title, storage_path: storagePath })
        .select()
        .single();
    if (insertError) {
        // The free-tier cap is a database trigger, so it arrives here rather
        // than as an HTTP 402 — normalize it to the same typed error.
        const limit = await cloudScoreCapRefusal(insertError, ownerId);
        if (limit) {
            throw limit;
        }
        throw new Error(`Could not create document: ${insertError.message}`);
    }

    try {
        await uploadPdfToStorage(storagePath, file, onProgress);
    } catch (err) {
        await supabase.from('documents').delete().eq('id', id);
        // The row existed, then didn't: outrank any bootstrap that saw it.
        noteLibraryMutationCommitted();
        throw err;
    }
    noteLibraryMutationCommitted();

    const bytes = await file.arrayBuffer();
    const pageCount = await countPdfPages(bytes);
    if (pageCount !== null) {
        await supabase.from('documents').update({ page_count: pageCount }).eq('id', id);
    }

    // Stage bytes in memory so navigating straight into the viewer after upload
    // skips the Dexie read-back round-trip.
    stageViewerHandoff(id, { doc: { ...document, page_count: pageCount }, role: 'owner', bytes });

    // Seed the offline cache immediately — no need to re-download what we just sent.
    await putCachedPdf({
        docId: id,
        bytes,
        title,
        cachedAt: new Date().toISOString(),
        myRole: 'owner',
        userId: ownerId,
    });

    // Render the library thumbnail from the bytes we already hold. Detached on
    // purpose: the upload is done, and a slow pdf.js pass must not delay it.
    void getThumbnail(id, 0).catch(() => undefined);

    return { document: { ...document, page_count: pageCount } };
};

/**
 * IMSLP import: Edge fetches the PDF, creates the documents row and stores
 * the PDF, returning the created row and an RLS-verified signed URL so the
 * viewer opens immediately via progressive streaming (Page 1 renders long
 * before the full PDF finishes downloading, and caches into Dexie when the
 * stream ends). Older Edge responses without `signedUrl` fall back to the
 * blocking download + page-count path.
 *
 * The row is created server-side, after the PDF is in hand, rather than here
 * first: an import can wait in the deployment-wide IMSLP queue for up to a
 * minute and a half, and a row inserted up front would sit in the library as
 * an empty score — counting against the free cap and visible on every device
 * — whenever the tab closed or the network dropped before a rollback could
 * run. Now nothing exists until the import has succeeded, and an import that
 * finishes after the browser stopped waiting lands complete.
 *
 * The smart_imports credit is therefore only ever spent on an import that
 * delivered its score: imslp-download gives the credit back on every failure
 * before it answers (and removes any PDF and row it created), and nothing on
 * this side rolls a delivered score back — a failed read after a 200 leaves the
 * score in the library. So there is no client-side refund, and no client
 * rollback that could need one.
 */
export const importDocumentFromImslp = async (
    imslpFilename: string,
    workTitle: string,
    ownerId: string,
    acceptedDisclaimer: boolean,
    options: { onStage?: (stage: ImslpDownloadStage) => void; signal?: AbortSignal } = {},
): Promise<
    { ok: true; document: DocumentRow; signedUrl?: string } | { ok: false; fallback: ImslpDownloadFallback }
> => {
    noteLibraryMutation();
    const id = crypto.randomUUID();
    const title = workTitle.replace(/\.pdf$/i, '').trim() || imslpFilename.replace(/\.pdf$/i, '');

    const result = await importImslpPdfToStorage({
        filename: imslpFilename,
        documentId: id,
        title,
        acceptedDisclaimer,
        workTitle,
        onStage: options.onStage,
        signal: options.signal,
    });
    if (!result.ok) {
        return { ok: false, fallback: result };
    }
    noteLibraryMutationCommitted();

    const document = result.document ?? (await fetchDocument(id).catch(() => null));
    perfMark('imslp-fetch-doc-done');
    if (!document) {
        throw new Error('The score was added, but could not be opened yet — refresh your library to see it.');
    }

    // Fast path: Edge returned a caller-RLS signed URL. Hand it straight to
    // ViewerPage so ProgressiveDownload paints page 1 immediately while caching
    // the full PDF and backfilling page_count in the background (zero blocking
    // full-file download and zero throwaway pdf.js worker).
    if (result.signedUrl) {
        return { ok: true, document, signedUrl: result.signedUrl };
    }

    // Legacy fallback: Edge did not return a signed URL — hydrate Dexie now.
    let pageCount: number | null = document.page_count;
    try {
        const bytes = await loadDocumentBytes(document, {
            userId: ownerId,
            role: 'owner',
            onDownloadPhase: (phase) =>
                perfMark(phase === 'downloaded' ? 'imslp-storage-dl-done' : 'imslp-dexie-put-done'),
        });
        pageCount = await countPdfPages(bytes);
        perfMark('imslp-page-count-done');
        if (pageCount !== null) {
            const { data, error } = await getSupabase()
                .from('documents')
                .update({ page_count: pageCount })
                .eq('id', id)
                .select('id');
            const wroteRow = !error && data.length > 0;
            if (wroteRow) {
                perfMark('imslp-page-count-db-done');
            }
        }
    } catch {
        // the viewer loads the PDF (and counts its pages) on open
    }

    return { ok: true, document: { ...document, page_count: pageCount } };
};

/** Ids of the caller's favorited documents (favorites are per-user, RLS-scoped). */
export const listFavoriteDocumentIds = async (): Promise<Set<string>> => {
    const rows = await readAllRows(
        () => getSupabase().from('document_favorites').select('document_id').order('document_id'),
        'Could not load favorites',
    );
    return new Set(rows.map((row) => row.document_id));
};

export const setDocumentFavorite = async (docId: string, userId: string, favorite: boolean): Promise<void> => {
    noteLibraryMutation();
    const supabase = getSupabase();
    if (favorite) {
        const { error } = await supabase
            .from('document_favorites')
            .upsert(
                { document_id: docId, user_id: userId },
                { onConflict: 'document_id,user_id', ignoreDuplicates: true },
            );
        if (error) {
            throw new Error(`Could not add favorite: ${error.message}`);
        }
        noteLibraryMutationCommitted();
        return;
    }
    const { error } = await supabase.from('document_favorites').delete().eq('document_id', docId).eq('user_id', userId);
    if (error) {
        throw new Error(`Could not remove favorite: ${error.message}`);
    }
    noteLibraryMutationCommitted();
};

export const renameDocument = async (docId: string, title: string): Promise<void> => {
    noteLibraryMutation();
    const { error } = await getSupabase().from('documents').update({ title }).eq('id', docId);
    if (error) {
        throw new Error(`Could not rename: ${error.message}`);
    }
    noteLibraryMutationCommitted();
    await updateCachedPdfMeta(docId, { title });
};

/** Objects under `{docId}/` in one bucket, or null when Storage would not say. */
const listFolder = async (bucket: 'scores' | 'thumbnails', docId: string): Promise<string[] | null> => {
    const { data, error } = await getSupabase().storage.from(bucket).list(docId, { limit: 1000 });
    if (error || !data) {
        return null;
    }
    return data.map((o) => `${docId}/${o.name}`);
};

/**
 * Remove a deleted score's bytes from both buckets, then have the server
 * clear its tombstone. Returns whether the folder is now provably empty.
 *
 * Runs AFTER the documents row is gone: the storage policies that normally
 * key off membership no longer apply, and the scores_cleanup_* /
 * thumbnails_cleanup_* policies (20261007120401) let the former owner list
 * and remove a folder whose document_storage_cleanup tombstone they hold.
 *
 * Never throws. A folder left behind is invisible — no row points at it —
 * and the tombstone stays for sweepPendingStorageCleanup to retry, so a
 * failure here is logged and nothing more.
 */
export const purgeDocumentStorage = async (
    target: Pick<DocumentStorageCleanupRow, 'document_id' | 'storage_path' | 'thumb_rev'>,
): Promise<boolean> => {
    const docId = target.document_id;
    try {
        const supabase = getSupabase();
        // Ids are client-chosen, and the database lets an owner re-create a
        // score under an id of their own that was deleted. If that happened,
        // the folder belongs to a live score again — the owner's normal
        // storage policies would happily let this remove its PDF — so the
        // tombstone is simply obsolete.
        const { data: live, error: liveError } = await supabase
            .from('documents')
            .select('id')
            .eq('id', docId)
            .maybeSingle();
        if (liveError) {
            throw new Error(liveError.message);
        }
        if (live) {
            await supabase.rpc('finish_document_storage_cleanup', { p_document_id: docId });
            return true;
        }
        // The whole folder, so import backups go too; the stamped path is
        // added in case the listing was refused.
        const listed = (await listFolder('scores', docId)) ?? [];
        // Shared originals outlive each library reference. Only purge this document's folder.
        const scorePaths = [...new Set([target.storage_path, ...listed])].filter((path) =>
            path.startsWith(`${docId}/`),
        );
        if (scorePaths.length > 0) {
            const { error: removeError } = await supabase.storage.from('scores').remove(scorePaths);
            if (removeError) {
                throw new Error(removeError.message);
            }
        }
        const knownCover = target.thumb_rev != null ? [`${docId}/${target.thumb_rev}.jpg`] : [];
        const covers = [...new Set([...knownCover, ...((await listFolder('thumbnails', docId)) ?? [])])];
        if (covers.length > 0) {
            const { error: coverError } = await supabase.storage.from('thumbnails').remove(covers);
            if (coverError) {
                throw new Error(coverError.message);
            }
        }
        // Storage answers a delete its policies refuse with an empty result,
        // not an error — only an empty re-listing proves the bytes are gone.
        const [scoresLeft, coversLeft] = await Promise.all([
            listFolder('scores', docId),
            listFolder('thumbnails', docId),
        ]);
        const pdfACopyMayShare = `${docId}/original.pdf`;
        if (
            scoresLeft === null ||
            coversLeft === null ||
            scoresLeft.some((path) => path !== pdfACopyMayShare) ||
            coversLeft.length > 0
        ) {
            console.warn('Deleted score still has stored files; will retry', docId);
            return false;
        }
        const { data: done, error: tombstoneError } = await supabase.rpc('finish_document_storage_cleanup', {
            p_document_id: docId,
        });
        if (tombstoneError || done !== true) {
            console.warn('Could not clear the storage cleanup marker', tombstoneError?.message ?? 'files remain');
            return false;
        }
        return true;
    } catch (err) {
        console.warn('Could not remove a deleted score’s files; will retry', err);
        return false;
    }
};

/** Once per account per page load is plenty: leftovers are rare and invisible. */
let sweptForUser: string | null = null;

/** Tombstones looked at per sweep, and how many of those are retried. */
const SWEEP_CANDIDATES = 100;
const SWEEP_BATCH = 20;

/**
 * Finish storage cleanups an earlier delete could not (offline, a refused
 * request, a tab closed mid-way), and remove covers a newer revision replaced
 * (purgeSupersededThumbnails). Detached and best-effort: the caller never
 * waits on it and nothing the user sees depends on it.
 *
 * The batch is a random draw from the oldest candidates rather than the
 * oldest few: a handful of folders Storage keeps refusing would otherwise
 * take every slot on every visit, and nothing newer would ever be retried.
 */
export const sweepPendingStorageCleanup = async (userId: string): Promise<void> => {
    if (sweptForUser === userId) {
        return;
    }
    sweptForUser = userId;
    try {
        const { data, error } = await getSupabase()
            .from('document_storage_cleanup')
            .select('document_id, storage_path, thumb_rev')
            .eq('owner_id', userId)
            .eq('held_by_copies', false)
            .order('deleted_at', { ascending: true })
            .limit(SWEEP_CANDIDATES);
        if (error || !data) {
            return;
        }
        const batch = data
            .map((row) => ({ row, draw: Math.random() }))
            .sort((a, b) => a.draw - b.draw)
            .slice(0, SWEEP_BATCH)
            .map(({ row }) => row);
        for (const row of batch) {
            await purgeDocumentStorage(row);
        }
    } catch {
        // Next page load tries again.
    } finally {
        // Covers a newer revision replaced, on scores that still exist.
        await purgeSupersededThumbnails({ ownerId: userId });
    }
};

/** Test hook: forget which account was swept. */
export const resetStorageCleanupSweep = (): void => {
    sweptForUser = null;
};

export interface DeleteDocumentResult {
    /**
     * The detached Storage cleanup — resolves to whether the folder is now
     * provably empty, never rejects. Nobody has to wait on it; it is exposed
     * so tests (and anything that cares) can.
     */
    storageCleanup: Promise<boolean>;
}

/**
 * Delete a score everywhere. The documents row goes FIRST: one statement
 * takes the score away from every member atomically (members, links,
 * annotations and snapshots cascade), so there is never a moment where the
 * library lists a score whose PDF is already gone. Removing the bytes first —
 * the old order — left exactly that behind whenever the row delete failed.
 *
 * The bytes follow (purgeDocumentStorage), detached: the delete is complete
 * from the teacher's point of view as soon as the row is gone, and the
 * cleanup is half a dozen Storage round trips with no timeout of their own —
 * on a slow phone connection the dialog would otherwise sit on "Deleting…"
 * long after the score was deleted, or forever if Storage hung. A cleanup
 * that fails or never finishes leaves its tombstone, which a later library
 * visit retries.
 */
export const deleteDocument = async (doc: DocumentRow): Promise<DeleteDocumentResult> => {
    noteLibraryMutation();
    const supabase = getSupabase();
    const { data: deleted, error } = await supabase.from('documents').delete().eq('id', doc.id).select('id');
    if (error) {
        throw new Error(`Could not delete: ${error.message}`);
    }
    if (!deleted || deleted.length === 0) {
        // RLS turns a refused delete into zero rows, not an error. Still
        // visible means refused; gone means another device got there first,
        // and the local half below is still ours to finish.
        const { data: still, error: checkError } = await supabase
            .from('documents')
            .select('id')
            .eq('id', doc.id)
            .maybeSingle();
        if (checkError) {
            throw new Error(`Could not delete: ${checkError.message}`);
        }
        if (still) {
            throw new Error('Could not delete: only the score’s owner can delete it.');
        }
    }
    noteLibraryMutationCommitted();
    // Every local copy — best effort: the server delete already happened, and
    // a refused IndexedDB must not report the delete as failed.
    // Their own delete: its unsaved ink goes with it (decision 65(1)).
    await purgeLocalDocument(doc.id, { heldInk: 'discard' }).catch((err: unknown) => {
        console.warn('Could not clear the deleted score from this device', err);
    });
    const storageCleanup = purgeDocumentStorage({
        document_id: doc.id,
        storage_path: doc.storage_path,
        thumb_rev: doc.thumb_rev,
    });
    return { storageCleanup };
};

/**
 * Forget everything this device holds for one score: the PDF, the annotation
 * mirror and its sync watermark, queued writes, lesson snapshots, play-along
 * cache and cover. For a score that is gone (deleted) or no longer this
 * account's to see (left, removed, link revoked) — a cached PDF the owner
 * has taken back must not stay readable offline, and queued writes for it
 * would only ever be refused.
 *
 * Callers stop anything still syncing the score first (unmount the viewer):
 * a stopped SyncEngine re-checks after every await and writes nothing more,
 * but a running one would put rows and a watermark straight back.
 *
 * Marks a viewer could not store, held in this tab's memory, are kept for
 * Export or Discard by default (decision 65(1)): lost access is not the
 * user's choice to throw them away. `heldInk: 'discard'` is for the user's
 * own delete of the score, which is.
 */
export const purgeLocalDocument = async (
    docId: string,
    { heldInk = 'keep' }: { heldInk?: 'keep' | 'discard' } = {},
): Promise<void> => {
    // A first open's download still finishing would put the PDF back.
    cancelBackgroundPdfCache(docId);
    forgetMemoryThumbnails(docId);
    // The score is closed for good here, so nothing may draw or retry its
    // held ink: closed for the notice's Export or Discard, or gone with it.
    if (heldInk === 'discard') {
        forgetDocInk(docId);
    } else {
        closeDocInk(docId);
    }
    const db = getDb();
    await Promise.all([
        db.pdfCache.delete(docId),
        db.pdfMeta.delete(docId),
        db.syncState.delete(docId),
        db.annotations.where('docId').equals(docId).delete(),
        db.ops.where('docId').equals(docId).delete(),
        db.annotationSnapshots.where('docId').equals(docId).delete(),
        db.scoreCache.delete(docId),
        db.thumbnails.delete(docId),
        // Recognised from this score's pages; sign-out clears these too.
        db.fingeringRegions.where('docId').equals(docId).delete(),
    ]);
};

/**
 * "Remove from my library" for a score someone else owns: leave it on the
 * server, then purge it locally. The owner's score and everyone's marks on
 * it are untouched; only this account's access goes. The library snapshot is
 * the mounted page's to persist, as for every other library mutation.
 */
export const leaveSharedDocument = async (docId: string): Promise<void> => {
    noteLibraryMutation();
    await leaveDocument(docId);
    noteLibraryMutationCommitted();
    // Best effort from here: access is already gone server-side, which is the
    // part that matters, and a refused IndexedDB must not report it as failed.
    await purgeLocalDocument(docId).catch(() => undefined);
};

/**
 * PDF bytes for a cloud doc: Dexie cache first, else storage download (then
 * cache). A cache holding an older content_rev than the fetched row means the
 * file was replaced (smart-import cleanup) — re-download.
 *
 * Every cache touch here is best-effort. We already hold the bytes the caller
 * asked for by the time we try to store them, so a browser that refuses the
 * write (private browsing, no quota) gets the score without an offline copy
 * rather than an unopenable score — which is what a bare `put` cost us.
 */
/** Bytes the caller already holds from the cache, so they are not read (and copied) twice. */
export interface PreloadedBytes {
    bytes: ArrayBuffer;
    contentRev: number;
    archivedAt: string | null;
}

/**
 * Download a stored score while reporting progress. supabase-js's download()
 * hands back a finished Blob with no progress events, so this reads a
 * short-lived signed URL as a stream instead — the same Storage policies
 * decide whether the URL can be minted at all. `total` is 0 when the server
 * sends no usable Content-Length (compressed responses), which the caller
 * shows as indeterminate.
 */
const downloadScoreWithProgress = async (
    path: string,
    onProgress: (progress: UploadProgress) => void,
): Promise<ArrayBuffer> => {
    const { data, error } = await getSupabase().storage.from('scores').createSignedUrl(path, 60);
    if (error || !data) {
        throw new Error(`Could not download score: ${error?.message ?? 'unknown error'}`);
    }
    const response = await fetch(data.signedUrl);
    if (!response.ok) {
        throw new Error(`Could not download score: HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length'));
    const total = Number.isFinite(declared) && declared > 0 ? declared : 0;
    if (!response.body) {
        const whole = await response.arrayBuffer();
        onProgress({ loaded: whole.byteLength, total: whole.byteLength });
        return whole;
    }
    const reader = response.body.getReader();
    // Written straight into one buffer sized from Content-Length when the
    // server sends it: collecting chunks and joining them at the end holds
    // the PDF twice at the peak, which a large score on iPad Safari can pay
    // for with a reloaded tab. The buffer grows (doubling) only when the
    // length was missing or understated.
    let out = new Uint8Array(total > 0 ? total : 1 << 20);
    let loaded = 0;
    onProgress({ loaded, total });
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        if (loaded + value.byteLength > out.byteLength) {
            const grown = new Uint8Array(Math.max(out.byteLength * 2, loaded + value.byteLength));
            grown.set(out.subarray(0, loaded));
            out = grown;
        }
        out.set(value, loaded);
        loaded += value.byteLength;
        onProgress({ loaded, total: total >= loaded ? total : 0 });
    }
    onProgress({ loaded, total: loaded });
    return loaded === out.byteLength ? out.buffer : out.slice(0, loaded).buffer;
};

/** The role and owner stamped on a score's offline copy (see loadDocumentBytes). */
export interface CacheStamp {
    userId?: string;
    /**
     * The caller's confirmed role, stored with the bytes. fetchMyRole only
     * stamps a cache row that already exists, and on a score's first open
     * on this device the row is written here, after the role came back —
     * without this the offline copy had no role, and the next offline open
     * was view-only with nothing able to lift it.
     */
    role?: MemberRole | null;
}

/**
 * Bytes of `doc`'s current revision already on this device — the warm
 * open's, or the cache row's — labelled with the row they came from, and the
 * cache row's archive flag and role brought up to date. Only a current copy's bytes are
 * read: the metadata says whether it is one.
 */
const currentLocalBytes = async (
    doc: DocumentRow,
    preloaded: PreloadedBytes | undefined,
    role: MemberRole | undefined,
): Promise<{ doc: DocumentRow; bytes: ArrayBuffer } | null> => {
    const wantRev = doc.content_rev ?? 0;
    // Refresh the archive flag from the row we were handed, same as fetchMyRole
    // does for the role — an offline open must know the score is read-only.
    const refresh = async (cached: Pick<CachedPdfMeta, 'archivedAt' | 'myRole'> | null): Promise<void> => {
        if (cached && (cached.archivedAt !== doc.archived_at || (role && cached.myRole !== role))) {
            await updateCachedPdfMeta(doc.id, { archivedAt: doc.archived_at, myRole: role ?? cached.myRole });
        }
    };
    if (preloaded && preloaded.contentRev >= wantRev) {
        // The warm open already read and materialised these bytes; a second
        // read of the file would hold a second multi-megabyte copy for nothing.
        if (preloaded.archivedAt !== doc.archived_at || role) {
            await refresh(await getCachedPdfMeta(doc.id));
        }
        return { doc: { ...doc, content_rev: preloaded.contentRev }, bytes: preloaded.bytes };
    }
    const meta = await getCachedPdfMeta(doc.id);
    if (!meta || !isCurrentFor(meta, doc)) {
        return null;
    }
    const row = await getCachedPdf(doc.id);
    if (!row || !isCurrentFor(row, doc)) {
        return null;
    }
    await refresh(row);
    return { doc: cachedRow(doc, row), bytes: await readCachedPdfBytes(row.bytes) };
};

type CachedFile = Pick<CachedPdfMeta, 'contentRev' | 'storagePath'>;

const isCurrentFor = (cached: CachedFile, doc: DocumentRow): boolean =>
    (cached.contentRev ?? 0) >= (doc.content_rev ?? 0) && readFromSamePath(cached, doc);

const cachedRow = (doc: DocumentRow, cached: CachedFile): DocumentRow => ({
    ...doc,
    content_rev: cached.contentRev ?? 0,
    storage_path: cached.storagePath ?? doc.storage_path,
});

const readFromSamePath = (cached: CachedFile, doc: DocumentRow): boolean =>
    cached.storagePath === undefined || cached.storagePath === doc.storage_path;

const readsSharedPdf = (doc: DocumentRow): boolean => !!doc.copy_kind && !doc.storage_path.startsWith(`${doc.id}/`);

const readsMutableSharedPdf = (doc: DocumentRow): boolean =>
    readsSharedPdf(doc) && !originalPath.test(doc.storage_path);

/**
 * A copy still on its original's PDF is moved onto its own file before that
 * PDF is replaced, so bytes read through a row held from before the move may
 * be the replacement. The copy's current row says where its own bytes are:
 * null when the row could not be read, so the bytes cannot be vouched for.
 */
const currentCopyRow = async (doc: DocumentRow): Promise<DocumentRow | null> => {
    if (!readsSharedPdf(doc)) {
        return doc;
    }
    const { data, error } = await getSupabase()
        .from('documents')
        .select('storage_path, content_rev')
        .eq('id', doc.id)
        .maybeSingle();
    if (error || !data) {
        return null;
    }
    return data.storage_path === doc.storage_path && data.content_rev === doc.content_rev ? doc : { ...doc, ...data };
};

/**
 * The row `doc`'s downloaded bytes belong to, or null when they cannot be
 * vouched for. An immutable shared PDF's bytes are still that PDF's when the
 * copy's row cannot be read, but a row that moved off it is the copy's newer
 * revision.
 */
const rowForBytes = async (doc: DocumentRow): Promise<DocumentRow | null> =>
    (await currentCopyRow(doc)) ?? (readsMutableSharedPdf(doc) ? null : doc);

const cachedRevision = async (doc: DocumentRow): Promise<{ doc: DocumentRow; bytes: ArrayBuffer } | null> => {
    const row = await getCachedPdf(doc.id);
    return row && { doc: cachedRow(doc, row), bytes: await readCachedPdfBytes(row.bytes) };
};

const movedCopyRow = async (doc: DocumentRow): Promise<DocumentRow | null> => {
    const current = await currentCopyRow(doc);
    return current === doc ? null : current;
};

/**
 * Store a downloaded score as this device's offline copy. Best-effort, like
 * every cache write: a refused write costs the offline copy, not the score.
 * A copy's bytes read through a row its current row no longer matches are
 * not kept. Resolves to the current row: `doc` itself, a copy's moved row to
 * read instead, or null when it could not be read.
 */
export const cacheDocumentBytes = async (
    doc: DocumentRow,
    bytes: ArrayBuffer,
    stamp: CacheStamp = {},
): Promise<DocumentRow | null> => {
    const current = await rowForBytes(doc);
    if (current === doc) {
        await storeDocumentBytes(doc, bytes, stamp);
    }
    return current;
};

const storeDocumentBytes = async (doc: DocumentRow, bytes: ArrayBuffer, stamp: CacheStamp): Promise<void> => {
    await putCachedPdf({
        docId: doc.id,
        bytes,
        title: doc.title,
        cachedAt: new Date().toISOString(),
        myRole: stamp.role ?? undefined,
        contentRev: doc.content_rev ?? 0,
        storagePath: doc.storage_path,
        archivedAt: doc.archived_at,
        copyKind: doc.copy_kind ?? null,
        userId: stamp.userId,
    });
};

/**
 * A first open closed before its score finished streaming in: let the
 * download finish anyway and keep it as the offline copy, as a first open
 * always did when it downloaded the file whole. Opening a score at home and
 * reading it at a rehearsal with no signal must not depend on having stayed
 * on it until the download ended. A copy of this revision or a newer one that
 * landed meanwhile (the score reopened, or replaced, or an export downloaded
 * it) is kept instead — given this stream's role if it is the same account's
 * and has none (a download that did not know the role wrote it). A copy whose
 * row moved meanwhile keeps the file it moved onto.
 */
export const cacheStreamedDocument = (
    doc: DocumentRow,
    download: { complete: Promise<ArrayBuffer>; abort: () => void },
    stamp: CacheStamp = {},
): void => {
    finishPdfCacheInBackground(
        doc.id,
        download.complete,
        () => download.abort(),
        async (bytes, isCancelled) => {
            const cached = await getCachedPdfMeta(doc.id);
            if (isCancelled()) {
                return;
            }
            if (cached && (cached.contentRev ?? 0) >= (doc.content_rev ?? 0) && readFromSamePath(cached, doc)) {
                if (!cached.myRole && stamp.role && stamp.userId && cached.userId === stamp.userId) {
                    await updateCachedPdfMeta(doc.id, { myRole: stamp.role });
                }
                return;
            }
            const current = await cacheDocumentBytes(doc, bytes, stamp);
            if (current && current !== doc && !isCancelled()) {
                await loadDocumentFile(current, stamp);
            }
        },
    );
};

type LoadBytesOptions = CacheStamp & {
    preloaded?: PreloadedBytes;
    /** Asked for by callers with a progress UI; switches the download to a streamed read. */
    onProgress?: (progress: UploadProgress) => void;
    onDownloadPhase?: (phase: 'downloaded' | 'cached') => void;
};

/**
 * A copy on a shared PDF whose row moved reads the moved row's bytes, even
 * with an older revision on this device. A row lookup that fails leaves the
 * local bytes to open. The returned row describes the bytes: a stale cached
 * fallback carries its own revision and file, not the one asked for.
 */
export const loadDocumentFile = async (
    doc: DocumentRow,
    options: LoadBytesOptions,
): Promise<{ doc: DocumentRow; bytes: ArrayBuffer }> => {
    const { preloaded, userId, onProgress, onDownloadPhase } = options;
    const role = options.role ?? undefined;
    const movedFirst = await movedCopyRow(doc);
    if (movedFirst) {
        return loadDocumentFile(movedFirst, options);
    }
    const local = await currentLocalBytes(doc, preloaded, role);
    if (local) {
        return local;
    }
    let bytes: ArrayBuffer;
    if (onProgress) {
        try {
            bytes = await downloadScoreWithProgress(doc.storage_path, onProgress);
        } catch (err) {
            const moved = await movedCopyRow(doc);
            if (moved) {
                return loadDocumentFile(moved, options);
            }
            // Same rule as below: a stale copy beats no score at all.
            const stale = await cachedRevision(doc);
            if (stale) {
                return stale;
            }
            throw err;
        }
    } else {
        const { data, error } = await getSupabase().storage.from('scores').download(doc.storage_path);
        if (error || !data) {
            const moved = await movedCopyRow(doc);
            if (moved) {
                return loadDocumentFile(moved, options);
            }
            // Offline with a stale cache beats no score at all.
            const stale = await cachedRevision(doc);
            if (stale) {
                return stale;
            }
            throw new Error(`Could not download score: ${error?.message ?? 'unknown error'}`);
        }
        bytes = await data.arrayBuffer();
    }
    const current = await rowForBytes(doc);
    if (current === null) {
        const stale = await cachedRevision(doc);
        if (stale) {
            return stale;
        }
        throw new Error('Could not confirm which file this copy reads');
    }
    if (current !== doc) {
        return loadDocumentFile(current, options);
    }
    onDownloadPhase?.('downloaded');
    await storeDocumentBytes(doc, bytes, { userId, role });
    onDownloadPhase?.('cached');
    return { doc, bytes };
};

export const loadDocumentBytes = async (doc: DocumentRow, options: LoadBytesOptions = {}): Promise<ArrayBuffer> =>
    (await loadDocumentFile(doc, options)).bytes;

/**
 * How long a streamed score's signed URL is good for. The stream and its
 * Range requests all start within moments of the open; an hour leaves a slow
 * link plenty of room to finish.
 */
const SCORE_URL_TTL_S = 60 * 60;

/** A signed URL minted before the row was known — see prefetchScoreUrl. */
export interface ScoreUrlPrefetch {
    /** The storage path the URL was minted for; honoured only if the row agrees. */
    path: string;
    url: Promise<string | null>;
}

const signScoreUrl = async (path: string): Promise<string | null> => {
    const { data, error } = await getSupabase().storage.from('scores').createSignedUrl(path, SCORE_URL_TTL_S);
    return error || !data ? null : data.signedUrl;
};

/**
 * Sign alongside the row fetch on cold opens. Use the actual path when known,
 * otherwise speculate on the usual private original. loadDocumentSource only
 * reuses this URL if the confirmed row agrees, including after a replacement.
 */
export const prefetchScoreUrl = (docId: string, storagePath?: string): ScoreUrlPrefetch => {
    const path = storagePath ?? `${docId}/original.pdf`;
    return { path, url: signScoreUrl(path).catch(() => null) };
};

/**
 * What the viewer opens a cloud score from: bytes it already has, or a URL to
 * stream, with the row they belong to (a copy's moved row, when it moved).
 */
export type DocumentSource = { doc: DocumentRow } & (
    | { bytes: ArrayBuffer; url?: undefined; claimDownload?: undefined }
    /** `claimDownload` when the bytes must be vouched for: read through it, never from `url` directly. */
    | { url: string; bytes?: undefined; claimDownload?: () => PrefetchedScoreDownload }
);

/**
 * Fetch for a copy still on its original's PDF, which may be replaced at any
 * moment. The copy is moved off that PDF before it is replaced, and a
 * response's file is fixed once its headers are in; so a row read after that
 * and still on the PDF proves the response is not the replacement. Every
 * response, the stream's and each Range request's, waits for such a read
 * before any of its bytes are used. Responses that arrive during one read
 * share the next.
 */
const vouchedFetch = (doc: DocumentRow): typeof fetch => {
    let reading: Promise<unknown> = Promise.resolve();
    let next: Promise<boolean> | null = null;
    const stillReadsPdf = () =>
        (next ??= reading.then(() => {
            next = null;
            const read = currentCopyRow(doc).then(
                (current) => current === doc,
                () => false,
            );
            reading = read;
            return read;
        }));
    return async (input, init) => {
        const response = await fetch(input, init);
        if (!(await stillReadsPdf())) {
            void response.body?.cancel().catch(() => undefined);
            throw new Error('Could not confirm which file this copy reads');
        }
        return response;
    };
};

/** Starts at once; claimed again (a remount), it starts another, vouched for the same way. */
const startVouchedDownload = async (doc: DocumentRow, url: string): Promise<() => PrefetchedScoreDownload> => {
    const start = () => ProgressiveDownload.start(url, vouchedFetch(doc));
    let started: Awaited<PrefetchedScoreDownload> | null = await start();
    return async () => {
        const download = started ?? (await start());
        started = null;
        return download;
    };
};

/**
 * Like loadDocumentBytes, minus the wait for a download: bytes this device
 * already holds for the current revision are returned as they are; otherwise
 * a signed URL the viewer streams from (PdfProvider), rendering page 1 long
 * before the file is in. The caller caches the bytes when the stream ends
 * (cacheDocumentBytes). A copy still on its original's PDF streams through
 * vouchedFetch. A copy whose stream cannot be vouched for, or a URL that
 * cannot be minted, falls back to the whole download, stale-cache rules
 * included.
 */
export const loadDocumentSource = async (
    doc: DocumentRow,
    options: CacheStamp & { preloaded?: PreloadedBytes; prefetch?: ScoreUrlPrefetch; simulateColdOpen?: boolean } = {},
): Promise<DocumentSource> => {
    const stamp = { userId: options.userId, role: options.role };
    const moved = await movedCopyRow(doc);
    if (moved) {
        return loadDocumentSource(moved, stamp);
    }
    const local = options.simulateColdOpen
        ? null
        : await currentLocalBytes(doc, options.preloaded, options.role ?? undefined);
    if (local) {
        return local;
    }
    const prefetched =
        options.prefetch && options.prefetch.path === doc.storage_path ? await options.prefetch.url : null;
    const url = prefetched ?? (await signScoreUrl(doc.storage_path).catch(() => null));
    if (url && !readsMutableSharedPdf(doc)) {
        return { doc, url };
    }
    const claimDownload = url ? await startVouchedDownload(doc, url).catch(() => null) : null;
    if (url && claimDownload) {
        return { doc, url, claimDownload };
    }
    return loadDocumentFile(doc, stamp);
};

/** Object name (within `{docId}/`) that preserves the pre-import original. */
export const BACKUP_OBJECT_NAME = 'pre-import-original.pdf';

/** Below PostgREST's max_rows, so a short page is the last one. */
const COPY_PAGE_SIZE = 500;

/** Give a copy its own file and repoint it there; any failure stops the replacement. */
const moveCopyOntoOwnPdf = async (sharedPath: string, copyId: string): Promise<void> => {
    const supabase = getSupabase();
    const { error: copyError } = await supabase.storage.from('scores').copy(sharedPath, `${copyId}/original.pdf`);
    if (copyError && !/exist|duplicate/i.test(copyError.message)) {
        throw new Error(`Could not give a copy its own file: ${copyError.message}`);
    }
    const { error: repointError } = await supabase.rpc('repoint_copy_pdf', { p_copy: copyId });
    if (repointError) {
        throw new Error(`Could not move a copy onto its own file: ${repointError.message}`);
    }
};

/**
 * Copies made before their original's PDF was replaced still read the
 * original's `{id}/original.pdf`. Each one, page by page, gets its own file
 * before anything is uploaded over that path. Returns how many moved.
 */
const moveCopiesOntoOwnPdfs = async (documentId: string): Promise<number> => {
    const supabase = getSupabase();
    const sharedPath = `${documentId}/original.pdf`;
    let moved = 0;
    let after: string | null = null;
    for (;;) {
        let query = supabase
            .from('documents')
            .select('id')
            .eq('copy_of', documentId)
            .eq('storage_path', sharedPath)
            .order('id');
        if (after) {
            query = query.gt('id', after);
        }
        const { data: copies, error: listError } = await query.limit(COPY_PAGE_SIZE);
        if (listError) {
            throw new Error(`Could not find this score's copies: ${listError.message}`);
        }
        const page = copies ?? [];
        for (const copy of page) {
            await moveCopyOntoOwnPdf(sharedPath, copy.id);
        }
        moved += page.length;
        const last = page.at(-1);
        if (page.length < COPY_PAGE_SIZE || !last) {
            return moved;
        }
        after = last.id;
    }
};

/**
 * The server refuses to overwrite a PDF a copy still reads, so a copy
 * assigned while this replacement was under way fails the upload: move it
 * too and upload again.
 */
const uploadOverCopies = async (
    documentId: string,
    file: Blob,
    onProgress?: (progress: UploadProgress) => void,
): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await uploadPdfToStorage(`${documentId}/original.pdf`, file, onProgress);
            return;
        } catch (error) {
            if (attempt === 3 || (await moveCopiesOntoOwnPdfs(documentId)) === 0) {
                throw error;
            }
        }
    }
};

/**
 * Replace a document's stored PDF with a cleaned copy (owner-only via storage
 * RLS). The very first replacement stashes the untouched original next to it
 * (`upsert: false` — a later import can't clobber the true original), then
 * content_rev is bumped so every client re-downloads, and the local cache is
 * refreshed in place.
 */
export const replaceDocumentPdf = async (
    doc: DocumentRow,
    originalBytes: ArrayBuffer,
    newBytes: Uint8Array,
    onProgress?: (progress: UploadProgress) => void,
): Promise<DocumentRow> => {
    noteLibraryMutation();
    const supabase = getSupabase();
    await moveCopiesOntoOwnPdfs(doc.id);
    const backupPath = `${doc.id}/${BACKUP_OBJECT_NAME}`;
    const { error: backupError } = await supabase.storage
        .from('scores')
        .upload(backupPath, new Blob([originalBytes], { type: 'application/pdf' }), {
            contentType: 'application/pdf',
            upsert: false,
        });
    if (backupError && !/exist|duplicate/i.test(backupError.message)) {
        throw new Error(`Could not keep a backup of the original: ${backupError.message}`);
    }

    await uploadOverCopies(
        doc.id,
        new Blob([newBytes as unknown as BlobPart], { type: 'application/pdf' }),
        onProgress,
    );

    const { data: updated, error: updateError } = await supabase
        .rpc('commit_pdf_replacement', {
            p_document_id: doc.id,
            p_content_rev: doc.content_rev ?? 0,
        })
        .single();
    if (updateError) {
        throw new Error(`The cleaned file was saved but the document could not be updated: ${updateError.message}`);
    }
    noteLibraryMutationCommitted();

    const cached = await getCachedPdfMeta(doc.id);
    await putCachedPdf({
        docId: doc.id,
        bytes: newBytes.slice().buffer,
        title: updated.title,
        cachedAt: new Date().toISOString(),
        myRole: cached?.myRole ?? 'owner',
        contentRev: updated.content_rev,
        storagePath: updated.storage_path,
        copyKind: cached?.copyKind,
        userId: cached?.userId,
    });

    // The stored bytes changed, so the old first-page render is wrong — the
    // bumped revision makes the service regenerate it.
    void getThumbnail(doc.id, updated.content_rev ?? 0).catch(() => undefined);

    // Best-effort audit row + backup pointer (never blocks the replacement).
    const { error: auditError } = await supabase.from('document_imports').upsert(
        {
            document_id: doc.id,
            status: 'imported',
            backup_path: backupPath,
        },
        { onConflict: 'document_id' },
    );
    if (auditError) {
        console.warn('Import audit row failed', auditError.message);
    }

    return updated;
};
