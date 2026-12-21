import type { Session } from '@supabase/supabase-js';

import type { AuthNextPath } from '@/features/auth/authRedirect';
import { parseAuthNext } from '@/features/auth/authRedirect';
import { GOOGLE_SIGN_IN_UNAVAILABLE, GOOGLE_SIGN_IN_UNREACHABLE } from '@/features/auth/authErrors';
import { getSupabase, supabaseConfig } from '@/lib/supabase';

/**
 * Where a Google round trip should land, kept for this tab only.
 *
 * redirectTo stays the exact `/auth/callback` already on GoTrue's allow list.
 * A `?next=` on that URL would miss the exact match and GoTrue would quietly
 * send the person to the Site URL instead.
 */
export const GOOGLE_AUTH_NEXT_KEY = 'cleffy:google-auth-next';

/** One count of signup_completed per new Google teacher, including a refresh of the callback. */
const GOOGLE_SIGNUP_COUNTED_PREFIX = 'cleffy:google-signup-counted:';

/** A just-created Google user. Longer than the round trip, short enough that a later sign-in is not a sign-up. */
const FRESH_GOOGLE_SIGNUP_MS = 10 * 60 * 1000;

const CLOCK_SKEW_MS = 60_000;

/**
 * The path takeGoogleAuthNext already handed out in this page load.
 *
 * React runs the callback effect twice in development. The second run would
 * otherwise find the key gone and send a person who asked for /assignments
 * to the library.
 */
let takenNext: AuthNextPath | null = null;

/**
 * The tab's location. A method on an object, not a direct `window.location`
 * call, so a test can replace `assign` — jsdom's Location.assign cannot be
 * redefined.
 */
export const browserLocation = {
    assign(url: string): void {
        window.location.assign(url);
    },
    origin(): string {
        return window.location.origin;
    },
};

export class GoogleSignInError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'GoogleSignInError';
    }
}

/**
 * The address an emailed link was requested for. Only a callback that signs in
 * that address may take the stored next; an older link in the same tab must not.
 */
export const AUTH_NEXT_EMAIL_KEY = 'cleffy:auth-next-email';

const normalizeEmail = (email: string | null | undefined): string => (email ?? '').trim().toLowerCase();

const matchesAuthNextEmail = (forEmail: string | null, sessionEmail?: string | null): boolean => {
    const bound = normalizeEmail(forEmail);
    return !bound || bound === normalizeEmail(sessionEmail);
};

const readStoredAuthNext = (): { raw: string | null; forEmail: string | null } => {
    try {
        return {
            raw: sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY),
            forEmail: sessionStorage.getItem(AUTH_NEXT_EMAIL_KEY),
        };
    } catch {
        return { raw: null, forEmail: null };
    }
};

/** Store where the next callback lands. Pass `forEmail` for an emailed link; a Google round trip passes none. */
export const rememberGoogleAuthNext = (next: AuthNextPath, forEmail?: string): void => {
    takenNext = null;
    try {
        sessionStorage.setItem(GOOGLE_AUTH_NEXT_KEY, next);
        if (forEmail) {
            sessionStorage.setItem(AUTH_NEXT_EMAIL_KEY, normalizeEmail(forEmail));
        } else {
            sessionStorage.removeItem(AUTH_NEXT_EMAIL_KEY);
        }
    } catch {
        // Private mode: the callback falls back to the library, which is also
        // where a password sign-in goes when next is missing.
    }
};

export const clearGoogleAuthNext = (): void => {
    takenNext = null;
    try {
        sessionStorage.removeItem(GOOGLE_AUTH_NEXT_KEY);
        sessionStorage.removeItem(AUTH_NEXT_EMAIL_KEY);
    } catch {
        // Nothing stored, or storage is blocked. Either way there is no next to leak.
    }
};

/**
 * Read and drop the stored next. Repeated calls in one page load return the same path.
 *
 * A next stored for an emailed link belongs to that address. Another account
 * lands on the library and leaves it in place for the link it was stored for.
 */
export const takeGoogleAuthNext = (sessionEmail?: string | null): AuthNextPath => {
    if (takenNext) {
        return takenNext;
    }
    const { raw, forEmail } = readStoredAuthNext();
    if (!matchesAuthNextEmail(forEmail, sessionEmail)) {
        return parseAuthNext(null);
    }
    try {
        sessionStorage.removeItem(GOOGLE_AUTH_NEXT_KEY);
        sessionStorage.removeItem(AUTH_NEXT_EMAIL_KEY);
    } catch {
        // The path was read. Dropping the key is best-effort.
    }
    takenNext = parseAuthNext(raw);
    return takenNext;
};

export type ResolveAuthNext = (sessionEmail?: string | null) => AuthNextPath;

export const detachGoogleAuthNext = (): ResolveAuthNext => {
    const { raw, forEmail } = readStoredAuthNext();
    clearGoogleAuthNext();
    return (sessionEmail) => (matchesAuthNextEmail(forEmail, sessionEmail) ? parseAuthNext(raw) : parseAuthNext(null));
};

/** Test-only. Production calls go through remember / clear / take. */
export const __resetGoogleAuthNextForTests = (): void => {
    takenNext = null;
    try {
        sessionStorage.removeItem(GOOGLE_AUTH_NEXT_KEY);
        sessionStorage.removeItem(AUTH_NEXT_EMAIL_KEY);
    } catch {
        // jsdom always has storage; a blocked one has nothing to remove.
    }
};

/**
 * True when this session is a teacher GoTrue has just created with Google.
 *
 * Email confirmation also lands on /auth/callback with a young created_at.
 * Those accounts have app_metadata.provider "email", which is the same field
 * the age-gate hook reads, so they are not counted again here.
 */
export const isFreshGoogleTeacher = (session: Session | null, nowMs: number): boolean => {
    const user = session?.user;
    if (!user || user.is_anonymous) {
        return false;
    }
    if ((user.app_metadata as { provider?: unknown }).provider !== 'google') {
        return false;
    }
    const created = Date.parse(user.created_at);
    if (!Number.isFinite(created)) {
        return false;
    }
    const age = nowMs - created;
    return age >= -CLOCK_SKEW_MS && age <= FRESH_GOOGLE_SIGNUP_MS;
};

/** True the first time this tab counts this user. */
export const markGoogleSignupCounted = (userId: string): boolean => {
    const key = `${GOOGLE_SIGNUP_COUNTED_PREFIX}${userId}`;
    try {
        if (sessionStorage.getItem(key)) {
            return false;
        }
        sessionStorage.setItem(key, '1');
        return true;
    } catch {
        return true;
    }
};

const googleProviderEnabled = (settings: unknown): boolean => {
    if (!settings || typeof settings !== 'object') {
        return false;
    }
    const external = (settings as { external?: unknown }).external;
    if (!external || typeof external !== 'object') {
        return false;
    }
    return (external as { google?: unknown }).google === true;
};

/**
 * Send the browser to Google, via the app's Supabase auth client.
 *
 * A first success creates the auth user. The age-gate hook already admits a
 * new user whose provider is google (20261202120000), and the teacher-signup
 * alert trigger runs on that insert — the same server path as any new
 * registered teacher. signInWithOAuth has no metadata argument, so age_gate
 * and attribution are not on that insert; the hook is written for that.
 * The callback then opens the same page a password sign-in opens.
 *
 * There is no feature flag. The provider switch is the switch. While GoTrue
 * reports Google off, or the settings call fails, this throws and the page
 * stays put. signInWithOAuth only builds a URL and returns no error for a
 * disabled provider; following that URL is the raw JSON page
 * "Unsupported provider: provider is not enabled".
 */
export const startGoogleSignIn = async (next: AuthNextPath): Promise<void> => {
    const { url, anonKey } = supabaseConfig();
    if (!url || !anonKey) {
        throw new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE);
    }

    let settings: unknown;
    try {
        const response = await fetch(`${url.replace(/\/$/, '')}/auth/v1/settings`, {
            headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
        });
        if (!response.ok) {
            throw new Error('settings');
        }
        settings = await response.json();
    } catch {
        throw new GoogleSignInError(GOOGLE_SIGN_IN_UNREACHABLE);
    }
    if (!googleProviderEnabled(settings)) {
        throw new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE);
    }

    let authorizeUrl: string | null = null;
    try {
        const { data, error } = await getSupabase().auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: `${browserLocation.origin()}/auth/callback`,
                skipBrowserRedirect: true,
                queryParams: { prompt: 'select_account' },
            },
        });
        if (!error && data.url) {
            authorizeUrl = data.url;
        }
    } catch {
        authorizeUrl = null;
    }
    if (!authorizeUrl) {
        throw new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE);
    }

    // No await after this write: a remount would otherwise clear the key
    // before the browser leaves.
    rememberGoogleAuthNext(next);
    try {
        browserLocation.assign(authorizeUrl);
    } catch {
        clearGoogleAuthNext();
        throw new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE);
    }
};
