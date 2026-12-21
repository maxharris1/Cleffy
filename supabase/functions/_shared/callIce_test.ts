import { type AuthedCaller, requireUser } from './auth.ts';
import {
    type CallIceDeps,
    callsAllowed,
    CALL_ICE_TTL_SEC,
    callIceEnabled,
    CLOUDFLARE_TIMEOUT_MS,
    handleCallIce,
    type IceAnswer,
    iceServersFor,
    STUN_FALLBACK,
} from './callIce.ts';
import { jsonResponse, optionsResponse } from './cors.ts';
import { type Entitlements, resolveEntitlements, type SubscriptionLike } from './entitlements.ts';
import { createErrorLogger } from './errorLog.ts';
import { checkRateLimit } from './rateLimit.ts';
import { readCappedJson } from './readCappedJson.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) throw new Error(message);
};

const wire: CallIceDeps<AuthedCaller>['authenticate'] = requireUser;
void wire;

const SCORE = '5c0e0000-0000-4000-8000-000000000001';
const STUDENT = '57d00000-0000-4000-8000-000000000001';
const ANSWER: IceAnswer = {
    iceServers: [{ urls: 'stun:stun.example.test:3478' }],
    ttlSeconds: CALL_ICE_TTL_SEC,
    relay: false,
};

const NOW = Date.parse('2026-12-18T12:00:00Z');
const live = (user_id: string, tier: SubscriptionLike['tier']): SubscriptionLike => ({
    user_id,
    tier,
    status: 'active',
    current_period_end: '2027-01-18T12:00:00Z',
});
const entitlementsOf = (userId: string, own: SubscriptionLike[], studioOwnerSubs: SubscriptionLike[] = []) =>
    resolveEntitlements(
        {
            userId,
            subscriptions: own,
            studioOwnerIds: studioOwnerSubs.map((sub) => sub.user_id),
            ownerSubscriptions: studioOwnerSubs,
        },
        NOW,
    );
const TEACHER_ENT = entitlementsOf('owner', [live('owner', 'teacher')]);

type Spies = {
    authenticate: number;
    checkRateLimit: number;
    scoreAccess: number;
    rosterAccess: number;
    ownerEntitlements: number;
    iceServers: number;
};

const harness = (userId: string, overrides: Partial<CallIceDeps> = {}) => {
    const calls: Spies = {
        authenticate: 0,
        checkRateLimit: 0,
        scoreAccess: 0,
        rosterAccess: 0,
        ownerEntitlements: 0,
        iceServers: 0,
    };
    const deps: CallIceDeps = {
        enabled: () => true,
        json: jsonResponse,
        options: () => optionsResponse(),
        readJson: readCappedJson,
        authenticate: (_req) => {
            calls.authenticate += 1;
            return Promise.resolve({ ok: true, caller: { userId } });
        },
        checkRateLimit: (key, limit, windowMs) => {
            calls.checkRateLimit += 1;
            return checkRateLimit(key, limit, windowMs);
        },
        scoreAccess: () => {
            calls.scoreAccess += 1;
            return Promise.resolve({ role: 'owner', ownerId: userId });
        },
        rosterAccess: () => {
            calls.rosterAccess += 1;
            return Promise.resolve({
                ok: true,
                row: { teacherId: userId, studentUserId: STUDENT, archived: false, revoked: false },
            });
        },
        ownerEntitlements: () => {
            calls.ownerEntitlements += 1;
            return Promise.resolve(TEACHER_ENT);
        },
        iceServers: (_body) => {
            calls.iceServers += 1;
            return Promise.resolve(ANSWER);
        },
        ...overrides,
    };
    return { deps, calls };
};

const post = (body: unknown = { scoreId: SCORE, studentId: STUDENT }, method = 'POST'): Request =>
    new Request('http://localhost/call-ice', {
        method,
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });

Deno.test('ac-1: LESSON_CALL_ENABLED unset, "0" or "true" returns 404 disabled before auth', async () => {
    for (const env of [{}, { LESSON_CALL_ENABLED: '0' }, { LESSON_CALL_ENABLED: 'true' }] as Record<string, string>[]) {
        for (const method of ['POST', 'OPTIONS']) {
            const { deps, calls } = harness('ac1-disabled', { enabled: () => callIceEnabled((name) => env[name]) });
            const res = await handleCallIce(post(undefined, method), deps);
            assert(res.status === 404, `${JSON.stringify(env)} ${method}: got ${res.status}`);
            const body = await res.json();
            assert(body.error === 'disabled', JSON.stringify(body));
            assert(
                calls.authenticate === 0 && calls.checkRateLimit === 0 && calls.iceServers === 0,
                JSON.stringify(calls),
            );
        }
    }

    const env: Record<string, string> = { LESSON_CALL_ENABLED: '1' };
    const { deps } = harness('ac1-enabled', { enabled: () => callIceEnabled((name) => env[name]) });
    const res = await handleCallIce(post(), deps);
    assert(res.status === 200, `enabled: got ${res.status}`);
    assert(JSON.stringify(await res.json()) === JSON.stringify(ANSWER));
});

Deno.test('ac-1: the 21st request in 10 minutes gets 429 with Retry-After, keyed per user', async () => {
    const userA = harness('ac1-rate-user-a');
    for (let i = 1; i <= 20; i += 1) {
        const res = await handleCallIce(post(), userA.deps);
        assert(res.status === 200, `request ${i}: got ${res.status}`);
        await res.body?.cancel();
    }
    assert(userA.calls.iceServers === 20);

    const limited = await handleCallIce(post(), userA.deps);
    assert(limited.status === 429, `request 21: got ${limited.status}`);
    assert((await limited.json()).error === 'rate_limited');
    const retryAfter = Number(limited.headers.get('Retry-After'));
    assert(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 600, `Retry-After ${retryAfter}`);
    assert(userA.calls.iceServers === 20, 'iceServers ran for the limited request');

    const userB = harness('ac1-rate-user-b');
    const other = await handleCallIce(post(), userB.deps);
    assert(other.status === 200, `user B: got ${other.status}`);

    const unavailable = harness('ac1-rate-unavailable', {
        checkRateLimit: () => Promise.resolve({ ok: false, retryAfterSec: 7, unavailable: true }),
    });
    const closed = await handleCallIce(post(), unavailable.deps);
    assert(closed.status === 429 && closed.headers.get('Retry-After') === '7', `unavailable: ${closed.status}`);
    assert(unavailable.calls.iceServers === 0);
});

Deno.test('OPTIONS returns the CORS response and GET returns 405', async () => {
    const { deps, calls } = harness('gate-methods');
    const options = await handleCallIce(post(undefined, 'OPTIONS'), deps);
    assert(options.status === 200 && options.headers.get('Access-Control-Allow-Origin') === '*');
    const get = await handleCallIce(post(undefined, 'GET'), deps);
    assert(get.status === 405, `GET: got ${get.status}`);
    assert(calls.authenticate === 0);
});

Deno.test('a failed authenticate returns its response and leaves the bucket untouched', async () => {
    const userId = 'gate-auth-fail';
    const failing = harness(userId, {
        authenticate: () => Promise.resolve({ ok: false, response: jsonResponse({ error: 'Unauthorized' }, 401) }),
    });
    for (let i = 0; i < 5; i += 1) {
        const res = await handleCallIce(post(), failing.deps);
        assert(res.status === 401, `got ${res.status}`);
        await res.body?.cancel();
    }
    assert(failing.calls.checkRateLimit === 0);

    const ok = harness(userId);
    for (let i = 1; i <= 20; i += 1) {
        const res = await handleCallIce(post(), ok.deps);
        assert(res.status === 200, `request ${i} after failed auth: got ${res.status}`);
        await res.body?.cancel();
    }
});

Deno.test('an oversized body returns 413 and a bad body returns 400 without minting', async () => {
    const big = harness('gate-body-big');
    const tooLarge = await handleCallIce(post({ scoreId: SCORE, studentId: STUDENT, pad: 'x'.repeat(2048) }), big.deps);
    assert(tooLarge.status === 413, `got ${tooLarge.status}`);
    assert((await tooLarge.json()).code === 'payload_too_large');

    const bad = harness('gate-body-bad');
    for (const body of [
        'not json',
        [],
        {},
        { scoreId: SCORE },
        { studentId: STUDENT },
        { scoreId: 'nope', studentId: STUDENT },
        { scoreId: SCORE, studentId: 42 },
    ]) {
        const res = await handleCallIce(post(body), bad.deps);
        assert(res.status === 400, `${JSON.stringify(body)}: got ${res.status}`);
        assert((await res.json()).error === 'bad_request');
    }
    assert(big.calls.iceServers === 0 && bad.calls.iceServers === 0);
});

const TOKEN = `cf-token-SENTINEL-${crypto.randomUUID()}`;
const KEY_ID = 'turn-key-id';
const CF_URL = `https://rtc.live.cloudflare.com/v1/turn/keys/${KEY_ID}/credentials/generate-ice-servers`;
const SECRETS: Record<string, string> = { CLOUDFLARE_TURN_KEY_ID: KEY_ID, CLOUDFLARE_TURN_API_TOKEN: TOKEN };

type FakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const viaCloudflare = async (userId: string, env: Record<string, string>, fetch: FakeFetch, timeoutMs?: number) => {
    const lines: string[] = [];
    const logger = createErrorLogger({ env: () => undefined, log: (line) => lines.push(line) });
    const consoleArgs: unknown[] = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    const capture = (...args: unknown[]) => void consoleArgs.push(...args);
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
        const { deps } = harness(userId, {
            iceServers: () =>
                iceServersFor({
                    env: (name) => env[name],
                    fetch: fetch as typeof globalThis.fetch,
                    log: (err, ctx) => void logger('call-ice', err, ctx),
                    timeoutMs,
                }),
        });
        const res = await handleCallIce(post(), deps);
        const text = await res.text();
        return { status: res.status, text, lines, consoleArgs };
    } finally {
        Object.assign(console, saved);
    }
};

const assertNoToken = (label: string, run: { text: string; lines: string[]; consoleArgs: unknown[] }) => {
    assert(!run.text.includes(TOKEN), `${label}: token in response`);
    for (const line of run.lines) assert(!line.includes(TOKEN), `${label}: token in log line`);
    for (const arg of run.consoleArgs) assert(!String(arg).includes(TOKEN), `${label}: token in console output`);
};

Deno.test(
    '#941 ac-1: unset secrets, Cloudflare non-2xx, malformed body, network error and timeout fall back to STUN without leaking the token',
    async () => {
        assert(CLOUDFLARE_TIMEOUT_MS === 5000, `CLOUDFLARE_TIMEOUT_MS ${CLOUDFLARE_TIMEOUT_MS}`);
        const unreachable: FakeFetch = () => Promise.reject(new Error('fetch must not run'));
        const created = (body: unknown) => () =>
            Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 201 }));
        const cases: {
            label: string;
            env: Record<string, string>;
            fetch: FakeFetch;
            code: string;
            timeoutMs?: number;
        }[] = [
            { label: 'both secrets unset', env: {}, fetch: unreachable, code: 'call_ice_turn_unconfigured' },
            {
                label: 'key id unset',
                env: { CLOUDFLARE_TURN_API_TOKEN: TOKEN },
                fetch: unreachable,
                code: 'call_ice_turn_unconfigured',
            },
            {
                label: 'token blank',
                env: { CLOUDFLARE_TURN_KEY_ID: KEY_ID, CLOUDFLARE_TURN_API_TOKEN: '  ' },
                fetch: unreachable,
                code: 'call_ice_turn_unconfigured',
            },
            {
                label: '503 echoing the token',
                env: SECRETS,
                fetch: () =>
                    Promise.resolve(
                        new Response(`upstream rejected ${TOKEN}`, { status: 503, headers: { 'X-Echo': TOKEN } }),
                    ),
                code: 'call_ice_turn_http',
            },
            {
                label: 'malformed 201',
                env: SECRETS,
                fetch: created({ iceServers: TOKEN }),
                code: 'call_ice_turn_malformed',
            },
            {
                label: 'non-JSON 201',
                env: SECRETS,
                fetch: created(`<html>${TOKEN}</html>`),
                code: 'call_ice_turn_malformed',
            },
            {
                label: 'STUN-only 201',
                env: SECRETS,
                fetch: created({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] }),
                code: 'call_ice_turn_malformed',
            },
            {
                label: 'network error naming the token',
                env: SECRETS,
                fetch: () => Promise.reject(new Error(`connect failed with Bearer-less ${TOKEN}`)),
                code: 'call_ice_turn_failed',
            },
            {
                label: 'timeout',
                env: SECRETS,
                fetch: (_input, init) =>
                    new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(new Error(`aborted ${TOKEN}`)));
                    }),
                code: 'call_ice_turn_failed',
                timeoutMs: 20,
            },
        ];
        for (const [i, c] of cases.entries()) {
            const run = await viaCloudflare(`941-fallback-${i}`, c.env, c.fetch, c.timeoutMs);
            assert(run.status === 200, `${c.label}: got ${run.status}`);
            assert(JSON.parse(run.text).relay === false, `${c.label}: ${run.text}`);
            assert(run.text === JSON.stringify(STUN_FALLBACK), `${c.label}: ${run.text}`);
            assert(run.lines.length === 1, `${c.label}: ${run.lines.length} log lines`);
            const record = JSON.parse(run.lines[0]);
            assert(record.code === c.code, `${c.label}: ${run.lines[0]}`);
            if (c.label === 'timeout') assert(record.context.reason === 'timeout', run.lines[0]);
            if (c.label.startsWith('network')) assert(record.context.reason === 'network', run.lines[0]);
            if (c.label.startsWith('503')) assert(record.context.status === 503, run.lines[0]);
            assertNoToken(c.label, run);
        }
    },
);

Deno.test('#941 relay: a Cloudflare 201 returns its iceServers with relay true', async () => {
    const turn = {
        urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
        username: 'cf-user',
        credential: 'cf-credential',
    };
    const stun = { urls: ['stun:stun.cloudflare.com:3478'] };
    for (const [shape, iceServers, expected] of [
        ['array', [stun, turn], [stun, turn]],
        ['object', turn, [turn]],
    ] as const) {
        const requests: { url: string; init?: RequestInit }[] = [];
        const run = await viaCloudflare(`941-relay-${shape}`, SECRETS, (input, init) => {
            requests.push({ url: String(input), init });
            return Promise.resolve(new Response(JSON.stringify({ iceServers }), { status: 201 }));
        });
        assert(run.status === 200, `${shape}: got ${run.status}`);
        const want: IceAnswer = { iceServers: [...expected], ttlSeconds: CALL_ICE_TTL_SEC, relay: true };
        assert(run.text === JSON.stringify(want), `${shape}: ${run.text}`);
        assert(requests.length === 1 && requests[0].url === CF_URL, JSON.stringify(requests));
        const init = requests[0].init!;
        assert(init.method === 'POST');
        assert(new Headers(init.headers).get('Authorization') === `Bearer ${TOKEN}`);
        assert(JSON.stringify(JSON.parse(String(init.body))) === JSON.stringify({ ttl: 14400 }));
        assert(run.lines.length === 0, run.lines.join('\n'));
        assertNoToken(shape, run);
    }
});

const id = (n: number) => `ca11e000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEACHER = id(1);
const SEAT_HOLDER = id(2);
const STUDIO_OWNER = id(3);
const FREE_OWNER = id(4);
const PERSONAL_OWNER = id(5);
const PUPIL = id(10);
const OTHER_MEMBER = id(11);
const REVOKED = id(12);
const STRANGER = id(13);

const OWNER_ENT: Record<string, Entitlements> = {
    [TEACHER]: entitlementsOf(TEACHER, [live(TEACHER, 'teacher')]),
    [SEAT_HOLDER]: entitlementsOf(SEAT_HOLDER, [], [live(STUDIO_OWNER, 'academy')]),
    [FREE_OWNER]: entitlementsOf(FREE_OWNER, []),
    [PERSONAL_OWNER]: entitlementsOf(PERSONAL_OWNER, [live(PERSONAL_OWNER, 'personal')]),
};

const SCORES: Record<string, { owner: string; members: Record<string, string> }> = {
    [id(100)]: { owner: TEACHER, members: { [PUPIL]: 'viewer', [OTHER_MEMBER]: 'viewer', [REVOKED]: 'viewer' } },
    [id(101)]: { owner: SEAT_HOLDER, members: { [PUPIL]: 'viewer' } },
    [id(102)]: { owner: FREE_OWNER, members: { [PUPIL]: 'viewer' } },
    [id(103)]: { owner: PERSONAL_OWNER, members: { [PUPIL]: 'viewer' } },
};
const [TEACHER_SCORE, SEAT_SCORE, FREE_SCORE, PERSONAL_SCORE] = Object.keys(SCORES);

/** Fake of document_role(): a revoked managed student reads null. */
const REVOKED_STUDENTS = new Set([REVOKED]);
const documentRole = (userId: string, scoreId: string): string | null => {
    const score = SCORES[scoreId];
    if (!score || REVOKED_STUDENTS.has(userId)) return null;
    return score.owner === userId ? 'owner' : (score.members[userId] ?? null);
};

const TURN = { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'cf-user', credential: 'cf-cred' };

const lessonCall = async (callerId: string, scoreId: string, studentId: string) => {
    const counts = { ownerEntitlements: 0, fetch: 0 };
    const { deps } = harness(callerId, {
        scoreAccess: (caller, score) => {
            const role = documentRole(caller.userId, score);
            return Promise.resolve({ role, ownerId: role ? SCORES[score].owner : null });
        },
        ownerEntitlements: (ownerId) => {
            counts.ownerEntitlements += 1;
            return Promise.resolve(OWNER_ENT[ownerId] ?? null);
        },
        iceServers: () =>
            iceServersFor({
                env: (name) => SECRETS[name],
                fetch: () => {
                    counts.fetch += 1;
                    return Promise.resolve(new Response(JSON.stringify({ iceServers: [TURN] }), { status: 201 }));
                },
                log: (err) => {
                    throw err;
                },
            }),
    });
    const res = await handleCallIce(post({ scoreId, studentId }), deps);
    return { status: res.status, body: await res.json(), counts };
};

Deno.test(
    'ac-1: owner on Teacher, owner on an Academy seat and the named student of a Teacher owner get relay iceServers',
    async () => {
        assert(OWNER_ENT[SEAT_HOLDER].tier === 'academy' && OWNER_ENT[SEAT_HOLDER].source === 'studio_member');
        assert(OWNER_ENT[TEACHER].tier === 'teacher' && OWNER_ENT[TEACHER].source === 'subscription');
        const want = JSON.stringify({ iceServers: [TURN], ttlSeconds: CALL_ICE_TTL_SEC, relay: true });
        for (const [label, caller, score] of [
            ['owner on Teacher', TEACHER, TEACHER_SCORE],
            ['owner on an Academy seat', SEAT_HOLDER, SEAT_SCORE],
            ['named student of a Teacher owner', PUPIL, TEACHER_SCORE],
        ]) {
            const run = await lessonCall(caller, score, PUPIL);
            assert(run.status === 200, `${label}: got ${run.status} ${JSON.stringify(run.body)}`);
            assert(JSON.stringify(run.body) === want, `${label}: ${JSON.stringify(run.body)}`);
            assert(run.counts.fetch === 1, `${label}: ${run.counts.fetch} Cloudflare calls`);
        }
    },
);

Deno.test(
    "ac-2: a non-member, another member and a revoked student get 403; a Free or Personal owner's score gets 402 for owner and student",
    async () => {
        for (const [label, caller] of [
            ['non-member', STRANGER],
            ['another member who is not the named student', OTHER_MEMBER],
            ['revoked student', REVOKED],
        ]) {
            const studentId = caller === OTHER_MEMBER ? PUPIL : caller;
            const run = await lessonCall(caller, TEACHER_SCORE, studentId);
            assert(run.status === 403, `${label}: got ${run.status}`);
            assert(run.body.error === 'forbidden', `${label}: ${JSON.stringify(run.body)}`);
            assert(
                run.counts.ownerEntitlements === 0 && run.counts.fetch === 0,
                `${label}: ${JSON.stringify(run.counts)}`,
            );
        }
        assert(documentRole(OTHER_MEMBER, TEACHER_SCORE) === 'viewer', 'the other member does hold a role');

        for (const [label, score, owner] of [
            ['Free', FREE_SCORE, FREE_OWNER],
            ['Personal', PERSONAL_SCORE, PERSONAL_OWNER],
        ]) {
            assert(OWNER_ENT[owner].tier === label.toLowerCase(), `${label}: tier ${OWNER_ENT[owner].tier}`);
            for (const [who, caller] of [
                ['owner', owner],
                ['student', PUPIL],
            ]) {
                const run = await lessonCall(caller, score, PUPIL);
                assert(run.status === 402, `${label} ${who}: got ${run.status}`);
                assert(run.body.error === 'plan', `${label} ${who}: ${JSON.stringify(run.body)}`);
                assert(run.counts.fetch === 0, `${label} ${who}: Cloudflare called`);
            }
        }
    },
);

Deno.test('a failed score access or owner plan read returns 503 without minting', async () => {
    for (const overrides of [
        { scoreAccess: () => Promise.resolve(null) },
        { ownerEntitlements: () => Promise.resolve(null) },
    ] as Partial<CallIceDeps>[]) {
        const { deps, calls } = harness('gate-read-failed', overrides);
        const res = await handleCallIce(post(), deps);
        assert(res.status === 503, `got ${res.status}`);
        assert((await res.json()).error === 'unavailable');
        assert(calls.iceServers === 0);
    }
});

Deno.test('callsAllowed admits only the Teacher and Academy tiers', () => {
    const allowed = (['free', 'personal', 'teacher', 'academy', 'student'] as const).filter((tier) =>
        callsAllowed({ tier }),
    );
    assert(JSON.stringify(allowed) === JSON.stringify(['teacher', 'academy']), JSON.stringify(allowed));
});

const ROSTERS: Record<string, { teacherId: string; studentUserId: string; archived: boolean }> = {
    [id(200)]: { teacherId: TEACHER, studentUserId: PUPIL, archived: false },
    [id(201)]: { teacherId: SEAT_HOLDER, studentUserId: PUPIL, archived: false },
    [id(202)]: { teacherId: FREE_OWNER, studentUserId: PUPIL, archived: false },
    [id(203)]: { teacherId: PERSONAL_OWNER, studentUserId: PUPIL, archived: false },
    [id(204)]: { teacherId: TEACHER, studentUserId: REVOKED, archived: false },
    [id(205)]: { teacherId: TEACHER, studentUserId: PUPIL, archived: true },
};
const [TEACHER_ROSTER, SEAT_ROSTER, FREE_ROSTER, PERSONAL_ROSTER, REVOKED_ROSTER, ARCHIVED_ROSTER] =
    Object.keys(ROSTERS);
const MISSING_ROSTER = id(299);

const rosterLessonCall = async (callerId: string, rosterId: string) => {
    const counts = { scoreAccess: 0, rosterAccess: 0, ownerEntitlements: 0, fetch: 0 };
    let iceReq: unknown = null;
    const { deps } = harness(callerId, {
        scoreAccess: () => {
            counts.scoreAccess += 1;
            return Promise.resolve({ role: null, ownerId: null });
        },
        rosterAccess: (_caller, requestedId) => {
            counts.rosterAccess += 1;
            const row = ROSTERS[requestedId];
            if (!row) return Promise.resolve({ ok: true, row: null });
            return Promise.resolve({
                ok: true,
                row: { ...row, revoked: REVOKED_STUDENTS.has(row.studentUserId) },
            });
        },
        ownerEntitlements: (ownerId) => {
            counts.ownerEntitlements += 1;
            return Promise.resolve(OWNER_ENT[ownerId] ?? null);
        },
        iceServers: (req) => {
            iceReq = req;
            return iceServersFor({
                env: (name) => SECRETS[name],
                fetch: () => {
                    counts.fetch += 1;
                    return Promise.resolve(new Response(JSON.stringify({ iceServers: [TURN] }), { status: 201 }));
                },
                log: (err) => {
                    throw err;
                },
            });
        },
    });
    const res = await handleCallIce(post({ rosterId }), deps);
    return { status: res.status, body: await res.json(), counts, iceReq };
};

Deno.test(
    '#1266 ac-1: a rosterId request from the teacher or unrevoked student on a Teacher or Academy plan gets relay iceServers',
    async () => {
        const want = JSON.stringify({ iceServers: [TURN], ttlSeconds: CALL_ICE_TTL_SEC, relay: true });
        for (const [label, caller, roster] of [
            ['teacher on Teacher plan', TEACHER, TEACHER_ROSTER],
            ['teacher on Academy seat', SEAT_HOLDER, SEAT_ROSTER],
            ['student of Teacher plan', PUPIL, TEACHER_ROSTER],
            ['student of Academy seat', PUPIL, SEAT_ROSTER],
            ['teacher of a row with revoked student', TEACHER, REVOKED_ROSTER],
        ]) {
            const run = await rosterLessonCall(caller, roster);
            assert(run.status === 200, `${label}: got ${run.status} ${JSON.stringify(run.body)}`);
            assert(JSON.stringify(run.body) === want, `${label}: ${JSON.stringify(run.body)}`);
            assert(
                JSON.stringify(run.iceReq) === JSON.stringify({ rosterId: roster }),
                `${label}: ${JSON.stringify(run.iceReq)}`,
            );
            assert(
                run.counts.rosterAccess === 1 && run.counts.scoreAccess === 0 && run.counts.fetch === 1,
                `${label}: ${JSON.stringify(run.counts)}`,
            );
        }
    },
);

Deno.test(
    '#1266 ac-2: another user, missing row, revoked student or archived row gets 403; Free or Personal teacher gets 402',
    async () => {
        for (const [label, caller, roster] of [
            ['stranger', STRANGER, TEACHER_ROSTER],
            ['another teacher', SEAT_HOLDER, TEACHER_ROSTER],
            ['missing roster row', TEACHER, MISSING_ROSTER],
            ['revoked student', REVOKED, REVOKED_ROSTER],
            ['archived row for teacher', TEACHER, ARCHIVED_ROSTER],
            ['archived row for student', PUPIL, ARCHIVED_ROSTER],
        ]) {
            const run = await rosterLessonCall(caller, roster);
            assert(run.status === 403, `${label}: got ${run.status}`);
            assert(run.body.error === 'forbidden', `${label}: ${JSON.stringify(run.body)}`);
            assert(
                run.counts.ownerEntitlements === 0 && run.counts.fetch === 0 && run.counts.scoreAccess === 0,
                `${label}: ${JSON.stringify(run.counts)}`,
            );
        }

        for (const [label, roster, teacher] of [
            ['Free', FREE_ROSTER, FREE_OWNER],
            ['Personal', PERSONAL_ROSTER, PERSONAL_OWNER],
        ]) {
            for (const [who, caller] of [
                ['teacher', teacher],
                ['student', PUPIL],
            ]) {
                const run = await rosterLessonCall(caller, roster);
                assert(run.status === 402, `${label} ${who}: got ${run.status}`);
                assert(run.body.error === 'plan', `${label} ${who}: ${JSON.stringify(run.body)}`);
                assert(run.counts.fetch === 0, `${label} ${who}: Cloudflare called`);
            }
        }
    },
);

Deno.test(
    '#1266 ac-3: a body with both shapes, neither shape, or an invalid rosterId returns 400 without reading access or minting',
    async () => {
        const { deps, calls } = harness('1266-bad-shape');
        for (const body of [
            {},
            [],
            { rosterId: TEACHER_ROSTER, scoreId: SCORE, studentId: STUDENT },
            { rosterId: TEACHER_ROSTER, scoreId: SCORE },
            { rosterId: TEACHER_ROSTER, studentId: STUDENT },
            { rosterId: null, scoreId: SCORE, studentId: STUDENT },
            { rosterId: TEACHER_ROSTER, scoreId: null },
            { rosterId: 'nope' },
            { rosterId: 42 },
            { rosterId: null },
        ]) {
            const res = await handleCallIce(post(body), deps);
            assert(res.status === 400, `${JSON.stringify(body)}: got ${res.status}`);
            assert((await res.json()).error === 'bad_request');
        }
        assert(
            calls.scoreAccess === 0 &&
                calls.rosterAccess === 0 &&
                calls.ownerEntitlements === 0 &&
                calls.iceServers === 0,
            JSON.stringify(calls),
        );
    },
);

Deno.test('#1266: a failed roster access or owner plan read for rosterId returns 503 without minting', async () => {
    for (const overrides of [
        { rosterAccess: () => Promise.resolve({ ok: false }) },
        { ownerEntitlements: () => Promise.resolve(null) },
    ] as Partial<CallIceDeps>[]) {
        const { deps, calls } = harness('1266-read-failed', overrides);
        const res = await handleCallIce(post({ rosterId: TEACHER_ROSTER }), deps);
        assert(res.status === 503, `got ${res.status}`);
        assert((await res.json()).error === 'unavailable');
        assert(calls.iceServers === 0);
    }
});
