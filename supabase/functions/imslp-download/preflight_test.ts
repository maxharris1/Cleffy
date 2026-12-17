import { importPreflight } from './preflight.ts';

const run = (reply: unknown) => {
    let calls = 0;
    const admin = {
        rpc(name: string, args: Record<string, unknown>) {
            if (name !== 'imslp_import_preflight' || args.p_limit !== 10 || args.p_user !== 'owner') {
                throw Error('Unexpected preflight');
            }
            calls++;
            if (reply instanceof Error) throw reply;
            return Promise.resolve(reply);
        },
    } as unknown as Parameters<typeof importPreflight>[0];
    return importPreflight(admin, 'owner', 10, 'item', 'doc').then((value) => {
        if (calls !== 1) throw Error('Expected one reservation attempt');
        return value;
    });
};

Deno.test('fall back only if PostgREST could not dispatch the routine', async () => {
    if ((await run({ error: { code: 'PGRST202' } })) !== undefined) throw Error('missing fallback');
    for (const reply of [
        new Error('timeout'),
        { error: { code: '42501' } },
        { data: null },
        { data: { rate: { ok: true }, pending: null } },
    ]) {
        if ((await run(reply))?.kind !== 'unavailable') throw Error('unexpected retry or admission');
    }
});

Deno.test('a caller refusal or pending deletion takes precedence over a cache hit', async () => {
    const limited = await run({ data: { rate: { ok: false, retryAfterSec: 39 }, snapshot: {} } });
    if (limited?.kind !== 'limited' || limited.retryAfterSec !== 39) throw Error('wrong retry');
    const pending = await run({ data: { rate: { ok: true }, pending: true, snapshot: {} } });
    if (pending?.kind !== 'pending') throw Error('pending deletion');
});

Deno.test('confirmed misses and unavailable snapshots stay distinct', async () => {
    const admission = { rate: { ok: true }, pending: false };
    for (const snapshot of [undefined, null, { available: false }]) {
        const result = await run({ data: { ...admission, snapshot } });
        if (result?.kind !== 'ready' || result.snapshot !== snapshot) throw Error('lost snapshot');
    }
});
