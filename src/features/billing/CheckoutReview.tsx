import { useId, useState } from 'react';

import { CountryPicker } from '@/features/billing/CountryPicker';
import { Button } from '@/ui/Button';
import { linkClassName } from '@/ui/classNames';
import { dialogTitleClassName } from '@/ui/dialogTitle';
import { ErrorText } from '@/ui/ErrorText';
import { Segmented, type SegmentedOption } from '@/ui/Segmented';

import {
    autoRenewalConsentText,
    BILLING_PATHS,
    currencyForCountry,
    formatChargeDate,
    formatMoney,
    formatTrialDate,
    grantConsentText,
    preCheckoutFacts,
    purchaseTermsFor,
    TRADER,
    traderAddress,
    trialConsentText,
    trialPreCheckoutFacts,
    WITHDRAWAL_SUMMARY,
    type PlanSlot,
    type RenewalInterval,
} from '../../../supabase/functions/_shared/billingTerms';

const KEEP_INTERVALS = [
    { value: 'month', label: 'Monthly' },
    { value: 'year', label: 'Yearly' },
] as const satisfies readonly SegmentedOption<RenewalInterval>[];

/** A free-access holder keeping their plan: nothing today, the first charge on `chargeOn` (YYYY-MM-DD). */
export interface KeepPlan {
    chargeOn: string;
    /** Offers the Monthly / Yearly choice when set. */
    onIntervalChange?: (interval: RenewalInterval) => void;
}

export interface CheckoutReviewProps {
    slot: PlanSlot;
    country: string;
    onCountryChange: (country: string) => void;
    trialEndsOn?: string | null;
    keep?: KeepPlan | null;
    /** Called with the exact sentence the buyer ticked. */
    onConfirm: (consentText: string) => void;
    onBack: () => void;
    busy: boolean;
    /** Trial eligibility is still loading, so neither set of terms can be sold yet. */
    checkingTrial?: boolean;
    error: string | null;
}

/**
 * The last screen before Stripe: what is being bought, from whom, for how much
 * including tax, how it renews and how to stop it, the 14-day refund and the
 * EU/UK withdrawal right -- and the auto-renewal box, unticked, that the
 * Continue button waits for (launch packet items 13 and 15).
 *
 * The checkbox's label IS the consent: the same sentence stripe-checkout
 * rebuilds and stores, so what the buyer read is what the record says.
 */
export const CheckoutReview = ({
    slot,
    country,
    onCountryChange,
    trialEndsOn = null,
    keep = null,
    onConfirm,
    onBack,
    busy,
    checkingTrial = false,
    error,
}: CheckoutReviewProps) => {
    const [agreedText, setAgreedText] = useState<string | null>(null);
    const consentId = useId();
    const terms = purchaseTermsFor(slot, currencyForCountry(country));
    const trialEnd = keep ? null : trialEndsOn || null;
    const consentText = keep
        ? grantConsentText(terms, keep.chargeOn)
        : trialEnd
          ? trialConsentText(terms, trialEnd)
          : autoRenewalConsentText(terms);
    const facts = trialEnd ? trialPreCheckoutFacts(terms, trialEnd) : preCheckoutFacts(terms);
    const agreed = agreedText === consentText;
    // No wrap: a link split across two lines cannot carry linkClassName's enlarged hit area.
    const link = `${linkClassName} text-xs whitespace-nowrap`;

    return (
        <section aria-labelledby={`${consentId}-title`} className="w-full">
            <h3 id={`${consentId}-title`} className={dialogTitleClassName}>
                {keep
                    ? `Keep ${terms.planName}`
                    : trialEnd
                      ? `Start your ${terms.planName} trial`
                      : `Review your ${terms.planName} subscription`}
            </h3>

            {keep?.onIntervalChange ? (
                <Segmented
                    className="mt-3"
                    label="Billing"
                    value={terms.interval}
                    options={KEEP_INTERVALS}
                    disabled={busy}
                    onChange={(next) => {
                        keep.onIntervalChange?.(next);
                        setAgreedText(null);
                    }}
                />
            ) : null}

            <CountryPicker
                className="mt-3"
                value={country}
                disabled={busy}
                onChange={(next) => {
                    onCountryChange(next);
                    // A new country is a new price: the old tick was not for it.
                    setAgreedText(null);
                }}
            />

            {keep ? (
                <>
                    <dl className="mt-4 flex flex-col gap-1.5 rounded-xl bg-paper px-4 py-3.5 text-sm text-ink">
                        <div className="flex justify-between gap-3">
                            <dt>Today</dt>
                            <dd className="font-semibold">{formatMoney(0, terms.currency)}</dd>
                        </div>
                        <div className="flex justify-between gap-3">
                            <dt>
                                {formatChargeDate(keep.chargeOn)}, then{' '}
                                {terms.interval === 'month' ? 'monthly' : 'yearly'}
                            </dt>
                            <dd className="font-semibold">{terms.price}</dd>
                        </div>
                    </dl>
                    <p className="mt-3 text-[13px] leading-relaxed text-ink-soft">
                        Your free time runs to the end. No extra 14-day trial, since you&apos;ve had the free months.
                        Cancel any time before {formatTrialDate(keep.chargeOn)} and nothing is charged.
                    </p>
                </>
            ) : (
                <ul className="mt-4 flex list-disc flex-col gap-1.5 pl-5 text-sm text-ink-soft">
                    {facts.map((fact) => (
                        <li key={fact}>{fact}</li>
                    ))}
                </ul>
            )}

            <p className="mt-3 text-xs leading-relaxed text-ink-muted">{WITHDRAWAL_SUMMARY}</p>

            <p className="mt-3 text-xs leading-relaxed text-ink-muted">
                Sold by {TRADER.name}, {traderAddress()} ·{' '}
                <a href={`mailto:${TRADER.supportEmail}`} className={link}>
                    {TRADER.supportEmail}
                </a>
                . Read the{' '}
                <a href={BILLING_PATHS.terms} target="_blank" rel="noopener noreferrer" className={link}>
                    Terms of Service
                </a>{' '}
                and{' '}
                <a href={BILLING_PATHS.refunds} target="_blank" rel="noopener noreferrer" className={link}>
                    Refund Policy
                </a>
                .
            </p>

            <label
                htmlFor={consentId}
                className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border-[1.5px] border-field-line bg-white p-3 text-sm text-ink"
            >
                <input
                    id={consentId}
                    type="checkbox"
                    checked={agreed}
                    onChange={(event) => setAgreedText(event.target.checked ? consentText : null)}
                    className="mt-0.5 size-4 shrink-0 accent-accent"
                />
                <span>{consentText}</span>
            </label>

            {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

            <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="ghost" size="md" onClick={onBack} disabled={busy}>
                    Back to plans
                </Button>
                <Button size="md" disabled={!agreed || busy || checkingTrial} onClick={() => onConfirm(consentText)}>
                    {busy
                        ? 'Opening secure checkout…'
                        : checkingTrial
                          ? 'Checking for a free trial…'
                          : trialEnd
                            ? 'Continue to card details'
                            : 'Continue to payment'}
                </Button>
            </div>
            <p className="mt-2 text-xs text-ink-muted">
                {trialEnd || keep
                    ? 'Stripe collects your card on the next page. Nothing is charged today.'
                    : 'Payment is taken by Stripe on the next page, which shows the total including any tax before you pay.'}
            </p>
        </section>
    );
};
