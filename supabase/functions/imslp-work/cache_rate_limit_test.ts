import { assertEquals } from 'jsr:@std/assert@1';

import { LICENSE_TTL_MS } from '../_shared/imslpLicense.ts';
import { workCacheKey } from '../_shared/imslpWorkCache.ts';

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
if (!handler) throw new Error('imslp-work did not call Deno.serve');
const serve = handler;

const CACHED_TITLE = 'Für_Elise,_WoO_59_(Beethoven,_Ludwig_van)';
const CACHED_KEY = workCacheKey(CACHED_TITLE);
const FILE_1 = 'PMLP02418-Beethoven_Fur_Elise.pdf';
const FILE_2 = 'PMLP02418-Beethoven_Fur_Elise_Urtext.pdf';

const makeEdition = (filename: string) => ({
    filename,
    size: 98765,
    mime: 'application/pdf',
    description: 'Complete Score',
    publisher: 'Breitkopf',
    year: 1867,
    plate: null,
    urtext: true,
    arrangement: false,
    editor: null,
    arranger: null,
    pages: 4,
});

const makeCachedRow = (filenames: string[] = [FILE_1]) => ({
    cache_key: CACHED_KEY,
    canonical_title: CACHED_TITLE,
    editions: filenames.map(makeEdition),
    credits: {},
    fetched_at: new Date().toISOString(),
});

const makeLicenseRow = (filename: string, fetchedAt = new Date().toISOString()) => ({
    filename,
    license_label: 'Public Domain',
    restriction: null,
    eu_hosted: false,
    fetched_at: fetchedAt,
});

const PARSED_WORK_HTML = `
<div class="we_file_dlarrwrap">
    <a href="/wiki/Special:ImagefromIndex/1001/abc">Complete Score</a>
    <span class="we_file_info2"><a href="/wiki/File:${FILE_1}" title="File:${FILE_1}">#1001</a></span>
</div>
<div class="we_edition_info">
    <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=1001">tag</a></td></tr>
</div>
<div class="we_file_dlarrwrap">
    <a href="/wiki/Special:ImagefromIndex/1002/def">Complete Score</a>
    <span class="we_file_info2"><a href="/wiki/File:${FILE_2}" title="File:${FILE_2}">#1002</a></span>
</div>
<div class="we_edition_info">
    <tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a> <a href="/wiki/Special:IMSLPTagger?indexes=1002">tag</a></td></tr>
</div>
`;

const makeReq = (body: Record<string, unknown>, ip: string) =>
    new Request('https://edge.test/functions/v1/imslp-work', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify(body),
    });

const withTestSupabaseEnv = async (fn: () => Promise<void>) => {
    const prevUrl = Deno.env.get('SUPABASE_URL');
    const prevKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    Deno.env.set('SUPABASE_URL', 'https://supabase.test');
    Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test-key');
    try {
        await fn();
    } finally {
        if (prevUrl === undefined) {
            Deno.env.delete('SUPABASE_URL');
        } else {
            Deno.env.set('SUPABASE_URL', prevUrl);
        }
        if (prevKey === undefined) {
            Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
        } else {
            Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', prevKey);
        }
    }
};

interface MockOptions {
    workRow: Record<string, unknown> | null;
    licenseResponse: Response | (() => Response);
    rlResponse: { ok: true } | { ok: false; retryAfterSec: number };
    imslpHtml?: string | null;
}

const withMockFetch = async (
    opts: MockOptions,
    fn: (counts: { imslpCalls: () => number; rlRpcCalls: () => number }) => Promise<void>,
) => {
    await withTestSupabaseEnv(async () => {
        const originalFetch = globalThis.fetch;
        const originalLog = console.log;
        let imslpCalls = 0;
        let rlRpcCalls = 0;

        console.log = () => {};
        globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
            if (url.hostname === 'supabase.test') {
                if (url.pathname.includes('/rest/v1/rpc/check_edge_rate_limit')) {
                    rlRpcCalls += 1;
                    // Production check_edge_rate_limit RPC returns `{ ok, retryAfterSec }`.
                    return Promise.resolve(
                        new Response(JSON.stringify(opts.rlResponse), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        }),
                    );
                }
                if (url.pathname.includes('/rest/v1/imslp_work_editions_cache')) {
                    const eqKey = url.searchParams.get('cache_key');
                    if (opts.workRow && eqKey === `eq.${CACHED_KEY}`) {
                        return Promise.resolve(
                            new Response(JSON.stringify(opts.workRow), {
                                status: 200,
                                headers: { 'Content-Type': 'application/json' },
                            }),
                        );
                    }
                    return Promise.resolve(
                        new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                    );
                }
                if (url.pathname.includes('/rest/v1/imslp_file_licenses')) {
                    if (method === 'POST') {
                        return Promise.resolve(
                            new Response('[]', { status: 201, headers: { 'Content-Type': 'application/json' } }),
                        );
                    }
                    const res =
                        typeof opts.licenseResponse === 'function'
                            ? opts.licenseResponse()
                            : opts.licenseResponse.clone();
                    return Promise.resolve(res);
                }
                return Promise.resolve(
                    new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                );
            }

            imslpCalls += 1;
            if (opts.imslpHtml !== undefined) {
                return Promise.resolve(
                    new Response(JSON.stringify({ parse: { text: { '*': opts.imslpHtml ?? '' } } }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    }),
                );
            }
            throw new Error(`unexpected live IMSLP call: ${url}`);
        };

        try {
            await fn({ imslpCalls: () => imslpCalls, rlRpcCalls: () => rlRpcCalls });
        } finally {
            globalThis.fetch = originalFetch;
            console.log = originalLog;
        }
    });
};

const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.test('imslp-work serves warm cache hits before rate-limit check (25+ hits from one IP never 429)', async () => {
    await withMockFetch(
        {
            workRow: makeCachedRow([FILE_1]),
            licenseResponse: () => jsonRes([makeLicenseRow(FILE_1)]),
            rlResponse: { ok: false, retryAfterSec: 42 },
        },
        async ({ imslpCalls, rlRpcCalls }) => {
            for (let i = 0; i < 25; i++) {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.10'));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.editions.length, 1);
                assertEquals(json.editions[0].downloadable, true);
            }
            assertEquals(imslpCalls(), 0);
            assertEquals(rlRpcCalls(), 0);
        },
    );
});

Deno.test(
    'imslp-work cacheOnly:true returns { cached: false } on work miss and on missing/stale/partial licenses with 0 IMSLP calls and 0 RL tokens',
    async () => {
        // Work cache miss
        await withMockFetch(
            {
                workRow: null,
                licenseResponse: () => jsonRes([]),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                for (let i = 0; i < 10; i++) {
                    const res = await serve(makeReq({ title: `Uncached_Work_${i}`, cacheOnly: true }, '198.51.100.20'));
                    assertEquals(res.status, 200);
                    assertEquals((await res.json()).cached, false);
                }
                assertEquals(imslpCalls(), 0);
                assertEquals(rlRpcCalls(), 0);
            },
        );

        // Warm work row with missing license rows
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1]),
                licenseResponse: () => jsonRes([]),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE, cacheOnly: true }, '198.51.100.21'));
                assertEquals(res.status, 200);
                assertEquals((await res.json()).cached, false);
                assertEquals(imslpCalls(), 0);
                assertEquals(rlRpcCalls(), 0);
            },
        );

        // Warm work row with partial license coverage (1 of 2 files)
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1, FILE_2]),
                licenseResponse: () => jsonRes([makeLicenseRow(FILE_1)]),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE, cacheOnly: true }, '198.51.100.22'));
                assertEquals(res.status, 200);
                assertEquals((await res.json()).cached, false);
                assertEquals(imslpCalls(), 0);
                assertEquals(rlRpcCalls(), 0);
            },
        );
    },
);

Deno.test(
    'imslp-work allows live license refresh on warm work hit when check_edge_rate_limit returns { ok: true }',
    async () => {
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1]),
                licenseResponse: () => jsonRes([]),
                rlResponse: { ok: true },
                imslpHtml: PARSED_WORK_HTML,
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.30'));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.editions.length, 1);
                assertEquals(json.editions[0].downloadable, true);
                assertEquals(rlRpcCalls(), 1);
                assertEquals(imslpCalls(), 1);
            },
        );
    },
);

Deno.test(
    'imslp-work rate-limits warm work hit with stale license row before live IMSLP parse (preserves retryAfterSec)',
    async () => {
        const staleAt = new Date(Date.now() - LICENSE_TTL_MS - 60_000).toISOString();
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1]),
                licenseResponse: () => jsonRes([makeLicenseRow(FILE_1, staleAt)]),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.31'));
                assertEquals(res.status, 429);
                const json = await res.json();
                assertEquals(json.retryAfterSec, 42);
                assertEquals(rlRpcCalls(), 1);
                assertEquals(imslpCalls(), 0);
            },
        );
    },
);

Deno.test(
    'imslp-work rate-limits warm work hit with partial license coverage (1 of 2 files cached) before live IMSLP parse',
    async () => {
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1, FILE_2]),
                licenseResponse: () => jsonRes([makeLicenseRow(FILE_1)]),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.32'));
                assertEquals(res.status, 429);
                const json = await res.json();
                assertEquals(json.retryAfterSec, 42);
                assertEquals(rlRpcCalls(), 1);
                assertEquals(imslpCalls(), 0);
            },
        );
    },
);

Deno.test(
    'imslp-work handles license DB error: rate-limits when RL denies and refreshes live when RL allows',
    async () => {
        // DB error + RL denied -> 429 with retryAfterSec 42 and 0 IMSLP calls
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1]),
                licenseResponse: () => jsonRes({ message: 'db down' }, 500),
                rlResponse: { ok: false, retryAfterSec: 42 },
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.33'));
                assertEquals(res.status, 429);
                const json = await res.json();
                assertEquals(json.retryAfterSec, 42);
                assertEquals(rlRpcCalls(), 1);
                assertEquals(imslpCalls(), 0);
            },
        );

        // DB error + RL allowed -> runs live IMSLP parse and returns 200
        await withMockFetch(
            {
                workRow: makeCachedRow([FILE_1]),
                licenseResponse: () => jsonRes({ message: 'db down' }, 500),
                rlResponse: { ok: true },
                imslpHtml: PARSED_WORK_HTML,
            },
            async ({ imslpCalls, rlRpcCalls }) => {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.34'));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.editions.length, 1);
                assertEquals(json.editions[0].downloadable, true);
                assertEquals(rlRpcCalls(), 1);
                assertEquals(imslpCalls(), 1);
            },
        );
    },
);
