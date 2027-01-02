import { readFileSync } from 'node:fs';

import { AuthApiError } from '@supabase/supabase-js';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GOOGLE_SIGN_IN_UNAVAILABLE } from '@/features/auth/authErrors';
import { ForgotPasswordPage } from '@/features/auth/ForgotPasswordPage';
import { GoogleSignInError } from '@/features/auth/googleSignIn';
import type * as googleSignInModule from '@/features/auth/googleSignIn';
import { LoginPage } from '@/features/auth/LoginPage';
import { RegisterPage } from '@/features/auth/RegisterPage';
import { useViewport } from '@/test/touchLayout';

const signInWithPassword = vi.hoisted(() => vi.fn());
const signUpWithPassword = vi.hoisted(() => vi.fn());
const requestEmailSignUpCode = vi.hoisted(() => vi.fn());
const verifyEmailSignUpCode = vi.hoisted(() => vi.fn());
const requestPasswordReset = vi.hoisted(() => vi.fn());
const startGoogleSignIn = vi.hoisted(() => vi.fn());

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({ session: null, loading: false }),
    isRegisteredSession: () => false,
    signInWithPassword: (...args: unknown[]) => signInWithPassword(...args),
    signUpWithPassword: (...args: unknown[]) => signUpWithPassword(...args),
    requestEmailSignUpCode: (...args: unknown[]) => requestEmailSignUpCode(...args),
    verifyEmailSignUpCode: (...args: unknown[]) => verifyEmailSignUpCode(...args),
    requestPasswordReset: (...args: unknown[]) => requestPasswordReset(...args),
}));

vi.mock('@/features/auth/googleSignIn', async (importOriginal) => {
    const actual = await importOriginal<typeof googleSignInModule>();
    return {
        ...actual,
        startGoogleSignIn: (...args: unknown[]) => startGoogleSignIn(...args),
    };
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    signInWithPassword.mockReset();
    signUpWithPassword.mockReset();
    requestEmailSignUpCode.mockReset();
    verifyEmailSignUpCode.mockReset();
    requestPasswordReset.mockReset();
    startGoogleSignIn.mockReset();
});

const renderRegister = () =>
    render(
        <MemoryRouter initialEntries={['/register']}>
            <Routes>
                <Route path="/register" element={<RegisterPage />} />
                <Route path="/library" element={<p>library</p>} />
            </Routes>
        </MemoryRouter>,
    );

describe('Auth pages', () => {
    it('renders login form with links to register and forgot password', () => {
        useViewport({ width: 1280, coarse: false });
        render(
            <MemoryRouter initialEntries={['/login']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                </Routes>
            </MemoryRouter>,
        );
        expect(screen.getByRole('heading', { name: 'Log in' })).toBeInTheDocument();
        expect(screen.getByLabelText('Email')).not.toHaveAttribute('placeholder');
        expect(screen.getByRole('button', { name: 'Log in' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/forgot-password');
        expect(screen.getByRole('link', { name: 'Create one' })).toHaveAttribute('href', '/register');
        expect(screen.getByRole('link', { name: 'Student sign in' })).toHaveAttribute('href', '/student');
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
        expect(screen.getByRole('main')).toHaveClass('safe-split-pane');
        const art = screen.getByText('both on this page, right now').closest('aside');
        expect(art).toHaveAttribute('aria-hidden', 'true');
        expect(art).toHaveAttribute('inert');
        expect(art).toHaveTextContent('Your teacher, your section and your own devices all open the same page.');
    });

    it('sets the login lines under the form left-aligned at 15px and the submit at 52px', () => {
        render(
            <MemoryRouter initialEntries={['/login']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                </Routes>
            </MemoryRouter>,
        );
        expect(screen.getByRole('button', { name: 'Log in' })).toHaveClass('min-h-13', 'text-base');
        for (const text of [/No account yet\?/, /Here for a lesson\?/]) {
            const line = screen.getByText(text).closest('p');
            expect(line).toHaveClass('text-left', 'text-[15px]', 'text-ink-muted');
            expect(line).not.toHaveClass('text-center');
        }
        expect(screen.getByText(/Here for a lesson\?/).closest('p')).toHaveClass('border-[#e3dfd3]');
        expect(screen.getByRole('link', { name: 'Create one' })).not.toHaveClass('text-sm');
    });

    it('honors next=/library after a successful sign-in', async () => {
        signInWithPassword.mockResolvedValue(undefined);
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login?next=/library']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/library" element={<p>library</p>} />
                </Routes>
            </MemoryRouter>,
        );
        await user.type(screen.getByLabelText('Email'), 'teacher@cleffy.local');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test');
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        // The trailing null is the inertness guarantee: with no
        // VITE_TURNSTILE_SITE_KEY in the build, the form renders no widget and
        // sends no captcha token, so session.ts omits `options` entirely and
        // the request on the wire is the one it has always been.
        expect(signInWithPassword).toHaveBeenCalledWith('teacher@cleffy.local', 'cleffy-local-test', null);
        expect(await screen.findByText('library')).toBeInTheDocument();
    });

    it('swaps the submit label in place while it signs in', async () => {
        signInWithPassword.mockReturnValue(new Promise(() => undefined));
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                </Routes>
            </MemoryRouter>,
        );
        await user.type(screen.getByLabelText('Email'), 'teacher@cleffy.local');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test');
        await user.click(screen.getByRole('button', { name: 'Log in' }));

        // Both captions stay in the button (SwapLabel), so it keeps the wider
        // one's width; only the active one names it.
        const busy = screen.getByRole('button', { name: 'Signing in…' });
        expect(busy).toBeDisabled();
        expect(within(busy).getByText('Log in')).toHaveAttribute('aria-hidden', 'true');
    });

    it('rejects an open-redirect next and still lands on the library', async () => {
        signInWithPassword.mockResolvedValue(undefined);
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login?next=https://evil.example']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/library" element={<p>library</p>} />
                </Routes>
            </MemoryRouter>,
        );
        await user.type(screen.getByLabelText('Email'), 'teacher@cleffy.local');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test');
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        expect(await screen.findByText('library')).toBeInTheDocument();
    });

    it('honors next=/assignments after a successful sign-in', async () => {
        signInWithPassword.mockResolvedValue(undefined);
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login?next=/assignments']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/assignments" element={<p>assignments</p>} />
                </Routes>
            </MemoryRouter>,
        );
        await user.type(screen.getByLabelText('Email'), 'teacher@cleffy.local');
        await user.type(screen.getByLabelText('Password'), 'cleffy-local-test');
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        expect(await screen.findByText('assignments')).toBeInTheDocument();
    });

    it('shows the register form at once, with the 16+ line under it and a link to login', () => {
        render(
            <MemoryRouter initialEntries={['/register']}>
                <Routes>
                    <Route path="/register" element={<RegisterPage />} />
                </Routes>
            </MemoryRouter>,
        );
        for (const label of ['Where do you live?', 'Birth month', 'Birth year']) {
            expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
        }
        expect(screen.getByLabelText('Email')).not.toHaveAttribute('placeholder');
        expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Create account' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Email me a code' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Use a password instead' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Log in' })).toHaveAttribute('href', '/login');
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
        expect(screen.getByRole('main')).toHaveClass('safe-split-pane');
        const note = screen.getByText(/16 or older/);
        expect(note).toHaveTextContent(
            "By continuing you confirm you're 16 or older and agree to the Terms of Service and Privacy Policy.",
        );
        expect(screen.queryByText(/By creating an account/)).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
        expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
        const line = screen.getByRole('link', { name: 'Log in' }).closest('p');
        expect(line).toHaveClass('text-left', 'text-[15px]');
        expect(line).not.toHaveClass('text-center');
        expect(screen.getByRole('button', { name: 'Email me a code' })).toHaveClass('min-h-13');
        expect(note).toHaveClass('text-left', 'text-[15px]', 'text-ink-muted');
        for (const name of ['Terms of Service', 'Privacy Policy']) {
            const link = screen.getByRole('link', { name });
            expect(link).toHaveAttribute('target', '_blank');
            expect(link).toHaveClass('text-accent');
            expect(link).not.toHaveClass('text-sm');
            expect(link).not.toHaveClass('text-xs');
        }
    });

    it('holds a new password to the account policy before calling sign-up', async () => {
        const user = userEvent.setup();
        renderRegister();
        await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
        expect(screen.queryByLabelText('Confirm password')).not.toBeInTheDocument();
        expect(screen.getByText('At least 8 characters, with a letter and a number.')).toBeInTheDocument();

        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.type(screen.getByLabelText('Password'), 'sixsix');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(await screen.findByText('Password must be at least 8 characters.')).toBeInTheDocument();
        expect(screen.queryByText('Passwords do not match.')).not.toBeInTheDocument();

        await user.clear(screen.getByLabelText('Password'));
        await user.type(screen.getByLabelText('Password'), 'lettersonly');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(
            await screen.findByText('Password must include at least one letter and one number.'),
        ).toBeInTheDocument();
        expect(signUpWithPassword).not.toHaveBeenCalled();

        await user.clear(screen.getByLabelText('Password'));
        await user.type(screen.getByLabelText('Password'), 'letters4ever');
        signUpWithPassword.mockResolvedValue({ needsEmailConfirmation: false });
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(signUpWithPassword).toHaveBeenCalledExactlyOnceWith('teacher@example.com', 'letters4ever', null, {
            method: 'attest_16',
            at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
            v: 1,
        });
        expect(Object.keys(signUpWithPassword.mock.calls[0]![3] as object)).toEqual(['method', 'at', 'v']);
    });

    it('never applies the new-password policy at sign-in, so older short passwords still log in', async () => {
        signInWithPassword.mockResolvedValue(undefined);
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/library" element={<p>library</p>} />
                </Routes>
            </MemoryRouter>,
        );
        expect(screen.queryByText('At least 8 characters, with a letter and a number.')).not.toBeInTheDocument();
        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.type(screen.getByLabelText('Password'), 'abcdef');
        await user.click(screen.getByRole('button', { name: 'Log in' }));
        expect(signInWithPassword).toHaveBeenCalledExactlyOnceWith('teacher@example.com', 'abcdef', null);
    });

    it('starts Google sign-in for the same next path a password sign-in would open', async () => {
        startGoogleSignIn.mockReturnValue(new Promise(() => undefined));
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login?next=/assignments']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                    <Route path="/assignments" element={<p>assignments</p>} />
                </Routes>
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', { name: 'Continue with Google' }));
        expect(startGoogleSignIn).toHaveBeenCalledExactlyOnceWith('/assignments');
        expect(screen.getByRole('button', { name: 'Continuing…' })).toBeDisabled();
        expect(screen.queryByText('assignments')).not.toBeInTheDocument();
    });

    it('stays on the sign-up page when Google sign-in is not available', async () => {
        startGoogleSignIn.mockRejectedValue(new GoogleSignInError(GOOGLE_SIGN_IN_UNAVAILABLE));
        const user = userEvent.setup();
        renderRegister();
        await user.click(screen.getByRole('button', { name: 'Continue with Google' }));
        expect(startGoogleSignIn).toHaveBeenCalledExactlyOnceWith('/library');
        expect(await screen.findByText(GOOGLE_SIGN_IN_UNAVAILABLE)).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Create account' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
    });

    it('emails a code, then creates the account and opens the library', async () => {
        requestEmailSignUpCode.mockResolvedValue({ sessionReady: false });
        verifyEmailSignUpCode.mockResolvedValue(undefined);
        const user = userEvent.setup();
        renderRegister();
        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));

        expect(requestEmailSignUpCode).toHaveBeenCalledExactlyOnceWith('teacher@example.com', null, {
            method: 'attest_16',
            at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
            v: 1,
        });
        expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
        expect(screen.getByText(/6-digit code to teacher@example.com/)).toBeInTheDocument();
        expect(screen.getByText(/expires after an hour/i)).toBeInTheDocument();

        await user.type(screen.getByLabelText('Code'), '123 456');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(verifyEmailSignUpCode).toHaveBeenCalledExactlyOnceWith('teacher@example.com', '123456');
        expect(await screen.findByText('library')).toBeInTheDocument();
    });

    it('opens the library immediately when the code request already signed them in', async () => {
        requestEmailSignUpCode.mockResolvedValue({ sessionReady: true });
        const user = userEvent.setup();
        renderRegister();
        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));
        expect(await screen.findByText('library')).toBeInTheDocument();
        expect(verifyEmailSignUpCode).not.toHaveBeenCalled();
    });

    it('keeps a short code on the page and names a wrong or expired one', async () => {
        requestEmailSignUpCode.mockResolvedValue({ sessionReady: false });
        verifyEmailSignUpCode.mockRejectedValue(
            Object.assign(new Error('Token has expired or is invalid'), { code: 'otp_expired' }),
        );
        const user = userEvent.setup();
        renderRegister();
        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));
        await screen.findByLabelText('Code');

        await user.type(screen.getByLabelText('Code'), '12345');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(await screen.findByText('Enter the 6-digit code from your email.')).toBeInTheDocument();
        expect(verifyEmailSignUpCode).not.toHaveBeenCalled();

        await user.type(screen.getByLabelText('Code'), '6');
        await user.click(screen.getByRole('button', { name: 'Create account' }));
        expect(await screen.findByText('That code is wrong or has expired. Request a new one.')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
    });

    it('sends another code and can start over with a different email', async () => {
        requestEmailSignUpCode.mockResolvedValue({ sessionReady: false });
        const user = userEvent.setup();
        renderRegister();
        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.click(screen.getByRole('button', { name: 'Email me a code' }));
        await screen.findByRole('button', { name: 'Send a new code' });

        await user.click(screen.getByRole('button', { name: 'Send a new code' }));
        expect(requestEmailSignUpCode).toHaveBeenCalledTimes(2);
        expect(await screen.findByText('We sent a new code to teacher@example.com.')).toBeInTheDocument();

        requestEmailSignUpCode.mockRejectedValueOnce(
            Object.assign(new Error('rate'), { code: 'over_email_send_rate_limit' }),
        );
        await user.click(screen.getByRole('button', { name: 'Send a new code' }));
        expect(await screen.findByText('Too many attempts. Try again later.')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Use a different email' }));
        expect(screen.getByRole('button', { name: 'Email me a code' })).toBeInTheDocument();
        expect(screen.getByLabelText('Email')).toHaveValue('');
    });

    it('reveals the sign-up password from the keyboard without submitting or asking to confirm it', async () => {
        const user = userEvent.setup();
        renderRegister();
        await user.click(screen.getByRole('button', { name: 'Use a password instead' }));
        const password = screen.getByLabelText('Password');
        expect(password).toHaveAttribute('type', 'password');
        expect(password).toHaveAttribute('autocomplete', 'new-password');

        await user.type(screen.getByLabelText('Email'), 'teacher@example.com');
        await user.type(password, 'letters4ever');
        const show = screen.getByRole('button', { name: 'Show password' });
        expect(show).toHaveAttribute('type', 'button');
        expect(show).toHaveAttribute('aria-pressed', 'false');
        expect(show).toHaveAttribute('aria-controls', 'register-password');
        await user.tab();
        expect(show).toHaveFocus();
        await user.keyboard('{Enter}');

        expect(signUpWithPassword).not.toHaveBeenCalled();
        expect(password).toHaveAttribute('type', 'text');
        expect(password).toHaveValue('letters4ever');
        const hide = screen.getByRole('button', { name: 'Hide password' });
        expect(hide).toHaveAttribute('aria-pressed', 'true');
        await user.keyboard(' ');
        expect(password).toHaveAttribute('type', 'password');
        expect(screen.getByRole('button', { name: 'Show password' })).toHaveAttribute('aria-pressed', 'false');
        expect(signUpWithPassword).not.toHaveBeenCalled();
        expect(screen.queryByText('Passwords do not match.')).not.toBeInTheDocument();
    });

    it('reveals the sign-in password with the same control and does not submit', async () => {
        const user = userEvent.setup();
        render(
            <MemoryRouter initialEntries={['/login']}>
                <Routes>
                    <Route path="/login" element={<LoginPage />} />
                </Routes>
            </MemoryRouter>,
        );
        const password = screen.getByLabelText('Password');
        expect(password).toHaveAttribute('autocomplete', 'current-password');
        expect(screen.queryByLabelText('Confirm password')).not.toBeInTheDocument();
        await user.type(password, 'abcdef');
        await user.click(screen.getByRole('button', { name: 'Show password' }));
        expect(password).toHaveAttribute('type', 'text');
        expect(password).toHaveValue('abcdef');
        expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute('aria-pressed', 'true');
        expect(signInWithPassword).not.toHaveBeenCalled();
    });
});

const cspSmokeSteps = (route: string) => {
    const script = readFileSync(`${process.cwd()}/scripts/csp-smoke.mjs`, 'utf8');
    const start = script.indexOf(`await visit('${route}',`);
    const end = script.indexOf('await visit(', start + 1);
    const block = script.slice(start, end);
    return {
        found: start >= 0,
        selectors: [...block.matchAll(/page\.(?:waitForSelector|selectOption|fill|click)\('([^']+)'/g)].map(
            (m) => m[1]!,
        ),
        roles: [...block.matchAll(/getByRole\('([^']+)', \{ name: '([^']+)' \}\)/g)].map((m) => ({
            role: m[1]!,
            name: m[2]!,
        })),
    };
};

describe('scripts/csp-smoke.mjs against the auth pages', () => {
    it.each([
        [
            '/login',
            () =>
                render(
                    <MemoryRouter initialEntries={['/login']}>
                        <LoginPage />
                    </MemoryRouter>,
                ),
        ],
        ['/register', renderRegister],
    ])('finds every element its %s step waits for or drives', (route, renderPage) => {
        renderPage();
        const steps = cspSmokeSteps(route);
        expect(steps.found).toBe(true);
        expect(steps.selectors.length).toBeGreaterThan(0);
        for (const selector of steps.selectors) {
            expect(document.querySelector(selector), `CSP smoke ${route} selector ${selector}`).not.toBeNull();
        }
        for (const { role, name } of steps.roles) {
            expect(screen.queryByRole(role, { name }), `CSP smoke ${route} ${role} "${name}"`).not.toBeNull();
        }
    });
});

describe('ForgotPasswordPage', () => {
    const NEUTRAL = /If an account exists for ana@x\.test, we’ve sent it a link/;

    const submit = async (email = 'ana@x.test') => {
        render(
            <MemoryRouter initialEntries={['/forgot-password']}>
                <Routes>
                    <Route path="/forgot-password" element={<ForgotPasswordPage />} />
                </Routes>
            </MemoryRouter>,
        );
        const user = userEvent.setup();
        await user.type(screen.getByLabelText('Email'), email);
        await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    };

    it('answers a sent link with the neutral confirmation', async () => {
        requestPasswordReset.mockResolvedValue(undefined);
        await submit();
        expect(await screen.findByText(NEUTRAL)).toBeInTheDocument();
        expect(requestPasswordReset).toHaveBeenCalledWith('ana@x.test', null);
        expect(screen.getByText(/Check your spam folder/)).toHaveClass('text-left', 'text-[15px]');
        expect(screen.getByRole('link', { name: /log in/i }).closest('p')).toHaveClass('text-left', 'text-[15px]');
    });

    it('answers an error only an existing account can cause exactly like a success', async () => {
        // GoTrue's 200 for an unknown address and these must be indistinguishable.
        requestPasswordReset.mockRejectedValue(
            new AuthApiError(
                'For security purposes, you can only request this after 41 seconds.',
                429,
                'over_email_send_rate_limit',
            ),
        );
        await submit();
        expect(await screen.findByText(NEUTRAL)).toBeInTheDocument();
        cleanup();

        requestPasswordReset.mockRejectedValue(
            new AuthApiError('Error sending recovery email', 500, 'unexpected_failure'),
        );
        await submit();
        expect(await screen.findByText(NEUTRAL)).toBeInTheDocument();
        expect(screen.queryByText(/Could not send/)).not.toBeInTheDocument();
    });

    it('answers the project-wide email cap and a rejected address like a success too', async () => {
        // Both are raised only once GoTrue has found the account: with the cap
        // used up, "wait" would single out exactly the addresses that exist.
        requestPasswordReset.mockRejectedValue(
            new AuthApiError('email rate limit exceeded', 429, 'over_email_send_rate_limit'),
        );
        await submit();
        expect(await screen.findByText(NEUTRAL)).toBeInTheDocument();
        expect(screen.queryByText(/Wait a few minutes/)).not.toBeInTheDocument();
        cleanup();

        requestPasswordReset.mockRejectedValue(
            new AuthApiError('Email address "ana@x.test" is invalid', 400, 'email_address_invalid'),
        );
        await submit();
        expect(await screen.findByText(NEUTRAL)).toBeInTheDocument();
        expect(screen.queryByText(/Enter a valid email/)).not.toBeInTheDocument();
    });

    it('tells the person to wait when the per-IP request limit is hit', async () => {
        requestPasswordReset.mockRejectedValue(
            new AuthApiError('Request rate limit reached', 429, 'over_request_rate_limit'),
        );
        await submit();
        expect(await screen.findByText(/Wait a few minutes, then try again/)).toBeInTheDocument();
        expect(screen.queryByText(NEUTRAL)).not.toBeInTheDocument();
    });

    it('still checks the address before asking the server', async () => {
        // The browser's own type=email check (or the form's) stops it first.
        await submit('not-an-email');
        expect(requestPasswordReset).not.toHaveBeenCalled();
        expect(screen.queryByText(NEUTRAL)).not.toBeInTheDocument();
    });
});
