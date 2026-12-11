import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { fileBlockKey, type ImslpFileCredits, type ImslpFileMeta } from './imslpFileBlocks.ts';

/** Freshness window for cached IMSLP work editions & parsed file credits. */
export const WORK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedWorkEdition extends ImslpFileMeta {
    filename: string;
    size: number | null;
    mime: string | null;
}

export interface CachedWorkPage {
    canonicalTitle: string;
    editions: CachedWorkEdition[];
    credits: Record<string, ImslpFileCredits>;
}

/**
 * Canonical MediaWiki title key for `imslp_work_editions_cache`:
 * IMSLP (MediaWiki with $wgCapitalLinks = true) treats `_` as space, collapses
 * repeated whitespace, and folds ONLY the first character to uppercase —
 * subsequent characters are case-sensitive (e.g. `BWV 846a` vs `BWV 846A`),
 * so lowercasing the whole string could collide two distinct IMSLP pages.
 */
export const workCacheKey = (title: string): string => {
    const normalized = title.trim().replace(/_/g, ' ').replace(/\s+/g, ' ');
    if (!normalized) {
        return '';
    }
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
};

const isFresh = (fetchedAt: unknown, nowMs: number): boolean => {
    if (typeof fetchedAt !== 'string') {
        return false;
    }
    const ts = Date.parse(fetchedAt);
    return Number.isFinite(ts) && nowMs - ts < WORK_CACHE_TTL_MS;
};

/**
 * Best-effort read of cached work-page editions (excluding licenses, which are
 * always resolved through imslp_file_licenses so license revocations take effect
 * immediately without waiting for work-cache expiry). Expired rows are deleted
 * best-effort on read so stale entries do not accumulate.
 */
export const readWorkEditionsCache = async (
    admin: SupabaseClient | null,
    title: string,
    nowMs = Date.now(),
): Promise<CachedWorkPage | null> => {
    if (!admin) {
        return null;
    }
    const key = workCacheKey(title);
    if (!key) {
        return null;
    }
    try {
        const { data, error } = await admin
            .from('imslp_work_editions_cache')
            .select('canonical_title, editions, credits, fetched_at')
            .eq('cache_key', key)
            .maybeSingle();
        if (error || !data) {
            return null;
        }
        if (!isFresh(data.fetched_at, nowMs)) {
            // Best-effort delete-on-read cleanup of expired cache row.
            try {
                const table = admin.from('imslp_work_editions_cache') as unknown as {
                    delete?: () => { eq: (col: string, val: string) => Promise<unknown> };
                };
                if (typeof table.delete === 'function') {
                    void table
                        .delete()
                        .eq('cache_key', key)
                        .catch(() => undefined);
                }
            } catch {
                // Cleanup is best-effort.
            }
            return null;
        }
        if (typeof data.canonical_title !== 'string' || !Array.isArray(data.editions)) {
            return null;
        }
        return {
            canonicalTitle: data.canonical_title,
            editions: data.editions as CachedWorkEdition[],
            credits:
                data.credits && typeof data.credits === 'object'
                    ? (data.credits as Record<string, ImslpFileCredits>)
                    : {},
        };
    } catch {
        return null;
    }
};

/**
 * Best-effort periodic sweep deleting all expired rows from
 * `imslp_work_editions_cache` (older than WORK_CACHE_TTL_MS).
 */
export const purgeExpiredWorkEditionsCache = async (
    admin: SupabaseClient | null,
    nowMs = Date.now(),
): Promise<void> => {
    if (!admin) {
        return;
    }
    const cutoffIso = new Date(nowMs - WORK_CACHE_TTL_MS).toISOString();
    try {
        const table = admin.from('imslp_work_editions_cache') as unknown as {
            delete?: () => { lt: (col: string, val: string) => Promise<unknown> };
        };
        if (typeof table.delete === 'function') {
            await table.delete().lt('fetched_at', cutoffIso);
        }
    } catch {
        // Periodic sweep is best-effort.
    }
};

export type WorkCacheWriteResult = { ok: true } | { ok: false; error: string };

/**
 * Write parsed work-page editions and #fte:imslpfile credits.
 * Stores under both the requested title key and canonical title key (when
 * redirected) so alias lookups hit on the next open. Returns a structured
 * result so callers like the popular-works warmer can detect failed writes
 * while fire-and-forget callers can ignore it.
 */
export const writeWorkEditionsCache = async (
    admin: SupabaseClient | null,
    requestedTitle: string,
    canonicalTitle: string,
    editions: CachedWorkEdition[],
    credits: Record<string, ImslpFileCredits>,
): Promise<WorkCacheWriteResult> => {
    if (!admin) {
        return { ok: false, error: 'Missing Supabase client' };
    }
    const keys = [...new Set([workCacheKey(requestedTitle), workCacheKey(canonicalTitle)].filter(Boolean))];
    if (keys.length === 0) {
        return { ok: false, error: 'Empty work cache key' };
    }
    const fetchedAt = new Date().toISOString();
    try {
        const res = await admin.from('imslp_work_editions_cache').upsert(
            keys.map((cache_key) => ({
                cache_key,
                canonical_title: canonicalTitle,
                editions,
                credits,
                fetched_at: fetchedAt,
            })),
        );
        if (res && typeof res === 'object' && 'error' in res && res.error) {
            const msg =
                typeof (res.error as { message?: unknown }).message === 'string'
                    ? (res.error as { message: string }).message
                    : 'imslp_work_editions_cache upsert failed';
            return { ok: false, error: msg };
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'imslp_work_editions_cache upsert failed' };
    }
};

/**
 * Look up server-cached #fte:imslpfile credits for one file on a work page so
 * imslp-download can skip re-fetching the work wikitext on a PDF cache miss.
 */
export const readCachedFileCredits = async (
    admin: SupabaseClient | null,
    workTitle: string,
    filename: string,
): Promise<ImslpFileCredits | null> => {
    const cached = await readWorkEditionsCache(admin, workTitle);
    if (!cached) {
        return null;
    }
    return cached.credits[fileBlockKey(filename)] ?? null;
};
