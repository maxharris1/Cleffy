import { assertEquals } from 'jsr:@std/assert@1';

import { categoriesToSync } from '../_shared/categorySync.ts';
import { resetWarmBackoff } from '../_shared/imslpPopularWarm.ts';
import {
    COMPOSER_FACETS,
    ERA_FACETS,
    FORM_FACETS,
    INSTRUMENT_BY_ID,
    INSTRUMENT_FACETS,
    KEY_FACETS,
} from '../_shared/searchFacetData.ts';

let handler: ((req: Request) => Promise<Response>) | undefined;
const realServe = Deno.serve;
(Deno as { serve: unknown }).serve = (h: (req: Request) => Promise<Response>) => {
    handler = h;
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve() };
};
try {
    await import('./index.ts');
} finally {
    (Deno as { serve: unknown }).serve = realServe;
}
if (!handler) throw new Error('imslp-sync did not call Deno.serve');
const serve = handler;

const SYNC_CATEGORIES = categoriesToSync(
    COMPOSER_FACETS,
    INSTRUMENT_FACETS,
    FORM_FACETS,
    ERA_FACETS,
    KEY_FACETS,
    INSTRUMENT_BY_ID['piano']?.category,
);

const withTestEnv = async (fn: () => Promise<void>) => {
    const prevUrl = Deno.env.get('SUPABASE_URL');
    const prevKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const prevSecret = Deno.env.get('IMSLP_SYNC_SECRET');
    Deno.env.set('SUPABASE_URL', 'https://supabase.test');
    Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test-key');
    Deno.env.set('IMSLP_SYNC_SECRET', 'test-sync-secret');
    try {
        await fn();
    } finally {
        if (prevUrl === undefined) Deno.env.delete('SUPABASE_URL');
        else Deno.env.set('SUPABASE_URL', prevUrl);
        if (prevKey === undefined) Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
        else Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', prevKey);
        if (prevSecret === undefined) Deno.env.delete('IMSLP_SYNC_SECRET');
        else Deno.env.set('IMSLP_SYNC_SECRET', prevSecret);
    }
};

const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const makeCronReq = (body: Record<string, unknown> = {}) =>
    new Request('https://edge.test/functions/v1/imslp-sync', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-imslp-sync-secret': 'test-sync-secret',
        },
        body: JSON.stringify(body),
    });

Deno.test(
    'imslp-sync cron tick warms popular works when every category is recently completed (state=ok within refresh window)',
    async () => {
        resetWarmBackoff();
        await withTestEnv(async () => {
            const originalFetch = globalThis.fetch;
            const recentIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const categoryRows = SYNC_CATEGORIES.map((category) => ({
                category,
                state: 'ok',
                active_generation: 1,
                building_generation: 0,
                building_started_at: null,
                cmcontinue: null,
                pages_done: 12,
                last_error: null,
                completed_at: recentIso,
                updated_at: recentIso,
            }));

            let categoryUpserts = 0;
            let workCacheUpserts = 0;
            let licenseUpserts = 0;

            globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                const method = init?.method ?? (input instanceof Request ? input.method : 'GET');

                if (url.hostname === 'supabase.test') {
                    if (url.pathname.includes('/rest/v1/imslp_category_sync')) {
                        if (method === 'POST') {
                            categoryUpserts += 1;
                            return Promise.resolve(jsonRes([], 201));
                        }
                        return Promise.resolve(jsonRes(categoryRows));
                    }
                    if (url.pathname.includes('/rest/v1/imslp_work_editions_cache')) {
                        if (method === 'POST') {
                            workCacheUpserts += 1;
                            return Promise.resolve(jsonRes([], 201));
                        }
                        return Promise.resolve(jsonRes([]));
                    }
                    if (url.pathname.includes('/rest/v1/imslp_file_licenses')) {
                        if (method === 'POST') {
                            licenseUpserts += 1;
                            return Promise.resolve(jsonRes([], 201));
                        }
                        return Promise.resolve(jsonRes([]));
                    }
                    return Promise.resolve(jsonRes([]));
                }

                // Mock MediaWiki API responses for popular works warmer.
                if (url.searchParams.get('action') === 'parse') {
                    const page = url.searchParams.get('page') ?? 'Work';
                    const pdf = `PMLP-${page.slice(0, 12).replace(/[^a-zA-Z0-9]+/g, '_')}.pdf`;
                    const html = `
                        <div class="we_file_dlarrwrap">
                            <a href="/wiki/Special:ImagefromIndex/9001/abc">Complete Score</a>
                            <span class="we_file_info2"><a href="/wiki/File:${pdf}" title="File:${pdf}">#9001</a></span>
                        </div>
                        <div class="we_edition_info">
                            <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=9001">tag</a></td></tr>
                        </div>
                    `;
                    return Promise.resolve(jsonRes({ parse: { text: { '*': html } } }));
                }
                if (url.searchParams.get('prop') === 'imageinfo') {
                    const fileTitle = (url.searchParams.get('titles') ?? 'File:PMLP-Test.pdf').split('|')[0]!;
                    return Promise.resolve(
                        jsonRes({
                            query: {
                                pages: {
                                    '1': {
                                        title: fileTitle,
                                        imageinfo: [{ size: 55000, mime: 'application/pdf' }],
                                    },
                                },
                            },
                        }),
                    );
                }
                const title = url.searchParams.get('titles') ?? 'Work';
                const pdf = `PMLP-${title.slice(0, 12).replace(/[^a-zA-Z0-9]+/g, '_')}.pdf`;
                return Promise.resolve(
                    jsonRes({
                        query: {
                            pages: {
                                '10': {
                                    title,
                                    images: [{ title: `File:${pdf}` }],
                                    revisions: [
                                        {
                                            '*': `{{#fte:imslpfile\n|File Name 1=${pdf}\n|File Description 1=Complete Score\n}}`,
                                        },
                                    ],
                                },
                            },
                        },
                    }),
                );
            };

            try {
                const res = await serve(makeCronReq({}));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.ok, true);
                assertEquals(json.mode, 'warm-popular');
                assertEquals(json.category, null);
                assertEquals(json.failedCount, 0);
                assertEquals(json.warm.warmed.length > 0, true);
                assertEquals(categoryUpserts, 0);
                assertEquals(workCacheUpserts > 0, true);
                assertEquals(licenseUpserts > 0, true);
            } finally {
                globalThis.fetch = originalFetch;
            }
        });
    },
);

Deno.test(
    'imslp-sync cron tick still refreshes a category when its completed_at is older than the refresh interval',
    async () => {
        resetWarmBackoff();
        await withTestEnv(async () => {
            const originalFetch = globalThis.fetch;
            const recentIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const staleIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
            const staleCategory = SYNC_CATEGORIES[0]!;
            const categoryRows = SYNC_CATEGORIES.map((category) => ({
                category,
                state: 'ok',
                active_generation: 1,
                building_generation: 0,
                building_started_at: null,
                cmcontinue: null,
                pages_done: 12,
                last_error: null,
                completed_at: category === staleCategory ? staleIso : recentIso,
                updated_at: category === staleCategory ? staleIso : recentIso,
            }));

            let categoryUpserts = 0;

            globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                const method = init?.method ?? (input instanceof Request ? input.method : 'GET');

                if (url.hostname === 'supabase.test') {
                    if (url.pathname.includes('/rest/v1/imslp_category_sync')) {
                        if (method === 'POST') {
                            categoryUpserts += 1;
                            return Promise.resolve(jsonRes([], 201));
                        }
                        return Promise.resolve(jsonRes(categoryRows));
                    }
                    if (url.pathname.includes('/rest/v1/rpc/imslp_promote_anchor')) {
                        return Promise.resolve(jsonRes(0));
                    }
                    return Promise.resolve(jsonRes([], 201));
                }

                // Empty category batch completes immediately in 1 request.
                return Promise.resolve(jsonRes({ query: { pages: {} } }));
            };

            try {
                const res = await serve(makeCronReq({}));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.ok, true);
                assertEquals(json.category, staleCategory);
                assertEquals(json.state, 'ok');
                assertEquals(categoryUpserts >= 2, true);
            } finally {
                globalThis.fetch = originalFetch;
            }
        });
    },
);
