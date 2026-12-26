import { AuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter, useLocation } from 'react-router';
import { StrictMode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Attest16Gate } from '@/features/auth/ageCheck';
import { LoginPage } from '@/features/auth/LoginPage';
import { RegisterPage } from '@/features/auth/RegisterPage';
import type * as GoogleSignIn from '@/features/auth/googleSignIn';
import type { SignOutSyncResult } from '@/features/auth/session';
import { resetTurnstileLoaderForTests, type TurnstileRenderOptions } from '@/features/auth/turnstile';
import { GiftPage } from '@/features/billing/GiftPage';
import type * as GiftApi from '@/features/billing/giftApi';
import type { GiftAcceptResult, GiftCreate, GiftPreview } from '@/features/billing/giftApi';
import { pendingGiftToken, rememberPendingGift } from '@/features/billing/giftPending';

import { formatGrantExpiryDate } from '../../../supabase/functions/_shared/billingOutbox';

const previewGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftPreview>>());
const acceptGift = vi.hoisted(() => vi.fn<(token: string, create?: GiftCreate) => Promise<GiftAcceptResult>>());
const useSession = vi.hoisted(() => vi.fn<() => { session: Session | null; loading: boolean; lastEvent: null }>());
const signOut = vi.hoisted(() => vi.fn<() => Promise<void>>());
const syncBeforeSignOut = vi.hoisted(() => vi.fn<() => Promise<SignOutSyncResult>>());
const clearCachedEntitlements = vi.hoisted(() => vi.fn<(userId: string) => Promise<void>>());
const toastSuccess = vi.hoisted(() => vi.fn<(message: string) => void>());
const signInWithPassword = vi.hoisted(() =>
    vi.fn<(email: string, password: string, captchaToken?: string | null) => Promise<void>>(),
);
const signUpWithPassword = vi.hoisted(() =>
    vi.fn<
        (
            email: string,
            password: string,
            captchaToken: string | null | undefined,
            ageGate: Attest16Gate,
        ) => Promise<{ needsEmailConfirmation: boolean; userId: string | null }>
    >(),
);
const requestEmailSignUpCode = vi.hoisted(() => vi.fn<(email: string) => Promise<{ sessionReady: boolean }>>());
const billingCalls = vi.hoisted(() => vi.fn<(name: string) => void>());
const startGoogleSignIn = vi.hoisted(() => vi.fn<(next: string) => Promise<void>>());

vi.mock('@/features/auth/googleSignIn', async (importOriginal) => ({
    ...(await importOriginal<typeof GoogleSignIn>()),
    startGoogleSignIn: (next: string) => startGoogleSignIn(next),
}));

vi.mock('@/features/billing/giftApi', async (importOriginal) => ({
    ...(await importOriginal<typeof GiftApi>()),
    previewGift: (token: string) => previewGift(token),
    acceptGift: (token: string, create?: GiftCreate) => (create ? acceptGift(token, create) : acceptGift(token)),
}));

vi.mock('@/features/billing/billingApi', () => ({
    callEdgeFunction: () => billingCalls('callEdgeFunction'),
    createCheckoutSession: () => billingCalls('createCheckoutSession'),
    createPortalSession: () => billingCalls('createPortalSession'),
    redirectTo: () => billingCalls('redirectTo'),
}));

vi.mock('@/features/auth/session', () => ({
    useSession: () => useSession(),
    isRegisteredSession: (session: Session | null) => Boolean(session && !session.user.is_anonymous),
    signOut: () => signOut(),
    syncBeforeSignOut: () => syncBeforeSignOut(),
    signInWithPassword: (email: string, password: string, captchaToken?: string | null) =>
        signInWithPassword(email, password, captchaToken),
    signUpWithPassword: (
        email: string,
        password: string,
        captchaToken: string | null | undefined,
        ageGate: Attest16Gate,
    ) => signUpWithPassword(email, password, captchaToken, ageGate),
    requestEmailSignUpCode: (email: string) => requestEmailSignUpCode(email),
}));

vi.mock('@/features/billing/entitlementsService', () => ({
    clearCachedEntitlements: (userId: string) => clearCachedEntitlements(userId),
}));

vi.mock('@/ui/toast', () => ({
    toast: { success: (message: string) => toastSuccess(message) },
}));

const TOKEN = 'not-a-real-token';
const NOTE = 'Not you? Ask Max for a new link by replying to his message.';
const PRICE_OR_CARD = /[$€£]\s*\d|\/month|card/i;
const PRICE = /[$€£]\s*\d|\/month|per month/i;

const makeSession = (email: string, opts: { id?: string; anonymous?: boolean } = {}): Session =>
    ({
        access_token: 'test-token',
        user: {
            id: opts.id ?? 'user-1',
            email,
            is_anonymous: opts.anonymous ?? false,
        },
    }) as Session;

const LoginEcho = () => (
    <>
        <p>login page</p>
        <p data-testid="login-search">{useLocation().search}</p>
    </>
);

const GiftLocationEcho = () => {
    const { hash, search } = useLocation();
    return <p data-testid="gift-location">{`${search}${hash}`}</p>;
};

const giftRoutes = (hash: string) => (
    <MemoryRouter initialEntries={[`/gift${hash}`]}>
        <Routes>
            <Route
                path="/gift"
                element={
                    <>
                        <GiftPage />
                        <GiftLocationEcho />
                    </>
                }
            />
            <Route path="/login" element={<LoginEcho />} />
            <Route path="/library" element={<p>library page</p>} />
        </Routes>
    </MemoryRouter>
);

const renderGift = (hash = `#${TOKEN}`) => render(giftRoutes(hash));

const expectNoPriceOrCardField = () => {
    expect(document.body.textContent).not.toMatch(PRICE);
    expect(document.querySelector('iframe[src*="stripe"]')).toBeNull();
    expect(document.querySelector('input[autocomplete^="cc-"]')).toBeNull();
    expect(screen.queryByLabelText(/card/i)).toBeNull();
};

const expectDeadScreen = async (title: string) => {
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(document.body.textContent).not.toMatch(PRICE_OR_CARD);
};

const withTurnstile = () => {
    // Cloudflare's always-passes test key.
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', '1x00000000000000000000AA');
    const rendered: TurnstileRenderOptions[] = [];
    Object.assign(window, {
        turnstile: {
            render: (_host: HTMLElement, options: TurnstileRenderOptions) => {
                rendered.push(options);
                return `widget-${rendered.length}`;
            },
            remove: () => undefined,
            reset: () => undefined,
        },
    });
    return rendered;
};

const reactiveSession = () => {
    let current: Session | null = null;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
    };
    useSession.mockImplementation(() => ({
        session: useSyncExternalStore(subscribe, () => current),
        loading: false,
        lastEvent: null,
    }));
    return (next: Session) => {
        current = next;
        for (const listener of listeners) {
            listener();
        }
    };
};

const BOUND_EMAIL = 'qa-gift-invite@cleffy.test';
const ACCEPTED: GiftAcceptResult = {
    kind: 'ok',
    tier: 'teacher',
    startsAt: '2026-12-17T00:00:00Z',
    endsAt: '2027-06-15T00:00:00Z',
    waiting: false,
};

beforeEach(() => {
    useSession.mockReturnValue({ session: null, loading: false, lastEvent: null });
    signOut.mockResolvedValue(undefined);
    syncBeforeSignOut.mockResolvedValue({ pending: 0, refused: 0 });
    clearCachedEntitlements.mockResolvedValue(undefined);
    previewGift.mockResolvedValue({ kind: 'dead', state: 'invalid' });
    acceptGift.mockResolvedValue({ kind: 'unknown', cause: 'network' });
});

afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetTurnstileLoaderForTests();
    delete (window as { turnstile?: unknown }).turnstile;
    document.getElementById('cf-turnstile-script')?.remove();
    signInWithPassword.mockReset();
    signUpWithPassword.mockReset();
    requestEmailSignUpCode.mockReset();
    billingCalls.mockReset();
    previewGift.mockReset();
    acceptGift.mockReset();
    useSession.mockReset();
    signOut.mockReset();
    syncBeforeSignOut.mockReset();
    clearCachedEntitlements.mockReset();
    toastSuccess.mockReset();
    startGoogleSignIn.mockReset();
    sessionStorage.clear();
});

describe('GiftPage', () => {
    it.each(['invalid', 'revoked'] as const)('shows the no-longer-active screen for a %s invite', async (state) => {
        previewGift.mockResolvedValue({ kind: 'dead', state });
        renderGift();
        await expectDeadScreen('This invite is no longer active.');
        expect(previewGift).toHaveBeenCalledWith(TOKEN);
    });

    it('sends Sign in to /login', async () => {
        renderGift();
        await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
        expect(await screen.findByText('login page')).toBeVisible();
    });

    it.each(['', '#', '#short'])(
        'treats the fragment %j as an invalid invite without asking the server',
        async (hash) => {
            renderGift(hash);
            await expectDeadScreen('This invite is no longer active.');
            expect(previewGift).not.toHaveBeenCalled();
        },
    );

    it('explains a used invite', async () => {
        previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        renderGift();
        await expectDeadScreen('This invite has already been used');
        expect(
            screen.getByText('If you set up your account with it, sign in and your free access is there.'),
        ).toBeVisible();
    });

    it('carries a used invite through sign-in but never confirms access for another account', async () => {
        previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        const signedOut = renderGift();
        await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
        expect(screen.getByTestId('login-search')).toHaveTextContent(/^\?next=%2Fgift$/);
        expect(pendingGiftToken()).toBe(TOKEN);
        signedOut.unmount();

        useSession.mockReturnValue({ session: makeSession('other@cleffy.test'), loading: false, lastEvent: null });
        acceptGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        render(<StrictMode>{giftRoutes('')}</StrictMode>);

        await expectDeadScreen('This invite has already been used');
        expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
        expect(pendingGiftToken()).toBeNull();
        expect(clearCachedEntitlements).not.toHaveBeenCalled();
        expect(toastSuccess).not.toHaveBeenCalled();
        expect(screen.queryByText('library page')).toBeNull();
    });

    it('shows the saved start date instead of active access when the recovered gift is waiting', async () => {
        useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
        previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        acceptGift.mockResolvedValue({ ...ACCEPTED, waiting: true });
        rememberPendingGift(TOKEN);
        renderGift('');

        expect(await screen.findByText(/Your gift is saved and starts on/)).toBeVisible();
        expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
        expect(pendingGiftToken()).toBeNull();
        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it.each([
        { kind: 'unknown', cause: 'unavailable' },
        { kind: 'unknown', cause: 'network' },
        { kind: 'unknown', cause: 'malformed' },
        { kind: 'rate_limited', retryAfterSec: 30 },
    ] satisfies GiftAcceptResult[])(
        'offers one retry instead of the used screen when the signed-in check answers %o',
        async (inconclusive) => {
            useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
            previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
            let resolveRetry!: (result: GiftAcceptResult) => void;
            acceptGift.mockResolvedValueOnce(inconclusive).mockImplementationOnce(
                () =>
                    new Promise<GiftAcceptResult>((resolve) => {
                        resolveRetry = resolve;
                    }),
            );
            rememberPendingGift(TOKEN);
            render(<StrictMode>{giftRoutes('')}</StrictMode>);

            expect(
                await screen.findByText('We couldn’t finish checking your invite. Try again in a moment.'),
            ).toBeVisible();
            const retryButton = screen.getByRole('button', { name: 'Try again' });
            expect(retryButton).toBeEnabled();
            expect(screen.queryByRole('heading', { name: 'This invite has already been used' })).toBeNull();
            expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
            expect(within(screen.getByRole('main')).queryByText(/Teacher|Personal|Enjoy/i)).toBeNull();
            expectNoPriceOrCardField();

            await act(async () => {
                await Promise.resolve();
            });
            expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
            expect(pendingGiftToken()).toBeNull();
            expect(toastSuccess).not.toHaveBeenCalled();

            await userEvent.dblClick(retryButton);
            expect(acceptGift).toHaveBeenCalledTimes(2);
            expect(acceptGift).toHaveBeenLastCalledWith(TOKEN);
            expect(screen.getByText('Opening your invite…')).toBeVisible();

            await act(async () => {
                resolveRetry(ACCEPTED);
            });

            expect(await screen.findByText('library page')).toBeVisible();
            expect(acceptGift).toHaveBeenCalledTimes(2);
            expect(clearCachedEntitlements).toHaveBeenCalledWith('user-1');
            expect(toastSuccess).toHaveBeenCalledExactlyOnceWith('Teacher is on. Enjoy!');
            expect(billingCalls).not.toHaveBeenCalled();
        },
    );

    it.each([
        { kind: 'wrong_account' },
        { kind: 'dead', state: 'revoked' },
        { kind: 'refused', message: 'That “I’m human” check didn’t go through. Try it again.' },
    ] satisfies GiftAcceptResult[])(
        'keeps the used screen when the signed-in check answers definitively with %o',
        async (definitive) => {
            useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
            previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
            acceptGift.mockResolvedValueOnce(definitive);
            rememberPendingGift(TOKEN);
            render(<StrictMode>{giftRoutes('')}</StrictMode>);

            await expectDeadScreen('This invite has already been used');
            expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
            expect(acceptGift).toHaveBeenCalledExactlyOnceWith(TOKEN);
            expect(pendingGiftToken()).toBeNull();
            expect(toastSuccess).not.toHaveBeenCalled();
            expect(clearCachedEntitlements).not.toHaveBeenCalled();
        },
    );

    it('does not recheck a used invite when a different invite is pending', async () => {
        useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
        previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        rememberPendingGift('another-invite');
        renderGift();

        await expectDeadScreen('This invite has already been used');
        expect(acceptGift).not.toHaveBeenCalled();
        expect(pendingGiftToken()).toBe('another-invite');
    });

    it('shows an expired invite with no extra line', async () => {
        previewGift.mockResolvedValue({ kind: 'dead', state: 'expired' });
        renderGift();
        await expectDeadScreen('This invite has expired.');
        expect(screen.queryByText(/sign in and your free access/)).toBeNull();
    });

    it.each([{ kind: 'failed' }, { kind: 'rate_limited', retryAfterSec: 30 }] satisfies GiftPreview[])(
        'shows the error text when the preview is $kind',
        async (preview) => {
            previewGift.mockResolvedValue(preview);
            renderGift();
            expect(await screen.findByText('Could not open this invite. Try again in a moment.')).toBeVisible();
            expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
        },
    );

    it('shows the loading line while the preview is pending', () => {
        previewGift.mockReturnValue(new Promise(() => {}));
        renderGift();
        expect(screen.getByText('Opening your invite…')).toBeVisible();
    });

    it('shows the gift header for a valid Teacher invite', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderGift();
        expect(await screen.findByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
        expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
        expect(screen.getByText('From Max')).toBeVisible();
        expect(screen.getByText('Unlimited scores, a student roster, and live marking. No card needed.')).toBeVisible();
    });

    it('names a Personal grant and a length in days', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'personal', days: 45, email: null });
        renderGift();
        expect(await screen.findByRole('heading', { level: 1, name: '45 days of Personal, free' })).toBeVisible();
    });

    it('shows the bound email read-only with its hint', async () => {
        const expectedEnd = formatGrantExpiryDate(Date.now() + 180 * 86_400_000);
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        expect(await screen.findByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
        expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
        expect(screen.getByText('From Max')).toBeVisible();
        expect(screen.getByText('Unlimited scores, a student roster, and live marking. No card needed.')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

        const email = screen.getByLabelText('Email') as HTMLInputElement;
        expect(email).toHaveValue('qa-gift-invite@cleffy.test');
        expect(email.readOnly).toBe(true);
        expect(email.disabled).toBe(false);
        expect(email).toHaveAccessibleDescription('This invite is for this address.');
        expect(screen.getByText('This invite is for this address.')).toBeVisible();

        expect(screen.getByLabelText('Choose a password')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Create account' })).toBeVisible();
        expect(
            screen.getByText(
                `Your free time starts now and ends ${expectedEnd}. Afterwards you can subscribe or stay on Free, and keep every score either way.`,
            ),
        ).toBeVisible();
        expect(screen.getByText(/Already have an account\?/)).toBeVisible();
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fgift');
        expectNoPriceOrCardField();
    });

    it('keeps an unbound email editable with no hint', async () => {
        const expectedEnd = formatGrantExpiryDate(Date.now() + 180 * 86_400_000);
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderGift();

        expect(await screen.findByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
        expect(screen.getByText('From Max')).toBeVisible();
        expect(screen.getByText('Unlimited scores, a student roster, and live marking. No card needed.')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeVisible();

        const email = screen.getByLabelText('Email') as HTMLInputElement;
        expect(email).toHaveValue('');
        expect(email.readOnly).toBe(false);
        expect(screen.queryByText('This invite is for this address.')).toBeNull();

        expect(screen.getByLabelText('Choose a password')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Create account' })).toBeVisible();
        expect(
            screen.getByText(
                `Your free time starts now and ends ${expectedEnd}. Afterwards you can subscribe or stay on Free, and keep every score either way.`,
            ),
        ).toBeVisible();
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login?next=%2Fgift');
        expectNoPriceOrCardField();
    });

    it('puts Continue with Google above the or divider', async () => {
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        const googleButton = await screen.findByRole('button', { name: 'Continue with Google' });
        const divider = screen.getByText('or');
        const emailField = screen.getByLabelText('Email');

        expect(googleButton.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(divider.compareDocumentPosition(emailField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('stores the pending token and sends footer Sign in to /login?next=%2Fgift', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderGift();

        const link = await screen.findByRole('link', { name: 'Sign in' });
        expect(pendingGiftToken()).toBeNull();
        await userEvent.click(link);
        expect(await screen.findByText('login page')).toBeVisible();
        expect(screen.getByTestId('login-search')).toHaveTextContent(/^\?next=%2Fgift$/);
        expect(pendingGiftToken()).toBe(TOKEN);
    });

    it('keeps the invite through Sign in, Create one and a code sign-up, then accepts it', async () => {
        const signIn = reactiveSession();
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        acceptGift.mockResolvedValue(ACCEPTED);
        requestEmailSignUpCode.mockImplementation(async (email) => {
            act(() => signIn(makeSession(email, { id: 'new-teacher' })));
            return { sessionReady: true };
        });
        render(
            <MemoryRouter initialEntries={[`/gift#${TOKEN}`]}>
                <Routes>
                    <Route path="/gift" element={<GiftPage />} />
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/register" element={<RegisterPage />} />
                    <Route path="/library" element={<p>library page</p>} />
                </Routes>
            </MemoryRouter>,
        );
        const user = userEvent.setup();

        await user.click(await screen.findByRole('link', { name: 'Sign in' }));
        await user.click(await screen.findByRole('link', { name: 'Create one' }));
        expect(await screen.findByRole('heading', { name: 'Create account' })).toBeVisible();
        expect(pendingGiftToken()).toBe(TOKEN);

        await user.type(screen.getByLabelText('Email'), 'new.teacher@cleffy.test');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));

        expect(await screen.findByText('library page')).toBeVisible();
        expect(acceptGift).toHaveBeenCalledTimes(1);
        expect(acceptGift).toHaveBeenCalledWith(TOKEN);
        expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
        expect(clearCachedEntitlements).toHaveBeenCalledWith('new-teacher');
        expect(pendingGiftToken()).toBeNull();
    });

    describe('returning from sign-in', () => {
        const boundPreview: GiftPreview = { kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL };

        it('resumes after Google sign-in and accepts the pending token once', async () => {
            previewGift.mockResolvedValue(boundPreview);
            startGoogleSignIn.mockReturnValue(new Promise<void>(() => undefined));
            const signedOut = renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Continue with Google' }));
            expect(startGoogleSignIn).toHaveBeenCalledWith('/gift');
            expect(pendingGiftToken()).toBe(TOKEN);
            signedOut.unmount();

            useSession.mockReturnValue({
                session: makeSession(BOUND_EMAIL, { id: 'teacher-42' }),
                loading: false,
                lastEvent: null,
            });
            acceptGift.mockResolvedValue(ACCEPTED);
            render(<StrictMode>{giftRoutes('')}</StrictMode>);

            expect(await screen.findByText('library page')).toBeVisible();
            expect(acceptGift).toHaveBeenCalledTimes(1);
            expect(acceptGift).toHaveBeenCalledWith(TOKEN);
            expect(previewGift).toHaveBeenLastCalledWith(TOKEN);
            expect(toastSuccess).toHaveBeenCalledTimes(1);
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
            expect(clearCachedEntitlements).toHaveBeenCalledWith('teacher-42');
            expect(pendingGiftToken()).toBeNull();
        });

        it('lets the visitor retry by hand when the automatic accept fails', async () => {
            previewGift.mockResolvedValue(boundPreview);
            useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
            acceptGift.mockResolvedValue({ kind: 'unknown', cause: 'network' });
            rememberPendingGift(TOKEN);
            renderGift('');

            expect(await screen.findByText('Could not open this invite. Try again in a moment.')).toBeVisible();
            expect(screen.getByRole('button', { name: 'Start my free Teacher' })).toBeEnabled();
            expect(acceptGift).toHaveBeenCalledTimes(1);
            expect(pendingGiftToken()).toBeNull();
        });

        it('does not auto-accept a signed-in visit with no pending token', async () => {
            previewGift.mockResolvedValue(boundPreview);
            useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
            renderGift();

            expect(await screen.findByRole('button', { name: 'Start my free Teacher' })).toBeEnabled();
            expect(acceptGift).not.toHaveBeenCalled();
        });

        it('ignores a pending token for a different invite', async () => {
            previewGift.mockResolvedValue(boundPreview);
            useSession.mockReturnValue({ session: makeSession(BOUND_EMAIL), loading: false, lastEvent: null });
            rememberPendingGift('some-other-invite');
            renderGift();

            expect(await screen.findByRole('button', { name: 'Start my free Teacher' })).toBeEnabled();
            expect(acceptGift).not.toHaveBeenCalled();
        });

        it('returns to /gift as a different account and shows the wrong-account screen without accepting', async () => {
            previewGift.mockResolvedValue(boundPreview);
            useSession.mockReturnValue({ session: makeSession('qa-new@cleffy.test'), loading: false, lastEvent: null });
            rememberPendingGift(TOKEN);
            renderGift('');

            expect(await screen.findByText('This invite is for q•••@cleffy.test.')).toBeVisible();
            expect(screen.getByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
            expect(screen.queryByRole('button', { name: /Start my free/i })).toBeNull();
            expect(screen.getByTestId('gift-location')).toHaveTextContent(new RegExp(`^#${TOKEN}$`));
            expect(previewGift).toHaveBeenCalledWith(TOKEN);
            expect(acceptGift).not.toHaveBeenCalled();
        });
    });

    it('treats an anonymous session as signed out', async () => {
        useSession.mockReturnValue({
            session: makeSession('guest@cleffy.test', { anonymous: true }),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
        expect(screen.queryByRole('button', { name: /Start my free/i })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Sign out and switch account' })).toBeNull();
        expect(screen.queryByText(/q•••@cleffy\.test/)).toBeNull();
    });

    it('keeps showing the loading line while the session is still resolving', async () => {
        useSession.mockReturnValue({ session: null, loading: true, lastEvent: null });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        expect(await screen.findByText('Opening your invite…')).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Start my free/i })).toBeNull();
    });

    it('shows the masked bound email and no accept button to a different account', async () => {
        useSession.mockReturnValue({
            session: makeSession('qa-new@cleffy.test'),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        expect(await screen.findByText('This invite is for q•••@cleffy.test.')).toBeVisible();
        expect(screen.getByText('From Max')).toBeVisible();
        expect(screen.getByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
        expect(screen.getByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
        expect(screen.queryByRole('button', { name: /Start my free/i })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
        expect(acceptGift).not.toHaveBeenCalled();
        expectNoPriceOrCardField();
    });

    it('treats emails case-insensitively', async () => {
        useSession.mockReturnValue({
            session: makeSession('  QA-GIFT-INVITE@Cleffy.Test '),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        expect(await screen.findByRole('button', { name: 'Start my free Teacher' })).toBeVisible();
        expect(screen.queryByText(/This invite is for/)).toBeNull();
    });

    it('shows the wrong-account screen when accept answers wrong_account', async () => {
        useSession.mockReturnValue({
            session: makeSession('qa-gift-invite@cleffy.test'),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        acceptGift.mockResolvedValue({ kind: 'wrong_account' });
        renderGift();

        await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

        expect(await screen.findByText('This invite is for q•••@cleffy.test.')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Start my free Teacher' })).toBeNull();
    });

    it('signs out and shows the form from the wrong-account screen', async () => {
        useSession.mockReturnValue({
            session: makeSession('qa-new@cleffy.test'),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        await userEvent.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        expect(syncBeforeSignOut).toHaveBeenCalledTimes(1);
        expect(signOut).toHaveBeenCalledTimes(1);
        expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    });

    it('shows saving progress while syncing edits before switching accounts', async () => {
        let finishSync!: (result: SignOutSyncResult) => void;
        syncBeforeSignOut.mockReturnValue(
            new Promise<SignOutSyncResult>((resolve) => {
                finishSync = resolve;
            }),
        );
        useSession.mockReturnValue({
            session: makeSession('qa-new@cleffy.test'),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        await userEvent.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        const savingButton = screen.getByRole('button', { name: 'Saving changes…' });
        expect(savingButton).toBeDisabled();
        expect(signOut).not.toHaveBeenCalled();

        await act(async () => {
            finishSync({ pending: 0, refused: 0 });
        });

        expect(signOut).toHaveBeenCalledTimes(1);
        expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
    });

    it('warns on unsynced changes from the wrong-account screen and stays signed in on cancel', async () => {
        syncBeforeSignOut.mockResolvedValue({ pending: 1, refused: 0 });
        useSession.mockReturnValue({
            session: makeSession('qa-new@cleffy.test'),
            loading: false,
            lastEvent: null,
        });
        previewGift.mockResolvedValue({
            kind: 'valid',
            tier: 'teacher',
            days: 180,
            email: 'qa-gift-invite@cleffy.test',
        });
        renderGift();

        await userEvent.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

        const dialog = await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
        expect(dialog).toHaveTextContent('You have 1 unsynced change');
        await userEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));

        expect(signOut).not.toHaveBeenCalled();
        expect(screen.getByText('This invite is for q•••@cleffy.test.')).toBeVisible();
    });

    describe('signed-in accept', () => {
        it('accepts an invite once per click, clears cached entitlements, toasts, and navigates to /library', async () => {
            useSession.mockReturnValue({
                session: makeSession('qa-gift-invite@cleffy.test', { id: 'teacher-42' }),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({
                kind: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'qa-gift-invite@cleffy.test',
            });
            let resolveAccept!: (result: GiftAcceptResult) => void;
            acceptGift.mockReturnValue(
                new Promise<GiftAcceptResult>((resolve) => {
                    resolveAccept = resolve;
                }),
            );
            renderGift();

            const startButton = await screen.findByRole('button', { name: 'Start my free Teacher' });
            expect(screen.getByText(/Your free time starts now and ends/)).toBeVisible();

            await userEvent.click(startButton);
            expect(startButton).toBeDisabled();
            await userEvent.click(startButton);
            expect(acceptGift).toHaveBeenCalledTimes(1);
            expect(acceptGift).toHaveBeenCalledWith(TOKEN);

            await act(async () => {
                resolveAccept({
                    kind: 'ok',
                    tier: 'teacher',
                    startsAt: '2026-12-16T00:00:00Z',
                    endsAt: '2027-06-14T00:00:00Z',
                    waiting: false,
                });
            });

            expect(await screen.findByText('library page')).toBeVisible();
            expect(clearCachedEntitlements).toHaveBeenCalledWith('teacher-42');
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
        });

        it('still finishes accept for a Personal grant when clearing cached entitlements fails', async () => {
            useSession.mockReturnValue({
                session: makeSession('person@cleffy.test', { id: 'user-7' }),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'personal', days: 90, email: null });
            clearCachedEntitlements.mockRejectedValueOnce(new Error('idb unavailable'));
            acceptGift.mockResolvedValue({
                kind: 'ok',
                tier: 'personal',
                startsAt: '2026-12-16T00:00:00Z',
                endsAt: '2027-03-16T00:00:00Z',
                waiting: false,
            });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Personal' }));

            expect(await screen.findByText('library page')).toBeVisible();
            expect(toastSuccess).toHaveBeenCalledWith('Personal is on. Enjoy!');
        });

        it('shows the waiting screen when accept returns waiting', async () => {
            useSession.mockReturnValue({
                session: makeSession('qa-gift-invite@cleffy.test'),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({
                kind: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'qa-gift-invite@cleffy.test',
            });
            acceptGift.mockResolvedValue({
                kind: 'ok',
                tier: 'teacher',
                startsAt: '2027-03-15T00:00:00Z',
                endsAt: '2027-09-11T00:00:00Z',
                waiting: true,
            });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

            expect(await screen.findByRole('heading', { level: 1, name: 'You already have Teacher.' })).toBeVisible();
            expect(
                screen.getByText('Your gift is saved and starts on Mar 15, 2027, when your current plan ends.'),
            ).toBeVisible();
            expect(toastSuccess).not.toHaveBeenCalled();
            expect(screen.queryByText('library page')).toBeNull();
        });

        it('replaces the start button with Sign out and switch account on not_eligible', async () => {
            useSession.mockReturnValue({
                session: makeSession('student@cleffy.test'),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            acceptGift.mockResolvedValue({ kind: 'not_eligible' });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

            const switchButton = await screen.findByRole('button', { name: 'Sign out and switch account' });
            expect(switchButton).toBeVisible();
            expect(screen.getByText('From Max')).toBeVisible();
            expect(screen.queryByRole('button', { name: 'Start my free Teacher' })).toBeNull();
            expect(screen.queryByText(/This invite is for/)).toBeNull();

            await userEvent.click(switchButton);
            expect(syncBeforeSignOut).toHaveBeenCalledTimes(1);
            expect(signOut).toHaveBeenCalledTimes(1);
            expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
        });

        it('warns on unsynced changes after not_eligible and keeps the session on Stay signed in', async () => {
            syncBeforeSignOut.mockResolvedValue({ pending: 1, refused: 0 });
            useSession.mockReturnValue({
                session: makeSession('student@cleffy.test'),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            acceptGift.mockResolvedValue({ kind: 'not_eligible' });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));
            await userEvent.click(await screen.findByRole('button', { name: 'Sign out and switch account' }));

            const dialog = await screen.findByRole('alertdialog', { name: 'Sign out with unsynced changes?' });
            expect(dialog).toHaveTextContent('You have 1 unsynced change');
            await userEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));

            expect(signOut).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Sign out and switch account' })).toBeVisible();
        });

        it('falls back to the signed-out form on sign_in_required', async () => {
            useSession.mockReturnValue({
                session: makeSession('qa-gift-invite@cleffy.test'),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({
                kind: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'qa-gift-invite@cleffy.test',
            });
            acceptGift.mockResolvedValue({ kind: 'sign_in_required' });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

            expect(await screen.findByRole('button', { name: 'Create account' })).toBeVisible();
            expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
        });

        it('shows the dead screen when accept returns dead', async () => {
            useSession.mockReturnValue({
                session: makeSession('qa-gift-invite@cleffy.test'),
                loading: false,
                lastEvent: null,
            });
            previewGift.mockResolvedValue({
                kind: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'qa-gift-invite@cleffy.test',
            });
            acceptGift.mockResolvedValue({ kind: 'dead', state: 'used' });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

            await expectDeadScreen('This invite has already been used');
        });

        it.each([
            { kind: 'unknown', cause: 'network' },
            { kind: 'rate_limited', retryAfterSec: 30 },
        ] satisfies GiftAcceptResult[])(
            'keeps the start button and shows error text when accept returns $kind',
            async (result) => {
                useSession.mockReturnValue({
                    session: makeSession('qa-gift-invite@cleffy.test'),
                    loading: false,
                    lastEvent: null,
                });
                previewGift.mockResolvedValue({
                    kind: 'valid',
                    tier: 'teacher',
                    days: 180,
                    email: 'qa-gift-invite@cleffy.test',
                });
                acceptGift.mockResolvedValue(result);
                renderGift();

                await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));

                expect(await screen.findByText('Could not open this invite. Try again in a moment.')).toBeVisible();
                expect(screen.getByRole('button', { name: 'Start my free Teacher' })).toBeEnabled();
            },
        );
    });

    describe('when the fragment changes in the same tab', () => {
        const VALID_TOKEN = 'qa-free-access-invite';
        const VALID_TITLE = '6 months of Teacher, free';

        const renderRouter = () => {
            const router = createMemoryRouter([{ path: '/gift', element: <GiftPage /> }], {
                initialEntries: [`/gift#${TOKEN}`],
            });
            render(<RouterProvider router={router} />);
            return router;
        };

        beforeEach(() => {
            previewGift.mockImplementation((token) =>
                Promise.resolve(
                    token === VALID_TOKEN
                        ? { kind: 'valid', tier: 'teacher', days: 180, email: null }
                        : { kind: 'dead', state: 'invalid' },
                ),
            );
        });

        it('previews the new invite instead of keeping the old rejection', async () => {
            const router = renderRouter();
            await expectDeadScreen('This invite is no longer active.');

            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));

            expect(await screen.findByRole('heading', { level: 1, name: VALID_TITLE })).toBeVisible();
            expect(previewGift).toHaveBeenLastCalledWith(VALID_TOKEN);
        });

        it('shows the old rejection again after Back from a valid invite', async () => {
            const router = renderRouter();
            await expectDeadScreen('This invite is no longer active.');
            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));
            await screen.findByRole('heading', { level: 1, name: VALID_TITLE });

            await act(() => router.navigate(-1));

            await expectDeadScreen('This invite is no longer active.');
            expect(screen.queryByRole('heading', { level: 1, name: VALID_TITLE })).toBeNull();
        });

        it('drops a valid invite when the fragment is cleared', async () => {
            const router = renderRouter();
            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));
            await screen.findByRole('heading', { level: 1, name: VALID_TITLE });
            const calls = previewGift.mock.calls.length;

            await act(() => router.navigate('/gift'));

            await expectDeadScreen('This invite is no longer active.');
            expect(previewGift).toHaveBeenCalledTimes(calls);
        });
    });
    describe('signed-out create', () => {
        const fillAndSubmit = async (password: string, email?: string) => {
            const user = userEvent.setup();
            if (email) {
                await user.type(await screen.findByLabelText('Email'), email);
            }
            await user.type(await screen.findByLabelText('Choose a password'), password);
            await user.click(screen.getByRole('button', { name: 'Create account' }));
        };

        it.each(['pending', 'used'] as const)('recovers a %s gift after Create returns 503', async (state) => {
            const signIn = reactiveSession();
            const api = await vi.importActual<typeof GiftApi>('@/features/billing/giftApi');
            vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1');
            vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key');
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValue(Response.json({ error: 'unavailable' }, { status: 503 }));
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift.mockImplementationOnce(api.acceptGift).mockResolvedValue(ACCEPTED);
            signInWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email)));
            });
            render(
                <StrictMode>
                    <MemoryRouter initialEntries={[`/gift#${TOKEN}`]}>
                        <Routes>
                            <Route path="/gift" element={<GiftPage />} />
                            <Route path="/login" element={<LoginPage />} />
                            <Route path="/library" element={<p>library page</p>} />
                        </Routes>
                    </MemoryRouter>
                </StrictMode>,
            );

            await fillAndSubmit('Gift2026pass');

            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(await screen.findByRole('status')).not.toHaveTextContent('Could not create your account');
            expect(screen.getByRole('status')).toHaveTextContent(/your account may already exist/i);
            expect(screen.getByText(/password you just chose/i)).toBeVisible();
            expect(screen.getByRole('button', { name: 'Create account' })).toBeEnabled();
            expect(toastSuccess).not.toHaveBeenCalled();
            expect(signInWithPassword).not.toHaveBeenCalled();
            expect(signUpWithPassword).not.toHaveBeenCalled();
            const check = screen.getByRole('link', { name: 'Sign in to check' });
            expect(check).toHaveAttribute('href', '/login?next=%2Fgift');
            check.focus();
            await userEvent.keyboard('{Enter}');
            expect(pendingGiftToken()).toBe(TOKEN);
            expect(acceptGift).toHaveBeenCalledTimes(1);
            if (state === 'used') {
                previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
            }
            await userEvent.type(await screen.findByLabelText('Email'), BOUND_EMAIL);
            await userEvent.type(screen.getByLabelText('Password'), 'Gift2026pass');
            await userEvent.click(screen.getByRole('button', { name: 'Log in' }));

            expect(await screen.findByText('library page')).toBeVisible();
            expect(acceptGift).toHaveBeenCalledTimes(2);
            expect(acceptGift).toHaveBeenLastCalledWith(TOKEN);
            expect(clearCachedEntitlements).toHaveBeenCalledWith('user-1');
            expect(toastSuccess).toHaveBeenCalledTimes(1);
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
            expect(pendingGiftToken()).toBeNull();
            expect(billingCalls).not.toHaveBeenCalled();
        });

        it('offers one retry when the signed-in check after a lost create also returns 503', async () => {
            const signIn = reactiveSession();
            const api = await vi.importActual<typeof GiftApi>('@/features/billing/giftApi');
            vi.stubEnv('VITE_SUPABASE_URL', 'http://127.0.0.1');
            vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key');
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockImplementation(() => Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 })));
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift
                .mockImplementationOnce(api.acceptGift)
                .mockImplementationOnce(api.acceptGift)
                .mockResolvedValue(ACCEPTED);
            signInWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email)));
            });
            render(
                <StrictMode>
                    <MemoryRouter initialEntries={[`/gift#${TOKEN}`]}>
                        <Routes>
                            <Route path="/gift" element={<GiftPage />} />
                            <Route path="/login" element={<LoginPage />} />
                            <Route path="/library" element={<p>library page</p>} />
                        </Routes>
                    </MemoryRouter>
                </StrictMode>,
            );

            await fillAndSubmit('Gift2026pass');

            expect(fetchSpy).toHaveBeenCalledTimes(1);
            const check = await screen.findByRole('link', { name: 'Sign in to check' });
            await userEvent.click(check);
            previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });

            await userEvent.type(await screen.findByLabelText('Email'), BOUND_EMAIL);
            await userEvent.type(screen.getByLabelText('Password'), 'Gift2026pass');
            await userEvent.click(screen.getByRole('button', { name: 'Log in' }));

            expect(
                await screen.findByText('We couldn’t finish checking your invite. Try again in a moment.'),
            ).toBeVisible();
            expect(fetchSpy).toHaveBeenCalledTimes(2);
            expect(screen.queryByRole('heading', { name: 'This invite has already been used' })).toBeNull();
            expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
            expect(toastSuccess).not.toHaveBeenCalled();

            await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

            expect(await screen.findByText('library page')).toBeVisible();
            expect(toastSuccess).toHaveBeenCalledExactlyOnceWith('Teacher is on. Enjoy!');
            expect(clearCachedEntitlements).toHaveBeenCalledWith('user-1');
            expect(signUpWithPassword).not.toHaveBeenCalled();
            expect(acceptGift.mock.calls.filter(([, create]) => create !== undefined)).toHaveLength(1);
            expect(acceptGift).toHaveBeenCalledTimes(3);
            expect(acceptGift).toHaveBeenLastCalledWith(TOKEN);
            expect(pendingGiftToken()).toBeNull();
            expect(billingCalls).not.toHaveBeenCalled();
        });

        it('creates an account from an emailed 180-day invite and lands on /library with Teacher', async () => {
            const rendered = withTurnstile();
            const fetchSpy = vi.spyOn(globalThis, 'fetch');
            const signIn = reactiveSession();
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift.mockResolvedValue({ ...ACCEPTED, email: BOUND_EMAIL });
            signInWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email, { id: 'new-teacher' })));
            });
            renderGift();

            expect(await screen.findByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
            expect(screen.getByText('From Max')).toBeVisible();
            expect(
                screen.getByText('Unlimited scores, a student roster, and live marking. No card needed.'),
            ).toBeVisible();
            const email = screen.getByLabelText('Email') as HTMLInputElement;
            expect(email).toHaveValue(BOUND_EMAIL);
            expect(email.readOnly).toBe(true);
            expect(email).toHaveAccessibleDescription('This invite is for this address.');
            expect(screen.getByRole('button', { name: 'Create account' })).toBeVisible();

            await waitFor(() => expect(rendered).toHaveLength(1));
            expect(rendered[0]).toMatchObject({ action: 'signup' });
            act(() => rendered[0]!.callback('cf-token'));

            await fillAndSubmit('Gift2026pass');

            expect(await screen.findByText('library page')).toBeVisible();
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
            expect(acceptGift).toHaveBeenCalledTimes(1);
            expect(acceptGift).toHaveBeenCalledWith(TOKEN, {
                password: 'Gift2026pass',
                ageGate: expect.objectContaining({ method: 'attest_16', v: 1 }) as Attest16Gate,
                captchaToken: 'cf-token',
            });
            expect(signInWithPassword).toHaveBeenCalledWith(BOUND_EMAIL, 'Gift2026pass', 'cf-token');
            expect(signUpWithPassword).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(billingCalls).not.toHaveBeenCalled();
        });

        it('shows the 16-or-older note beneath Create account and rejects a short password on /gift', async () => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            renderGift();

            const button = await screen.findByRole('button', { name: 'Create account' });
            const note = screen.getByText(/^By continuing you confirm you're 16 or older/);
            const footnote = screen.getByText(/Your free time starts now/);
            expect(note).toBeVisible();
            expect(button.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(note.compareDocumentPosition(footnote) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
            expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');

            await fillAndSubmit('short');

            expect(await screen.findByText('Password must be at least 8 characters.')).toBeVisible();
            expect(acceptGift).not.toHaveBeenCalled();
            expect(signUpWithPassword).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Create account' })).toBeVisible();
            expect(screen.queryByText('library page')).toBeNull();
            expect(screen.queryByText('login page')).toBeNull();
            expectNoPriceOrCardField();
        });

        it.each([
            [{ kind: 'sign_in_required' }, 'You already have an account. Sign in and the gift is added.'],
            [
                { kind: 'refused', message: 'That password was refused. Choose a different one.' },
                'That password was refused. Choose a different one.',
            ],
            [
                { kind: 'refused', message: 'Sorry, you can’t make an account here. Nothing was saved.' },
                'Sorry, you can’t make an account here. Nothing was saved.',
            ],
            [
                { kind: 'refused', message: 'That “I’m human” check didn’t go through. Try it again.' },
                'That “I’m human” check didn’t go through. Try it again.',
            ],
            [{ kind: 'rate_limited', retryAfterSec: 30 }, 'Could not create your account. Try again in a moment.'],
        ] satisfies [GiftAcceptResult, string][])('shows why %o refused the account', async (result, message) => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift.mockResolvedValue(result);
            renderGift();

            await fillAndSubmit('Gift2026pass');

            expect(await screen.findByText(message)).toBeVisible();
            expect(screen.queryByRole('link', { name: 'Sign in to check' })).toBeNull();
            expect(signInWithPassword).not.toHaveBeenCalled();
            expect(signUpWithPassword).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Create account' })).toBeEnabled();
        });

        it('replaces uncertain guidance with the definite refusal on a manual retry', async () => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift
                .mockResolvedValueOnce({ kind: 'unknown', cause: 'network' })
                .mockResolvedValueOnce({ kind: 'dead', state: 'expired' });
            renderGift();

            await fillAndSubmit('Gift2026pass');
            expect(await screen.findByRole('link', { name: 'Sign in to check' })).toBeVisible();
            expect(acceptGift).toHaveBeenCalledTimes(1);
            await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

            await expectDeadScreen('This invite has expired.');
            expect(screen.queryByRole('link', { name: 'Sign in to check' })).toBeNull();
            expect(acceptGift).toHaveBeenCalledTimes(2);
        });

        it('offers sign-in if the fallback sign-up loses the response', async () => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            signUpWithPassword.mockRejectedValue(new AuthRetryableFetchError('Offline', 0));
            renderGift();

            await fillAndSubmit('Gift2026pass', BOUND_EMAIL);

            expect(await screen.findByRole('status')).toHaveTextContent(/your account may already exist/i);
            expect(screen.getByRole('link', { name: 'Sign in to check' })).toBeVisible();
            expect(signUpWithPassword).toHaveBeenCalledTimes(1);
            expect(acceptGift).not.toHaveBeenCalled();
        });

        it('sends the new account to /login when signing in after creating it fails', async () => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift.mockResolvedValue({ ...ACCEPTED, email: BOUND_EMAIL });
            signInWithPassword.mockRejectedValue(new Error('captcha protection: request disallowed'));
            renderGift();

            await fillAndSubmit('Gift2026pass');

            expect(await screen.findByText('login page')).toBeVisible();
            expect(toastSuccess).toHaveBeenCalledWith('Your account is ready. Sign in to start your free Teacher.');
        });

        it('signs up a bound invite that was not emailed, then accepts it as the new account', async () => {
            const rendered = withTurnstile();
            const signIn = reactiveSession();
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift.mockResolvedValueOnce({ kind: 'signup_required' }).mockResolvedValueOnce(ACCEPTED);
            signUpWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email, { id: 'new-teacher' })));
                return { needsEmailConfirmation: false, userId: 'new-teacher' };
            });
            renderGift();
            await waitFor(() => expect(rendered).toHaveLength(1));
            act(() => rendered[0]!.callback('cf-token'));

            await fillAndSubmit('Gift2026pass');

            expect(await screen.findByText('library page')).toBeVisible();
            expect(signUpWithPassword).toHaveBeenCalledWith(
                BOUND_EMAIL,
                'Gift2026pass',
                'cf-token',
                expect.objectContaining({ method: 'attest_16' }),
            );
            expect(acceptGift).toHaveBeenLastCalledWith(TOKEN);
            expect(clearCachedEntitlements).toHaveBeenCalledWith('new-teacher');
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
        });

        it('signs up with the typed email for an unbound invite', async () => {
            const signIn = reactiveSession();
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            acceptGift.mockResolvedValue(ACCEPTED);
            signUpWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email, { id: 'typed-teacher' })));
                return { needsEmailConfirmation: false, userId: 'typed-teacher' };
            });
            renderGift();

            await fillAndSubmit('Gift2026pass', 'new.teacher@cleffy.test');

            expect(await screen.findByText('library page')).toBeVisible();
            expect(signUpWithPassword).toHaveBeenCalledWith(
                'new.teacher@cleffy.test',
                'Gift2026pass',
                null,
                expect.objectContaining({ method: 'attest_16' }),
            );
            expect(acceptGift).toHaveBeenCalledTimes(1);
            expect(acceptGift).toHaveBeenCalledWith(TOKEN);
            expect(clearCachedEntitlements).toHaveBeenCalledWith('typed-teacher');
        });

        it('asks the new account to confirm its email when sign-up returns no session', async () => {
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true, userId: 'pending' });
            renderGift();

            await fillAndSubmit('Gift2026pass', 'new.teacher@cleffy.test');

            expect(await screen.findByRole('heading', { level: 1, name: 'Check your email' })).toBeVisible();
            expect(screen.getByText('We sent a confirmation link to new.teacher@cleffy.test.')).toBeVisible();
            expect(
                screen.getByText('After confirming, open this invite again and your free Teacher starts.'),
            ).toBeVisible();
            expect(acceptGift).not.toHaveBeenCalled();
            expectNoPriceOrCardField();
        });

        it('offers the start button once the emailed confirmation signs this tab in', async () => {
            const signIn = reactiveSession();
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
            signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true, userId: 'pending' });
            renderGift();

            await fillAndSubmit('Gift2026pass', 'new.teacher@cleffy.test');
            expect(await screen.findByRole('heading', { level: 1, name: 'Check your email' })).toBeVisible();

            act(() => signIn(makeSession('new.teacher@cleffy.test', { id: 'confirmed-teacher' })));

            expect(await screen.findByRole('button', { name: 'Start my free Teacher' })).toBeVisible();
        });

        it('finishes creating an account from the fallback form a signed-in visitor reached', async () => {
            const signIn = reactiveSession();
            signIn(makeSession(BOUND_EMAIL, { id: 'old-user' }));
            previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: BOUND_EMAIL });
            acceptGift
                .mockResolvedValueOnce({ kind: 'sign_in_required' })
                .mockResolvedValueOnce({ ...ACCEPTED, email: BOUND_EMAIL });
            signInWithPassword.mockImplementation(async (email) => {
                act(() => signIn(makeSession(email, { id: 'new-teacher' })));
            });
            renderGift();

            await userEvent.click(await screen.findByRole('button', { name: 'Start my free Teacher' }));
            await fillAndSubmit('Gift2026pass');

            expect(await screen.findByText('library page')).toBeVisible();
            expect(toastSuccess).toHaveBeenCalledWith('Teacher is on. Enjoy!');
            expect(acceptGift).toHaveBeenCalledTimes(2);
        });
    });
});
