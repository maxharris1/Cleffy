import { requireUser } from './auth.ts';
import {
    type CallIceDeps,
    CALL_ICE_TTL_SEC,
    callIceEnabled,
    CLOUDFLARE_TIMEOUT_MS,
    handleCallIce,
    type IceAnswer,
    iceServersFor,
    STUN_FALLBACK,
} from './callIce.ts';
import { jsonResponse, optionsResponse } from './cors.ts';
import { createErrorLogger } from './errorLog.ts';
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

type Spies = { authenticate: number; checkRateLimit: number; iceServers: number };

const harness = (userId: string, overrides: Partial<CallIceDeps> = {}) => {
    const calls: Spies = { authenticate: 0, checkRateLimit: 0, iceServers: 0 };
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
