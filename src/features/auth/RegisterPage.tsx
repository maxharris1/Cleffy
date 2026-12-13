import { useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { attest16Gate } from '@/features/auth/ageCheck';
import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { DEFAULT_AUTH_NEXT } from '@/features/auth/authRedirect';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import { RequireGuest } from '@/features/auth/AuthGates';
import { ResendConfirmation } from '@/features/auth/ResendConfirmation';
import { signUpWithPassword } from '@/features/auth/session';
import { AgreementNote } from '@/features/legal/AgreementNote';
import { SignInArt } from '@/features/marketing/SignInArt';
import { SplitBrandShell } from '@/ui/BrandShell';
import { formNoteClassName, formNoteLinkClassName } from '@/ui/classNames';

export const RegisterPage = () => (
    <RequireGuest>
        <RegisterForm />
    </RequireGuest>
);

const RegisterForm = () => {
    const navigate = useNavigate();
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
                    <Link to="/login" className={formNoteLinkClassName}>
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

    return (
        <SplitBrandShell
            art={<SignInArt sentence="register" />}
            title="Create account"
            subtitle="Upload scores, annotate, and share with your class."
        >
            <AuthCredentialsForm
                email
                password
                confirm
                emailId="register-email"
                passwordId="register-password"
                confirmId="register-confirm"
                submitLabel="Create account"
                busyLabel="Creating…"
                fallbackError="Could not create account."
                captchaAction="signup"
                footer={
                    <>
                        <AgreementNote variant="attest16" tone="form-note" className="mt-4" />
                        <GoogleSignInButton next={DEFAULT_AUTH_NEXT} />
                        <SignInInstead />
                    </>
                }
                onSubmit={async ({ email: nextEmail, password, captchaToken }) => {
                    const result = await signUpWithPassword(nextEmail, password, captchaToken, attest16Gate());
                    if (result.needsEmailConfirmation) {
                        setEmail(nextEmail);
                        setNeedsConfirm(true);
                        return;
                    }
                    navigate('/library', { replace: true });
                }}
            />
        </SplitBrandShell>
    );
};

const SignInInstead = () => (
    <p className={`mt-6 ${formNoteClassName}`}>
        Already have an account?{' '}
        <Link to="/login" className={formNoteLinkClassName}>
            Log in
        </Link>
    </p>
);
