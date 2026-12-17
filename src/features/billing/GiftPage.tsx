import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { DEFAULT_AUTH_NEXT } from '@/features/auth/authRedirect';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import { isRegisteredSession, signOut, useSession } from '@/features/auth/session';
import { useGuardedSignOut } from '@/features/auth/useGuardedSignOut';
import { clearCachedEntitlements } from '@/features/billing/entitlementsService';
import {
    acceptGift,
    previewGift,
    type GiftDeadState,
    type GiftPreview,
    type GiftTier,
} from '@/features/billing/giftApi';
import { SignInArt } from '@/features/marketing/SignInArt';
import { tokenFromHash } from '@/features/share/shareLinkText';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { formNoteLinkClassName } from '@/ui/classNames';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';
import { toast } from '@/ui/toast';

import { formatGrantExpiryDate, formatGrantLength } from '../../../supabase/functions/_shared/billingOutbox';
import { maskEmail } from '../../../supabase/functions/_shared/cancelFlow';

type ValidPreview = Extract<GiftPreview, { kind: 'valid' }>;

type View =
    | { kind: 'loading' }
    | { kind: 'failed' }
    | { kind: 'dead'; state: GiftDeadState }
    | (ValidPreview & { token: string });

type ValidStep =
    | { kind: 'form' }
    | { kind: 'start'; busy: boolean; error?: string }
    | { kind: 'wrong' }
    | { kind: 'not_eligible' }
    | { kind: 'waiting'; tier: GiftTier; startsAt: string };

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
const MS_PER_DAY = 86_400_000;

const viewOf = (preview: GiftPreview, token: string): View => {
    switch (preview.kind) {
        case 'valid':
            return { ...preview, token };
        case 'dead':
            return preview;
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

const initialValidStep = (
    registered: boolean,
    boundEmail: string | null,
    sessionEmail: string | undefined,
): ValidStep => {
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
    return <GiftView key={token ?? ''} token={token} />;
};

const GiftView = ({ token }: { token: string | null }) => {
    const { session, loading: sessionLoading } = useSession();
    const [view, setView] = useState<View>(() => (token ? { kind: 'loading' } : { kind: 'dead', state: 'invalid' }));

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

    if (view.kind === 'loading' || (view.kind === 'valid' && sessionLoading)) {
        return (
            <SplitBrandShell art={<SignInArt />} title="Invite">
                <LoadingText className="text-center">Opening your invite…</LoadingText>
            </SplitBrandShell>
        );
    }

    switch (view.kind) {
        case 'failed':
            return (
                <SplitBrandShell art={<SignInArt />} title="Invite">
                    <ErrorText className="text-center">{GIFT_ERROR}</ErrorText>
                </SplitBrandShell>
            );
        case 'dead':
            return <DeadGift state={view.state} />;
        case 'valid': {
            const registered = isRegisteredSession(session);
            const sessionKey = registered ? `${session.user.id}:${session.user.email ?? ''}` : 'guest';
            return (
                <ValidGift
                    key={sessionKey}
                    preview={view}
                    registered={registered}
                    userId={registered ? session.user.id : null}
                    userEmail={registered ? session.user.email : undefined}
                    onDead={(state) => setView({ kind: 'dead', state })}
                />
            );
        }
    }
};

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

const ValidGift = ({
    preview,
    registered,
    userId,
    userEmail,
    onDead,
}: {
    preview: ValidPreview & { token: string };
    registered: boolean;
    userId: string | null;
    userEmail: string | undefined;
    onDead: (state: GiftDeadState) => void;
}) => {
    const navigate = useNavigate();
    const [openedAt] = useState(() => Date.now());
    const [step, setStep] = useState<ValidStep>(() => initialValidStep(registered, preview.email, userEmail));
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

    const handleAccept = async () => {
        if (step.kind !== 'start' || step.busy || acceptingRef.current) {
            return;
        }
        acceptingRef.current = true;
        setStep({ kind: 'start', busy: true });
        const result = await acceptGift(preview.token);
        acceptingRef.current = false;
        if (!mountedRef.current) {
            return;
        }
        switch (result.kind) {
            case 'ok':
                if (result.waiting) {
                    setStep({ kind: 'waiting', tier: result.tier, startsAt: result.startsAt });
                    return;
                }
                if (userId) {
                    await clearCachedEntitlements(userId).catch(() => undefined);
                }
                if (!mountedRef.current) {
                    return;
                }
                toast.success(`${TIER_NAME[result.tier]} is on. Enjoy!`);
                navigate('/library', { replace: true });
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
                setStep({ kind: 'form' });
                return;
            case 'failed':
            case 'rate_limited':
                setStep({ kind: 'start', busy: false, error: GIFT_ERROR });
                return;
        }
    };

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

    return (
        <SplitBrandShell
            art={<SignInArt />}
            aboveTitle={headerCard}
            footer={
                <p className="mx-auto w-full max-w-[400px] text-[13px] text-ink-muted lg:mx-0">
                    Already have an account?{' '}
                    <Link to="/login" className={formNoteLinkClassName}>
                        Sign in
                    </Link>{' '}
                    and the gift is added.
                </p>
            }
        >
            <GoogleSignInButton next={DEFAULT_AUTH_NEXT} divider="below" />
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
                            submitLabel="Create account"
                            busyLabel="Creating…"
                            onSubmit={async () => undefined}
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
                    submitLabel="Create account"
                    busyLabel="Creating…"
                    onSubmit={async () => undefined}
                />
            )}
            <GiftFootnote days={preview.days} openedAt={openedAt} />
        </SplitBrandShell>
    );
};

const DeadGift = ({ state }: { state: GiftDeadState }) => {
    const navigate = useNavigate();
    const { title, line } = DEAD_COPY[state];
    return (
        <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={title} subtitle={line}>
            <Button size="lg" className="w-full" onClick={() => navigate('/login')}>
                Sign in
            </Button>
            <p className="mt-4 text-sm leading-normal text-stone-600">
                Not you? Ask Max for a new link by replying to his message.
            </p>
        </SplitBrandShell>
    );
};
