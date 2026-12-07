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

export const workCacheKey = (title: string): string =>
    title.trim().replace(/_/g, ' ').replace(/\s+/g, ' ').toLowerCase();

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
 * immediately without waiting for work-cache expiry).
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
        if (error || !data || !isFresh(data.fetched_at, nowMs)) {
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
 * Best-effort write of parsed work-page editions and #fte:imslpfile credits.
 * Stores under both the requested title key and canonical title key (when
 * redirected) so alias lookups hit on the next open.
 */
export const writeWorkEditionsCache = async (
    admin: SupabaseClient | null,
    requestedTitle: string,
    canonicalTitle: string,
    editions: CachedWorkEdition[],
    credits: Record<string, ImslpFileCredits>,
): Promise<void> => {
    if (!admin) {
        return;
    }
    const keys = [...new Set([workCacheKey(requestedTitle), workCacheKey(canonicalTitle)].filter(Boolean))];
    if (keys.length === 0) {
        return;
    }
    const fetchedAt = new Date().toISOString();
    try {
        await admin.from('imslp_work_editions_cache').upsert(
            keys.map((cache_key) => ({
                cache_key,
                canonical_title: canonicalTitle,
                editions,
                credits,
                fetched_at: fetchedAt,
            })),
        );
    } catch {
        // Cache write is best-effort.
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
