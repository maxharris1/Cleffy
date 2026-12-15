import type { DocumentRow, Entitlements, LibraryTagRow } from '@/types/database';

/**
 * Tiny synchronous localStorage mirror of the first screen of Library rows and
 * entitlements (keyed by userId). Dexie is async (15–60 ms on F5), which
 * guaranteed a <LibrarySkeleton> flash and popping "Students" nav tab on every
 * reload. Reading this hot mirror in useState() paints the exact nav bar and
 * first 24 score cards on Frame 1 (<16 ms), while Dexie + network revalidate.
 */
const HOT_LIBRARY_PREFIX = 'cleffy:hot-lib:';
const HOT_ENTITLEMENTS_PREFIX = 'cleffy:hot-ent:';
const MAX_HOT_DOCS = 24;

export interface HotLibrarySnapshot {
    documents: DocumentRow[];
    hasMore: boolean;
    favoriteIds: Set<string>;
    tags: LibraryTagRow[];
    documentTags: Map<string, string[]>;
}

interface StoredHotLibrary {
    documents: DocumentRow[];
    hasMore: boolean;
    favoriteIds: string[];
    tags: LibraryTagRow[];
    documentTags: Array<[string, string[]]>;
}

export const writeHotEntitlements = (userId: string, entitlements: Entitlements): void => {
    try {
        globalThis.localStorage?.setItem(`${HOT_ENTITLEMENTS_PREFIX}${userId}`, JSON.stringify(entitlements));
    } catch {
        // Private browsing or quota — Dexie remains the fallback.
    }
};

export const readHotEntitlements = (userId: string): Entitlements | null => {
    try {
        const raw = globalThis.localStorage?.getItem(`${HOT_ENTITLEMENTS_PREFIX}${userId}`);
        if (!raw) {
            return null;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        const ent = parsed as Partial<Entitlements>;
        if (ent.user_id !== userId || typeof ent.tier !== 'string' || !ent.limits || typeof ent.limits !== 'object') {
            return null;
        }
        return ent as Entitlements;
    } catch {
        return null;
    }
};

export const writeHotLibraryList = (userId: string, snapshot: HotLibrarySnapshot): void => {
    try {
        const sliced = snapshot.documents.slice(0, MAX_HOT_DOCS);
        const keptIds = new Set(sliced.map((d) => d.id));
        const stored: StoredHotLibrary = {
            documents: sliced,
            hasMore: snapshot.hasMore || snapshot.documents.length > MAX_HOT_DOCS,
            favoriteIds: [...snapshot.favoriteIds].filter((id) => keptIds.has(id)),
            tags: snapshot.tags,
            documentTags: [...snapshot.documentTags.entries()].filter(([docId]) => keptIds.has(docId)),
        };
        globalThis.localStorage?.setItem(`${HOT_LIBRARY_PREFIX}${userId}`, JSON.stringify(stored));
    } catch {
        // Best-effort.
    }
};

export const readHotLibraryList = (userId: string): HotLibrarySnapshot | null => {
    try {
        const raw = globalThis.localStorage?.getItem(`${HOT_LIBRARY_PREFIX}${userId}`);
        if (!raw) {
            return null;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }
        const row = parsed as Partial<StoredHotLibrary>;
        if (!Array.isArray(row.documents) || row.documents.length === 0) {
            return null;
        }
        return {
            documents: row.documents.filter((doc) => doc.copy_kind == null || doc.owner_id !== userId),
            hasMore: Boolean(row.hasMore),
            favoriteIds: new Set(Array.isArray(row.favoriteIds) ? row.favoriteIds : []),
            tags: Array.isArray(row.tags) ? row.tags : [],
            documentTags: new Map(Array.isArray(row.documentTags) ? row.documentTags : []),
        };
    } catch {
        return null;
    }
};

export const clearHotCaches = (userId: string): void => {
    try {
        globalThis.localStorage?.removeItem(`${HOT_ENTITLEMENTS_PREFIX}${userId}`);
        globalThis.localStorage?.removeItem(`${HOT_LIBRARY_PREFIX}${userId}`);
    } catch {
        // Best-effort.
    }
};

/**
 * Remove hot entitlements & library snapshots belonging to any user other than
 * `keepUserId`. Reconciles retained caches on cold start (e.g. expired account A
 * resolving to account B) while preserving `keepUserId`'s own caches on refresh.
 */
export const clearOtherHotCaches = (keepUserId: string): void => {
    try {
        const storage = globalThis.localStorage;
        if (!storage) {
            return;
        }
        const keepEnt = `${HOT_ENTITLEMENTS_PREFIX}${keepUserId}`;
        const keepLib = `${HOT_LIBRARY_PREFIX}${keepUserId}`;
        const keysToRemove: string[] = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (
                key &&
                ((key.startsWith(HOT_ENTITLEMENTS_PREFIX) && key !== keepEnt) ||
                    (key.startsWith(HOT_LIBRARY_PREFIX) && key !== keepLib))
            ) {
                keysToRemove.push(key);
            }
        }
        for (const key of keysToRemove) {
            storage.removeItem(key);
        }
    } catch {
        // Best-effort.
    }
};

/**
 * Remove every hot entitlements & library snapshot from localStorage.
 * Used by sign-out and session-invalid/expiry paths where a specific userId
 * may no longer be known (e.g. token refresh failure or SIGNED_OUT event).
 */
export const clearAllHotCaches = (): void => {
    try {
        const storage = globalThis.localStorage;
        if (!storage) {
            return;
        }
        const keysToRemove: string[] = [];
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (key && (key.startsWith(HOT_ENTITLEMENTS_PREFIX) || key.startsWith(HOT_LIBRARY_PREFIX))) {
                keysToRemove.push(key);
            }
        }
        for (const key of keysToRemove) {
            storage.removeItem(key);
        }
    } catch {
        // Best-effort.
    }
};
