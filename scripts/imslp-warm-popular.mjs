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
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_SERVICE_ROLE_KEY =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const die = (message) => {
    console.error(`imslp-warm-popular: ${message}`);
    process.exit(2);
};

const parseArgs = (argv) => {
    const out = { limit: Infinity, batch: 4, titles: [], force: false, dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            out.dryRun = true;
        } else if (arg === '--force') {
            out.force = true;
        } else if (arg === '--limit') {
            const val = Number(argv[++i]);
            if (!Number.isInteger(val) || val <= 0) die('--limit must be a positive integer');
            out.limit = val;
        } else if (arg === '--batch') {
            const val = Number(argv[++i]);
            if (!Number.isInteger(val) || val <= 0 || val > 10) die('--batch must be an integer between 1 and 10');
            out.batch = val;
        } else if (arg === '--title') {
            const val = argv[++i];
            if (!val) die('--title needs a work title');
            out.titles.push(val);
        } else {
            die(`unknown flag: ${arg}`);
        }
    }
    return out;
};

const localApiPort = () => {
    const toml = readFileSync(resolve(ROOT, 'supabase/config.toml'), 'utf8');
    const section = toml.split(/^\[api\]\s*$/m)[1]?.split(/^\[/m)[0] ?? '';
    const port = section.match(/^\s*port\s*=\s*(\d+)/m)?.[1];
    if (!port) die('could not read [api] port from supabase/config.toml');
    return port;
};

const resolveTarget = () => {
    const url = process.env.SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const syncSecret = process.env.IMSLP_SYNC_SECRET;
    if (url) {
        if (!serviceKey && !syncSecret) {
            die('set SUPABASE_SERVICE_ROLE_KEY or IMSLP_SYNC_SECRET alongside SUPABASE_URL');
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

const main = async () => {
    const args = parseArgs(process.argv.slice(2));
    const target = resolveTarget();
    console.log(
        `[imslp-warm-popular] target=${target.label} batch=${args.batch} limit=${
            Number.isFinite(args.limit) ? args.limit : 'all'
        }${args.dryRun ? ' (dry run)' : ''}${args.force ? ' (force)' : ''}`,
    );

    let totalWarmed = 0;
    let totalFailed = 0;
    let totalRequests = 0;
    let remainingBudget = args.limit;
    let batchNum = 0;

    while (remainingBudget > 0) {
        batchNum++;
        const thisLimit = Math.min(args.batch, remainingBudget);
        const res = await fetch(`${target.url}/functions/v1/imslp-sync`, {
            method: 'POST',
            headers: target.headers,
            body: JSON.stringify({
                mode: 'warm-popular',
                limit: thisLimit,
                ...(args.titles.length > 0 ? { titles: args.titles } : {}),
                force: args.force,
                dryRun: args.dryRun,
            }),
        });
        const text = await res.text();
        let data;
        try {
            data = JSON.parse(text);
        } catch {
            die(`imslp-sync returned HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        if (!res.ok) {
            die(`imslp-sync returned HTTP ${res.status}: ${data.error ?? text.slice(0, 300)}`);
        }

        if (args.dryRun) {
            console.log(
                `[imslp-warm-popular] dry-run: ${data.totalStaleBefore}/${data.totalCandidates} stale/missing; next batch (${data.selected.length}):`,
            );
            for (const title of data.selected) {
                console.log(`  - ${title}`);
            }
            return;
        }

        const warmed = data.warmed ?? [];
        const failed = data.failed ?? [];
        const missing = data.missing ?? [];
        totalWarmed += warmed.length;
        totalFailed += failed.length;
        totalRequests += data.requests ?? 0;
        remainingBudget -= warmed.length + failed.length + missing.length;

        console.log(
            `[imslp-warm-popular] batch #${batchNum}: warmed=${warmed.length} missing=${missing.length} failed=${failed.length} remainingStale=${data.remainingStale} requests=${data.requests}`,
        );
        for (const item of warmed) {
            console.log(`  ✓ ${item.canonicalTitle} (${item.editions} editions, licenses=${item.licenseSource})`);
        }
        for (const item of failed) {
            console.warn(`  ✗ ${item.title}: ${item.error}`);
        }
        if (warmed.length === 0 || data.remainingStale === 0 || args.titles.length > 0) {
            break;
        }
    }

    console.log(
        `[imslp-warm-popular] done: warmed=${totalWarmed} failed=${totalFailed} totalRequests=${totalRequests}`,
    );
    if (totalFailed > 0 && totalWarmed === 0) {
        process.exit(1);
    }
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
