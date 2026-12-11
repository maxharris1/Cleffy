import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { WORK_CACHE_TTL_MS, workCacheKey, writeWorkEditionsCache } from './imslpWorkCache.ts';
import { fetchLiveWorkEditions } from './imslpWorkFetch.ts';
import { POPULAR_WORKS } from './popularWorks.ts';

/** Proactively refresh cached popular works within 24 hours of their 7-day TTL expiry. */
export const WARM_REFRESH_LEAD_MS = 24 * 60 * 60 * 1000;

/** Default number of popular works warmed per imslp-sync tick (well inside Edge wall-clock). */
export const DEFAULT_WARM_LIMIT = 4;

/** Hard cap per invocation so one manual call cannot exceed Edge timeout or hammer IMSLP. */
export const MAX_WARM_LIMIT = 10;

/** Polite delay between works when warming multiple entries in one tick. */
export const DEFAULT_WARM_DELAY_MS = 700;

/** Deduplicated canonical IMSLP titles from POPULAR_WORKS, in curated display priority order. */
export const POPULAR_WORK_TITLES: readonly string[] = (() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const work of POPULAR_WORKS) {
        const key = workCacheKey(work.title);
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(work.title);
    }
    return out;
})();

export interface CacheFreshnessRow {
    cache_key: string;
    fetched_at: string;
}

export interface StalePickResult {
    selected: string[];
    totalStale: number;
    remainingAfterBatch: number;
}

/**
 * Choose up to `limit` popular works whose cache entries are missing or within
 * `WARM_REFRESH_LEAD_MS` of expiring (or all candidates when `force` is true).
 * Uncached titles come first in curated priority order, followed by the oldest
 * stale titles so popular pieces never fall cold.
 */
export const pickStalePopularWorks = (
    titles: readonly string[],
    existingRows: readonly CacheFreshnessRow[],
    nowMs = Date.now(),
    options: { limit?: number; force?: boolean } = {},
): StalePickResult => {
    const limit = Math.max(0, Math.min(options.limit ?? DEFAULT_WARM_LIMIT, MAX_WARM_LIMIT));
    const force = options.force === true;
    const freshCutoff = nowMs - (WORK_CACHE_TTL_MS - WARM_REFRESH_LEAD_MS);

    const fetchedByKey = new Map<string, number>();
    for (const row of existingRows) {
        const ts = Date.parse(row.fetched_at);
        if (Number.isFinite(ts)) {
            fetchedByKey.set(row.cache_key, ts);
        }
    }

    const missing: string[] = [];
    const stale: Array<{ title: string; fetchedAt: number }> = [];

    for (const title of titles) {
        const key = workCacheKey(title);
        if (!key) {
            continue;
        }
        const fetchedAt = fetchedByKey.get(key);
        if (fetchedAt === undefined) {
            missing.push(title);
        } else if (force || fetchedAt <= freshCutoff) {
            stale.push({ title, fetchedAt });
        }
    }

    stale.sort((a, b) => a.fetchedAt - b.fetchedAt);
    const ordered = [...missing, ...stale.map((item) => item.title)];
    const selected = ordered.slice(0, limit);
    return {
        selected,
        totalStale: ordered.length,
        remainingAfterBatch: Math.max(0, ordered.length - selected.length),
    };
};

export interface WarmPopularErrorLog {
    event: 'imslp_popular_warm_error';
    workId: string;
    error: string;
}

export interface WarmPopularDeps {
    admin: SupabaseClient;
    mwFetch: (params: Record<string, string>) => Promise<unknown>;
    fetchWorkPageHtml: (workTitle: string) => Promise<string | null>;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    logError?: (entry: WarmPopularErrorLog) => void;
}

export interface WarmPopularOptions {
    titles?: readonly string[];
    limit?: number;
    force?: boolean;
    dryRun?: boolean;
    delayMs?: number;
}

export interface WarmedWorkSummary {
    title: string;
    canonicalTitle: string;
    editions: number;
    licenseSource: 'cache' | 'live' | 'unavailable';
}

export interface WarmPopularResult {
    warmed: WarmedWorkSummary[];
    missing: string[];
    failed: Array<{ workId: string; title: string; error: string }>;
    failedCount: number;
    selected: string[];
    totalCandidates: number;
    totalStaleBefore: number;
    remainingStale: number;
    requests: number;
    dryRun: boolean;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const defaultLogError = (entry: WarmPopularErrorLog): void => {
    console.warn(JSON.stringify(entry));
};

/**
 * Populate `imslp_work_editions_cache` (7-day TTL) and `imslp_file_licenses`
 * (30-day TTL) for stale/missing curated `POPULAR_WORKS` entries so even the
 * very first user to open a popular piece hits the ~60 ms warm cache path.
 */
export const warmPopularWorks = async (
    deps: WarmPopularDeps,
    options: WarmPopularOptions = {},
): Promise<WarmPopularResult> => {
    const rawTitles = options.titles && options.titles.length > 0 ? options.titles : POPULAR_WORK_TITLES;
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawTitles) {
        const title = raw.trim();
        const key = workCacheKey(title);
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        deduped.push(title);
    }

    const limit = Math.max(0, Math.min(options.limit ?? DEFAULT_WARM_LIMIT, MAX_WARM_LIMIT));
    const delayMs = Math.max(0, options.delayMs ?? DEFAULT_WARM_DELAY_MS);
    const sleep = deps.sleep ?? defaultSleep;
    const logError = deps.logError ?? defaultLogError;
    const nowMs = (deps.now ?? Date.now)();
    const dryRun = options.dryRun === true;

    const keys = deduped.map((t) => workCacheKey(t));
    const existingRows: CacheFreshnessRow[] = [];
    // Chunk IN() queries to keep PostgREST URL lengths comfortably bounded.
    for (let i = 0; i < keys.length; i += 80) {
        const chunk = keys.slice(i, i + 80);
        const { data, error } = await deps.admin
            .from('imslp_work_editions_cache')
            .select('cache_key, fetched_at')
            .in('cache_key', chunk);
        if (error) {
            throw new Error(`Could not read imslp_work_editions_cache: ${error.message}`);
        }
        for (const row of (data ?? []) as CacheFreshnessRow[]) {
            existingRows.push(row);
        }
    }

    const picked = pickStalePopularWorks(deduped, existingRows, nowMs, { limit, force: options.force });
    if (dryRun || picked.selected.length === 0) {
        return {
            warmed: [],
            missing: [],
            failed: [],
            failedCount: 0,
            selected: picked.selected,
            totalCandidates: deduped.length,
            totalStaleBefore: picked.totalStale,
            remainingStale: dryRun ? picked.totalStale : picked.remainingAfterBatch,
            requests: 0,
            dryRun,
        };
    }

    const warmed: WarmedWorkSummary[] = [];
    const missing: string[] = [];
    const failed: Array<{ workId: string; title: string; error: string }> = [];
    let requests = 0;

    for (let i = 0; i < picked.selected.length; i++) {
        const title = picked.selected[i]!;
        const workId = workCacheKey(title);
        if (i > 0 && delayMs > 0) {
            await sleep(delayMs);
        }
        try {
            const fetched = await fetchLiveWorkEditions(
                {
                    admin: deps.admin,
                    mwFetch: deps.mwFetch,
                    fetchWorkPageHtml: deps.fetchWorkPageHtml,
                },
                title,
            );
            requests += fetched.requests;
            if (!fetched.found) {
                missing.push(title);
                continue;
            }
            if (fetched.cachedEditions.length > 0) {
                await writeWorkEditionsCache(
                    deps.admin,
                    title,
                    fetched.canonicalTitle,
                    fetched.cachedEditions,
                    fetched.allCredits,
                );
            }
            warmed.push({
                title,
                canonicalTitle: fetched.canonicalTitle,
                editions: fetched.cachedEditions.length,
                licenseSource: fetched.licenseSource,
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'warm failed';
            logError({ event: 'imslp_popular_warm_error', workId, error: message });
            failed.push({ workId, title, error: message });
        }
    }

    return {
        warmed,
        missing,
        failed,
        failedCount: failed.length,
        selected: picked.selected,
        totalCandidates: deduped.length,
        totalStaleBefore: picked.totalStale,
        remainingStale: picked.remainingAfterBatch + failed.length,
        requests,
        dryRun: false,
    };
};
