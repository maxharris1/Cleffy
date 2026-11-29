import { AuthApiError } from '@supabase/supabase-js';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isEmailNotConfirmed, mapAuthError, passwordResetProblem } from '../../src/features/auth/authErrors';
import { ForgotPasswordPage } from '../../src/features/auth/ForgotPasswordPage';
import { LoginPage } from '../../src/features/auth/LoginPage';
import { RegisterPage } from '../../src/features/auth/RegisterPage';
import { resetTurnstileLoaderForTests, type TurnstileRenderOptions } from '../../src/features/auth/turnstile';
import { passAgeScreen } from '../../src/test/ageScreen';

/**
 * Sign-up with email confirmation ON, end to end through the pages — the state
 * production moved to on 2026-10-12 when `mailer_autoconfirm` was turned off.
 *
 * What was broken before this: the confirmation link lives one hour
 * (`mailer_otp_exp = 3600`), and once it died there was no way forward.
 * Signing up again answers "an account with this email already exists, try
 * signing in"; signing in answered GoTrue's `email_not_confirmed`, which had no
 * entry in authErrors.ts and so surfaced as the generic "Could not sign in." —
 * indistinguishable from a wrong password. A new user who read their mail an
 * hour late was stuck, with nothing on screen telling them why or what to do.
 *
 * These tests pin the way out: the error names the email, and a resend sits on
 * both screens a stuck user can actually reach.
 */

const signInWithPassword = vi.hoisted(() => vi.fn());
const signUpWithPassword = vi.hoisted(() => vi.fn());
const requestPasswordReset = vi.hoisted(() => vi.fn());
const resendSignUpConfirmation = vi.hoisted(() => vi.fn());

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({ session: null, loading: false }),
    isRegisteredSession: () => false,
    signInWithPassword: (...args: unknown[]) => signInWithPassword(...args),
    signUpWithPassword: (...args: unknown[]) => signUpWithPassword(...args),
    requestPasswordReset: (...args: unknown[]) => requestPasswordReset(...args),
    resendSignUpConfirmation: (...args: unknown[]) => resendSignUpConfirmation(...args),
}));

beforeEach(() => {
    resendSignUpConfirmation.mockResolvedValue(undefined);
});

afterEach(() => {
    cleanup();
    signInWithPassword.mockReset();
    signUpWithPassword.mockReset();
    requestPasswordReset.mockReset();
    resendSignUpConfirmation.mockReset();
    vi.unstubAllEnvs();
    resetTurnstileLoaderForTests();
    delete (window as { turnstile?: unknown }).turnstile;
    document.getElementById('cf-turnstile-script')?.remove();
});

/** Cloudflare's always-passes test site key; see src/features/auth/turnstile.ts. */
const SITE_KEY = '1x00000000000000000000AA';

/**
 * Turnstile switched on, with a stubbed `window.turnstile` — the harness
 * tests/auth/turnstileField.test.tsx uses, repeated here because the resend is
 * the one place where an UNSOLVED challenge used to be answered with "Sent."
 */
const withTurnstile = () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', SITE_KEY);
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

const EMAIL = 'teacher@example.com';
const PASSWORD = 'letters4ever';

const renderRegister = async () => {
    render(
        <MemoryRouter initialEntries={['/register']}>
            <Routes>
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/library" element={<p>library</p>} />
            </Routes>
        </MemoryRouter>,
    );
    // Past the age screen: these tests are about the form behind it.
    await passAgeScreen();
};

const renderLogin = () =>
    render(
        <MemoryRouter initialEntries={['/login']}>
            <Routes>
                <Route path="/login" element={<LoginPage />} />
                <Route path="/library" element={<p>library</p>} />
            </Routes>
        </MemoryRouter>,
    );

const signUp = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Email'), EMAIL);
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.type(screen.getByLabelText('Confirm password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
};

const logIn = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Email'), EMAIL);
    await user.type(screen.getByLabelText('Password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Log in' }));
};

/** GoTrue's refusal for an account whose address is not confirmed yet. */
const notConfirmed = () => new AuthApiError('Email not confirmed', 400, 'email_not_confirmed');

describe('after signing up with confirmation on', () => {
    it('stays on "Check your email" instead of assuming a session, and says the link expires', async () => {
        // signUp resolves with user but no session when confirmations are on;
        // signUpWithPassword reports that as needsEmailConfirmation. Nothing
        // else in the app calls it, so nothing else assumed otherwise.
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true });
        const user = userEvent.setup();
        await renderRegister();
        await signUp(user);

        expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
        expect(screen.getByText(new RegExp(EMAIL))).toBeInTheDocument();
        expect(screen.queryByText('library')).not.toBeInTheDocument();
        // The hour matters enough to say: it is the whole reason the resend
        // below has to exist.
        expect(screen.getByText(/expires after an hour/i)).toBeInTheDocument();
    });

    it('still signs straight in when confirmation is off, as the local stack has it', async () => {
        // The other half of the same branch — `enable_confirmations = false`
        // locally — so this change cannot have broken the dev loop.
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: false });
        const user = userEvent.setup();
        await renderRegister();
        await signUp(user);

        expect(await screen.findByText('library')).toBeInTheDocument();
    });

    it('can send the confirmation email again, and says so once, from the sign-up screen', async () => {
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true });
        const user = userEvent.setup();
        await renderRegister();
        await signUp(user);

        await user.click(await screen.findByRole('button', { name: 'Send the email again' }));

        expect(resendSignUpConfirmation).toHaveBeenCalledExactlyOnceWith(EMAIL, null);
        // One send per screen, the way the forgot-password form is one submit
        // per screen: a button somebody can click forty times while they wait
        // is a mail bill, and this is the budget the auth-mail reserve exists
        // to protect.
        expect(await screen.findByText(/Sent\./)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Send the email again' })).not.toBeInTheDocument();
    });

    it('reports a resend failure only when the reason is the same for every address', async () => {
        // Same discipline as the forgot-password form. GoTrue's /resend
        // refuses an address with nothing pending and accepts one with a
        // confirmation outstanding, so a button that reported its failures
        // would answer "does this address have an unconfirmed account?".
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true });
        resendSignUpConfirmation.mockRejectedValue(
            new AuthApiError('Email address is invalid', 422, 'email_address_invalid'),
        );
        const user = userEvent.setup();
        await renderRegister();
        await signUp(user);
        await user.click(await screen.findByRole('button', { name: 'Send the email again' }));

        // Address-specific: answered exactly like a success.
        expect(await screen.findByText(/Sent\./)).toBeInTheDocument();
        cleanup();

        // Address-independent (the per-IP limiter in front of the endpoint):
        // safe to name, and the person needs to know to wait.
        resendSignUpConfirmation.mockRejectedValue(
            new AuthApiError('Request rate limit reached', 429, 'over_request_rate_limit'),
        );
        const second = userEvent.setup();
        await renderRegister();
        await signUp(second);
        await second.click(await screen.findByRole('button', { name: 'Send the email again' }));

        expect(await screen.findByText(/Wait a few minutes/)).toBeInTheDocument();
        // Still offered, because waiting and retrying is the advice.
        expect(screen.getByRole('button', { name: 'Send the email again' })).toBeInTheDocument();
    });
});

describe('logging in before confirming', () => {
    it('says the email is what is missing, not that the password was wrong', async () => {
        signInWithPassword.mockRejectedValue(notConfirmed());
        const user = userEvent.setup();
        renderLogin();
        await logIn(user);

        const message = await screen.findByText(/Confirm your email address first/i);
        expect(message).toBeInTheDocument();
        // The old behaviour, and what made this unactionable: the generic
        // fallback, identical to a mistyped password.
        expect(screen.queryByText('Could not sign in.')).not.toBeInTheDocument();
        expect(screen.queryByText('Email or password is incorrect.')).not.toBeInTheDocument();
    });

    it('offers the resend there, closing the loop a dead link used to leave', async () => {
        signInWithPassword.mockRejectedValue(notConfirmed());
        const user = userEvent.setup();
        renderLogin();
        await logIn(user);

        const resend = await screen.findByRole('button', { name: 'Send the email again' });
        await user.click(resend);
        await waitFor(() => expect(resendSignUpConfirmation).toHaveBeenCalledExactlyOnceWith(EMAIL, null));
        expect(await screen.findByText(/Sent\. Open the newest email/)).toHaveClass(
            'text-left',
            'text-[15px]',
            'text-ink-muted',
        );
    });

    it('offers it for no other sign-in failure — it would be a hint about the address', async () => {
        // `email_not_confirmed` is reachable only by someone who already holds
        // the password (GoTrue checks the credential before the flag), so
        // acting on it visibly reveals nothing. A wrong password is the usual
        // invalid_credentials, and nothing appears.
        signInWithPassword.mockRejectedValue(new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'));
        const user = userEvent.setup();
        renderLogin();
        await logIn(user);

        expect(await screen.findByText('Email or password is incorrect.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Send the email again' })).not.toBeInTheDocument();
    });
});

describe('the resend with Turnstile on', () => {
    /** GoTrue's refusal when the token is absent, stale, forged or spent. */
    const captchaRefused = () =>
        new AuthApiError('captcha protection: request disallowed (invalid-input-response)', 400, 'captcha_failed');

    /**
     * The sign-up screen, got to with the sign-up form's OWN challenge solved,
     * and the resend button on the far side of it. `rendered` collects every
     * widget in mount order, so the sign-up form's is [0] and the resend's is
     * the next one.
     */
    const resendFrom = async (user: ReturnType<typeof userEvent.setup>, rendered: TurnstileRenderOptions[]) => {
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: true });
        await renderRegister();
        await waitFor(() => expect(rendered).toHaveLength(1));
        rendered[0]!.callback('cf-signup-token');
        await signUp(user);
        return await screen.findByRole('button', { name: 'Send the email again' });
    };

    it('does not send, and does not say "Sent", before the check is finished', async () => {
        // The bug this closes: the button sent `null` as the token, GoTrue
        // refused the request with captcha_failed, the refusal was unmapped and
        // therefore swallowed as "an address-specific failure", and the
        // component moved to its one-way "Sent." screen. No mail, no way back,
        // and a promise on screen that was never true.
        const rendered = withTurnstile();
        const user = userEvent.setup();
        const resend = await resendFrom(user, rendered);
        await waitFor(() => expect(rendered).toHaveLength(2));
        // Cloudflare put a challenge in front of this visitor and it is unsolved.
        act(() => rendered[1]!['before-interactive-callback']!());

        await user.click(resend);

        expect(await screen.findByText(/Finish the “I’m human” check/)).toBeInTheDocument();
        expect(resendSignUpConfirmation).not.toHaveBeenCalled();
        expect(screen.queryByText(/Sent\./)).not.toBeInTheDocument();
        // Still offered: finishing the check and clicking again is the advice.
        expect(screen.getByRole('button', { name: 'Send the email again' })).toBeInTheDocument();
    });

    it('sends the solved token', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        const resend = await resendFrom(user, rendered);
        await waitFor(() => expect(rendered).toHaveLength(2));

        rendered[1]!.callback('cf-token');
        await user.click(resend);

        expect(resendSignUpConfirmation).toHaveBeenCalledExactlyOnceWith(EMAIL, 'cf-token');
        expect(await screen.findByText(/Sent\./)).toBeInTheDocument();
    });

    it('names a captcha refusal and puts up a fresh challenge instead of claiming "Sent"', async () => {
        // Alike for every address — GoTrue verifies the token before it has
        // looked at anything about the account — so saying it is no oracle, and
        // it is the only honest answer: no mail went out.
        resendSignUpConfirmation.mockRejectedValue(captchaRefused());
        const rendered = withTurnstile();
        const user = userEvent.setup();
        const resend = await resendFrom(user, rendered);
        await waitFor(() => expect(rendered).toHaveLength(2));
        rendered[1]!.callback('cf-token');

        await user.click(resend);

        expect(await screen.findByText(/didn’t go through/)).toBeInTheDocument();
        expect(screen.queryByText(/Sent\./)).not.toBeInTheDocument();
        // A token is spent on redemption, so the retry needs a new challenge:
        // the field is remounted, which is a third render of a widget here.
        await waitFor(() => expect(rendered).toHaveLength(3));
    });
});

describe('the resend offered on the login page', () => {
    it('comes back for a second unconfirmed address rather than still reading "Sent"', async () => {
        // The resend is single-use by design (one send, then a permanent
        // "Sent." screen). Without a key on it React kept the same instance
        // when `unconfirmed` changed, so after a send for one address the
        // SECOND address's notice showed that screen — a claim that mail had
        // gone to an address nothing was ever sent to.
        signInWithPassword.mockRejectedValue(notConfirmed());
        const user = userEvent.setup();
        renderLogin();
        await logIn(user);
        await user.click(await screen.findByRole('button', { name: 'Send the email again' }));
        expect(await screen.findByText(/Sent\./)).toBeInTheDocument();

        // A second address, same refusal.
        await user.clear(screen.getByLabelText('Email'));
        await user.type(screen.getByLabelText('Email'), 'someone-else@example.com');
        await user.click(screen.getByRole('button', { name: 'Log in' }));

        expect(await screen.findByRole('button', { name: 'Send the email again' })).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Send the email again' }));
        expect(resendSignUpConfirmation).toHaveBeenLastCalledWith('someone-else@example.com', null);
    });
});

describe('the password-reset form with Turnstile on', () => {
    const renderForgot = () =>
        render(
            <MemoryRouter initialEntries={['/forgot-password']}>
                <Routes>
                    <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                    <Route path="/login" element={<p>log in</p>} />
                </Routes>
            </MemoryRouter>,
        );

    it('says a captcha refusal instead of "Check your email"', async () => {
        // The same bug as the resend, on the form that had the careful
        // oracle-proof silence to begin with: a captcha refusal sends no mail,
        // and swallowing it showed the success screen to someone who will
        // never get one.
        requestPasswordReset.mockRejectedValue(
            new AuthApiError('captcha protection: request disallowed', 400, 'captcha_failed'),
        );
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderForgot();
        await waitFor(() => expect(rendered).toHaveLength(1));
        rendered[0]!.callback('cf-token');

        await user.type(screen.getByLabelText('Email'), EMAIL);
        await user.click(screen.getByRole('button', { name: 'Send reset link' }));

        expect(await screen.findByText(/didn’t go through/)).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Check your email' })).not.toBeInTheDocument();
    });

    it('still says nothing about anything that depends on the address', () => {
        // The rule the captcha entry had to be added without breaking.
        expect(passwordResetProblem(new AuthApiError('captcha protection', 400, 'captcha_failed'))).toMatch(
            /didn’t go through/,
        );
        for (const err of [
            new AuthApiError('Email rate limit exceeded', 429, 'over_email_send_rate_limit'),
            new AuthApiError('Email address is invalid', 422, 'email_address_invalid'),
            new AuthApiError('Error sending recovery email', 500, 'unexpected_failure'),
        ]) {
            expect(passwordResetProblem(err), err.code).toBeNull();
        }
    });
});

describe('the error mapping itself', () => {
    it('reads email_not_confirmed from a thrown error and from a redirect description alike', () => {
        // Two shapes reach this: an AuthApiError with a code from the client,
        // and a bare `error_description` sentence out of the address bar,
        // which carries no code at all (authUrlError.ts).
        expect(isEmailNotConfirmed(notConfirmed())).toBe(true);
        expect(isEmailNotConfirmed('Email not confirmed')).toBe(true);
        expect(mapAuthError(notConfirmed(), 'fallback')).toMatch(/Confirm your email address first/i);
        expect(mapAuthError('Email not confirmed', 'fallback')).toMatch(/Confirm your email address first/i);
    });

    it('does not fire for anything else', () => {
        for (const err of [
            new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'),
            new AuthApiError('User already registered', 422, 'user_already_exists'),
            'Email link is invalid or has expired',
            '',
            null,
        ]) {
            expect(isEmailNotConfirmed(err), String(err)).toBe(false);
        }
    });

    it('still names an expired email link, which is how a dead confirm link arrives', () => {
        // GoTrue redirects a dead signup link to redirect_to with
        // `error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`.
        // AuthCallbackPage reads that itself and maps it through here.
        expect(mapAuthError('Email link is invalid or has expired', 'fallback')).toBe(
            'This link has expired. Request a new one.',
        );
        expect(mapAuthError({ code: 'otp_expired' }, 'fallback')).toBe('This link has expired. Request a new one.');
    });
});
