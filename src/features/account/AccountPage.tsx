import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router';

import {
    ACCOUNT_BODY,
    ACCOUNT_NOTE,
    ACCOUNT_SUB_HEADING,
    ACCOUNT_SUBSECTION,
    AccountSection,
} from '@/features/account/AccountSection';
import { DeleteAccountSection } from '@/features/account/DeleteAccountSection';
import { initialsOf } from '@/features/account/initials';
import { providerLabelOf, signInMethodOf } from '@/features/account/signInMethod';
import { mapAuthError } from '@/features/auth/authErrors';
import type { OfflineStorageUsage } from '@/features/account/offlineStorage';
import { clearOfflineStorage, formatMegabytes, readOfflineStorage } from '@/features/account/offlineStorage';
import { useGuardedSignOut } from '@/features/auth/useGuardedSignOut';
import { HomeScreenPreferences } from '@/features/install/HomeScreenPreferences';
import {
    displayNameOf,
    signOut,
    storedDisplayNameOf,
    updateDisplayName,
    updatePassword,
    useSession,
} from '@/features/auth/session';
import { NoBillingAccountError, createPortalSession, redirectTo } from '@/features/billing/billingApi';
import { initialBillingCountry } from '@/features/billing/billingRegion';
import { PricingDialog } from '@/features/billing/PricingDialog';
import { StudioSeats } from '@/features/billing/StudioSeats';
import { clearCachedEntitlements, loadUsage } from '@/features/billing/entitlementsService';
import {
    formatPlanDate,
    formatShortPlanDate,
    formatTrialDaysLeft,
    grantDaysLeft,
    loadTrialPriceId,
    ownSubscriptionOf,
    planPeriodOf,
    trialDaysLeft,
} from '@/features/billing/planStatus';
import {
    billingIntervalForPriceId,
    formatTrialCharge,
    PLAN_LABELS,
    TIER_LABELS,
    type BillingInterval,
} from '@/features/billing/pricing';
import { trialEligibilityOf, useEntitlements } from '@/features/billing/useEntitlements';
import { CancelSubscriptionLink } from '@/features/billing/CancelSubscriptionLink';
import { LegalLinks } from '@/features/legal/LegalLinks';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { ScoreLayoutPreferences } from '@/features/viewer/ScoreLayoutPreferences';
import { features } from '@/lib/features';
import type { UsageMetric } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { PageHead } from '@/ui/PageHead';
import { ProgressBar } from '@/ui/ProgressBar';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';

import { currencyForCountry } from '../../../supabase/functions/_shared/billingTerms';
import {
    PASSWORD_HINT,
    passwordProblem,
    passwordProblemMessage,
} from '../../../supabase/functions/_shared/passwordPolicy';

/**
 * Meters for the features this build ships, named for what actually spends
 * them: an IMSLP import draws on `smart_imports`, and the AI pass of Import
 * marks on `vision_reads` (fingering note reads too, where that ships). Play-
 * along analyses are still metered server-side, but a release with play-along
 * switched off (src/lib/features.ts) must not show an allowance for something
 * the reader cannot use.
 */
const meteredRows = (): Array<{ metric: UsageMetric; label: string }> => [
    ...(features.playalong ? [{ metric: 'omr_runs' as const, label: 'Play-along analyses' }] : []),
    { metric: 'vision_reads', label: 'AI page reads' },
    { metric: 'smart_imports', label: 'Imports from Find a score' },
    { metric: 'pdf_exports', label: 'PDF exports' },
];

const CONFIRMATION = 'text-sm text-emerald-700';
const USAGE_ROW = 'border-t border-hairline py-3 text-[15px] text-ink';

/** Stocks (cloud scores, student seats) are ceilings, not monthly spend. */
const describeStock = (limit: number): string => {
    if (limit < 0) {
        return 'unlimited';
    }
    if (limit === 0) {
        return 'not included';
    }
    return `up to ${limit}`;
};

/**
 * Fill for one usage meter. A limit of zero is not a divide-by-zero to dodge but
 * a plan that includes none of this tool: the bar reads full, because none of it
 * is available. Unlimited never reaches here — it gets no bar at all.
 */
const meterPercent = (used: number, limit: number): number => {
    if (limit <= 0) {
        return 100;
    }
    return Math.min(100, (used / limit) * 100);
};

/** Month/day/year, matching how the library dates a score. */
const formatJoined = (iso: string | undefined): string | null => {
    if (!iso) {
        return null;
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return null;
    }
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

/**
 * A confirmation that clears itself. "Saved" is only true for a moment; left on
 * screen it starts describing whatever the user did next.
 */
const useTransientFlag = (): [boolean, (shown: boolean) => void] => {
    const [shown, setShown] = useState(false);
    useEffect(() => {
        if (!shown) {
            return;
        }
        const timer = window.setTimeout(() => setShown(false), 4000);
        return () => window.clearTimeout(timer);
    }, [shown]);
    return [shown, setShown];
};

const ActiveTrialNotice = ({ userId, endsAt }: { userId: string; endsAt: string }) => {
    const [interval, setBillingInterval] = useState<BillingInterval | null>(null);
    useEffect(() => {
        void loadTrialPriceId(userId).then((priceId) => setBillingInterval(billingIntervalForPriceId(priceId)));
    }, [userId]);

    const charge = interval
        ? formatTrialCharge(interval, currencyForCountry(initialBillingCountry()))
        : 'your plan price';
    return `Your free trial ends on ${formatShortPlanDate(endsAt)}. We’ll charge ${charge} that day, unless you cancel first.`;
};

const GrantPlanCard = ({ plan, endsAt, onKeep }: { plan: string; endsAt: string; onKeep: () => void }) => {
    const date = formatPlanDate(endsAt);
    const days = grantDaysLeft(endsAt);
    return (
        <>
            <section className="flex max-w-[388px] flex-col gap-2 rounded-2xl bg-ink p-[22px] text-paper shadow-[0_30px_50px_-30px_rgba(28,25,23,0.7)] [--focus-ring:var(--color-ink-rule)]">
                <h3 className="flex flex-wrap items-center gap-2.5 text-base font-semibold">
                    {plan} <span className="rounded-full bg-paper/14 px-[9px] py-[3px] text-xs">Free access</span>
                </h3>
                <p className="mt-1.5 font-display text-4xl leading-none font-semibold">$0</p>
                <p className="text-[13px] text-on-ink-muted">until {date} · a gift from Max</p>
                <p className="mt-2 text-sm leading-[1.45] text-on-ink-muted">
                    Everything in {plan}. No card on file, and nothing will be charged.
                </p>
                <p className="text-sm text-tick-on-ink">
                    {days} {days === 1 ? 'day' : 'days'} left
                </p>
                <Button
                    variant="inkOutline"
                    className="mt-3 self-start border-ink-rule! whitespace-normal!"
                    onClick={onKeep}
                >
                    Keep {plan} after {formatShortPlanDate(endsAt)}
                </Button>
            </section>
            <p className={`${ACCOUNT_BODY} mt-[22px] max-w-[640px]`}>
                If you add a card now, the first charge is on {date}, when your free time ends. Without a card, you move
                to Free then and keep every score: anything over the Free limit is archived, still viewable and
                exportable.
            </p>
        </>
    );
};

/**
 * Everything about this account in ruled sections: who you are, what you pay,
 * what you have used, what this device is holding, and the way out. Centred at
 * the README's 1180 px Account width, so the head and the body share one edge.
 */
export const AccountPage = () => {
    const { userId } = useOutletContext<LibraryOutletContext>();
    const { session } = useSession();
    const entitlementsState = useEntitlements(userId);
    const { entitlements, loading, refresh } = entitlementsState;
    const [usage, setUsage] = useState<Partial<Record<UsageMetric, number>>>({});
    const [pricingOpen, setPricingOpen] = useState(false);
    const [portalBusy, setPortalBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [params, setParams] = useSearchParams();
    const checkout = params.get('checkout');
    const [backFromDeletionReauth] = useState(() => params.get('reauth') === 'delete');

    // null means "untouched", so the field follows the session until the user
    // types — no effect racing the async session load to seed the input.
    const [nameDraft, setNameDraft] = useState<string | null>(null);
    const [nameBusy, setNameBusy] = useState(false);
    const [nameError, setNameError] = useState<string | null>(null);
    const [nameSaved, setNameSaved] = useTransientFlag();

    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    const [passwordBusy, setPasswordBusy] = useState(false);
    const [passwordError, setPasswordError] = useState<string | null>(null);
    const [passwordSaved, setPasswordSaved] = useTransientFlag();

    const [storage, setStorage] = useState<OfflineStorageUsage | null>(null);
    const [storageError, setStorageError] = useState<string | null>(null);
    const [clearOpen, setClearOpen] = useState(false);
    const [clearBusy, setClearBusy] = useState(false);
    const [clearedFlag, setClearedFlag] = useTransientFlag();

    const [signingOut, setSigningOut] = useState(false);
    const [signOutError, setSignOutError] = useState<string | null>(null);

    useEffect(() => {
        if (!backFromDeletionReauth) {
            return;
        }
        setParams(
            (prev) => {
                const next = new URLSearchParams(prev);
                next.delete('reauth');
                return next;
            },
            { replace: true },
        );
    }, [backFromDeletionReauth, setParams]);

    useEffect(() => {
        void loadUsage()
            .then(setUsage)
            .catch(() => undefined);
    }, [entitlements]);

    useEffect(() => {
        if (checkout !== 'success') {
            return;
        }
        // Stripe redirects back before the webhook has necessarily landed, so
        // re-read entitlements shortly after arriving rather than trusting the
        // redirect itself as proof of payment.
        const timer = window.setTimeout(() => void refresh(), 1500);
        void refresh();
        return () => window.clearTimeout(timer);
    }, [checkout, refresh]);

    useEffect(() => {
        let mounted = true;
        void readOfflineStorage()
            .then((next) => {
                if (mounted) {
                    setStorage(next);
                }
            })
            .catch(() => {
                if (mounted) {
                    setStorageError('Could not read this device’s offline storage.');
                }
            });
        return () => {
            mounted = false;
        };
    }, []);

    const openPortal = async () => {
        setError(null);
        setPortalBusy(true);
        try {
            redirectTo(await createPortalSession());
        } catch (err) {
            setError(
                err instanceof NoBillingAccountError
                    ? err.message
                    : err instanceof Error
                      ? err.message
                      : 'Could not open the billing portal.',
            );
            setPortalBusy(false);
        }
    };

    const storedName = storedDisplayNameOf(session);
    const nameValue = nameDraft ?? storedName;
    const trimmedName = nameValue.trim();
    const nameDirty = trimmedName.length > 0 && trimmedName !== storedName;

    const saveName = async (event: FormEvent) => {
        event.preventDefault();
        if (!nameDirty || nameBusy) {
            return;
        }
        setNameError(null);
        setNameSaved(false);
        setNameBusy(true);
        try {
            await updateDisplayName(trimmedName);
            // Back to following the session: USER_UPDATED has landed by now, so
            // the field re-seeds from the value the server actually stored.
            setNameDraft(null);
            setNameSaved(true);
        } catch (err) {
            setNameError(err instanceof Error ? err.message : 'Could not save your name.');
        } finally {
            setNameBusy(false);
        }
    };

    const changePassword = async (event: FormEvent) => {
        event.preventDefault();
        if (passwordBusy) {
            return;
        }
        setPasswordSaved(false);
        if (password.length === 0) {
            setPasswordError('Enter a new password.');
            return;
        }
        // The same policy GoTrue enforces (passwordPolicy.ts), checked first so
        // the refusal names the rule instead of arriving as a server error.
        const problem = passwordProblem(password);
        if (problem) {
            setPasswordError(passwordProblemMessage(problem));
            return;
        }
        if (password !== confirmPassword) {
            setPasswordError('Those two passwords do not match.');
            return;
        }
        setPasswordError(null);
        setPasswordBusy(true);
        try {
            await updatePassword(password);
            setPassword('');
            setConfirmPassword('');
            setPasswordSaved(true);
        } catch (err) {
            setPasswordError(mapAuthError(err, 'Could not change your password.'));
        } finally {
            setPasswordBusy(false);
        }
    };

    const removeDownloads = async () => {
        setStorageError(null);
        setClearBusy(true);
        try {
            await clearOfflineStorage();
            setStorage(await readOfflineStorage());
            setClearedFlag(true);
            setClearOpen(false);
        } catch (err) {
            setStorageError(err instanceof Error ? err.message : 'Could not remove the downloaded scores.');
            setClearOpen(false);
        } finally {
            setClearBusy(false);
        }
    };

    /** Drop the cached plan too — a shared device must not leak this tier. */
    const handleSignOut = async () => {
        setSignOutError(null);
        setSigningOut(true);
        try {
            await clearCachedEntitlements(userId).catch(() => undefined);
            await signOut();
        } catch (err) {
            // The gate redirects on success, so reaching here means we are still
            // signed in — say so rather than leaving a dead "Signing out…".
            setSignOutError(err instanceof Error ? err.message : 'Could not sign out.');
            setSigningOut(false);
        }
    };
    // Uploads (or asks about) unsynced marks first — sign-out clears them.
    const guardedSignOut = useGuardedSignOut(handleSignOut);

    if (!session || (loading && !entitlements)) {
        return <LoadingText className="mt-10">Loading your account…</LoadingText>;
    }

    const tier = entitlements?.tier ?? 'free';
    // A cancelled plan's period end is its last day, not a renewal: saying
    // "Renews" to someone who cancelled tells them they will be charged again.
    const period = planPeriodOf(entitlements);
    const grant = entitlements?.access_grant;
    const subscription = ownSubscriptionOf(entitlements);
    const portalLabel = subscription?.cancelling
        ? 'Resume subscription'
        : period?.kind === 'trial'
          ? 'Manage billing'
          : 'Manage subscription';
    const label = displayNameOf(session);
    const email = session.user.email ?? '';
    const joined = formatJoined(session.user.created_at);
    const signInMethod = signInMethodOf(session.user);
    const nothingCached = storage !== null && storage.scoreCount === 0 && storage.bytes === 0;

    return (
        <div className="mx-auto w-full max-w-[1100px] sm:px-4 lg:px-0">
            <PageHead
                width="narrow"
                eyebrow={`${label} · ${PLAN_LABELS[tier]} plan`}
                title="Account"
                subtitle="Your profile, plan, and what this device is holding."
                action={
                    <div className="w-full lg:w-auto">
                        <div className="flex max-w-[320px] flex-col items-start gap-2 lg:items-end">
                            <Button
                                variant="secondary"
                                disabled={signingOut || guardedSignOut.checking}
                                onClick={() => void guardedSignOut.requestSignOut()}
                            >
                                {guardedSignOut.checking ? 'Saving changes…' : signingOut ? 'Signing out…' : 'Sign out'}
                            </Button>
                            <p className={`${ACCOUNT_NOTE} lg:text-right`}>
                                Signing out removes your cached plan, downloaded scores and the offline copy of your
                                marks from this device. Everything stays in your account; changes not yet saved to it
                                are uploaded first.
                            </p>
                        </div>
                    </div>
                }
            />
            {signOutError ? <ErrorText className="-mt-4 mb-4">{signOutError}</ErrorText> : null}
            {guardedSignOut.dialog}
            <div>
                {checkout === 'success' ? (
                    <p
                        role="status"
                        className="mb-4 rounded-xl border border-emerald-300/70 bg-emerald-50/70 px-4 py-3 text-sm text-emerald-900"
                    >
                        Thanks — your subscription is active. It can take a moment to appear here.
                    </p>
                ) : null}
                {checkout === 'cancelled' ? (
                    <p role="status" className="mb-4 text-sm text-ink-muted">
                        Checkout cancelled — nothing was charged.
                    </p>
                ) : null}

                <AccountSection title="Profile">
                    <div className="flex items-center gap-4">
                        <span
                            aria-hidden="true"
                            className="grid size-[60px] shrink-0 place-items-center rounded-full bg-[#dc2626] text-[21px] font-semibold text-white shadow-[0_0_0_2px_var(--color-paper)]"
                        >
                            {initialsOf(label)}
                        </span>
                        <div className="min-w-0">
                            <p className="display-opsz font-display text-2xl font-semibold [overflow-wrap:anywhere] text-ink">
                                {label}
                            </p>
                            {email && email !== label ? (
                                <p className="mt-1 text-sm [overflow-wrap:anywhere] text-ink-muted">
                                    {email}
                                    {joined ? ` · Member since ${joined}` : null}
                                </p>
                            ) : joined ? (
                                <p className="mt-1 text-sm text-ink-muted">Member since {joined}</p>
                            ) : null}
                        </div>
                    </div>
                    <p className={`${ACCOUNT_NOTE} mt-3`}>
                        Your sign-in address can’t be changed here — write to us and we’ll move it for you.
                    </p>

                    <form className="mt-5" onSubmit={(event) => void saveName(event)}>
                        <div className="flex flex-wrap items-end gap-3">
                            <div className="max-w-[360px] min-w-0 flex-[1_1_260px]">
                                <TextField
                                    id="account-display-name"
                                    label="Display name"
                                    value={nameValue}
                                    autoComplete="name"
                                    maxLength={80}
                                    placeholder={email.split('@')[0] || 'Your name'}
                                    onChange={(event) => setNameDraft(event.target.value)}
                                />
                            </div>
                            <Button
                                type="submit"
                                variant="secondary"
                                className="min-h-12"
                                disabled={!nameDirty || nameBusy}
                            >
                                <SwapLabel
                                    labels={{ idle: 'Save name', busy: 'Saving…' }}
                                    active={nameBusy ? 'busy' : 'idle'}
                                />
                            </Button>
                        </div>
                        <p className={`${ACCOUNT_NOTE} mt-2`}>
                            Shown on shared scores and in a student’s session, in place of your email address.
                        </p>
                        {nameSaved ? (
                            <p role="status" className={`${CONFIRMATION} mt-2`}>
                                Name saved.
                            </p>
                        ) : null}
                        {nameError ? <ErrorText className="mt-2">{nameError}</ErrorText> : null}
                    </form>

                    {signInMethod.kind === 'oauth' ? (
                        <div className="mt-[26px] border-t border-hairline pt-[22px]">
                            <h3 className={ACCOUNT_SUB_HEADING}>Password</h3>
                            <p className={`${ACCOUNT_NOTE} mt-1`}>
                                You sign in with {providerLabelOf(signInMethod.providers)}, so this account has no
                                Cleffy password.
                            </p>
                        </div>
                    ) : (
                        <form
                            className="mt-[26px] border-t border-hairline pt-[22px]"
                            onSubmit={(event) => void changePassword(event)}
                        >
                            <h3 className={ACCOUNT_SUB_HEADING}>Change password</h3>
                            <p className={`${ACCOUNT_NOTE} mt-1`}>{PASSWORD_HINT} You stay signed in on this device.</p>
                            <div className="mt-3.5 flex flex-wrap items-end gap-3">
                                <div className="min-w-0 flex-[1_1_200px]">
                                    <TextField
                                        id="account-new-password"
                                        label="New password"
                                        type="password"
                                        autoComplete="new-password"
                                        value={password}
                                        onChange={(event) => setPassword(event.target.value)}
                                    />
                                </div>
                                <div className="min-w-0 flex-[1_1_200px]">
                                    <TextField
                                        id="account-confirm-password"
                                        label="Confirm new password"
                                        type="password"
                                        autoComplete="new-password"
                                        value={confirmPassword}
                                        onChange={(event) => setConfirmPassword(event.target.value)}
                                    />
                                </div>
                                <Button type="submit" variant="secondary" className="min-h-12" disabled={passwordBusy}>
                                    <SwapLabel
                                        labels={{ idle: 'Change password', busy: 'Changing…' }}
                                        active={passwordBusy ? 'busy' : 'idle'}
                                    />
                                </Button>
                            </div>
                            {passwordSaved ? (
                                <p role="status" className={`${CONFIRMATION} mt-2`}>
                                    Password changed.
                                </p>
                            ) : null}
                            {passwordError ? <ErrorText className="mt-2">{passwordError}</ErrorText> : null}
                        </form>
                    )}
                </AccountSection>

                <AccountSection title="Plan & billing">
                    {period?.kind === 'grant' ? (
                        <GrantPlanCard
                            plan={PLAN_LABELS[tier]}
                            endsAt={period.endsAt}
                            onKeep={() => setPricingOpen(true)}
                        />
                    ) : (
                        <div className="flex flex-wrap items-center justify-between gap-4">
                            <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                                    <p className="display-opsz font-display text-[30px] leading-tight font-semibold text-ink">
                                        {PLAN_LABELS[tier]}
                                    </p>
                                    {period?.kind === 'trial' ? (
                                        <Badge className="bg-rose-100! text-rose-800!">
                                            {formatTrialDaysLeft(trialDaysLeft(period.endsAt))}
                                        </Badge>
                                    ) : (
                                        <Badge tone="accent">Current plan</Badge>
                                    )}
                                    {entitlements?.seat_read_only ? (
                                        <span className="text-sm text-due">read-only academy seat</span>
                                    ) : entitlements?.source === 'studio_member' ? (
                                        <span className="text-sm text-ink-muted">through your academy</span>
                                    ) : null}
                                </div>
                                {period?.kind === 'renews' ? (
                                    <p className="mt-1.5 text-[15px] text-ink-muted">
                                        Renews {formatPlanDate(period.endsAt)}
                                    </p>
                                ) : period?.kind === 'trial' ? (
                                    <p className="mt-1.5 text-[15px] text-ink-muted">
                                        {period.cancelling ? (
                                            `Your trial ends on ${formatShortPlanDate(period.endsAt)}. You won’t be charged, and your account moves to Free that day.`
                                        ) : (
                                            <ActiveTrialNotice key={userId} userId={userId} endsAt={period.endsAt} />
                                        )}
                                    </p>
                                ) : period?.kind === 'deferred' ? (
                                    <p className="mt-1.5 text-[15px] text-ink-muted">
                                        {period.confirmed
                                            ? `Your first payment is due on ${formatPlanDate(period.endsAt)}.`
                                            : `Your next payment is due on ${formatPlanDate(period.endsAt)}. We couldn’t confirm whether this period is a free trial, so Manage subscription has the details.`}
                                    </p>
                                ) : period?.kind === 'ends' ? (
                                    <p className="mt-1.5 text-[15px] text-due">
                                        {period.viaAcademy
                                            ? `Your academy’s plan ends ${formatPlanDate(period.endsAt)} — ask its owner if you need it longer.`
                                            : `Ends ${formatPlanDate(period.endsAt)} — your plan won’t renew. Resume it any time before then.`}
                                    </p>
                                ) : null}
                                {grant?.state === 'waiting' ? (
                                    <p className="mt-1.5 text-[15px] text-ink-muted">
                                        Free {PLAN_LABELS[grant.tier]} time from Max starts on{' '}
                                        {formatPlanDate(grant.starts_at)}, when this plan ends.
                                    </p>
                                ) : null}
                            </div>

                            <div className="flex flex-wrap gap-2.5">
                                {tier === 'free' ? (
                                    <Button onClick={() => setPricingOpen(true)}>Upgrade</Button>
                                ) : (
                                    <Button variant="secondary" onClick={() => setPricingOpen(true)}>
                                        Change plan
                                    </Button>
                                )}
                                {entitlements?.source !== 'studio_member' && entitlements?.source !== 'grant' ? (
                                    <Button variant="secondary" disabled={portalBusy} onClick={() => void openPortal()}>
                                        {portalBusy ? 'Opening…' : portalLabel}
                                    </Button>
                                ) : null}
                                {period?.kind === 'trial' && !period.cancelling ? (
                                    <Link to="/cancel" className={buttonClassName('secondary')}>
                                        Cancel trial
                                    </Link>
                                ) : null}
                            </div>
                        </div>
                    )}

                    {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

                    <div className="mt-[22px]">
                        <h3 className="text-xs font-semibold tracking-[0.08em] text-ink-muted uppercase">
                            Usage this month
                        </h3>
                        <ul className="mt-2.5 border-b border-hairline">
                            {meteredRows().map(({ metric, label: metricLabel }) => {
                                const limit = entitlements?.limits[metric] ?? 0;
                                const used = usage[metric] ?? 0;
                                // A bar for an unlimited allowance can only lie: full says
                                // "spent", empty says "none used". The word is the truth.
                                const unlimited = limit < 0;
                                return (
                                    <li key={metric} className={USAGE_ROW}>
                                        <div className="flex items-baseline justify-between gap-4">
                                            <span>{metricLabel}</span>
                                            <span className="text-right text-ink-muted tabular-nums">
                                                {unlimited ? 'unlimited' : `${used} of ${limit} used this month`}
                                            </span>
                                        </div>
                                        {unlimited ? null : (
                                            <ProgressBar
                                                className="account-meter mt-2"
                                                value={meterPercent(used, limit)}
                                                label={`${metricLabel} used this month`}
                                            />
                                        )}
                                    </li>
                                );
                            })}
                            <li className={`${USAGE_ROW} flex items-baseline justify-between gap-4`}>
                                <span>Active cloud scores</span>
                                <span className="text-right text-ink-muted tabular-nums">
                                    {describeStock(entitlements?.limits.cloud_scores ?? 0)}
                                </span>
                            </li>
                            <li className={`${USAGE_ROW} flex items-baseline justify-between gap-4`}>
                                <span>Student seats</span>
                                <span className="text-right text-ink-muted tabular-nums">
                                    {describeStock(entitlements?.limits.students ?? 0)}
                                </span>
                            </li>
                        </ul>
                        {/*
                  PDF export is deliberately absent: it is metered, and on
                  {TIER_LABELS.free} the very list above this line reads "0 of 1
                  used this month". The unlimited claim belongs to the two tools
                  that really are ungated everywhere.
                */}
                        <p className={`${ACCOUNT_NOTE} mt-2.5`}>
                            {features.fingering
                                ? `Annotation and the fingering optimizer are unlimited on every plan, including ${TIER_LABELS.free}.`
                                : `Annotation is unlimited on every plan, including ${TIER_LABELS.free}.`}
                        </p>
                    </div>
                </AccountSection>

                <StudioSeats
                    userId={userId}
                    tier={tier}
                    source={entitlements?.source ?? 'none'}
                    seatReadOnly={entitlements?.seat_read_only === true}
                />

                <AccountSection title="Preferences">
                    <HomeScreenPreferences />

                    <ScoreLayoutPreferences />

                    <div className={ACCOUNT_SUBSECTION}>
                        <h3 className={ACCOUNT_SUB_HEADING}>Offline storage</h3>
                        <p className={`${ACCOUNT_BODY} mt-1`}>
                            {storage === null
                                ? 'Checking what this device has downloaded…'
                                : storage.scoreCount === 0
                                  ? 'No scores are downloaded to this device yet.'
                                  : `${storage.scoreCount} ${storage.scoreCount === 1 ? 'score' : 'scores'} downloaded to this device, using about ${formatMegabytes(storage.bytes)}.`}
                        </p>
                        <p className={`${ACCOUNT_NOTE} mt-1`}>
                            Removing them frees the space and nothing else: your annotations are not affected, and each
                            score downloads again the next time you open it.
                        </p>
                        <div className="mt-3 flex flex-wrap items-center gap-3">
                            <Button
                                variant="secondary"
                                disabled={storage === null || nothingCached || clearBusy}
                                onClick={() => setClearOpen(true)}
                            >
                                <SwapLabel
                                    labels={{ idle: 'Remove downloaded scores', busy: 'Removing…' }}
                                    active={clearBusy ? 'busy' : 'idle'}
                                />
                            </Button>
                            {clearedFlag ? (
                                <p role="status" className={CONFIRMATION}>
                                    Downloaded scores removed.
                                </p>
                            ) : null}
                        </div>
                        {storageError ? <ErrorText className="mt-2">{storageError}</ErrorText> : null}
                    </div>
                </AccountSection>

                <DeleteAccountSection session={session} backFromDeletionReauth={backFromDeletionReauth} />

                <div className="border-t border-hairline pt-8 pb-4">
                    <LegalLinks withContact />
                    {entitlements?.source !== 'grant' ? <CancelSubscriptionLink className="mt-3" /> : null}
                </div>

                {clearOpen ? (
                    <ConfirmDialog
                        title="Remove downloaded scores?"
                        body="This deletes the offline copies stored on this device. Your annotations are not affected, and each score downloads again the next time you open it."
                        confirmLabel="Remove"
                        danger
                        busy={clearBusy}
                        onConfirm={() => void removeDownloads()}
                        onCancel={() => setClearOpen(false)}
                    />
                ) : null}

                {pricingOpen ? (
                    <PricingDialog
                        key={userId}
                        currentTier={tier}
                        subscription={subscription}
                        trialEligible={trialEligibilityOf(entitlementsState)}
                        eligibilityFailed={entitlementsState.eligibilityFailed}
                        onRetryEligibility={refresh}
                        grantEndsAt={period?.kind === 'grant' ? period.endsAt : null}
                        onClose={() => setPricingOpen(false)}
                    />
                ) : null}
            </div>
        </div>
    );
};
