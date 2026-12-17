import type { Session } from '@supabase/supabase-js';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SignOutSyncResult } from '@/features/auth/session';
import { GiftPage } from '@/features/billing/GiftPage';
import type { GiftAcceptResult, GiftPreview } from '@/features/billing/giftApi';

import { formatGrantExpiryDate } from '../../../supabase/functions/_shared/billingOutbox';

const previewGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftPreview>>());
const acceptGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftAcceptResult>>());
const useSession = vi.hoisted(() => vi.fn<() => { session: Session | null; loading: boolean; lastEvent: null }>());
const signOut = vi.hoisted(() => vi.fn<() => Promise<void>>());
const syncBeforeSignOut = vi.hoisted(() => vi.fn<() => Promise<SignOutSyncResult>>());
const clearCachedEntitlements = vi.hoisted(() => vi.fn<(userId: string) => Promise<void>>());
const toastSuccess = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock('@/features/billing/giftApi', () => ({
    previewGift: (token: string) => previewGift(token),
    acceptGift: (token: string) => acceptGift(token),
}));

vi.mock('@/features/auth/session', () => ({
    useSession: () => useSession(),
    isRegisteredSession: (session: Session | null) => Boolean(session && !session.user.is_anonymous),
    signOut: () => signOut(),
    syncBeforeSignOut: () => syncBeforeSignOut(),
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

const renderGift = (hash = `#${TOKEN}`) =>
    render(
        <MemoryRouter initialEntries={[`/gift${hash}`]}>
            <Routes>
                <Route path="/gift" element={<GiftPage />} />
                <Route path="/login" element={<p>login page</p>} />
                <Route path="/library" element={<p>library page</p>} />
            </Routes>
        </MemoryRouter>,
    );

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

beforeEach(() => {
    useSession.mockReturnValue({ session: null, loading: false, lastEvent: null });
    signOut.mockResolvedValue(undefined);
    syncBeforeSignOut.mockResolvedValue({ pending: 0, refused: 0 });
    clearCachedEntitlements.mockResolvedValue(undefined);
    previewGift.mockResolvedValue({ kind: 'dead', state: 'invalid' });
    acceptGift.mockResolvedValue({ kind: 'failed' });
});

afterEach(() => {
    cleanup();
    previewGift.mockReset();
    acceptGift.mockReset();
    useSession.mockReset();
    signOut.mockReset();
    syncBeforeSignOut.mockReset();
    clearCachedEntitlements.mockReset();
    toastSuccess.mockReset();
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
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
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
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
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

    it('sends the footer Sign in link to /login', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderGift();

        await userEvent.click(await screen.findByRole('link', { name: 'Sign in' }));
        expect(await screen.findByText('login page')).toBeVisible();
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

        it.each([{ kind: 'failed' }, { kind: 'rate_limited', retryAfterSec: 30 }] satisfies GiftAcceptResult[])(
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
});
