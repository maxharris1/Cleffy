import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import * as password from '../_shared/passwordPolicy.ts';
import { readCappedJson } from '../_shared/readCappedJson.ts';
import {
    type AcceptGrantErrorCode,
    type AccessGrantAcceptDeps,
    type CallerAuth,
    type GrantRecord,
    handleAccessGrantAccept,
    mapAcceptRpcError,
} from './handler.ts';

const assertEquals = (actual: unknown, expected: unknown) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`Expected ${e}, got ${a}`);
};

const now = '2026-12-16T12:00:00Z';
const token = 'qa-free-access-invite';
const tokenHash = '762370529f966c398d8418a0b43d8eaecb50cc0dc915d6b947b94172c9ebbea6';
const DAY_MS = 24 * 60 * 60 * 1000;

const signup = {
    action: 'accept',
    token,
    password: ' Piano123 ',
    age_gate: { method: 'attest_16', at: now, v: 1 },
    captchaToken: 'test-captcha',
};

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

type AcceptState = {
    userId: string;
    starts_at: string;
    ends_at: string;
    accepted_at: string;
};

const addDaysIso = (iso: string, days: number): string => new Date(Date.parse(iso) + days * DAY_MS).toISOString();

const harness = (
    record: GrantRecord | null = { ...grant },
    options: {
        caller?: CallerAuth;
        userEmails?: Record<string, string>;
        paidEndsByUser?: Record<string, string>;
        postgresNow?: () => string;
    } = {},
) => {
    const lookups: string[] = [];
    const opened: string[] = [];
    const rateLimitCalls: Array<[string, number, number]> = [];
    const acceptCalls: Array<[string, string]> = [];
    const signupCalls: string[] = [];
    const created: Parameters<AccessGrantAcceptDeps['createUser']>[0][] = [];
    const deleted: string[] = [];
    let accepted: AcceptState | null = null;
    let currentNowMs = Date.parse(now);
    const userEmails = options.userEmails ?? {
        'user-owner': 'teacher@example.com',
        'user-other': 'other@example.com',
    };
    const paidEndsByUser = options.paidEndsByUser ?? {};

    const deps: AccessGrantAcceptDeps = {
        json: jsonResponse,
        options: optionsResponse,
        readJson: readCappedJson,
        now: () => currentNowMs,
        clientKey: () => '192.0.2.1',
        checkRateLimit: (key, limit, windowMs) => {
            rateLimitCalls.push([key, limit, windowMs]);
            return Promise.resolve({ ok: true });
        },
        findGrant: (hash) => {
            lookups.push(hash);
            return Promise.resolve({ ok: true, grant: record });
        },
        markOpened: (id) => {
            opened.push(id);
            if (record) record.opened_at = now;
            return Promise.resolve();
        },
        resolveCaller: () =>
            Promise.resolve(
                options.caller ?? {
                    kind: 'user',
                    userId: 'user-owner',
                    isAnonymous: false,
                    userType: null,
                },
            ),
        wasEmailed: (id) => {
            signupCalls.push('mail');
            assertEquals(id, grant.id);
            return Promise.resolve(true);
        },
        emailTaken: (email) => {
            signupCalls.push('account');
            return Promise.resolve(Object.values(userEmails).includes(email));
        },
        ageGateProblem: (gate) => {
            signupCalls.push('age');
            assertEquals(gate, signup.age_gate);
            return Promise.resolve(null);
        },
        password,
        verifyCaptcha: (_req, body) => {
            signupCalls.push('captcha');
            assertEquals(body['captchaToken'], signup.captchaToken);
            return Promise.resolve({ ok: true, verified: true });
        },
        createUser: (args) => {
            created.push(args);
            userEmails['new-user'] = args.email;
            return Promise.resolve({ ok: true, userId: 'new-user' });
        },
        deleteUser: (id) => {
            deleted.push(id);
            return Promise.resolve();
        },
        acceptGrant: (hash, userId) => {
            acceptCalls.push([hash, userId]);
            if (!record || hash !== tokenHash) return Promise.resolve({ ok: false, reason: 'invalid' });
            if (record.revoked_at !== null) return Promise.resolve({ ok: false, reason: 'revoked' });
            if (accepted !== null) {
                if (accepted.userId !== userId) return Promise.resolve({ ok: false, reason: 'used' });
                return Promise.resolve({
                    ok: true,
                    grant: {
                        tier: record.tier,
                        starts_at: accepted.starts_at,
                        ends_at: accepted.ends_at,
                        accepted_at: accepted.accepted_at,
                    },
                });
            }
            const pgNowIso = (options.postgresNow ?? (() => new Date(currentNowMs).toISOString()))();
            if (Date.parse(record.token_expires_at) <= Date.parse(pgNowIso)) {
                return Promise.resolve({ ok: false, reason: 'expired' });
            }
            const callerEmail = userEmails[userId];
            if (!callerEmail) return Promise.resolve({ ok: false, reason: 'unauthorized' });
            if (record.email !== null && callerEmail.trim().toLowerCase() !== record.email) {
                return Promise.resolve({ ok: false, reason: 'wrong_account' });
            }
            const paidEnd = paidEndsByUser[userId];
            const startsAt = paidEnd && Date.parse(paidEnd) > Date.parse(pgNowIso) ? paidEnd : pgNowIso;
            const endsAt = addDaysIso(startsAt, record.duration_days);
            accepted = { userId, starts_at: startsAt, ends_at: endsAt, accepted_at: pgNowIso };
            record.accepted_at = pgNowIso;
            return Promise.resolve({
                ok: true,
                grant: {
                    tier: record.tier,
                    starts_at: startsAt,
                    ends_at: endsAt,
                    accepted_at: pgNowIso,
                },
            });
        },
    };
    const post = (body: unknown = { action: 'preview', token }) =>
        handleAccessGrantAccept(
            new Request('https://edge.test/', { method: 'POST', body: JSON.stringify(body) }),
            deps,
        );
    const setNow = (iso: string) => {
        currentNowMs = Date.parse(iso);
    };
    return { deps, post, lookups, opened, rateLimitCalls, acceptCalls, setNow, signupCalls, created, deleted };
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

Deno.test('unknown and expired previews return the same status, headers, keys and call trace', async () => {
    const unknownRun = harness(null);
    const expiredRun = harness({ ...grant, token_expires_at: now });

    const unknownRes = await unknownRun.post({ action: 'preview', token });
    const expiredRes = await expiredRun.post({ action: 'preview', token });

    assertEquals(unknownRes.status, 200);
    assertEquals(expiredRes.status, unknownRes.status);

    const unknownHeaderKeys = [...unknownRes.headers.keys()].sort();
    const expiredHeaderKeys = [...expiredRes.headers.keys()].sort();
    assertEquals(unknownHeaderKeys, expiredHeaderKeys);
    assertEquals(
        [...unknownRes.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
        [...expiredRes.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );

    const unknownBody = (await unknownRes.json()) as Record<string, unknown>;
    const expiredBody = (await expiredRes.json()) as Record<string, unknown>;
    assertEquals(Object.keys(unknownBody).sort(), ['days', 'email', 'state', 'tier']);
    assertEquals(Object.keys(expiredBody).sort(), Object.keys(unknownBody).sort());

    const { state: unknownState, ...unknownRest } = unknownBody;
    const { state: expiredState, ...expiredRest } = expiredBody;
    assertEquals(unknownState, 'invalid');
    assertEquals(expiredState, 'expired');
    assertEquals(unknownRest, { tier: null, days: null, email: null });
    assertEquals(expiredRest, unknownRest);

    assertEquals(unknownRun.rateLimitCalls, [['access-grant-preview:ip:192.0.2.1', 60, 600_000]]);
    assertEquals(expiredRun.rateLimitCalls, unknownRun.rateLimitCalls);
    assertEquals(unknownRun.lookups, [tokenHash]);
    assertEquals(expiredRun.lookups, unknownRun.lookups);
    assertEquals(unknownRun.opened, []);
    assertEquals(expiredRun.opened, unknownRun.opened);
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

Deno.test('only capped preview or accept requests reach lookup', async () => {
    const { post, deps, lookups, acceptCalls } = harness();
    assertEquals((await handleAccessGrantAccept(new Request('https://edge.test/'), deps)).status, 405);
    for (const body of [null, [], 'preview', { action: 'unknown', token }]) {
        assertEquals((await post(body)).status, 400);
    }
    assertEquals((await post({ action: 'preview', token: 'x'.repeat(4096) })).status, 413);
    assertEquals(lookups, []);
    assertEquals(acceptCalls, []);
});

Deno.test('wrong-account JWT on bound grant returns wrong_account and leaves grant unaccepted', async () => {
    const record: GrantRecord = { ...grant };
    const { post, deps, acceptCalls } = harness(record, {
        caller: { kind: 'user', userId: 'user-other', isAnonymous: false, userType: null },
    });

    const wrong = await post({ action: 'accept', token });
    assertEquals(wrong.status, 409);
    assertEquals(await wrong.json(), { error: 'wrong_account' });
    assertEquals(record.accepted_at, null);

    deps.resolveCaller = () =>
        Promise.resolve({ kind: 'user', userId: 'user-owner', isAnonymous: false, userType: null });
    const right = await post({ action: 'accept', token });
    assertEquals(right.status, 200);
    assertEquals(await right.json(), {
        tier: 'teacher',
        starts_at: '2026-12-16T12:00:00.000Z',
        ends_at: '2027-06-14T12:00:00.000Z',
        waiting: false,
    });
    assertEquals(acceptCalls, [
        [tokenHash, 'user-other'],
        [tokenHash, 'user-owner'],
    ]);
});

Deno.test('immediate accept stays waiting:false when Postgres clock is ahead of Deno clock', async () => {
    const pgAhead = '2026-12-16T12:00:05.000Z';
    const { post } = harness(
        { ...grant },
        {
            postgresNow: () => pgAhead,
        },
    );
    const response = await post({ action: 'accept', token });
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
        tier: 'teacher',
        starts_at: pgAhead,
        ends_at: '2027-06-14T12:00:05.000Z',
        waiting: false,
    });

    const fallback = harness();
    fallback.deps.acceptGrant = () =>
        Promise.resolve({
            ok: true,
            grant: {
                tier: 'personal',
                starts_at: pgAhead,
                ends_at: '2027-01-15T12:00:05.000Z',
                accepted_at: null,
            },
        });
    const fallbackResponse = await fallback.post({ action: 'accept', token });
    assertEquals(fallbackResponse.status, 200);
    assertEquals(await fallbackResponse.json(), {
        tier: 'personal',
        starts_at: pgAhead,
        ends_at: '2027-01-15T12:00:05.000Z',
        waiting: false,
    });
});

Deno.test('deferred accept behind live paid plan returns waiting:true until paid plan ends', async () => {
    const paidEnd = '2027-01-15T12:00:00.000Z';
    const { post, setNow } = harness(
        { ...grant },
        {
            paidEndsByUser: { 'user-owner': paidEnd },
        },
    );

    const first = await post({ action: 'accept', token });
    assertEquals(first.status, 200);
    assertEquals(await first.json(), {
        tier: 'teacher',
        starts_at: paidEnd,
        ends_at: '2027-07-14T12:00:00.000Z',
        waiting: true,
    });

    setNow(paidEnd);
    const replay = await post({ action: 'accept', token });
    assertEquals(replay.status, 200);
    assertEquals(await replay.json(), {
        tier: 'teacher',
        starts_at: paidEnd,
        ends_at: '2027-07-14T12:00:00.000Z',
        waiting: false,
    });

    const fallback = harness();
    fallback.deps.acceptGrant = () =>
        Promise.resolve({
            ok: true,
            grant: {
                tier: 'teacher',
                starts_at: paidEnd,
                ends_at: '2027-07-14T12:00:00.000Z',
                accepted_at: null,
            },
        });
    const fallbackResponse = await fallback.post({ action: 'accept', token });
    assertEquals(fallbackResponse.status, 200);
    assertEquals(await fallbackResponse.json(), {
        tier: 'teacher',
        starts_at: paidEnd,
        ends_at: '2027-07-14T12:00:00.000Z',
        waiting: true,
    });
});

Deno.test('provisioned student is refused with 403 not_eligible before rate limit or accept', async () => {
    const { post, rateLimitCalls, acceptCalls } = harness(
        { ...grant },
        {
            caller: { kind: 'user', userId: 'student-1', isAnonymous: false, userType: 'student' },
        },
    );
    const response = await post({ action: 'accept', token });
    assertEquals(response.status, 403);
    assertEquals(await response.json(), { error: 'not_eligible' });
    assertEquals(rateLimitCalls, []);
    assertEquals(acceptCalls, []);
});

Deno.test('invalid and misconfigured callers never reach rate limit or accept', async () => {
    const cases: Array<[CallerAuth, number, string]> = [
        [{ kind: 'invalid' }, 401, 'unauthorized'],
        [{ kind: 'misconfigured' }, 503, 'unavailable'],
    ];
    for (const [caller, status, error] of cases) {
        const { post, rateLimitCalls, acceptCalls } = harness({ ...grant }, { caller });
        const response = await post({ action: 'accept', token });
        assertEquals(response.status, status);
        assertEquals(await response.json(), { error });
        assertEquals(rateLimitCalls, []);
        assertEquals(acceptCalls, []);
    }
});

Deno.test('per-user rate limit denies accept before RPC and invalid tokens return 404 without RPC', async () => {
    const limited = harness();
    limited.deps.checkRateLimit = (key, limit, windowMs) => {
        assertEquals([key, limit, windowMs], ['access-grant-accept:user:user-owner', 20, 600_000]);
        return Promise.resolve({ ok: false, retryAfterSec: 45 });
    };
    const denied = await limited.post({ action: 'accept', token });
    assertEquals(denied.status, 429);
    assertEquals(await denied.json(), { error: 'rate_limited', retry_after: 45 });
    assertEquals(limited.acceptCalls, []);

    const invalid = harness();
    for (const value of [undefined, 42, '', 'x'.repeat(257)]) {
        const response = await invalid.post({ action: 'accept', token: value });
        assertEquals(response.status, 404);
        assertEquals(await response.json(), { error: 'invalid' });
    }
    assertEquals(invalid.acceptCalls, []);
});

Deno.test('mapAcceptRpcError and accept handler map every RPC error code and status', async () => {
    const rpcCases: Array<[string, AcceptGrantErrorCode, number]> = [
        ['grant_already_used', 'used', 410],
        ['grant_expired', 'expired', 410],
        ['grant_revoked', 'revoked', 410],
        ['grant_email_mismatch', 'wrong_account', 409],
        ['grant_not_found', 'invalid', 404],
        ['user_not_found', 'unauthorized', 401],
    ];
    for (const [sqlCode, expectedCode, expectedStatus] of rpcCases) {
        assertEquals(
            mapAcceptRpcError({ details: JSON.stringify({ code: sqlCode }), message: 'different' }),
            expectedCode,
        );
        assertEquals(mapAcceptRpcError({ details: null, message: sqlCode }), expectedCode);
        assertEquals(mapAcceptRpcError({ details: 'not-json', message: sqlCode }), expectedCode);

        const { post, deps } = harness();
        deps.acceptGrant = () => Promise.resolve({ ok: false, reason: expectedCode });
        const response = await post({ action: 'accept', token });
        assertEquals(response.status, expectedStatus);
        assertEquals(await response.json(), { error: expectedCode });
    }

    for (const unknown of [
        null,
        { details: null, message: null },
        { details: JSON.stringify({ code: 'something_else' }), message: 'other' },
        { details: 'null', message: 'constructor' },
        { details: '{bad', message: 'unexpected_db_error' },
    ]) {
        assertEquals(mapAcceptRpcError(unknown), 'unavailable');
    }

    const { post, deps } = harness();
    deps.acceptGrant = () => Promise.resolve({ ok: false, reason: 'unavailable' });
    const unavailable = await post({ action: 'accept', token });
    assertEquals(unavailable.status, 503);
    assertEquals(await unavailable.json(), { error: 'unavailable' });
});

const assertError = async (response: Response, status: number, error: string, message?: string) => {
    assertEquals(response.status, status);
    assertEquals(await response.json(), { error, message });
};

Deno.test('second accept by another user returns 410 used on bound and unbound grants', async () => {
    for (const email of [grant.email, null]) {
        const { deps, post, signupCalls } = harness({ ...grant, email });
        const request = { action: 'accept', token };
        const first = await post(request);
        assertEquals(first.status, 200);
        const owner = deps.resolveCaller;

        deps.resolveCaller = () =>
            Promise.resolve({ kind: 'user', userId: 'user-other', isAnonymous: false, userType: null });
        await assertError(await post(request), 410, 'used');

        deps.resolveCaller = () => Promise.resolve({ kind: 'none' });
        await assertError(await post(signup), 410, 'used');

        deps.resolveCaller = owner;
        const replay = await post(request);
        assertEquals(replay.status, 200);
        assertEquals(await replay.json(), await first.json());
        assertEquals(signupCalls, []);
    }
});

const signedOut = (record: GrantRecord | null = { ...grant }, caller: CallerAuth = { kind: 'none' }) =>
    harness(record, { caller, userEmails: {} });

Deno.test('signed-out emailed grant creates an account and accepts it for the bound email', async () => {
    const { post, lookups, signupCalls, created, acceptCalls, deleted } = signedOut();
    const response = await post({ ...signup, email: 'ignored@example.com' });
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
        tier: 'teacher',
        starts_at: '2026-12-16T12:00:00.000Z',
        ends_at: '2027-06-14T12:00:00.000Z',
        waiting: false,
        email: grant.email,
    });
    assertEquals(lookups, [tokenHash]);
    assertEquals(signupCalls, ['mail', 'account', 'age', 'captcha']);
    assertEquals(created, [{ email: grant.email, password: signup.password, ageGate: signup.age_gate }]);
    assertEquals(acceptCalls, [[tokenHash, 'new-user']]);
    assertEquals(deleted, []);
});

Deno.test('signed-out and anonymous accepts share an IP limit before lookup', async () => {
    for (const caller of [
        { kind: 'none' },
        { kind: 'user', userId: 'anon-1', isAnonymous: true, userType: null },
    ] as const) {
        const { deps, post, lookups } = signedOut({ ...grant }, caller);
        deps.checkRateLimit = (key, limit, windowMs) => {
            assertEquals([key, limit, windowMs], ['access-grant-accept:ip:192.0.2.1', 20, 600_000]);
            return Promise.resolve({ ok: false, retryAfterSec: 12 });
        };
        const response = await post(signup);
        assertEquals(response.status, 429);
        assertEquals(await response.json(), { error: 'rate_limited', retry_after: 12 });
        assertEquals(lookups, []);
    }
});

Deno.test('signed-out accepts stop before account checks on invalid, used, expired or revoked grants', async () => {
    const invalid = signedOut();
    for (const value of [undefined, 42, '', 'x'.repeat(257)]) {
        await assertError(await invalid.post({ ...signup, token: value }), 404, 'invalid');
    }
    assertEquals(invalid.lookups, []);
    invalid.deps.findGrant = () => Promise.resolve({ ok: false });
    await assertError(await invalid.post(signup), 503, 'unavailable');

    for (const [record, error, status] of [
        [null, 'invalid', 404],
        [{ ...grant, accepted_at: now }, 'used', 410],
        [{ ...grant, token_expires_at: now }, 'expired', 410],
        [{ ...grant, revoked_at: now }, 'revoked', 410],
    ] as const) {
        const { post, signupCalls, created, acceptCalls } = signedOut(record);
        await assertError(await post(signup), status, error);
        assertEquals([signupCalls, created, acceptCalls], [[], [], []]);
    }
});

Deno.test('unbound and unsent grants require sign-in, and mail lookup failures refuse signup', async () => {
    const unbound = signedOut({ ...grant, email: null });
    await assertError(await unbound.post(signup), 401, 'sign_in_required');
    assertEquals([unbound.signupCalls, unbound.created], [[], []]);

    for (const [sent, status, error] of [
        [false, 401, 'sign_in_required'],
        [null, 503, 'unavailable'],
    ] as const) {
        const { deps, post, signupCalls, created } = signedOut();
        deps.wasEmailed = () => Promise.resolve(sent);
        await assertError(await post(signup), status, error);
        assertEquals([signupCalls, created], [[], []]);
    }
});

Deno.test('existing or unverifiable accounts and invalid consent stop before Turnstile', async () => {
    for (const [taken, status, error] of [
        [true, 409, 'sign_in_required'],
        [null, 503, 'unavailable'],
    ] as const) {
        const { deps, post, signupCalls, created } = signedOut();
        deps.emailTaken = (email) => {
            assertEquals(email, grant.email);
            return Promise.resolve(taken);
        };
        await assertError(await post({ action: 'accept', token }), status, error);
        assertEquals(signupCalls, ['mail']);
        assertEquals(created, []);
    }
    for (const age_gate of [undefined, [], false]) {
        const { post, signupCalls, created } = signedOut();
        await assertError(await post({ ...signup, age_gate }), 400, 'age_check_missing');
        assertEquals(signupCalls, ['mail', 'account']);
        assertEquals(created, []);
    }
    for (const [problem, status, error] of [
        ['unknown', 503, 'unavailable'],
        ['below_consent_age', 403, 'below_consent_age'],
        ['age_check_missing', 400, 'age_check_missing'],
    ] as const) {
        const { deps, post, signupCalls, created } = signedOut();
        deps.ageGateProblem = () => Promise.resolve(problem);
        await assertError(await post(signup), status, error);
        assertEquals(signupCalls, ['mail', 'account']);
        assertEquals(created, []);
    }
});

Deno.test('password policy runs before Turnstile and each captcha refusal prevents account creation', async () => {
    for (const [value, problem] of [
        [undefined, 'too_short'],
        ['onlyletters', 'needs_letter_and_digit'],
    ] as const) {
        const { post, signupCalls, created } = signedOut();
        const response = await post({ ...signup, password: value });
        await assertError(response, 400, 'weak_password', password.passwordProblemMessage(problem));
        assertEquals(signupCalls, ['mail', 'account', 'age']);
        assertEquals(created, []);
    }
    for (const [fault, code, status] of [
        ['missing', 'captcha_missing', 400],
        ['failed', 'captcha_failed', 403],
        ['unavailable', 'captcha_unavailable', 503],
    ] as const) {
        const { deps, post, created, acceptCalls } = signedOut();
        deps.verifyCaptcha = () => Promise.resolve({ ok: false, verified: false, fault, code, status });
        await assertError(await post(signup), status, code);
        assertEquals([created, acceptCalls], [[], []]);
    }
});

Deno.test('signup failures never consume the grant or delete an existing account', async () => {
    for (const [reason, status, error, message] of [
        ['email_exists', 409, 'sign_in_required'],
        ['weak_password', 400, 'weak_password', 'That password was refused. Choose a different one.'],
        ['failed', 502, 'unavailable'],
    ] as const) {
        const { deps, post, acceptCalls, deleted } = signedOut();
        deps.createUser = () => Promise.resolve({ ok: false, reason });
        await assertError(await post(signup), status, error, message);
        assertEquals([acceptCalls, deleted], [[], []]);
    }
});

Deno.test('signup rolls back the new user only on definite refusals', async () => {
    const caller = { kind: 'user', userId: 'anon-1', isAnonymous: true, userType: null } as const;
    for (const [reason, status, expectedDeleted] of [
        ['used', 410, ['new-user']],
        ['expired', 410, ['new-user']],
        ['revoked', 410, ['new-user']],
        ['wrong_account', 409, ['new-user']],
        ['invalid', 404, ['new-user']],
        ['unavailable', 503, []],
        ['unauthorized', 401, []],
    ] as const) {
        const { deps, post, created, deleted } = signedOut({ ...grant }, caller);
        deps.acceptGrant = (hash, userId) => {
            assertEquals(created.length, 1);
            assertEquals([hash, userId], [tokenHash, 'new-user']);
            return Promise.resolve({ ok: false, reason });
        };
        await assertError(await post(signup), status, reason);
        assertEquals([reason, deleted], [reason, [...expectedDeleted]]);
    }
});

Deno.test('lost accept response after commit keeps the account and grant', async () => {
    const caller = { kind: 'user', userId: 'anon-1', isAnonymous: true, userType: null } as const;
    const { deps, post, created, deleted, acceptCalls } = signedOut({ ...grant }, caller);
    const commit = deps.acceptGrant;
    deps.acceptGrant = async (hash, userId) => {
        await commit(hash, userId);
        return { ok: false, reason: 'unavailable' };
    };
    await assertError(await post(signup), 503, 'unavailable');
    assertEquals(deleted, []);

    deps.acceptGrant = commit;
    await assertError(await post(signup), 410, 'used');
    assertEquals(created.length, 1);

    deps.resolveCaller = () =>
        Promise.resolve({ kind: 'user', userId: 'new-user', isAnonymous: false, userType: null });
    const response = await post({ action: 'accept', token });
    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
        tier: 'teacher',
        starts_at: '2026-12-16T12:00:00.000Z',
        ends_at: '2027-06-14T12:00:00.000Z',
        waiting: false,
    });
    assertEquals([acceptCalls.map(([, userId]) => userId), deleted], [['new-user', 'new-user'], []]);
});
