import type { Session } from '@supabase/supabase-js';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoginPage } from '@/features/auth/LoginPage';
import { RegisterPage } from '@/features/auth/RegisterPage';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';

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

const sessionOf = (userType?: string): Session =>
    ({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 3600,
        token_type: 'bearer',
        user: {
            id: 'user-1',
            email: 'qa-new@cleffy.test',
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
