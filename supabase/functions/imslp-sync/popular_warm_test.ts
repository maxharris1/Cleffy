import { assertEquals } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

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
    editions: unknown[];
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

const makeFakeAdmin = () => {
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
                                    .map((r) => ({ cache_key: r.cache_key, fetched_at: r.fetched_at })),
                                error: null,
                            }),
                    }),
                    upsert: (rows: StoredWorkRow[]) => {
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

        const mwFetch = (params: Record<string, string>): Promise<unknown> => {
            if (params.titles === 'Broken Work') {
                return Promise.reject(new Error('IMSLP 503'));
            }
            if (params.titles === 'Missing Work') {
                return Promise.resolve({ query: { pages: { '-1': { missing: true } } } });
            }
            if (params.prop === 'imageinfo') {
                return Promise.resolve({
                    query: {
                        pages: {
                            '1': {
                                title: 'File:PMLP01-Score.pdf',
                                imageinfo: [{ size: 42000, mime: 'application/pdf' }],
                            },
                        },
                    },
                });
            }
            return Promise.resolve({
                query: {
                    pages: {
                        '10': {
                            title: 'Für Elise, WoO 59 (Beethoven, Ludwig van)',
                            images: [{ title: 'File:PMLP01-Score.pdf' }],
                            revisions: [
                                {
                                    '*': `{{#fte:imslpfile
|File Name 1=PMLP01-Score.pdf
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

        // Minimal rendered IMSLP HTML carrying a Public Domain copyright cell for index 12345.
        const fetchWorkPageHtml = () =>
            Promise.resolve(`
            <div class="we_file_dlarrwrap">
                <a href="/wiki/Special:ImagefromIndex/12345/hfzv">Complete Score</a>
                <span class="we_file_info2"><a href="/wiki/File:PMLP01-Score.pdf" title="File:PMLP01-Score.pdf">#12345</a></span>
            </div>
            <div class="we_edition_info">
                <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=12345">tag</a></td></tr>
            </div>
        `);

        // Dry run should report candidates with zero IMSLP requests.
        const dry = await warmPopularWorks(
            { admin: client, mwFetch, fetchWorkPageHtml, sleep: () => Promise.resolve() },
            {
                titles: ['Für Elise, WoO 59 (Beethoven, Ludwig van)', 'Broken Work', 'Missing Work'],
                limit: 5,
                dryRun: true,
            },
        );
        assertEquals(dry.requests, 0);
        assertEquals(dry.selected.length, 3);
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
            },
            {
                titles: ['Für Elise, WoO 59 (Beethoven, Ludwig van)', 'Broken Work', 'Missing Work'],
                limit: 5,
                delayMs: 0,
            },
        );

        assertEquals(res.warmed.length, 1);
        assertEquals(res.warmed[0]?.editions, 1);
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
        assertEquals(licenses.has('PMLP01-Score.pdf'), true);
    },
);
