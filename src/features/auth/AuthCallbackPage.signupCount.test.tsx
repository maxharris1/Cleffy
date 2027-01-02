// @vitest-environment jsdom
import type { Session } from '@supabase/supabase-js';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';
import { __resetGoogleAuthNextForTests } from '@/features/auth/googleSignIn';
import type * as sessionModule from '@/features/auth/session';
import type { SessionState } from '@/features/auth/session';
import { FLUSH_DELAY_MS, flushWebEvents, installWebEvents, resetWebEventsForTests } from '@/lib/webEvents';

type Listener = (event: string, session: unknown) => void;

const sb = vi.hoisted(() => ({
    rpc: vi.fn(),
    listener: null as Listener | null,
}));

const sessionState = vi.hoisted(() => ({
    current: { session: null, loading: true, lastEvent: null } as SessionState,
}));

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    supabaseConfig: () => ({ url: 'https://sb.test', anonKey: 'anon-key' }),
    getSupabase: () => ({
        rpc: sb.rpc,
        auth: {
            onAuthStateChange: (cb: Listener) => {
                sb.listener = cb;
                return { data: { subscription: { unsubscribe: () => undefined } } };
            },
        },
    }),
}));

vi.mock('@/features/auth/session', async (importOriginal) => {
    const actual = await importOriginal<typeof sessionModule>();
    return {
        ...actual,
        useSession: () => sessionState.current,
    };
});

const teacher = (createdAt: string): Session =>
    ({
        user: {
            id: 'teacher-google-1',
            is_anonymous: false,
            created_at: createdAt,
            app_metadata: { provider: 'google' },
        },
    }) as Session;

const countedTeacher = {
    access_token: 'teacher-token',
    user: { id: 'teacher-google-1', is_anonymous: false, app_metadata: { provider: 'google' } },
};

type SentEvent = Record<string, unknown>;
const sent = (): SentEvent[] =>
    sb.rpc.mock.calls.flatMap((call) => {
        const [name, args] = call as [string, { p_events: SentEvent[] }];
        expect(name).toBe('record_web_events');
        return args.p_events;
    });

const renderCallback = () =>
    render(
        <MemoryRouter initialEntries={['/auth/callback']}>
            <Routes>
                <Route path="/auth/callback" element={<AuthCallbackPage />} />
                <Route path="/library" element={<p>library</p>} />
                <Route path="/assignments" element={<p>assignments</p>} />
            </Routes>
        </MemoryRouter>,
    );

describe('AuthCallbackPage signup_completed', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        vi.setSystemTime(Date.parse('2026-12-13T20:00:00.000Z'));
        sb.rpc.mockReset();
        sb.rpc.mockResolvedValue({ data: null, error: null });
        sb.listener = null;
        sessionStorage.clear();
        __resetGoogleAuthNextForTests();
        resetWebEventsForTests();
        sessionState.current = { session: null, loading: true, lastEvent: null };
        window.history.replaceState(null, '', '/auth/callback?code=pkce-code');
        installWebEvents();
        act(() => sb.listener?.('INITIAL_SESSION', countedTeacher));
    });

    afterEach(async () => {
        cleanup();
        await flushWebEvents();
        resetWebEventsForTests();
        vi.useRealTimers();
    });

    it('records signup_completed for a new Google teacher while the URL is still /auth/callback', async () => {
        expect(window.location.pathname).toBe('/auth/callback');
        sessionState.current = {
            session: teacher('2026-12-13T19:59:00.000Z'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        });
        const signups = sent().filter((event) => event['event'] === 'signup_completed');
        expect(signups).toHaveLength(1);
        expect(signups[0]?.['path']).toBe('/library');
    });

    it('records signup_completed once when the callback runs again in the same tab', async () => {
        sessionState.current = {
            session: teacher('2026-12-13T19:59:00.000Z'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        const first = renderCallback();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        });
        expect(sent().filter((event) => event['event'] === 'signup_completed')).toHaveLength(1);
        first.unmount();
        sb.rpc.mockClear();
        window.history.replaceState(null, '', '/auth/callback?code=pkce-code-again');
        renderCallback();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        });
        expect(sent().filter((event) => event['event'] === 'signup_completed')).toHaveLength(0);
    });

    it('does not record signup_completed for a returning Google teacher', async () => {
        sessionState.current = {
            session: teacher('2020-01-01T00:00:00.000Z'),
            loading: false,
            lastEvent: 'SIGNED_IN',
        };
        renderCallback();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
        });
        expect(sent().filter((event) => event['event'] === 'signup_completed')).toHaveLength(0);
    });
});
