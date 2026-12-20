import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { isEmailNotConfirmed } from '@/features/auth/authErrors';
import { type AuthNextPath, parseAuthNext, registerPathWithNext } from '@/features/auth/authRedirect';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import { RequireGuest } from '@/features/auth/AuthGates';
import { ResendConfirmation } from '@/features/auth/ResendConfirmation';
import { signInWithPassword } from '@/features/auth/session';
import { CancelSubscriptionLink } from '@/features/billing/CancelSubscriptionLink';
import { LegalLinks } from '@/features/legal/LegalLinks';
import { SignInArt } from '@/features/marketing/SignInArt';
import { isSupabaseConfigured } from '@/lib/supabase';
import { SplitBrandShell } from '@/ui/BrandShell';
import { formNoteClassName, formNoteLinkClassName, linkClassName } from '@/ui/classNames';

export const LoginPage = () => {
    const [params] = useSearchParams();
    const next = parseAuthNext(params.get('next'));
    const explicitNext = params.has('next');
    return (
        <RequireGuest next={explicitNext ? next : undefined}>
            <LoginForm next={next} explicitNext={explicitNext} />
        </RequireGuest>
    );
};

const LoginForm = ({ next, explicitNext }: { next: AuthNextPath; explicitNext: boolean }) => {
    const navigate = useNavigate();
    /**
     * The address GoTrue answered `email_not_confirmed` for, so the one failure
     * a resend can actually fix offers one.
     *
     * Only set from that specific refusal, which GoTrue reaches after checking
     * the password — so the button appears for somebody who already holds the
     * credential, and never as an answer to a guessed address. (The copy for
     * that error, in authErrors.ts, promises the button is here.)
     */
    const [unconfirmed, setUnconfirmed] = useState<string | null>(null);

    return (
        <SplitBrandShell
            art={<SignInArt />}
            title="Log in"
            subtitle="Upload and share scores with your account."
            footer={
                <>
                    <LegalLinks className="justify-center lg:justify-start" />
                    <CancelSubscriptionLink className="mt-3 text-center lg:text-left" />
                </>
            }
        >
            <AuthCredentialsForm
                email
                password
                emailId="login-email"
                passwordId="login-password"
                submitLabel="Log in"
                busyLabel="Signing in…"
                fallbackError="Could not sign in."
                captchaAction="login"
                afterPassword={
                    <div className="mt-2 text-right">
                        <Link to="/forgot-password" className={linkClassName}>
                            Forgot password?
                        </Link>
                    </div>
                }
                footer={
                    <>
                        {/* Keyed on the address: the component is single-use
                            (one send, then a permanent "Sent" screen), so
                            reusing the instance for a SECOND unconfirmed
                            address would show that screen for an address
                            nothing was ever sent to. */}
                        {unconfirmed ? (
                            <ResendConfirmation key={unconfirmed} email={unconfirmed} className="mt-4" />
                        ) : null}
                        <GoogleSignInButton next={next} />
                        <p className={`mt-6 ${formNoteClassName}`}>
                            No account yet?{' '}
                            <Link
                                to={explicitNext ? registerPathWithNext(next) : '/register'}
                                className={formNoteLinkClassName}
                            >
                                Create one
                            </Link>
                        </p>
                        <p className={`mt-4 border-t border-[#e3dfd3] pt-[18px] ${formNoteClassName}`}>
                            Here for a lesson?{' '}
                            <Link to="/student" className={formNoteLinkClassName}>
                                Student sign in
                            </Link>
                        </p>
                    </>
                }
                onSubmit={async ({ email, password, captchaToken }) => {
                    try {
                        await signInWithPassword(email, password, captchaToken);
                    } catch (err) {
                        // Rethrown so the form shows the mapped message as
                        // usual; all this adds is the resend underneath it.
                        setUnconfirmed(isEmailNotConfirmed(err) ? email : null);
                        throw err;
                    }
                    if (!isSupabaseConfigured()) {
                        navigate(next, { replace: true });
                    }
                }}
            />
        </SplitBrandShell>
    );
};
