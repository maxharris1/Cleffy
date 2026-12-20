// @vitest-environment jsdom
import type { Session } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GOOGLE_SIGN_IN_UNAVAILABLE, GOOGLE_SIGN_IN_UNREACHABLE } from '@/features/auth/authErrors';
import {
    GOOGLE_AUTH_NEXT_KEY,
    GoogleSignInError,
    __resetGoogleAuthNextForTests,
    browserLocation,
    isFreshGoogleTeacher,
    markGoogleSignupCounted,
    rememberGoogleAuthNext,
    startGoogleSignIn,
    takeGoogleAuthNext,
} from '@/features/auth/googleSignIn';

const signInWithOAuth = vi.hoisted(() => vi.fn());
const config = vi.hoisted(() => ({ url: 'http://supabase.test', anonKey: 'anon-test-key' }));

vi.mock('@/lib/supabase', () => ({
    supabaseConfig: () => config,
    getSupabase: () => ({ auth: { signInWithOAuth } }),
}));

const authorizeUrl =
    'http://supabase.test/auth/v1/authorize?provider=google&redirect_to=http%3A%2F%2Flocalhost%3A3000%2Fauth%2Fcallback';

const settingsResponse = (google: boolean) =>
    ({
        ok: true,
        json: async () => ({ external: { google, azure: false } }),
    }) as Response;

const teacher = (createdAt: string, provider: string): Session =>
    ({
        user: {
            id: 'teacher-1',
            is_anonymous: false,
            created_at: createdAt,
            app_metadata: { provider },
        },
    }) as Session;

describe('startGoogleSignIn', () => {
    const assign = vi.fn();

    beforeEach(() => {
        config.url = 'http://supabase.test';
        config.anonKey = 'anon-test-key';
        signInWithOAuth.mockReset().mockResolvedValue({
            data: { provider: 'google', url: authorizeUrl },
            error: null,
        });
        assign.mockReset();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(settingsResponse(true)));
        __resetGoogleAuthNextForTests();
        sessionStorage.clear();
        vi.spyOn(browserLocation, 'assign').mockImplementation(assign);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('asks GoTrue for Google and leaves for the authorize URL with the sign-in next path stored', async () => {
        await startGoogleSignIn('/assignments');

        expect(fetch).toHaveBeenCalledWith('http://supabase.test/auth/v1/settings', {
            headers: { apikey: 'anon-test-key', Authorization: 'Bearer anon-test-key' },
        });
        expect(signInWithOAuth).toHaveBeenCalledExactlyOnceWith({
            provider: 'google',
            options: {
                redirectTo: `${window.location.origin}/auth/callback`,
                skipBrowserRedirect: true,
                queryParams: { prompt: 'select_account' },
            },
        });
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBe('/assignments');
        expect(assign).toHaveBeenCalledExactlyOnceWith(authorizeUrl);
    });

    it('stays put when the provider is off, and when settings cannot be read', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(settingsResponse(false));
        await expect(startGoogleSignIn('/library')).rejects.toEqual(new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE));
        expect(signInWithOAuth).not.toHaveBeenCalled();
        expect(assign).not.toHaveBeenCalled();
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();

        vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
        await expect(startGoogleSignIn('/library')).rejects.toEqual(new GoogleSignInError(GOOGLE_SIGN_IN_UNREACHABLE));
        expect(signInWithOAuth).not.toHaveBeenCalled();
    });

    it('stays put when Supabase is not configured or the authorize URL does not come back', async () => {
        config.url = '';
        config.anonKey = '';
        await expect(startGoogleSignIn('/library')).rejects.toEqual(new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE));
        expect(fetch).not.toHaveBeenCalled();

        config.url = 'http://supabase.test/';
        config.anonKey = 'anon-test-key';
        signInWithOAuth.mockResolvedValueOnce({ data: { provider: 'google', url: null }, error: { message: 'boom' } });
        await expect(startGoogleSignIn('/library')).rejects.toEqual(new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE));
        expect(fetch).toHaveBeenCalledWith('http://supabase.test/auth/v1/settings', expect.any(Object));
        expect(assign).not.toHaveBeenCalled();
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();
    });
});

describe('Google return path', () => {
    beforeEach(() => {
        __resetGoogleAuthNextForTests();
        sessionStorage.clear();
    });

    it('returns the stored path once, and only a path a password sign-in would open', () => {
        rememberGoogleAuthNext('/assignments');
        expect(takeGoogleAuthNext()).toBe('/assignments');
        expect(takeGoogleAuthNext()).toBe('/assignments');
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();

        __resetGoogleAuthNextForTests();
        sessionStorage.setItem(GOOGLE_AUTH_NEXT_KEY, 'https://evil.example');
        expect(takeGoogleAuthNext()).toBe('/library');
    });
});

describe('isFreshGoogleTeacher', () => {
    const now = Date.parse('2026-12-13T20:00:00.000Z');

    it('counts a Google teacher created during this round trip, and not a returning or email account', () => {
        expect(isFreshGoogleTeacher(teacher('2026-12-13T19:55:00.000Z', 'google'), now)).toBe(true);
        expect(isFreshGoogleTeacher(teacher('2020-01-01T00:00:00.000Z', 'google'), now)).toBe(false);
        expect(isFreshGoogleTeacher(teacher('2026-12-13T19:59:00.000Z', 'email'), now)).toBe(false);
        expect(isFreshGoogleTeacher(null, now)).toBe(false);
        expect(markGoogleSignupCounted('teacher-1')).toBe(true);
        expect(markGoogleSignupCounted('teacher-1')).toBe(false);
    });
});
