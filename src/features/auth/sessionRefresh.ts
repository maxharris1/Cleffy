import type { SupabaseClient } from '@supabase/supabase-js';

import { readStoredAccount } from '@/features/auth/authStorage';
import { fetchNotingRetryAfter } from '@/lib/retryAfter';

/**
 * What the app does while a stored sign-in cannot be refreshed because the
 * network or the auth server is out of reach.
 *
 * The auth client keeps such a session in storage and retries, but until a
 * retry lands it answers getSession() with none, and supabase-js then sends
 * every request under the anon key. useSession keeps the account signed in
 * meanwhile (session.ts), so those requests must not leave: row-level security
 * would answer a stranger "no such score" or an empty library, and the viewer
 * and the sync engine would take that as the server's word about the account.
 */

const unreachableListeners = new Set<() => void>();

/**
 * Told each time a refresh attempt gets no answer: no network, a 5xx, or
 * nothing within REFRESH_SLOW_MS. The auth client itself reports a failure only
 * after ~25 s of retries, and a request that is never answered not at all.
 */
export const onRefreshUnreachable = (listener: () => void): (() => void) => {
    unreachableListeners.add(listener);
    return () => {
        unreachableListeners.delete(listener);
    };
};

const noteUnreachable = (): void => unreachableListeners.forEach((listener) => listener());

const urlOf = (input: RequestInfo | URL): string => (input instanceof Request ? input.url : String(input));

/** A refresh unanswered for this long counts as unreachable. It is not cancelled: it may still land. */
const REFRESH_SLOW_MS = 4_000;
/**
 * A refresh unanswered for this long is cancelled, because the auth client puts
 * every other auth call behind it and sets no limit of its own. It retries with
 * the same refresh token, which the server may already have replaced: GoTrue
 * then hands out the replacement again, however late, for as long as that is
 * the session's newest token. Above GoTrue's own 10 s limit on a request, so a
 * slow answer is not cut short; under the 30 s in which the auth client
 * retries at once, past which it waits out its 60 s cooldown first.
 */
const REFRESH_LIMIT_MS = 25_000;

/**
 * Answers that judge the request and not the refresh token: 409 while another
 * request holds the session (the cancelled one may), 429 past the rate limit a
 * school shares. The auth client would sign an expired session out on either.
 */
const isNoVerdict = (status: number): boolean => status === 409 || status === 429;

/** One refresh request, headers and body both within REFRESH_LIMIT_MS. */
const fetchRefresh: typeof fetch = async (input, init) => {
    const caller = init?.signal ?? (input instanceof Request ? input.signal : null);
    const cancel = new AbortController();
    const cancelForCaller = (): void => cancel.abort(caller?.reason);
    if (caller?.aborted) {
        cancelForCaller();
    }
    caller?.addEventListener('abort', cancelForCaller);
    const slow = setTimeout(noteUnreachable, REFRESH_SLOW_MS);
    const limit = setTimeout(
        () => cancel.abort(new DOMException('The auth server did not answer in time', 'TimeoutError')),
        REFRESH_LIMIT_MS,
    );
    try {
        const response = await fetchNotingRetryAfter(input, { ...init, signal: cancel.signal });
        // Read here, where the limit still applies: the body can stall too.
        const body = await response.text();
        if (isNoVerdict(response.status)) {
            throw new TypeError(`Failed to fetch: the auth server put the refresh off (${response.status})`);
        }
        if (response.status >= 500) {
            noteUnreachable();
        }
        return new Response(body || null, response);
    } catch (err) {
        if (!caller?.aborted) {
            noteUnreachable();
        }
        throw err;
    } finally {
        clearTimeout(slow);
        clearTimeout(limit);
        caller?.removeEventListener('abort', cancelForCaller);
    }
};

/** The Supabase client's fetch. */
export const createSessionFetch =
    (anonKey: string): typeof fetch =>
    async (input, init) => {
        const url = urlOf(input);
        if (url.includes('/auth/v1/')) {
            return url.includes('/token?grant_type=refresh_token')
                ? fetchRefresh(input, init)
                : fetchNotingRetryAfter(input, init);
        }
        const bearer = new Headers(init?.headers).get('authorization');
        if ((bearer === null || bearer === `Bearer ${anonKey}`) && readStoredAccount()) {
            // Worded as a request that never left, which is what it is: callers
            // keep their cached copy or queued change and try again.
            throw new TypeError('Failed to fetch: this sign-in could not be refreshed yet');
        }
        return fetchNotingRetryAfter(input, init);
    };

/**
 * Refresh as soon as the connection returns. After a failed refresh the auth
 * client hands out that failure for 60 s without asking again, and has no
 * public way to forget it. Registered with the client, so ahead of every
 * page's own 'online' reload: those then wait on this refresh.
 */
export const refreshOnReconnect = (client: Pick<SupabaseClient, 'auth'>): void => {
    if (typeof window === 'undefined') {
        return;
    }
    window.addEventListener('online', () => {
        if (!readStoredAccount()) {
            return;
        }
        (client.auth as unknown as { lastRefreshFailure: unknown }).lastRefreshFailure = null;
        void client.auth.getSession().catch(() => undefined);
    });
};
