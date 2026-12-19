import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountPage } from '@/features/account/AccountPage';
import { clearCachedEntitlements, readCachedEntitlements } from '@/features/billing/entitlementsService';
import { LibraryShell } from '@/features/library/LibraryShell';
import { readHotEntitlements } from '@/features/library/libraryHotCache';
import { getDb } from '@/sync/db';
import type { EntitlementLimits, Entitlements } from '@/types/database';

const rpc = vi.fn();
const from = vi.fn();

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    getSupabase: () => ({ rpc, from }),
}));

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({
        session: {
            user: {
                id: 'teacher-1',
                email: 'ada@example.com',
                created_at: '2026-01-14T10:00:00Z',
                user_metadata: { display_name: 'Ada Teacher' },
            },
        },
        loading: false,
        lastEvent: null,
    }),
    isRegisteredSession: (session: unknown) => Boolean(session),
    displayNameOf: () => 'Ada Teacher',
    storedDisplayNameOf: () => 'Ada Teacher',
    updateDisplayName: vi.fn(),
    updatePassword: vi.fn(),
    signOut: vi.fn(),
    syncBeforeSignOut: vi.fn(async () => ({ pending: 0, refused: 0 })),
    userTypeOf: () => null,
}));

vi.mock('@/features/billing/billingApi', () => ({
    NoBillingAccountError: class NoBillingAccountError extends Error {},
    createPortalSession: vi.fn(),
    redirectTo: vi.fn(),
}));

vi.mock('@/features/account/offlineStorage', () => ({
    formatMegabytes: () => '0 MB',
    readOfflineStorage: vi.fn(async () => ({ scoreCount: 0, bytes: 0 })),
    clearOfflineStorage: vi.fn(async () => undefined),
}));

vi.mock('@/features/billing/StudioSeats', () => ({
    StudioSeats: () => <div data-testid="studio-seats" />,
}));

vi.mock('@/features/billing/PricingDialog', () => ({
    PricingDialog: () => <div data-testid="pricing-dialog" />,
}));

vi.mock('@/features/install/installSurface', () => ({
    resolveInstallSurface: () => 'other',
}));

const UNLIMITED_LIMITS: EntitlementLimits = {
    cloud_scores: -1,
    omr_runs: -1,
    vision_reads: -1,
    smart_imports: -1,
    pdf_exports: -1,
    students: -1,
};

const activeTeacher = (): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'teacher',
    status: 'active',
    source: 'subscription',
    current_period_end: '2027-02-01T12:00:00Z',
    cancel_at_period_end: false,
    trial_end: null,
    trial_eligible: false,
    limits: UNLIMITED_LIMITS,
});

const trialingTeacher = (): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'teacher',
    status: 'trialing',
    source: 'subscription',
    current_period_end: '2027-01-15T12:00:00Z',
    cancel_at_period_end: false,
    trial_end: '2027-01-15T12:00:00Z',
    trial_eligible: false,
    limits: UNLIMITED_LIMITS,
});

const cancellingTeacher = (status: 'trialing' | 'active', periodEnd: string): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'teacher',
    status,
    source: 'subscription',
    current_period_end: periodEnd,
    cancel_at_period_end: true,
    trial_recorded: status === 'trialing',
    trial_end: status === 'trialing' ? periodEnd : null,
    trial_eligible: false,
    limits: UNLIMITED_LIMITS,
});

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const renderShellAndAccount = (entry = '/search') =>
    render(
        <MemoryRouter initialEntries={[entry]}>
            <Routes>
                <Route element={<LibraryShell />}>
                    <Route path="/search" element={<div>search page</div>} />
                    <Route path="/account" element={<AccountPage />} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );

beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    await clearCachedEntitlements('teacher-1');
    from.mockReturnValue({
        select: () => ({
            eq: async () => ({ data: [], error: null }),
        }),
    });
});

afterEach(async () => {
    vi.restoreAllMocks();
    await clearCachedEntitlements('teacher-1');
    window.localStorage.clear();
});

describe('LibraryShell + AccountPage entitlement fallback sync', { timeout: 15_000 }, () => {
    it('keeps the active Teacher badge when AccountPage hits a network error before the shell read resolves', async () => {
        const user = userEvent.setup();
        const firstCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
        let calls = 0;
        rpc.mockImplementation((name: string) => {
            if (name !== 'get_entitlements') {
                return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
            }
            calls += 1;
            if (calls === 1) {
                return firstCall.promise;
            }
            return Promise.reject(new TypeError('Failed to fetch'));
        });

        renderShellAndAccount('/search');
        expect(await screen.findByText('search page')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Account' }));

        expect(await screen.findByText(/Free plan/)).toBeInTheDocument();

        firstCall.resolve({ data: activeTeacher(), error: null });

        await waitFor(async () => {
            expect(readHotEntitlements('teacher-1')?.tier).toBe('teacher');
            expect((await readCachedEntitlements('teacher-1'))?.tier).toBe('teacher');
        });

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        const menu = await screen.findByRole('menu', { name: 'Account' });
        const badge = within(menu).getByText(/^(Free|Teacher)$/);
        expect(badge.textContent).toBe('Teacher');
        expect(badge).toHaveClass('bg-accent-soft', 'text-accent');
        expect(screen.getByText(/Teacher plan/)).toBeInTheDocument();
    });

    it('lets an earlier successful conversion supersede a newer failed read that fell back to cached trialing', async () => {
        const user = userEvent.setup();
        await getDb().entitlements.put({
            userId: 'teacher-1',
            entitlements: trialingTeacher(),
            cachedAt: '2026-12-16T00:00:00Z',
        });

        const firstCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
        let calls = 0;
        rpc.mockImplementation((name: string) => {
            if (name !== 'get_entitlements') {
                return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
            }
            calls += 1;
            if (calls === 1) {
                return firstCall.promise;
            }
            return Promise.reject(new TypeError('Failed to fetch'));
        });

        renderShellAndAccount('/search');
        expect(await screen.findByText('search page')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Account' }));
        expect(await screen.findByRole('heading', { name: 'Account' })).toBeInTheDocument();

        firstCall.resolve({ data: activeTeacher(), error: null });
        await waitFor(() => expect(readHotEntitlements('teacher-1')?.status).toBe('active'));

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        const menu = await screen.findByRole('menu', { name: 'Account' });
        expect(within(menu).queryByText('Teacher · trial')).not.toBeInTheDocument();
        expect(within(menu).getByText('Teacher')).toBeInTheDocument();
    });

    it('still discards an older successful read after a newer successful read has confirmed', async () => {
        const user = userEvent.setup();
        const firstCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
        const secondCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
        let calls = 0;
        rpc.mockImplementation((name: string) => {
            if (name !== 'get_entitlements') {
                return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
            }
            calls += 1;
            return calls === 1 ? firstCall.promise : secondCall.promise;
        });

        renderShellAndAccount('/search');
        expect(await screen.findByText('search page')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Account' }));

        secondCall.resolve({ data: activeTeacher(), error: null });
        expect(await screen.findByText(/Teacher plan/)).toBeInTheDocument();

        firstCall.resolve({ data: trialingTeacher(), error: null });
        await waitFor(() => expect(calls).toBe(2));

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        const menu = await screen.findByRole('menu', { name: 'Account' });
        expect(within(menu).queryByText('Teacher · trial')).not.toBeInTheDocument();
        expect(within(menu).getByText('Teacher')).toBeInTheDocument();
    });

    it('still shows Free fallback when every entitlement read fails with empty caches', async () => {
        const user = userEvent.setup();
        rpc.mockRejectedValue(new TypeError('Failed to fetch'));

        renderShellAndAccount('/search');
        expect(await screen.findByText('search page')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Account' }));

        expect(await screen.findByText(/Free plan/)).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        const menu = await screen.findByRole('menu', { name: 'Account' });
        expect(within(menu).getByText('Free')).toBeInTheDocument();
    });

    it.each(['trialing', 'active'] as const)(
        'keeps Account on Free after expiry when an offline read falls back behind a previously confirmed cancelling %s plan',
        async (status) => {
            const periodEnd = '2027-01-15T12:00:00Z';
            const periodEndMs = Date.parse(periodEnd);
            let nowMs = periodEndMs - 60_000;
            vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

            const user = userEvent.setup();
            const accountCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
            let calls = 0;
            rpc.mockImplementation((name: string) => {
                if (name !== 'get_entitlements') {
                    return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
                }
                calls += 1;
                if (calls === 1) {
                    return Promise.resolve({ data: cancellingTeacher(status, periodEnd), error: null });
                }
                return accountCall.promise;
            });

            renderShellAndAccount('/search');
            expect(await screen.findByText('search page')).toBeInTheDocument();
            await waitFor(async () => {
                expect(readHotEntitlements('teacher-1')?.tier).toBe('teacher');
                expect((await readCachedEntitlements('teacher-1'))?.tier).toBe('teacher');
            });

            nowMs = periodEndMs + 60_000;

            await user.click(screen.getByRole('button', { name: /Account menu/ }));
            await user.click(await screen.findByRole('menuitem', { name: 'Account' }));
            expect(await screen.findByText(/Free plan/)).toBeInTheDocument();

            accountCall.reject(new TypeError('Failed to fetch'));

            await waitFor(async () => {
                expect(calls).toBe(2);
                expect((await readCachedEntitlements('teacher-1'))?.tier).toBe('free');
            });

            await user.click(screen.getByRole('button', { name: /Account menu/ }));
            const menu = await screen.findByRole('menu', { name: 'Account' });
            expect(screen.getByText(/Free plan/)).toBeInTheDocument();
            expect(screen.queryByText(/Teacher plan/)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /Resume subscription/i })).not.toBeInTheDocument();
            expect(within(menu).getByText('Free')).toBeInTheDocument();
            expect(within(menu).queryByText(/^Teacher( · trial)?$/)).not.toBeInTheDocument();
        },
    );

    it('keeps Account on Teacher when an offline read falls back before the confirmed period expires', async () => {
        const periodEnd = '2027-01-15T12:00:00Z';
        const periodEndMs = Date.parse(periodEnd);
        let nowMs = periodEndMs - 60_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

        const user = userEvent.setup();
        const accountCall = deferred<{ data: Entitlements | null; error: { message: string } | null }>();
        let calls = 0;
        rpc.mockImplementation((name: string) => {
            if (name !== 'get_entitlements') {
                return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
            }
            calls += 1;
            if (calls === 1) {
                return Promise.resolve({ data: cancellingTeacher('trialing', periodEnd), error: null });
            }
            return accountCall.promise;
        });

        renderShellAndAccount('/search');
        expect(await screen.findByText('search page')).toBeInTheDocument();
        await waitFor(async () => {
            expect(readHotEntitlements('teacher-1')?.tier).toBe('teacher');
            expect((await readCachedEntitlements('teacher-1'))?.tier).toBe('teacher');
        });

        nowMs = periodEndMs - 30_000;

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Account' }));
        expect(await screen.findByText(/Teacher plan/)).toBeInTheDocument();

        accountCall.reject(new TypeError('Failed to fetch'));
        await waitFor(() => expect(calls).toBe(2));

        await user.click(screen.getByRole('button', { name: /Account menu/ }));
        const menu = await screen.findByRole('menu', { name: 'Account' });
        expect(within(menu).getByText('Teacher · trial')).toBeInTheDocument();
        expect(screen.getByText(/Teacher plan/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Resume subscription/i })).toBeInTheDocument();
    });
});
