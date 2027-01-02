// @vitest-environment jsdom
import type { Session } from '@supabase/supabase-js';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_RESTORE_COOKIE, createAuthStorage, readNamedCookie } from '@/features/auth/authStorage';
import type { SessionState } from '@/features/auth/session';
import { hotEntitlementsKey } from '@/features/library/libraryHotCache';

/**
 * A refresh the auth server accepts and does not answer, while the browser
 * says it is online. As in session.offline.test.tsx, these run the app's own
 * client over jsdom storage and fake only the network, here with an auth
 * server that replaces refresh tokens as GoTrue does.
 */

const KEY = 'sb-127-auth-token';
const ANON = 'anon-key-for-tests';
const REFRESH_PATH = '/auth/v1/token?grant_type=refresh_token';

const nowSec = () => Math.floor(Date.now() / 1000);

const sessionFor = (id: string, expiresAt: number): Session => ({
    access_token: `token-of-${id}`,
    refresh_token: `refresh-of-${id}`,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expiresAt,
    user: { id, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: 'x' },
});
const teacher = (expiresAt = nowSec() - 60) => sessionFor('teacher-1', expiresAt);

const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Server = (url: string, init?: RequestInit) => Response | Promise<Response>;
/** Never answered; like the browser's fetch, it does end when cancelled. */
const unanswered = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
    });
const hanging: Server = (url, init) => (url.includes(REFRESH_PATH) ? unanswered(init) : json(200, []));

/**
 * GoTrue v2.200.0's rule for a refresh token (internal/tokens/service.go): the
 * newest one is replaced; the one just before it gets the newest again, with
 * no time limit; an older one is refused 10 s after it was replaced.
 */
const goTrue = (first: Session) => {
    const chain = [{ token: first.refresh_token, replacedAt: 0 }];
    const refresh = (init?: RequestInit): Response => {
        const { refresh_token: sent } = JSON.parse(String(init?.body)) as { refresh_token: string };
        const behind = chain.length - 1 - chain.findIndex(({ token }) => token === sent);
        if (behind > 1 && Date.now() > (chain.at(-1 - behind)?.replacedAt ?? 0) + 10_000) {
            return json(400, { error_code: 'refresh_token_already_used', msg: 'Already Used' });
        }
        if (behind === 0) {
            chain[chain.length - 1]!.replacedAt = Date.now();
            chain.push({ token: `${first.refresh_token}-${chain.length}`, replacedAt: 0 });
        }
        const newest = chain.at(-1)!.token;
        return json(200, {
            ...first,
            access_token: `for-${newest}`,
            refresh_token: newest,
            expires_at: nowSec() + 3600,
        });
    };
    return { chain, refresh };
};

let server: Server = hanging;
let refreshes = 0;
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
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        refreshes += url.includes(REFRESH_PATH) ? 1 : 0;
        return server(url, init);
    });
    server = hanging;
    refreshes = 0;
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

const renewed = { loading: false, session: { refresh_token: 'refresh-of-teacher-1-1' } };
const signedIn = { loading: false, session: { user: { id: 'teacher-1' } } };

describe('a refresh that is never answered', { timeout: 30_000 }, () => {
    it('on start: the stored account after 4 s, without cancelling, and still so after every retry', async () => {
        store(teacher());
        const page = await load();
        await pass(3_900);
        expect(page.state().loading).toBe(true);
        await pass(200);
        expect(page.state()).toMatchObject(signedIn);
        expect(refreshes).toBe(1);

        await pass(120_000);
        expect(page.state()).toMatchObject(signedIn);
        expect(localStorage.getItem(KEY)).not.toBeNull();
    });

    it('with a page open as its token expires: stays signed in, and other auth calls get through', async () => {
        store(teacher(nowSec() + 130));
        const page = await load();
        await pass(50);
        expect(page.state()).toMatchObject(signedIn);
        await pass(140_000);
        expect(refreshes).toBeGreaterThan(0);
        expect(page.state()).toMatchObject(signedIn);

        let answered = false;
        void page.supabase.auth.getSession().then(() => (answered = true));
        await pass(60_000);
        expect(answered).toBe(true);
        expect(page.renders.every(({ session }) => session?.user.id === 'teacher-1')).toBe(true);
    });

    it('then a healthy server: refreshed by the retry at 25 s, or else once the cooldown is over', async () => {
        const auth = goTrue(teacher());
        const healthy: Server = (url, init) => (url.includes(REFRESH_PATH) ? auth.refresh(init) : json(200, []));
        store(teacher());
        const page = await load();
        await pass(10_000);
        server = healthy;
        await pass(15_500);
        expect(page.state()).toMatchObject(renewed);
        expect(refreshes).toBe(2);

        server = hanging;
        store(teacher());
        const second = await load();
        await pass(55_000);
        server = healthy;
        await pass(95_000);
        expect(second.state()).toMatchObject(renewed);
    });

    it('signing out meanwhile: signed out within 10 s and for good, even if the refresh then lands', async () => {
        store(teacher());
        seedCaches('teacher-1');
        let land = (_response: Response) => {};
        server = (url) =>
            url.includes(REFRESH_PATH) ? new Promise<Response>((resolve) => (land = resolve)) : json(200, []);
        const page = await load();
        await pass(4_100);
        await finish(page.signOut());
        expect(page.state().session).toBeNull();
        expect(cachesOf('teacher-1')).toBeNull();

        land(json(200, { ...teacher(nowSec() + 3600), refresh_token: 'next' }));
        await pass(120_000);
        expect(page.state().session).toBeNull();
        expect(localStorage.getItem(KEY)).toBeNull();
        expect(readNamedCookie(document.cookie, AUTH_RESTORE_COOKIE)).toBeNull();
    });
});

describe('a refresh answered late', { timeout: 30_000 }, () => {
    const answeringAfter =
        (ms: number, answer: (init?: RequestInit) => Response): Server =>
        (url, init) =>
            url.includes(REFRESH_PATH)
                ? new Promise((resolve) => setTimeout(() => resolve(answer(init)), ms))
                : json(200, []);

    it('with a session: taken, from one request', async () => {
        store(teacher());
        server = answeringAfter(20_000, goTrue(teacher()).refresh);
        const page = await load();
        await pass(4_100);
        expect(page.state()).toMatchObject(signedIn);
        await pass(16_000);
        expect(page.state()).toMatchObject({ session: { refresh_token: 'refresh-of-teacher-1-1' } });
        expect(refreshes).toBe(1);
    });

    it('with a refusal: signed out, caches dropped', async () => {
        store(teacher());
        seedCaches('teacher-1');
        server = answeringAfter(10_000, () => json(400, { error_code: 'refresh_token_not_found', msg: 'x' }));
        const page = await load();
        await pass(4_100);
        expect(page.state()).toMatchObject(signedIn);
        await pass(6_000);
        expect(page.state()).toMatchObject({ session: null, loading: false });
        expect(cachesOf('teacher-1')).toBeNull();
        expect(localStorage.getItem(KEY)).toBeNull();
    });
});

/** The server goes on with a request the page has cancelled, so it may replace the token at any point. */
describe('a cancelled refresh the server carried out', { timeout: 30_000 }, () => {
    it.each([
        ['at once, long before it was cancelled', 0],
        ['just before it was cancelled', 24_900],
        ['after the retry', 40_000],
        ['minutes after the retry', 300_000],
    ])('%s: the retry signs in and nothing signs out', async (_name, rotatesAfterMs) => {
        const auth = goTrue(teacher());
        store(teacher());
        server = (url, init) => {
            if (!url.includes(REFRESH_PATH)) {
                return json(200, []);
            }
            if (refreshes > 1) {
                return auth.refresh(init);
            }
            setTimeout(() => auth.refresh(init), rotatesAfterMs);
            return unanswered(init);
        };
        const page = await load();
        await pass(26_000);
        expect(page.state()).toMatchObject(renewed);
        await pass(330_000);
        expect(page.state()).toMatchObject(signedIn);
        // Both requests ended on the same new token, so the next refresh works too.
        expect(auth.chain).toHaveLength(2);
        const { data } = await page.supabase.auth.refreshSession();
        expect(data.session?.refresh_token).toBe('refresh-of-teacher-1-2');
    });

    it('and still holding the session when the retry comes (409): not a sign-out', async () => {
        const auth = goTrue(teacher());
        store(teacher());
        server = (url, init) => {
            if (!url.includes(REFRESH_PATH)) {
                return json(200, []);
            }
            return refreshes === 1
                ? unanswered(init)
                : refreshes === 2
                  ? json(409, { code: 'conflict', msg: 'Too many concurrent token refresh requests' })
                  : auth.refresh(init);
        };
        const page = await load();
        await pass(26_500);
        expect(refreshes).toBe(3);
        expect(page.state()).toMatchObject(renewed);
    });
});
