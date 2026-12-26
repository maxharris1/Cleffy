import type { Session } from '@supabase/supabase-js';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';
import { GOOGLE_SIGN_IN_CANCELLED, GOOGLE_SIGN_IN_UNAVAILABLE } from '@/features/auth/authErrors';
import {
    AUTH_NEXT_EMAIL_KEY,
    GOOGLE_AUTH_NEXT_KEY,
    __resetGoogleAuthNextForTests,
    rememberGoogleAuthNext,
} from '@/features/auth/googleSignIn';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';

const track = vi.hoisted(() => vi.fn());
const sessionState = vi.hoisted(() => ({
    current: { session: null, loading: true, lastEvent: null } as SessionState,
}));

vi.mock('@/lib/webEvents', () => ({
    track: (...args: unknown[]) => track(...args),
}));

vi.mock('@/features/auth/session', async (importOriginal) => {
    const actual = await importOriginal<typeof sessionModule>();
    return {
        ...actual,
        useSession: () => sessionState.current,
    };
});

const teacher = (createdAt: string, provider: string, email?: string): Session =>
    ({
        user: {
            id: 'teacher-1',
            is_anonymous: false,
            created_at: createdAt,
            email,
            app_metadata: { provider },
        },
    }) as Session;

const anonymousSession = (): Session =>
    ({
        user: {
            id: 'anon-1',
            is_anonymous: true,
            created_at: '2026-01-01T00:00:00.000Z',
            app_metadata: {},
        },
    }) as Session;

const callbackRoutes = () => (
    <MemoryRouter initialEntries={['/auth/callback']}>
        <Routes>
            <Route path="/auth/callback" element={<AuthCallbackPage />} />
            <Route path="/library" element={<p>library</p>} />
            <Route path="/assignments" element={<p>assignments</p>} />
            <Route path="/gift" element={<p>gift</p>} />
            <Route path="/login" element={<p>login</p>} />
        </Routes>
    </MemoryRouter>
);

const renderCallback = () => render(callbackRoutes());

describe('AuthCallbackPage', () => {
    beforeEach(() => {
        track.mockReset();
        __resetGoogleAuthNextForTests();
        sessionStorage.clear();
        sessionState.current = { session: null, loading: true, lastEvent: null };
        window.history.replaceState(null, '', '/auth/callback');
    });

    it('sends a returning Google teacher where a password sign-in would land', async () => {
        rememberGoogleAuthNext('/assignments');
        window.history.replaceState(null, '', '/auth/callback?code=pkce-code');
        sessionState.current = {
            session: teacher('2020-01-01T00:00:00.000Z', 'google'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        expect(await screen.findByText('assignments')).toBeInTheDocument();
        expect(track).not.toHaveBeenCalled();
    });

    it('counts a first Google sign-up once and opens the library', async () => {
        window.history.replaceState(null, '', '/auth/callback?code=pkce-code');
        sessionState.current = {
            session: teacher(new Date().toISOString(), 'google'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        expect(await screen.findByText('library')).toBeInTheDocument();
        expect(track).toHaveBeenCalledExactlyOnceWith('signup_completed', '/library');
    });

    it('does not count an email confirmation that lands on the same callback', async () => {
        window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
        sessionState.current = {
            session: teacher(new Date().toISOString(), 'email'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        expect(await screen.findByText('library')).toBeInTheDocument();
        expect(track).not.toHaveBeenCalled();
    });

    it('opens the library for an email link when nothing stored a path', async () => {
        window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def&type=magiclink');
        sessionState.current = {
            session: teacher(new Date().toISOString(), 'email'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        expect(await screen.findByText('library')).toBeInTheDocument();
    });

    it('ignores a stale session until the token exchange signs in', () => {
        window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def');
        sessionState.current = {
            session: teacher('2020-01-01T00:00:00.000Z', 'email'),
            loading: false,
            lastEvent: 'INITIAL_SESSION',
        };
        renderCallback();
        expect(screen.getByRole('heading', { name: 'Signing you in…' })).toBeInTheDocument();
        expect(screen.queryByText('library')).not.toBeInTheDocument();
    });

    it('explains a cancelled Google sign-in and drops the stored next path', async () => {
        rememberGoogleAuthNext('/assignments');
        window.history.replaceState(
            null,
            '',
            '/auth/callback?error=access_denied&error_code=access_denied&error_description=User+canceled+the+authentication',
        );
        renderCallback();
        expect(screen.getByRole('heading', { name: 'Sign-in failed' })).toBeInTheDocument();
        expect(screen.getByText(GOOGLE_SIGN_IN_CANCELLED)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');
        await waitFor(() => expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull());
    });

    it('keeps an expired email link on the link copy, not the Google cancel copy, and drops the stored next path', async () => {
        rememberGoogleAuthNext('/gift');
        window.history.replaceState(
            null,
            '',
            '/auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
        );
        renderCallback();
        expect(screen.getByText('This link has expired. Request a new one.')).toBeInTheDocument();
        expect(screen.queryByText(GOOGLE_SIGN_IN_CANCELLED)).not.toBeInTheDocument();
        await waitFor(() => expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull());
    });

    it('explains a provider that is not enabled when the refusal comes back as a redirect', () => {
        window.history.replaceState(
            null,
            '',
            '/auth/callback?error=server_error&error_description=Unsupported+provider:+provider+is+not+enabled',
        );
        renderCallback();
        expect(screen.getByText(GOOGLE_SIGN_IN_UNAVAILABLE)).toBeInTheDocument();
    });

    describe('late sign-in', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('ordinary email at 7,990 ms opens the library', () => {
            window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def&type=magiclink');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(7_990);
            });
            expect(screen.getByRole('heading', { name: 'Signing you in…' })).toBeInTheDocument();

            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'teacher@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByText('library')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(15_000);
            });
            expect(screen.getByText('library')).toBeInTheDocument();
        });

        it('ordinary email at 8,100 ms leaves the recovery screen for the library', () => {
            window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def&type=magiclink');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');

            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'teacher@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByText('library')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(15_000);
            });
            expect(screen.getByText('library')).toBeInTheDocument();
            expect(screen.queryByRole('heading', { name: 'Signing you in…' })).not.toBeInTheDocument();
        });

        it('gift recipient at 7,990 ms opens /gift', () => {
            rememberGoogleAuthNext('/gift', 'recipient@cleffy.test');
            window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(7_990);
            });

            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'Recipient@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByText('gift')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(15_000);
            });
            expect(screen.getByText('gift')).toBeInTheDocument();
        });

        it('gift recipient at 8,100 ms still opens /gift', () => {
            rememberGoogleAuthNext('/gift', 'recipient@cleffy.test');
            window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();
            expect(sessionStorage.getItem(AUTH_NEXT_EMAIL_KEY)).toBeNull();

            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'Recipient@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByText('gift')).toBeInTheDocument();
            act(() => {
                vi.advanceTimersByTime(15_000);
            });
            expect(screen.getByText('gift')).toBeInTheDocument();
            expect(screen.queryByRole('heading', { name: 'Signing you in…' })).not.toBeInTheDocument();
        });

        it('timeout without success keeps the recovery link and drops the stored next', () => {
            rememberGoogleAuthNext('/gift', 'recipient@cleffy.test');
            window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
            renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            act(() => {
                vi.advanceTimersByTime(15_000);
            });

            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(screen.getByRole('link', { name: 'Back to log in' })).toHaveAttribute('href', '/login');
            expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();
            expect(sessionStorage.getItem(AUTH_NEXT_EMAIL_KEY)).toBeNull();
        });

        it('late anonymous SIGNED_IN does not navigate', () => {
            window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            sessionState.current = {
                session: anonymousSession(),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(screen.queryByText('library')).not.toBeInTheDocument();
        });

        it('late stale INITIAL_SESSION does not count', () => {
            window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            sessionState.current = {
                session: teacher('2020-01-01T00:00:00.000Z', 'email', 'stale@cleffy.test'),
                loading: false,
                lastEvent: 'INITIAL_SESSION',
            };
            rerender(callbackRoutes());

            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(screen.queryByText('library')).not.toBeInTheDocument();
        });

        it('late PASSWORD_RECOVERY on a recovery link does not navigate', () => {
            window.history.replaceState(null, '', '/auth/callback#access_token=abc&refresh_token=def&type=recovery');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            sessionState.current = {
                session: teacher('2020-01-01T00:00:00.000Z', 'email', 'user@cleffy.test'),
                loading: false,
                lastEvent: 'PASSWORD_RECOVERY',
            };
            rerender(callbackRoutes());

            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            expect(screen.queryByText('library')).not.toBeInTheDocument();
        });

        it('late success for a different account lands on the library, not the gift', () => {
            rememberGoogleAuthNext('/gift', 'recipient@cleffy.test');
            window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'other@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(screen.getByText('library')).toBeInTheDocument();
            expect(screen.queryByText('gift')).not.toBeInTheDocument();
        });

        it('remount after the timeout never resumes the stale next', () => {
            rememberGoogleAuthNext('/gift', 'recipient@cleffy.test');
            window.history.replaceState(null, '', '/auth/callback?code=email-code&type=signup');
            const first = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            expect(screen.getByRole('heading', { name: "Sign-in didn't complete" })).toBeInTheDocument();
            first.unmount();

            sessionState.current = {
                session: teacher('2026-01-01T00:00:00.000Z', 'email', 'recipient@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            renderCallback();

            expect(screen.getByText('library')).toBeInTheDocument();
            expect(screen.queryByText('gift')).not.toBeInTheDocument();
        });

        it('late first Google sign-up counts once', () => {
            vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'));
            window.history.replaceState(null, '', '/auth/callback?code=pkce-code');
            const { rerender } = renderCallback();

            act(() => {
                vi.advanceTimersByTime(8_100);
            });
            sessionState.current = {
                session: teacher(new Date().toISOString(), 'google', 'new@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());
            expect(screen.getByText('library')).toBeInTheDocument();

            sessionState.current = {
                session: teacher(new Date().toISOString(), 'google', 'new@cleffy.test'),
                loading: false,
                lastEvent: 'SIGNED_IN',
            };
            rerender(callbackRoutes());

            expect(track).toHaveBeenCalledExactlyOnceWith('signup_completed', '/library');
            expect(screen.getByText('library')).toBeInTheDocument();
        });
    });
});
