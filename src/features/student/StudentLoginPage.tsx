import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';

import { useSession, userTypeOf } from '@/features/auth/session';
import { CALL_JOIN_PATH, isCallJoinSearch } from '@/features/call/joinLink';
import { TurnstileField } from '@/features/auth/TurnstileField';
import { useTurnstileToken } from '@/features/auth/useTurnstileToken';
import { LegalLinks } from '@/features/legal/LegalLinks';
import type { SignedOutByTeacherState } from '@/features/student/endedSignIn';
import { discardedChangesNotice, keptChangesNotice } from '@/features/student/keptChangesNotice';
import { StudentSignInArt } from '@/features/student/StudentSignInArt';
import { StudentAuthError, loginStudent } from '@/features/student/studentApi';
import { refuseInput } from '@/lib/shake';
import { BrandLoading, SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { ErrorText } from '@/ui/ErrorText';
import { TextField } from '@/ui/TextField';
import { SwapLabel } from '@/ui/SwapLabel';
import { formNoteClassName, formNoteLinkClassName } from '@/ui/classNames';

const useStudentHome = () => (isCallJoinSearch(useLocation().search) ? CALL_JOIN_PATH : '/assignments');

/**
 * The student front door: the credential they chose, not the card they were given.
 *
 * Public by design — a student arriving here has no session, because this is the
 * page that gets them one. One field takes either half of the roster: a username
 * claimed off a setup code, or the address a teacher invited them at. The page
 * never asks which they are, because a student does not know the word for it;
 * loginStudent reads the '@' and routes accordingly.
 *
 * Registration is still absent, and always will be: a student account exists
 * because a teacher provisioned it, so "create one" would lead nowhere.
 */
export const StudentLoginPage = () => {
    const { session, loading } = useSession();
    const home = useStudentHome();

    if (loading) {
        return <BrandLoading />;
    }
    // Already signed in as a student: there is nothing here left to type.
    if (userTypeOf(session) === 'student') {
        return <Navigate to={home} replace />;
    }
    return <CredentialEntry />;
};

/**
 * Said when the app signed a student out because their teacher archived them
 * or reset their access (or the account is gone): without it the student lands
 * back here with no idea why.
 */
export const SIGNED_OUT_BY_TEACHER =
    'You were signed out because your teacher changed your access. Ask your teacher if you need a new setup code.';

/**
 * Said instead when the account itself is gone (deleted with the teacher's):
 * there is no access left to change, and no next sign-in to promise.
 */
export const ACCOUNT_DELETED =
    'You were signed out because this account was deleted. It cannot be used to sign in again; ask your teacher if you need a new one.';

const CredentialEntry = () => {
    const navigate = useNavigate();
    const location = useLocation();
    const home = useStudentHome();
    const state = location.state as Partial<Record<keyof SignedOutByTeacherState, unknown>> | null;
    const signedOutByTeacher = state?.signedOutByTeacher === true;
    const accountDeleted = state?.accountDeleted === true;
    const keptChanges = typeof state?.keptChanges === 'number' ? state.keptChanges : 0;
    const discardedChanges = typeof state?.discardedChanges === 'number' ? state.discardedChanges : 0;
    const [identifier, setIdentifier] = useState('');
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    /**
     * The Turnstile token this sign-in carries, or null on a build with no site
     * key — which is every build today, and why this page is unchanged until
     * Max sets one.
     *
     * It is here because BOTH halves of the roster sign in through a password
     * grant: an email-method student goes straight at GoTrue, and a username
     * student goes through student-login, which calls the same grant
     * server-side with whatever token the caller sent. GoTrue's captcha is
     * project-wide, so switching it on without this would refuse every student
     * at the sign-in box — the function has accepted a token since it was
     * written, and nothing was producing one.
     */
    const captcha = useTurnstileToken();
    /**
     * How many times the server has said "that username and password did not
     * work". Each one shakes the two fields once they are enabled again (the
     * render that carries the failure still has them disabled), and keys the
     * error line so it fades in afresh.
     */
    const [refusals, setRefusals] = useState(0);
    /** The pair as typed was refused, until either is edited. */
    const [refused, setRefused] = useState(false);
    const fieldsRef = useRef<HTMLDivElement | null>(null);
    const passwordRef = useRef<HTMLInputElement | null>(null);
    const shakenRefusals = useRef(0);

    // Then the caret goes to the password, selected: the likelier slip, and a
    // child can retype it without clearing it first.
    useEffect(() => {
        if (refusals > shakenRefusals.current) {
            shakenRefusals.current = refusals;
            refuseInput(fieldsRef.current, passwordRef.current);
        }
    }, [refusals]);

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        if (identifier.trim().length === 0 || password.length === 0) {
            setError('Type your username and password.');
            return;
        }
        setError(null);
        setBusy(true);
        // After the fields, so a child who left one empty is not first told off
        // about the robot check.
        const wait = await captcha.waitForToken();
        if (!wait.ok) {
            setError(wait.message);
            setBusy(false);
            return;
        }
        const captchaToken = wait.token;
        try {
            // Sent exactly as typed. The server folds case and space itself, so
            // reshaping it here could only ever turn a sign-in that would have
            // worked into one that does not.
            await loginStudent(identifier, password, captchaToken);
            navigate(home, { replace: true });
        } catch (err) {
            setBusy(false);
            setError(err instanceof Error ? err.message : 'That did not work');
            // Only the server refusing the credential shakes: not a network
            // failure, not an archived account, never the empty-field check.
            if (err instanceof StudentAuthError && err.code === 'invalid_credentials') {
                setRefused(true);
                setRefusals((n) => n + 1);
            }
            if (captcha.required) {
                // The token is spent the moment it is redeemed, whatever became
                // of the credential beside it, so a retry needs a new challenge
                // rather than the dead proof in hand.
                captcha.renew();
            }
        }
    };

    return (
        <SplitBrandShell
            art={<StudentSignInArt />}
            title="Your music"
            subtitle="Sign in with the username or email you use for Cleffy."
            footer={<LegalLinks className="justify-center lg:justify-start" />}
        >
            {/* Stays up through a failed sign-in: what became of the queued
                changes is still true, and still the thing to know. */}
            {signedOutByTeacher && accountDeleted ? (
                <p className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-due" role="status">
                    {ACCOUNT_DELETED}
                    {discardedChanges > 0 ? ` ${discardedChangesNotice(discardedChanges)}` : null}
                </p>
            ) : signedOutByTeacher ? (
                <p className="mb-4 rounded-xl bg-amber-100 px-4 py-3 text-sm text-due" role="status">
                    {SIGNED_OUT_BY_TEACHER}
                    {keptChanges > 0 ? ` ${keptChangesNotice(keptChanges)}` : null}
                </p>
            ) : null}
            <form onSubmit={(e) => void submit(e)}>
                <div ref={fieldsRef}>
                    <TextField
                        id="student-identifier"
                        label="Username or email"
                        value={identifier}
                        onChange={(e) => {
                            setIdentifier(e.target.value);
                            setRefused(false);
                        }}
                        aria-invalid={refused || undefined}
                        disabled={busy}
                        autoFocus
                        // Real credentials now, not a code off a card: a password
                        // manager that offers to fill and remember these is doing a
                        // student a favour, so nothing here waves it away.
                        autoComplete="username"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                    />
                    <TextField
                        id="student-password"
                        label="Password"
                        type="password"
                        ref={passwordRef}
                        value={password}
                        onChange={(e) => {
                            setPassword(e.target.value);
                            setRefused(false);
                        }}
                        aria-invalid={refused || undefined}
                        disabled={busy}
                        autoComplete="current-password"
                        spaced
                    />
                </div>
                <TurnstileField
                    key={captcha.round}
                    action="student-login"
                    onToken={captcha.onToken}
                    onNeedsUser={captcha.onNeedsUser}
                />
                <Button type="submit" size="lg" disabled={busy} className="mt-4 w-full">
                    <SwapLabel labels={{ idle: 'Open my music', busy: 'Opening…' }} active={busy ? 'busy' : 'idle'} />
                </Button>
                {error ? (
                    <ErrorText key={`refusal-${refusals}`} className="mt-2.5">
                        {error}
                    </ErrorText>
                ) : null}
            </form>
            <p className={`mt-6 ${formNoteClassName}`}>
                <Link to="/student/claim" className={formNoteLinkClassName}>
                    Have a setup code from your teacher?
                </Link>
            </p>
            <p className={`mt-4 pointer-coarse:mt-6 ${formNoteClassName}`}>
                <Link to="/forgot-password" className={formNoteLinkClassName}>
                    Forgot your password?
                </Link>
            </p>
            {/* A username has no inbox behind it, so the reset email above cannot
                reach that half of the roster — their teacher is the reset. */}
            <p className={`mt-1 ${formNoteClassName}`}>
                Sign in with a username? Ask your teacher to reset your access.
            </p>
            <p className={`mt-6 ${formNoteClassName}`}>
                <Link to="/login" className={formNoteLinkClassName}>
                    I am a teacher
                </Link>
            </p>
        </SplitBrandShell>
    );
};
