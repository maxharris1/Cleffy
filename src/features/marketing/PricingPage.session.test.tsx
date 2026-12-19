import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ErrorBoundary } from '@/app/ErrorBoundary';
import { RegisterPage } from '@/features/auth/RegisterPage';
import { __resetKnownSessionForTests } from '@/features/auth/session';
import { freeEntitlements, loadEntitlements } from '@/features/billing/entitlementsService';
import { readHotEntitlements } from '@/features/library/libraryHotCache';
import { LibraryShell } from '@/features/library/LibraryShell';
import { PricingPage } from '@/features/marketing/PricingPage';
import { ATTRIBUTION_STORAGE_KEY } from '@/lib/attribution';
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
                    signUp: async () => {
                        sb.userId = 'new-teacher';
                        const session = sessionFor(sb.userId);
                        sb.authCallback!('SIGNED_IN', session);
                        return { data: { session }, error: null };
                    },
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
    it.each([
        [null, 'Start free trial', 'Start your Teacher trial'],
        ['existing-teacher', 'Choose Personal', 'Review your Personal subscription'],
    ] as const)(
        'continues from /pricing to the selected review (initial account %s)',
        async (userId, choice, review) => {
            const user = userEvent.setup();
            sb.userId = userId;
            for (const slot of ['PERSONAL_MONTHLY', 'PERSONAL_ANNUAL', 'TEACHER_MONTHLY', 'TEACHER_ANNUAL']) {
                vi.stubEnv(`VITE_STRIPE_PRICE_${slot}`, `price_${slot}`);
            }
            sb.rpc.mockImplementation(async (rpc) => {
                const entitlements = eligibility(sb.userId!, true).data;
                return { data: rpc === 'library_bootstrap' ? { entitlements } : entitlements, error: null };
            });
            render(
                <MemoryRouter initialEntries={['/pricing']}>
                    <Routes>
                        <Route path="/pricing" element={<PricingPage />} />
                        <Route path="/register" element={<RegisterPage />} />
                        <Route path="/library" element={<LibraryShell />} />
                    </Routes>
                </MemoryRouter>,
            );
            if (userId) await screen.findByRole('link', { name: 'Open library' });
            await user.click(screen.getByRole('link', { name: choice }));
            if (!userId) {
                await user.click(await screen.findByRole('button', { name: 'Use a password instead' }));
                await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
                await user.type(screen.getByLabelText('Password'), 'letters4ever');
                await user.click(screen.getByRole('button', { name: 'Create account' }));
            }
            expect(await screen.findByRole('heading', { name: review })).toBeVisible();
            expect(screen.getByRole('checkbox')).not.toBeChecked();
        },
    );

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

const PENDING_PLAN_KEY = 'cleffy.pendingPlan';

const BackButton = () => {
    const navigate = useNavigate();
    return (
        <button type="button" onClick={() => void navigate(-1)}>
            Back
        </button>
    );
};

const stubSignedOutSession = () => {
    for (const slot of [
        'PERSONAL_MONTHLY',
        'PERSONAL_ANNUAL',
        'TEACHER_MONTHLY',
        'TEACHER_ANNUAL',
        'ACADEMY_MONTHLY',
        'ACADEMY_ANNUAL',
    ]) {
        vi.stubEnv(`VITE_STRIPE_PRICE_${slot}`, `price_${slot}`);
    }
    sb.rpc.mockImplementation(async (rpc) => {
        const entitlements = eligibility(sb.userId!, true).data;
        return { data: rpc === 'library_bootstrap' ? { entitlements } : entitlements, error: null };
    });
};

const renderJourney = (initialEntry: string) =>
    render(
        <MemoryRouter initialEntries={[initialEntry]}>
            <BackButton />
            <Routes>
                <Route path="/pricing" element={<PricingPage />} />
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/library" element={<LibraryShell />} />
            </Routes>
        </MemoryRouter>,
    );

const card = (tier: string) => within(document.querySelector<HTMLElement>(`[data-tier="${tier}"]`)!).getByRole('link');
const headerStartFree = () =>
    within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: 'Start free' });

type User = ReturnType<typeof userEvent.setup>;

const backToPricing = async (user: User) => {
    await screen.findByRole('button', { name: 'Use a password instead' });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await screen.findByRole('navigation', { name: 'Main' });
};

const register = async (user: User) => {
    await user.click(await screen.findByRole('button', { name: 'Use a password instead' }));
    await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
    await user.type(screen.getByLabelText('Password'), 'letters4ever');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
};

/** Waits for the library to load this account's entitlements, when a pending plan would open. */
const settleLibrary = async () => {
    await waitFor(() => expect(sb.rpc).toHaveBeenCalledWith('library_bootstrap'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
};

const expectNoReview = async () => {
    await settleLibrary();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Review your|^Start your/ })).not.toBeInTheDocument();
};

const reloadLibrary = async () => {
    cleanup();
    sb.rpc.mockClear();
    __resetKnownSessionForTests();
    renderJourney('/library');
    await expectNoReview();
};

const switchAccount = (userId: string) =>
    act(() => {
        sb.authCallback!('SIGNED_OUT', null);
        sb.userId = userId;
        sb.authCallback!('SIGNED_IN', sessionFor(userId));
    });

describe('a pending plan choice through registration', () => {
    beforeEach(stubSignedOutSession);

    it('clears an abandoned Academy choice when the visitor backs out and uses the header Start free', async () => {
        const user = userEvent.setup();
        renderJourney('/pricing');
        await user.click(card('academy'));
        await backToPricing(user);
        await user.click(headerStartFree());
        await screen.findByRole('button', { name: 'Use a password instead' });
        expect(localStorage.getItem(PENDING_PLAN_KEY)).toBeNull();

        await register(user);
        await expectNoReview();
        await reloadLibrary();
    });

    it('clears an abandoned Academy choice when the visitor picks the Free card instead', async () => {
        const user = userEvent.setup();
        renderJourney('/pricing');
        await user.click(card('academy'));
        await backToPricing(user);
        await user.click(card('free'));
        await register(user);
        await expectNoReview();
    });

    it.each([
        ['Start free trial', 'Start your Teacher trial'],
        ['Choose Academy', 'Review your Academy subscription'],
    ])('continues an intentional %s choice through registration exactly once', async (choice, review) => {
        const user = userEvent.setup();
        renderJourney('/pricing');
        await user.click(screen.getByRole('link', { name: choice }));
        await register(user);
        expect(await screen.findByRole('heading', { name: review })).toBeVisible();
        expect(localStorage.getItem(PENDING_PLAN_KEY)).toBeNull();
        await reloadLibrary();
    });

    it('never carries an abandoned choice to a second account', async () => {
        const user = userEvent.setup();
        renderJourney('/pricing');
        await user.click(card('academy'));
        await backToPricing(user);
        await user.click(headerStartFree());
        await register(user);
        await expectNoReview();

        sb.rpc.mockClear();
        switchAccount('second-teacher');
        await reloadLibrary();
    });

    it('never carries a consumed choice to a second account', async () => {
        const user = userEvent.setup();
        renderJourney('/pricing');
        await user.click(card('academy'));
        await register(user);
        expect(await screen.findByRole('heading', { name: 'Review your Academy subscription' })).toBeVisible();

        switchAccount('second-teacher');
        await reloadLibrary();
    });

    it('keeps referral attribution on header Start free', async () => {
        const attribution = JSON.stringify({
            utm_source: 'newsletter',
            landing_path: '/pricing',
            first_seen_at: new Date().toISOString(),
        });
        localStorage.setItem(ATTRIBUTION_STORAGE_KEY, attribution);
        const user = userEvent.setup();
        renderJourney('/pricing?utm_source=newsletter');
        expect(headerStartFree()).toHaveAttribute('href', '/register?utm_source=newsletter');

        await user.click(card('academy'));
        await backToPricing(user);
        await user.click(headerStartFree());
        await screen.findByRole('button', { name: 'Use a password instead' });
        expect(localStorage.getItem(PENDING_PLAN_KEY)).toBeNull();
        expect(localStorage.getItem(ATTRIBUTION_STORAGE_KEY)).toBe(attribution);
    });
});
