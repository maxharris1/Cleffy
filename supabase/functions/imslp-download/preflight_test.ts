import { canBatchAdmission, importPreflight } from './preflight.ts';

const run = (reply: unknown, batch = false) => {
    let calls = 0;
    const admin = {
        rpc(name: string, args: Record<string, unknown>) {
            if (
                name !== (batch ? 'imslp_import_admission' : 'imslp_import_preflight') ||
                args.p_limit !== 10 ||
                args.p_user !== 'owner'
            ) {
                throw Error('Unexpected preflight');
            }
            calls++;
            if (reply instanceof Error) throw reply;
            return Promise.resolve(reply);
        },
    } as unknown as Parameters<typeof importPreflight>[0];
    return importPreflight(admin, 'owner', 10, 'item', 'doc', batch).then((value) => {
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

Deno.test('dev batching requires an exact Auth match and unrestricted claims', () => {
    const dev = 'https://qdbnlrgylelelvwbkvnm.supabase.co';
    const request = (over: Record<string, unknown> = {}) =>
        new Request('https://app.test', {
            headers: {
                Authorization:
                    'Bearer synthetic.' +
                    btoa(JSON.stringify({ sub: 'owner', role: 'authenticated', is_anonymous: false, ...over })).replace(
                        /=+$/,
                        '',
                    ) +
                    '.test',
            },
        });
    if (!canBatchAdmission(request(), 'owner', dev)) throw Error('expected dev fast path');
    for (const change of [
        { sub: 'other' },
        { role: 'anon' },
        { is_anonymous: true },
        { is_anonymous: undefined },
        { app_metadata: { user_type: 'student' } },
    ]) {
        if (canBatchAdmission(request(change), 'owner', dev)) throw Error('restricted claims');
    }
    if (
        canBatchAdmission(request(), 'owner', 'https://other.supabase.co') ||
        canBatchAdmission(new Request('https://app.test'), 'owner', dev)
    )
        throw Error('scope mismatch');
});

Deno.test('batched eligibility keeps refusals, pending deletion and uncertain outcomes closed', async () => {
    const admission = { rate: { ok: true }, pending: false, snapshot: null };
    for (const [reply, expected] of [
        [{ data: { eligible: true, preflight: admission } }, 'ready'],
        [{ data: { eligible: false, preflight: admission } }, 'denied'],
        [{ data: { preflight: admission } }, 'unavailable'],
        [{ data: { eligible: true, preflight: { ...admission, pending: true } } }, 'pending'],
        [{ data: { eligible: true, preflight: { rate: { ok: false } } } }, 'limited'],
        [{ error: { code: 'PGRST202' } }, undefined],
        [{ error: { code: '42501' } }, 'unavailable'],
        [new Error('timeout'), 'unavailable'],
    ] as const) {
        if ((await run(reply, true))?.kind !== expected) throw Error('unexpected admission');
    }
});
