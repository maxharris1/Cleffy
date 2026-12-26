// Deno, inside a disposable copy of the QA stack. See README.md.
// The request handlers are loaded in process. Only PostgREST on loopback
// is reachable. Record every RPC and hash the entire response, including order.
const { Deno, Request, TextDecoder } = globalThis;
const url = 'http://127.0.0.1:54421';
if (Deno.env.get('SUPABASE_URL') !== url || !Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')) {
    throw Error('Requires the local fixture');
}
let active;
const serve = Deno.serve;
Deno.serve = (handler) => {
    active = handler;
};
async function load(path) {
    active = undefined;
    await import(path);
    if (!active) throw Error('No handler');
    return active;
}
const old = await load('./before/supabase/functions/imslp-search/index.ts');
const next = await load('./after/supabase/functions/imslp-search/index.ts');
Deno.serve = serve;
const output = console.log;
const send = globalThis.fetch;
let calls, log;
globalThis.fetch = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.origin !== url || !target.pathname.startsWith('/rest/v1/rpc/')) {
        throw Error('Non-local RPC refused');
    }
    calls.push(target.pathname.split('/').pop());
    return send(input, init);
};
console.log = (line) => {
    log = JSON.parse(line);
};
const terms = [
    'sonata',
    'Bach',
    'Beethoven',
    'Chopin',
    'nocturne',
    'Mozart',
    'Chopin nocturne',
    'Schumann',
    'Brahms',
    'Liszt',
];
for (let run = 0; run < 2; run++) {
    for (const [i, q] of terms.entries()) {
        let digest;
        for (const handler of (i + run) % 2 ? [next, old] : [old, next]) {
            calls = [];
            log = null;
            const req = new Request('http://127.0.0.1:54421/functions/v1/imslp-search', {
                method: 'POST',
                body: JSON.stringify({ q, filters: { instruments: ['piano'] } }),
                headers: { 'Content-Type': 'application/json' },
            });
            const start = performance.now();
            const response = await handler(req);
            const bytes = await response.arrayBuffer();
            const elapsedMs = Math.round((performance.now() - start) * 10) / 10;
            const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
                n.toString(16).padStart(2, '0'),
            ).join('');
            const result = JSON.parse(new TextDecoder().decode(bytes));
            const phase = handler === next ? 'candidate' : 'dev-code';
            output(
                JSON.stringify({
                    run,
                    q,
                    phase,
                    elapsedMs,
                    calls,
                    status: response.status,
                    n: result.results?.length,
                    sha,
                    spans: log?.spans,
                    cold: log?.coldStart,
                    catalogOnly: log?.catalogOnly,
                }),
            );
            if (!response.ok || (digest && sha !== digest) || !log?.catalogOnly || !result.results.length) {
                throw Error('Unexpected result for ' + q);
            }
            digest = sha;
            if (
                calls.join(',') !==
                (handler === next ? 'imslp_search_preflight' : 'check_edge_rate_limit,imslp_search_snapshot')
            )
                throw Error('RPC sequence changed');
        }
    }
}
