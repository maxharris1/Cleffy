import type { AccessGrantInviteMail } from '../_shared/billingOutbox.ts';
import { CONTROL_BODY_MAX_BYTES, readCappedJsonObject } from '../_shared/readCappedJson.ts';
import { secretsEqual } from '../_shared/secretCompare.ts';
import {
    type AccessGrantDeps,
    base64url,
    type CreateGrantInput,
    deriveGrantState,
    type GrantRow,
    handleAccessGrant,
    type RevokeGrantResult,
    sha256Hex,
} from './handler.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) {
        throw new Error(message);
    }
};

const assertEquals = (actual: unknown, expected: unknown, message?: string): void => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) {
        throw new Error(message ?? `expected ${b}, got ${a}`);
    }
};

const SECRET = 'test-access-grant-secret-value';
const GRANT_ID = '11111111-2222-4333-8444-555555555555';
const FIXED_NOW = Date.parse('2026-12-16T12:00:00.000Z');
const TOKEN_EXPIRES_AT = '2027-01-15T12:00:00.000Z';
const FIXED_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

interface HarnessOptions {
    secret?: string | null;
    appUrl?: string;
    now?: number;
    rateLimit?: { ok: true } | { ok: false; retryAfterSec: number };
    seededGrants?: GrantRow[];
    revokeResult?: RevokeGrantResult;
    createFail?: string;
    enqueueFail?: string;
}

const makeHarness = (options: HarnessOptions = {}) => {
    const createdInputs: CreateGrantInput[] = [];
    const enqueued: { grantId: string; payload: AccessGrantInviteMail }[] = [];
    const revokedIds: string[] = [];
    const listedEmails: string[] = [];
    const rateLimitKeys: string[] = [];
    const errors: string[] = [];
    let drained = 0;

    const grants: GrantRow[] = [...(options.seededGrants ?? [])];

    const deps: AccessGrantDeps = {
        secret: () => (options.secret === undefined ? SECRET : options.secret),
        appUrl: () => options.appUrl ?? 'https://cleffy.io',
        now: () => options.now ?? FIXED_NOW,
        randomToken: () => FIXED_BYTES,
        secretsEqual,
        clientKey: () => '203.0.113.10',
        checkRateLimit: (key) => {
            rateLimitKeys.push(key);
            return Promise.resolve(options.rateLimit ?? { ok: true });
        },
        readJson: readCappedJsonObject,
        createGrant: (input) => {
            createdInputs.push(input);
            if (options.createFail) {
                return Promise.resolve({ ok: false, message: options.createFail });
            }
            return Promise.resolve({ ok: true, grantId: GRANT_ID, tokenExpiresAt: TOKEN_EXPIRES_AT });
        },
        listGrantsByEmail: (email) => {
            listedEmails.push(email);
            return Promise.resolve({ ok: true, grants });
        },
        revokeGrant: (grantId) => {
            revokedIds.push(grantId);
            if (options.revokeResult) {
                return Promise.resolve(options.revokeResult);
            }
            const existing = grants.find((g) => g.id === grantId);
            if (!existing) {
                return Promise.resolve({ ok: true, status: 'not_found' });
            }
            if (existing.revoked_at) {
                return Promise.resolve({ ok: true, status: 'already_revoked', revokedAt: existing.revoked_at });
            }
            const revokedAt = new Date(options.now ?? FIXED_NOW).toISOString();
            existing.revoked_at = revokedAt;
            return Promise.resolve({ ok: true, status: 'revoked', revokedAt });
        },
        enqueueInviteMail: (grantId, payload) => {
            if (options.enqueueFail) {
                return Promise.reject(new Error(options.enqueueFail));
            }
            enqueued.push({ grantId, payload });
            return Promise.resolve();
        },
        drainInBackground: () => {
            drained += 1;
        },
        logError: (code) => {
            errors.push(code);
        },
    };

    return {
        deps,
        createdInputs,
        enqueued,
        revokedIds,
        listedEmails,
        rateLimitKeys,
        errors,
        get drained() {
            return drained;
        },
    };
};

const postReq = (path: string, body: unknown, secret?: string | null): Request => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (secret !== null && secret !== undefined) {
        headers['x-access-grant-secret'] = secret;
    }
    return new Request(`https://edge.test/functions/v1${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });
};

const getReq = (path: string, secret?: string | null): Request => {
    const headers: Record<string, string> = {};
    if (secret !== null && secret !== undefined) {
        headers['x-access-grant-secret'] = secret;
    }
    return new Request(`https://edge.test/functions/v1${path}`, {
        method: 'GET',
        headers,
    });
};

Deno.test('returns 503 and touches nothing when ACCESS_GRANT_SECRET is unset', async () => {
    for (const secret of [null, '', '   ']) {
        const h = makeHarness({ secret });
        const res = await handleAccessGrant(postReq('/access-grant', { days: 90, granted_by: 'Max' }, SECRET), h.deps);
        assertEquals(res.status, 503);
        assertEquals(h.rateLimitKeys.length, 0);
        assertEquals(h.createdInputs.length, 0);
        assertEquals(h.enqueued.length, 0);
    }
});

Deno.test('returns 401 with no detail and creates nothing on missing or wrong secret', async () => {
    for (const badSecret of [undefined, '', 'wrong-secret', `${SECRET}x`]) {
        const h = makeHarness();
        const postRes = await handleAccessGrant(
            postReq(
                '/access-grant',
                { email: 'ana@example.com', days: 180, granted_by: 'Max', send_email: true },
                badSecret,
            ),
            h.deps,
        );
        assertEquals(postRes.status, 401);
        assertEquals(await postRes.json(), { error: 'Unauthorized' });
        assertEquals(h.createdInputs.length, 0);
        assertEquals(h.enqueued.length, 0);

        const getRes = await handleAccessGrant(getReq('/access-grant?email=ana@example.com', badSecret), h.deps);
        assertEquals(getRes.status, 401);
        assertEquals(await getRes.json(), { error: 'Unauthorized' });
        assertEquals(h.listedEmails.length, 0);
    }
});

Deno.test('rejects unsupported HTTP methods with 405 and rate-limited callers with 429 + Retry-After', async () => {
    const hMethod = makeHarness();
    const methodRes = await handleAccessGrant(
        new Request('https://edge.test/functions/v1/access-grant', {
            method: 'DELETE',
            headers: { 'x-access-grant-secret': SECRET },
        }),
        hMethod.deps,
    );
    assertEquals(methodRes.status, 405);

    const hLimit = makeHarness({ rateLimit: { ok: false, retryAfterSec: 17 } });
    const limitRes = await handleAccessGrant(
        postReq('/access-grant', { days: 90, granted_by: 'Max' }, SECRET),
        hLimit.deps,
    );
    assertEquals(limitRes.status, 429);
    assertEquals(limitRes.headers.get('Retry-After'), '17');
    assertEquals(hLimit.rateLimitKeys, ['access-grant:ip:203.0.113.10']);
    assertEquals(hLimit.createdInputs.length, 0);
});

Deno.test('POST create returns <APP_URL>/gift#<token> and stores only the token SHA-256', async () => {
    const h = makeHarness({ appUrl: 'https://dev.cleffy.io/' });
    const res = await handleAccessGrant(
        postReq(
            '/access-grant',
            {
                email: '  Ana@Example.com ',
                days: 180,
                note: '  Piano teacher from festival  ',
                first_name: '  Ana  ',
                granted_by: 'Max',
            },
            SECRET,
        ),
        h.deps,
    );

    assertEquals(res.status, 201);
    assertEquals(res.headers.get('Cache-Control'), 'no-store');
    const body = (await res.json()) as { grant_id: string; link: string; token_expires_at: string };
    const expectedToken = base64url(FIXED_BYTES);
    const expectedHash = await sha256Hex(expectedToken);

    assertEquals(body.grant_id, GRANT_ID);
    assertEquals(body.link, `https://dev.cleffy.io/gift#${expectedToken}`);
    assertEquals(body.token_expires_at, TOKEN_EXPIRES_AT);
    assert(/^[A-Za-z0-9_-]{43}$/.test(expectedToken), 'token must be URL-safe base64 with 256 bits of entropy');

    assertEquals(h.createdInputs.length, 1);
    const stored = h.createdInputs[0]!;
    assertEquals(stored.tokenHash, expectedHash);
    assert(/^[0-9a-f]{64}$/.test(stored.tokenHash), 'stored hash must be lowercase 64-char hex');
    assert(!JSON.stringify(stored).includes(expectedToken), 'raw token must never be passed to DB create');
    assertEquals(stored.tier, 'teacher');
    assertEquals(stored.days, 180);
    assertEquals(stored.email, 'ana@example.com');
    assertEquals(stored.firstName, 'Ana');
    assertEquals(stored.note, 'Piano teacher from festival');
    assertEquals(stored.grantedBy, 'Max');
    assertEquals(h.enqueued.length, 0);
    assertEquals(h.drained, 0);
});

Deno.test('POST create with send_email: true queues exactly one access_grant_invite outbox row', async () => {
    const h = makeHarness({ appUrl: 'https://cleffy.io' });
    const res = await handleAccessGrant(
        postReq(
            '/access-grant/create',
            {
                email: 'Ana@Example.com',
                tier: 'personal',
                days: 90,
                first_name: 'Ana',
                granted_by: 'Max',
                send_email: true,
            },
            SECRET,
        ),
        h.deps,
    );

    assertEquals(res.status, 201);
    const body = (await res.json()) as { grant_id: string; link: string; token_expires_at: string };
    assertEquals(h.enqueued.length, 1);
    assertEquals(h.drained, 1);
    assertEquals(h.enqueued[0], {
        grantId: GRANT_ID,
        payload: {
            grantId: GRANT_ID,
            email: 'ana@example.com',
            firstName: 'Ana',
            tier: 'personal',
            days: 90,
            link: body.link,
            tokenExpiresAt: TOKEN_EXPIRES_AT,
        },
    });
});

Deno.test('POST create validates body fields and enforces the 413 body size cap', async () => {
    const invalidBodies: unknown[] = [
        { days: 90, granted_by: 'Max', send_email: true },
        { email: 'not-an-email', days: 90, granted_by: 'Max' },
        { tier: 'academy', days: 90, granted_by: 'Max' },
        { days: 0, granted_by: 'Max' },
        { days: 731, granted_by: 'Max' },
        { days: 30.5, granted_by: 'Max' },
        { days: 90, granted_by: '   ' },
        { days: 90, granted_by: 'Max', note: 'x'.repeat(501) },
        { days: 90, granted_by: 'Max', first_name: 'a'.repeat(81) },
        { days: 90, granted_by: 'Max', send_email: 'yes' },
        { action: 'unknown', days: 90, granted_by: 'Max' },
    ];
    for (const payload of invalidBodies) {
        const h = makeHarness();
        const res = await handleAccessGrant(postReq('/access-grant', payload, SECRET), h.deps);
        assertEquals(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
        assertEquals(h.createdInputs.length, 0);
    }

    const hBig = makeHarness();
    const bigRes = await handleAccessGrant(
        new Request('https://edge.test/functions/v1/access-grant', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-access-grant-secret': SECRET },
            body: JSON.stringify({ days: 90, granted_by: 'Max', note: 'a'.repeat(CONTROL_BODY_MAX_BYTES + 10) }),
        }),
        hBig.deps,
    );
    assertEquals(bigRes.status, 413);
    assertEquals(hBig.createdInputs.length, 0);
});

Deno.test(
    'GET list reports link_sent, opened, waiting, active, ended, expired, and revoked and omits tokens/hashes',
    async () => {
        const day = 24 * 60 * 60 * 1000;
        const iso = (offsetMs: number) => new Date(FIXED_NOW + offsetMs).toISOString();

        const secretHash = 'a'.repeat(64);
        const seeded: GrantRow[] = [
            {
                id: '00000000-0000-4000-8000-000000000001',
                tier: 'teacher',
                duration_days: 180,
                note: 'not opened yet',
                created_at: iso(-2 * day),
                token_expires_at: iso(28 * day),
                opened_at: null,
                accepted_at: null,
                starts_at: null,
                ends_at: null,
                revoked_at: null,
                ...({ token_hash: secretHash } as Record<string, unknown>),
            } as GrantRow,
            {
                id: '00000000-0000-4000-8000-000000000002',
                tier: 'teacher',
                duration_days: 90,
                note: 'opened link',
                created_at: iso(-3 * day),
                token_expires_at: iso(27 * day),
                opened_at: iso(-1 * day),
                accepted_at: null,
                starts_at: null,
                ends_at: null,
                revoked_at: null,
            },
            {
                id: '00000000-0000-4000-8000-000000000003',
                tier: 'teacher',
                duration_days: 90,
                note: 'waiting for sub end',
                created_at: iso(-4 * day),
                token_expires_at: iso(26 * day),
                opened_at: iso(-4 * day),
                accepted_at: iso(-4 * day),
                starts_at: iso(10 * day),
                ends_at: iso(100 * day),
                revoked_at: null,
            },
            {
                id: '00000000-0000-4000-8000-000000000004',
                tier: 'teacher',
                duration_days: 180,
                note: 'currently active even after link expiry',
                created_at: iso(-40 * day),
                token_expires_at: iso(-10 * day),
                opened_at: iso(-39 * day),
                accepted_at: iso(-39 * day),
                starts_at: iso(-39 * day),
                ends_at: iso(141 * day),
                revoked_at: null,
            },
            {
                id: '00000000-0000-4000-8000-000000000005',
                tier: 'personal',
                duration_days: 30,
                note: 'ended at exact boundary',
                created_at: iso(-35 * day),
                token_expires_at: iso(-5 * day),
                opened_at: iso(-30 * day),
                accepted_at: iso(-30 * day),
                starts_at: iso(-30 * day),
                ends_at: iso(0),
                revoked_at: null,
            },
            {
                id: '00000000-0000-4000-8000-000000000006',
                tier: 'teacher',
                duration_days: 90,
                note: 'link unused after 30 days even if opened',
                created_at: iso(-31 * day),
                token_expires_at: iso(-1 * day),
                opened_at: iso(-20 * day),
                accepted_at: null,
                starts_at: null,
                ends_at: null,
                revoked_at: null,
            },
            {
                id: '00000000-0000-4000-8000-000000000007',
                tier: 'teacher',
                duration_days: 360,
                note: 'revoked while active',
                created_at: iso(-10 * day),
                token_expires_at: iso(20 * day),
                opened_at: iso(-9 * day),
                accepted_at: iso(-9 * day),
                starts_at: iso(-9 * day),
                ends_at: iso(351 * day),
                revoked_at: iso(-1 * day),
            },
        ];

        const h = makeHarness({ seededGrants: seeded });
        const res = await handleAccessGrant(getReq('/access-grant?email=%20Ana@Example.COM%20', SECRET), h.deps);

        assertEquals(res.status, 200);
        assertEquals(h.listedEmails, ['ana@example.com']);
        const rawText = await res.text();
        assert(!rawText.includes('token'), 'response must never include token or token_hash keys');
        assert(!rawText.includes(secretHash), 'response must never include hash values');

        const body = JSON.parse(rawText) as { grants: Array<Record<string, unknown>> };
        assertEquals(
            body.grants.map((g) => g.state),
            ['link_sent', 'opened', 'waiting', 'active', 'ended', 'expired', 'revoked'],
        );
        const expectedKeys = ['created_at', 'days', 'ends_at', 'grant_id', 'note', 'starts_at', 'state', 'tier'];
        for (const grant of body.grants) {
            assertEquals(Object.keys(grant).sort(), expectedKeys);
        }

        const missingEmailRes = await handleAccessGrant(getReq('/access-grant', SECRET), h.deps);
        assertEquals(missingEmailRes.status, 400);
    },
);

Deno.test(
    'POST revoke sets revoked_at (both /revoke and body action), is idempotent, and updates list state',
    async () => {
        const activeGrant: GrantRow = {
            id: GRANT_ID,
            tier: 'teacher',
            duration_days: 180,
            note: null,
            created_at: '2026-12-01T00:00:00.000Z',
            token_expires_at: '2026-12-31T00:00:00.000Z',
            opened_at: '2026-12-02T00:00:00.000Z',
            accepted_at: '2026-12-02T00:00:00.000Z',
            starts_at: '2026-12-02T00:00:00.000Z',
            ends_at: '2027-05-31T00:00:00.000Z',
            revoked_at: null,
        };
        const h = makeHarness({ seededGrants: [activeGrant] });

        assertEquals(deriveGrantState(activeGrant, FIXED_NOW), 'active');

        const revokeRes = await handleAccessGrant(
            postReq('/access-grant/revoke', { grant_id: GRANT_ID }, SECRET),
            h.deps,
        );
        assertEquals(revokeRes.status, 200);
        const revokeBody = (await revokeRes.json()) as { grant_id: string; revoked_at: string };
        assertEquals(revokeBody.grant_id, GRANT_ID);
        assertEquals(revokeBody.revoked_at, new Date(FIXED_NOW).toISOString());

        const secondRevokeRes = await handleAccessGrant(
            postReq('/access-grant', { action: 'revoke', grant_id: GRANT_ID }, SECRET),
            h.deps,
        );
        assertEquals(secondRevokeRes.status, 200);

        const listRes = await handleAccessGrant(getReq('/access-grant?email=ana@example.com', SECRET), h.deps);
        const listBody = (await listRes.json()) as { grants: Array<{ state: string }> };
        assertEquals(listBody.grants[0]?.state, 'revoked');

        const unknownRes = await handleAccessGrant(
            postReq('/access-grant/revoke', { grant_id: '99999999-9999-4999-8999-999999999999' }, SECRET),
            h.deps,
        );
        assertEquals(unknownRes.status, 404);

        const badIdRes = await handleAccessGrant(
            postReq('/access-grant/revoke', { grant_id: 'not-a-uuid' }, SECRET),
            h.deps,
        );
        assertEquals(badIdRes.status, 400);
    },
);
