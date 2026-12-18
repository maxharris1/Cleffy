import { requireUser } from './auth.ts';
import { type CallIceDeps, CALL_ICE_TTL_SEC, callIceEnabled, handleCallIce, type IceAnswer } from './callIce.ts';
import { jsonResponse, optionsResponse } from './cors.ts';
import { checkRateLimit } from './rateLimit.ts';
import { readCappedJson } from './readCappedJson.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) throw new Error(message);
};

const wire: CallIceDeps['authenticate'] = requireUser;
void wire;

const SCORE = '5c0e0000-0000-4000-8000-000000000001';
const STUDENT = '57d00000-0000-4000-8000-000000000001';
const ANSWER: IceAnswer = {
    iceServers: [{ urls: 'stun:stun.example.test:3478' }],
    ttlSeconds: CALL_ICE_TTL_SEC,
    relay: false,
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => {
    const res = jsonResponse(body, status);
    for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
    return res;
};

type Spies = { authenticate: number; checkRateLimit: number; iceServers: number };

const harness = (userId: string, overrides: Partial<CallIceDeps> = {}) => {
    const calls: Spies = { authenticate: 0, checkRateLimit: 0, iceServers: 0 };
    const deps: CallIceDeps = {
        enabled: () => true,
        json,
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
