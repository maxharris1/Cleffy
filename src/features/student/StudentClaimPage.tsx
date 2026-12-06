import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';

import { useSession, userTypeOf } from '@/features/auth/session';
import { TurnstileField } from '@/features/auth/TurnstileField';
import { useTurnstileToken } from '@/features/auth/useTurnstileToken';
import { AgreementNote } from '@/features/legal/AgreementNote';
import { StudentSignInArt } from '@/features/student/StudentSignInArt';
import { StudentAuthError, claimStudentAccount } from '@/features/student/studentApi';
import { refuseInput } from '@/lib/shake';
import { BrandLoading, SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { ErrorText } from '@/ui/ErrorText';
import { TextField } from '@/ui/TextField';
import { fieldClassName, fieldLabelClassName, formNoteClassName, formNoteLinkClassName } from '@/ui/classNames';

// Imported across the app/server boundary on purpose: studentCodes.ts and
// passwordPolicy.ts are written dependency-free precisely so Deno, vitest and
// this browser bundle can all load the one copy of these rules. A page whose
// job is to pre-empt a 422 has to be
// checking the rule the function will actually apply, and a second copy here
// would be a rule that drifts silently the first time the server's is edited.
import {
    PASSWORD_HINT,
    passwordProblem,
    passwordProblemMessage,
} from '../../../supabase/functions/_shared/passwordPolicy';
import {
    USERNAME_MAX,
    USERNAME_MIN,
    isPlausibleLoginCode,
    isValidUsername,
    normalizeLoginCode,
    normalizeUsername,
} from '../../../supabase/functions/_shared/studentCodes';

/**
 * Where a printed setup code is spent, once.
 *
 * Public like the sign-in page, and for the same reason: the student has no
 * session yet — this is one of the two pages that can hand them one.
 *
 * Two visual steps, ONE server call. Splitting the code away from the credential
 * keeps a child looking at a single thing at a time, but checking the code
 * separately would mean asking the server whether it exists before the student
 * has committed to anything, which is exactly the oracle student-claim is built
 * not to be. So step one is shape only, and the code travels with the username
 * and password in the single request that either claims the account or does not.
 */
export const StudentClaimPage = () => {
    const { session, loading } = useSession();

    if (loading) {
        return <BrandLoading />;
    }
    // Already signed in as a student: their code has been spent already.
    if (userTypeOf(session) === 'student') {
        return <Navigate to="/assignments" replace />;
    }
    return <ClaimFlow />;
};

/** Big, centred, monospaced: a code read off paper, one glyph at a time. */
const CODE_INPUT_CLASS = fieldClassName('md', 'mt-1.5 text-center font-mono text-xl uppercase tracking-wide');

const USERNAME_HINT = `${USERNAME_MIN}-${USERNAME_MAX} lowercase letters, numbers and underscores`;

const StepIndicator = ({ step }: { step: 1 | 2 }) => (
    <div className="mb-[22px] flex items-center gap-1.5">
        <span aria-hidden="true" className="h-[3px] w-7 rounded-[2px] bg-accent" />
        <span
            aria-hidden="true"
            className={`h-[3px] w-7 rounded-[2px] ${step === 2 ? 'bg-accent' : 'bg-field-line'}`}
        />
        <p className="ml-2 text-[13px] font-semibold text-ink-muted">Step {step} of 2</p>
    </div>
);

const ClaimFlow = () => {
    const navigate = useNavigate();
    const [step, setStep] = useState<1 | 2>(1);
    const [code, setCode] = useState('');
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [usernameError, setUsernameError] = useState<string | null>(null);
    const [passwordError, setPasswordError] = useState<string | null>(null);
    const [strandedMessage, setStrandedMessage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    /**
     * The Turnstile token the claim carries, or null on a build with no site
     * key — every build today, and why this page is unchanged until Max sets
     * one.
     *
     * student-claim signs the student in with a password grant once the code is
     * spent, and GoTrue's captcha is project-wide: switching it on without a
     * token here would leave every claim refused at that grant. The widget sits
     * on step TWO, which is the step that posts — step one never leaves the
     * browser, and a challenge in front of a child typing a code off paper
     * would be a gate on nothing.
     */
    const captcha = useTurnstileToken();
    const usernameRef = useRef<HTMLInputElement | null>(null);
    /**
     * How many times the server has refused the code. Each refusal shakes the
     * code field once it is back on screen, and keys the error line so it
     * fades in again even when the words are the same.
     */
    const [codeRefusals, setCodeRefusals] = useState(0);
    /** The code as typed was refused, until it is edited. */
    const [codeRefused, setCodeRefused] = useState(false);
    const codeWrapRef = useRef<HTMLDivElement | null>(null);
    const codeInputRef = useRef<HTMLInputElement | null>(null);
    const shakenRefusals = useRef(0);

    // Focus follows the complaint, but only once the field is enabled again —
    // the input is still disabled in the render that carries the failure.
    useEffect(() => {
        if (usernameError) {
            usernameRef.current?.focus();
        }
    }, [usernameError]);

    // The refusal sends them back to step one; the field it shakes mounts with
    // that render, so this runs after it. Then the caret goes back in with the
    // code selected, so a child can type it again straight away.
    useEffect(() => {
        if (step === 1 && codeRefusals > shakenRefusals.current) {
            shakenRefusals.current = codeRefusals;
            refuseInput(codeWrapRef.current, codeInputRef.current);
        }
    }, [step, codeRefusals]);

    const normalizedUsername = normalizeUsername(username);

    const next = () => {
        if (!isPlausibleLoginCode(normalizeLoginCode(code))) {
            setError('That doesn’t look like a complete code');
            return;
        }
        setError(null);
        setStep(2);
    };

    const backToCode = () => {
        captcha.renew();
        setStep(1);
    };

    const claim = async () => {
        if (!isValidUsername(normalizedUsername)) {
            setUsernameError(`Pick a username of ${USERNAME_HINT}.`);
            return;
        }
        // The shared policy rather than `.length`, which is the wrong unit for
        // both bounds: it counts characters against the floor and BYTES against
        // the ceiling, so five emoji are ten here and five there. A page whose
        // job is to pre-empt the 422 has to ask the same question the function
        // (and GoTrue behind it) will.
        const problem = passwordProblem(password);
        if (problem) {
            setPasswordError(passwordProblemMessage(problem));
            return;
        }
        if (password !== confirm) {
            setError('Passwords do not match.');
            return;
        }
        setError(null);
        setUsernameError(null);
        setPasswordError(null);
        setBusy(true);
        // After the form checks, so a mistyped password is not answered with a
        // complaint about the robot check.
        const wait = await captcha.waitForToken();
        if (!wait.ok) {
            setError(wait.message);
            setBusy(false);
            return;
        }
        const captchaToken = wait.token;
        try {
            // The code goes as typed — the function folds case and dashes itself.
            // The username goes normalized, because that spelling is the one the
            // student was just shown, and it is what they will type to sign in.
            await claimStudentAccount({ code, username: normalizedUsername, password, captchaToken });
            navigate('/assignments', { replace: true });
        } catch (err) {
            setBusy(false);
            if (captcha.required) {
                // Spent on redemption whatever else the request met, so the
                // retry this failure invites needs a fresh challenge. Done for
                // every failure, including the ones handled below: the code is
                // still live in all of them (student-claim signs the student in
                // BEFORE it spends it), so every one of them is retryable.
                captcha.renew();
            }
            if (err instanceof StudentAuthError) {
                // The code is the only thing step one owns, so a refusal of it
                // sends them back there with what they typed still in the field.
                if (err.code === 'invalid_code') {
                    setStep(1);
                    setError(err.message);
                    setCodeRefused(true);
                    setCodeRefusals((n) => n + 1);
                    return;
                }
                if (err.code === 'username_taken' || err.code === 'invalid_username') {
                    setUsernameError(err.message);
                    return;
                }
                if (err.code === 'weak_password') {
                    setPasswordError(err.message);
                    return;
                }
                // The account IS claimed — the code is spent and the credential
                // is real, only the automatic sign-in fell over. Anything that
                // looks like "try again" would be a lie, so this stops and points
                // at the door their new password already opens.
                //
                // student-claim no longer produces this: it signs the student in
                // before it spends the code, so a failed sign-in leaves the card
                // live and is answered with something retryable instead. Kept
                // because a rolling deploy can still have the old function
                // answering, and because being stranded is the one failure here
                // that must never read as "try again".
                if (err.code === 'claimed_sign_in_failed') {
                    setStrandedMessage(err.message);
                    return;
                }
            }
            setError(err instanceof Error ? err.message : 'That did not work');
        }
    };

    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (step === 1) {
            next();
            return;
        }
        void claim();
    };

    if (strandedMessage) {
        return (
            <SplitBrandShell art={<StudentSignInArt />} title="Your account is ready" subtitle={strandedMessage}>
                <p className={formNoteClassName}>
                    <Link to="/student" className={formNoteLinkClassName}>
                        Go to sign in
                    </Link>
                </p>
            </SplitBrandShell>
        );
    }

    return (
        <SplitBrandShell
            art={<StudentSignInArt />}
            aboveTitle={<StepIndicator step={step} />}
            title="Set up your account"
            subtitle={
                step === 1
                    ? 'Type the setup code your teacher gave you.'
                    : 'Choose the username and password you will use from now on.'
            }
        >
            <form onSubmit={submit}>
                {step === 1 ? (
                    <>
                        <label htmlFor="claim-code" className={fieldLabelClassName}>
                            Setup code
                        </label>
                        {/* The server's "no" shakes this wrapper (never a shape
                            check while typing): only a refusal from student-claim. */}
                        <div ref={codeWrapRef}>
                            <input
                                id="claim-code"
                                ref={codeInputRef}
                                value={code}
                                onChange={(e) => {
                                    setCode(e.target.value);
                                    setCodeRefused(false);
                                }}
                                aria-invalid={codeRefused || undefined}
                                autoFocus
                                // The code lives on paper, not in a keychain: autofill
                                // has nothing useful to offer, and a suggestion strip
                                // over the field only gets in the way.
                                autoComplete="off"
                                autoCapitalize="characters"
                                autoCorrect="off"
                                spellCheck={false}
                                placeholder="ABCD-EFGH-JKLM"
                                className={CODE_INPUT_CLASS}
                            />
                        </div>
                        <Button type="submit" size="lg" className="mt-4 w-full">
                            Next
                        </Button>
                    </>
                ) : (
                    <>
                        <label htmlFor="claim-username" className={fieldLabelClassName}>
                            Username
                        </label>
                        <input
                            id="claim-username"
                            ref={usernameRef}
                            value={username}
                            onChange={(e) => {
                                setUsername(e.target.value);
                                setUsernameError(null);
                            }}
                            disabled={busy}
                            autoFocus
                            autoComplete="username"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            placeholder="ada_lovelace"
                            className={fieldClassName('md', 'mt-1.5')}
                        />
                        <p className="mt-1.5 text-xs text-stone-500">{USERNAME_HINT}</p>
                        {/* Shown only when the two differ, so a student who typed
                            capitals learns what they will actually sign in with. */}
                        {normalizedUsername && normalizedUsername !== username ? (
                            <p className="mt-1 text-xs text-stone-600">
                                You will sign in as <span className="font-medium">{normalizedUsername}</span>
                            </p>
                        ) : null}
                        {usernameError ? <ErrorText className="mt-1.5">{usernameError}</ErrorText> : null}
                        <TextField
                            id="claim-password"
                            label="Password"
                            type="password"
                            value={password}
                            onChange={(e) => {
                                setPassword(e.target.value);
                                setPasswordError(null);
                            }}
                            disabled={busy}
                            autoComplete="new-password"
                            spaced
                        />
                        <p className="mt-1.5 text-xs text-stone-500">{PASSWORD_HINT}</p>
                        <p className="mt-1.5 text-xs text-stone-500">
                            Common passwords, and ones that have appeared in a data breach, are not accepted.
                        </p>
                        {passwordError ? <ErrorText className="mt-1.5">{passwordError}</ErrorText> : null}
                        <TextField
                            id="claim-confirm"
                            label="Confirm password"
                            type="password"
                            value={confirm}
                            onChange={(e) => setConfirm(e.target.value)}
                            disabled={busy}
                            autoComplete="new-password"
                            spaced
                        />
                        <TurnstileField
                            key={captcha.round}
                            action="student-claim"
                            onToken={captcha.onToken}
                            onNeedsUser={captcha.onNeedsUser}
                        />
                        <Button type="submit" size="lg" disabled={busy} className="mt-4 w-full">
                            {busy ? 'Setting up…' : 'Create my account'}
                        </Button>
                        <AgreementNote action="creating your account" tone="form-note" className="mt-3" />
                    </>
                )}
                {error ? (
                    <ErrorText key={`refusal-${codeRefusals}`} className="mt-2.5">
                        {error}
                    </ErrorText>
                ) : null}
            </form>
            <p className={`mt-6 ${formNoteClassName}`}>
                {step === 2 ? (
                    <button type="button" onClick={backToCode} className={`cursor-pointer ${formNoteLinkClassName}`}>
                        Back to the code
                    </button>
                ) : (
                    <Link to="/student" className={formNoteLinkClassName}>
                        I already have a username
                    </Link>
                )}
            </p>
        </SplitBrandShell>
    );
};
