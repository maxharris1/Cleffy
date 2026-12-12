#!/usr/bin/env node
/**
 * Pre-warm `imslp_work_editions_cache` + `imslp_file_licenses` for curated
 * `POPULAR_WORKS` by invoking the `imslp-sync` Edge Function in resumable
 * batches (`mode: "warm-popular"`).
 *
 * Usage:
 *   npm run imslp:warm-popular
 *   npm run imslp:warm-popular -- --limit 12 --batch 4
 *   npm run imslp:warm-popular -- --title "Für Elise, WoO 59 (Beethoven, Ludwig van)"
 *   npm run imslp:warm-popular -- --dry-run
 *
 * Env:
 *   SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or IMSLP_SYNC_SECRET).
 *   When SUPABASE_URL is unset, defaults to the local stack from
 *   supabase/config.toml with the public local demo service-role key.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_SERVICE_ROLE_KEY =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const canonicalTitleKey = (title) => {
    const normalized = title.trim().replace(/_/g, ' ').replace(/\s+/g, ' ');
    if (!normalized) return '';
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
};

const dedupeTitles = (titles) => {
    const seen = new Set();
    const out = [];
    for (const raw of titles) {
        const title = String(raw).trim();
        const key = canonicalTitleKey(title);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(title);
    }
    return out;
};

export const parseArgs = (argv) => {
    const out = { limit: Infinity, batch: 4, titles: [], force: false, dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            out.dryRun = true;
        } else if (arg === '--force') {
            out.force = true;
        } else if (arg === '--limit') {
            const val = Number(argv[++i]);
            if (!Number.isInteger(val) || val <= 0) throw new Error('--limit must be a positive integer');
            out.limit = val;
        } else if (arg === '--batch') {
            const val = Number(argv[++i]);
            if (!Number.isInteger(val) || val <= 0 || val > 10) {
                throw new Error('--batch must be an integer between 1 and 10');
            }
            out.batch = val;
        } else if (arg === '--title') {
            const val = argv[++i];
            if (!val) throw new Error('--title needs a work title');
            out.titles.push(val);
        } else {
            throw new Error(`unknown flag: ${arg}`);
        }
    }
    return out;
};

const localApiPort = () => {
    const toml = readFileSync(resolve(ROOT, 'supabase/config.toml'), 'utf8');
    const section = toml.split(/^\[api\]\s*$/m)[1]?.split(/^\[/m)[0] ?? '';
    const port = section.match(/^\s*port\s*=\s*(\d+)/m)?.[1];
    if (!port) throw new Error('could not read [api] port from supabase/config.toml');
    return port;
};

const resolveTarget = () => {
    const url = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const syncSecret = process.env.IMSLP_SYNC_SECRET;
    if (url) {
        if (!serviceKey && !syncSecret) {
            throw new Error('set SUPABASE_SERVICE_ROLE_KEY or IMSLP_SYNC_SECRET alongside SUPABASE_URL');
        }
        return {
            url: url.replace(/\/+$/, ''),
            headers: {
                'Content-Type': 'application/json',
                ...(serviceKey ? { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey } : {}),
                ...(syncSecret ? { 'x-imslp-sync-secret': syncSecret } : {}),
            },
            label: url,
        };
    }
    const local = `http://127.0.0.1:${localApiPort()}`;
    return {
        url: local,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}`,
            apikey: LOCAL_SERVICE_ROLE_KEY,
        },
        label: `${local} (local stack)`,
    };
};

const invokeSync = async (fetchImpl, target, payload) => {
    const res = await fetchImpl(`${target.url}/functions/v1/imslp-sync`, {
        method: 'POST',
        headers: target.headers,
        body: JSON.stringify(payload),
    });
    const text = await res.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(`imslp-sync returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    if (!res.ok) {
        throw new Error(`imslp-sync returned HTTP ${res.status}: ${data.error ?? text.slice(0, 300)}`);
    }
    return data;
};

export const runWarmPopularCli = async (
    args,
    { target, fetchImpl = globalThis.fetch, log = console.log, warn = console.warn } = {},
) => {
    log(
        `[imslp-warm-popular] target=${target.label} batch=${args.batch} limit=${
            Number.isFinite(args.limit) ? args.limit : 'all'
        }${args.dryRun ? ' (dry run)' : ''}${args.force ? ' (force)' : ''}`,
    );

    const explicitTitles = dedupeTitles(args.titles);

    if (args.dryRun) {
        const dryTitles =
            explicitTitles.length > 0 && Number.isFinite(args.limit)
                ? explicitTitles.slice(0, args.limit)
                : explicitTitles;
        const data = await invokeSync(fetchImpl, target, {
            mode: 'warm-popular',
            limit: Math.min(args.batch, Number.isFinite(args.limit) ? args.limit : args.batch),
            ...(dryTitles.length > 0 ? { titles: dryTitles } : {}),
            force: args.force,
            dryRun: true,
        });
        log(
            `[imslp-warm-popular] dry-run: ${data.totalStaleBefore}/${data.totalCandidates} stale/missing; next batch (${data.selected.length}):`,
        );
        for (const title of data.selected) {
            log(`  - ${title}`);
        }
        return { exitCode: 0, totalWarmed: 0, totalFailed: 0, totalMissing: 0, totalRequests: 0, batches: 1 };
    }

    let totalWarmed = 0;
    let totalFailed = 0;
    let totalMissing = 0;
    let totalRequests = 0;
    let hadFullBatchFailure = false;
    let batchNum = 0;

    // Build a finite candidate queue whenever explicit --title flags OR --force
    // are given, so every title is attempted (and forced) at most once and
    // repeated --title flags are consumed across as many batches as needed.
    let finiteQueue = null;
    if (explicitTitles.length > 0) {
        finiteQueue = Number.isFinite(args.limit) ? explicitTitles.slice(0, args.limit) : [...explicitTitles];
    } else if (args.force) {
        const discovery = await invokeSync(fetchImpl, target, {
            mode: 'warm-popular',
            limit: args.batch,
            force: true,
            dryRun: true,
        });
        const discovered = dedupeTitles(
            Array.isArray(discovery.candidates) ? discovery.candidates : (discovery.selected ?? []),
        );
        finiteQueue = Number.isFinite(args.limit) ? discovered.slice(0, args.limit) : discovered;
    }

    const recordBatch = (data) => {
        const warmed = data.warmed ?? [];
        const failed = data.failed ?? [];
        const missing = data.missing ?? [];
        const deferred = data.deferred ?? [];
        totalWarmed += warmed.length;
        totalFailed += failed.length;
        totalMissing += missing.length;
        totalRequests += data.requests ?? 0;

        log(
            `[imslp-warm-popular] batch #${batchNum}: warmed=${warmed.length} missing=${missing.length} failed=${failed.length} deferred=${deferred.length} remainingStale=${data.remainingStale} requests=${data.requests}`,
        );
        for (const item of warmed) {
            log(`  ✓ ${item.canonicalTitle} (${item.editions} editions, licenses=${item.licenseSource})`);
        }
        for (const item of failed) {
            warn(`  ✗ ${item.title || '(batch)'}: ${item.error}`);
        }
        const batchCompletelyFailed = Boolean(data.error) || (failed.length > 0 && warmed.length === 0);
        if (batchCompletelyFailed) {
            hadFullBatchFailure = true;
        }
        return { warmed, failed, missing, deferred, batchCompletelyFailed };
    };

    if (finiteQueue !== null) {
        const retriedDeferred = new Set();
        while (finiteQueue.length > 0) {
            batchNum++;
            const chunk = finiteQueue.splice(0, args.batch);
            const data = await invokeSync(fetchImpl, target, {
                mode: 'warm-popular',
                limit: chunk.length,
                titles: chunk,
                force: args.force,
                dryRun: false,
            });
            const { deferred, batchCompletelyFailed } = recordBatch(data);
            if (data.error) {
                break;
            }
            // Re-queue deferred titles at most once so a slow deadline never loops forever.
            if (deferred.length > 0) {
                const retryable = [];
                for (const title of deferred) {
                    const key = canonicalTitleKey(title);
                    if (key && !retriedDeferred.has(key)) {
                        retriedDeferred.add(key);
                        retryable.push(title);
                    }
                }
                if (retryable.length > 0) {
                    finiteQueue.unshift(...retryable);
                }
            }
            if (batchCompletelyFailed && explicitTitles.length === 0) {
                break;
            }
        }
    } else {
        let remainingBudget = args.limit;
        const attempted = new Set();
        let cursor = 0;

        while (remainingBudget > 0) {
            batchNum++;
            const thisLimit = Math.min(args.batch, remainingBudget);
            const data = await invokeSync(fetchImpl, target, {
                mode: 'warm-popular',
                limit: thisLimit,
                ...(attempted.size > 0 ? { excludeTitles: [...attempted] } : {}),
                cursor,
                force: false,
                dryRun: false,
            });
            const { warmed, failed, missing, deferred, batchCompletelyFailed } = recordBatch(data);
            for (const item of warmed) {
                if (item?.title) attempted.add(item.title);
            }
            for (const item of failed) {
                if (item?.title) attempted.add(item.title);
            }
            for (const title of missing) {
                if (title) attempted.add(title);
            }
            const progressed = warmed.length + failed.length + missing.length;
            remainingBudget -= progressed;
            cursor = typeof data.nextCursor === 'number' ? data.nextCursor : 0;

            if (batchCompletelyFailed || data.remainingStale === 0 || (progressed === 0 && deferred.length === 0)) {
                break;
            }
            if (progressed === 0) {
                break;
            }
        }
    }

    log(
        `[imslp-warm-popular] done: warmed=${totalWarmed} missing=${totalMissing} failed=${totalFailed} totalRequests=${totalRequests}`,
    );
    const exitCode = hadFullBatchFailure || (totalFailed > 0 && totalWarmed === 0) ? 1 : 0;
    return { exitCode, totalWarmed, totalFailed, totalMissing, totalRequests, batches: batchNum };
};

const isDirectRun = () => {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(resolve(entry)).href;
};

if (isDirectRun()) {
    try {
        const args = parseArgs(process.argv.slice(2));
        const target = resolveTarget();
        const result = await runWarmPopularCli(args, { target });
        if (result.exitCode !== 0) {
            process.exit(result.exitCode);
        }
    } catch (err) {
        console.error(`imslp-warm-popular: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(2);
    }
}
