import type { Session, UserIdentity } from '@supabase/supabase-js';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AccountDeletionModule from '@/features/account/accountDeletion';
import { DeleteAccountSection } from '@/features/account/DeleteAccountSection';

const requestAccountDeletion = vi.fn();
const clearLocalAccountData = vi.fn();
const startDeletionReauth = vi.fn();

vi.mock('@/features/account/accountDeletion', async () => {
    const actual = await vi.importActual<typeof AccountDeletionModule>('@/features/account/accountDeletion');
    return {
        ...actual,
        requestAccountDeletion: (...args: unknown[]) => requestAccountDeletion(...args),
        clearLocalAccountData: (...args: unknown[]) => clearLocalAccountData(...args),
        startDeletionReauth: (...args: unknown[]) => startDeletionReauth(...args),
    };
});

const sessionFor = (appMetadata: Record<string, unknown> = {}): Session =>
    ({
        user: { id: 'teacher-1', email: 'teacher@example.com', app_metadata: appMetadata, user_metadata: {} },
    }) as unknown as Session;

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const accessTokenSignedInAgo = (ageSec: number, serverNowSec = Math.floor(Date.now() / 1000)) =>
    [
        base64url({ alg: 'HS256', typ: 'JWT' }),
        base64url({
            sub: 'teacher-1',
            iat: serverNowSec,
            amr: [{ method: 'oauth', timestamp: serverNowSec - ageSec }],
        }),
        'signature',
    ].join('.');

const FRESH = 30;
const STALE = 3600;

const oauthOnlySession = (provider: 'google' | 'azure', signedInAgoSec: number, serverNowSec?: number): Session => {
    const session = sessionFor();
    const identity: UserIdentity = {
        id: `${provider}-identity`,
        user_id: 'teacher-1',
        identity_id: `${provider}-identity`,
        provider,
    };
    return {
        ...session,
        access_token: accessTokenSignedInAgo(signedInAgoSec, serverNowSec),
        user: { ...session.user, identities: [identity] },
    };
};

const googleOnlySession = (signedInAgoSec = FRESH, serverNowSec?: number) =>
    oauthOnlySession('google', signedInAgoSec, serverNowSec);

const withDeviceClockOffBy = (offsetSec: number) => {
    const serverNowSec = Math.floor(Date.now() / 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((serverNowSec + offsetSec) * 1000);
    return serverNowSec;
};

/** The dialog links to /forgot-password, so it renders inside a router as on the Account page. */
const renderSection = (ui: ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

const openDialog = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete account…' }));
    // The dialog's panel is a lazy chunk: it mounts a tick after the click.
    await screen.findByRole('dialog', { name: 'Delete your account?' });
    return user;
};

describe('DeleteAccountSection', () => {
    beforeEach(() => {
        requestAccountDeletion.mockReset().mockResolvedValue(undefined);
        clearLocalAccountData.mockReset().mockResolvedValue(undefined);
        startDeletionReauth.mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it('lists the consequences before anything can be deleted', async () => {
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={vi.fn()} />);
        await openDialog();
        const dialog = screen.getByRole('dialog', { name: 'Delete your account?' });
        expect(dialog).toHaveTextContent('subscription is cancelled immediately');
        expect(dialog).toHaveTextContent('every marking they made, on your scores and on other people’s');
        expect(dialog).toHaveTextContent('cannot be undone');
    });

    it('will not submit until DELETE is typed and a password entered', async () => {
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={vi.fn()} />);
        const user = await openDialog();
        const submit = screen.getByRole('button', { name: 'Delete my account' });
        expect(submit).toBeDisabled();

        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'delete');
        await user.type(screen.getByLabelText('Your password'), 'pw');
        expect(submit).toBeDisabled();

        await user.clear(screen.getByLabelText('Type DELETE to confirm'));
        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        expect(submit).toBeEnabled();
        expect(requestAccountDeletion).not.toHaveBeenCalled();
    });

    it('deletes, clears this device, then leaves — in that order', async () => {
        const order: string[] = [];
        requestAccountDeletion.mockImplementation(async () => {
            order.push('server');
        });
        clearLocalAccountData.mockImplementation(async () => {
            order.push('device');
        });
        const onDeleted = vi.fn(() => order.push('leave'));
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={onDeleted} />);
        const user = await openDialog();
        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        await user.type(screen.getByLabelText('Your password'), 'correct horse');
        await user.click(screen.getByRole('button', { name: 'Delete my account' }));

        await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
        expect(requestAccountDeletion).toHaveBeenCalledWith('correct horse');
        expect(order).toEqual(['server', 'device', 'leave']);
    });

    it('keeps the account and the device untouched when the server refuses', async () => {
        const { AccountDeletionError } = await vi.importActual<typeof AccountDeletionModule>(
            '@/features/account/accountDeletion',
        );
        requestAccountDeletion.mockRejectedValue(
            new AccountDeletionError('That password is not correct.', 'reauthentication_failed', 403),
        );
        const onDeleted = vi.fn();
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={onDeleted} />);
        const user = await openDialog();
        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        await user.type(screen.getByLabelText('Your password'), 'wrong');
        await user.click(screen.getByRole('button', { name: 'Delete my account' }));

        expect(await screen.findByText('That password is not correct.')).toBeInTheDocument();
        // Someone who never had a password (an upgraded share-link guest) is
        // told how to get one, right beside the error.
        const hint = screen.getByText(/Never set a password, or forgotten it\?/);
        expect(hint.previousElementSibling).toHaveTextContent('That password is not correct.');
        expect(screen.getByRole('link', { name: 'Reset it' })).toHaveAttribute('href', '/forgot-password');
        expect(screen.getAllByRole('link', { name: 'Reset it' })).toHaveLength(1);
        expect(clearLocalAccountData).not.toHaveBeenCalled();
        expect(onDeleted).not.toHaveBeenCalled();
        // Still open, ready for another try.
        expect(screen.getByRole('button', { name: 'Delete my account' })).toBeEnabled();
    });

    it('a deletion refused during a checkout says to wait a few minutes and try again', async () => {
        // Decision 58(3): delete-account answers 409 checkout_in_progress while
        // another tab's checkout lease is live; the dialog shows the server's
        // words and stays open for the retry.
        const { AccountDeletionError } = await vi.importActual<typeof AccountDeletionModule>(
            '@/features/account/accountDeletion',
        );
        requestAccountDeletion.mockRejectedValue(
            new AccountDeletionError(
                'A checkout is open in another tab or window. Close it, wait a few minutes, and try again. Nothing has been deleted.',
                'checkout_in_progress',
                409,
            ),
        );
        const onDeleted = vi.fn();
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={onDeleted} />);
        const user = await openDialog();
        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        await user.type(screen.getByLabelText('Your password'), 'right');
        await user.click(screen.getByRole('button', { name: 'Delete my account' }));

        expect(await screen.findByText(/wait a few minutes, and try again/)).toHaveTextContent(
            'Nothing has been deleted.',
        );
        expect(clearLocalAccountData).not.toHaveBeenCalled();
        expect(onDeleted).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Delete my account' })).toBeEnabled();
    });

    it('offers a password reset to an account that may never have had a password', async () => {
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={vi.fn()} />);
        await openDialog();
        expect(screen.getByRole('dialog')).toHaveTextContent('Never set a password, or forgotten it?');
        expect(screen.getByRole('link', { name: 'Reset it' })).toHaveAttribute('href', '/forgot-password');
    });

    it('asks an account that signs in only with Google for no password', async () => {
        renderSection(<DeleteAccountSection session={googleOnlySession()} onDeleted={vi.fn()} />);
        await openDialog();
        expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Reset it' })).not.toBeInTheDocument();
    });

    it('deletes a Google-only account once DELETE is typed, sending no password', async () => {
        const onDeleted = vi.fn();
        renderSection(<DeleteAccountSection session={googleOnlySession()} onDeleted={onDeleted} />);
        const user = await openDialog();
        const submit = screen.getByRole('button', { name: 'Delete my account' });
        expect(submit).toBeDisabled();

        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        expect(submit).toBeEnabled();
        await user.click(submit);

        await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
        expect(requestAccountDeletion).toHaveBeenCalledExactlyOnceWith(undefined);
    });

    it('tells a Google-only account to sign in again, without offering a password reset', async () => {
        const { AccountDeletionError } = await vi.importActual<typeof AccountDeletionModule>(
            '@/features/account/accountDeletion',
        );
        requestAccountDeletion.mockRejectedValue(
            new AccountDeletionError(
                'Sign in again to confirm it is you, then delete within 5 minutes.',
                'reauthentication_required',
                403,
            ),
        );
        const onDeleted = vi.fn();
        renderSection(<DeleteAccountSection session={googleOnlySession()} onDeleted={onDeleted} />);
        const user = await openDialog();
        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        await user.click(screen.getByRole('button', { name: 'Delete my account' }));

        expect(
            await screen.findByText('Sign in again to confirm it is you, then delete within 5 minutes.'),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm with Google' })).toBeEnabled();
        expect(screen.queryByLabelText('Type DELETE to confirm')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delete my account' })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Reset it' })).not.toBeInTheDocument();
        expect(clearLocalAccountData).not.toHaveBeenCalled();
        expect(onDeleted).not.toHaveBeenCalled();
    });

    it('sends a Google-only account whose sign-in is stale to confirm with Google first', async () => {
        renderSection(<DeleteAccountSection session={googleOnlySession(STALE)} onDeleted={vi.fn()} />);
        const user = await openDialog();
        expect(screen.queryByLabelText('Type DELETE to confirm')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delete my account' })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Confirm with Google' }));

        expect(startDeletionReauth).toHaveBeenCalledExactlyOnceWith('google', 'teacher@example.com');
        expect(requestAccountDeletion).not.toHaveBeenCalled();
    });

    it('offers a Microsoft-only account with a stale sign-in to confirm with Microsoft', async () => {
        renderSection(<DeleteAccountSection session={oauthOnlySession('azure', STALE)} onDeleted={vi.fn()} />);
        const user = await openDialog();
        await user.click(screen.getByRole('button', { name: 'Confirm with Microsoft' }));
        expect(startDeletionReauth).toHaveBeenCalledExactlyOnceWith('azure', 'teacher@example.com');
    });

    it('shows why the provider sign-in did not start and lets the person try again', async () => {
        const { AccountDeletionError } = await vi.importActual<typeof AccountDeletionModule>(
            '@/features/account/accountDeletion',
        );
        startDeletionReauth.mockRejectedValue(
            new AccountDeletionError('We could not reach Google. Please try again.', null, 0),
        );
        renderSection(<DeleteAccountSection session={googleOnlySession(STALE)} onDeleted={vi.fn()} />);
        const user = await openDialog();
        await user.click(screen.getByRole('button', { name: 'Confirm with Google' }));

        expect(await screen.findByText('We could not reach Google. Please try again.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm with Google' })).toBeEnabled();
    });

    it('opens by itself on return from the provider and deletes once DELETE is typed, sending no password', async () => {
        const onDeleted = vi.fn();
        renderSection(
            <DeleteAccountSection session={googleOnlySession(FRESH)} backFromDeletionReauth onDeleted={onDeleted} />,
        );
        const user = userEvent.setup();
        await screen.findByRole('dialog', { name: 'Delete your account?' });

        await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
        await user.click(screen.getByRole('button', { name: 'Delete my account' }));

        await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
        expect(requestAccountDeletion).toHaveBeenCalledExactlyOnceWith(undefined);
        expect(startDeletionReauth).not.toHaveBeenCalled();
    });

    it.each([
        ['behind', -60],
        ['ahead of', 600],
    ])(
        'lets a fresh provider sign-in finish on return while the device clock is %s the server',
        async (_, offsetSec) => {
            const serverNowSec = withDeviceClockOffBy(offsetSec);
            const onDeleted = vi.fn();
            renderSection(
                <DeleteAccountSection
                    session={googleOnlySession(FRESH, serverNowSec)}
                    backFromDeletionReauth
                    onDeleted={onDeleted}
                />,
            );
            const user = userEvent.setup();
            await screen.findByRole('dialog', { name: 'Delete your account?' });

            expect(screen.queryByRole('button', { name: 'Confirm with Google' })).not.toBeInTheDocument();
            await user.type(screen.getByLabelText('Type DELETE to confirm'), 'DELETE');
            await user.click(screen.getByRole('button', { name: 'Delete my account' }));

            await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
            expect(requestAccountDeletion).toHaveBeenCalledExactlyOnceWith(undefined);
        },
    );

    it('still asks for the typed DELETE, not the provider, when reopened with the device clock behind', async () => {
        const serverNowSec = withDeviceClockOffBy(-60);
        renderSection(<DeleteAccountSection session={googleOnlySession(FRESH, serverNowSec)} onDeleted={vi.fn()} />);
        await openDialog();

        expect(screen.getByLabelText('Type DELETE to confirm')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Confirm with Google' })).not.toBeInTheDocument();
    });

    it('lets the person keep their account or retry after coming Back from the provider', async () => {
        renderSection(<DeleteAccountSection session={googleOnlySession(STALE)} onDeleted={vi.fn()} />);
        const user = await openDialog();
        await user.click(screen.getByRole('button', { name: 'Confirm with Google' }));
        await waitFor(() => expect(startDeletionReauth).toHaveBeenCalledTimes(1));
        expect(screen.getByRole('button', { name: 'Confirm with Google' })).toBeDisabled();

        act(() => {
            fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
        });

        expect(screen.getByRole('button', { name: 'Keep my account' })).toBeEnabled();
        await user.click(screen.getByRole('button', { name: 'Confirm with Google' }));
        expect(startDeletionReauth).toHaveBeenCalledTimes(2);
        act(() => {
            fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
        });
        await user.click(screen.getByRole('button', { name: 'Keep my account' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('dismisses with Escape after coming Back from the provider', async () => {
        renderSection(<DeleteAccountSection session={googleOnlySession(STALE)} onDeleted={vi.fn()} />);
        const user = await openDialog();
        await user.click(screen.getByRole('button', { name: 'Confirm with Google' }));
        await waitFor(() => expect(startDeletionReauth).toHaveBeenCalledTimes(1));

        act(() => {
            fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
        });
        await user.keyboard('{Escape}');

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('closes without deleting when the person keeps their account', async () => {
        renderSection(<DeleteAccountSection session={sessionFor()} onDeleted={vi.fn()} />);
        const user = await openDialog();
        await user.click(screen.getByRole('button', { name: 'Keep my account' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(requestAccountDeletion).not.toHaveBeenCalled();
    });

    it('explains to a provisioned student that their teacher manages the account', () => {
        renderSection(<DeleteAccountSection session={sessionFor({ user_type: 'student' })} onDeleted={vi.fn()} />);
        expect(screen.getByText(/Your teacher manages this account/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delete account…' })).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'support@cleffy.io' })).toHaveAttribute(
            'href',
            'mailto:support@cleffy.io',
        );
    });
});
