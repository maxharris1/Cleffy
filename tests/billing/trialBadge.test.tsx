import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlanBadge } from '@/features/billing/PlanBadge';
import {
    formatTrialDaysLeft,
    isTrialEndingSoon,
    loadTrialPriceId,
    planPeriodOf,
    readTrialBannerDismissed,
    trialBannerStorageKey,
    trialDaysLeft,
    writeTrialBannerDismissed,
} from '@/features/billing/planStatus';
import { billingIntervalForPriceId, formatTrialBannerPrice, formatTrialCharge } from '@/features/billing/pricing';
import { AccountMenu } from '@/features/library/LibraryShell';
import type { Entitlements } from '@/types/database';

const DAY_MS = 86_400_000;

const supabaseMock = vi.hoisted(() => ({
    configured: true,
    hasGetSupabase: true,
    queryResult: { data: null as { price_id: string | null } | null, error: null as unknown },
    throwOnQuery: false,
    calls: {
        from: vi.fn(),
        select: vi.fn(),
        eq: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
        maybeSingle: vi.fn(),
    },
}));

vi.mock('@/lib/supabase', () => {
    const buildClient = () => {
        const chain = {
            select: (...args: unknown[]) => {
                supabaseMock.calls.select(...args);
                return chain;
            },
            eq: (...args: unknown[]) => {
                supabaseMock.calls.eq(...args);
                return chain;
            },
            order: (...args: unknown[]) => {
                supabaseMock.calls.order(...args);
                return chain;
            },
            limit: (...args: unknown[]) => {
                supabaseMock.calls.limit(...args);
                return chain;
            },
            maybeSingle: async () => {
                supabaseMock.calls.maybeSingle();
                if (supabaseMock.throwOnQuery) {
                    throw new Error('network down');
                }
                return supabaseMock.queryResult;
            },
        };
        return {
            from: (...args: unknown[]) => {
                supabaseMock.calls.from(...args);
                return chain;
            },
        };
    };

    const mod: Record<string, unknown> = {
        isSupabaseConfigured: () => supabaseMock.configured,
    };
    Object.defineProperty(mod, 'getSupabase', {
        enumerable: true,
        configurable: true,
        get: () => (supabaseMock.hasGetSupabase ? buildClient : undefined),
    });
    return mod;
});

const baseEntitlements = (overrides: Partial<Entitlements> = {}): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'teacher',
    status: 'active',
    source: 'subscription',
    current_period_end: '2027-05-15T12:00:00.000Z',
    cancel_at_period_end: false,
    limits: {
        cloud_scores: -1,
        omr_runs: -1,
        vision_reads: -1,
        smart_imports: -1,
        pdf_exports: -1,
        students: -1,
    },
    ...overrides,
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    localStorage.clear();
});

describe('PlanBadge', () => {
    it('renders "Teacher · trial" as a pink pill when status is trialing', () => {
        render(<PlanBadge tier="teacher" status="trialing" className="mt-2" />);
        const badge = screen.getByText('Teacher · trial');
        expect(badge).toHaveClass('bg-rose-100!', 'text-rose-800!', 'mt-2');
    });

    it.each(['active', 'past_due', 'canceled', 'granted', null, undefined] as const)(
        'leaves the Teacher badge unchanged when status is %s',
        (status) => {
            render(<PlanBadge tier="teacher" status={status} />);
            const badge = screen.getByText('Teacher');
            expect(badge).toHaveClass('bg-accent-soft', 'text-accent');
            expect(badge).not.toHaveClass('bg-rose-100!');
            expect(badge).not.toHaveClass('text-rose-800!');
        },
    );

    it('renders "Free" neutrally for an offline-expired cached trial ({ tier: free, status: trialing })', () => {
        render(<PlanBadge tier="free" status="trialing" />);
        const badge = screen.getByText('Free');
        expect(screen.queryByText('Free · trial')).not.toBeInTheDocument();
        expect(badge).toHaveClass('bg-ink/6', 'text-ink-soft');
        expect(badge).not.toHaveClass('bg-rose-100!');
        expect(badge).not.toHaveClass('text-rose-800!');
    });

    it('renders "Student" neutrally even if status is trialing', () => {
        render(<PlanBadge tier="student" status="trialing" />);
        const badge = screen.getByText('Student');
        expect(screen.queryByText('Student · trial')).not.toBeInTheDocument();
        expect(badge).toHaveClass('bg-ink/6', 'text-ink-soft');
        expect(badge).not.toHaveClass('bg-rose-100!');
    });

    it('leaves the Free badge unchanged when status is null', () => {
        render(<PlanBadge tier="free" status={null} />);
        const badge = screen.getByText('Free');
        expect(badge).toHaveClass('bg-ink/6', 'text-ink-soft');
    });
});

describe('AccountMenu trial badge', () => {
    const renderMenu = (tier: Entitlements['tier'], status?: string | null) =>
        render(
            <MemoryRouter initialEntries={['/library']}>
                <AccountMenu
                    userLabel="Ada Teacher"
                    userEmail="ada@example.org"
                    tier={tier}
                    status={status}
                    onSignOut={() => undefined}
                />
            </MemoryRouter>,
        );

    it('shows "Teacher · trial" inside the opened menu when status is trialing', async () => {
        const user = userEvent.setup();
        renderMenu('teacher', 'trialing');

        await user.click(screen.getByRole('button', { name: 'Account menu (Ada Teacher)' }));
        const badge = await screen.findByText('Teacher · trial');
        expect(badge).toHaveClass('bg-rose-100!', 'text-rose-800!');
    });

    it('keeps "Teacher" unchanged inside the opened menu when status is active', async () => {
        const user = userEvent.setup();
        renderMenu('teacher', 'active');

        await user.click(screen.getByRole('button', { name: 'Account menu (Ada Teacher)' }));
        const badge = await screen.findByText('Teacher');
        expect(badge).toHaveClass('bg-accent-soft', 'text-accent');
        expect(badge).not.toHaveClass('bg-rose-100!');
    });
});

describe('planStatus trial helpers', () => {
    describe('planPeriodOf', () => {
        it('returns a recorded trial period using trial_end even when current_period_end is null', () => {
            const period = planPeriodOf(
                baseEntitlements({
                    status: 'trialing',
                    trial_recorded: true,
                    trial_end: '2027-05-20T00:00:00.000Z',
                    current_period_end: null,
                    cancel_at_period_end: false,
                }),
            );
            expect(period).toEqual({
                kind: 'trial',
                endsAt: '2027-05-20T00:00:00.000Z',
                cancelling: false,
            });
        });

        it.each([false, true])('keeps a recorded trial a trial with cancelling %s', (cancelling) => {
            expect(
                planPeriodOf(
                    baseEntitlements({
                        status: 'trialing',
                        trial_recorded: true,
                        trial_end: null,
                        current_period_end: '2027-05-21T00:00:00.000Z',
                        cancel_at_period_end: cancelling,
                    }),
                ),
            ).toEqual({ kind: 'trial', endsAt: '2027-05-21T00:00:00.000Z', cancelling });
        });

        it.each([
            [
                'grant ended',
                {
                    tier: 'teacher',
                    starts_at: '2027-03-01T00:00:00.000Z',
                    ends_at: '2027-04-01T00:00:00.000Z',
                    state: 'ended',
                },
            ],
            ['grant revoked', null],
            [
                'grant still active',
                {
                    tier: 'teacher',
                    starts_at: '2027-04-01T00:00:00.000Z',
                    ends_at: '2027-05-21T00:00:00.000Z',
                    state: 'active',
                },
            ],
        ] as const)(
            'classifies a deferred first charge (trial_recorded false, trial_end null) as deferred, not a trial: %s',
            (_label, accessGrant) => {
                expect(
                    planPeriodOf(
                        baseEntitlements({
                            status: 'trialing',
                            trial_recorded: false,
                            trial_end: null,
                            current_period_end: '2027-05-21T00:00:00.000Z',
                            access_grant: accessGrant as Entitlements['access_grant'],
                        }),
                    ),
                ).toEqual({ kind: 'deferred', endsAt: '2027-05-21T00:00:00.000Z', confirmed: true });
            },
        );

        it('treats a stale legacy cache (trial_recorded absent, trial_end set) as an unconfirmed deferral', () => {
            expect(
                planPeriodOf(
                    baseEntitlements({
                        status: 'trialing',
                        trial_end: '2027-05-21T00:00:00.000Z',
                        current_period_end: '2027-05-21T00:00:00.000Z',
                    }),
                ),
            ).toEqual({ kind: 'deferred', endsAt: '2027-05-21T00:00:00.000Z', confirmed: false });
        });

        it.each([false, undefined])('maps a cancelled deferral (trial_recorded %s) to ends', (recorded) => {
            expect(
                planPeriodOf(
                    baseEntitlements({
                        status: 'trialing',
                        trial_recorded: recorded,
                        trial_end: null,
                        current_period_end: '2027-05-21T00:00:00.000Z',
                        cancel_at_period_end: true,
                    }),
                ),
            ).toEqual({ kind: 'ends', endsAt: '2027-05-21T00:00:00.000Z', viaAcademy: false });
        });

        it('returns null for trialing when both trial_end and current_period_end are missing', () => {
            expect(
                planPeriodOf(
                    baseEntitlements({
                        status: 'trialing',
                        trial_end: null,
                        current_period_end: null,
                    }),
                ),
            ).toBeNull();
        });

        it('never classifies free, student, grant, or studio_member as trial', () => {
            expect(planPeriodOf(baseEntitlements({ tier: 'free', status: 'trialing' }))).toBeNull();
            expect(planPeriodOf(baseEntitlements({ tier: 'student', status: 'trialing' }))).toBeNull();
            expect(planPeriodOf(baseEntitlements({ source: 'grant', status: 'trialing' }))).toEqual({
                kind: 'grant',
                endsAt: '2027-05-15T12:00:00.000Z',
            });
            expect(planPeriodOf(baseEntitlements({ source: 'studio_member', status: 'trialing' }))).toEqual({
                kind: 'renews',
                endsAt: '2027-05-15T12:00:00.000Z',
            });
        });

        it('keeps grant, ends, and renews behavior unchanged', () => {
            expect(planPeriodOf(baseEntitlements({ source: 'grant', status: 'granted' }))).toEqual({
                kind: 'grant',
                endsAt: '2027-05-15T12:00:00.000Z',
            });
            expect(planPeriodOf(baseEntitlements({ cancel_at_period_end: true }))).toEqual({
                kind: 'ends',
                endsAt: '2027-05-15T12:00:00.000Z',
                viaAcademy: false,
            });
            expect(planPeriodOf(baseEntitlements({ source: 'studio_member', cancel_at_period_end: true }))).toEqual({
                kind: 'ends',
                endsAt: '2027-05-15T12:00:00.000Z',
                viaAcademy: true,
            });
            expect(planPeriodOf(baseEntitlements())).toEqual({
                kind: 'renews',
                endsAt: '2027-05-15T12:00:00.000Z',
            });
        });
    });

    describe('trialDaysLeft and formatTrialDaysLeft', () => {
        const now = Date.parse('2027-05-10T12:00:00.000Z');

        it('ceils remaining whole days and clamps expired or invalid dates to 0', () => {
            expect(trialDaysLeft(new Date(now + 1).toISOString(), now)).toBe(1);
            expect(trialDaysLeft(new Date(now + 3 * DAY_MS).toISOString(), now)).toBe(3);
            expect(trialDaysLeft(new Date(now + 3 * DAY_MS + 1).toISOString(), now)).toBe(4);
            expect(trialDaysLeft(new Date(now).toISOString(), now)).toBe(0);
            expect(trialDaysLeft(new Date(now - DAY_MS).toISOString(), now)).toBe(0);
            expect(trialDaysLeft('not-a-date', now)).toBe(0);
        });

        it('formats singular, plural, and clamped counts', () => {
            expect(formatTrialDaysLeft(1)).toBe('Trial · 1 day left');
            expect(formatTrialDaysLeft(0)).toBe('Trial · 0 days left');
            expect(formatTrialDaysLeft(14)).toBe('Trial · 14 days left');
            expect(formatTrialDaysLeft(-3)).toBe('Trial · 0 days left');
            expect(formatTrialDaysLeft(Number.NaN)).toBe('Trial · 0 days left');
            expect(formatTrialDaysLeft(2.9)).toBe('Trial · 2 days left');
        });
    });

    describe('isTrialEndingSoon', () => {
        const now = Date.parse('2027-05-10T12:00:00.000Z');

        it('is true only for non-cancelling trials with 1..3 days left', () => {
            expect(
                isTrialEndingSoon({ kind: 'trial', endsAt: new Date(now + 1).toISOString(), cancelling: false }, now),
            ).toBe(true);
            expect(
                isTrialEndingSoon(
                    { kind: 'trial', endsAt: new Date(now + 3 * DAY_MS).toISOString(), cancelling: false },
                    now,
                ),
            ).toBe(true);
            expect(
                isTrialEndingSoon(
                    { kind: 'trial', endsAt: new Date(now + 3 * DAY_MS + 1).toISOString(), cancelling: false },
                    now,
                ),
            ).toBe(false);
            expect(
                isTrialEndingSoon({ kind: 'trial', endsAt: new Date(now).toISOString(), cancelling: false }, now),
            ).toBe(false);
            expect(
                isTrialEndingSoon(
                    { kind: 'trial', endsAt: new Date(now - 1000).toISOString(), cancelling: false },
                    now,
                ),
            ).toBe(false);
            expect(
                isTrialEndingSoon(
                    { kind: 'trial', endsAt: new Date(now + 2 * DAY_MS).toISOString(), cancelling: true },
                    now,
                ),
            ).toBe(false);
            expect(isTrialEndingSoon({ kind: 'renews', endsAt: new Date(now + DAY_MS).toISOString() }, now)).toBe(
                false,
            );
            expect(isTrialEndingSoon(null, now)).toBe(false);
        });
    });

    describe('trial banner dismissal storage', () => {
        it('uses the cleffy: prefix and scopes dismissal by user and end date', () => {
            const endsAt = '2027-05-20T00:00:00.000Z';
            expect(trialBannerStorageKey('user-1', endsAt)).toBe(`cleffy:trial-banner:user-1:${endsAt}`);
            expect(readTrialBannerDismissed('user-1', endsAt)).toBe(false);

            writeTrialBannerDismissed('user-1', endsAt);
            expect(readTrialBannerDismissed('user-1', endsAt)).toBe(true);
            expect(readTrialBannerDismissed('user-2', endsAt)).toBe(false);
            expect(readTrialBannerDismissed('user-1', '2027-05-21T00:00:00.000Z')).toBe(false);
        });

        it('fails softly when storage throws', () => {
            vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
                throw new Error('blocked');
            });
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new Error('blocked');
            });
            expect(() => writeTrialBannerDismissed('user-1', '2027-05-20T00:00:00.000Z')).not.toThrow();
            expect(readTrialBannerDismissed('user-1', '2027-05-20T00:00:00.000Z')).toBe(false);
        });
    });

    describe('loadTrialPriceId', () => {
        beforeEach(() => {
            supabaseMock.configured = true;
            supabaseMock.hasGetSupabase = true;
            supabaseMock.queryResult = { data: { price_id: 'price_teacher_monthly' }, error: null };
            supabaseMock.throwOnQuery = false;
            Object.values(supabaseMock.calls).forEach((fn) => fn.mockClear());
        });

        it('queries the active trialing subscription for the user and current Stripe mode', async () => {
            const priceId = await loadTrialPriceId('teacher-1');
            expect(priceId).toBe('price_teacher_monthly');
            expect(supabaseMock.calls.from).toHaveBeenCalledWith('subscriptions');
            expect(supabaseMock.calls.select).toHaveBeenCalledWith('price_id');
            expect(supabaseMock.calls.eq).toHaveBeenCalledWith('user_id', 'teacher-1');
            expect(supabaseMock.calls.eq).toHaveBeenCalledWith('status', 'trialing');
            expect(supabaseMock.calls.eq).toHaveBeenCalledWith('mode', 'test');
            expect(supabaseMock.calls.order).toHaveBeenCalledWith('updated_at', { ascending: false });
            expect(supabaseMock.calls.limit).toHaveBeenCalledWith(1);
            expect(supabaseMock.calls.maybeSingle).toHaveBeenCalledOnce();
        });

        it('returns null when Supabase is unconfigured, getSupabase is absent, or the query fails', async () => {
            supabaseMock.configured = false;
            expect(await loadTrialPriceId('teacher-1')).toBeNull();

            supabaseMock.configured = true;
            supabaseMock.hasGetSupabase = false;
            expect(await loadTrialPriceId('teacher-1')).toBeNull();

            supabaseMock.hasGetSupabase = true;
            supabaseMock.queryResult = { data: null, error: { message: 'rls error' } };
            expect(await loadTrialPriceId('teacher-1')).toBeNull();

            supabaseMock.queryResult = { data: null, error: null };
            supabaseMock.throwOnQuery = true;
            expect(await loadTrialPriceId('teacher-1')).toBeNull();
        });
    });
});

describe('pricing trial helpers', () => {
    describe('billingIntervalForPriceId', () => {
        it('resolves explicit, test, and live Teacher price ids to their billing interval', () => {
            vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_MONTHLY', 'price_explicit_m');
            vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_ANNUAL', 'price_explicit_a');
            vi.stubEnv('VITE_STRIPE_LIVE_PRICE_TEACHER_MONTHLY', 'price_live_m');
            vi.stubEnv('VITE_STRIPE_LIVE_PRICE_TEACHER_ANNUAL', 'price_live_a');
            vi.stubEnv('VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY', 'price_test_m');
            vi.stubEnv('VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL', 'price_test_a');
            vi.stubEnv('VITE_STRIPE_PRICE_PERSONAL_MONTHLY', 'price_personal_m');

            expect(billingIntervalForPriceId('price_explicit_m')).toBe('monthly');
            expect(billingIntervalForPriceId('price_explicit_a')).toBe('annual');
            expect(billingIntervalForPriceId('price_live_m')).toBe('monthly');
            expect(billingIntervalForPriceId('price_live_a')).toBe('annual');
            expect(billingIntervalForPriceId('price_test_m')).toBe('monthly');
            expect(billingIntervalForPriceId('price_test_a')).toBe('annual');
            expect(billingIntervalForPriceId('price_personal_m')).toBeNull();
            expect(billingIntervalForPriceId('price_unknown')).toBeNull();
            expect(billingIntervalForPriceId('')).toBeNull();
            expect(billingIntervalForPriceId(null)).toBeNull();
            expect(billingIntervalForPriceId(undefined)).toBeNull();
        });
    });

    describe('formatTrialCharge', () => {
        it('formats interval and currency with tax wording and optional 4-digit card suffix', () => {
            expect(formatTrialCharge('monthly')).toBe('$19 a month + tax');
            expect(formatTrialCharge('annual')).toBe('$190 a year + tax');
            expect(formatTrialCharge('monthly', 'eur')).toBe('€21 a month (VAT included)');
            expect(formatTrialCharge('annual', 'eur')).toBe('€210 a year (VAT included)');
            expect(formatTrialCharge('monthly', 'gbp')).toBe('£18 a month (VAT included)');
            expect(formatTrialCharge('annual', 'gbp')).toBe('£180 a year (VAT included)');
            expect(formatTrialCharge('monthly', 'usd', '4242')).toBe('$19 a month + tax to the card ending 4242');
            expect(formatTrialCharge('annual', 'eur', ' 1234 ')).toBe(
                '€210 a year (VAT included) to the card ending 1234',
            );
            expect(formatTrialCharge('monthly', 'usd', '42')).toBe('$19 a month + tax');
            expect(formatTrialCharge('monthly', 'usd', 'abcd')).toBe('$19 a month + tax');
            expect(formatTrialCharge('monthly', 'usd', '12345')).toBe('$19 a month + tax');
            expect(formatTrialCharge('monthly', 'usd', null)).toBe('$19 a month + tax');
        });
    });

    describe('formatTrialBannerPrice', () => {
        it('formats compact banner price with tax wording across currencies', () => {
            expect(formatTrialBannerPrice('monthly')).toBe('$19 + tax');
            expect(formatTrialBannerPrice('annual')).toBe('$190 + tax');
            expect(formatTrialBannerPrice('monthly', 'eur')).toBe('€21 (VAT included)');
            expect(formatTrialBannerPrice('annual', 'eur')).toBe('€210 (VAT included)');
            expect(formatTrialBannerPrice('monthly', 'gbp')).toBe('£18 (VAT included)');
            expect(formatTrialBannerPrice('annual', 'gbp')).toBe('£180 (VAT included)');
        });
    });
});
