import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as sessionModule from '@/features/auth/session';
import { resetTurnstileLoaderForTests, type TurnstileRenderOptions } from '@/features/auth/turnstile';
import { StudentClaimPage } from '@/features/student/StudentClaimPage';
import { StudentAuthError } from '@/features/student/studentApi';
import type * as studentApiModule from '@/features/student/studentApi';
import { stubAnimate } from '@/test/animate';
import { useViewport } from '@/test/touchLayout';

const claimStudentAccount = vi.fn();

// Spread the real module rather than replacing it: the page branches on
// `instanceof StudentAuthError`, so the class the test throws has to be the very
// class the page imports.
vi.mock('@/features/student/studentApi', async (importOriginal) => ({
    ...(await importOriginal<typeof studentApiModule>()),
    claimStudentAccount: (...args: unknown[]) => claimStudentAccount(...args),
}));

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => ({ session: null, loading: false, lastEvent: null }),
}));

const renderClaim = () =>
    render(
        <MemoryRouter initialEntries={['/student/claim']}>
            <Routes>
                <Route path="/student/claim" element={<StudentClaimPage />} />
                <Route path="/student" element={<p>sign in</p>} />
                <Route path="/assignments" element={<p>your pieces</p>} />
            </Routes>
        </MemoryRouter>,
    );

/** Through step one with a code of the right shape, onto the credential step. */
const enterCode = async (user: ReturnType<typeof userEvent.setup>, code = 'ABCD-EFGH-JKMN') => {
    await user.type(screen.getByLabelText('Setup code'), code);
    await user.click(screen.getByRole('button', { name: 'Next' }));
};

const fillCredentials = async (
    user: ReturnType<typeof userEvent.setup>,
    username = 'ada_lovelace',
    password = 'hunter2hunter2',
    confirm = password,
) => {
    await user.type(screen.getByLabelText('Username'), username);
    await user.type(screen.getByLabelText('Password'), password);
    await user.type(screen.getByLabelText('Confirm password'), confirm);
};

beforeEach(() => {
    vi.clearAllMocks();
    claimStudentAccount.mockResolvedValue('Ada Lovelace');
});

afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetTurnstileLoaderForTests();
    delete (window as { turnstile?: unknown }).turnstile;
    document.getElementById('cf-turnstile-script')?.remove();
});

describe('StudentClaimPage', () => {
    it('shows which of the two steps the student is on', async () => {
        const user = userEvent.setup();
        renderClaim();

        expect(screen.getByText('Step 1 of 2')).toBeInTheDocument();
        await enterCode(user);
        expect(screen.getByText('Step 2 of 2')).toBeInTheDocument();
        expect(screen.queryByText('Step 1 of 2')).not.toBeInTheDocument();
    });

    it('sets the agreement note under the form at 15px in muted ink with accent links', async () => {
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);

        expect(screen.queryByText(/16 or older/)).not.toBeInTheDocument();
        expect(screen.getByText(/By creating your account you agree/)).toHaveClass(
            'text-left',
            'text-[15px]',
            'text-ink-muted',
        );
        for (const name of ['Terms of Service', 'Privacy Policy']) {
            const link = screen.getByRole('link', { name });
            expect(link).toHaveClass('text-accent');
            expect(link).not.toHaveClass('text-sm');
            expect(link).not.toHaveClass('text-xs');
        }
    });

    it('draws the sample setup card as decoration outside the tab order', () => {
        useViewport({ width: 1280, coarse: false });
        renderClaim();

        const art = screen.getByText('Leo Martin').closest('aside');
        expect(art).toHaveAttribute('aria-hidden', 'true');
        expect(art).toHaveAttribute('inert');
        expect(art).toHaveTextContent('Go to cleffy.io/student/claim');
        expect(art).toHaveTextContent('K7QM-2HXP-9RTD');
        expect(art).toHaveTextContent('hand this over at the lesson');
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });

    it('refuses an incomplete code without asking the server about it', async () => {
        const user = userEvent.setup();
        renderClaim();

        await user.type(screen.getByLabelText('Setup code'), 'ABCD');
        await user.click(screen.getByRole('button', { name: 'Next' }));

        expect(screen.getByRole('status')).toHaveTextContent('That doesn’t look like a complete code');
        // Checking a code with the server before the student has committed to a
        // credential is exactly the oracle student-claim refuses to be.
        expect(claimStudentAccount).not.toHaveBeenCalled();
        expect(screen.getByLabelText('Setup code')).toBeInTheDocument();
    });

    it('spends the code, the username and the password in one call, then opens the assignments', async () => {
        const user = userEvent.setup();
        renderClaim();

        await enterCode(user);
        await fillCredentials(user);
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        // Code verbatim (the function folds dashes); username normalized, because
        // that spelling is the one the student was just shown.
        expect(claimStudentAccount).toHaveBeenCalledWith({
            code: 'ABCD-EFGH-JKMN',
            username: 'ada_lovelace',
            password: 'hunter2hunter2',
            // Null on a build with no site key, which is this one: the widget
            // renders nothing and the claim is exactly what it was.
            captchaToken: null,
        });
        expect(await screen.findByText('your pieces')).toBeInTheDocument();
    });

    it('normalizes a username typed in capitals and says so before it is claimed', async () => {
        const user = userEvent.setup();
        renderClaim();

        await enterCode(user);
        await fillCredentials(user, 'Ada_Lovelace');
        expect(screen.getByText(/You will sign in as/)).toHaveTextContent('ada_lovelace');

        await user.click(screen.getByRole('button', { name: 'Create my account' }));
        expect(claimStudentAccount).toHaveBeenCalledWith(expect.objectContaining({ username: 'ada_lovelace' }));
    });

    it('blocks an invalid username and a short password client-side', async () => {
        const user = userEvent.setup();
        renderClaim();

        await enterCode(user);
        await fillCredentials(user, 'no');
        await user.click(screen.getByRole('button', { name: 'Create my account' }));
        expect(screen.getByRole('status')).toHaveTextContent('3-20 lowercase letters, numbers and underscores');
        expect(claimStudentAccount).not.toHaveBeenCalled();

        await user.clear(screen.getByLabelText('Username'));
        await user.type(screen.getByLabelText('Username'), 'ada_lovelace');
        await user.clear(screen.getByLabelText('Password'));
        await user.clear(screen.getByLabelText('Confirm password'));
        await user.type(screen.getByLabelText('Password'), 'short');
        await user.type(screen.getByLabelText('Confirm password'), 'short');
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(screen.getByRole('status')).toHaveTextContent('at least 8 characters');
        expect(claimStudentAccount).not.toHaveBeenCalled();
    });

    it('blocks a password over the byte ceiling client-side', async () => {
        const user = userEvent.setup();
        renderClaim();

        await enterCode(user);
        // 40 characters and 80 UTF-8 bytes: far over the floor that used to be
        // the only thing checked here, and over the ceiling bcrypt imposes — the
        // function would refuse this while naming the MINIMUM.
        await fillCredentials(user, 'ada_lovelace', 'é'.repeat(40));
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(screen.getByRole('status')).toHaveTextContent('too long');
        expect(claimStudentAccount).not.toHaveBeenCalled();
    });

    it('blocks a password without a digit client-side, before the code is spent', async () => {
        const user = userEvent.setup();
        renderClaim();

        await enterCode(user);
        // Long enough, but Supabase Auth requires letters AND digits; letting it
        // through would turn into a "could not set up the account" from the
        // function's updateUserById instead of a sentence a child can act on.
        await fillCredentials(user, 'ada_lovelace', 'pianopiano');
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(screen.getByRole('status')).toHaveTextContent('at least one letter and one number');
        expect(claimStudentAccount).not.toHaveBeenCalled();
        // The rule is stated up front, not only on refusal.
        expect(screen.getByText('At least 8 characters, with a letter and a number.')).toBeInTheDocument();
    });

    it('keeps everything typed when the server says the username is taken', async () => {
        const user = userEvent.setup();
        claimStudentAccount.mockRejectedValue(new StudentAuthError('That username is taken', 'username_taken'));
        renderClaim();

        await enterCode(user);
        await fillCredentials(user);
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(await screen.findByText('That username is taken')).toBeInTheDocument();
        expect(screen.getByLabelText('Username')).toHaveValue('ada_lovelace');
        expect(screen.getByLabelText('Password')).toHaveValue('hunter2hunter2');
    });

    it('says under the password when the server refuses it as common or breached, keeping the step', async () => {
        const user = userEvent.setup();
        const refusal = 'That password is too common or has appeared in a data breach. Choose a different one.';
        claimStudentAccount.mockRejectedValue(new StudentAuthError(refusal, 'weak_password'));
        renderClaim();

        await enterCode(user);
        await fillCredentials(user);
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        const message = await screen.findByText(refusal);
        const confirmField = screen.getByLabelText('Confirm password');
        expect(message.compareDocumentPosition(confirmField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByLabelText('Username')).toHaveValue('ada_lovelace');
        expect(screen.getByLabelText('Password')).toHaveValue('hunter2hunter2');
        expect(screen.getByRole('button', { name: 'Create my account' })).toBeEnabled();
    });

    it('tells the student up front that common and breached passwords are refused', async () => {
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);

        expect(screen.getByText(/common passwords.*data breach.*not accepted/i)).toBeInTheDocument();
    });

    it('returns to the code step with the code still typed when the code is refused', async () => {
        const user = userEvent.setup();
        claimStudentAccount.mockRejectedValue(new StudentAuthError('That code did not work', 'invalid_code'));
        renderClaim();

        await enterCode(user);
        await fillCredentials(user);
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(await screen.findByText('That code did not work')).toBeInTheDocument();
        expect(screen.getByLabelText('Setup code')).toHaveValue('ABCD-EFGH-JKMN');
    });

    describe('a refused code', () => {
        let motion: ReturnType<typeof stubAnimate>;
        afterEach(() => motion.restore());

        it('shakes the code field, marks it, and selects the code for retyping', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            claimStudentAccount.mockRejectedValue(new StudentAuthError('That code did not work', 'invalid_code'));
            renderClaim();

            await enterCode(user);
            await fillCredentials(user);
            await user.click(screen.getByRole('button', { name: 'Create my account' }));

            const field = await screen.findByLabelText('Setup code');
            await waitFor(() => expect(motion.animate).toHaveBeenCalledTimes(1));
            // On the field's wrapper, a 280ms decaying translateX.
            expect(motion.animate.mock.contexts[0]).toBe(field.parentElement);
            expect(motion.animate.mock.calls[0]).toEqual([
                expect.arrayContaining([{ transform: 'translateX(-6px)' }]),
                { duration: 280, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
            ]);
            expect(field).toHaveAttribute('aria-invalid', 'true');
            expect(field).toHaveFocus();
            expect((field as HTMLInputElement).selectionStart).toBe(0);
            expect((field as HTMLInputElement).selectionEnd).toBe('ABCD-EFGH-JKMN'.length);
            expect(screen.getByText('That code did not work')).toHaveClass('ui-error-in');

            // Editing clears the mark.
            await user.type(field, 'X');
            expect(field).not.toHaveAttribute('aria-invalid');
        });

        it('shakes again for a second refusal', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            claimStudentAccount.mockRejectedValue(new StudentAuthError('That code did not work', 'invalid_code'));
            renderClaim();

            await enterCode(user);
            await fillCredentials(user);
            await user.click(screen.getByRole('button', { name: 'Create my account' }));
            await waitFor(() => expect(motion.animate).toHaveBeenCalledTimes(1));

            await user.click(screen.getByRole('button', { name: 'Next' }));
            await user.click(screen.getByRole('button', { name: 'Create my account' }));
            await waitFor(() => expect(motion.animate).toHaveBeenCalledTimes(2));
        });

        it('never shakes for the shape check while typing', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            renderClaim();

            await enterCode(user, 'ABCD');

            expect(await screen.findByText('That doesn’t look like a complete code')).toBeInTheDocument();
            expect(motion.animate).not.toHaveBeenCalled();
            expect(screen.getByLabelText('Setup code')).not.toHaveAttribute('aria-invalid');
        });

        it('does not move under reduced motion, but still marks and selects the field', async () => {
            motion = stubAnimate({ reducedMotion: true });
            const user = userEvent.setup();
            claimStudentAccount.mockRejectedValue(new StudentAuthError('That code did not work', 'invalid_code'));
            renderClaim();

            await enterCode(user);
            await fillCredentials(user);
            await user.click(screen.getByRole('button', { name: 'Create my account' }));

            const field = await screen.findByLabelText('Setup code');
            await waitFor(() => expect(field).toHaveFocus());
            expect(motion.animate).not.toHaveBeenCalled();
            expect(field).toHaveAttribute('aria-invalid', 'true');
            expect((field as HTMLInputElement).selectionEnd).toBe('ABCD-EFGH-JKMN'.length);
        });
    });

    it('sends them to sign in when the claim landed but the session did not', async () => {
        const user = userEvent.setup();
        claimStudentAccount.mockRejectedValue(
            new StudentAuthError('Your account is set up — sign in with your new username.', 'claimed_sign_in_failed'),
        );
        renderClaim();

        await enterCode(user);
        await fillCredentials(user);
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        // The code is spent: nothing here may suggest trying again.
        expect(await screen.findByText('Your account is set up — sign in with your new username.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Create my account' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('link', { name: 'Go to sign in' }));
        expect(await screen.findByText('sign in')).toBeInTheDocument();
    });
});

/**
 * Turnstile switched on with a stubbed `window.turnstile`, as
 * tests/auth/turnstileField.test.tsx does it. Cloudflare's always-passes test
 * site key; `rendered` collects the widgets in mount order.
 */
const withTurnstile = () => {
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

describe('StudentClaimPage with Turnstile on', () => {
    // student-claim signs the student in with a password grant, and GoTrue's
    // captcha is project-wide: without a token here, switching it on would
    // refuse every claim at that grant (QA round 4 review of #57).
    it('renders nothing at all without a site key, which is every build today', async () => {
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);
        expect(screen.queryByTestId('turnstile-field')).not.toBeInTheDocument();
    });

    it('puts the check on the step that posts, not on the code step', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderClaim();

        // Step one never leaves the browser: a challenge in front of a child
        // typing a code off paper would be a gate on nothing.
        expect(rendered).toHaveLength(0);
        await enterCode(user);
        await waitFor(() => expect(rendered).toHaveLength(1));
        expect(rendered[0]).toMatchObject({ action: 'student-claim' });
    });

    it('sends the solved token with the claim', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);
        await fillCredentials(user);
        await waitFor(() => expect(rendered).toHaveLength(1));
        rendered[0]!.callback('cf-token');

        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(claimStudentAccount).toHaveBeenCalledWith(
            expect.objectContaining({ code: 'ABCD-EFGH-JKMN', captchaToken: 'cf-token' }),
        );
    });

    it('asks for the check last, and spends no code without it', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);
        await fillCredentials(user, 'ada_lovelace', 'short', 'short');
        // Cloudflare decided this visitor gets a challenge, so there is one on
        // screen to point at.
        await waitFor(() => expect(rendered).toHaveLength(1));
        act(() => rendered[0]!['before-interactive-callback']!());

        // The password rule first: a form with a typo in it is not first told
        // off about the robot check.
        await user.click(screen.getByRole('button', { name: 'Create my account' }));
        expect(screen.getByRole('status')).not.toHaveTextContent('I’m human');

        await user.clear(screen.getByLabelText('Password'));
        await user.clear(screen.getByLabelText('Confirm password'));
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.type(screen.getByLabelText('Confirm password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(await screen.findByText(/Finish the “I’m human” check/)).toBeInTheDocument();
        expect(claimStudentAccount).not.toHaveBeenCalled();
    });

    it('does not resume an abandoned claim after Back, even when a later token arrives', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user, 'ABCD-EFGH-JKMN');
        await fillCredentials(user);
        await waitFor(() => expect(rendered).toHaveLength(1));
        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        await user.click(screen.getByRole('button', { name: 'Back to the code' }));
        await user.clear(screen.getByLabelText('Setup code'));
        await enterCode(user, '2345-6789-ABCD');
        await waitFor(() => expect(rendered).toHaveLength(2));
        act(() => rendered[1]!.callback('new-widget-token'));
        await act(async () => undefined);

        expect(claimStudentAccount).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Create my account' })).toBeEnabled();
        expect(screen.queryByText('your pieces')).not.toBeInTheDocument();
    });

    it('puts up a fresh challenge after a refusal, because the card is still live', async () => {
        // Every refusal the claim can answer with now leaves the code unspent —
        // student-claim signs the student in BEFORE it spends it — so every one
        // of them is retryable, and a retry needs a new token: the old one is
        // spent the moment it is redeemed.
        claimStudentAccount.mockRejectedValue(
            new StudentAuthError('That “I’m human” check didn’t go through. Try it again.', 'captcha_failed'),
        );
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderClaim();
        await enterCode(user);
        await fillCredentials(user);
        await waitFor(() => expect(rendered).toHaveLength(1));
        rendered[0]!.callback('cf-token');

        await user.click(screen.getByRole('button', { name: 'Create my account' }));

        expect(await screen.findByText(/didn’t go through/)).toBeInTheDocument();
        // Still on the credential step with the code intact behind it, and a
        // second widget mounted for the retry.
        expect(screen.getByRole('button', { name: 'Create my account' })).toBeInTheDocument();
        await waitFor(() => expect(rendered).toHaveLength(2));
    });
});
