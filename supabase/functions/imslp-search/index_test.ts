import { CONTROL_BODY_MAX_BYTES, isJsonObject, readCappedJson } from '../_shared/readCappedJson.ts';

const assert = (condition: unknown, message: string) => {
    if (!condition) throw new Error(message);
};

// Exercise the real request handler without a server, credentials or network.
let handler: ((req: Request) => Promise<Response>) | undefined;
const serve = Deno.serve;
(Deno as { serve: unknown }).serve = (fn: typeof handler) => {
    handler = fn;
};
try {
    await import('./index.ts');
} finally {
    (Deno as { serve: unknown }).serve = serve;
}
if (!handler) throw new Error('missing search handler');
const search = handler;

const snapshot = {
    missing: [],
    hits: Array.from({ length: 8 }, (_, i) => ({
        page_id: 100 + i,
        page_title: `Sonata No.${i + 1} (Bach, Johann Sebastian)`,
        categories: ['For piano'],
    })),
};
const query = JSON.stringify({ q: 'sonata', filters: { instruments: ['piano'] } });
const success = { rate: { ok: true }, snapshot };
const run = async (reply: unknown, body = query, legacy = { ok: true }) => {
    const calls: string[] = [];
    const requests: Record<string, unknown>[] = [];
    const original = globalThis.fetch;
    const env = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].map((k) => [k, Deno.env.get(k)] as const);
    Deno.env.set('SUPABASE_URL', 'https://example.invalid');
    Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-only');
    globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const name = new URL(req.url).pathname.split('/').pop()!;
        calls.push(name);
        const payload = await readCappedJson(req, CONTROL_BODY_MAX_BYTES);
        if (!payload.ok || !isJsonObject(payload.value)) throw Error('invalid RPC body');
        requests.push(payload.value);
        if (name === 'check_edge_rate_limit') return Response.json(legacy);
        if (name === 'imslp_search_snapshot') return Response.json(snapshot);
        if (name !== 'imslp_search_preflight') throw Error('unexpected call ' + name);
        if (reply instanceof Error) throw reply;
        if (reply instanceof Response) return reply;
        return Response.json(reply);
    };
    try {
        const response = await search(
            new Request('https://edge.invalid/search', {
                method: 'POST',
                body,
                headers: { 'cf-connecting-ip': '192.0.2.17' },
            }),
        );
        return { calls: calls.join(','), requests, status: response.status, data: await response.json() };
    } finally {
        globalThis.fetch = original;
        for (const [k, v] of env) {
            if (v === undefined) Deno.env.delete(k);
            else Deno.env.set(k, v);
        }
    }
};

Deno.test('one RPC serves a filtered search and preserves the legacy ordered response', async () => {
    const fast = await run(success);
    assert(fast.status === 200 && fast.data.results.length === 8, JSON.stringify(fast.data));
    assert(fast.calls === 'imslp_search_preflight', fast.calls);
    assert(fast.requests[0]?.p_client === '192.0.2.17' && fast.requests[0]?.p_limit === 200, 'bucket or limit');
    const old = await run(Response.json({ code: 'PGRST202' }, { status: 404 }));
    assert(old.calls === 'imslp_search_preflight,check_edge_rate_limit,imslp_search_snapshot', old.calls);
    assert(old.requests[1]?.p_key === 'search:192.0.2.17', 'legacy key');
    assert(JSON.stringify(fast.data) === JSON.stringify(old.data), 'changed results');
});

Deno.test('an admitted read failure retries only the snapshot', async () => {
    const r = await run({ rate: { ok: true } });
    assert(r.status === 200 && r.calls === 'imslp_search_preflight,imslp_search_snapshot', r.calls);
});

Deno.test('refusal, missing confirmation and transport errors never repeat a reservation', async () => {
    for (const reply of [
        new Error('timeout'),
        {},
        Response.json({ code: '42501' }, { status: 403 }),
        { rate: { ok: false, retryAfterSec: 13 }, snapshot },
    ]) {
        const r = await run(reply);
        assert(r.status === 429 && r.calls === 'imslp_search_preflight', r.calls);
        assert(r.data.retryAfterSec === (reply instanceof Error || !('rate' in reply) ? 5 : 13), 'retry');
    }
});

Deno.test('invalid input, punctuation and browse retain the old gate before any I/O', async () => {
    for (const body of [
        '{',
        '[]',
        'x'.repeat(CONTROL_BODY_MAX_BYTES + 1),
        '{"q":"x"}',
        '{"q":"!!"}',
        '{"filters":{"instruments":["piano"]}}',
        JSON.stringify({ q: 's'.repeat(257) }),
    ]) {
        const r = await run(null, body, { ok: false });
        assert(r.status === 429 && r.calls === 'check_edge_rate_limit', r.calls);
    }
    assert((await run(null, '{')).status === 400, 'invalid JSON');
    assert((await run(null, 'x'.repeat(CONTROL_BODY_MAX_BYTES + 1))).status === 413, 'body cap');
});
