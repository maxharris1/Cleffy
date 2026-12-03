import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as guestUpgradeModule from '@/features/auth/guestUpgrade';
import { GuestUpgradeError } from '@/features/auth/guestUpgrade';
import { UpgradeBanner } from '@/features/auth/UpgradeBanner';
import { stubAnimate } from '@/test/animate';

const flags = vi.hoisted(() => ({ shareV2: false }));
vi.mock('@/lib/features', () => ({ features: flags }));

const startGuestEmailUpgrade = vi.hoisted(() => vi.fn());
const confirmGuestEmailUpgrade = vi.hoisted(() => vi.fn());
const updateUser = vi.hoisted(() => vi.fn());

vi.mock('@/features/auth/guestUpgrade', async (importOriginal) => ({
    ...(await importOriginal<typeof guestUpgradeModule>()),
    startGuestEmailUpgrade: (...args: unknown[]) => startGuestEmailUpgrade(...args),
    confirmGuestEmailUpgrade: (...args: unknown[]) => confirmGuestEmailUpgrade(...args),
}));

// The old path: if anything still reached for updateUser, this would see it.
vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ auth: { updateUser } }),
}));

afterEach(() => {
    cleanup();
    startGuestEmailUpgrade.mockReset();
    confirmGuestEmailUpgrade.mockReset();
    updateUser.mockReset();
    flags.shareV2 = false;
    window.localStorage.clear();
});

const renderBanner = (isGuest = true) =>
    render(
        <MemoryRouter>
            <UpgradeBanner isGuest={isGuest} />
        </MemoryRouter>,
    );

const fillDetails = async (user: ReturnType<typeof userEvent.setup>, email = 'ada@example.com') => {
    await user.click(screen.getByRole('button', { name: 'Add your email to keep it' }));
    await user.type(screen.getByRole('textbox', { name: 'Email' }), email);
    await user.type(screen.getByLabelText('Choose a password'), 'Correct1horse');
    await user.click(screen.getByRole('button', { name: 'Email me a code' }));
};

describe('UpgradeBanner', () => {
    describe('a refused code', () => {
        let motion: ReturnType<typeof stubAnimate>;
        afterEach(() => motion.restore());

        const toCodeStep = async (user: ReturnType<typeof userEvent.setup>) => {
            startGuestEmailUpgrade.mockResolvedValue(undefined);
            renderBanner();
            await fillDetails(user);
            await user.type(screen.getByRole('textbox', { name: 'Code from the email' }), '111111');
        };

        it('shakes the code field and selects the code when the server says it is wrong', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            confirmGuestEmailUpgrade.mockRejectedValue(
                new GuestUpgradeError('That code didn’t work. Check the email and try again.', 'invalid_code'),
            );
            await toCodeStep(user);
            await user.click(screen.getByRole('button', { name: 'Save my work' }));

            const field = screen.getByRole('textbox', { name: 'Code from the email' }) as HTMLInputElement;
            await waitFor(() => expect(motion.animate).toHaveBeenCalledTimes(1));
            expect(motion.animate.mock.contexts[0]).toBe(field);
            expect(field).toHaveFocus();
            expect(field.selectionEnd).toBe(6);
            expect(field).toHaveAttribute('aria-invalid', 'true');
            expect(screen.getByRole('alert')).toHaveClass('ui-error-in');
        });

        it('does not shake for an expired code or the six-digit shape check', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            confirmGuestEmailUpgrade.mockRejectedValue(
                new GuestUpgradeError('That code has expired. Send a new one.', 'code_expired'),
            );
            await toCodeStep(user);
            await user.click(screen.getByRole('button', { name: 'Save my work' }));
            expect(await screen.findByText(/That code has expired/)).toBeInTheDocument();

            await user.clear(screen.getByRole('textbox', { name: 'Code from the email' }));
            await user.type(screen.getByRole('textbox', { name: 'Code from the email' }), '12');
            await user.click(screen.getByRole('button', { name: 'Save my work' }));
            expect(await screen.findByText('Enter the 6-digit code from the email.')).toBeInTheDocument();

            expect(motion.animate).not.toHaveBeenCalled();
        });

        it('keeps still under reduced motion, still marking and selecting the code', async () => {
            motion = stubAnimate({ reducedMotion: true });
            const user = userEvent.setup();
            confirmGuestEmailUpgrade.mockRejectedValue(new GuestUpgradeError('That code didn’t work.', 'invalid_code'));
            await toCodeStep(user);
            await user.click(screen.getByRole('button', { name: 'Save my work' }));

            const field = screen.getByRole('textbox', { name: 'Code from the email' });
            await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
            expect(field).toHaveFocus();
            expect(motion.animate).not.toHaveBeenCalled();
        });
    });

    it('swaps the code request label in place while the code is sent', async () => {
        startGuestEmailUpgrade.mockReturnValue(new Promise(() => undefined));
        const user = userEvent.setup();
        renderBanner();

        await fillDetails(user);

        const sending = screen.getByRole('button', { name: 'Sending…' });
        expect(sending).toBeDisabled();
        expect(within(sending).getByText('Email me a code')).toHaveAttribute('aria-hidden', 'true');
    });

    it('attaches the email only after the mailed code comes back — never with updateUser', async () => {
        startGuestEmailUpgrade.mockResolvedValue(undefined);
        confirmGuestEmailUpgrade.mockResolvedValue('signed_in');
        const user = userEvent.setup();
        renderBanner();

        await fillDetails(user);
        // The trailing null is the inertness guarantee: no
        // VITE_TURNSTILE_SITE_KEY in this build, so no widget is rendered and
        // no captchaToken reaches guest-email-start — which admits a tokenless
        // request while it has no TURNSTILE_SECRET_KEY either.
        expect(startGuestEmailUpgrade).toHaveBeenCalledWith('ada@example.com', null);
        expect(confirmGuestEmailUpgrade).not.toHaveBeenCalled();
        expect(screen.getByText(/We emailed a 6-digit code to/)).toBeInTheDocument();

        await user.type(screen.getByRole('textbox', { name: 'Code from the email' }), '482913');
        await user.click(screen.getByRole('button', { name: 'Save my work' }));

        expect(confirmGuestEmailUpgrade).toHaveBeenCalledWith({
            email: 'ada@example.com',
            code: '482913',
            password: 'Correct1horse',
            captchaToken: null,
            ageGate: { method: 'attest_16', at: expect.any(String), v: 1 },
        });
        expect(screen.getByRole('status')).toHaveTextContent(/Saved\. Your work now belongs to ada@example\.com/);
        expect(updateUser).not.toHaveBeenCalled();
    });

    it('stays up to confirm after the session stops being a guest’s', async () => {
        startGuestEmailUpgrade.mockResolvedValue(undefined);
        confirmGuestEmailUpgrade.mockResolvedValue('signed_in');
        const user = userEvent.setup();
        const { rerender } = renderBanner();
        await fillDetails(user);
        await user.type(screen.getByRole('textbox', { name: 'Code from the email' }), '482913');
        await user.click(screen.getByRole('button', { name: 'Save my work' }));

        rerender(
            <MemoryRouter>
                <UpgradeBanner isGuest={false} />
            </MemoryRouter>,
        );
        expect(screen.getByRole('status')).toHaveTextContent(/Saved/);
    });

    it('says "Saved" only with a registered session, and asks for a sign-in otherwise', async () => {
        startGuestEmailUpgrade.mockResolvedValue(undefined);
        confirmGuestEmailUpgrade.mockResolvedValue('sign_in_needed');
        const user = userEvent.setup();
        renderBanner();
        await fillDetails(user);
        await user.type(screen.getByRole('textbox', { name: 'Code from the email' }), '482913');
        await user.click(screen.getByRole('button', { name: 'Save my work' }));

        const status = screen.getByRole('status');
        expect(status).not.toHaveTextContent(/^Saved/);
        expect(status).toHaveTextContent(/ada@example\.com is saved, but we couldn't sign you back in/);
        expect(screen.getByRole('link', { name: 'Sign in with it' })).toHaveAttribute('href', '/login');
    });

    it('tells the guest to sign in when the address already has an account', async () => {
        startGuestEmailUpgrade.mockRejectedValue(
            new GuestUpgradeError('An account with this email already exists. Sign in to it instead.', 'email_in_use'),
        );
        const user = userEvent.setup();
        renderBanner();
        await fillDetails(user, 'owner@example.com');

        expect(screen.getByRole('alert')).toHaveTextContent(/already exists/);
        expect(screen.getByRole('link', { name: 'Sign in instead' })).toHaveAttribute('href', '/login');
        expect(screen.queryByText(/We emailed/)).not.toBeInTheDocument();
    });

    it('checks the password before asking for a code', async () => {
        const user = userEvent.setup();
        renderBanner();
        await user.click(screen.getByRole('button', { name: 'Add your email to keep it' }));
        await user.type(screen.getByRole('textbox', { name: 'Email' }), 'ada@example.com');
        await user.type(screen.getByLabelText('Choose a password'), 'short');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));

        expect(screen.getByRole('alert')).toHaveTextContent(/at least 8 characters/);
        expect(startGuestEmailUpgrade).not.toHaveBeenCalled();
    });

    it('renders nothing for a registered account', () => {
        renderBanner(false);
        expect(screen.queryByText(/annotating as a guest/)).not.toBeInTheDocument();
    });
});

describe('UpgradeBanner under Share v2', () => {
    const renderWithRole = (role: 'viewer' | 'editor') =>
        render(
            <MemoryRouter>
                <UpgradeBanner isGuest role={role} />
            </MemoryRouter>,
        );

    it('is hidden for a view-only guest, and shown to them with the flag off', () => {
        flags.shareV2 = true;
        const { unmount } = renderWithRole('viewer');
        expect(screen.queryByText(/annotating as a guest/)).not.toBeInTheDocument();
        unmount();
        flags.shareV2 = false;
        renderWithRole('viewer');
        expect(screen.getByText(/annotating as a guest/)).toBeInTheDocument();
    });

    it.each([true, false])(
        'with shareV2 %s, goes straight to the email and shows the 16+ line under the submit button',
        async (shareV2) => {
            flags.shareV2 = shareV2;
            const user = userEvent.setup();
            renderWithRole('editor');
            await user.click(screen.getByRole('button', { name: 'Add your email to keep it' }));
            expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument();
            for (const label of ['Where do you live?', 'Birth month', 'Birth year']) {
                expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
            }
            const note = screen.getByText(/16 or older/);
            expect(note).toHaveTextContent(
                "By continuing you confirm you're 16 or older and agree to the Terms of Service and Privacy Policy.",
            );
            expect(screen.getByRole('button', { name: 'Email me a code' }).compareDocumentPosition(note)).toBe(
                Node.DOCUMENT_POSITION_FOLLOWING,
            );
            for (const [name, href] of [
                ['Terms of Service', '/terms'],
                ['Privacy Policy', '/privacy'],
            ]) {
                const link = within(note).getByRole('link', { name });
                expect(link).toHaveAttribute('href', href);
                expect(link).toHaveAttribute('target', '_blank');
            }
        },
    );

    it('sends an attest_16 gate to confirm', async () => {
        flags.shareV2 = true;
        const user = userEvent.setup();
        startGuestEmailUpgrade.mockResolvedValue(undefined);
        confirmGuestEmailUpgrade.mockResolvedValue('signed_in');
        renderWithRole('editor');
        await user.click(screen.getByRole('button', { name: 'Add your email to keep it' }));
        await user.type(screen.getByRole('textbox', { name: 'Email' }), 'sam@example.com');
        await user.type(screen.getByLabelText('Choose a password'), 'Correct1horse');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));
        await user.type(await screen.findByRole('textbox', { name: 'Code from the email' }), '482913');
        await user.click(screen.getByRole('button', { name: 'Save my work' }));
        await waitFor(() => expect(confirmGuestEmailUpgrade).toHaveBeenCalledTimes(1));
        expect(confirmGuestEmailUpgrade.mock.calls[0]![0]).toMatchObject({
            email: 'sam@example.com',
            ageGate: { method: 'attest_16', at: expect.any(String), v: 1 },
        });
    });
});
