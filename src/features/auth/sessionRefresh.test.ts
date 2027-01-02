import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSessionFetch, onRefreshUnreachable } from '@/features/auth/sessionRefresh';

/** The client's fetch against a real local server, so that cancelling and a stalled body are the platform's own. */

const ANON = 'anon-key-for-tests';
const REFRESH = '/auth/v1/token?grant_type=refresh_token';
const sessionFetch = createSessionFetch(ANON);

let server: Server;
let origin = '';
let reply: (res: ServerResponse) => void = () => undefined;
let received = 0;
let dropped = 0;
const unreachable = vi.fn();
let stopListening = () => {};

const settled = (request: Promise<Response>) =>
    request.then(
        async (response) => ({ status: response.status, body: await response.text() }),
        (error: Error) => ({ error: error.name }),
    );
/** In real time: vi.waitFor would move the faked clock on. */
const realSetTimeout = globalThis.setTimeout;
const until = async (check: () => boolean) => {
    for (let waited = 0; !check() && waited < 5_000; waited += 5) {
        await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
    expect(check()).toBe(true);
};

beforeEach(async () => {
    received = 0;
    dropped = 0;
    unreachable.mockClear();
    server = createServer((req, res) => {
        res.on('close', () => {
            if (!res.writableFinished) {
                dropped += 1;
            }
        });
        req.resume();
        req.on('end', () => {
            received += 1;
            reply(res);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stopListening = onRefreshUnreachable(unreachable);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
    stopListening();
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
});

const hang = () => undefined;
const stall = (res: ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"access_token":');
};
const answer =
    (status: number, body: string) =>
    (res: ServerResponse): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
    };

describe('a refresh request', () => {
    it.each([
        ['is never answered', hang],
        ['stalls in the body after its headers', stall],
    ])('that %s: unreachable after 4 s and still running, cancelled after 25 s', async (_name, how) => {
        reply = how;
        const result = settled(sessionFetch(`${origin}${REFRESH}`, { method: 'POST', body: '{}' }));
        await until(() => received === 1);

        await vi.advanceTimersByTimeAsync(3_900);
        expect(unreachable).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(unreachable).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(20_800);
        expect(dropped).toBe(0);
        await vi.advanceTimersByTimeAsync(200);
        expect(await result).toEqual({ error: 'TimeoutError' });
        await until(() => dropped === 1);
    });

    it('answered after 20 s: delivered whole', async () => {
        let late: ServerResponse | undefined;
        reply = (res) => (late = res);
        const result = settled(sessionFetch(`${origin}${REFRESH}`, { method: 'POST', body: '{}' }));
        await until(() => received === 1);
        await vi.advanceTimersByTimeAsync(20_000);
        answer(200, '{"access_token":"fresh"}')(late!);
        expect(await result).toEqual({ status: 200, body: '{"access_token":"fresh"}' });
    });

    it.each([200, 400, 503])('answered %s: passed on', async (status) => {
        reply = answer(status, '{"code":"x"}');
        const response = await sessionFetch(`${origin}${REFRESH}`, { method: 'POST', body: '{}' });
        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(await response.json()).toEqual({ code: 'x' });
        expect(unreachable).toHaveBeenCalledTimes(status === 503 ? 1 : 0);
    });

    it.each([409, 429])('answered %s: thrown as unanswered, as it does not judge the token', async (status) => {
        reply = answer(status, '{"code":"x"}');
        expect(await settled(sessionFetch(`${origin}${REFRESH}`, { method: 'POST', body: '{}' }))).toEqual({
            error: 'TypeError',
        });
        expect(unreachable).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (signal: AbortSignal) => Promise<Response>]>([
        ['init', (signal) => sessionFetch(`${origin}${REFRESH}`, { method: 'POST', body: '{}', signal })],
        ['a Request', (signal) => sessionFetch(new Request(`${origin}${REFRESH}`, { method: 'POST', signal }))],
    ])('is cancelled by the caller’s own signal, in %s', async (_name, send) => {
        reply = hang;
        const caller = new AbortController();
        const result = settled(send(caller.signal));
        await until(() => received === 1);
        caller.abort();
        expect(await result).toEqual({ error: 'AbortError' });
        await until(() => dropped === 1);
        expect(unreachable).not.toHaveBeenCalled();

        expect(await settled(send(caller.signal))).toEqual({ error: 'AbortError' });
        expect(received).toBe(1);
    });
});

it.each(['/auth/v1/token?grant_type=password', '/auth/v1/logout?scope=local', '/auth/v1/user'])(
    'leaves %s alone: no limit, and the response as it came',
    async (path) => {
        let late: ServerResponse | undefined;
        reply = (res) => (late = res);
        const result = settled(sessionFetch(`${origin}${path}`, { method: 'POST', body: '{}' }));
        await until(() => received === 1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(unreachable).not.toHaveBeenCalled();
        expect(dropped).toBe(0);
        answer(429, 'slow down')(late!);
        expect(await result).toEqual({ status: 429, body: 'slow down' });
    },
);

/** Stubbed, as Node's own fetch sets timers too. */
describe('the timers of a refresh', () => {
    const cancellable = (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason as Error));
        });
    afterEach(() => vi.unstubAllGlobals());

    it.each<[string, (signal: AbortSignal) => Promise<Response>, number]>([
        ['an answer', () => Promise.resolve(new Response('{}')), 0],
        ['a refusal', () => Promise.resolve(new Response('{}', { status: 400 })), 0],
        ['a 503', () => Promise.resolve(new Response('{}', { status: 503 })), 0],
        ['no network', () => Promise.reject(new TypeError('Failed to fetch')), 0],
        ['no answer', cancellable, 25_000],
    ])('are cleared after %s', async (_name, fetched, ms) => {
        vi.stubGlobal('fetch', (_url: string, init: RequestInit) => fetched(init.signal!));
        const result = settled(sessionFetch(REFRESH, { method: 'POST' }));
        expect(vi.getTimerCount()).toBe(2);
        await vi.advanceTimersByTimeAsync(ms);
        await result;
        expect(vi.getTimerCount()).toBe(0);
    });

    it('are cleared after the caller cancels, and its signal is let go', async () => {
        vi.stubGlobal('fetch', (_url: string, init: RequestInit) => cancellable(init.signal!));
        const caller = new AbortController();
        const release = vi.spyOn(caller.signal, 'removeEventListener');
        const result = settled(sessionFetch(REFRESH, { method: 'POST', signal: caller.signal }));
        caller.abort();
        expect(await result).toEqual({ error: 'AbortError' });
        expect(vi.getTimerCount()).toBe(0);
        expect(release).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('are not set for any other auth request', () => {
        vi.stubGlobal('fetch', () => new Promise(() => undefined));
        void sessionFetch('/auth/v1/token?grant_type=password', { method: 'POST' });
        void sessionFetch('/auth/v1/logout', { method: 'POST' });
        expect(vi.getTimerCount()).toBe(0);
    });
});
