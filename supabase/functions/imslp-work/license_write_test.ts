// Its own file: serviceClient() keeps its first answer for the module's life, and index_test.ts needs that to be null.
const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) throw new Error(message);
};

const WORK = 'Sonata (Example, Ann)';
const PDF = 'PMLP1-Sonata.pdf';
const PAGE_HTML = `<span class="we_file_dlarrwrap"></span><span class="we_file_info2">
<a href="/wiki/File:${PDF}" title="File:${PDF}">#12345</a></span>
<table><tr><th>Copyright</th><td><a href="/wiki/IMSLP:Public_Domain">Public Domain</a></td></tr></table>`;

const CACHED_WORK = {
    canonical_title: WORK,
    editions: [{ filename: PDF, size: 10, mime: 'application/pdf' }],
    credits: {},
    fetched_at: new Date().toISOString(),
    licenses: [],
};

const loadHandler = async (): Promise<(req: Request) => Promise<Response>> => {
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
    return handler;
};
const serve = await loadHandler();

const imslp = (url: URL): Response => {
    if (url.searchParams.get('action') === 'parse') {
        return Response.json({ parse: { text: { '*': PAGE_HTML } } });
    }
    if (url.searchParams.get('prop') === 'images|revisions') {
        return Response.json({ query: { pages: { '1': { title: WORK, images: [{ title: `File:${PDF}` }] } } } });
    }
    return Response.json({
        query: { pages: { '2': { title: `File:${PDF}`, imageinfo: [{ size: 10, mime: 'application/pdf' }] } } },
    });
};

for (const [name, snapshot] of [
    ['a miss', null],
    ['a cached work with no license rows', CACHED_WORK],
] as const) {
    Deno.test(`${name}: a stalled license write does not hold up the 200`, async () => {
        Deno.env.set('SUPABASE_URL', 'https://supabase.test');
        Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role-test-key');
        const originalFetch = globalThis.fetch;
        const originalLog = console.log;
        const licenseWrites: Array<Array<{ filename: string }>> = [];
        let timer: number | undefined;
        console.log = () => undefined;
        globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.hostname !== 'supabase.test') {
                return Promise.resolve(imslp(url));
            }
            if (url.pathname.endsWith('/rpc/check_edge_rate_limit')) {
                return Promise.resolve(Response.json({ ok: true }));
            }
            if (url.pathname.endsWith('/rpc/imslp_work_snapshot')) {
                return Promise.resolve(Response.json(snapshot));
            }
            if (url.pathname.endsWith('/imslp_file_licenses') && init?.method === 'POST') {
                licenseWrites.push(JSON.parse(String(init.body)));
                return new Promise(() => undefined);
            }
            return Promise.resolve(Response.json([]));
        };
        try {
            const res = await Promise.race([
                serve(
                    new Request('https://edge.test/functions/v1/imslp-work', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.1' },
                        body: JSON.stringify({ title: WORK }),
                    }),
                ),
                new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), 2_000);
                }),
            ]);
            // Let the background writes reach the fake fetch before it is taken away.
            await new Promise((resolve) => setTimeout(resolve, 0));
            assert(res, 'the reply waited for the license write');
            assert(res!.status === 200, `status ${res!.status}`);
            const body = (await res!.json()) as { editions: Array<{ filename: string; downloadable: boolean }> };
            assert(body.editions.length === 1 && body.editions[0]!.downloadable, JSON.stringify(body));
            assert(licenseWrites.length === 1, `license writes: ${licenseWrites.length}`);
            assert(licenseWrites[0]!.length === 1 && licenseWrites[0]![0]!.filename === PDF, 'wrong rows');
        } finally {
            clearTimeout(timer);
            globalThis.fetch = originalFetch;
            console.log = originalLog;
            Deno.env.delete('SUPABASE_URL');
            Deno.env.delete('SUPABASE_SERVICE_ROLE_KEY');
        }
    });
}
