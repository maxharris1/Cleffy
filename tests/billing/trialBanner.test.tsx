import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadTrialPriceId } from '@/features/billing/planStatus';
import { TrialEndingBanner } from '@/features/billing/TrialEndingBanner';
import type { Entitlements } from '@/types/database';

vi.mock('@/features/billing/planStatus', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    loadTrialPriceId: vi.fn(async () => null),
}));

const DAY_MS = 86_400_000;
const NOW = new Date('2026-10-29T12:00:00Z');
const BANNER = /^Your Teacher trial ends/;

const memoryStorage = (): Storage => {
    const entries = new Map<string, string>();
    return {
        get length() {
            return entries.size;
        },
        key: (i: number) => [...entries.keys()][i] ?? null,
        getItem: (k: string) => entries.get(k) ?? null,
        setItem: (k: string, v: string) => void entries.set(k, String(v)),
        removeItem: (k: string) => void entries.delete(k),
        clear: () => entries.clear(),
    };
};

const endsIn = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const entitlementsFor = (overrides: Partial<Entitlements> = {}): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'teacher',
    status: 'trialing',
    source: 'subscription',
    current_period_end: endsIn(2 * DAY_MS),
    trial_end: endsIn(2 * DAY_MS),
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

const renderBanner = (entitlements: Entitlements | null | undefined, userId = 'teacher-1') =>
    render(
        <MemoryRouter>
            <TrialEndingBanner userId={userId} entitlements={entitlements} />
        </MemoryRouter>,
    );

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_MONTHLY', 'price_monthly');
    vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_ANNUAL', 'price_annual');
    vi.mocked(loadTrialPriceId).mockReset().mockResolvedValue(null);
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('TrialEndingBanner', () => {
    it.each([
        ['3 days', 3 * DAY_MS],
        ['2 days', 2 * DAY_MS],
        ['1 day', DAY_MS],
        ['a few hours', 3 * 60 * 60 * 1000],
    ])('shows with %s left on a Teacher trial', (_label, ms) => {
        const end = endsIn(ms);
        renderBanner(entitlementsFor({ trial_end: end }));

        expect(screen.getByRole('status')).toHaveTextContent(BANNER);
        expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('href', '/account');
    });

    it.each([
        ['4 days left', 4 * DAY_MS],
        ['the trial already over', -60_000],
    ])('hides with %s', (_label, ms) => {
        renderBanner(entitlementsFor({ trial_end: endsIn(ms) }));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it('hides for a trial cancelled at period end', () => {
        renderBanner(entitlementsFor({ cancel_at_period_end: true }));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it.each<[string, Entitlements | null | undefined]>([
        ['an active subscription', entitlementsFor({ status: 'active' })],
        ['a grant', entitlementsFor({ status: 'granted', source: 'grant' })],
        ['an Academy seat', entitlementsFor({ status: 'active', source: 'studio_member' })],
        ['Free', entitlementsFor({ tier: 'free', status: 'trialing' })],
        ['Student', entitlementsFor({ tier: 'student', status: 'trialing' })],
        ['no entitlements', null],
        ['entitlements still loading', undefined],
    ])('hides for %s and never looks up the price', (_label, entitlements) => {
        renderBanner(entitlements);
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
        expect(loadTrialPriceId).not.toHaveBeenCalled();
    });

    it('stays dismissed for that trial end across remounts', async () => {
        const user = userEvent.setup();
        const entitlements = entitlementsFor();
        const { unmount } = renderBanner(entitlements);

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();

        unmount();
        renderBanner(entitlements);
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it('shows again for a new trial end and for another user', async () => {
        const user = userEvent.setup();
        const { unmount } = renderBanner(entitlementsFor());
        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        unmount();

        const next = renderBanner(entitlementsFor({ trial_end: endsIn(DAY_MS) }));
        expect(screen.getByText(BANNER)).toBeInTheDocument();
        next.unmount();

        renderBanner(entitlementsFor(), 'teacher-2');
        expect(screen.getByText(BANNER)).toBeInTheDocument();
    });

    it('stays dismissed for the session when storage throws', async () => {
        const user = userEvent.setup();
        const broken = memoryStorage();
        broken.getItem = () => {
            throw new Error('denied');
        };
        broken.setItem = () => {
            throw new Error('denied');
        };
        vi.stubGlobal('localStorage', broken);
        renderBanner(entitlementsFor());

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it.each([
        ['US', 'price_monthly', '$19 + tax'],
        ['US', 'price_annual', '$190 + tax'],
        ['DE', 'price_monthly', '€21 (VAT included)'],
        ['US', 'price_unknown', 'your plan price'],
    ])('names the price for %s %s', async (country, priceId, price) => {
        localStorage.setItem('cleffy.billingCountry', country);
        vi.mocked(loadTrialPriceId).mockResolvedValue(priceId);
        const end = endsIn(2 * DAY_MS);
        const date = new Date(end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        renderBanner(entitlementsFor({ trial_end: end }));

        expect(
            await screen.findByText(
                (_content, el) =>
                    el?.tagName === 'P' &&
                    el.textContent ===
                        `Your Teacher trial ends ${date}. Keep it and you’ll pay ${price} then, or cancel from Account.`,
            ),
        ).toBeInTheDocument();
        expect(loadTrialPriceId).toHaveBeenCalledWith('teacher-1');
    });
});
