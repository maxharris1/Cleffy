import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isFoundingOfferEnabled, priceFor, tierCards, trialSummary } from '@/features/billing/pricing';
import { PricingPage } from '@/features/marketing/PricingPage';
import { takePendingPlan } from '@/features/marketing/pendingPlan';
import type { Entitlements } from '@/types/database';

import { formatMoney, purchaseTermsFor, type Currency } from '../../../supabase/functions/_shared/billingTerms';

const webEvents = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock('@/lib/webEvents', () => webEvents);

const auth = vi.hoisted(() => ({
    configured: true,
    signedIn: false,
    anonymous: false,
    student: false,
}));

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => auth.configured,
}));

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({
        session: auth.signedIn ? { user: { id: 'teacher-1', is_anonymous: auth.anonymous, user_metadata: {} } } : null,
        loading: false,
    }),
    isRegisteredSession: (session: { user?: { is_anonymous?: boolean } } | null) =>
        Boolean(session && !session.user?.is_anonymous),
    userTypeOf: () => (auth.student ? 'student' : 'teacher'),
}));

const ent = vi.hoisted(() => ({
    state: { entitlements: null as Partial<Entitlements> | null, loading: true },
    calls: [] as (string | null)[],
}));
vi.mock('@/features/billing/useEntitlements', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useEntitlements: (userId: string | null) => {
        ent.calls.push(userId);
        return userId ? { ...ent.state, refresh: async () => {} } : { entitlements: null, loading: false };
    },
}));

const region = vi.hoisted(() => ({ country: null as string | null }));
vi.mock('@/features/billing/billingRegion', () => ({ initialBillingCountry: () => region.country }));

afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllEnvs();
    auth.configured = true;
    auth.signedIn = false;
    auth.anonymous = false;
    auth.student = false;
    ent.state = { entitlements: null, loading: true };
    ent.calls = [];
    region.country = null;
});

const PLAN_TIERS = ['free', 'personal', 'teacher', 'academy'] as const;
const LINES = ['3 cloud scores', 'For one player', 'Adds your students', 'Up to 5 teachers'];
const SIGNED_OUT_BUTTONS = ['Start free', 'Choose Personal', 'Start free trial', 'Choose Academy'];

const renderPricing = () =>
    render(
        <MemoryRouter initialEntries={['/pricing?utm_source=newsletter']}>
            <PricingPage />
        </MemoryRouter>,
    );

const card = (tier: (typeof PLAN_TIERS)[number]) => document.querySelector<HTMLElement>(`[data-tier="${tier}"]`)!;

describe('PricingPage plans', () => {
    it('states the refund window from the first charge', () => {
        renderPricing();
        const band = document.getElementById('plans')!;
        expect(band).toHaveTextContent(/full refund if you ask within 14 days of your first charge\./);
        expect(band).not.toHaveTextContent(/first purchase/);
    });

    it.each([
        [null, 'usd'],
        ['GB', 'gbp'],
    ] as const)('shows the four plans from the landing page price source (country %s)', (country, currency) => {
        region.country = country;
        renderPricing();
        const cards = screen.getAllByRole('listitem');
        expect(cards).toHaveLength(4);
        const named = tierCards({ playalong: false, fingering: false });
        PLAN_TIERS.forEach((tier, i) => {
            const el = cards[i]!;
            expect(el).toHaveAttribute('data-tier', tier);
            expect(within(el).getByRole('heading', { level: 2 })).toHaveTextContent(named[i]!.name);
            const price = priceFor(tier, 'monthly', currency as Currency)!;
            const amount = tier === 'free' ? formatMoney(0, currency) : price.amount;
            const caption = tier === 'free' ? 'per month' : price.caption;
            expect(within(el).getByText(amount, { selector: 'span' })).toBeInTheDocument();
            expect(within(el).getByText(caption)).toBeInTheDocument();
            expect(within(el).getByText(LINES[i]!)).toBeInTheDocument();
            const button = within(el).getByRole('link');
            expect(button).toHaveTextContent(SIGNED_OUT_BUTTONS[i]!);
            expect(button).toHaveAttribute('href', '/register?utm_source=newsletter');
        });
    });

    it('never shows the Founding offer', () => {
        vi.stubEnv('VITE_STRIPE_FOUNDING_OFFER', 'true');
        vi.stubEnv('VITE_STRIPE_PRICE_FOUNDING_ANNUAL', 'price_founding_annual');
        expect(isFoundingOfferEnabled()).toBe(true);
        renderPricing();
        expect(screen.queryByText(/Founding/i)).not.toBeInTheDocument();
    });

    it.each([false, true])(
        'remembers each paid choice on the way to sign-up or the library (signed in %s)',
        (signedIn) => {
            auth.signedIn = signedIn;
            renderPricing();
            for (const tier of ['personal', 'teacher', 'academy'] as const) {
                const link = within(card(tier)).getByRole('link');
                expect(link).toHaveAttribute('href', signedIn ? '/library' : '/register?utm_source=newsletter');
                fireEvent.click(link);
                expect(takePendingPlan()).toBe(tier);
            }
        },
    );

    it('clears an abandoned paid choice when the visitor chooses Free instead', () => {
        renderPricing();
        fireEvent.click(within(card('teacher')).getByRole('link'));
        fireEvent.click(within(card('free')).getByRole('link'));
        expect(takePendingPlan()).toBeNull();
    });

    it('counts a signed-out plan button as a signup click', () => {
        webEvents.track.mockReset();
        renderPricing();
        within(card('personal')).getByRole('link').click();
        expect(webEvents.track).toHaveBeenCalledWith('signup_click');
    });

    it('sends a signed-in teacher on to their library and shows no Free button', () => {
        auth.signedIn = true;
        ent.state = { entitlements: { trial_eligible: false }, loading: false };
        renderPricing();
        expect(within(card('free')).queryByRole('link')).not.toBeInTheDocument();
        expect(within(card('personal')).getByRole('link', { name: 'Choose Personal' })).toHaveAttribute(
            'href',
            '/library',
        );
        expect(within(card('teacher')).getByRole('link', { name: 'Choose Teacher' })).toHaveAttribute(
            'href',
            '/library',
        );
        expect(within(card('academy')).getByRole('link', { name: 'Choose Academy' })).toHaveAttribute(
            'href',
            '/library',
        );
    });

    it.each([
        ['a student', () => ((auth.signedIn = true), (auth.student = true))],
        ['a local-only build', () => (auth.configured = false)],
    ])('shows no plan buttons to %s', (_, arrange) => {
        arrange();
        renderPricing();
        for (const el of screen.getAllByRole('listitem')) {
            expect(within(el).queryByRole('link')).not.toBeInTheDocument();
        }
    });
});

describe('PricingPage Teacher button', () => {
    const summary = trialSummary(purchaseTermsFor('teacherMonthly', 'usd'));

    it.each([
        ['signed out', () => {}, 'Start free trial', true],
        ['a signed-in guest', () => ((auth.signedIn = true), (auth.anonymous = true)), 'Start free trial', true],
        [
            'an eligible teacher',
            () => ((auth.signedIn = true), (ent.state = { entitlements: { trial_eligible: true }, loading: false })),
            'Start free trial',
            true,
        ],
        [
            'a teacher who is not eligible',
            () => ((auth.signedIn = true), (ent.state = { entitlements: { trial_eligible: false }, loading: false })),
            'Choose Teacher',
            false,
        ],
        ['a teacher whose eligibility is loading', () => (auth.signedIn = true), 'Choose Teacher', false],
    ])('labels it for %s', (_, arrange, label, withSummary) => {
        arrange();
        renderPricing();
        const teacher = card('teacher');
        expect(within(teacher).getByRole('link')).toHaveTextContent(label);
        if (withSummary) {
            expect(within(teacher).getByText(summary)).toBeInTheDocument();
        } else {
            expect(within(teacher).queryByText(/^Free until/)).not.toBeInTheDocument();
        }
    });

    it('reads eligibility only for a registered teacher', () => {
        renderPricing();
        expect(ent.calls.every((id) => id === null)).toBe(true);
        cleanup();
        ent.calls = [];
        auth.signedIn = true;
        renderPricing();
        expect(ent.calls).toContain('teacher-1');
    });
});
