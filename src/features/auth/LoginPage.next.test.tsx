import type { Session } from '@supabase/supabase-js';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoginPage } from '@/features/auth/LoginPage';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';

/**
 * A reactive session store standing in for useSession's onAuthStateChange
 * subscription. GoTrue notifies SIGNED_IN subscribers before
 * signInWithPassword resolves, so the guest gate around the form re-renders
 * with a registered session before LoginForm gets to navigate.
 */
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

const signInWithPassword = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isSupabaseConfigured: () => true,
}));

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => {
        // useState plus a subscription, like the real hook: a SIGNED_IN fired
        // outside React lands as a default-priority update, ahead of the
        // router's transition.
        const [state, setState] = useState(store.get);
        useEffect(() => store.subscribe(() => setState(store.get())), []);
        return state as SessionState;
    },
    signInWithPassword: (...args: unknown[]) => signInWithPassword(...args),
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

/** Like GoTrue: the token request goes out, then SIGNED_IN fires before the call resolves. */
const signedIn = async (session: Session) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.set({ session, loading: false, lastEvent: 'SIGNED_IN' });
};

const Where = () => <p data-testid="where">{useLocation().pathname}</p>;

const renderAt = (url: string) => {
    window.history.replaceState(null, '', url);
    return render(
        <BrowserRouter>
            <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="*" element={<Where />} />
            </Routes>
        </BrowserRouter>,
    );
};

const submit = async () => {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Email'), 'qa-new@cleffy.test');
    await user.type(screen.getByLabelText('Password'), 'cleffy-local-test');
    await user.click(screen.getByRole('button', { name: 'Log in' }));
    await waitFor(() => expect(signInWithPassword).toHaveBeenCalledOnce());
    // Let SIGNED_IN, the form's navigate and any gate redirect all land.
    await signInWithPassword.mock.results[0]?.value;
    await new Promise((resolve) => setTimeout(resolve, 20));
};

beforeEach(() => {
    store.set({ session: null, loading: false, lastEvent: null });
    signInWithPassword.mockReset();
});

afterEach(() => {
    cleanup();
});

describe('LoginPage next with a reactive session', () => {
    it('returns a teacher to /gift when SIGNED_IN fires before sign-in resolves', async () => {
        signInWithPassword.mockImplementation(async () => {
            await signedIn(sessionOf());
        });
        renderAt('/login?next=%2Fgift');
        await submit();
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
        expect(window.location.pathname).toBe('/gift');
    });

    it('returns a student to /gift as well', async () => {
        signInWithPassword.mockImplementation(async () => {
            await signedIn(sessionOf('student'));
        });
        renderAt('/login?next=%2Fgift');
        await submit();
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
    });

    it('still sends a teacher with no next to /library', async () => {
        signInWithPassword.mockImplementation(async () => {
            await signedIn(sessionOf());
        });
        renderAt('/login');
        await submit();
        expect(await screen.findByTestId('where')).toHaveTextContent('/library');
    });

    it('sends an already signed-in visitor to next', async () => {
        store.set({ session: sessionOf(), loading: false, lastEvent: 'INITIAL_SESSION' });
        renderAt('/login?next=%2Fgift');
        expect(await screen.findByTestId('where')).toHaveTextContent('/gift');
    });

    it('sends an already signed-in student with no next to /assignments', async () => {
        store.set({ session: sessionOf('student'), loading: false, lastEvent: 'INITIAL_SESSION' });
        renderAt('/login');
        expect(await screen.findByTestId('where')).toHaveTextContent('/assignments');
    });
});
