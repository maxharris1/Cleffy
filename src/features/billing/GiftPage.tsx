import { isAuthRetryableFetchError } from '@supabase/supabase-js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router';

import { attest16Gate } from '@/features/auth/ageCheck';
import { AuthCredentialsForm, type AuthCredentials } from '@/features/auth/AuthCredentialsForm';
import { mapAuthError } from '@/features/auth/authErrors';
import { loginPathWithNext } from '@/features/auth/authRedirect';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import {
    isRegisteredSession,
    signInWithPassword,
    signOut,
    signUpWithPassword,
    useSession,
} from '@/features/auth/session';
import { useGuardedSignOut } from '@/features/auth/useGuardedSignOut';
import { clearCachedEntitlements } from '@/features/billing/entitlementsService';
import {
    acceptGift,
    GIFT_CREATE_ERROR,
    GIFT_CREATE_UNCERTAIN,
    previewGift,
    type GiftAcceptResult,
    type GiftDeadState,
    type GiftPreview,
    type GiftTier,
} from '@/features/billing/giftApi';
import { clearPendingGift, pendingGiftToken, rememberPendingGift } from '@/features/billing/giftPending';
import { AgreementNote } from '@/features/legal/AgreementNote';
import { SignInArt } from '@/features/marketing/SignInArt';
import { tokenFromHash } from '@/features/share/shareLinkText';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { buttonClassName, formNoteLinkClassName } from '@/ui/classNames';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';
import { toast } from '@/ui/toast';

import { formatGrantExpiryDate, formatGrantLength } from '../../../supabase/functions/_shared/billingOutbox';
import { maskEmail } from '../../../supabase/functions/_shared/cancelFlow';

type GiftSetupPreview = (Extract<GiftPreview, { kind: 'valid' }> | { kind: 'used' }) & { token: string };
type AcceptedGift = Extract<GiftAcceptResult, { kind: 'ok' }>;

type View = { kind: 'loading' } | { kind: 'failed' } | { kind: 'dead'; state: GiftDeadState } | GiftSetupPreview;

type GiftStep =
    | { kind: 'form' }
    | { kind: 'start'; busy: boolean; error?: string }
    | { kind: 'wrong' }
    | { kind: 'not_eligible' }
    | { kind: 'waiting'; tier: GiftTier; startsAt: string }
    | { kind: 'check_email'; email: string };

const DEAD_COPY: Record<GiftDeadState, { title: string; line?: string }> = {
    used: {
        title: 'This invite has already been used',
        line: 'If you set up your account with it, sign in and your free access is there.',
    },
    expired: { title: 'This invite has expired.' },
    revoked: { title: 'This invite is no longer active.' },
    invalid: { title: 'This invite is no longer active.' },
};

const TIER_NAME: Record<GiftTier, string> = { teacher: 'Teacher', personal: 'Personal' };
const GIFT_ERROR = 'Could not open this invite. Try again in a moment.';
const USED_CHECK_ERROR = 'We couldn’t finish checking your invite. Try again in a moment.';
const MS_PER_DAY = 86_400_000;
const ACCOUNT_EXISTS = 'You already have an account. Sign in and the gift is added.';

class CreateRefused extends Error {}
class CreateUncertain extends Error {}

const describeCreateError = (err: unknown): string => {
    if (err instanceof CreateUncertain) {
        return GIFT_CREATE_UNCERTAIN;
    }
    return err instanceof CreateRefused ? err.message : mapAuthError(err, GIFT_CREATE_ERROR);
};

const viewOf = (preview: GiftPreview, token: string): View => {
    switch (preview.kind) {
        case 'valid':
            return { ...preview, token };
        case 'dead':
            return preview.state === 'used' ? { kind: 'used', token } : preview;
        case 'failed':
        case 'rate_limited':
            return { kind: 'failed' };
    }
};

const emailsDiffer = (boundEmail: string | null, sessionEmail: string | undefined): boolean => {
    if (!boundEmail) {
        return false;
    }
    return boundEmail.trim().toLowerCase() !== (sessionEmail ?? '').trim().toLowerCase();
};

const initialGiftStep = (
    registered: boolean,
    boundEmail: string | null,
    sessionEmail: string | undefined,
): GiftStep => {
    if (!registered) {
        return { kind: 'form' };
    }
    if (emailsDiffer(boundEmail, sessionEmail)) {
        return { kind: 'wrong' };
    }
    return { kind: 'start', busy: false };
};

export const GiftPage = () => {
    const token = tokenFromHash(useLocation().hash);
    const pending = token ? null : pendingGiftToken();
    if (pending) {
        return <Navigate to={{ pathname: '/gift', hash: `#${pending}` }} replace />;
    }
    return <GiftView key={token ?? ''} token={token} />;
};

const GiftView = ({ token }: { token: string | null }) => {
    const { session, loading: sessionLoading } = useSession();
    const [view, setView] = useState<View>(() => (token ? { kind: 'loading' } : { kind: 'dead', state: 'invalid' }));
    // Creating an account signs the visitor in mid-submit; pin the form's key so the submit can finish.
    const [pinnedKey, setPinnedKey] = useState<string | null>(null);

    useEffect(() => {
        if (!token) {
            return;
        }
        let current = true;
        void previewGift(token).then((preview) => {
            if (current) {
                setView(viewOf(preview, token));
            }
        });
        return () => {
            current = false;
        };
    }, [token]);

    if (view.kind === 'loading' || ((view.kind === 'valid' || view.kind === 'used') && sessionLoading)) {
        return <OpeningGift />;
    }

    switch (view.kind) {
        case 'failed':
            return (
                <SplitBrandShell art={<SignInArt />} title="Invite">
                    <ErrorText className="text-center">{GIFT_ERROR}</ErrorText>
                </SplitBrandShell>
            );
        case 'dead':
            return <DeadGift state={view.state} token={token} />;
        case 'used':
        case 'valid': {
            const registered = isRegisteredSession(session);
            const sessionKey = pinnedKey ?? (registered ? `${session.user.id}:${session.user.email ?? ''}` : 'guest');
            return (
                <GiftSetup
                    key={sessionKey}
                    preview={view}
                    registered={registered}
                    userId={registered ? session.user.id : null}
                    userEmail={registered ? session.user.email : undefined}
                    onDead={(state) => setView({ kind: 'dead', state })}
                    onCreating={(creating) => setPinnedKey(creating ? sessionKey : null)}
                />
            );
        }
    }
};

const OpeningGift = () => (
    <SplitBrandShell art={<SignInArt />} title="Invite">
        <LoadingText className="text-center">Opening your invite…</LoadingText>
    </SplitBrandShell>
);

const GiftHeaderCard = ({ tier, days }: { tier: GiftTier; days: number }) => (
    <div className="flex flex-col gap-2 rounded-[20px] bg-ink px-5 pt-5 pb-[22px] text-paper">
        <p className="text-[13px] text-on-ink-muted">From Max</p>
        <h1 className="display-opsz font-display text-[30px] leading-[1.15] font-semibold text-pretty [overflow-wrap:break-word]">
            {formatGrantLength(days)} of {TIER_NAME[tier]}, free
        </h1>
        <p className="text-sm leading-[1.45] text-on-ink-muted">
            Unlimited scores, a student roster, and live marking. No card needed.
        </p>
    </div>
);

const GiftFootnote = ({ days, openedAt }: { days: number; openedAt: number }) => (
    <p className="mt-5 text-[13px] leading-[1.45] text-ink-muted">
        Your free time starts now and ends {formatGrantExpiryDate(openedAt + days * MS_PER_DAY)}. Afterwards you can
        subscribe or stay on Free, and keep every score either way.
    </p>
);

const GiftSetup = ({
    preview,
    registered,
    userId,
    userEmail,
    onDead,
    onCreating,
}: {
    preview: GiftSetupPreview;
    registered: boolean;
    userId: string | null;
    userEmail: string | undefined;
    onDead: (state: GiftDeadState) => void;
    onCreating: (creating: boolean) => void;
}) => {
    const navigate = useNavigate();
    const [openedAt] = useState(() => Date.now());
    const boundEmail = preview.kind === 'valid' ? preview.email : null;
    const [uncertain, setUncertain] = useState(false);
    const [step, setStep] = useState<GiftStep>(() => {
        const initial = initialGiftStep(registered, boundEmail, userEmail);
        // Back from sign-in with this invite pending: accept it without another click.
        return initial.kind === 'start' && pendingGiftToken() === preview.token
            ? { kind: 'start', busy: true }
            : initial;
    });
    const [signingOut, setSigningOut] = useState(false);
    const mountedRef = useRef(true);
    const acceptingRef = useRef(false);
    const switchingRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const finishAccepted = async (result: AcceptedGift, clearFor: string | null) => {
        clearPendingGift();
        if (result.waiting) {
            setStep({ kind: 'waiting', tier: result.tier, startsAt: result.startsAt });
            return;
        }
        if (clearFor) {
            await clearCachedEntitlements(clearFor).catch(() => undefined);
        }
        if (!mountedRef.current) {
            return;
        }
        toast.success(`${TIER_NAME[result.tier]} is on. Enjoy!`);
        navigate('/library', { replace: true });
    };

    const createRefusal = (result: Exclude<GiftAcceptResult, AcceptedGift>) => {
        switch (result.kind) {
            case 'unknown':
                return new CreateUncertain();
            case 'dead':
                onDead(result.state);
                return new CreateRefused(GIFT_CREATE_ERROR);
            case 'sign_in_required':
                return new CreateRefused(ACCOUNT_EXISTS);
            case 'refused':
                return new CreateRefused(result.message);
            default:
                return new CreateRefused(GIFT_CREATE_ERROR);
        }
    };

    const handleCreate = async ({ email: typedEmail, password, captchaToken = null }: AuthCredentials) => {
        setUncertain(false);
        const email = boundEmail ?? typedEmail;
        onCreating(true);
        try {
            if (boundEmail) {
                const created = await acceptGift(preview.token, { password, ageGate: attest16Gate(), captchaToken });
                if (created.kind === 'ok') {
                    try {
                        await signInWithPassword(created.email ?? email, password, captchaToken);
                    } catch {
                        toast.success(`Your account is ready. Sign in to start your free ${TIER_NAME[created.tier]}.`);
                        navigate('/login', { replace: true });
                        return;
                    }
                    await finishAccepted(created, null);
                    return;
                }
                // The server only creates accounts for invites it emailed; a pasted link signs up instead.
                if (created.kind !== 'signup_required') {
                    throw createRefusal(created);
                }
            }
            const signUp = await signUpWithPassword(email, password, captchaToken, attest16Gate());
            if (signUp.needsEmailConfirmation) {
                onCreating(false);
                setStep({ kind: 'check_email', email });
                return;
            }
            const accepted = await acceptGift(preview.token);
            if (accepted.kind !== 'ok') {
                throw createRefusal(accepted);
            }
            await finishAccepted(accepted, signUp.userId);
        } catch (err) {
            onCreating(false);
            const error = isAuthRetryableFetchError(err) ? new CreateUncertain() : err;
            setUncertain(error instanceof CreateUncertain);
            throw error;
        }
    };

    const handleAccept = async () => {
        if (step.kind !== 'start' || step.busy || acceptingRef.current) {
            return;
        }
        setStep({ kind: 'start', busy: true });
        await runAccept();
    };

    const runAccept = async () => {
        acceptingRef.current = true;
        const result = await acceptGift(preview.token);
        acceptingRef.current = false;
        if (!mountedRef.current) {
            return;
        }
        const inconclusive = result.kind === 'unknown' || result.kind === 'rate_limited';
        if (preview.kind === 'used' && result.kind !== 'ok' && !inconclusive) {
            onDead('used');
            return;
        }
        switch (result.kind) {
            case 'ok':
                await finishAccepted(result, userId);
                return;
            case 'dead':
                onDead(result.state);
                return;
            case 'wrong_account':
                setStep({ kind: 'wrong' });
                return;
            case 'not_eligible':
                setStep({ kind: 'not_eligible' });
                return;
            case 'sign_in_required':
            case 'signup_required':
                setStep({ kind: 'form' });
                return;
            case 'unknown':
            case 'rate_limited':
            case 'refused':
                setStep({
                    kind: 'start',
                    busy: false,
                    error: preview.kind === 'used' ? USED_CHECK_ERROR : GIFT_ERROR,
                });
                return;
        }
    };

    const acceptPendingGift = useEffectEvent(() => {
        if (step.kind === 'start' && step.busy && !acceptingRef.current) {
            clearPendingGift();
            void runAccept();
        }
    });

    useEffect(() => {
        acceptPendingGift();
    }, []);

    const handleSignOut = async () => {
        if (!mountedRef.current || switchingRef.current) {
            return;
        }
        switchingRef.current = true;
        setSigningOut(true);
        try {
            await signOut();
            if (mountedRef.current) {
                setStep({ kind: 'form' });
            }
        } catch {
            // Stay on the current screen so the user can retry.
        } finally {
            switchingRef.current = false;
            if (mountedRef.current) {
                setSigningOut(false);
            }
        }
    };

    const guardedSignOut = useGuardedSignOut(handleSignOut);

    if (step.kind === 'waiting') {
        return (
            <SplitBrandShell
                art={<SignInArt />}
                titleKind="sentence"
                title={`You already have ${TIER_NAME[step.tier]}.`}
                subtitle={`Your gift is saved and starts on ${formatGrantExpiryDate(step.startsAt)}, when your current plan ends.`}
            />
        );
    }

    if (preview.kind === 'used') {
        if (step.kind === 'start' && step.busy) {
            return <OpeningGift />;
        }
        if (step.kind === 'start' && step.error) {
            return (
                <SplitBrandShell art={<SignInArt />} title="Invite">
                    <ErrorText>{step.error}</ErrorText>
                    <Button size="lg" className="mt-4 w-full" onClick={() => void handleAccept()}>
                        Try again
                    </Button>
                </SplitBrandShell>
            );
        }
        return <DeadGift state="used" token={preview.token} />;
    }

    if (step.kind === 'check_email') {
        return (
            <SplitBrandShell art={<SignInArt />} titleKind="sentence" title="Check your email">
                <p className="text-[15px] leading-normal text-ink-soft">We sent a confirmation link to {step.email}.</p>
                <p className="mt-3 text-[15px] leading-normal text-ink-soft">
                    After confirming, open this invite again and your free {TIER_NAME[preview.tier]} starts.
                </p>
            </SplitBrandShell>
        );
    }

    const headerCard = <GiftHeaderCard tier={preview.tier} days={preview.days} />;

    if (step.kind === 'wrong' || step.kind === 'not_eligible') {
        const busy = guardedSignOut.checking || signingOut;
        return (
            <SplitBrandShell art={<SignInArt />} aboveTitle={headerCard}>
                {step.kind === 'wrong' && preview.email ? (
                    <p className="mb-4 text-[15px] leading-normal text-ink-soft">
                        This invite is for {maskEmail(preview.email)}.
                    </p>
                ) : null}
                <Button
                    size="lg"
                    className="w-full"
                    disabled={busy}
                    onClick={() => void guardedSignOut.requestSignOut()}
                >
                    {guardedSignOut.checking ? 'Saving changes…' : 'Sign out and switch account'}
                </Button>
                {guardedSignOut.dialog}
            </SplitBrandShell>
        );
    }

    if (step.kind === 'start') {
        return (
            <SplitBrandShell art={<SignInArt />} aboveTitle={headerCard}>
                <Button size="lg" className="w-full" disabled={step.busy} onClick={() => void handleAccept()}>
                    <SwapLabel
                        labels={{ idle: `Start my free ${TIER_NAME[preview.tier]}`, busy: 'Starting…' }}
                        active={step.busy ? 'busy' : 'idle'}
                    />
                </Button>
                {step.error ? <ErrorText className="mt-2.5">{step.error}</ErrorText> : null}
                <GiftFootnote days={preview.days} openedAt={openedAt} />
            </SplitBrandShell>
        );
    }

    const createFormProps = {
        submitLabel: 'Create account',
        busyLabel: 'Creating…',
        captchaAction: 'signup',
        describeError: describeCreateError,
        onSubmit: handleCreate,
    };

    return (
        <SplitBrandShell
            art={<SignInArt />}
            aboveTitle={headerCard}
            footer={
                uncertain ? null : (
                    <p className="mx-auto w-full max-w-[400px] text-[13px] text-ink-muted lg:mx-0">
                        Already have an account?{' '}
                        <Link
                            to={loginPathWithNext('/gift')}
                            className={formNoteLinkClassName}
                            onClick={() => rememberPendingGift(preview.token)}
                        >
                            Sign in
                        </Link>{' '}
                        and the gift is added.
                    </p>
                )
            }
        >
            <GoogleSignInButton next="/gift" divider="below" onStart={() => rememberPendingGift(preview.token)} />
            {preview.email ? (
                <>
                    <TextField
                        id="gift-email"
                        label="Email"
                        type="email"
                        value={preview.email}
                        readOnly
                        aria-describedby="gift-email-hint"
                    />
                    <p id="gift-email-hint" className="mt-1.5 text-xs text-ink-muted">
                        This invite is for this address.
                    </p>
                    <div className="mt-4">
                        <AuthCredentialsForm
                            password
                            newPassword
                            passwordId="gift-password"
                            passwordLabel="Choose a password"
                            {...createFormProps}
                        />
                    </div>
                </>
            ) : (
                <AuthCredentialsForm
                    email
                    password
                    newPassword
                    emailId="gift-email"
                    passwordId="gift-password"
                    passwordLabel="Choose a password"
                    {...createFormProps}
                />
            )}
            {uncertain ? (
                <>
                    <Link
                        className={buttonClassName('secondary', 'lg', 'mt-3 w-full')}
                        to={loginPathWithNext('/gift')}
                        onClick={() => rememberPendingGift(preview.token)}
                    >
                        Sign in to check
                    </Link>
                    <p className="mt-2 text-sm text-ink-soft">
                        Use this email and the password you just chose to check your gift. If they don’t match, reopen
                        this invite and try creating your account again.
                    </p>
                </>
            ) : null}
            <AgreementNote variant="attest16" tone="form-note" className="mt-4" />
            {uncertain ? null : <GiftFootnote days={preview.days} openedAt={openedAt} />}
        </SplitBrandShell>
    );
};

const DeadGift = ({ state, token }: { state: GiftDeadState; token: string | null }) => {
    const navigate = useNavigate();
    const { title, line } = DEAD_COPY[state];
    const handleSignIn = () => {
        if (state === 'used' && token) {
            rememberPendingGift(token);
            navigate(loginPathWithNext('/gift'));
            return;
        }
        navigate('/login');
    };
    return (
        <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={title} subtitle={line}>
            <Button size="lg" className="w-full" onClick={handleSignIn}>
                Sign in
            </Button>
            <p className="mt-4 text-sm leading-normal text-stone-600">
                Not you? Ask Max for a new link by replying to his message.
            </p>
        </SplitBrandShell>
    );
};
