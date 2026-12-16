import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { readCappedJson } from '../_shared/readCappedJson.ts';
import { type AccessGrantAcceptDeps, type GrantRecord, handleAccessGrantAccept } from './handler.ts';

const assertEquals = (actual: unknown, expected: unknown) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`Expected ${e}, got ${a}`);
};

const now = '2026-12-16T12:00:00Z';
const token = 'qa-free-access-invite';
const grant: GrantRecord = {
    id: 'grant-1',
    email: 'teacher@example.com',
    tier: 'teacher',
    duration_days: 180,
    token_expires_at: '2026-12-17T12:00:00Z',
    opened_at: null,
    accepted_at: null,
    revoked_at: null,
};

const harness = (record: GrantRecord | null = { ...grant }) => {
    const lookups: string[] = [];
    const opened: string[] = [];
    const deps: AccessGrantAcceptDeps = {
        json: jsonResponse,
        options: optionsResponse,
        readJson: readCappedJson,
        now: () => Date.parse(now),
        clientKey: () => '192.0.2.1',
        checkRateLimit: () => Promise.resolve({ ok: true }),
        findGrant: (hash) => {
            lookups.push(hash);
            return Promise.resolve({ ok: true, grant: record });
        },
        markOpened: (id) => {
            opened.push(id);
            if (record) record.opened_at = now;
            return Promise.resolve();
        },
    };
    const post = (body: unknown = { action: 'preview', token }) =>
        handleAccessGrantAccept(
            new Request('https://edge.test/', { method: 'POST', body: JSON.stringify(body) }),
            deps,
        );
    return { deps, post, lookups, opened };
};

Deno.test(
    'two signed-out previews return valid, tier, days and bound email and stamp opened_at only once',
    async () => {
        const { post, lookups, opened } = harness();
        for (let i = 0; i < 2; i++) {
            const response = await post();
            assertEquals(response.status, 200);
            assertEquals(await response.json(), {
                state: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'teacher@example.com',
            });
            assertEquals(opened, [grant.id]);
        }
        const hash = '762370529f966c398d8418a0b43d8eaecb50cc0dc915d6b947b94172c9ebbea6';
        assertEquals(lookups, [hash, hash]);
    },
);

Deno.test('unbound personal grant returns null email and stamps opened_at', async () => {
    const { post, opened } = harness({ ...grant, tier: 'personal', duration_days: 45, email: null });
    const response = await post();
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { state: 'valid', tier: 'personal', days: 45, email: null });
    assertEquals(opened, [grant.id]);
});

Deno.test('revoked, used, expired and unknown grants withhold details and never stamp opened_at', async () => {
    const expired = { ...grant, token_expires_at: now };
    const used = { ...expired, accepted_at: now };
    for (const [state, record] of [
        ['revoked', { ...used, revoked_at: now }],
        ['used', used],
        ['expired', expired],
        ['invalid', null],
    ] as const) {
        const { post, opened } = harness(record);
        const response = await post();
        assertEquals(response.status, 200);
        assertEquals(await response.json(), { state, tier: null, days: null, email: null });
        assertEquals(opened, []);
    }
});

Deno.test('per-IP limit denies a preview before lookup', async () => {
    const { post, deps, lookups, opened } = harness();
    deps.checkRateLimit = (key, limit, windowMs) => {
        assertEquals([key, limit, windowMs], ['access-grant-preview:ip:192.0.2.1', 60, 600_000]);
        return Promise.resolve({ ok: false, retryAfterSec: 30 });
    };
    const response = await post();
    assertEquals(response.status, 429);
    assertEquals(await response.json(), { error: 'rate_limited', retry_after: 30 });
    assertEquals(lookups, []);
    assertEquals(opened, []);
});

Deno.test('lookup failure returns unavailable', async () => {
    const { post, deps, opened } = harness();
    deps.findGrant = () => Promise.resolve({ ok: false });
    const response = await post();
    assertEquals(response.status, 503);
    assertEquals(await response.json(), { error: 'unavailable' });
    assertEquals(opened, []);
});

Deno.test('invalid token inputs return empty details without lookup', async () => {
    const { post, lookups, opened } = harness();
    for (const value of [undefined, 42, '', 'x'.repeat(257)]) {
        const response = await post({ action: 'preview', token: value });
        assertEquals(response.status, 200);
        assertEquals(await response.json(), { state: 'invalid', tier: null, days: null, email: null });
    }
    assertEquals(lookups, []);
    assertEquals(opened, []);
});

Deno.test('only capped preview requests reach lookup', async () => {
    const { post, deps, lookups } = harness();
    assertEquals((await handleAccessGrantAccept(new Request('https://edge.test/'), deps)).status, 405);
    for (const body of [null, [], 'preview', { action: 'accept', token }]) {
        assertEquals((await post(body)).status, 400);
    }
    assertEquals((await post({ action: 'preview', token: 'x'.repeat(4096) })).status, 413);
    assertEquals(lookups, []);
});
