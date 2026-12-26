import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as sessionModule from '@/features/auth/session';
import { resetTurnstileLoaderForTests, type TurnstileRenderOptions } from '@/features/auth/turnstile';
import { discardedChangesNotice, keptChangesNotice } from '@/features/student/keptChangesNotice';
import { ACCOUNT_DELETED, SIGNED_OUT_BY_TEACHER, StudentLoginPage } from '@/features/student/StudentLoginPage';
import { StudentAuthError } from '@/features/student/studentApi';
import type * as studentApiModule from '@/features/student/studentApi';
import { stubAnimate } from '@/test/animate';

const loginStudent = vi.fn();

// The real module spread, so the StudentAuthError the tests throw is the class
// the page checks with instanceof.
vi.mock('@/features/student/studentApi', async (importOriginal) => ({
    ...(await importOriginal<typeof studentApiModule>()),
    loginStudent: (...args: unknown[]) => loginStudent(...args),
}));

// Nobody is signed in on this page by definition — it is the page that gets a
// student a session. userTypeOf stays real so that contract is exercised.
vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof sessionModule>()),
    useSession: () => ({ session: null, loading: false, lastEvent: null }),
}));

const AssignmentsUrl = () => <p>your pieces{useLocation().search}</p>;

const renderLogin = (state?: unknown, search = '') =>
    render(
        <MemoryRouter initialEntries={[{ pathname: '/student', search, state }]}>
            <Routes>
                <Route path="/student" element={<StudentLoginPage />} />
                <Route path="/assignments" element={<AssignmentsUrl />} />
            </Routes>
        </MemoryRouter>,
    );

beforeEach(() => {
    vi.clearAllMocks();
    loginStudent.mockResolvedValue('Ada Lovelace');
});

afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    resetTurnstileLoaderForTests();
    delete (window as { turnstile?: unknown }).turnstile;
    document.getElementById('cf-turnstile-script')?.remove();
});

/**
 * Turnstile switched on with a stubbed `window.turnstile`, the harness
 * tests/auth/turnstileField.test.tsx uses. Cloudflare's always-passes test site
 * key; `rendered` collects the widgets in mount order.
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

describe('StudentLoginPage', () => {
    it('takes one identifier and a password, and points at the ways in it does not own', () => {
        renderLogin();
        expect(screen.getByLabelText('Username or email')).toBeInTheDocument();
        expect(screen.getByLabelText('Password')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /setup code/ })).toHaveAttribute('href', '/student/claim');
        expect(screen.getByRole('link', { name: /Forgot your password/ })).toHaveAttribute('href', '/forgot-password');
        expect(screen.getByRole('link', { name: 'I am a teacher' })).toHaveAttribute('href', '/login');
        // A student account exists because a teacher made it; there is nothing to register.
        expect(screen.queryByRole('link', { name: /Create one/ })).not.toBeInTheDocument();
    });

    it('sets the lines under the form left-aligned at 15px and the submit at 52px', () => {
        renderLogin();
        for (const name of [/setup code/, /Forgot your password/, 'I am a teacher']) {
            const line = screen.getByRole('link', { name }).closest('p');
            expect(line).toHaveClass('text-left', 'text-[15px]');
            expect(line).not.toHaveClass('text-center');
        }
        expect(screen.getByRole('button', { name: 'Open my music' })).toHaveClass('min-h-13');
        expect(screen.getByText(/Sign in with a username/)).toHaveClass('text-left', 'text-[15px]', 'text-ink-muted');
    });

    it('sends the identifier exactly as typed and opens the assignments', async () => {
        const user = userEvent.setup();
        renderLogin();

        await user.type(screen.getByLabelText('Username or email'), '  Ada_Lovelace ');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        // Unnormalized on purpose: the server folds case and space itself. The
        // third argument is the Turnstile token, null on a build with no site
        // key — which is this one, and every build until Max sets one.
        expect(loginStudent).toHaveBeenCalledWith('  Ada_Lovelace ', 'hunter2hunter2', null);
        expect(await screen.findByText('your pieces')).toBeInTheDocument();
    });

    it('lands a student who opened the call join link back on that link', async () => {
        const user = userEvent.setup();
        renderLogin(undefined, '?call=join');

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(await screen.findByText('your pieces?call=join')).toBeInTheDocument();
    });

    it('asks for both fields instead of calling the server with nothing', async () => {
        const user = userEvent.setup();
        renderLogin();

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(screen.getByRole('status')).toHaveTextContent('Type your username and password.');
        expect(loginStudent).not.toHaveBeenCalled();
    });

    it('shows the failure verbatim and stays on the page', async () => {
        const user = userEvent.setup();
        loginStudent.mockRejectedValue(new Error('That username and password did not work'));
        renderLogin();

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'wrongpassword');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(await screen.findByText('That username and password did not work')).toBeInTheDocument();
        expect(screen.queryByText('your pieces')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open my music' })).toBeEnabled();
    });

    describe('a refused sign-in', () => {
        let motion: ReturnType<typeof stubAnimate>;
        afterEach(() => motion.restore());

        const signIn = async (user: ReturnType<typeof userEvent.setup>) => {
            await user.type(screen.getByLabelText('Username or email'), 'ada');
            await user.type(screen.getByLabelText('Password'), 'wrong-password');
            await user.click(screen.getByRole('button', { name: 'Open my music' }));
        };

        it('shakes the fields and selects the password for retyping', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            loginStudent.mockRejectedValue(
                new StudentAuthError('That username and password did not work', 'invalid_credentials'),
            );
            renderLogin();

            await signIn(user);

            const password = screen.getByLabelText('Password') as HTMLInputElement;
            await waitFor(() => expect(password).toHaveFocus());
            expect(motion.animate).toHaveBeenCalledTimes(1);
            expect(motion.animate.mock.contexts[0]).toContainElement(password);
            expect(motion.animate.mock.contexts[0]).toContainElement(screen.getByLabelText('Username or email'));
            expect(password.selectionStart).toBe(0);
            expect(password.selectionEnd).toBe('wrong-password'.length);
            expect(password).toHaveAttribute('aria-invalid', 'true');
            expect(screen.getByLabelText('Username or email')).toHaveAttribute('aria-invalid', 'true');

            await user.type(password, 'x');
            expect(password).not.toHaveAttribute('aria-invalid');
        });

        it('keys the error line apart from the robot check beside it', async () => {
            motion = stubAnimate();
            const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const user = userEvent.setup();
            // Before any refusal both would be key 0.
            loginStudent.mockRejectedValue(new Error('Could not reach Cleffy.'));
            renderLogin();

            await signIn(user);

            expect(await screen.findByText('Could not reach Cleffy.')).toBeInTheDocument();
            expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
            errors.mockRestore();
        });

        it('does not shake for a failure that is not the credential', async () => {
            motion = stubAnimate();
            const user = userEvent.setup();
            loginStudent.mockRejectedValue(new Error('Could not reach Cleffy.'));
            renderLogin();

            await signIn(user);

            expect(await screen.findByText('Could not reach Cleffy.')).toBeInTheDocument();
            expect(motion.animate).not.toHaveBeenCalled();
            expect(screen.getByLabelText('Password')).not.toHaveAttribute('aria-invalid');
        });

        it('keeps still under reduced motion, still marking and selecting', async () => {
            motion = stubAnimate({ reducedMotion: true });
            const user = userEvent.setup();
            loginStudent.mockRejectedValue(
                new StudentAuthError('That username and password did not work', 'invalid_credentials'),
            );
            renderLogin();

            await signIn(user);

            await waitFor(() => expect(screen.getByLabelText('Password')).toHaveFocus());
            expect(motion.animate).not.toHaveBeenCalled();
            expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'true');
        });
    });

    it('disables the form while the sign-in is in flight', async () => {
        const user = userEvent.setup();
        loginStudent.mockReturnValue(new Promise(() => undefined));
        renderLogin();

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        const opening = screen.getByRole('button', { name: 'Opening…' });
        expect(opening).toBeDisabled();
        // Swapped in place (ui/SwapLabel): the idle label stays, hidden, holding the width.
        expect(within(opening).getByText('Open my music')).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByLabelText('Username or email')).toBeDisabled();
        expect(screen.getByLabelText('Password')).toBeDisabled();
    });

    it('says why when the teacher ended the sign-in, and only then', () => {
        renderLogin({ signedOutByTeacher: true });
        expect(screen.getByRole('status')).toHaveTextContent(SIGNED_OUT_BY_TEACHER);
        cleanup();

        renderLogin();
        expect(screen.queryByText(SIGNED_OUT_BY_TEACHER)).not.toBeInTheDocument();
    });

    it('says the changes that sign-out kept are still on this device', () => {
        renderLogin({ signedOutByTeacher: true, keptChanges: 3 });
        expect(screen.getByRole('status')).toHaveTextContent(keptChangesNotice(3));
        expect(keptChangesNotice(3)).toMatch(/^3 changes .* kept on this device/);
        cleanup();

        renderLogin({ signedOutByTeacher: true, keptChanges: 0 });
        expect(screen.getByRole('status')).not.toHaveTextContent('kept on this device');
    });

    it('sets the kept-changes and deleted-account notices in the same amber panel as the student home', () => {
        renderLogin({ signedOutByTeacher: true, keptChanges: 3 });
        expect(screen.getByRole('status')).toHaveClass('rounded-xl', 'bg-amber-100', 'text-due');
        expect(screen.getByRole('status')).not.toHaveClass('text-amber-800');
        cleanup();

        renderLogin({ signedOutByTeacher: true, accountDeleted: true, discardedChanges: 2 });
        expect(screen.getByRole('status')).toHaveClass('rounded-xl', 'bg-amber-100', 'text-due');
        expect(screen.getByRole('status')).not.toHaveClass('text-amber-800');
    });

    it('keeps saying where the kept changes are after a sign-in fails, beside the reason it failed', async () => {
        const user = userEvent.setup();
        const archived =
            "Your teacher has archived this account, so it can't sign in for now. Ask your teacher to restore it.";
        loginStudent.mockRejectedValue(new Error(archived));
        renderLogin({ signedOutByTeacher: true, keptChanges: 1 });

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(await screen.findByText(archived)).toBeInTheDocument();
        expect(screen.getByText(new RegExp(SIGNED_OUT_BY_TEACHER.slice(0, 40)))).toHaveTextContent(
            keptChangesNotice(1),
        );
    });

    it('says a deleted account is gone, and promises nothing about its changes', () => {
        renderLogin({ signedOutByTeacher: true, keptChanges: 0, accountDeleted: true, discardedChanges: 2 });
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent(ACCOUNT_DELETED);
        expect(status).toHaveTextContent(discardedChangesNotice(2));
        expect(status).not.toHaveTextContent(SIGNED_OUT_BY_TEACHER);
        expect(status).not.toHaveTextContent('saved when you sign in');
        cleanup();

        renderLogin({ signedOutByTeacher: true, keptChanges: 0, accountDeleted: true, discardedChanges: 0 });
        expect(screen.getByRole('status')).toHaveTextContent(ACCOUNT_DELETED);
        expect(screen.getByRole('status')).not.toHaveTextContent('removed from this device');
    });
});

describe('StudentLoginPage with Turnstile on', () => {
    // Why the widget belongs here at all: both halves of the roster sign in
    // through a password grant — an email-method student at GoTrue directly, a
    // username student through student-login, which calls the same grant
    // server-side with whatever token the caller sent. GoTrue's captcha is
    // project-wide, so without this, switching it on refuses every child at the
    // sign-in box (QA round 4 review of #57).
    it('renders nothing at all without a site key, which is every build today', () => {
        renderLogin();
        expect(screen.queryByTestId('turnstile-field')).not.toBeInTheDocument();
    });

    it('sends the solved token with the credential', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderLogin();
        await waitFor(() => expect(rendered).toHaveLength(1));
        expect(rendered[0]).toMatchObject({ action: 'student-login' });
        rendered[0]!.callback('cf-token');

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(loginStudent).toHaveBeenCalledWith('ada_lovelace', 'hunter2hunter2', 'cf-token');
    });

    it('asks for the check last, after the fields, and sends nothing without it', async () => {
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderLogin();
        // Cloudflare decided this visitor gets a challenge, so there is one on
        // screen to point at.
        await waitFor(() => expect(rendered).toHaveLength(1));
        act(() => rendered[0]!['before-interactive-callback']!());

        // A child who left a field empty hears about the field first.
        await user.click(screen.getByRole('button', { name: 'Open my music' }));
        expect(screen.getByRole('status')).toHaveTextContent('Type your username and password.');

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'hunter2hunter2');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(await screen.findByText(/Finish the “I’m human” check/)).toBeInTheDocument();
        expect(loginStudent).not.toHaveBeenCalled();
    });

    it('puts up a fresh challenge after a refused sign-in', async () => {
        // The token is spent the moment it is redeemed, whatever became of the
        // password beside it, so a retry with the same one fails the captcha
        // rather than the credential.
        loginStudent.mockRejectedValue(new Error('That username and password did not work'));
        const rendered = withTurnstile();
        const user = userEvent.setup();
        renderLogin();
        await waitFor(() => expect(rendered).toHaveLength(1));
        rendered[0]!.callback('cf-token');

        await user.type(screen.getByLabelText('Username or email'), 'ada_lovelace');
        await user.type(screen.getByLabelText('Password'), 'wrong-password-1');
        await user.click(screen.getByRole('button', { name: 'Open my music' }));

        expect(await screen.findByText('That username and password did not work')).toBeInTheDocument();
        await waitFor(() => expect(rendered).toHaveLength(2));
    });
});
