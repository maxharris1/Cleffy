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
 * Told each time a refresh attempt gets no answer (no network, or a 5xx). The
 * auth client itself reports it only after ~25 s of retries.
 */
export const onRefreshUnreachable = (listener: () => void): (() => void) => {
    unreachableListeners.add(listener);
    return () => {
        unreachableListeners.delete(listener);
    };
};

const noteUnreachable = (): void => unreachableListeners.forEach((listener) => listener());

const urlOf = (input: RequestInfo | URL): string => (input instanceof Request ? input.url : String(input));

/** The Supabase client's fetch. */
export const createSessionFetch =
    (anonKey: string): typeof fetch =>
    async (input, init) => {
        const url = urlOf(input);
        if (url.includes('/auth/v1/')) {
            if (!url.includes('/token?grant_type=refresh_token')) {
                return fetchNotingRetryAfter(input, init);
            }
            try {
                const response = await fetchNotingRetryAfter(input, init);
                if (response.status >= 500) {
                    noteUnreachable();
                }
                return response;
            } catch (err) {
                noteUnreachable();
                throw err;
            }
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
