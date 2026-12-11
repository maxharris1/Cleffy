import { assertEquals } from 'jsr:@std/assert@1';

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
const CACHED_ROW = {
    cache_key: CACHED_KEY,
    canonical_title: CACHED_TITLE,
    editions: [
        {
            filename: 'PMLP02418-Beethoven_Fur_Elise.pdf',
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
        },
    ],
    credits: {},
    fetched_at: new Date().toISOString(),
};

const LICENSE_ROW = {
    filename: 'PMLP02418-Beethoven_Fur_Elise.pdf',
    license_label: 'Public Domain',
    restriction: null,
    eu_hosted: false,
    fetched_at: new Date().toISOString(),
};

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

Deno.test('imslp-work serves warm cache hits before rate-limit check (25+ hits from one IP never 429)', async () => {
    await withTestSupabaseEnv(async () => {
        const originalFetch = globalThis.fetch;
        const originalLog = console.log;
        let imslpCalls = 0;
        let rlRpcCalls = 0;

        console.log = () => {};
        globalThis.fetch = (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.hostname === 'supabase.test') {
                if (url.pathname.includes('/rest/v1/rpc/')) {
                    rlRpcCalls += 1;
                    return Promise.resolve(
                        new Response(JSON.stringify([{ allowed: true, retry_after_sec: 0 }]), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        }),
                    );
                }
                if (url.pathname.includes('/rest/v1/imslp_work_editions_cache')) {
                    const eqKey = url.searchParams.get('cache_key');
                    if (eqKey === `eq.${CACHED_KEY}`) {
                        return Promise.resolve(
                            new Response(JSON.stringify(CACHED_ROW), {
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
                    return Promise.resolve(
                        new Response(JSON.stringify([LICENSE_ROW]), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        }),
                    );
                }
                return Promise.resolve(
                    new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                );
            }
            imslpCalls += 1;
            throw new Error(`unexpected live IMSLP call: ${url}`);
        };

        try {
            // 25 sequential warm cache hits from the exact same IP (exceeds 20/min live limit).
            for (let i = 0; i < 25; i++) {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.10'));
                assertEquals(res.status, 200);
                const json = await res.json();
                assertEquals(json.editions.length, 1);
                assertEquals(json.editions[0].downloadable, true);
            }
            assertEquals(imslpCalls, 0);
            assertEquals(rlRpcCalls, 0);
        } finally {
            globalThis.fetch = originalFetch;
            console.log = originalLog;
        }
    });
});

Deno.test(
    'imslp-work cacheOnly:true returns { cached: false } on miss with 0 IMSLP calls and 0 RL tokens consumed',
    async () => {
        await withTestSupabaseEnv(async () => {
            const originalFetch = globalThis.fetch;
            const originalLog = console.log;
            let imslpCalls = 0;
            let rlRpcCalls = 0;

            console.log = () => {};
            globalThis.fetch = (input: string | URL | Request) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                if (url.hostname === 'supabase.test') {
                    if (url.pathname.includes('/rest/v1/rpc/')) {
                        rlRpcCalls += 1;
                    }
                    return Promise.resolve(
                        new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                    );
                }
                imslpCalls += 1;
                throw new Error(`unexpected live IMSLP call during cacheOnly prefetch: ${url}`);
            };

            try {
                for (let i = 0; i < 25; i++) {
                    const res = await serve(makeReq({ title: `Uncached_Work_${i}`, cacheOnly: true }, '198.51.100.20'));
                    assertEquals(res.status, 200);
                    const json = await res.json();
                    assertEquals(json.cached, false);
                }
                assertEquals(imslpCalls, 0);
                assertEquals(rlRpcCalls, 0);
            } finally {
                globalThis.fetch = originalFetch;
                console.log = originalLog;
            }
        });
    },
);

Deno.test(
    'imslp-work rate-limits warm work cache hits when license rows are missing or stale (before live IMSLP parse)',
    async () => {
        await withTestSupabaseEnv(async () => {
            const originalFetch = globalThis.fetch;
            const originalLog = console.log;
            let imslpCalls = 0;
            let rlRpcCalls = 0;

            console.log = () => {};
            globalThis.fetch = (input: string | URL | Request) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                if (url.hostname === 'supabase.test') {
                    if (url.pathname.includes('/rest/v1/rpc/')) {
                        rlRpcCalls += 1;
                        return Promise.resolve(
                            new Response(JSON.stringify([{ allowed: false, retry_after_sec: 42 }]), {
                                status: 200,
                                headers: { 'Content-Type': 'application/json' },
                            }),
                        );
                    }
                    if (url.pathname.includes('/rest/v1/imslp_work_editions_cache')) {
                        return Promise.resolve(
                            new Response(JSON.stringify(CACHED_ROW), {
                                status: 200,
                                headers: { 'Content-Type': 'application/json' },
                            }),
                        );
                    }
                    if (url.pathname.includes('/rest/v1/imslp_file_licenses')) {
                        return Promise.resolve(
                            new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                        );
                    }
                    return Promise.resolve(
                        new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
                    );
                }
                imslpCalls += 1;
                throw new Error(`unexpected live IMSLP call despite denied RL: ${url}`);
            };

            try {
                const res = await serve(makeReq({ title: CACHED_TITLE }, '198.51.100.30'));
                assertEquals(res.status, 429);
                assertEquals(rlRpcCalls, 1);
                assertEquals(imslpCalls, 0);
            } finally {
                globalThis.fetch = originalFetch;
                console.log = originalLog;
            }
        });
    },
);
