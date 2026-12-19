import { afterEach, describe, expect, it, vi } from 'vitest';

import { CALL_ICE_TIMEOUT_MS, fetchCallIce, STUN_ONLY_ICE_SERVERS } from '@/features/call/callIceApi';

const session = vi.hoisted(() => ({ token: 'tok-abc' as string | null }));

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: async () => ({
                data: { session: session.token ? { access_token: session.token } : null },
            }),
        },
    }),
    requireSupabaseConfig: () => ({ url: 'https://project.test', anonKey: 'anon-key' }),
}));

const request = { scoreId: 'score-1', studentId: 'student-1' };

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stunFallback = {
    ok: true,
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    ttlSeconds: 14400,
    relay: false,
};

const turnAnswer = {
    iceServers: [
        {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'user',
            credential: 'secret',
        },
    ],
    ttlSeconds: 14400,
    relay: true,
};

const abortableFetch = () =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_url, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            }),
    );

describe('fetchCallIce', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        session.token = 'tok-abc';
    });

    it('posts the score and student to call-ice and returns a valid TURN answer', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: true, ...turnAnswer });

        const [url, init] = fetchSpy.mock.calls[0] ?? [];
        expect(url).toBe('https://project.test/functions/v1/call-ice');
        expect(init?.method).toBe('POST');
        expect(init?.headers).toEqual({
            Authorization: 'Bearer tok-abc',
            apikey: 'anon-key',
            'Content-Type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual(request);
    });

    it('returns a STUN-only 200 answer as given and drops unknown server fields', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            jsonResponse({ iceServers: [{ urls: 'stun:a.test:3478', extra: 1 }], ttlSeconds: 60, relay: false }),
        );

        await expect(fetchCallIce(request)).resolves.toEqual({
            ok: true,
            iceServers: [{ urls: 'stun:a.test:3478' }],
            ttlSeconds: 60,
            relay: false,
        });
    });

    it.each([
        [402, 'plan'],
        [403, 'access'],
        [401, 'access'],
        [404, 'disabled'],
    ] as const)('maps %i to reason %s', async (status, reason) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'x' }, status));

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: false, reason });
    });

    it('fails with access and never calls fetch when signed out', async () => {
        session.token = null;
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: false, reason: 'access' });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('falls back to STUN only on a network error', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it.each([429, 500, 503])('falls back to STUN only on a %i', async (status) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'x' }, status));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('aborts the request and falls back to STUN only after the default timeout', async () => {
        vi.useFakeTimers();
        const fetchSpy = abortableFetch();

        const result = fetchCallIce(request);
        await vi.advanceTimersByTimeAsync(CALL_ICE_TIMEOUT_MS - 1);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        await expect(result).resolves.toEqual(stunFallback);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('honours a custom timeout', async () => {
        vi.useFakeTimers();
        abortableFetch();

        const result = fetchCallIce(request, { timeoutMs: 100 });
        await vi.advanceTimersByTimeAsync(100);

        await expect(result).resolves.toEqual(stunFallback);
    });

    it('rethrows when the caller aborts instead of falling back', async () => {
        abortableFetch();
        const caller = new AbortController();

        const result = fetchCallIce(request, { signal: caller.signal });
        caller.abort();

        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('rethrows when the caller signal is already aborted', async () => {
        const fetchSpy = abortableFetch();

        await expect(fetchCallIce(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('falls back to STUN only on a 200 that is not JSON', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>oops</html>', { status: 200 }));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it.each<[string, unknown]>([
        ['null', null],
        ['an array', [turnAnswer]],
        ['no iceServers', { ttlSeconds: 60, relay: true }],
        ['empty iceServers', { ...turnAnswer, iceServers: [] }],
        ['a null server', { ...turnAnswer, iceServers: [null] }],
        ['blank urls', { ...turnAnswer, iceServers: [{ urls: '  ' }] }],
        ['empty urls array', { ...turnAnswer, iceServers: [{ urls: [] }] }],
        ['a blank url in the array', { ...turnAnswer, iceServers: [{ urls: ['stun:a.test', ''] }] }],
        ['numeric urls', { ...turnAnswer, iceServers: [{ urls: 3478 }] }],
        ['a non-string username', { ...turnAnswer, iceServers: [{ urls: 'turn:a.test', username: 1 }] }],
        ['a non-string credential', { ...turnAnswer, iceServers: [{ urls: 'turn:a.test', credential: {} }] }],
        ['zero ttlSeconds', { ...turnAnswer, ttlSeconds: 0 }],
        ['negative ttlSeconds', { ...turnAnswer, ttlSeconds: -5 }],
        ['string ttlSeconds', { ...turnAnswer, ttlSeconds: '14400' }],
        ['a non-boolean relay', { ...turnAnswer, relay: 'yes' }],
        ['no relay', { iceServers: turnAnswer.iceServers, ttlSeconds: 60 }],
    ])('falls back to STUN only on a 200 with %s', async (_label, body) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('falls back to STUN only on a 200 whose ttlSeconds overflows to Infinity', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response('{"iceServers":[{"urls":"stun:a.test"}],"ttlSeconds":1e999,"relay":false}', {
                status: 200,
            }),
        );

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('returns a fresh fallback each time so a caller cannot corrupt the shared list', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

        const first = await fetchCallIce(request);
        if (!first.ok) throw new Error('expected the fallback');
        first.iceServers.push({ urls: 'stun:evil.test' });
        (first.iceServers[0] as { urls: string }).urls = 'stun:evil.test';

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
        expect(STUN_ONLY_ICE_SERVERS).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }]);
    });
});
