import { ADMIN_ALERT_BUDGET_KEYS } from '../_shared/adminAlerts.ts';

const assertEquals = (actual: unknown, expected: unknown, message = ''): void => {
    const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== e) throw new Error(`${message} expected ${e}, got ${a}`);
};

const SECRET = 'poke-secret';
const env = new Map<string, string>();
const resetEnv = () => {
    env.clear();
    env.set('ADMIN_ALERTS_SECRET', SECRET);
    env.set('SUPABASE_URL', 'https://db.test');
    env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-role');
    env.set('RESEND_API_KEY', 'resend-key');
};
resetEnv();
Deno.env.get = (name: string) => env.get(name);

type ConfigRow = {
    enabled: boolean;
    recipient_email: string | null;
    excluded_emails: string[];
    excluded_user_ids: string[];
    hourly_cap: number;
};
type ConfigReply = ConfigRow | null | (() => Response);
let configRow: ConfigReply = null;
let reservation = 'reserved';
let pending: unknown[] = [];
const calls: { path: string; body: Record<string, unknown> }[] = [];

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const route = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ path: url.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : {} });
    switch (`${url.origin}${url.pathname}`) {
        case 'https://db.test/rest/v1/admin_alert_config':
            if (typeof configRow === 'function') return configRow();
            return json(configRow ? [configRow] : []);
        case 'https://db.test/rest/v1/rpc/claim_admin_activity_alerts':
            return json(pending.splice(0));
        case 'https://db.test/rest/v1/rpc/reserve_admin_activity_alert':
            return json(reservation);
        case 'https://db.test/rest/v1/rpc/settle_admin_activity_alert':
        case 'https://db.test/rest/v1/rpc/record_admin_activity_alert_delivery':
        case 'https://db.test/rest/v1/rpc/record_admin_activity_alert_refusal':
            return json(true);
        case 'https://api.resend.com/emails':
            return json({ id: 'email-1' });
    }
    return json({ message: 'not found' }, 404);
};
globalThis.fetch = async (input, init) => route(input, init);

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
if (!handler) throw new Error('admin-alerts did not call Deno.serve');
const serve = handler;

const enabled = (overrides: Partial<ConfigRow> = {}): ConfigRow => ({
    enabled: true,
    recipient_email: 'a@example.test',
    excluded_emails: [],
    excluded_user_ids: [],
    hourly_cap: 6,
    ...overrides,
});

const poke = async (opts: { method?: string; secret?: string | null; config?: ConfigReply } = {}) => {
    calls.length = 0;
    configRow = opts.config === undefined ? enabled() : opts.config;
    pending = [
        {
            id: '00000000-0000-4000-8000-000000000001',
            event_type: 'demo_visit',
            occurred_at: '2026-12-12T15:00:00Z',
            attempts: 1,
            claim_token: '00000000-0000-4000-8000-0000000000aa',
            status: 'pending',
        },
    ];
    const secret = opts.secret === undefined ? SECRET : opts.secret;
    const res = await serve(
        new Request('https://edge.test/functions/v1/admin-alerts', {
            method: opts.method ?? 'POST',
            headers: secret === null ? {} : { 'x-admin-alerts-secret': secret },
            body: opts.method === 'GET' ? undefined : '{}',
        }),
    );
    return { status: res.status, body: await res.json() };
};

const sent = () => calls.filter((c) => c.path === '/emails').map((c) => c.body.to);
const settled = () => calls.filter((c) => c.path.endsWith('/settle_admin_activity_alert')).map((c) => c.body.p_outcome);
const hourLimits = () =>
    calls.filter((c) => c.path.endsWith('/reserve_admin_activity_alert')).map((c) => c.body.p_hour_limit);

Deno.test('a non-POST is 405', async () => {
    assertEquals((await poke({ method: 'GET' })).status, 405);
});

Deno.test('an unset ADMIN_ALERTS_SECRET is 500', async () => {
    env.delete('ADMIN_ALERTS_SECRET');
    try {
        assertEquals((await poke()).status, 500);
    } finally {
        resetEnv();
    }
});

Deno.test('a wrong or absent secret is 403 and touches nothing', async () => {
    for (const secret of ['wrong', null]) {
        assertEquals((await poke({ secret })).status, 403);
        assertEquals(calls.length, 0, 'fetch calls');
    }
});

Deno.test('alerts off, no config row or a blank recipient send nothing and drop the row', async () => {
    for (const config of [enabled({ enabled: false }), null, enabled({ recipient_email: '  ' })]) {
        const res = await poke({ config });
        assertEquals(res.status, 200);
        assertEquals(res.body.dropped, 1, 'dropped');
        assertEquals(sent(), [], 'sends');
        assertEquals(settled(), ['dropped'], 'settles');
    }
});

Deno.test('the recipient comes from admin_alert_config.recipient_email', async () => {
    const first = await poke({ config: enabled({ recipient_email: 'a@example.test' }) });
    assertEquals(first.body.sent, 1, 'sent');
    assertEquals(sent(), [['a@example.test']]);
    assertEquals(settled(), ['sent'], 'settles');
    await poke({ config: enabled({ recipient_email: 'b@example.test' }) });
    assertEquals(sent(), [['b@example.test']]);
});

Deno.test('a sent alert records its delivery through record_admin_activity_alert_delivery', async () => {
    await poke();
    const path = '/rest/v1/rpc/record_admin_activity_alert_delivery';
    assertEquals(
        calls.filter((c) => c.path === path).map((c) => c.body),
        [
            {
                p_id: '00000000-0000-4000-8000-000000000001',
                p_claim: '00000000-0000-4000-8000-0000000000aa',
                p_replayed: false,
                p_hour_key: ADMIN_ALERT_BUDGET_KEYS.hour,
                p_day_key: ADMIN_ALERT_BUDGET_KEYS.day,
            },
        ],
    );
    const expectedOrder = ['/emails', path, '/rest/v1/rpc/settle_admin_activity_alert'];
    assertEquals(
        calls.map((c) => c.path).filter((p) => expectedOrder.includes(p)),
        expectedOrder,
    );
});

Deno.test('the hourly cap comes from admin_alert_config.hourly_cap, within the mail budget', async () => {
    await poke({ config: enabled({ hourly_cap: 1 }) });
    assertEquals(hourLimits(), [1]);
    await poke({ config: enabled({ hourly_cap: 3 }) });
    assertEquals(hourLimits(), [3]);
    await poke({ config: enabled({ hourly_cap: 50 }) });
    assertEquals(hourLimits(), [6], 'clamped to mailLimit adminActivityAlert hour');
    reservation = 'hour_full';
    try {
        const res = await poke({ config: enabled({ hourly_cap: 1 }) });
        assertEquals(res.body.suppressed, 1, 'suppressed');
        assertEquals(sent(), [], 'sends');
        assertEquals(settled(), ['suppressed'], 'settles');
    } finally {
        reservation = 'reserved';
    }
});

const unreadableConfigs: [string, () => Response][] = [
    ['a 500', () => json({ message: 'db down' }, 500)],
    ['a 404 with an empty body', () => new Response(null, { status: 404 })],
    ['a 404 with an empty array', () => json([], 404)],
    ['a 404 with a config row', () => json([enabled()], 404)],
    ['a 401 with an empty array', () => json([], 401)],
    ['a 503 with an empty array', () => json([], 503)],
    ['a 206 with an empty array', () => json([], 206)],
    [
        'a network failure',
        () => {
            throw new TypeError('connection refused');
        },
    ],
    ['a 200 with an empty body', () => new Response('', { status: 200 })],
    ['a 204', () => new Response(null, { status: 204 })],
    ['a JSON null', () => json(null)],
    ['a non-array object', () => json({ enabled: false })],
    ['a row missing its columns', () => json([{}])],
    ['a row with a non-boolean enabled', () => json([{ ...enabled(), enabled: 'false' }])],
    ['two rows', () => json([enabled(), enabled()])],
];

for (const [name, reply] of unreadableConfigs) {
    Deno.test(`a config read answering ${name} is 503 and claims nothing`, async () => {
        const res = await poke({ config: reply });
        assertEquals(res.status, 503);
        assertEquals(
            calls.filter((c) => c.path.includes('/rpc/')),
            [],
            'rpc calls',
        );
    });
}
