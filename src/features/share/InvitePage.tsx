import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

import type { AgeGate } from '@/features/auth/ageCheck';
import { AgeScreen } from '@/features/auth/AgeScreen';
import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { isRegisteredSession, signInWithPassword, signOut, useSession } from '@/features/auth/session';
import {
    acceptInvite,
    deadInviteMessage,
    peekInvite,
    type AcceptResult,
    type InvitePeek,
} from '@/features/share/inviteApi';
import { SignInArt } from '@/features/marketing/SignInArt';
import { tokenFromHash } from '@/features/share/shareLinkText';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { linkClassName } from '@/ui/classNames';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { TextField } from '@/ui/TextField';

type Step =
    | { kind: 'loading' }
    | { kind: 'dead'; state: string }
    | { kind: 'failed' }
    | { kind: 'ready' }
    | { kind: 'mismatch' }
    | { kind: 'signIn' }
    | { kind: 'age' }
    | { kind: 'refused' }
    | { kind: 'password'; ageGate: AgeGate };

/**
 * /invite#<token> (Share v2, D5): someone invited by email. An account
 * holder accepts in one tap (or signs in first); someone new passes the age
 * screen and chooses a password, and the account is made on accept. A
 * refusal at the age screen sends nothing, so no account is made.
 */
export const InvitePage = () => {
    const location = useLocation();
    const navigate = useNavigate();
    const { session, loading } = useSession();
    const [token] = useState(() => tokenFromHash(location.hash));
    const [invite, setInvite] = useState<InvitePeek | null>(null);
    const [step, setStep] = useState<Step>({ kind: 'loading' });
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!token) {
            return;
        }
        let current = true;
        void peekInvite(token).then((peek) => {
            if (!current) {
                return;
            }
            if (peek.kind === 'pending') {
                setInvite(peek.invite);
                setStep({ kind: 'ready' });
            } else {
                setStep(peek.kind === 'dead' ? peek : { kind: 'failed' });
            }
        });
        return () => {
            current = false;
        };
    }, [token]);

    const registered = isRegisteredSession(session);
    const accessToken = registered ? (session?.access_token ?? null) : null;

    const finish = useCallback(
        (result: AcceptResult): boolean => {
            switch (result.kind) {
                case 'ok':
                    navigate(`/doc/${result.documentId}`, { replace: true });
                    return true;
                case 'email_mismatch':
                    setStep({ kind: 'mismatch' });
                    return true;
                case 'sign_in_required':
                    setStep({ kind: 'signIn' });
                    return true;
                case 'below_consent_age':
                    setStep({ kind: 'refused' });
                    return true;
                case 'dead':
                    setStep(result);
                    return true;
                case 'age_check_missing':
                    setStep({ kind: 'age' });
                    return true;
                case 'weak_password':
                case 'failed':
                    setError(result.message);
                    return false;
            }
        },
        [navigate],
    );

    const accept = async () => {
        if (!token || busy) {
            return;
        }
        setBusy(true);
        setError(null);
        finish(await acceptInvite(token, accessToken));
        setBusy(false);
    };

    if (!token) {
        return <DeadInvite state="invalid" />;
    }
    if (step.kind === 'dead') {
        return <DeadInvite state={step.state} />;
    }
    if (step.kind === 'failed') {
        return (
            <SplitBrandShell art={<SignInArt />} title="Invite">
                <ErrorText className="text-center">Could not open this invite. Try again in a moment.</ErrorText>
            </SplitBrandShell>
        );
    }
    if (step.kind === 'loading' || loading || !invite) {
        return (
            <SplitBrandShell art={<SignInArt />} title="Invite">
                <LoadingText className="text-center">Opening the invite…</LoadingText>
            </SplitBrandShell>
        );
    }
    if (step.kind === 'age') {
        return (
            <AgeScreen
                art={<SignInArt />}
                purpose="join"
                onPass={(ageGate) => {
                    setError(null);
                    setStep({ kind: 'password', ageGate });
                }}
            />
        );
    }

    const headline = `${invite.inviterName ?? 'Someone'} invited you to ${invite.title ?? 'a score'} as ${
        invite.role === 'editor' ? 'an editor' : 'a viewer'
    }`;

    if (step.kind === 'refused') {
        return (
            <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={headline}>
                <p className="text-center text-sm text-stone-700">
                    Sorry, you can't make an account here. Nothing was saved.
                </p>
            </SplitBrandShell>
        );
    }
    if (step.kind === 'mismatch') {
        return (
            <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={headline}>
                <div className="text-center">
                    <p className="text-sm text-stone-700">
                        This invite is for {invite.emailMasked}. Sign out to accept it.
                    </p>
                    <Button
                        size="lg"
                        className="mt-4"
                        onClick={() => {
                            void signOut().then(() => setStep({ kind: 'ready' }));
                        }}
                    >
                        Sign out
                    </Button>
                </div>
            </SplitBrandShell>
        );
    }
    if (step.kind === 'signIn') {
        return (
            <SplitBrandShell
                art={<SignInArt />}
                titleKind="sentence"
                title={headline}
                subtitle={`You already have an account. Sign in as ${invite.emailMasked} to accept.`}
            >
                <AuthCredentialsForm
                    email
                    password
                    captchaAction="login"
                    submitLabel="Sign in and accept"
                    busyLabel="Signing in…"
                    onSubmit={async ({ email, password, captchaToken }) => {
                        await signInWithPassword(email, password, captchaToken);
                        setStep({ kind: 'ready' });
                    }}
                />
            </SplitBrandShell>
        );
    }
    if (step.kind === 'password') {
        return (
            <SplitBrandShell art={<SignInArt />} title="Choose a password" subtitle={headline}>
                <TextField
                    id="invite-email"
                    label="Email"
                    value={invite.emailMasked}
                    readOnly
                    disabled
                    onChange={() => undefined}
                />
                <div className="mt-4">
                    <AuthCredentialsForm
                        password
                        confirm
                        captchaAction="signup"
                        submitLabel="Create account and open"
                        busyLabel="Creating your account…"
                        describeError={(err) => (err instanceof Error ? err.message : 'Something went wrong.')}
                        onSubmit={async ({ password, captchaToken }) => {
                            const result = await acceptInvite(token, null, { password, ageGate: step.ageGate });
                            if (result.kind === 'ok' && result.email) {
                                await signInWithPassword(result.email, password, captchaToken);
                            }
                            if (!finish(result)) {
                                throw new Error(
                                    result.kind === 'weak_password' || result.kind === 'failed'
                                        ? result.message
                                        : 'Something went wrong.',
                                );
                            }
                        }}
                    />
                </div>
            </SplitBrandShell>
        );
    }

    return (
        <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={headline}>
            <Button size="lg" className="w-full" disabled={busy} onClick={() => void accept()}>
                {registered ? (busy ? 'Accepting…' : 'Accept and open') : busy ? 'Checking…' : 'Continue'}
            </Button>
            {error ? <ErrorText className="mt-3 text-center">{error}</ErrorText> : null}
        </SplitBrandShell>
    );
};

const DeadInvite = ({ state }: { state: string }) => (
    <SplitBrandShell art={<SignInArt />} title="This invite can't be used">
        <div className="text-center">
            <ErrorText>{deadInviteMessage(state)}</ErrorText>
            <Link to="/" className={`mt-3 inline-block ${linkClassName}`}>
                Back to home
            </Link>
        </div>
    </SplitBrandShell>
);
