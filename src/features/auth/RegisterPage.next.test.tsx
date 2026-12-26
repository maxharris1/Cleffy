import type { Session } from '@supabase/supabase-js';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';
import { GOOGLE_AUTH_NEXT_KEY, __resetGoogleAuthNextForTests } from '@/features/auth/googleSignIn';
import { LoginPage } from '@/features/auth/LoginPage';
import { RegisterPage } from '@/features/auth/RegisterPage';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';
import { GiftPage } from '@/features/billing/GiftPage';
import type { GiftAcceptResult, GiftPreview } from '@/features/billing/giftApi';
import { pendingGiftToken } from '@/features/billing/giftPending';

const store = vi.hoisted(() => {
    let state: { session: unknown; loading: boolean; lastEvent: string | null } = {
        session: null,
        loading: false,
        lastEvent: null,
    };
    const listeners = new Set<() => void>();
    return {
        get: () => state,
        set: (next: typeof state) => {
            state = next;
            listeners.forEach((listener) => listener());
        },
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
});

const requestEmailSignUpCode = vi.hoisted(() => vi.fn());
const verifyEmailSignUpCode = vi.hoisted(() => vi.fn());
const signUpWithPassword = vi.hoisted(() => vi.fn());
const previewGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftPreview>>());
const acceptGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftAcceptResult>>());
const toastSuccess = vi.hoisted(() => vi.fn());
const track = vi.hoisted(() => vi.fn());
const billingCalls = vi.hoisted(() => vi.fn());

vi.mock('@/features/billing/giftApi', () => ({
    previewGift: (token: string) => previewGift(token),
    acceptGift: (token: string) => acceptGift(token),
    GIFT_CREATE_ERROR: 'Could not create your account. Try again in a moment.',
}));

vi.mock('@/features/billing/billingApi', () => ({
    callEdgeFunction: () => billingCalls('callEdgeFunction'),
    createCheckoutSession: () => billingCalls('createCheckoutSession'),
    createPortalSession: () => billingCalls('createPortalSession'),
    redirectTo: () => billingCalls('redirectTo'),
}));

vi.mock('@/features/billing/entitlementsService', () => ({
    clearCachedEntitlements: async () => undefined,
}));

vi.mock('@/ui/toast', () => ({
    toast: { success: (message: string) => toastSuccess(message) },
}));

vi.mock('@/lib/webEvents', () => ({
    track: (...args: unknown[]) => track(...args),
}));

vi.mock('@/lib/supabase', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isSupabaseConfigured: () => true,
}));

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => {
        const [state, setState] = useState(store.get);
        useEffect(() => store.subscribe(() => setState(store.get())), []);
        return state as SessionState;
    },
    requestEmailSignUpCode: (...args: unknown[]) => requestEmailSignUpCode(...args),
    verifyEmailSignUpCode: (...args: unknown[]) => verifyEmailSignUpCode(...args),
    signUpWithPassword: (...args: unknown[]) => signUpWithPassword(...args),
}));

const sessionOf = (userType?: string, email = 'qa-new@cleffy.test'): Session =>
    ({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        token_type: 'bearer',
        user: {
            id: 'user-1',
            email,
            is_anonymous: false,
            app_metadata: userType ? { user_type: userType } : {},
            user_metadata: {},
        },
    }) as unknown as Session;

const signedIn = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.set({ session: sessionOf(), loading: false, lastEvent: 'SIGNED_IN' });
};

const Where = () => <p data-testid="where">{useLocation().pathname}</p>;

const renderAt = (url: string) => {
    window.history.replaceState(null, '', url);
    return render(
        <BrowserRouter>
            <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="*" element={<Where />} />
            </Routes>
        </BrowserRouter>,
    );
};

const settle = async (call: ReturnType<typeof vi.fn>) => {
    await waitFor(() => expect(call).toHaveBeenCalledOnce());
    await call.mock.results[0]?.value;
    await new Promise((resolve) => setTimeout(resolve, 20));
};

const requestCode = async () => {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'qa-new@cleffy.test');
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    return user;
};

beforeEach(() => {
    store.set({ session: null, loading: false, lastEvent: null });
    requestEmailSignUpCode.mockReset();
    verifyEmailSignUpCode.mockReset();
    signUpWithPassword.mockReset();
    previewGift.mockReset();
    acceptGift.mockReset();
    toastSuccess.mockReset();
    track.mockReset();
    billingCalls.mockReset();
    __resetGoogleAuthNextForTests();
    sessionStorage.clear();
});

afterEach(() => {
    cleanup();
});

describe('RegisterPage next with a reactive session', () => {
    it('carries next from Log in to Create one and lands a code sign-up on /gift', async () => {
        requestEmailSignUpCode.mockImplementation(async () => {
            await signedIn();
            return { sessionReady: true };
        });
        renderAt('/login?next=%2Fgift');
        const createOne = screen.getByRole('link', { name: 'Create one' });
        expect(createOne).toHaveAttribute('href', '/register?next=%2Fgift');

        await userEvent.click(createOne);
        expect(window.location.search).toBe('?next=%2Fgift');
        await requestCode();
        await settle(requestEmailSignUpCode);
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
        expect(window.location.pathname).toBe('/gift');
    });

    it('lands on /gift after the emailed code is verified', async () => {
        requestEmailSignUpCode.mockResolvedValue({ sessionReady: false });
        verifyEmailSignUpCode.mockImplementation(signedIn);
        renderAt('/register?next=%2Fgift');
        const user = await requestCode();
        await user.type(await screen.findByLabelText('Code'), '123456');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        await settle(verifyEmailSignUpCode);
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();
    });

    it('lands a password sign-up on /gift', async () => {
        signUpWithPassword.mockImplementation(async () => {
            await signedIn();
            return { needsEmailConfirmation: false, userId: 'user-1' };
        });
        renderAt('/register?next=%2Fgift');
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
        await user.type(screen.getByLabelText('Email'), 'qa-new@cleffy.test');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test1');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        await settle(signUpWithPassword);
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
    });

    it('keeps next on the Log in links', async () => {
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true, userId: null });
        renderAt('/register?next=%2Fgift');
        expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute('href', '/login?next=%2Fgift');

        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
        await user.type(screen.getByLabelText('Email'), 'qa-new@cleffy.test');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test1');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(await screen.findByRole('link', { name: 'log in' })).toHaveAttribute('href', '/login?next=%2Fgift');
    });

    it('sends an already signed-in visitor to next', async () => {
        store.set({ session: sessionOf(), loading: false, lastEvent: 'INITIAL_SESSION' });
        renderAt('/register?next=%2Fgift');
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
    });

    it('still sends a sign-up with no next to /library, linked to plain /register and /login', async () => {
        requestEmailSignUpCode.mockImplementation(async () => {
            await signedIn();
            return { sessionReady: true };
        });
        renderAt('/login');
        expect(screen.getByRole('link', { name: 'Create one' })).toHaveAttribute('href', '/register');
        await userEvent.click(screen.getByRole('link', { name: 'Create one' }));
        expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute('href', '/login');
        await requestCode();
        await settle(requestEmailSignUpCode);
        expect(await screen.findByTestId('where')).toHaveTextContent('/library');
    });
});

const TOKEN = 'not-a-real-invite';
const BOUND_EMAIL = 'qa-gift-invite@cleffy.test';
const ACCEPTED: GiftAcceptResult = {
    kind: 'ok',
    tier: 'teacher',
    startsAt: '2026-12-17T00:00:00Z',
    endsAt: '2027-06-15T00:00:00Z',
    waiting: false,
};

const renderApp = (url: string) => {
    window.history.replaceState(null, '', url);
    return render(
        <BrowserRouter>
            <Routes>
                <Route path="/gift" element={<GiftPage />} />
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/auth/callback" element={<AuthCallbackPage />} />
                <Route path="*" element={<Where />} />
            </Routes>
        </BrowserRouter>,
    );
};

const startFromGift = async () => {
    renderApp(`/gift#${TOKEN}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: 'Sign in' }));
    await user.click(await screen.findByRole('link', { name: 'Create one' }));
    expect(window.location.pathname + window.location.search).toBe('/register?next=%2Fgift');
    expect(pendingGiftToken()).toBe(TOKEN);
    return user;
};

const requestCodeAs = async (email: string) => {
    requestEmailSignUpCode.mockResolvedValue({ sessionReady: false });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), email);
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
    expect(await screen.findByLabelText('Code')).toBeVisible();
};

const followEmailLink = async (type: 'magiclink' | 'signup', email: string) => {
    cleanup();
    renderApp(`/auth/callback#access_token=a&refresh_token=b&expires_in=3600&token_type=bearer&type=${type}`);
    expect(screen.getByRole('heading', { name: 'Signing you in…' })).toBeVisible();
    await act(async () => {
        store.set({ session: sessionOf(undefined, email), loading: false, lastEvent: 'SIGNED_IN' });
    });
};

const expectNoInviteLeak = () => {
    expect(window.location.search).not.toContain(TOKEN);
    for (const call of track.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(TOKEN);
    }
    expect(billingCalls).not.toHaveBeenCalled();
};

describe('RegisterPage email link return', () => {
    beforeEach(() => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
        acceptGift.mockResolvedValue(ACCEPTED);
    });

    it('resumes the gift once after following the link from a code request', async () => {
        await startFromGift();
        await requestCodeAs(BOUND_EMAIL);
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBe('/gift');

        await followEmailLink('magiclink', BOUND_EMAIL);
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/library'));
        expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
        expect(toastSuccess).toHaveBeenCalledExactlyOnceWith('Teacher is on. Enjoy!');
        expect(pendingGiftToken()).toBeNull();
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBeNull();
        expectNoInviteLeak();

        cleanup();
        renderApp('/library');
        expect(await screen.findByTestId('where')).toHaveTextContent('/library');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(acceptGift).toHaveBeenCalledOnce();
        expect(toastSuccess).toHaveBeenCalledOnce();
    });

    it('resumes the gift once after following a password sign-up confirmation link', async () => {
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true, userId: null });
        const user = await startFromGift();
        await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
        await user.type(screen.getByLabelText('Email'), BOUND_EMAIL);
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test1');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeVisible();

        await followEmailLink('signup', BOUND_EMAIL);
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/library'));
        expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
        expect(toastSuccess).toHaveBeenCalledExactlyOnceWith('Teacher is on. Enjoy!');
        expect(pendingGiftToken()).toBeNull();
        expectNoInviteLeak();
    });

    it('shows the wrong-account screen and claims nothing when the link signs in another email', async () => {
        await startFromGift();
        await requestCodeAs('qa-new@cleffy.test');

        await followEmailLink('magiclink', 'qa-new@cleffy.test');
        expect(await screen.findByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
        expect(window.location.pathname).toBe('/gift');
        expect(acceptGift).not.toHaveBeenCalled();
        expectNoInviteLeak();
    });

    it('claims nothing when the pending invite expired before the link was followed', async () => {
        await startFromGift();
        await requestCodeAs(BOUND_EMAIL);
        sessionStorage.setItem(
            'cleffy:gift-pending',
            JSON.stringify({ token: TOKEN, savedAt: Date.now() - 31 * 60_000 }),
        );

        await followEmailLink('magiclink', BOUND_EMAIL);
        expect(await screen.findByRole('heading', { name: 'This invite is no longer active.' })).toBeVisible();
        expect(acceptGift).not.toHaveBeenCalled();
    });

    it('sends a later plain sign-up link to /library, not to an abandoned gift', async () => {
        await startFromGift();
        await requestCodeAs(BOUND_EMAIL);
        cleanup();

        renderApp('/register');
        await requestCodeAs('qa-new@cleffy.test');
        expect(sessionStorage.getItem(GOOGLE_AUTH_NEXT_KEY)).toBe('/library');

        await followEmailLink('magiclink', 'qa-new@cleffy.test');
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/library'));
        expect(acceptGift).not.toHaveBeenCalled();
    });

    it.each([
        ['unbound', null],
        ['bound to the earlier address', BOUND_EMAIL],
    ])('keeps an earlier plain sign-up link away from a later %s gift sign-up', async (_label, bound) => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: bound });
        renderApp('/register');
        await requestCodeAs(BOUND_EMAIL);
        cleanup();
        await startFromGift();
        await requestCodeAs('qa-second@cleffy.test');

        await followEmailLink('magiclink', BOUND_EMAIL);
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/library'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(acceptGift).not.toHaveBeenCalled();
        expect(pendingGiftToken()).toBe(TOKEN);
    });

    it('still resumes the gift from its own link after an unrelated link was followed first', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderApp('/register');
        await requestCodeAs(BOUND_EMAIL);
        cleanup();
        await startFromGift();
        await requestCodeAs('qa-second@cleffy.test');
        await followEmailLink('magiclink', BOUND_EMAIL);
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/library'));

        await act(async () => {
            store.set({ session: null, loading: false, lastEvent: 'SIGNED_OUT' });
        });
        await followEmailLink('magiclink', 'qa-second@cleffy.test');
        await waitFor(() => expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN));
        expect(pendingGiftToken()).toBeNull();
        expectNoInviteLeak();
    });
});
