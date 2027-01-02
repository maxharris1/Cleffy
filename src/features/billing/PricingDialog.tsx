import { useState } from 'react';

import { useSession } from '@/features/auth/session';
import { CheckoutError, createCheckoutSession, createPortalSession, redirectTo } from '@/features/billing/billingApi';
import { useBillingCountry } from '@/features/billing/billingRegion';
import { CheckoutReview } from '@/features/billing/CheckoutReview';
import { CountryPicker } from '@/features/billing/CountryPicker';
import { PlanCard } from '@/features/billing/PlanCard';
import { formatPlanDate, type OwnSubscription } from '@/features/billing/planStatus';
import {
    TIER_CARDS,
    foundingPrice,
    isBillingConfigured,
    priceFor,
    trialSummary,
    type BillingInterval,
    type PriceDisplay,
} from '@/features/billing/pricing';
import { trialEligibilityOf, useEntitlements } from '@/features/billing/useEntitlements';
import { AgreementNote } from '@/features/legal/AgreementNote';
import type { PendingPlan } from '@/features/marketing/pendingPlan';
import { scrollBehavior } from '@/lib/motion';
import type { BillingTier, EffectiveTier } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { CloseButton } from '@/ui/CloseButton';
import { Dialog } from '@/ui/Dialog';
import { dialogTitleClassName } from '@/ui/dialogTitle';
import { ErrorText } from '@/ui/ErrorText';
import { Segmented, type SegmentedOption } from '@/ui/Segmented';

import {
    currencyForCountry,
    GRANT_TRIAL_END_MIN_MS,
    isTrialSlot,
    localIsoDate,
    purchaseTermsFor,
    TRIAL_DAYS,
    trialEndsOnFor,
} from '../../../supabase/functions/_shared/billingTerms';

const INTERVAL_OPTIONS = [
    { value: 'monthly', label: 'Monthly' },
    { value: 'annual', label: 'Annual' },
] as const satisfies readonly SegmentedOption<BillingInterval>[];

const scrollToTrial = (button: HTMLButtonElement | null) => {
    button?.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
};

const reviewFor = (price: PriceDisplay | null) => {
    if (!price?.slot || !price.priceId) return null;
    const { slot, priceId } = price;
    return { slot, priceId, trialEndsOn: isTrialSlot(slot) ? trialEndsOnFor() : null };
};

export interface PricingDialogProps {
    onClose: () => void;
    /**
     * The teacher's current tier, so the card they are on is marked. Widened to
     * EffectiveTier only so it accepts whatever get_entitlements() answered —
     * 'student' simply matches no card, which is the right outcome.
     */
    currentTier: EffectiveTier;
    /** Optional line explaining what prompted the upgrade prompt. */
    reason?: string;
    /**
     * The subscription this account already pays for (ownSubscriptionOf), if
     * any. Then every plan change goes through the billing portal, which
     * switches the one subscription: Checkout would start a SECOND one beside
     * it and bill both.
     */
    subscription?: OwnSubscription | null;
    /**
     * get_entitlements().trial_eligible, or null while it is still loading; the
     * server still decides, so a stale true only costs a 409.
     */
    trialEligible?: boolean | null;
    eligibilityFailed?: boolean;
    onRetryEligibility?: () => void;
    focusTeacherTrial?: boolean;
    /**
     * The end of a free-access grant (planPeriodOf's `grant`). While it is at
     * least 48 hours away, every review keeps the plan with the first charge on
     * that day instead of charging today.
     */
    grantEndsAt?: string | null;
    /** Opens straight into the Keep review for this tier, monthly. */
    openKeep?: BillingTier;
    initialPlan?: PendingPlan;
}

/**
 * The upgrade surface: four tier cards in two personas — Personal for a player
 * on their own, Teacher for anyone with students, Academy beneath it for a team
 * of teachers — plus a monthly/annual toggle and the Founding Teacher price
 * when that launch offer is switched on.
 */
export const PricingDialog = ({
    onClose,
    currentTier,
    reason,
    subscription = null,
    trialEligible,
    eligibilityFailed = false,
    onRetryEligibility,
    focusTeacherTrial = false,
    grantEndsAt = null,
    openKeep,
    initialPlan,
}: PricingDialogProps) => {
    const [interval, setInterval] = useState<BillingInterval>(initialPlan ? 'monthly' : 'annual');
    const [busyPrice, setBusyPrice] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [country, setCountry] = useBillingCountry();
    const currency = currencyForCountry(country);
    const [openedAt] = useState(() => Date.now());
    const grantEndMs = grantEndsAt ? Date.parse(grantEndsAt) : Number.NaN;
    const keepChargeOn = grantEndMs - openedAt >= GRANT_TRIAL_END_MIN_MS ? localIsoDate(grantEndMs) : null;
    const [keepInterval, setKeepInterval] = useState<BillingInterval | null>(openKeep ? 'monthly' : null);
    const keepPrice = openKeep && keepInterval ? priceFor(openKeep, keepInterval, currency) : null;
    const [chosen, setChosen] = useState(() =>
        initialPlan && initialPlan !== currentTier && !subscription
            ? reviewFor(priceFor(initialPlan, interval, currency))
            : null,
    );
    /** The plan being reviewed before Checkout; null while the cards are shown. */
    const review =
        chosen ??
        (keepPrice?.slot && keepPrice.priceId
            ? { slot: keepPrice.slot, priceId: keepPrice.priceId, trialEndsOn: null }
            : null);
    const [trialRefused, setTrialRefused] = useState(false);
    /** The trial end the in-flight request was sent with, so the screen cannot change under it. */
    const [sentTrialEndsOn, setSentTrialEndsOn] = useState<string | null | undefined>(undefined);
    const canOfferTrial = !trialRefused && !subscription && keepChargeOn === null;
    const offeredTrialEndsOn = canOfferTrial ? (review?.trialEndsOn ?? null) : null;
    const reviewTrialEndsOn =
        sentTrialEndsOn !== undefined ? sentTrialEndsOn : trialEligible ? offeredTrialEndsOn : null;
    const checkingTrial = sentTrialEndsOn === undefined && offeredTrialEndsOn !== null && trialEligible === null;
    const explainPaid = offeredTrialEndsOn !== null && trialEligible === false && !reviewTrialEndsOn;
    // The portal cannot switch anyone onto the Founding price (DEPLOY.md §1), so
    // for a subscriber it would only be reachable as a second subscription.
    const founding = subscription ? null : foundingPrice(currency);

    /** Choosing a plan opens the review step; only its Continue button reaches Stripe. */
    const reviewPlan = (price: PriceDisplay) => {
        setError(null);
        setChosen(reviewFor(price));
    };

    const startCheckout = async (priceId: string, consentText: string) => {
        setError(null);
        setBusyPrice(priceId);
        setSentTrialEndsOn(reviewTrialEndsOn);
        try {
            const consent = { accepted: true, country, text: consentText } as const;
            const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
            redirectTo(
                await createCheckoutSession(
                    priceId,
                    keepChargeOn
                        ? { ...consent, firstChargeOn: keepChargeOn }
                        : reviewTrialEndsOn
                          ? {
                                ...consent,
                                trial: true,
                                trialEndsOn: reviewTrialEndsOn,
                                ...(timeZone ? { timeZone } : {}),
                            }
                          : consent,
                ),
            );
        } catch (err) {
            if (err instanceof CheckoutError && err.code === 'trial_unavailable') {
                setTrialRefused(true);
            }
            setError(err instanceof Error ? err.message : 'Could not start checkout.');
            setBusyPrice(null);
            setSentTrialEndsOn(undefined);
        }
    };

    /** Switching or resuming an existing subscription happens on Stripe's portal. */
    const openPortal = async (busyKey: string) => {
        setError(null);
        setBusyPrice(busyKey);
        try {
            redirectTo(await createPortalSession());
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not open the billing portal.');
            setBusyPrice(null);
        }
    };

    if (!isBillingConfigured()) {
        return (
            <Dialog label="Plans" onClose={onClose} sheet>
                <p className="text-sm text-ink-muted">
                    Billing is not configured for this deployment yet. See SETUP_SUPABASE.md.
                </p>
            </Dialog>
        );
    }

    if (review && !subscription) {
        const backToPlans = () => {
            setError(null);
            setChosen(null);
            setKeepInterval(null);
        };
        if (checkingTrial) {
            return (
                <Dialog key="eligibility" label="Plans" onClose={onClose} sheet>
                    <h3 className={dialogTitleClassName}>Teacher free trial</h3>
                    {eligibilityFailed ? (
                        <>
                            <p role="alert" className="mt-3 text-sm text-danger">
                                We couldn’t check whether you qualify for a free trial. Nothing was charged.
                            </p>
                            <Button className="mt-3" onClick={onRetryEligibility}>
                                Try again
                            </Button>
                        </>
                    ) : (
                        <p role="status" className="mt-3 text-sm text-ink-soft">
                            Checking for a free trial…
                        </p>
                    )}
                    <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button variant="ghost" onClick={backToPlans}>
                            Back to plans
                        </Button>
                        <Button disabled>Continue to payment</Button>
                    </div>
                </Dialog>
            );
        }
        return (
            // Keyed apart from the cards' dialog so it mounts fresh at the top:
            // reusing that instance kept the list's scroll position and opened
            // the review with the price line scrolled out of view.
            <Dialog key="review" label="Plans" onClose={onClose} sheet>
                {explainPaid && (
                    <p role="status" className="mb-4 text-sm text-ink-soft">
                        This account isn’t eligible for a free trial. If you choose Teacher, you’ll pay today. You can
                        also go back to plans.
                    </p>
                )}
                <CheckoutReview
                    key={reviewTrialEndsOn ?? 'paid'}
                    slot={review.slot}
                    trialEndsOn={reviewTrialEndsOn}
                    keep={
                        keepChargeOn
                            ? {
                                  chargeOn: keepChargeOn,
                                  onIntervalChange:
                                      chosen === null && keepInterval
                                          ? (next) => setKeepInterval(next === 'month' ? 'monthly' : 'annual')
                                          : undefined,
                              }
                            : null
                    }
                    country={country}
                    onCountryChange={setCountry}
                    busy={busyPrice !== null}
                    error={error}
                    onBack={backToPlans}
                    onConfirm={(consentText) => void startCheckout(review.priceId, consentText)}
                />
            </Dialog>
        );
    }

    return (
        <Dialog key="plans" label="Plans" onClose={onClose} sheet size="wide" withHeader={false}>
            <div className="relative w-full">
                <div className="sticky -top-7 z-10 -mx-7 -mt-7 flex justify-end bg-paper px-4 pt-5 pb-1 sm:-top-3 sm:-mt-3 sm:-mr-3 sm:mb-3 sm:ml-0 sm:h-0 sm:items-start sm:bg-transparent sm:p-0">
                    <span className="rounded-xl bg-paper">
                        <CloseButton onClick={onClose} className="size-11 rounded-xl text-ink-muted hover:bg-ink/5" />
                    </span>
                </div>

                <h2 className="font-display text-[34px] leading-[1.05] font-semibold tracking-[-0.02em] text-balance text-ink sm:pr-12 sm:text-[48px] sm:leading-[1.02]">
                    Free to start. <em>Students never pay.</em>
                </h2>
                <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
                    <div className="min-w-0 flex-1 basis-[420px]">
                        {reason ? <p className="mt-3 text-sm text-ink-muted">{reason}</p> : null}
                        <p className="mt-3 max-w-[560px] text-base text-ink-muted">
                            Personal is the practice tool. Teacher adds your students. Academy covers a team of
                            teachers.
                        </p>
                        {subscription ? (
                            <p className="mt-3 text-sm text-ink-muted">
                                You already have a subscription, so switching plans happens in the billing portal — the
                                plan you have changes there, and you are never billed for two.
                            </p>
                        ) : null}
                    </div>
                    <div className="flex w-full flex-col items-start gap-3 sm:w-auto sm:items-end">
                        <CountryPicker className="w-full sm:w-auto" value={country} onChange={setCountry} />
                        <Segmented
                            label="Billing interval"
                            size="md"
                            value={interval}
                            options={INTERVAL_OPTIONS}
                            onChange={setInterval}
                        />
                    </div>
                </div>

                <div className="mt-7 flex flex-wrap items-stretch gap-3.5">
                    {TIER_CARDS.map((card) => {
                        const price = priceFor(card.tier, interval, currency);
                        const isCurrent = card.tier === currentTier;
                        const selectable = price?.priceId && !isCurrent;
                        const trial =
                            selectable && canOfferTrial && trialEligible && price.slot && isTrialSlot(price.slot)
                                ? purchaseTermsFor(price.slot, currency)
                                : null;
                        return (
                            <PlanCard
                                key={card.tier}
                                name={card.name}
                                badge={
                                    trial && (
                                        <Badge tone="ok" className="ml-2 align-middle">
                                            {TRIAL_DAYS} days free
                                        </Badge>
                                    )
                                }
                                price={price}
                                description={card.tagline}
                                note={price?.note}
                                status={
                                    isCurrent && subscription?.cancelling
                                        ? subscription.endsAt
                                            ? `Ends ${formatPlanDate(subscription.endsAt)} — it won’t renew.`
                                            : 'Cancelled — it won’t renew.'
                                        : undefined
                                }
                                features={card.features}
                                current={isCurrent}
                                action={
                                    isCurrent && subscription?.cancelling ? (
                                        <Button
                                            variant="inkPrimary"
                                            className="mt-2 w-full"
                                            disabled={busyPrice !== null}
                                            onClick={() => void openPortal(`resume:${card.tier}`)}
                                        >
                                            {busyPrice === `resume:${card.tier}`
                                                ? 'Opening billing portal…'
                                                : 'Resume subscription'}
                                        </Button>
                                    ) : selectable && subscription ? (
                                        // Free has no price, so no card ever offers a
                                        // portal "switch" down to it: cancelling is.
                                        <Button
                                            variant="secondary"
                                            className="w-full"
                                            disabled={busyPrice !== null}
                                            onClick={() => void openPortal(`switch:${card.tier}`)}
                                        >
                                            {busyPrice === `switch:${card.tier}`
                                                ? 'Opening billing portal…'
                                                : `Switch to ${card.name}`}
                                        </Button>
                                    ) : selectable ? (
                                        <>
                                            <Button
                                                ref={trial && focusTeacherTrial ? scrollToTrial : undefined}
                                                variant="secondary"
                                                className="w-full"
                                                disabled={busyPrice !== null}
                                                onClick={() => reviewPlan(price)}
                                            >
                                                {trial ? `Start ${TRIAL_DAYS}-day free trial` : `Choose ${card.name}`}
                                            </Button>
                                            {trial && (
                                                <p className="mt-2 text-xs text-ink-muted">{trialSummary(trial)}</p>
                                            )}
                                        </>
                                    ) : null
                                }
                            />
                        );
                    })}

                    {founding?.priceId ? (
                        <PlanCard
                            name="Founding Teacher"
                            badge={
                                <Badge tone="warn" className="ml-2 align-middle">
                                    Limited
                                </Badge>
                            }
                            price={founding}
                            description={founding.note}
                            action={
                                <Button
                                    variant="secondary"
                                    className="w-full"
                                    disabled={busyPrice !== null}
                                    onClick={() => reviewPlan(founding)}
                                >
                                    Become a Founding Teacher
                                </Button>
                            }
                        />
                    ) : null}
                </div>

                {error ? <ErrorText className="mt-4">{error}</ErrorText> : null}

                <p className="mt-6 text-sm text-ink-muted">
                    Plans renew automatically until you cancel, which you can do at any time from your Account page or
                    at cleffy.io/cancel. Full refund within 14 days of your first charge.
                </p>
                <AgreementNote action="subscribing" className="mt-1" />

                <p className="mt-3 text-sm text-ink-muted">
                    Students never pay and never need an account — share links keep working on every plan.
                </p>
            </div>
        </Dialog>
    );
};

/** For callers without entitlements in hand: reads them only while the dialog is mounted. */
export const SignedInPricingDialog = (
    props: Omit<PricingDialogProps, 'trialEligible' | 'eligibilityFailed' | 'onRetryEligibility'>,
) => {
    const { session } = useSession();
    const state = useEntitlements(session?.user.id ?? null);
    return (
        <PricingDialog
            key={session?.user.id}
            {...props}
            trialEligible={trialEligibilityOf(state)}
            eligibilityFailed={state.eligibilityFailed}
            onRetryEligibility={state.refresh}
        />
    );
};
