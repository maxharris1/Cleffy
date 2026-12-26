// @vitest-environment jsdom
import type { Session } from '@supabase/supabase-js';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_RESTORE_COOKIE, createAuthStorage, readNamedCookie } from '@/features/auth/authStorage';
import type { SessionState } from '@/features/auth/session';
import { hotEntitlementsKey } from '@/features/library/libraryHotCache';

/**
 * A stored sign-in whose access token has expired, and a refresh that cannot
 * reach the server. These run the app's own client (real supabase-js, storage
 * adapter and fetch) over jsdom storage and fake only the network. `load()`
 * is a page load: nothing survives it but storage.
 */

const KEY = 'sb-127-auth-token';
const ANON = 'anon-key-for-tests';
const REFRESH_PATH = '/auth/v1/token?grant_type=refresh_token';
/** Longer than the auth client's own retries of one refresh (~25 s). */
const ALL_RETRIES_MS = 31_000;

const nowSec = () => Math.floor(Date.now() / 1000);

const sessionFor = (id: string, expiresAt: number, extra: Partial<Session['user']> = {}): Session => ({
    access_token: `token-of-${id}`,
    refresh_token: `refresh-of-${id}`,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: 'x', ...extra },
});
const teacher = (expiresAt = nowSec() - 60) => sessionFor('teacher-1', expiresAt);

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Server = (url: string, init?: RequestInit) => Response | Promise<Response>;
const noNetwork: Server = () => Promise.reject(new TypeError('Failed to fetch'));
const refusing =
    (code: string): Server =>
    (url) =>
        url.includes(REFRESH_PATH) ? json(400, { error_code: code, msg: code }) : json(200, []);
const answering =
    (session: Session): Server =>
    (url) =>
        url.includes(REFRESH_PATH) ? json(200, session) : json(200, []);

let server: Server = noNetwork;
let online = true;
let requests: Array<{ url: string; bearer: string | null }> = [];
const unload: Array<() => void> = [];

const store = (session: Session) => createAuthStorage().setItem(KEY, JSON.stringify(session));
const seedCaches = (userId: string) => localStorage.setItem(hotEntitlementsKey(userId), '{}');
const cachesOf = (userId: string) => localStorage.getItem(hotEntitlementsKey(userId));

const load = async () => {
    unload.splice(0).forEach((stop) => stop());
    vi.resetModules();
    const session = await import('@/features/auth/session');
    const { getSupabase } = await import('@/lib/supabase');
    // Loaded on demand by signOut, which would spend the page's clock on it here.
    await Promise.all([import('@/sync/backgroundDrain'), import('@/sync/signOutSync'), import('@/sync/inkRecovery')]);
    // The last page's window listeners go with it.
    const listen = vi.spyOn(window, 'addEventListener');
    unload.push(() => {
        listen.mock.calls.forEach(([type, listener]) => window.removeEventListener(type, listener));
        listen.mockRestore();
    });
    const renders: SessionState[] = [];
    const hook = renderHook(() => {
        const state = session.useSession();
        renders.push(state);
        return state;
    });
    unload.push(() => {
        hook.unmount();
        void getSupabase().auth.stopAutoRefresh();
    });
    return { ...session, supabase: getSupabase(), renders, state: () => hook.result.current };
};

const goOnline = async () => {
    online = true;
    await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(50);
    });
};
const realSetTimeout = globalThis.setTimeout;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/**
 * Let `work` finish within 10 s on the page's clock, well under the auth
 * client's retries. That clock keeps to real time here: IndexedDB runs on it.
 */
const finish = async (work: Promise<unknown>) => {
    let done = false;
    const watched = work.finally(() => (done = true));
    for (let waited = 0; !done && waited < 10_000; waited += 10) {
        await pass(10);
        await new Promise((resolve) => realSetTimeout(resolve, 10));
    }
    expect(done).toBe(true);
    await watched;
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1:54321');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', ANON);
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        requests.push({ url, bearer: new Headers(init?.headers).get('authorization') });
        return server(url, init);
    });
    online = true;
    server = noNetwork;
    requests = [];
    localStorage.clear();
    document.cookie = `${AUTH_RESTORE_COOKIE}=; Path=/; Max-Age=0`;
    window.history.replaceState(null, '', '/library');
});

afterEach(() => {
    unload.splice(0).forEach((stop) => stop());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

const restRequests = () => requests.filter(({ url }) => !url.includes('/auth/v1/'));

describe('an expired sign-in that cannot be refreshed', () => {
    it('offline: signed in from the first render, with its caches, and still so after every retry', async () => {
        online = false;
        store(teacher());
        seedCaches('teacher-1');

        const page = await load();
        expect(page.renders[0]?.session?.user.id).toBe('teacher-1');
        await pass(50);
        expect(page.state()).toMatchObject({ loading: false, session: { user: { id: 'teacher-1' } } });
        await pass(ALL_RETRIES_MS);

        expect(page.renders.every(({ session }) => session?.user.id === 'teacher-1')).toBe(true);
        expect(cachesOf('teacher-1')).not.toBeNull();
        expect(localStorage.getItem(KEY)).not.toBeNull();
    });

    it.each<[string, Server]>([
        ['the connection fails', noNetwork],
        ['the auth server answers 503', () => json(503, { msg: 'unavailable' })],
    ])('online and %s: waits for the first attempt, then stays signed in', async (_name, down) => {
        server = down;
        store(teacher());

        const page = await load();
        expect(page.renders[0]).toMatchObject({ loading: true });
        await pass(50);
        expect(page.state()).toMatchObject({ loading: false, session: { user: { id: 'teacher-1' } } });
        await pass(ALL_RETRIES_MS);
        expect(page.state().session?.user.id).toBe('teacher-1');
    });

    it('refreshes as soon as the connection returns, inside the client’s 60 s cooldown', async () => {
        online = false;
        store(teacher());
        const page = await load();
        await pass(ALL_RETRIES_MS);
        requests = [];

        server = answering({ ...teacher(nowSec() + 3600), access_token: 'fresh' });
        await goOnline();

        expect(requests.filter(({ url }) => url.includes(REFRESH_PATH))).toHaveLength(1);
        expect(page.state()).toMatchObject({ lastEvent: 'TOKEN_REFRESHED', session: { access_token: 'fresh' } });
    });

    it('sends nothing as a stranger meanwhile: a request fails as unsent, and goes out once refreshed', async () => {
        store(teacher());
        // The API is up and only the auth server is down: the anon key would get an empty library.
        server = (url) => (url.includes(REFRESH_PATH) ? json(503, {}) : json(200, []));
        const page = await load();
        await pass(ALL_RETRIES_MS);

        const read = page.supabase.from('documents').select('id').retry(false);
        const { data, error, status } = await read;
        expect({ data, status }).toEqual({ data: null, status: 0 });
        const { classifyFailure } = await import('@/sync/syncEngine');
        const { isTransportFailure } = await import('@/lib/useOnline');
        expect(classifyFailure(error!.message, status).kind).toBe('retry');
        expect(isTransportFailure(new Error(error!.message))).toBe(true);
        const write = await page.supabase.from('annotations').insert({} as never);
        expect(write.status).toBe(0);
        expect(restRequests()).toHaveLength(0);

        server = answering({ ...teacher(nowSec() + 3600), access_token: 'fresh' });
        await goOnline();
        await page.supabase.from('documents').select('id');
        expect(restRequests().map(({ bearer }) => bearer)).toEqual(['Bearer fresh']);
    });

    it('a student stays a student', async () => {
        online = false;
        store(sessionFor('pupil-1', nowSec() - 60, { app_metadata: { user_type: 'student' } }));
        const page = await load();
        await pass(ALL_RETRIES_MS);
        expect(page.userTypeOf(page.state().session)).toBe('student');
    });
});

describe('what still signs out', { timeout: 30_000 }, () => {
    it.each([
        'refresh_token_not_found',
        'refresh_token_already_used',
        'session_expired',
        'user_banned',
        'user_not_found',
    ])('a refresh refused with %s, online', async (code) => {
        store(teacher());
        seedCaches('teacher-1');
        server = refusing(code);
        const page = await load();
        await pass(50);
        expect(page.state()).toMatchObject({ session: null, loading: false });
        expect(cachesOf('teacher-1')).toBeNull();
        expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('a refresh refused once the connection returns', async () => {
        online = false;
        store(teacher());
        seedCaches('teacher-1');
        const page = await load();
        await pass(ALL_RETRIES_MS);
        expect(page.state().session).not.toBeNull();

        server = refusing('refresh_token_not_found');
        await goOnline();
        expect(page.state()).toMatchObject({ session: null, lastEvent: 'SIGNED_OUT' });
        expect(cachesOf('teacher-1')).toBeNull();
    });

    it('SIGNED_OUT from another tab, and another tab clearing the stored session offline', async () => {
        online = false;
        store(teacher());
        seedCaches('teacher-1');
        const page = await load();
        await pass(50);
        act(() => {
            localStorage.removeItem(KEY);
            window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: null }));
        });
        expect(page.state().session).toBeNull();
        expect(cachesOf('teacher-1')).toBeNull();
        // Nor does the retry still running bring it back.
        await pass(ALL_RETRIES_MS);
        expect(page.state().session).toBeNull();

        store(teacher());
        const second = await load();
        await pass(50);
        const other = new BroadcastChannel(KEY);
        other.postMessage({ event: 'SIGNED_OUT', session: null });
        vi.useRealTimers();
        await waitFor(() => expect(second.state()).toMatchObject({ session: null, lastEvent: 'SIGNED_OUT' }));
        other.close();
    });

    it('signing out offline: at once, while the refresh is still being retried, and after a reload', async () => {
        online = false;
        store(teacher());
        seedCaches('teacher-1');
        const page = await load();
        await pass(50);

        await finish(page.signOut());
        expect(page.state().session).toBeNull();
        expect(localStorage.getItem(KEY)).toBeNull();
        expect(readNamedCookie(document.cookie, AUTH_RESTORE_COOKIE)).toBeNull();
        expect(cachesOf('teacher-1')).toBeNull();

        await pass(ALL_RETRIES_MS);
        expect(page.state().session).toBeNull();
        const reloaded = await load();
        await pass(ALL_RETRIES_MS);
        expect(reloaded.renders.every(({ session }) => session === null)).toBe(true);
    });

    it('a sign-out does not reach the next account to sign in on the page', async () => {
        online = false;
        store(teacher());
        const page = await load();
        await pass(50);
        await finish(page.signOut());

        online = true;
        const next = sessionFor('teacher-2', nowSec() + 3600);
        server = (url) => (url.includes('grant_type=password') ? json(200, next) : json(400, { error_code: 'x' }));
        await act(async () => void (await page.signInWithPassword('b@example.test', 'pw', null)));
        await pass(ALL_RETRIES_MS);
        expect(page.state().session?.user.id).toBe('teacher-2');
        expect(page.renders.at(-1)?.session?.user.id).toBe('teacher-2');
    });

    it('another account signing in replaces the kept one and drops its caches', async () => {
        online = false;
        store(teacher());
        seedCaches('teacher-1');
        const page = await load();
        await pass(ALL_RETRIES_MS);
        online = true;
        server = (url) =>
            url.includes('grant_type=password')
                ? json(200, sessionFor('teacher-2', nowSec() + 3600))
                : Promise.reject(new TypeError('Failed to fetch'));
        await act(async () => void (await page.signInWithPassword('b@example.test', 'pw', null)));
        expect(page.state().session?.user.id).toBe('teacher-2');
        expect(cachesOf('teacher-1')).toBeNull();
        await pass(ALL_RETRIES_MS);
        expect(page.state().session?.user.id).toBe('teacher-2');
    });
});

describe('what is left as it was', () => {
    it.each<[string, () => void]>([
        ['a guest', () => store(sessionFor('guest-1', nowSec() - 60, { is_anonymous: true }))],
        [
            'an iOS restore cookie, which names no user',
            () => {
                store(teacher());
                localStorage.removeItem(KEY);
            },
        ],
        [
            '/auth/callback',
            () => {
                store(teacher());
                window.history.replaceState(null, '', '/auth/callback');
            },
        ],
        [
            'two stored accounts',
            () => {
                store(teacher());
                localStorage.setItem('sb-other-auth-token', JSON.stringify(sessionFor('teacher-9', nowSec() - 60)));
            },
        ],
    ])('%s is not kept signed in offline', async (_name, arrange) => {
        online = false;
        arrange();
        const page = await load();
        await pass(ALL_RETRIES_MS);
        expect(page.renders.every(({ session }) => session === null)).toBe(true);
        expect(page.state().loading).toBe(false);
    });

    it('a password-reset link’s session wins over the expired one stored', async () => {
        store(teacher());
        const jwt = [{ alg: 'HS256' }, { sub: 'teacher-2', exp: nowSec() + 3600 }]
            .map((part) => btoa(JSON.stringify(part)).replace(/=+$/, ''))
            .concat('c2ln')
            .join('.');
        window.history.replaceState(
            null,
            '',
            `/update-password#access_token=${jwt}&refresh_token=r2&expires_in=3600&token_type=bearer&type=recovery`,
        );
        server = (url) => (url.includes('/auth/v1/user') ? json(200, sessionFor('teacher-2', 0).user) : noNetwork(url));
        const page = await load();
        await pass(100);
        expect(page.renders.map(({ session }) => session?.user.id)).not.toContain('teacher-1');
        expect(page.state().session?.user.id).toBe('teacher-2');
    });
});

describe('the offline limit', { timeout: 30_000 }, () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const RECORD = 'cleffy:sign-in-confirmed';
    const DOC = 'c0ffee00-0000-4000-8000-00000000000a';
    const passDays = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);
    const loadOffline = async () => {
        online = false;
        server = noNetwork;
        const page = await load();
        await pass(50);
        return page;
    };
    const fresh = (id: string) => ({ ...sessionFor(id, nowSec() + 3600), access_token: `fresh-of-${id}` });
    /** An auth server that refreshes teacher-1, signs teacher-2 in, and takes any write. */
    const allUp: Server = (url) => {
        if (url.includes('/auth/v1/')) {
            return json(200, fresh(url.includes('grant_type=password') ? 'teacher-2' : 'teacher-1'));
        }
        return json(200, []);
    };
    const uploads = () => requests.filter(({ url }) => url.includes('/rest/v1/annotations'));

    beforeEach(() => {
        store(sessionFor('teacher-1', nowSec() + 3600));
        seedCaches('teacher-1');
    });

    it('opens the account after 29 days, and signed out after 31, from the first render', async () => {
        passDays(29);
        const within = await loadOffline();
        expect(within.renders.every(({ session }) => session?.user.id === 'teacher-1')).toBe(true);

        passDays(2);
        const past = await loadOffline();
        await pass(ALL_RETRIES_MS);
        expect(past.renders.every(({ session }) => session === null)).toBe(true);
        expect(past.state().loading).toBe(false);
        // The sign-in itself stays for the server to judge.
        expect(localStorage.getItem(KEY)).toContain('refresh-of-teacher-1');
    });

    it('is signed out at the first failed attempt, not after every retry', async () => {
        passDays(31);
        expect((await loadOffline()).state()).toMatchObject({ session: null, loading: false });
        online = true;
        server = () => json(503, {});
        const page = await load();
        await pass(50);
        expect(page.state()).toMatchObject({ session: null, loading: false });
    });

    it('counts from the last confirmation: a refresh starts it again, a failed one does not', async () => {
        passDays(20);
        await loadOffline();
        await pass(ALL_RETRIES_MS);
        server = allUp;
        await goOnline();
        passDays(20);
        expect((await loadOffline()).state().session?.user.id).toBe('teacher-1');
        await pass(ALL_RETRIES_MS);
        passDays(11);
        expect((await loadOffline()).state().session).toBeNull();
    });

    it.each([
        [29, 'teacher-1'],
        [31, undefined],
    ])('with no record, counts from the token’s expiry: %i days', async (days, expected) => {
        localStorage.setItem(KEY, JSON.stringify(sessionFor('teacher-1', nowSec())));
        localStorage.removeItem(RECORD);
        passDays(days);
        expect((await loadOffline()).state().session?.user.id).toBe(expected);
    });

    it('goes on counting after the clock is set back, though the token then looks live', async () => {
        passDays(20);
        await loadOffline();
        passDays(-20);
        expect((await loadOffline()).state().session?.user.id).toBe('teacher-1');
        passDays(11);
        expect((await loadOffline()).state().session).toBeNull();

        // Back to within the token's own hour: still signed out.
        passDays(-11);
        const page = await loadOffline();
        await pass(ALL_RETRIES_MS);
        expect(page.renders.every(({ session }) => session === null)).toBe(true);
    });

    it.each(['the connection returning', 'opening the app online'])(
        'a wrong future date, corrected, ends with %s',
        async (how) => {
            passDays(400);
            expect((await loadOffline()).state().session).toBeNull();
            passDays(-400);
            const page = await loadOffline();
            expect(page.state().session).toBeNull();

            server = allUp;
            if (how === 'opening the app online') {
                online = true;
                expect((await load()).renders[0]?.session).toBeNull();
                await pass(50);
            } else {
                await pass(ALL_RETRIES_MS);
                await goOnline();
                expect(page.state().session?.access_token).toBe('fresh-of-teacher-1');
            }
            expect((await loadOffline()).state().session?.user.id).toBe('teacher-1');
        },
    );

    it('reconnecting after the limit brings the account back; a refusal ends it', async () => {
        passDays(31);
        const page = await loadOffline();
        await pass(ALL_RETRIES_MS);
        expect(page.state().session).toBeNull();
        server = allUp;
        await goOnline();
        expect(page.state()).toMatchObject({ lastEvent: 'TOKEN_REFRESHED', session: { user: { id: 'teacher-1' } } });

        passDays(31);
        const refused = await loadOffline();
        await pass(ALL_RETRIES_MS);
        server = refusing('refresh_token_not_found');
        await goOnline();
        expect(refused.state().session).toBeNull();
        expect(localStorage.getItem(KEY)).toBeNull();
        expect(localStorage.getItem(RECORD)).toBeNull();
    });

    it('leaves an app that is already open alone, later remounts included', async () => {
        passDays(29);
        const page = await loadOffline();
        await pass(ALL_RETRIES_MS);
        passDays(2);
        await pass(ALL_RETRIES_MS);
        const remounted = renderHook(() => page.useSession());
        await pass(ALL_RETRIES_MS);
        expect(remounted.result.current.session?.user.id).toBe('teacher-1');
        expect(page.state().session?.user.id).toBe('teacher-1');
        remounted.unmount();
        expect((await loadOffline()).state().session).toBeNull();
    });

    it('applies to a student', async () => {
        store(sessionFor('pupil-1', nowSec() - 60, { app_metadata: { user_type: 'student' } }));
        passDays(29);
        const page = await loadOffline();
        expect(page.userTypeOf(page.state().session)).toBe('student');
        passDays(2);
        expect((await loadOffline()).state().session).toBeNull();
    });

    it('counts each account on its own: the next one to sign in starts afresh', async () => {
        passDays(31);
        const page = await loadOffline();
        await pass(ALL_RETRIES_MS);
        online = true;
        server = allUp;
        await act(async () => void (await page.signInWithPassword('b@example.test', 'pw', null)));
        passDays(29);
        expect((await loadOffline()).state().session?.user.id).toBe('teacher-2');
    });

    it('does not touch a guest’s stored session', async () => {
        store(sessionFor('guest-1', nowSec() + 3600, { is_anonymous: true }));
        expect(localStorage.getItem(RECORD)).toBeNull();
        passDays(31);
        await loadOffline();
        expect(createAuthStorage().getItem(KEY)).toBe(localStorage.getItem(KEY));
        expect(localStorage.getItem(RECORD)).toBeNull();
    });

    it('keeps unsynced ink and the cached score, for that account alone, and uploads it on its return', async () => {
        const inkOf = async () => {
            const [{ getDb }, { AnnotationStore }, { startBackgroundDrain }, { createSupabaseAnnotationsApi }] =
                await Promise.all([
                    import('@/sync/db'),
                    import('@/sync/annotationStore'),
                    import('@/sync/backgroundDrain'),
                    import('@/sync/syncEngine'),
                ]);
            return { db: getDb(), AnnotationStore, startBackgroundDrain, createSupabaseAnnotationsApi };
        };
        const drainAs = async (page: Awaited<ReturnType<typeof load>>, userId: string) => {
            const { db, startBackgroundDrain, createSupabaseAnnotationsApi } = await inkOf();
            const api = createSupabaseAnnotationsApi(page.supabase);
            const drain = startBackgroundDrain({ db, api, userId, startDelayMs: 60_000 });
            await finish(drain.poke());
            drain.stop();
        };
        const seesMark = async (userId: string) => {
            const { db, AnnotationStore } = await inkOf();
            const score = new AnnotationStore(db, DOC);
            score.setAuthor(userId);
            await finish(score.load());
            return score.get('mark-1') !== undefined;
        };

        passDays(29);
        await loadOffline();
        const { db, AnnotationStore } = await inkOf();
        const score = new AnnotationStore(db, DOC);
        score.setAuthor('teacher-1');
        await finish(
            score.create({
                id: 'mark-1',
                docId: DOC,
                page: 0,
                kind: 'stroke',
                color: '#111111',
                payload: { pts: [0.1, 0.1, 0.5], w: 0.005 },
                createdBy: null,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
                deletedAt: null,
                seq: 0,
            }),
        );
        await finish(db.pdfCache.put({ docId: DOC, userId: 'teacher-1' } as never));

        passDays(2);
        const past = await loadOffline();
        await pass(ALL_RETRIES_MS);
        expect(past.state().session).toBeNull();
        const kept = async () => {
            const { db } = await inkOf();
            const rows = Promise.all([db.ops.toArray(), db.annotations.count(), db.pdfCache.count()]);
            await finish(rows);
            const [ops, marks, pdfs] = await rows;
            return { owners: ops.map(({ userId }) => userId), marks, pdfs };
        };
        expect(await kept()).toEqual({ owners: ['teacher-1'], marks: 1, pdfs: 1 });

        // Someone else signs in on the device.
        online = true;
        server = allUp;
        await act(async () => void (await past.signInWithPassword('b@example.test', 'pw', null)));
        expect(past.state().session?.user.id).toBe('teacher-2');
        await drainAs(past, 'teacher-2');
        expect(uploads()).toEqual([]);
        expect(await seesMark('teacher-2')).toBe(false);
        expect(await kept()).toEqual({ owners: ['teacher-1'], marks: 1, pdfs: 1 });

        // The first account signs in again.
        server = (url) => (url.includes('/auth/v1/') ? json(200, fresh('teacher-1')) : json(200, []));
        await act(async () => void (await past.signInWithPassword('a@example.test', 'pw', null)));
        expect(await seesMark('teacher-1')).toBe(true);
        await drainAs(past, 'teacher-1');
        expect(uploads().map(({ bearer }) => bearer)).toEqual(['Bearer fresh-of-teacher-1']);
        expect((await kept()).owners).toEqual([]);
    });
});
