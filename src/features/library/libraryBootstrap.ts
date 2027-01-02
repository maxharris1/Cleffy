import { getSupabase } from '@/lib/supabase';
import { getDb } from '@/sync/db';
import type { DocumentRow, Entitlements, LibraryTagRow } from '@/types/database';

import { LIBRARY_PAGE_SIZE } from '@/features/library/documentsService';
import { libraryMutationEpoch } from '@/features/library/libraryCache';
import { writeHotEntitlements, writeHotLibraryList } from '@/features/library/libraryHotCache';

export interface LibraryBootstrap {
    documents: DocumentRow[];
    hasMore: boolean;
    favoriteIds: Set<string>;
    tags: LibraryTagRow[];
    documentTags: Map<string, string[]>;
    entitlements: Entitlements;
    /**
     * libraryMutationEpoch() when the request LEFT — not when a caller joined
     * the coalesced promise. A consumer that compares the current epoch to a
     * capture of its own could join a request dispatched before an earlier
     * mutation and wrongly conclude the payload is fresh.
     */
    fetchedAtEpoch: number;
}

interface BootstrapRpc {
    documents: DocumentRow[] | null;
    has_more: boolean;
    favorite_ids: string[] | null;
    tags: LibraryTagRow[] | null;
    document_tags: Array<{ document_id: string; tag_id: string }> | null;
    entitlements: Entitlements;
}

/**
 * Coalesce concurrent LibraryShell + LibraryPage mounts onto one HTTP call.
 * Keyed by user: a request that left under the previous account must never be
 * handed to the next one (the RPC answers for whoever the auth session was
 * when it executed, not for the caller's argument).
 */
let inflight: { userId: string; promise: Promise<LibraryBootstrap> } | null = null;

const tagMapFrom = (rows: Array<{ document_id: string; tag_id: string }>): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    for (const row of rows) {
        const list = map.get(row.document_id) ?? [];
        list.push(row.tag_id);
        map.set(row.document_id, list);
    }
    return map;
};

const cacheBootstrap = async (userId: string, boot: LibraryBootstrap, dispatchedAt: number): Promise<void> => {
    const now = new Date().toISOString();
    writeHotEntitlements(userId, boot.entitlements);
    await Promise.all([
        getDb().entitlements.put({ userId, entitlements: boot.entitlements, cachedAt: now }),
        writeCachedLibraryList(userId, boot, boot.fetchedAtEpoch, dispatchedAt),
    ]);
};

/** What the library page paints from, and writes back after an edit. */
export interface LibraryListSnapshot {
    documents: DocumentRow[];
    hasMore: boolean;
    favoriteIds: Set<string>;
    tags: LibraryTagRow[];
    documentTags: Map<string, string[]>;
}

/**
 * Persist the list the page is showing. Called after a mutation's server write
 * resolved: the commit edge cleared the snapshot (it may be wrong for a page
 * that is not mounted), and this puts back the one page that knows the truth.
 *
 * `incomingEpoch` is libraryMutationEpoch() at the caller's decision to write
 * (dispatch-time for bootstrap, commit-time for persist/prepend). The put
 * runs in an explicit readwrite transaction: it refuses if the epoch has
 * moved since then. Epochs start over on every page load, so they cannot
 * order stored snapshots across reloads. Compare a network request's dispatch
 * time to the stored write time to protect edits committed by another tab.
 */
export const writeCachedLibraryList = async (
    userId: string,
    snapshot: LibraryListSnapshot,
    incomingEpoch: number = libraryMutationEpoch(),
    dispatchedAt?: number,
): Promise<void> => {
    const db = getDb();
    let wrote = false;
    await db.transaction('rw', db.libraryList, async () => {
        if (libraryMutationEpoch() !== incomingEpoch) {
            return;
        }
        if (dispatchedAt !== undefined) {
            const existing = await db.libraryList.get(userId);
            const savedAt = existing && Date.parse(existing.cachedAt);
            // A clock change must not pin a future-dated row forever.
            if (savedAt !== undefined && savedAt > dispatchedAt && savedAt <= Date.now()) return;
        }
        // Re-check immediately before put: a mutation can land after the
        // get() yield, and a stale bootstrap must not persist over it.
        if (libraryMutationEpoch() !== incomingEpoch) {
            return;
        }
        await db.libraryList.put({
            userId,
            documents: snapshot.documents,
            hasMore: snapshot.hasMore,
            favoriteIds: [...snapshot.favoriteIds],
            tags: snapshot.tags,
            documentTags: [...snapshot.documentTags.entries()],
            cachedAt: new Date().toISOString(),
        });
        wrote = true;
    });
    if (wrote) {
        writeHotLibraryList(userId, snapshot);
    }
};

/**
 * Put a just-created score at the top of the snapshot. Re-reads at write
 * time so a persist that landed during the upload (favorite, rename) is
 * kept; falls back to the list captured before the upload began. No
 * snapshot at all means no write: a one-score library painted over a
 * library of fifty would be a worse lie than a spinner.
 */
export const prependCachedLibraryDocument = async (
    userId: string,
    before: LibraryListSnapshot | null,
    doc: DocumentRow,
): Promise<void> => {
    const current = await readCachedLibraryList(userId).catch(() => null);
    const base = current ?? before;
    if (!base) {
        return;
    }
    await writeCachedLibraryList(userId, {
        ...base,
        documents: [doc, ...base.documents.filter((d) => d.id !== doc.id)],
    });
};

/**
 * Drop one score from the snapshot — the account lost it (left, or was
 * removed) somewhere other than the mounted library page, which persists its
 * own list. Without this the next library visit paints the score from the
 * snapshot until the bootstrap lands, and a tap in that window opens onto an
 * access error.
 */
export const removeCachedLibraryDocument = async (userId: string, docId: string): Promise<void> => {
    const current = await readCachedLibraryList(userId).catch(() => null);
    if (!current || !current.documents.some((d) => d.id === docId)) {
        return;
    }
    const favoriteIds = new Set(current.favoriteIds);
    favoriteIds.delete(docId);
    const documentTags = new Map(current.documentTags);
    documentTags.delete(docId);
    await writeCachedLibraryList(userId, {
        ...current,
        documents: current.documents.filter((d) => d.id !== docId),
        favoriteIds,
        documentTags,
    });
};

/** Dexie snapshot for an instant library paint before the network returns. */
export const readCachedLibraryList = async (userId: string): Promise<LibraryListSnapshot | null> => {
    const row = await getDb().libraryList.get(userId);
    if (!row) {
        return null;
    }
    return {
        // An older version cached the viewer's own copies before the library hid them.
        documents: row.documents.filter((doc) => doc.copy_kind == null || doc.owner_id !== userId),
        hasMore: row.hasMore,
        favoriteIds: new Set(row.favoriteIds),
        tags: row.tags,
        documentTags: new Map(row.documentTags),
    };
};

const fetchBootstrap = async (userId: string): Promise<LibraryBootstrap> => {
    const epochAtFetch = libraryMutationEpoch();
    const dispatchedAt = Date.now();
    const { data, error } = await getSupabase().rpc('library_bootstrap');
    if (error || !data) {
        throw new Error(error?.message ?? 'library_bootstrap returned nothing');
    }
    const raw = data as BootstrapRpc;
    const documents = raw.documents ?? [];
    // Defensive: server already caps at LIBRARY_PAGE_SIZE, but keep the client
    // contract identical to listDocuments().
    const hasMore = Boolean(raw.has_more) || documents.length > LIBRARY_PAGE_SIZE;
    const trimmed = hasMore && documents.length > LIBRARY_PAGE_SIZE ? documents.slice(0, LIBRARY_PAGE_SIZE) : documents;
    const boot: LibraryBootstrap = {
        documents: trimmed,
        hasMore,
        favoriteIds: new Set(raw.favorite_ids ?? []),
        tags: raw.tags ?? [],
        documentTags: tagMapFrom(raw.document_tags ?? []),
        entitlements: { ...raw.entitlements, user_id: userId },
        fetchedAtEpoch: epochAtFetch,
    };
    // A mutation (or sign-out) since this request left means the payload
    // predates local edits: hand it to the caller — which re-checks the epoch
    // before applying — but do not persist it over their newer state.
    // Detached: the page paints from the payload now, not after two Dexie puts.
    if (libraryMutationEpoch() === epochAtFetch) {
        void cacheBootstrap(userId, boot, dispatchedAt).catch(() => undefined);
    }
    return boot;
};

/** The last answer, for recentLibraryBootstrap. */
let recent: { userId: string; boot: LibraryBootstrap; at: number } | null = null;
const RECENT_REUSE_MS = 5000;

/**
 * The answer that just landed, while no library change has happened since it
 * was requested and for a few seconds — else null. For the shell's score-cap
 * check: it runs once the plan is known, and the plan arrives in this same
 * answer, so its own request always came a moment too late to share the
 * in-flight one and asked the server for the whole library a second time, on
 * every visit. fetchLibraryBootstrap itself still always asks anew.
 */
export const recentLibraryBootstrap = (userId: string): LibraryBootstrap | null =>
    recent &&
    recent.userId === userId &&
    recent.boot.fetchedAtEpoch === libraryMutationEpoch() &&
    Date.now() - recent.at < RECENT_REUSE_MS
        ? recent.boot
        : null;

/**
 * One round-trip for documents + favorites + tags + entitlements.
 * Concurrent callers for the same user share the in-flight promise.
 */
export const fetchLibraryBootstrap = (userId: string): Promise<LibraryBootstrap> => {
    if (inflight && inflight.userId === userId) {
        return inflight.promise;
    }
    const promise = fetchBootstrap(userId)
        .then((boot) => {
            recent = { userId, boot, at: Date.now() };
            return boot;
        })
        .finally(() => {
            if (inflight?.promise === promise) {
                inflight = null;
            }
        });
    inflight = { userId, promise };
    return promise;
};
