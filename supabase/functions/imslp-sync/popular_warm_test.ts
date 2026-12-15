import { assertEquals } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { LICENSE_TTL_MS } from '../_shared/imslpLicense.ts';
import { WORK_CACHE_TTL_MS, workCacheKey } from '../_shared/imslpWorkCache.ts';
import {
    MAX_WARM_LIMIT,
    POPULAR_WORK_TITLES,
    WARM_REFRESH_LEAD_MS,
    pickStalePopularWorks,
    warmPopularWorks,
} from '../_shared/imslpPopularWarm.ts';

interface StoredWorkRow {
    cache_key: string;
    canonical_title: string;
    editions: Array<{ filename: string }>;
    credits: Record<string, unknown>;
    fetched_at: string;
}

interface StoredLicenseRow {
    filename: string;
    work_title: string;
    license: string;
    license_label: string | null;
    restriction: string | null;
    eu_hosted: boolean;
    downloadable: boolean;
    fetched_at: string;
}

interface FakeAdminOptions {
    failWorkCacheUpsert?: boolean;
    failLicenseUpsert?: boolean;
}

const makeFakeAdmin = (opts: FakeAdminOptions = {}) => {
    const workCache = new Map<string, StoredWorkRow>();
    const licenses = new Map<string, StoredLicenseRow>();

    const client = {
        from: (table: string) => {
            if (table === 'imslp_work_editions_cache') {
                return {
                    select: () => ({
                        in: (_col: string, keys: string[]) =>
                            Promise.resolve({
                                data: keys
                                    .map((k) => workCache.get(k))
                                    .filter((r): r is StoredWorkRow => Boolean(r))
                                    .map((r) => ({
                                        cache_key: r.cache_key,
                                        fetched_at: r.fetched_at,
                                        editions: r.editions,
                                    })),
                                error: null,
                            }),
                    }),
                    upsert: (rows: StoredWorkRow[]) => {
                        if (opts.failWorkCacheUpsert) {
                            return Promise.resolve({ error: { message: 'work cache write denied' } });
                        }
                        for (const row of rows) {
                            workCache.set(row.cache_key, row);
                        }
                        return Promise.resolve({ error: null });
                    },
                };
            }
            if (table === 'imslp_file_licenses') {
                return {
                    select: () => ({
                        in: (_col: string, filenames: string[]) =>
                            Promise.resolve({
                                data: filenames
                                    .map((f) => licenses.get(f))
                                    .filter((r): r is StoredLicenseRow => Boolean(r)),
                                error: null,
                            }),
                    }),
                    upsert: (rows: StoredLicenseRow[]) => {
                        if (opts.failLicenseUpsert) {
                            return Promise.resolve({ error: { message: 'license cache write denied' } });
                        }
                        for (const row of rows) {
                            licenses.set(row.filename, row);
                        }
                        return Promise.resolve({ error: null });
                    },
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        },
    };

    return { workCache, licenses, client: client as unknown as SupabaseClient };
};

const makeWorkMocks = (
    options: {
        brokenTitles?: ReadonlySet<string>;
        missingTitles?: ReadonlySet<string>;
        htmlByTitle?: (title: string) => string | null;
        onFetchTitle?: (title: string) => void;
    } = {},
) => {
    const filenameFor = (title: string) => `PMLP-${workCacheKey(title).replace(/[^a-zA-Z0-9]+/g, '_')}.pdf`;

    const mwFetch = (params: Record<string, string>): Promise<unknown> => {
        if (params.prop === 'imageinfo') {
            const files = (params.titles ?? '').split('|').filter(Boolean);
            const pages: Record<string, unknown> = {};
            files.forEach((f, idx) => {
                pages[String(idx + 1)] = {
                    title: f,
                    imageinfo: [{ size: 42000, mime: 'application/pdf' }],
                };
            });
            return Promise.resolve({ query: { pages } });
        }
        const title = params.titles ?? '';
        options.onFetchTitle?.(title);
        if (options.brokenTitles?.has(title)) {
            return Promise.reject(new Error('IMSLP 503'));
        }
        if (options.missingTitles?.has(title)) {
            return Promise.resolve({ query: { pages: { '-1': { missing: true } } } });
        }
        const pdf = filenameFor(title);
        return Promise.resolve({
            query: {
                pages: {
                    '10': {
                        title,
                        images: [{ title: `File:${pdf}` }],
                        revisions: [
                            {
                                '*': `{{#fte:imslpfile
|File Name 1=${pdf}
|File Description 1=Complete Score
|Publisher Information={{P|Breitkopf|Leipzig||1888}}
|Editor={{LinkEd|Max|Unger}}
}}`,
                            },
                        ],
                    },
                },
            },
        });
    };

    const fetchWorkPageHtml = (title: string): Promise<string | null> => {
        if (options.htmlByTitle) {
            return Promise.resolve(options.htmlByTitle(title));
        }
        const pdf = filenameFor(title);
        return Promise.resolve(`
            <div class="we_file_dlarrwrap">
                <a href="/wiki/Special:ImagefromIndex/12345/hfzv">Complete Score</a>
                <span class="we_file_info2"><a href="/wiki/File:${pdf}" title="File:${pdf}">#12345</a></span>
            </div>
            <div class="we_edition_info">
                <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=12345">tag</a></td></tr>
            </div>
        `);
    };

    return { mwFetch, fetchWorkPageHtml, filenameFor };
};

Deno.test('POPULAR_WORK_TITLES deduplicates titles while keeping curated priority order', () => {
    const keys = POPULAR_WORK_TITLES.map((t) => workCacheKey(t));
    assertEquals(new Set(keys).size, POPULAR_WORK_TITLES.length);
    assertEquals(POPULAR_WORK_TITLES.length > 50, true);
    assertEquals(POPULAR_WORK_TITLES[0], 'Piano Sonata No.14, Op.27 No.2 (Beethoven, Ludwig van)');
});

Deno.test(
    'pickStalePopularWorks prioritizes missing works, then oldest near-expiry works, skipping fresh entries',
    () => {
        const now = Date.parse('2026-12-07T12:00:00Z');
        const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
        const nearExpiryOlder = new Date(now - (WORK_CACHE_TTL_MS - WARM_REFRESH_LEAD_MS) - 10_000).toISOString();
        const nearExpiryNewer = new Date(now - (WORK_CACHE_TTL_MS - WARM_REFRESH_LEAD_MS) - 1_000).toISOString();

        const titles = ['Work Fresh', 'Work Near Newer', 'Work Missing', 'Work Near Older'];
        const existing = [
            { cache_key: workCacheKey('Work Fresh'), fetched_at: freshTs },
            { cache_key: workCacheKey('Work Near Newer'), fetched_at: nearExpiryNewer },
            { cache_key: workCacheKey('Work Near Older'), fetched_at: nearExpiryOlder },
        ];

        const picked = pickStalePopularWorks(titles, existing, now, { limit: 2 });
        assertEquals(picked.selected, ['Work Missing', 'Work Near Older']);
        assertEquals(picked.totalStale, 3);
        assertEquals(picked.remainingAfterBatch, 1);

        const forced = pickStalePopularWorks(titles, existing, now, { limit: 99, force: true });
        assertEquals(forced.selected.length, Math.min(titles.length, MAX_WARM_LIMIT));
        assertEquals(forced.selected[0], 'Work Missing');
    },
);

Deno.test(
    'warmPopularWorks populates both imslp_work_editions_cache and imslp_file_licenses and isolates failures',
    async () => {
        const { workCache, licenses, client } = makeFakeAdmin();
        const { mwFetch, fetchWorkPageHtml, filenameFor } = makeWorkMocks({
            brokenTitles: new Set(['Broken Work']),
            missingTitles: new Set(['Missing Work']),
        });
        const backoffUntil = new Map<string, number>();

        // Dry run should report candidates with zero IMSLP requests.
        const dry = await warmPopularWorks(
            { admin: client, mwFetch, fetchWorkPageHtml, sleep: () => Promise.resolve(), backoffUntil },
            {
                titles: ['Für Elise, WoO 59 (Beethoven, Ludwig van)', 'Broken Work', 'Missing Work'],
                limit: 5,
                dryRun: true,
            },
        );
        assertEquals(dry.requests, 0);
        assertEquals(dry.selected.length, 3);
        assertEquals(dry.candidates?.length, 3);
        assertEquals(workCache.size, 0);

        // Live warm populates caches, emits structured error logs, and isolates broken/missing works.
        const loggedErrors: Array<{ event: string; workId: string; error: string }> = [];
        const res = await warmPopularWorks(
            {
                admin: client,
                mwFetch,
                fetchWorkPageHtml,
                sleep: () => Promise.resolve(),
                logError: (entry) => loggedErrors.push(entry),
                backoffUntil,
            },
            {
                titles: ['Für Elise, WoO 59 (Beethoven, Ludwig van)', 'Broken Work', 'Missing Work'],
                limit: 5,
                delayMs: 0,
            },
        );

        assertEquals(res.warmed.length, 1);
        assertEquals(res.warmed[0]?.editions, 1);
        assertEquals(res.warmed[0]?.licensesVerified, true);
        assertEquals(res.missing, ['Missing Work']);
        assertEquals(res.failedCount, 1);
        assertEquals(res.failed.length, 1);
        assertEquals(res.failed[0]?.title, 'Broken Work');
        assertEquals(res.failed[0]?.workId, workCacheKey('Broken Work'));
        assertEquals(loggedErrors, [
            {
                event: 'imslp_popular_warm_error',
                workId: workCacheKey('Broken Work'),
                error: 'IMSLP 503',
            },
        ]);
        assertEquals(workCache.has(workCacheKey('Für Elise, WoO 59 (Beethoven, Ludwig van)')), true);
        assertEquals(licenses.has(filenameFor('Für Elise, WoO 59 (Beethoven, Ludwig van)')), true);
    },
);

Deno.test('warmPopularWorks counts failed imslp_work_editions_cache writes as failures, not warmed', async () => {
    const { workCache, client } = makeFakeAdmin({ failWorkCacheUpsert: true });
    const { mwFetch, fetchWorkPageHtml } = makeWorkMocks();
    const loggedErrors: Array<{ event: string; workId: string; error: string }> = [];

    const res = await warmPopularWorks(
        {
            admin: client,
            mwFetch,
            fetchWorkPageHtml,
            sleep: () => Promise.resolve(),
            logError: (entry) => loggedErrors.push(entry),
            backoffUntil: new Map(),
        },
        { titles: ['Work A'], limit: 2, delayMs: 0 },
    );

    assertEquals(res.warmed.length, 0);
    assertEquals(res.failedCount, 1);
    assertEquals(res.failed[0]?.error.includes('work cache write denied'), true);
    assertEquals(loggedErrors.length, 1);
    assertEquals(workCache.size, 0);
});

Deno.test(
    'warmPopularWorks fails works when license fetch or license cache write fails and does not refresh editions cache',
    async () => {
        // Case 1: fetchWorkPageHtml returns null (licenseSource === 'unavailable')
        {
            const { workCache, client } = makeFakeAdmin();
            const { mwFetch, fetchWorkPageHtml } = makeWorkMocks({ htmlByTitle: () => null });
            const res = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    logError: () => {},
                    backoffUntil: new Map(),
                },
                { titles: ['Work Unverified'], limit: 2, delayMs: 0 },
            );
            assertEquals(res.warmed.length, 0);
            assertEquals(res.failedCount, 1);
            assertEquals(res.failed[0]?.error, 'License lookup unavailable');
            assertEquals(workCache.size, 0);
        }

        // Case 2: imslp_file_licenses upsert returns PostgREST error
        {
            const { workCache, client } = makeFakeAdmin({ failLicenseUpsert: true });
            const { mwFetch, fetchWorkPageHtml } = makeWorkMocks();
            const res = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    logError: () => {},
                    backoffUntil: new Map(),
                },
                { titles: ['Work License Write Fail'], limit: 2, delayMs: 0 },
            );
            assertEquals(res.warmed.length, 0);
            assertEquals(res.failedCount, 1);
            assertEquals(res.failed[0]?.error, 'License cache write failed');
            assertEquals(workCache.size, 0);
        }

        // Case 3: Work has fresh editions row, but missing/stale license row -> still selected and warmed
        {
            const nowMs = Date.parse('2026-12-07T12:00:00Z');
            const { workCache, licenses, client } = makeFakeAdmin();
            const { mwFetch, fetchWorkPageHtml, filenameFor } = makeWorkMocks();
            const title = 'Fresh Editions Stale License';
            const pdf = filenameFor(title);
            workCache.set(workCacheKey(title), {
                cache_key: workCacheKey(title),
                canonical_title: title,
                editions: [{ filename: pdf }],
                credits: {},
                fetched_at: new Date(nowMs - 60_000).toISOString(),
            });
            licenses.set(pdf, {
                filename: pdf,
                work_title: title,
                license: 'public_domain',
                license_label: 'Public Domain',
                restriction: null,
                eu_hosted: false,
                downloadable: true,
                fetched_at: new Date(nowMs - LICENSE_TTL_MS - 1_000).toISOString(),
            });

            const res = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    now: () => nowMs,
                    backoffUntil: new Map(),
                },
                { titles: [title], limit: 2, delayMs: 0 },
            );
            assertEquals(res.selected, [title]);
            assertEquals(res.warmed.length, 1);
            assertEquals(res.warmed[0]?.licensesVerified, true);
        }
    },
);

Deno.test('warmPopularWorks enforces shared batch deadline and reports unattempted works as deferred', async () => {
    const { client } = makeFakeAdmin();
    let clock = 1_000_000;
    const attempted: string[] = [];
    const { mwFetch, fetchWorkPageHtml } = makeWorkMocks({
        onFetchTitle: (title) => {
            attempted.push(title);
            // Each work takes 20 s of simulated wall time.
            clock += 20_000;
        },
    });

    const res = await warmPopularWorks(
        {
            admin: client,
            mwFetch,
            fetchWorkPageHtml,
            sleep: () => Promise.resolve(),
            now: () => clock,
            backoffUntil: new Map(),
        },
        {
            titles: ['Work 1', 'Work 2', 'Work 3', 'Work 4'],
            limit: 4,
            delayMs: 0,
            budgetMs: 35_000,
        },
    );

    // Work 1 runs at t=0..20s, Work 2 runs at t=20..40s (>= 35s deadline), Work 3 & 4 are deferred.
    assertEquals(attempted, ['Work 1', 'Work 2']);
    assertEquals(res.warmed.length, 2);
    assertEquals(res.deferred, ['Work 3', 'Work 4']);
    assertEquals(res.remainingStale, 2);
});

Deno.test(
    'warmPopularWorks prevents poison-work starvation (backoff + rotating cursor) and aligns remainingStale with selection',
    async () => {
        const titles = ['Poison 1', 'Missing 1', 'Healthy 1', 'Healthy 2'];

        // 1. With retry backoff active: Poison 1 and Missing 1 are backed off so batch 2 warms Healthy 1 & 2,
        //    and remainingStale strictly equals the next dry-run's totalStaleBefore.
        {
            const { client } = makeFakeAdmin();
            const { mwFetch, fetchWorkPageHtml } = makeWorkMocks({
                brokenTitles: new Set(['Poison 1']),
                missingTitles: new Set(['Missing 1']),
            });
            const backoffUntil = new Map<string, number>();
            const nowMs = Date.parse('2026-12-07T12:00:00Z');

            const batch1 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    now: () => nowMs,
                    logError: () => {},
                    backoffUntil,
                },
                { titles, limit: 2, delayMs: 0, retryBackoffMs: 60_000 },
            );
            assertEquals(batch1.selected, ['Poison 1', 'Missing 1']);
            assertEquals(batch1.failedCount, 1);
            assertEquals(batch1.missing, ['Missing 1']);
            assertEquals(batch1.remainingStale, 2);

            const dryAfter1 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    now: () => nowMs,
                    backoffUntil,
                },
                { titles, limit: 2, dryRun: true, retryBackoffMs: 60_000 },
            );
            assertEquals(batch1.remainingStale, dryAfter1.totalStaleBefore);
            assertEquals(dryAfter1.selected, ['Healthy 1', 'Healthy 2']);

            const batch2 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    now: () => nowMs,
                    logError: () => {},
                    backoffUntil,
                },
                { titles, limit: 2, delayMs: 0, retryBackoffMs: 60_000 },
            );
            assertEquals(
                batch2.warmed.map((w) => w.title),
                ['Healthy 1', 'Healthy 2'],
            );
            assertEquals(batch2.remainingStale, 0);
        }

        // 2. Without in-isolate backoff (simulating cold Edge isolates): rotating cursor still reaches Healthy 1 & 2,
        //    and remainingStale includes failed + missing to match next selection.
        {
            const { client } = makeFakeAdmin();
            const { mwFetch, fetchWorkPageHtml } = makeWorkMocks({
                brokenTitles: new Set(['Poison 1']),
                missingTitles: new Set(['Missing 1']),
            });
            const batch1 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    logError: () => {},
                    backoffUntil: new Map(),
                },
                { titles, limit: 2, delayMs: 0, retryBackoffMs: 0, cursor: 0 },
            );
            assertEquals(batch1.selected, ['Poison 1', 'Missing 1']);
            assertEquals(batch1.remainingStale, 4);
            assertEquals(batch1.nextCursor, 2);

            const dryAfter1 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    backoffUntil: new Map(),
                },
                { titles, limit: 2, dryRun: true, retryBackoffMs: 0, cursor: batch1.nextCursor },
            );
            assertEquals(batch1.remainingStale, dryAfter1.totalStaleBefore);
            assertEquals(dryAfter1.selected, ['Healthy 1', 'Healthy 2']);

            const batch2 = await warmPopularWorks(
                {
                    admin: client,
                    mwFetch,
                    fetchWorkPageHtml,
                    sleep: () => Promise.resolve(),
                    logError: () => {},
                    backoffUntil: new Map(),
                },
                { titles, limit: 2, delayMs: 0, retryBackoffMs: 0, cursor: batch1.nextCursor },
            );
            assertEquals(
                batch2.warmed.map((w) => w.title),
                ['Healthy 1', 'Healthy 2'],
            );
            assertEquals(batch2.remainingStale, 2);
        }
    },
);
