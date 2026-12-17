import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ErrorBoundary } from '@/app/ErrorBoundary';
import { __resetKnownSessionForTests } from '@/features/auth/session';
import { freeEntitlements, loadEntitlements } from '@/features/billing/entitlementsService';
import { readHotEntitlements } from '@/features/library/libraryHotCache';
import { PricingPage } from '@/features/marketing/PricingPage';
import { getDb } from '@/sync/db';
import type * as Supabase from '@/lib/supabase';

/** The real session and entitlement hooks, over a fake Supabase client. */
const sb = vi.hoisted(() => ({
    configured: true,
    userId: null as string | null,
    authCallback: null as ((event: string, session: unknown) => void) | null,
    rpc: vi.fn(),
}));

vi.mock('@/lib/supabase', async (importOriginal) => {
    const real = await importOriginal<typeof Supabase>();
    return {
        ...real,
        isSupabaseConfigured: () => sb.configured,
        getSupabase: () => {
            if (!sb.configured) {
                return real.getSupabase();
            }
            return {
                auth: {
                    getSession: async () => ({ data: { session: sessionFor(sb.userId) }, error: null }),
                    onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
                        sb.authCallback = cb;
                        return { data: { subscription: { unsubscribe: () => {} } } };
                    },
                },
                rpc: sb.rpc,
            };
        },
    };
});

const sessionFor = (userId: string | null) =>
    userId
        ? {
              access_token: `token-${userId}`,
              expires_at: 9_999_999_999,
              user: { id: userId, is_anonymous: false, user_metadata: {}, app_metadata: {} },
          }
        : null;

const eligibility = (userId: string, trialEligible: boolean) => ({
    data: { ...freeEntitlements(userId), trial_eligible: trialEligible },
    error: null,
});

const renderPricing = () =>
    render(
        <ErrorBoundary>
            <MemoryRouter initialEntries={['/pricing']}>
                <PricingPage />
            </MemoryRouter>
        </ErrorBoundary>,
    );

const teacherButton = () => within(document.querySelector<HTMLElement>('[data-tier="teacher"]')!).getByRole('link');

/** Waits until the signed-in teacher's own answer is on the Teacher button. */
const signedInTeacherSees = (label: string) =>
    waitFor(() => {
        expect(teacherButton()).toHaveAttribute('href', '/library');
        expect(teacherButton()).toHaveTextContent(label);
    });

beforeEach(() => {
    __resetKnownSessionForTests();
    window.localStorage.clear();
});

afterEach(() => {
    cleanup();
    sb.configured = true;
    sb.userId = null;
    sb.authCallback = null;
    sb.rpc.mockReset();
    vi.unstubAllEnvs();
});

describe('PricingPage with the real session hook', () => {
    it('shows the four plans without account actions in a local-only build', () => {
        sb.configured = false;
        for (const key of ['URL', 'ANON_KEY', 'PROD_URL', 'PROD_ANON_KEY', 'DEV_URL', 'DEV_ANON_KEY']) {
            vi.stubEnv(`VITE_SUPABASE_${key}`, '');
        }
        renderPricing();
        expect(document.querySelectorAll('li[data-tier]')).toHaveLength(4);
        expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /Start free|Choose|Log in/ })).not.toBeInTheDocument();
    });

    it('offers a signed-out visitor the trial when Supabase is configured', async () => {
        renderPricing();
        await waitFor(() => expect(teacherButton()).toHaveTextContent('Start free trial'));
    });

    it("never offers B the trial on A's eligibility after an account switch", async () => {
        sb.userId = 'teacher-a';
        sb.rpc.mockResolvedValueOnce(eligibility('teacher-a', true));
        renderPricing();
        await signedInTeacherSees('Start free trial');

        let answerB!: (value: unknown) => void;
        sb.rpc.mockReturnValueOnce(new Promise((resolve) => (answerB = resolve)));
        act(() => {
            sb.authCallback!('SIGNED_OUT', null);
            sb.authCallback!('SIGNED_IN', sessionFor('teacher-b'));
        });
        expect(teacherButton()).toHaveAttribute('href', '/library');
        expect(teacherButton()).toHaveTextContent('Choose Teacher');
        expect(screen.queryByText(/^Free until/)).not.toBeInTheDocument();

        await act(async () => answerB(eligibility('teacher-b', false)));
        expect(teacherButton()).toHaveTextContent('Choose Teacher');
    });

    it("still offers B the trial once B's own eligibility says so", async () => {
        sb.userId = 'teacher-a';
        sb.rpc.mockResolvedValueOnce(eligibility('teacher-a', false));
        renderPricing();
        await waitFor(() => expect(sb.rpc).toHaveBeenCalledTimes(1));
        await signedInTeacherSees('Choose Teacher');

        sb.rpc.mockResolvedValueOnce(eligibility('teacher-b', true));
        act(() => {
            sb.authCallback!('SIGNED_OUT', null);
            sb.authCallback!('SIGNED_IN', sessionFor('teacher-b'));
        });
        await signedInTeacherSees('Start free trial');
    });

    it.each([
        ['returning to the tab', () => window.dispatchEvent(new Event('focus'))],
        [
            'the shared entitlement changing in another tab',
            () => window.dispatchEvent(new StorageEvent('storage', { key: 'cleffy:hot-ent:teacher-a' })),
        ],
    ])('shows Choose Teacher after a trial starts elsewhere, on %s', async (_, notify) => {
        sb.userId = 'teacher-a';
        sb.rpc.mockResolvedValue(eligibility('teacher-a', true));
        renderPricing();
        await signedInTeacherSees('Start free trial');

        sb.rpc.mockResolvedValue(eligibility('teacher-a', false));
        await loadEntitlements('teacher-a');
        act(notify);
        await signedInTeacherSees('Choose Teacher');
    });

    it('keeps Choose Teacher when an older eligible answer lands after a newer ineligible one', async () => {
        sb.userId = 'teacher-a';
        sb.rpc.mockResolvedValue(eligibility('teacher-a', true));
        renderPricing();
        await signedInTeacherSees('Start free trial');

        let answerOlder!: (value: unknown) => void;
        sb.rpc.mockReturnValueOnce(new Promise((resolve) => (answerOlder = resolve)));
        act(() => void window.dispatchEvent(new Event('focus')));

        sb.rpc.mockResolvedValue(eligibility('teacher-a', false));
        await loadEntitlements('teacher-a');
        act(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'cleffy:hot-ent:teacher-a' })));
        await signedInTeacherSees('Choose Teacher');

        await act(async () => {
            answerOlder(eligibility('teacher-a', true));
            // Let the older answer finish its cache writes and reach the hook.
            await new Promise((resolve) => setTimeout(resolve, 100));
        });
        expect(teacherButton()).toHaveTextContent('Choose Teacher');
        expect(screen.queryByText(/^Free until/)).not.toBeInTheDocument();
        expect(readHotEntitlements('teacher-a')?.trial_eligible).toBe(false);
        expect((await getDb().entitlements.get('teacher-a'))?.entitlements.trial_eligible).toBe(false);
    });
});
