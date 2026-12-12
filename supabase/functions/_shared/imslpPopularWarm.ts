import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { LICENSE_TTL_MS } from './imslpLicense.ts';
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

/**
 * Shared wall-clock budget for a single warm batch so multiple slow/failing
 * IMSLP requests cannot approach the 120 s cron caller timeout.
 */
export const DEFAULT_WARM_BUDGET_MS = 45_000;

/**
 * Default in-isolate cooldown applied to failing or missing works so poison
 * entries cannot starve the rest of the catalog on subsequent ticks.
 */
export const DEFAULT_RETRY_BACKOFF_MS = 60 * 60 * 1000;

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

const defaultBackoffUntil = new Map<string, number>();

/** Clear the module-level retry backoff map (for unit tests). */
export const resetWarmBackoff = (): void => {
    defaultBackoffUntil.clear();
};

export interface CacheFreshnessRow {
    cache_key: string;
    fetched_at: string;
    editions?: Array<{ filename?: string }> | null;
}

export interface StalePickOptions {
    limit?: number;
    force?: boolean;
    cursor?: number;
    excludeKeys?: ReadonlySet<string>;
    backoffUntil?: ReadonlyMap<string, number>;
    staleLicenseKeys?: ReadonlySet<string>;
}

export interface StalePickResult {
    selected: string[];
    ordered: string[];
    totalStale: number;
    remainingAfterBatch: number;
    skippedBackedOff: number;
}

/**
 * Choose up to `limit` popular works whose editions cache entries are missing
 * or within `WARM_REFRESH_LEAD_MS` of expiring, or whose per-file license rows
 * are missing/near-expiry (or all candidates when `force` is true).
 * Uncached titles come first in curated priority order, followed by the oldest
 * stale titles. Optional `cursor` rotates selection across ticks so poison
 * works cannot starve later titles even across cold Edge isolates, and
 * `backoffUntil` skips recently failed/missing works within the isolate.
 */
export const pickStalePopularWorks = (
    titles: readonly string[],
    existingRows: readonly CacheFreshnessRow[],
    nowMs = Date.now(),
    options: StalePickOptions = {},
): StalePickResult => {
    const limit = Math.max(0, Math.min(options.limit ?? DEFAULT_WARM_LIMIT, MAX_WARM_LIMIT));
    const force = options.force === true;
    const freshCutoff = nowMs - (WORK_CACHE_TTL_MS - WARM_REFRESH_LEAD_MS);
    const excludeKeys = options.excludeKeys;
    const backoffUntil = options.backoffUntil;
    const staleLicenseKeys = options.staleLicenseKeys;

    const fetchedByKey = new Map<string, number>();
    for (const row of existingRows) {
        const ts = Date.parse(row.fetched_at);
        if (Number.isFinite(ts)) {
            fetchedByKey.set(row.cache_key, ts);
        }
    }

    const missing: string[] = [];
    const stale: Array<{ title: string; fetchedAt: number }> = [];
    let skippedBackedOff = 0;

    for (const title of titles) {
        const key = workCacheKey(title);
        if (!key || excludeKeys?.has(key)) {
            continue;
        }
        if (!force && backoffUntil) {
            const retryAt = backoffUntil.get(key);
            if (retryAt !== undefined && retryAt > nowMs) {
                skippedBackedOff += 1;
                continue;
            }
        }
        const fetchedAt = fetchedByKey.get(key);
        if (fetchedAt === undefined) {
            missing.push(title);
        } else if (force || fetchedAt <= freshCutoff || staleLicenseKeys?.has(key)) {
            stale.push({ title, fetchedAt });
        }
    }

    stale.sort((a, b) => a.fetchedAt - b.fetchedAt);
    const baseOrdered = [...missing, ...stale.map((item) => item.title)];
    const rawCursor =
        typeof options.cursor === 'number' && Number.isFinite(options.cursor) ? Math.floor(options.cursor) : 0;
    const offset =
        baseOrdered.length > 0 ? ((rawCursor % baseOrdered.length) + baseOrdered.length) % baseOrdered.length : 0;
    const ordered = offset > 0 ? [...baseOrdered.slice(offset), ...baseOrdered.slice(0, offset)] : baseOrdered;
    const selected = ordered.slice(0, limit);
    return {
        selected,
        ordered,
        totalStale: ordered.length,
        remainingAfterBatch: Math.max(0, ordered.length - selected.length),
        skippedBackedOff,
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
    backoffUntil?: Map<string, number>;
}

export interface WarmPopularOptions {
    titles?: readonly string[];
    excludeTitles?: readonly string[];
    limit?: number;
    force?: boolean;
    dryRun?: boolean;
    delayMs?: number;
    budgetMs?: number;
    cursor?: number;
    retryBackoffMs?: number;
}

export interface WarmedWorkSummary {
    title: string;
    canonicalTitle: string;
    editions: number;
    licenseSource: 'cache' | 'live';
    licensesVerified: boolean;
}

export interface WarmPopularResult {
    warmed: WarmedWorkSummary[];
    missing: string[];
    failed: Array<{ workId: string; title: string; error: string }>;
    deferred: string[];
    failedCount: number;
    selected: string[];
    candidates?: string[];
    nextCursor: number;
    skippedBackedOff: number;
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

const findStaleLicenseWorkKeys = async (
    admin: SupabaseClient,
    existingRows: readonly CacheFreshnessRow[],
    nowMs: number,
): Promise<Set<string>> => {
    const workFreshCutoff = nowMs - (WORK_CACHE_TTL_MS - WARM_REFRESH_LEAD_MS);
    const licenseFreshCutoff = nowMs - (LICENSE_TTL_MS - WARM_REFRESH_LEAD_MS);

    const filesByWorkKey = new Map<string, string[]>();
    const allFilenames: string[] = [];
    const seenFiles = new Set<string>();

    for (const row of existingRows) {
        const ts = Date.parse(row.fetched_at);
        if (!Number.isFinite(ts) || ts <= workFreshCutoff) {
            continue;
        }
        if (!Array.isArray(row.editions) || row.editions.length === 0) {
            continue;
        }
        const filenames = row.editions
            .map((e) => (typeof e?.filename === 'string' ? e.filename.trim() : ''))
            .filter(Boolean);
        if (filenames.length === 0) {
            continue;
        }
        filesByWorkKey.set(row.cache_key, filenames);
        for (const filename of filenames) {
            if (!seenFiles.has(filename)) {
                seenFiles.add(filename);
                allFilenames.push(filename);
            }
        }
    }

    const staleKeys = new Set<string>();
    if (allFilenames.length === 0) {
        return staleKeys;
    }

    const freshFiles = new Set<string>();
    for (let i = 0; i < allFilenames.length; i += 150) {
        const chunk = allFilenames.slice(i, i + 150);
        const { data, error } = await admin
            .from('imslp_file_licenses')
            .select('filename, fetched_at')
            .in('filename', chunk);
        if (error) {
            throw new Error(`Could not read imslp_file_licenses: ${error.message}`);
        }
        for (const row of (data ?? []) as Array<{ filename: string; fetched_at: string }>) {
            const ts = Date.parse(row.fetched_at);
            if (Number.isFinite(ts) && ts > licenseFreshCutoff) {
                freshFiles.add(row.filename);
            }
        }
    }

    for (const [cacheKey, filenames] of filesByWorkKey) {
        if (filenames.some((filename) => !freshFiles.has(filename))) {
            staleKeys.add(cacheKey);
        }
    }

    return staleKeys;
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

    const excludeKeys = new Set<string>();
    for (const raw of options.excludeTitles ?? []) {
        const key = workCacheKey(raw);
        if (key) {
            excludeKeys.add(key);
        }
    }

    const limit = Math.max(0, Math.min(options.limit ?? DEFAULT_WARM_LIMIT, MAX_WARM_LIMIT));
    const delayMs = Math.max(0, options.delayMs ?? DEFAULT_WARM_DELAY_MS);
    const budgetMs = options.budgetMs ?? DEFAULT_WARM_BUDGET_MS;
    const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
    const cursor =
        typeof options.cursor === 'number' && Number.isFinite(options.cursor) ? Math.floor(options.cursor) : 0;
    const sleep = deps.sleep ?? defaultSleep;
    const logError = deps.logError ?? defaultLogError;
    const now = deps.now ?? Date.now;
    const backoffUntil = deps.backoffUntil ?? defaultBackoffUntil;
    const startMs = now();
    const deadlineMs = Number.isFinite(budgetMs) ? startMs + Math.max(0, budgetMs) : Infinity;
    const dryRun = options.dryRun === true;
    const force = options.force === true;

    const keys = deduped.map((t) => workCacheKey(t));
    const existingRows: CacheFreshnessRow[] = [];
    // Chunk IN() queries to keep PostgREST URL lengths comfortably bounded.
    for (let i = 0; i < keys.length; i += 80) {
        const chunk = keys.slice(i, i + 80);
        const { data, error } = await deps.admin
            .from('imslp_work_editions_cache')
            .select('cache_key, fetched_at, editions')
            .in('cache_key', chunk);
        if (error) {
            throw new Error(`Could not read imslp_work_editions_cache: ${error.message}`);
        }
        for (const row of (data ?? []) as CacheFreshnessRow[]) {
            existingRows.push(row);
        }
    }

    const staleLicenseKeys = force ? undefined : await findStaleLicenseWorkKeys(deps.admin, existingRows, startMs);

    const picked = pickStalePopularWorks(deduped, existingRows, startMs, {
        limit,
        force,
        cursor,
        excludeKeys: excludeKeys.size > 0 ? excludeKeys : undefined,
        backoffUntil,
        staleLicenseKeys,
    });

    if (dryRun || picked.selected.length === 0) {
        return {
            warmed: [],
            missing: [],
            failed: [],
            deferred: [],
            failedCount: 0,
            selected: picked.selected,
            ...(dryRun ? { candidates: picked.ordered } : {}),
            nextCursor: cursor,
            skippedBackedOff: picked.skippedBackedOff,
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
    const deferred: string[] = [];
    let requests = 0;

    for (let i = 0; i < picked.selected.length; i++) {
        const currentMs = now();
        const sleepNeeded = i > 0 && delayMs > 0 ? delayMs : 0;
        if (currentMs + sleepNeeded >= deadlineMs) {
            deferred.push(...picked.selected.slice(i));
            break;
        }
        if (sleepNeeded > 0) {
            await sleep(sleepNeeded);
            if (now() >= deadlineMs) {
                deferred.push(...picked.selected.slice(i));
                break;
            }
        }

        const title = picked.selected[i]!;
        const workId = workCacheKey(title);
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
            if (!fetched.found || fetched.cachedEditions.length === 0) {
                missing.push(title);
                if (retryBackoffMs > 0) {
                    backoffUntil.set(workId, now() + retryBackoffMs);
                }
                continue;
            }
            // Do not refresh imslp_work_editions_cache or mark the work warmed
            // until license clearances are verified and persisted — otherwise a
            // transient license outage suppresses retries for 6 days.
            if (fetched.licenseSource === 'unavailable') {
                throw new Error('License lookup unavailable');
            }
            if (!fetched.licenseCacheWriteOk) {
                throw new Error('License cache write failed');
            }
            const writeResult = await writeWorkEditionsCache(
                deps.admin,
                title,
                fetched.canonicalTitle,
                fetched.cachedEditions,
                fetched.allCredits,
            );
            if (!writeResult.ok) {
                throw new Error(`Cache write failed: ${writeResult.error}`);
            }
            backoffUntil.delete(workId);
            warmed.push({
                title,
                canonicalTitle: fetched.canonicalTitle,
                editions: fetched.cachedEditions.length,
                licenseSource: fetched.licenseSource,
                licensesVerified: true,
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'warm failed';
            logError({ event: 'imslp_popular_warm_error', workId, error: message });
            failed.push({ workId, title, error: message });
            if (retryBackoffMs > 0) {
                backoffUntil.set(workId, now() + retryBackoffMs);
            }
        }
    }

    // Align remainingStale with what pickStalePopularWorks will select next:
    // deferred works stay selectable; failed and missing works stay selectable
    // unless retry backoff is active (and not overridden by force).
    const reselectableFailures = retryBackoffMs > 0 && !force ? 0 : failed.length + missing.length;
    const remainingStale = picked.remainingAfterBatch + deferred.length + reselectableFailures;
    const nextCursor = remainingStale > 0 ? (cursor + reselectableFailures) % remainingStale : 0;

    return {
        warmed,
        missing,
        failed,
        deferred,
        failedCount: failed.length,
        selected: picked.selected,
        nextCursor,
        skippedBackedOff: picked.skippedBackedOff,
        totalCandidates: deduped.length,
        totalStaleBefore: picked.totalStale,
        remainingStale,
        requests,
        dryRun: false,
    };
};
