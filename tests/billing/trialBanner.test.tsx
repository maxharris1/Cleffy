import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadTrialPriceId } from '@/features/billing/planStatus';
import { TrialEndingBanner } from '@/features/billing/TrialEndingBanner';
import type { EntitlementQuote, Entitlements } from '@/types/database';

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
    trial_recorded: true,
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
    vi.mocked(loadTrialPriceId).mockReset().mockResolvedValue(null);
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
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
        renderBanner(entitlementsFor({ user_id: 'teacher-4' }), 'teacher-4');

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it('stays dismissed across remounts when storage refuses the write', async () => {
        const user = userEvent.setup();
        const full = memoryStorage();
        full.setItem = () => {
            throw new DOMException('quota', 'QuotaExceededError');
        };
        vi.stubGlobal('localStorage', full);
        const entitlements = entitlementsFor({ user_id: 'teacher-5' });
        const { unmount } = renderBanner(entitlements, 'teacher-5');

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        unmount();
        const again = renderBanner(entitlements, 'teacher-5');
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
        again.unmount();

        renderBanner(entitlementsFor({ user_id: 'teacher-5', trial_end: endsIn(DAY_MS) }), 'teacher-5');
        expect(screen.getByText(BANNER)).toBeInTheDocument();
    });

    it('stays dismissed across remounts when storage is denied outright', async () => {
        const user = userEvent.setup();
        const denied = memoryStorage();
        denied.getItem = () => {
            throw new Error('denied');
        };
        denied.setItem = () => {
            throw new Error('denied');
        };
        vi.stubGlobal('localStorage', denied);
        const entitlements = entitlementsFor({ user_id: 'teacher-3' });
        const { unmount } = renderBanner(entitlements, 'teacher-3');

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        unmount();
        renderBanner(entitlements, 'teacher-3');
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it('names the agreed charge beside the end date', () => {
        localStorage.setItem('cleffy.billingCountry', 'DE');
        const end = endsIn(2 * DAY_MS);
        const date = new Date(end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        const quote: EntitlementQuote = {
            known: true,
            amount_minor: 1900,
            currency: 'usd',
            interval: 'month',
            tax_inclusive: false,
        };
        renderBanner(entitlementsFor({ trial_end: end, quote }));

        const paragraph = screen.getByRole('status').querySelector('p');
        expect(paragraph).toHaveTextContent(
            `Your Teacher trial ends ${date}. Keep it and you’ll pay $19 a month + tax then, or cancel from Account.`,
            { normalizeWhitespace: true },
        );
        expect(paragraph?.textContent).not.toContain('€');
        expect(loadTrialPriceId).not.toHaveBeenCalled();
    });

    it.each<[string, EntitlementQuote | undefined]>([
        ['missing_terms', { known: false, reason: 'missing_terms' }],
        ['absent', undefined],
    ])('discloses uncertainty without guessing from stored country when quote is %s', (_label, quote) => {
        localStorage.setItem('cleffy.billingCountry', 'GB');
        const end = endsIn(2 * DAY_MS);
        const date = new Date(end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        renderBanner(entitlementsFor({ trial_end: end, quote }));

        const paragraph = screen.getByRole('status').querySelector('p');
        expect(paragraph).toHaveTextContent(
            `Your Teacher trial ends ${date}. We couldn’t confirm the amount you agreed to, so check Account before then, or cancel from Account.`,
            { normalizeWhitespace: true },
        );
        expect(paragraph?.textContent).not.toMatch(/[$£€]|\d+ a (month|year)/);
        expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('href', '/account');
        expect(loadTrialPriceId).not.toHaveBeenCalled();
    });

    it('hides for a cancelled trial even when agreed terms are known', () => {
        renderBanner(
            entitlementsFor({
                cancel_at_period_end: true,
                quote: {
                    known: true,
                    amount_minor: 1900,
                    currency: 'usd',
                    interval: 'month',
                    tax_inclusive: false,
                },
            }),
        );
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
        expect(loadTrialPriceId).not.toHaveBeenCalled();
    });

    it('dismisses via keyboard and stays dismissed across remounts', async () => {
        const user = userEvent.setup();
        const entitlements = entitlementsFor({
            quote: { known: true, amount_minor: 1900, currency: 'usd', interval: 'month', tax_inclusive: false },
        });
        const { unmount } = renderBanner(entitlements);

        await user.tab();
        expect(screen.getByRole('link', { name: 'Account' })).toHaveFocus();
        await user.tab();
        expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();

        unmount();
        renderBanner(entitlements);
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    // get_entitlements sets trial_end only for a subscription in billing_trials;
    // a first charge deferred to a grant's end is `trialing` with trial_end null.
    it.each<[string, Partial<Entitlements>]>([
        ['a Personal plan whose first charge waits for a grant end', { tier: 'personal', trial_end: null }],
        [
            'a Teacher plan whose first charge waits for a grant end',
            {
                trial_end: null,
                access_grant: {
                    tier: 'teacher',
                    starts_at: endsIn(-20 * DAY_MS),
                    ends_at: endsIn(2 * DAY_MS),
                    state: 'active',
                },
            },
        ],
        [
            'a Personal grant kept on Teacher',
            {
                trial_end: null,
                access_grant: {
                    tier: 'personal',
                    starts_at: endsIn(-20 * DAY_MS),
                    ends_at: endsIn(2 * DAY_MS),
                    state: 'active',
                },
            },
        ],
        ['a Teacher plan whose first charge waited for a grant since revoked', { trial_end: null, access_grant: null }],
        ['a payload from before trial_end existed', { trial_end: undefined }],
        // The RPC before 20261228120200 set trial_end = current_period_end for
        // every `trialing` row, grant-deferred first charges included, and such
        // payloads live on in the localStorage and Dexie entitlement caches.
        ['a cached payload from before trial_recorded existed, even with trial_end set', { trial_recorded: undefined }],
        ['a trial_end the server does not mark as a recorded trial', { trial_recorded: false }],
    ])('hides for %s', (_label, overrides) => {
        renderBanner(entitlementsFor(overrides));
        expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    });

    it.each<[string, Entitlements['access_grant']]>([
        ['no grant behind it', null],
        [
            'a grant waiting for the trial to end',
            { tier: 'teacher', starts_at: endsIn(2 * DAY_MS), ends_at: endsIn(32 * DAY_MS), state: 'waiting' },
        ],
    ])('still shows for a Teacher trial with %s', (_label, accessGrant) => {
        renderBanner(entitlementsFor({ access_grant: accessGrant }));
        expect(screen.getByText(BANNER)).toBeInTheDocument();
    });

    describe('as time passes without a rerender', () => {
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
            vi.setSystemTime(NOW);
        });

        it('hides once the trial end passes', () => {
            renderBanner(entitlementsFor({ trial_end: endsIn(60_000) }));
            expect(screen.getByText(BANNER)).toBeInTheDocument();

            act(() => vi.advanceTimersByTime(59_000));
            expect(screen.getByText(BANNER)).toBeInTheDocument();
            act(() => vi.advanceTimersByTime(2_000));
            expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
        });

        it('shows once the last three days begin', () => {
            renderBanner(entitlementsFor({ trial_end: endsIn(3 * DAY_MS + 60_000) }));
            expect(screen.queryByText(BANNER)).not.toBeInTheDocument();

            act(() => vi.advanceTimersByTime(59_000));
            expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
            act(() => vi.advanceTimersByTime(2_000));
            expect(screen.getByText(BANNER)).toBeInTheDocument();
        });
    });
});
