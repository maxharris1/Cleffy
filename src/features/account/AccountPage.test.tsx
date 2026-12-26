import type { UserIdentity } from '@supabase/supabase-js';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountPage } from '@/features/account/AccountPage';
import type * as OfflineStorageModule from '@/features/account/offlineStorage';
import type * as InstallSurfaceModule from '@/features/install/installSurface';
import { clearHotCaches, writeHotEntitlements } from '@/features/library/libraryHotCache';
import { LibraryShell, type LibraryOutletContext } from '@/features/library/LibraryShell';
import type * as EntitlementsServiceModule from '@/features/billing/entitlementsService';
import { agreedTrialCharge, loadTrialPriceId } from '@/features/billing/planStatus';
import { formatTrialCharge } from '@/features/billing/pricing';
import type { EntitlementLimits, EntitlementQuote, Entitlements } from '@/types/database';

const updateDisplayName = vi.fn();
const updatePassword = vi.fn();
const signOut = vi.fn();
const syncBeforeSignOut = vi.fn();
const useSession = vi.fn();

const loadUsage = vi.fn();
const clearCachedEntitlements = vi.fn();
const loadEntitlements = vi.fn();
const readCachedEntitlements = vi.fn();

const createCheckoutSession = vi.fn();
const createPortalSession = vi.fn();
const redirectTo = vi.fn();

const readOfflineStorage = vi.fn();
const clearOfflineStorage = vi.fn();
const resolveInstallSurface = vi.fn((_canPromptInstall = false): InstallSurfaceModule.InstallSurface => 'other');

/** Release flags, flipped per test; the page reads them at render. */
const flags = vi.hoisted(() => ({ playalong: false, fingering: false, printHandwriting: false }));
vi.mock('@/lib/features', () => ({ features: flags }));

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
}));

// The real session module reaches for a Supabase client at import time of its
// callers; only the pieces this page uses are stubbed, with displayNameOf and
// storedDisplayNameOf kept faithful so the avatar/initials assertions are real.
vi.mock('@/features/auth/session', () => ({
    useSession: () => useSession(),
    isRegisteredSession: (session: unknown) => Boolean(session),
    displayNameOf: (session: { user?: { email?: string; user_metadata?: Record<string, unknown> } } | null) => {
        const name = session?.user?.user_metadata?.['display_name'];
        return typeof name === 'string' ? name : (session?.user?.email ?? 'Guest');
    },
    storedDisplayNameOf: (session: { user?: { user_metadata?: Record<string, unknown> } } | null) => {
        const name = session?.user?.user_metadata?.['display_name'];
        return typeof name === 'string' ? name : '';
    },
    updateDisplayName: (...args: unknown[]) => updateDisplayName(...args),
    updatePassword: (...args: unknown[]) => updatePassword(...args),
    signOut: (...args: unknown[]) => signOut(...args),
    syncBeforeSignOut: () => syncBeforeSignOut(),
    userTypeOf: (session: { user?: { app_metadata?: Record<string, unknown> } } | null) =>
        session?.user?.app_metadata?.['user_type'] === 'student' ? 'student' : null,
}));

vi.mock('@/features/billing/entitlementsService', async () => {
    const actual = await vi.importActual<typeof EntitlementsServiceModule>('@/features/billing/entitlementsService');
    return {
        freeEntitlements: actual.freeEntitlements,
        downgradeExpired: actual.downgradeExpired,
        isFallbackEntitlements: actual.isFallbackEntitlements,
        isUnlimited: actual.isUnlimited,
        loadUsage: (...args: unknown[]) => loadUsage(...args),
        clearCachedEntitlements: (...args: unknown[]) => clearCachedEntitlements(...args),
        loadEntitlements: (...args: unknown[]) => loadEntitlements(...args),
        readCachedEntitlements: (...args: unknown[]) => readCachedEntitlements(...args),
    };
});

vi.mock(import('@/features/billing/planStatus'), async (importOriginal) => ({
    ...(await importOriginal()),
    loadTrialPriceId: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/features/billing/billingApi', () => ({
    NoBillingAccountError: class NoBillingAccountError extends Error {},
    createCheckoutSession: (...args: unknown[]) => createCheckoutSession(...args),
    createPortalSession: (...args: unknown[]) => createPortalSession(...args),
    redirectTo: (...args: unknown[]) => redirectTo(...args),
}));

// Dexie stands behind this module; the page only ever sees the two functions.
vi.mock('@/features/account/offlineStorage', async () => {
    const actual = await vi.importActual<typeof OfflineStorageModule>('@/features/account/offlineStorage');
    return {
        formatMegabytes: actual.formatMegabytes,
        readOfflineStorage: (...args: unknown[]) => readOfflineStorage(...args),
        clearOfflineStorage: (...args: unknown[]) => clearOfflineStorage(...args),
    };
});

vi.mock('@/features/billing/StudioSeats', () => ({
    StudioSeats: () => <div data-testid="studio-seats" />,
}));

vi.mock('@/features/install/installSurface', async () => {
    const actual = await vi.importActual<typeof InstallSurfaceModule>('@/features/install/installSurface');
    return {
        ...actual,
        resolveInstallSurface: (canPromptInstall?: boolean) => resolveInstallSurface(canPromptInstall),
    };
});

const FREE_LIMITS: EntitlementLimits = {
    cloud_scores: 3,
    omr_runs: 3,
    vision_reads: 5,
    smart_imports: 2,
    pdf_exports: 1,
    students: 3,
};

const entitlements = (limits: Partial<EntitlementLimits> = {}): Entitlements => ({
    user_id: 'teacher-1',
    tier: 'free',
    status: null,
    source: 'none',
    current_period_end: null,
    limits: { ...FREE_LIMITS, ...limits },
});

const sessionFor = (displayName?: string) => ({
    user: {
        id: 'teacher-1',
        email: 'ada@example.com',
        created_at: '2026-01-14T10:00:00Z',
        user_metadata: displayName === undefined ? {} : { display_name: displayName },
    },
});

const identity = (provider: string): UserIdentity => ({
    id: `${provider}-identity`,
    user_id: 'teacher-1',
    identity_id: `${provider}-identity`,
    provider,
});

const sessionSigningInWith = (...providers: string[]) => {
    const session = sessionFor();
    return { ...session, user: { ...session.user, identities: providers.map(identity) } };
};

const outletContext: LibraryOutletContext = {
    canManageStudents: true,
    userId: 'teacher-1',
    userLabel: 'Ada Teacher',
    uploadPct: null,
    uploading: false,
    onUpload: vi.fn(),
    onImportImslp: vi.fn(),
    clearUploadError: vi.fn(),
    uploadLimit: null,
    tier: 'free',
    openPricing: vi.fn(),
};

const ContextFrame = () => <Outlet context={outletContext} />;

const LocationProbe = () => <output data-testid="location">{useLocation().search}</output>;

const renderAccount = (entry = '/account') =>
    render(
        <MemoryRouter initialEntries={[entry]}>
            <Routes>
                <Route element={<ContextFrame />}>
                    <Route path="/account" element={<AccountPage />} />
                </Route>
            </Routes>
            <LocationProbe />
        </MemoryRouter>,
    );

/** Wait past the first paint: entitlements, usage and storage all resolve async. */
const renderSettled = async () => {
    const result = renderAccount();
    expect(await screen.findByRole('heading', { name: 'Account' })).toBeInTheDocument();
    return result;
};

beforeEach(() => {
    vi.clearAllMocks();
    useSession.mockReturnValue({ session: sessionFor(), loading: false, lastEvent: null });
    syncBeforeSignOut.mockResolvedValue({ pending: 0, refused: 0 });
    loadEntitlements.mockResolvedValue(entitlements());
    readCachedEntitlements.mockResolvedValue(null);
    loadUsage.mockResolvedValue({ omr_runs: 2 });
    readOfflineStorage.mockResolvedValue({ scoreCount: 4, bytes: 12_582_912 });
    clearOfflineStorage.mockResolvedValue(undefined);
    updateDisplayName.mockResolvedValue(undefined);
    updatePassword.mockResolvedValue(undefined);
    clearCachedEntitlements.mockResolvedValue(undefined);
    signOut.mockResolvedValue(undefined);
    resolveInstallSurface.mockReturnValue('other');
});

afterEach(cleanup);

describe('AccountPage', () => {
    describe('Teacher checkout', () => {
        beforeEach(() => {
            vi.stubEnv('VITE_STRIPE_PRICE_PERSONAL_MONTHLY', 'price_personal_monthly');
            vi.stubEnv('VITE_STRIPE_PRICE_PERSONAL_ANNUAL', 'price_personal_annual');
            vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_MONTHLY', 'price_teacher_monthly');
            vi.stubEnv('VITE_STRIPE_PRICE_TEACHER_ANNUAL', 'price_teacher_annual');
        });

        afterEach(() => {
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
            clearHotCaches('teacher-2');
        });

        const deferRead = () => {
            let resolve!: (value: Entitlements) => void;
            const pending = new Promise<Entitlements>((done) => {
                resolve = done;
            });
            loadEntitlements.mockClear().mockReturnValue(pending);
            return (value: Entitlements) => act(async () => resolve(value));
        };

        const chooseTeacher = async () => {
            await userEvent.click(
                await screen.findByRole('button', { name: /Choose Teacher|Start 14-day free trial/ }),
            );
        };

        const accountInLibrary = () => (
            <MemoryRouter initialEntries={['/account']}>
                <Routes>
                    <Route element={<LibraryShell />}>
                        <Route path="/account" element={<AccountPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>
        );

        const openTeacher = async () => {
            const view = render(accountInLibrary());
            await userEvent.click(await screen.findByRole('button', { name: 'Upgrade' }));
            await chooseTeacher();
            return view;
        };

        const expectHeld = async () => {
            const consent = screen.queryByRole('checkbox');
            if (consent) await userEvent.click(consent);
            const submit = screen.getByRole('button', { name: 'Continue to payment' });
            await userEvent.click(submit);
            expect(createCheckoutSession).not.toHaveBeenCalled();
            expect(consent).toBeNull();
            expect(submit).toBeDisabled();
        };

        const expectFreshReview = async (eligible: boolean) => {
            const name = eligible ? 'Start your Teacher trial' : 'Review your Teacher subscription';
            expect(await screen.findByRole('heading', { name })).toBeVisible();
            if (!eligible) expect(screen.getByText(/isn’t eligible for a free trial/)).toHaveTextContent(/pay today/);
            expect(screen.getByRole('checkbox')).not.toBeChecked();
            expect(screen.getByRole('button', { name: /^Continue to/ })).toBeDisabled();
            expect(createCheckoutSession).not.toHaveBeenCalled();
        };

        it('holds payment on a failed check and offers a fresh trial after retry', async () => {
            loadEntitlements.mockRejectedValue(new Error('offline'));
            await openTeacher();
            await expectHeld();
            expect(screen.getByRole('alert')).toHaveTextContent('Nothing was charged');

            loadEntitlements.mockResolvedValue({ ...entitlements(), trial_eligible: true });
            await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
            await expectFreshReview(true);
        });

        it.each([390, 1366])('holds payment throughout a delayed focus retry at %ipx', async (width) => {
            vi.stubGlobal('innerWidth', width);
            fireEvent.resize(window);
            loadEntitlements.mockRejectedValue(new Error('offline'));
            await openTeacher();
            await expectHeld();
            const release = deferRead();
            fireEvent.focus(window);
            expect(screen.getByText('Checking for a free trial…')).toBeVisible();
            await expectHeld();
            await release({ ...entitlements(), trial_eligible: true });
            await expectFreshReview(true);
        });

        it('explains a confirmed paid offer before asking for consent', async () => {
            loadEntitlements.mockResolvedValue({ ...entitlements(), trial_eligible: false });
            await openTeacher();
            await expectFreshReview(false);
        });

        const switchBuyer = (view: ReturnType<typeof render>) => {
            const session = sessionFor();
            session.user.id = 'teacher-2';
            useSession.mockReturnValue({ session, loading: false, lastEvent: null });
            view.rerender(accountInLibrary());
        };

        it.each([false, true])(
            'discards the previous buyer’s consent and late answer (%s) on a cache miss',
            async (firstEligible) => {
                const first = { ...entitlements(), trial_eligible: firstEligible };
                const second = { ...entitlements(), user_id: 'teacher-2', trial_eligible: !firstEligible };
                loadEntitlements.mockResolvedValue(first);
                const view = await openTeacher();
                await userEvent.click(screen.getByRole('checkbox'));
                expect(screen.getByRole('button', { name: /^Continue to/ })).toBeEnabled();
                const releaseFirst = deferRead();
                fireEvent.focus(window);
                expect(loadEntitlements).toHaveBeenCalledWith(first.user_id);

                const releaseSecond = deferRead();
                switchBuyer(view);
                expect(loadEntitlements).toHaveBeenCalledWith(second.user_id);
                expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
                await releaseFirst(first);
                expect(screen.getByText('Loading your account…')).toBeVisible();
                expect(screen.queryByRole('button', { name: /^Continue to/ })).not.toBeInTheDocument();
                expect(createCheckoutSession).not.toHaveBeenCalled();

                await releaseSecond(second);
                await chooseTeacher();
                await expectFreshReview(second.trial_eligible);
                await userEvent.click(screen.getByRole('checkbox'));
                await userEvent.click(screen.getByRole('button', { name: /^Continue to/ }));
                expect(createCheckoutSession).toHaveBeenCalledTimes(1);
                const [price, consent] = createCheckoutSession.mock.calls[0]!;
                expect(price).toBe('price_teacher_annual');
                expect(consent.trial).toBe(second.trial_eligible ? true : undefined);
            },
        );

        it('requires fresh consent even when both buyers have the same trial offer', async () => {
            const trial = { ...entitlements(), trial_eligible: true };
            loadEntitlements.mockResolvedValue(trial);
            const view = await openTeacher();
            await userEvent.click(screen.getByRole('checkbox'));
            expect(screen.getByRole('checkbox')).toBeChecked();

            const second = { ...trial, user_id: 'teacher-2' };
            writeHotEntitlements(second.user_id, second);
            loadEntitlements.mockResolvedValue(second);
            switchBuyer(view);
            expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
            await chooseTeacher();
            await expectFreshReview(true);
        });
    });

    it('shows the email and an avatar built from it when no name is set', async () => {
        await renderSettled();

        // Exactly once: with no name to show, the address IS the headline, and
        // repeating it under an "Email" label would just be the same fact twice.
        expect(screen.getAllByText('ada@example.com')).toHaveLength(1);
        // initialsOf falls back to the local part of the address.
        expect(screen.getByText('AD')).toBeInTheDocument();
        // Locale decides the month's spelling; the year is the part under test.
        expect(screen.getByText(/^Member since .*2026$/)).toBeInTheDocument();
        expect(screen.getByText('ada@example.com · Free plan')).toBeInTheDocument();
    });

    it('says what signing out removes from this device and that unsaved changes upload first', async () => {
        await renderSettled();

        expect(
            screen.queryByText(
                'Signing out removes your cached plan, downloaded scores and the offline copy of your marks from this device. Everything stays in your account; changes not yet saved to it are uploaded first.',
            ),
        ).toBeInTheDocument();
    });

    it('stacks Sign out under the title, aligned to its left edge, until the head is wide enough to sit it on the right', async () => {
        await renderSettled();

        const note = screen.getByText(/^Signing out removes your cached plan/);
        const column = note.parentElement!;
        expect(column).toContainElement(screen.getByRole('button', { name: 'Sign out' }));
        expect(column).toHaveClass('items-start', 'lg:items-end');
        expect(column).not.toHaveClass('sm:items-end');
        expect(note).toHaveClass('lg:text-right');
        expect(note).not.toHaveClass('sm:text-right');
        expect(column.parentElement).toHaveClass('w-full', 'lg:w-auto');
    });

    it('prefers the stored display name for the avatar and seeds the field with it', async () => {
        useSession.mockReturnValue({ session: sessionFor('Ada Lovelace'), loading: false, lastEvent: null });
        await renderSettled();

        expect(screen.getByText('AL')).toBeInTheDocument();
        expect(screen.getByLabelText('Display name')).toHaveValue('Ada Lovelace');
    });

    it('saves a display name through the session helper', async () => {
        const user = userEvent.setup();
        await renderSettled();

        const save = screen.getByRole('button', { name: 'Save name' });
        expect(save).toBeDisabled();

        await user.type(screen.getByLabelText('Display name'), 'Ada Lovelace');
        expect(save).toBeEnabled();
        await user.click(save);

        expect(updateDisplayName).toHaveBeenCalledExactlyOnceWith('Ada Lovelace');
        expect(await screen.findByText('Name saved.')).toBeInTheDocument();
    });

    it('swaps Save name for Saving… in place while the name saves', async () => {
        const user = userEvent.setup();
        updateDisplayName.mockReturnValue(new Promise(() => undefined));
        await renderSettled();

        await user.type(screen.getByLabelText('Display name'), 'Ada Lovelace');
        await user.click(screen.getByRole('button', { name: 'Save name' }));

        const saving = screen.getByRole('button', { name: 'Saving…' });
        expect(saving).toBeDisabled();
        expect(within(saving).getByText('Save name')).toHaveAttribute('aria-hidden', 'true');
    });

    it('refuses a mismatched password without calling the session helper', async () => {
        const user = userEvent.setup();
        await renderSettled();

        await user.type(screen.getByLabelText('New password'), 'correct-horse-1');
        await user.type(screen.getByLabelText('Confirm new password'), 'correct-hoarse-1');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(await screen.findByText('Those two passwords do not match.')).toBeInTheDocument();
        expect(updatePassword).not.toHaveBeenCalled();
    });

    it('refuses a password under the minimum length', async () => {
        const user = userEvent.setup();
        await renderSettled();

        await user.type(screen.getByLabelText('New password'), 'short');
        await user.type(screen.getByLabelText('Confirm new password'), 'short');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(await screen.findByText('Password must be at least 8 characters.')).toBeInTheDocument();
        expect(updatePassword).not.toHaveBeenCalled();
    });

    it('refuses a password without both a letter and a number, as Supabase Auth would', async () => {
        const user = userEvent.setup();
        await renderSettled();

        await user.type(screen.getByLabelText('New password'), 'correct-horse');
        await user.type(screen.getByLabelText('Confirm new password'), 'correct-horse');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(
            await screen.findByText('Password must include at least one letter and one number.'),
        ).toBeInTheDocument();
        expect(updatePassword).not.toHaveBeenCalled();
    });

    it('words a server refusal instead of passing the raw Auth message through', async () => {
        const user = userEvent.setup();
        updatePassword.mockRejectedValueOnce(
            Object.assign(new Error('New password should be different from the old password.'), {
                code: 'same_password',
            }),
        );
        await renderSettled();

        await user.type(screen.getByLabelText('New password'), 'correct-horse-1');
        await user.type(screen.getByLabelText('Confirm new password'), 'correct-horse-1');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(await screen.findByText('Choose a password different from your current one.')).toBeInTheDocument();
    });

    it('changes the password once and clears both fields', async () => {
        const user = userEvent.setup();
        await renderSettled();

        const next = screen.getByLabelText('New password');
        const confirm = screen.getByLabelText('Confirm new password');
        await user.type(next, 'correct-horse-1');
        await user.type(confirm, 'correct-horse-1');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(updatePassword).toHaveBeenCalledExactlyOnceWith('correct-horse-1');
        expect(await screen.findByText('Password changed.')).toBeInTheDocument();
        expect(next).toHaveValue('');
        expect(confirm).toHaveValue('');
    });

    it.each([
        ['google', 'Google'],
        ['azure', 'Microsoft'],
    ])('offers no password form to an account that signs in only with %s', async (provider, label) => {
        useSession.mockReturnValue({ session: sessionSigningInWith(provider), loading: false, lastEvent: null });
        await renderSettled();

        expect(screen.queryByRole('heading', { name: 'Change password' })).not.toBeInTheDocument();
        expect(screen.queryByLabelText('New password')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Confirm new password')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Change password' })).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Password' })).toBeInTheDocument();
        expect(
            screen.getByText(`You sign in with ${label}, so this account has no Cleffy password.`),
        ).toBeInTheDocument();
    });

    it('reopens the delete dialog on return from confirming with Google, and drops the marker from the address', async () => {
        const amr = [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) - 10 }];
        const payload = Buffer.from(JSON.stringify({ sub: 'teacher-1', amr })).toString('base64url');
        useSession.mockReturnValue({
            session: { ...sessionSigningInWith('google'), access_token: `e30.${payload}.signature` },
            loading: false,
            lastEvent: null,
        });
        renderAccount('/account?reauth=delete');

        const dialog = await screen.findByRole('dialog', { name: 'Delete your account?' });
        expect(within(dialog).getByLabelText('Type DELETE to confirm')).toBeInTheDocument();
        await waitFor(() => expect(screen.getByTestId('location')).toBeEmptyDOMElement());
    });

    it('keeps the password form for an account with an email identity beside Google', async () => {
        useSession.mockReturnValue({
            session: sessionSigningInWith('email', 'google'),
            loading: false,
            lastEvent: null,
        });
        const user = userEvent.setup();
        await renderSettled();

        await user.type(screen.getByLabelText('New password'), 'short');
        await user.type(screen.getByLabelText('Confirm new password'), 'short');
        await user.click(screen.getByRole('button', { name: 'Change password' }));

        expect(await screen.findByText('Password must be at least 8 characters.')).toBeInTheDocument();
        expect(updatePassword).not.toHaveBeenCalled();
    });

    it('meters a capped allowance and writes "unlimited" with no bar for an uncapped one', async () => {
        loadEntitlements.mockResolvedValue(entitlements({ smart_imports: -1 }));
        loadUsage.mockResolvedValue({ pdf_exports: 1 });
        await renderSettled();

        expect(await screen.findByText('unlimited')).toBeInTheDocument();
        // Two capped metered rows remain; the unlimited one contributes no bar.
        await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(2));
        expect(
            screen.queryByRole('progressbar', { name: 'Imports from Find a score used this month' }),
        ).not.toBeInTheDocument();
        expect(screen.getByRole('progressbar', { name: 'PDF exports used this month' })).toBeInTheDocument();
        expect(screen.getByRole('progressbar', { name: 'AI page reads used this month' })).toBeInTheDocument();
    });

    describe('plan period', () => {
        const endsAt = '2026-11-08T12:00:00Z';
        const paid = (over: Partial<Entitlements>): Entitlements => ({
            ...entitlements({ cloud_scores: -1, pdf_exports: -1 }),
            tier: 'personal',
            status: 'active',
            source: 'subscription',
            current_period_end: endsAt,
            ...over,
        });

        it('says a renewing plan renews', async () => {
            loadEntitlements.mockResolvedValue(paid({ cancel_at_period_end: false }));
            await renderSettled();

            expect(await screen.findByText(`Renews ${new Date(endsAt).toLocaleDateString()}`)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Manage subscription' })).toBeInTheDocument();
            expect(screen.queryByText(/time from Max starts on/)).not.toBeInTheDocument();
        });

        it('shows 100 days of free Teacher access and opens pricing without subscription controls', async () => {
            const user = userEvent.setup();
            const now = Date.now();
            const end = new Date(now + 100 * 86_400_000);
            const date = end.toLocaleDateString();
            const shortDate = end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
            loadEntitlements.mockResolvedValue(
                paid({
                    tier: 'teacher',
                    source: 'grant',
                    status: 'granted',
                    current_period_end: end.toISOString(),
                    access_grant: {
                        tier: 'teacher',
                        state: 'active',
                        starts_at: new Date(now).toISOString(),
                        ends_at: end.toISOString(),
                    },
                }),
            );
            await renderSettled();

            expect(screen.getByRole('heading', { name: 'Teacher Free access' })).toBeInTheDocument();
            expect(screen.getByText('Free access')).toBeInTheDocument();
            expect(screen.getByText(/\$/)).toHaveTextContent(/^\$0$/);
            expect(screen.getByText(`until ${date} · a gift from Max`)).toBeInTheDocument();
            expect(
                screen.getByText('Everything in Teacher. No card on file, and nothing will be charged.'),
            ).toBeInTheDocument();
            expect(screen.getByText('100 days left')).toBeInTheDocument();
            expect(
                screen.getByText(
                    `If you add a card now, the first charge is on ${date}, when your free time ends. Without a card, you move to Free then and keep every score: anything over the Free limit is archived, still viewable and exportable.`,
                ),
            ).toBeInTheDocument();
            expect(screen.queryByText(/^Renews/)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^(Manage|Resume) subscription$/ })).not.toBeInTheDocument();
            expect(screen.queryByRole('link', { name: 'Cancel subscription' })).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: `Keep Teacher after ${shortDate}` }));
            expect(await screen.findByRole('dialog', { name: 'Plans' })).toBeVisible();
            expect(createPortalSession).not.toHaveBeenCalled();
        });

        it('shows a waiting grant start date under the unchanged paid plan', async () => {
            const startsAt = '2026-11-09T12:00:00Z';
            loadEntitlements.mockResolvedValue(
                paid({
                    tier: 'teacher',
                    access_grant: {
                        tier: 'teacher',
                        state: 'waiting',
                        starts_at: startsAt,
                        ends_at: '2027-05-09T12:00:00Z',
                    },
                }),
            );
            await renderSettled();

            expect(
                screen.getByText(
                    `Free Teacher time from Max starts on ${new Date(startsAt).toLocaleDateString()}, when this plan ends.`,
                ),
            ).toBeInTheDocument();
            expect(screen.getByText('Teacher')).toBeInTheDocument();
            expect(screen.getByText(`Renews ${new Date(endsAt).toLocaleDateString()}`)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Change plan' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Manage subscription' })).toBeInTheDocument();
            expect(screen.getByRole('link', { name: 'Cancel subscription' })).toBeInTheDocument();
            expect(screen.queryByText('Free access')).not.toBeInTheDocument();
            expect(screen.queryByText('$0')).not.toBeInTheDocument();
        });

        it('says a plan cancelled at period end ends then, and offers to resume it in the portal', async () => {
            const user = userEvent.setup();
            createPortalSession.mockResolvedValue('https://billing.stripe.com/session');
            loadEntitlements.mockResolvedValue(paid({ cancel_at_period_end: true }));
            await renderSettled();

            expect(await screen.findByText(/^Ends .* your plan won’t renew/)).toBeInTheDocument();
            expect(screen.queryByText(/^Renews/)).not.toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: 'Resume subscription' }));
            expect(createPortalSession).toHaveBeenCalledTimes(1);
            expect(redirectTo).toHaveBeenCalledWith('https://billing.stripe.com/session');
        });

        describe('agreedTrialCharge', () => {
            it.each<[string, EntitlementQuote, 'monthly' | 'annual', 'usd' | 'eur' | 'gbp', string]>([
                [
                    'USD monthly',
                    { known: true, amount_minor: 1900, currency: 'usd', interval: 'month', tax_inclusive: false },
                    'monthly',
                    'usd',
                    '$19 a month + tax',
                ],
                [
                    'USD annual',
                    { known: true, amount_minor: 19000, currency: 'usd', interval: 'year', tax_inclusive: false },
                    'annual',
                    'usd',
                    '$190 a year + tax',
                ],
                [
                    'EUR monthly',
                    { known: true, amount_minor: 2100, currency: 'eur', interval: 'month', tax_inclusive: true },
                    'monthly',
                    'eur',
                    '€21 a month (VAT included)',
                ],
                [
                    'EUR annual',
                    { known: true, amount_minor: 21000, currency: 'eur', interval: 'year', tax_inclusive: true },
                    'annual',
                    'eur',
                    '€210 a year (VAT included)',
                ],
                [
                    'GBP monthly',
                    { known: true, amount_minor: 1800, currency: 'gbp', interval: 'month', tax_inclusive: true },
                    'monthly',
                    'gbp',
                    '£18 a month (VAT included)',
                ],
                [
                    'GBP annual',
                    { known: true, amount_minor: 18000, currency: 'gbp', interval: 'year', tax_inclusive: true },
                    'annual',
                    'gbp',
                    '£180 a year (VAT included)',
                ],
            ])('formats %s identically to formatTrialCharge', (_label, quote, interval, currency, expected) => {
                expect(agreedTrialCharge(quote)).toBe(expected);
                expect(agreedTrialCharge(quote)).toBe(formatTrialCharge(interval, currency));
            });

            it.each<[string, EntitlementQuote | undefined]>([
                ['absent', undefined],
                ['missing_terms', { known: false, reason: 'missing_terms' }],
                ['no_subscription', { known: false, reason: 'no_subscription' }],
                ['not_renewing', { known: false, reason: 'not_renewing' }],
            ])('returns null when the quote is %s', (_label, quote) => {
                expect(agreedTrialCharge(quote)).toBeNull();
            });
        });

        describe('Teacher trial', () => {
            const trialEnd = '2026-11-03T12:00:00Z';
            const date = new Date(trialEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
            const usdMonthlyQuote: EntitlementQuote = {
                known: true,
                amount_minor: 1900,
                currency: 'usd',
                interval: 'month',
                tax_inclusive: false,
            };

            beforeEach(() => {
                vi.setSystemTime(new Date('2026-10-29T12:00:00Z'));
                loadEntitlements.mockResolvedValue(
                    paid({
                        tier: 'teacher',
                        status: 'trialing',
                        trial_recorded: true,
                        trial_end: trialEnd,
                        quote: usdMonthlyQuote,
                    }),
                );
            });

            afterEach(() => {
                vi.useRealTimers();
                localStorage.removeItem('cleffy.billingCountry');
            });

            it.each<[string, EntitlementQuote, string]>([
                ['USD monthly', usdMonthlyQuote, '$19 a month + tax'],
                [
                    'USD annual',
                    { known: true, amount_minor: 19000, currency: 'usd', interval: 'year', tax_inclusive: false },
                    '$190 a year + tax',
                ],
                [
                    'EUR monthly',
                    { known: true, amount_minor: 2100, currency: 'eur', interval: 'month', tax_inclusive: true },
                    '€21 a month (VAT included)',
                ],
                [
                    'GBP annual',
                    { known: true, amount_minor: 18000, currency: 'gbp', interval: 'year', tax_inclusive: true },
                    '£180 a year (VAT included)',
                ],
            ])('shows the end date and agreed charge for %s', async (_label, quote, charge) => {
                loadEntitlements.mockResolvedValue(
                    paid({ tier: 'teacher', status: 'trialing', trial_recorded: true, trial_end: trialEnd, quote }),
                );
                await renderSettled();

                expect(
                    await screen.findByText(
                        `Your free trial ends on ${date}. We’ll charge ${charge} that day, unless you cancel first.`,
                    ),
                ).toBeInTheDocument();
                expect(screen.getByText('Trial · 5 days left')).toBeInTheDocument();
                expect(screen.queryByText('Current plan')).not.toBeInTheDocument();
                expect(screen.queryByText(/^Ends .* your plan won’t renew/)).not.toBeInTheDocument();
                expect(loadTrialPriceId).not.toHaveBeenCalled();
            });

            it('keeps the agreed charge after browsing another region', async () => {
                localStorage.setItem('cleffy.billingCountry', 'GB');
                loadEntitlements.mockResolvedValue(
                    paid({
                        tier: 'teacher',
                        status: 'trialing',
                        trial_recorded: true,
                        trial_end: trialEnd,
                        quote: usdMonthlyQuote,
                    }),
                );
                await renderSettled();

                const notice = await screen.findByText(
                    `Your free trial ends on ${date}. We’ll charge $19 a month + tax that day, unless you cancel first.`,
                );
                expect(notice).toBeInTheDocument();
                expect(notice).not.toHaveTextContent(/£/);
                expect(loadTrialPriceId).not.toHaveBeenCalled();
            });

            it.each<[string, EntitlementQuote | undefined]>([
                ['missing_terms', { known: false, reason: 'missing_terms' }],
                ['absent', undefined],
            ])('discloses uncertainty without guessing from stored country when quote is %s', async (_label, quote) => {
                localStorage.setItem('cleffy.billingCountry', 'GB');
                loadEntitlements.mockResolvedValue(
                    paid({ tier: 'teacher', status: 'trialing', trial_recorded: true, trial_end: trialEnd, quote }),
                );
                await renderSettled();

                const notice = await screen.findByText(
                    `Your free trial ends on ${date}. We couldn’t confirm the amount you agreed to, so Manage billing shows the charge. Cancel before then and you won’t be charged.`,
                );
                expect(notice).toBeInTheDocument();
                expect(notice.textContent).not.toMatch(/[$£€]|\d+ a (month|year)/);
                expect(screen.getByText('Trial · 5 days left')).toBeInTheDocument();
                expect(loadTrialPriceId).not.toHaveBeenCalled();
            });

            it('shows the last day, links to cancellation and opens the billing portal', async () => {
                vi.setSystemTime(new Date('2026-11-02T12:00:00Z'));
                const user = userEvent.setup();
                createPortalSession.mockResolvedValue('https://billing.stripe.com/session');
                await renderSettled();

                expect(await screen.findByText('Trial · 1 day left')).toBeInTheDocument();
                expect(screen.getByRole('link', { name: 'Cancel trial' })).toHaveAttribute('href', '/cancel');
                expect(screen.queryByRole('button', { name: 'Resume subscription' })).not.toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: 'Manage billing' }));
                expect(createPortalSession).toHaveBeenCalledTimes(1);
                expect(redirectTo).toHaveBeenCalledWith('https://billing.stripe.com/session');
            });

            it('explains the move to Free after cancellation and offers to resume in the portal', async () => {
                const user = userEvent.setup();
                createPortalSession.mockResolvedValue('https://billing.stripe.com/session');
                loadEntitlements.mockResolvedValue(
                    paid({
                        tier: 'teacher',
                        status: 'trialing',
                        trial_recorded: true,
                        trial_end: trialEnd,
                        cancel_at_period_end: true,
                        quote: usdMonthlyQuote,
                    }),
                );
                await renderSettled();

                const notice = await screen.findByText(
                    `Your trial ends on ${date}. You won’t be charged, and your account moves to Free that day.`,
                );
                expect(notice).toBeInTheDocument();
                expect(notice.textContent).not.toMatch(/We’ll charge|[$£€]|\d+ a (month|year)/);
                expect(screen.getByText('Trial · 5 days left')).toBeInTheDocument();
                expect(screen.queryByText(/^Ends|^Renews/)).not.toBeInTheDocument();
                expect(screen.queryByText('Cancel trial')).not.toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: 'Resume subscription' }));
                expect(createPortalSession).toHaveBeenCalledTimes(1);
                expect(redirectTo).toHaveBeenCalledWith('https://billing.stripe.com/session');
            });
        });

        describe('deferred first charge', () => {
            const firstCharge = '2026-11-20T12:00:00Z';
            const deferred = (over: Partial<Entitlements>) =>
                paid({ tier: 'teacher', status: 'trialing', current_period_end: firstCharge, ...over });

            const expectNoTrial = () => {
                expect(screen.queryByText(/^Trial ·/)).not.toBeInTheDocument();
                expect(screen.queryByText(/free trial ends/)).not.toBeInTheDocument();
                expect(screen.queryByText(/We’ll charge/)).not.toBeInTheDocument();
                expect(screen.queryByRole('link', { name: 'Cancel trial' })).not.toBeInTheDocument();
                expect(screen.queryByRole('button', { name: 'Manage billing' })).not.toBeInTheDocument();
                expect(loadTrialPriceId).not.toHaveBeenCalled();
            };

            it('shows a deferred first charge as a first payment without trial badge, countdown or Cancel trial', async () => {
                loadEntitlements.mockResolvedValue(
                    deferred({ trial_recorded: false, trial_end: null, access_grant: null }),
                );
                await renderSettled();

                expect(
                    await screen.findByText(
                        `Your first payment is due on ${new Date(firstCharge).toLocaleDateString()}.`,
                    ),
                ).toBeInTheDocument();
                expect(screen.getByText('Current plan')).toBeInTheDocument();
                const actions = screen.getByRole('button', { name: 'Change plan' }).parentElement!;
                expect(
                    within(actions)
                        .getAllByRole('button')
                        .map((b) => b.textContent),
                ).toEqual(['Change plan', 'Manage subscription']);
                expect(within(actions).queryAllByRole('link')).toHaveLength(0);
                expect(screen.getByRole('link', { name: 'Cancel subscription' })).toBeInTheDocument();
                expectNoTrial();
            });

            it('discloses uncertainty for a trialing payload without trial_recorded', async () => {
                loadEntitlements.mockResolvedValue(deferred({ trial_end: firstCharge }));
                await renderSettled();

                expect(
                    await screen.findByText(
                        `Your next payment is due on ${new Date(firstCharge).toLocaleDateString()}. We couldn’t confirm whether this period is a free trial, so Manage subscription has the details.`,
                    ),
                ).toBeInTheDocument();
                expect(screen.getByText('Current plan')).toBeInTheDocument();
                expect(screen.getByRole('button', { name: 'Manage subscription' })).toBeInTheDocument();
                expect(screen.getByRole('link', { name: 'Cancel subscription' })).toBeInTheDocument();
                expectNoTrial();
            });
        });

        it('updates the LibraryShell account-menu badge when AccountPage confirms a trial converted to active', async () => {
            const user = userEvent.setup();
            const trialEnd = '2026-10-01T12:00:00Z';
            const nextRenewal = '2026-11-01T12:00:00Z';
            const unlimitedLimits: EntitlementLimits = {
                cloud_scores: -1,
                omr_runs: -1,
                vision_reads: -1,
                smart_imports: -1,
                pdf_exports: -1,
                students: -1,
            };
            const trialingTeacher = paid({
                tier: 'teacher',
                status: 'trialing',
                trial_recorded: true,
                trial_end: trialEnd,
                current_period_end: trialEnd,
                cancel_at_period_end: false,
                limits: unlimitedLimits,
            });
            const activeTeacher = paid({
                tier: 'teacher',
                status: 'active',
                trial_end: null,
                current_period_end: nextRenewal,
                cancel_at_period_end: false,
                limits: unlimitedLimits,
            });

            const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-25T12:00:00Z'));
            loadEntitlements.mockResolvedValueOnce(trialingTeacher).mockResolvedValueOnce(activeTeacher);

            try {
                render(
                    <MemoryRouter initialEntries={['/students']}>
                        <Routes>
                            <Route element={<LibraryShell />}>
                                <Route path="/students" element={<div>students page</div>} />
                                <Route path="/account" element={<AccountPage />} />
                            </Route>
                        </Routes>
                    </MemoryRouter>,
                );

                expect(await screen.findByText('students page')).toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: /Account menu/ }));
                const initialBadge = await screen.findByText('Teacher · trial');
                expect(initialBadge).toHaveClass('bg-rose-100!', 'text-rose-800!');

                nowSpy.mockReturnValue(Date.parse('2026-10-02T12:00:00Z'));
                await user.click(screen.getByRole('menuitem', { name: 'Account' }));

                expect(
                    await screen.findByText(`Renews ${new Date(nextRenewal).toLocaleDateString()}`),
                ).toBeInTheDocument();

                await user.click(screen.getByRole('button', { name: /Account menu/ }));
                const menu = await screen.findByRole('menu', { name: 'Account' });
                expect(within(menu).queryByText('Teacher · trial')).not.toBeInTheDocument();
                const updatedBadge = within(menu).getByText('Teacher');
                expect(updatedBadge).toHaveClass('bg-accent-soft', 'text-accent');
                expect(updatedBadge).not.toHaveClass('bg-rose-100!');
            } finally {
                nowSpy.mockRestore();
            }
        });

        it('keeps the trial badge in LibraryShell when AccountPage confirms the subscription is still trialing', async () => {
            const user = userEvent.setup();
            const trialEnd = '2026-10-15T12:00:00Z';
            const trialingTeacher = paid({
                tier: 'teacher',
                status: 'trialing',
                trial_recorded: true,
                trial_end: trialEnd,
                current_period_end: trialEnd,
                cancel_at_period_end: false,
                limits: {
                    cloud_scores: -1,
                    omr_runs: -1,
                    vision_reads: -1,
                    smart_imports: -1,
                    pdf_exports: -1,
                    students: -1,
                },
            });
            loadEntitlements.mockResolvedValue(trialingTeacher);

            render(
                <MemoryRouter initialEntries={['/students']}>
                    <Routes>
                        <Route element={<LibraryShell />}>
                            <Route path="/students" element={<div>students page</div>} />
                            <Route path="/account" element={<AccountPage />} />
                        </Route>
                    </Routes>
                </MemoryRouter>,
            );

            expect(await screen.findByText('students page')).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: /Account menu/ }));
            expect(await screen.findByText('Teacher · trial')).toBeInTheDocument();

            await user.click(screen.getByRole('menuitem', { name: 'Account' }));
            expect(await screen.findByRole('heading', { name: 'Account' })).toBeInTheDocument();

            await user.click(screen.getByRole('button', { name: /Account menu/ }));
            const menu = await screen.findByRole('menu', { name: 'Account' });
            const badge = within(menu).getByText('Teacher · trial');
            expect(badge).toHaveClass('bg-rose-100!', 'text-rose-800!');
        });

        it("tells a seated teacher their academy's plan is ending, with nothing of theirs to resume", async () => {
            loadEntitlements.mockResolvedValue(
                paid({ tier: 'academy', source: 'studio_member', cancel_at_period_end: true }),
            );
            await renderSettled();

            expect(await screen.findByText(/^Your academy’s plan ends/)).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Resume subscription' })).not.toBeInTheDocument();
        });

        it('reads entitlements from a server without the flag as renewing', async () => {
            loadEntitlements.mockResolvedValue(paid({}));
            await renderSettled();
            expect(await screen.findByText(/^Renews /)).toBeInTheDocument();
        });
    });

    it('fills a meter in proportion to what was used', async () => {
        loadUsage.mockResolvedValue({ smart_imports: 1 });
        await renderSettled();

        // smart_imports (imports from Find a score): 1 of 2.
        const bar = await screen.findByRole('progressbar', { name: 'Imports from Find a score used this month' });
        expect(bar).toHaveAttribute('aria-valuenow', '50');
        expect(screen.getByText('1 of 2 used this month')).toBeInTheDocument();
    });

    it('shows no allowance for play-along or fingering while those features are switched off', async () => {
        await renderSettled();

        await waitFor(() => expect(screen.getAllByRole('progressbar')).toHaveLength(3));
        expect(screen.queryByText('Play-along analyses')).not.toBeInTheDocument();
        expect(screen.queryByText(/play-along|fingering/i)).not.toBeInTheDocument();
        expect(screen.getByText(/Annotation is unlimited on every plan/)).toBeInTheDocument();
    });

    it('meters play-along again, and names the fingering optimizer, in a build that ships them', async () => {
        flags.playalong = true;
        flags.fingering = true;
        try {
            await renderSettled();

            // omr_runs: 2 of 3.
            const bar = await screen.findByRole('progressbar', { name: 'Play-along analyses used this month' });
            expect(bar).toHaveAttribute('aria-valuenow', '67');
            expect(screen.getAllByRole('progressbar')).toHaveLength(4);
            expect(screen.getByText(/fingering optimizer are unlimited/)).toBeInTheDocument();
        } finally {
            flags.playalong = false;
            flags.fingering = false;
        }
    });

    it('reports what this device is holding', async () => {
        await renderSettled();
        expect(await screen.findByText(/4 scores downloaded to this device, using about 12\.0 MB/)).toBeInTheDocument();
    });

    it('does not clear downloads until the confirmation is accepted', async () => {
        const user = userEvent.setup();
        await renderSettled();

        const remove = await screen.findByRole('button', { name: 'Remove downloaded scores' });
        await waitFor(() => expect(remove).toBeEnabled());
        await user.click(remove);

        expect(await screen.findByText('Remove downloaded scores?')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(clearOfflineStorage).not.toHaveBeenCalled();

        await user.click(remove);
        readOfflineStorage.mockResolvedValue({ scoreCount: 0, bytes: 0 });
        await user.click(await screen.findByRole('button', { name: 'Remove' }));

        expect(clearOfflineStorage).toHaveBeenCalledOnce();
        expect(await screen.findByText('Downloaded scores removed.')).toBeInTheDocument();
        expect(screen.getByText('No scores are downloaded to this device yet.')).toBeInTheDocument();
    });

    it('swaps Remove downloaded scores for Removing… in place while it clears', async () => {
        const user = userEvent.setup();
        clearOfflineStorage.mockReturnValue(new Promise(() => undefined));
        await renderSettled();

        const remove = await screen.findByRole('button', { name: 'Remove downloaded scores' });
        await waitFor(() => expect(remove).toBeEnabled());
        await user.click(remove);
        await user.click(await screen.findByRole('button', { name: 'Remove' }));

        const removing = await screen.findByRole('button', { name: 'Removing…' });
        expect(removing).toBeDisabled();
        expect(within(removing).getByText('Remove downloaded scores')).toHaveAttribute('aria-hidden', 'true');
    });

    it('drops the cached plan before signing out', async () => {
        const user = userEvent.setup();
        await renderSettled();

        await user.click(screen.getByRole('button', { name: 'Sign out' }));

        await waitFor(() => expect(signOut).toHaveBeenCalledOnce());
        expect(clearCachedEntitlements).toHaveBeenCalledWith('teacher-1');
    });

    it('asks before signing out over unsynced marks, and Stay signed in keeps the session', async () => {
        const user = userEvent.setup();
        syncBeforeSignOut.mockResolvedValue({ pending: 2, refused: 0 });
        await renderSettled();

        await user.click(screen.getByRole('button', { name: 'Sign out' }));

        const dialog = await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
        expect(dialog).toHaveTextContent('You have 2 unsynced changes');
        await user.click(screen.getByRole('button', { name: 'Stay signed in' }));
        expect(signOut).not.toHaveBeenCalled();
        expect(clearCachedEntitlements).not.toHaveBeenCalled();
    });

    it('offers Add to Home Screen in Preferences', async () => {
        const user = userEvent.setup();
        await renderSettled();

        expect(screen.getByRole('heading', { name: 'Home screen' })).toBeInTheDocument();
        expect(screen.getByText(/Put your library on an iPhone or iPad like an app/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Add to Home Screen' }));
        expect(await screen.findByRole('dialog', { name: 'Add to Home Screen' })).toBeInTheDocument();
        expect(screen.getByText('On the iPhone or iPad, open cleffy.io in Safari.')).toBeInTheDocument();
    });

    it('says the library is already an app when this session is standalone', async () => {
        resolveInstallSurface.mockReturnValue('standalone');
        await renderSettled();

        expect(screen.getByRole('heading', { name: 'Home screen' })).toBeInTheDocument();
        expect(screen.getByText('The library is already running as an app on this Home Screen.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Add to Home Screen' })).not.toBeInTheDocument();
    });
});
