import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

import { attest16Gate } from '@/features/auth/ageCheck';
import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { type AuthNextPath, loginPathWithNext, parseAuthNext } from '@/features/auth/authRedirect';
import { clearGoogleAuthNext, rememberGoogleAuthNext } from '@/features/auth/googleSignIn';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import { RequireGuest } from '@/features/auth/AuthGates';
import { mapAuthError, mapEmailCodeError } from '@/features/auth/authErrors';
import { EMAIL_CODE_LENGTH, emailCodeProblem, normalizeEmailCode } from '@/features/auth/emailCode';
import { ResendConfirmation } from '@/features/auth/ResendConfirmation';
import { requestEmailSignUpCode, signUpWithPassword, verifyEmailSignUpCode } from '@/features/auth/session';
import { TurnstileField } from '@/features/auth/TurnstileField';
import { useTurnstileToken } from '@/features/auth/useTurnstileToken';
import { AgreementNote } from '@/features/legal/AgreementNote';
import { SignInArt } from '@/features/marketing/SignInArt';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { formNoteClassName, formNoteLinkClassName } from '@/ui/classNames';
import { ErrorText } from '@/ui/ErrorText';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';

export const RegisterPage = () => {
    const [params] = useSearchParams();
    const next = parseAuthNext(params.get('next'));
    const explicitNext = params.has('next');
    return (
        <RequireGuest next={explicitNext ? next : undefined}>
            <RegisterForm next={next} loginPath={explicitNext ? loginPathWithNext(next) : '/login'} />
        </RequireGuest>
    );
};

const RegisterForm = ({ next, loginPath }: { next: AuthNextPath; loginPath: string }) => {
    const navigate = useNavigate();
    const [mode, setMode] = useState<'code' | 'password'>('code');
    const [needsConfirm, setNeedsConfirm] = useState(false);
    const [email, setEmail] = useState('');

    if (needsConfirm) {
        return (
            <SplitBrandShell
                art={<SignInArt sentence="register" />}
                title="Check your email"
                subtitle={`We sent a confirmation link to ${email}.`}
            >
                <p className={formNoteClassName}>
                    After confirming, you can{' '}
                    <Link to={loginPath} className={formNoteLinkClassName}>
                        log in
                    </Link>
                    . The link works once and expires after an hour.
                </p>
                {/* The way back from an expired link. Without it, the only
                    route was signing up again — which answers "that email
                    already exists, try signing in" — and then signing in,
                    which answers "email not confirmed". */}
                <ResendConfirmation email={email} className="mt-5" />
            </SplitBrandShell>
        );
    }

    if (email && mode === 'code') {
        return (
            <SplitBrandShell
                art={<SignInArt sentence="register" />}
                title="Check your email"
                subtitle={`We sent a ${EMAIL_CODE_LENGTH}-digit code to ${email}.`}
            >
                <EmailCodeStep
                    email={email}
                    onVerified={() => {
                        clearGoogleAuthNext();
                        navigate(next, { replace: true });
                    }}
                    onChangeEmail={() => setEmail('')}
                />
            </SplitBrandShell>
        );
    }

    return (
        <SplitBrandShell
            art={<SignInArt sentence="register" />}
            title="Create account"
            subtitle={
                mode === 'code'
                    ? "We'll email you a code. No password to remember."
                    : 'Upload scores, annotate, and share with your class.'
            }
        >
            {mode === 'password' ? (
                <AuthCredentialsForm
                    email
                    password
                    newPassword
                    emailId="register-email"
                    passwordId="register-password"
                    submitLabel="Create account"
                    busyLabel="Creating…"
                    fallbackError="Could not create account."
                    captchaAction="signup"
                    footer={
                        <>
                            <AgreementNote variant="attest16" tone="form-note" className="mt-4" />
                            <GoogleSignInButton next={next} />
                            <p className={`mt-6 ${formNoteClassName}`}>
                                Prefer a code?{' '}
                                <button type="button" className={formNoteLinkClassName} onClick={() => setMode('code')}>
                                    Email me a code instead
                                </button>
                            </p>
                            <SignInInstead loginPath={loginPath} />
                        </>
                    }
                    onSubmit={async ({ email: nextEmail, password, captchaToken }) => {
                        const result = await signUpWithPassword(nextEmail, password, captchaToken, attest16Gate());
                        if (result.needsEmailConfirmation) {
                            rememberGoogleAuthNext(next, nextEmail);
                            setEmail(nextEmail);
                            setNeedsConfirm(true);
                            return;
                        }
                        navigate(next, { replace: true });
                    }}
                />
            ) : (
                <AuthCredentialsForm
                    email
                    emailId="register-email"
                    submitLabel="Email me a code"
                    busyLabel="Sending…"
                    fallbackError="Could not send a code."
                    captchaAction="signup"
                    footer={
                        <>
                            <AgreementNote variant="attest16" tone="form-note" className="mt-4" />
                            <GoogleSignInButton next={next} />
                            <p className={`mt-6 ${formNoteClassName}`}>
                                <button
                                    type="button"
                                    className={formNoteLinkClassName}
                                    onClick={() => setMode('password')}
                                >
                                    Use a password instead
                                </button>
                            </p>
                            <SignInInstead loginPath={loginPath} />
                        </>
                    }
                    onSubmit={async ({ email: nextEmail, captchaToken }) => {
                        const result = await requestEmailSignUpCode(nextEmail, captchaToken, attest16Gate());
                        if (result.sessionReady) {
                            navigate(next, { replace: true });
                            return;
                        }
                        // The mail also carries a link to the bare /auth/callback, which
                        // reads the same tab-scoped path a Google round trip stores.
                        rememberGoogleAuthNext(next, nextEmail);
                        setEmail(nextEmail);
                    }}
                />
            )}
        </SplitBrandShell>
    );
};

const EmailCodeStep = ({
    email,
    onVerified,
    onChangeEmail,
}: {
    email: string;
    onVerified: () => void;
    onChangeEmail: () => void;
}) => {
    const [code, setCode] = useState('');
    const [phase, setPhase] = useState<'idle' | 'checking' | 'sending'>('idle');
    const [error, setError] = useState<string | null>(null);
    const [resent, setResent] = useState(false);
    const captcha = useTurnstileToken();
    const busy = phase !== 'idle';

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const problem = emailCodeProblem(code);
        if (problem) {
            setError(problem);
            return;
        }
        setError(null);
        setPhase('checking');
        try {
            await verifyEmailSignUpCode(email, code);
        } catch (err) {
            setError(mapEmailCodeError(err));
            setPhase('idle');
            return;
        }
        onVerified();
    };

    const resend = async () => {
        setPhase('sending');
        setError(null);
        setResent(false);
        const wait = await captcha.waitForToken();
        if (!wait.ok) {
            setError(wait.message);
            setPhase('idle');
            return;
        }
        try {
            const result = await requestEmailSignUpCode(email, wait.token, attest16Gate());
            if (result.sessionReady) {
                onVerified();
                return;
            }
            setCode('');
            setResent(true);
            setPhase('idle');
            if (captcha.required) {
                captcha.renew();
            }
        } catch (err) {
            setError(mapAuthError(err, 'Could not send a code.'));
            setPhase('idle');
            if (captcha.required) {
                captcha.renew();
            }
        }
    };

    return (
        <>
            <form onSubmit={(event) => void submit(event)}>
                <TextField
                    id="register-code"
                    label="Code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    autoFocus
                    value={code}
                    placeholder="123456"
                    onChange={(event) => {
                        setCode(normalizeEmailCode(event.target.value).slice(0, EMAIL_CODE_LENGTH));
                        setError(null);
                    }}
                />
                <Button type="submit" size="lg" disabled={busy} className="mt-4 w-full">
                    <SwapLabel
                        labels={{ idle: 'Create account', busy: 'Checking…' }}
                        active={phase === 'checking' ? 'busy' : 'idle'}
                    />
                </Button>
                {error ? <ErrorText className="mt-2.5">{error}</ErrorText> : null}
            </form>
            <p className={`mt-4 ${formNoteClassName}`}>The code works once and expires after an hour.</p>
            {resent ? (
                <p role="status" className={`mt-4 ${formNoteClassName}`}>
                    We sent a new code to {email}.
                </p>
            ) : null}
            <TurnstileField
                key={captcha.round}
                action="signup"
                onToken={captcha.onToken}
                onNeedsUser={captcha.onNeedsUser}
            />
            <Button variant="ghost" disabled={busy} onClick={() => void resend()} className="mt-4 w-full">
                {phase === 'sending' ? 'Sending…' : 'Send a new code'}
            </Button>
            <p className={`mt-4 ${formNoteClassName}`}>
                <button type="button" className={formNoteLinkClassName} disabled={busy} onClick={onChangeEmail}>
                    Use a different email
                </button>
            </p>
        </>
    );
};

const SignInInstead = ({ loginPath }: { loginPath: string }) => (
    <p className={`mt-6 ${formNoteClassName}`}>
        Already have an account?{' '}
        <Link to={loginPath} className={formNoteLinkClassName}>
            Log in
        </Link>
    </p>
);
