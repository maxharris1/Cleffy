import { useEffect, useState } from 'react';
import { Link } from 'react-router';

import { initialBillingCountry } from '@/features/billing/billingRegion';
import {
    formatShortPlanDate,
    isTrialEndingSoon,
    loadTrialPriceId,
    planPeriodOf,
    readTrialBannerDismissed,
    trialBannerStorageKey,
    writeTrialBannerDismissed,
} from '@/features/billing/planStatus';
import { type BillingInterval, billingIntervalForPriceId, formatTrialBannerPrice } from '@/features/billing/pricing';
import type { Entitlements } from '@/types/database';
import { Button } from '@/ui/Button';

import { currencyForCountry } from '../../../supabase/functions/_shared/billingTerms';

/** Library nudge for the last 3 days of a Teacher trial that will convert; dismissed once per trial end. */
export const TrialEndingBanner = ({
    userId,
    entitlements,
}: {
    userId: string;
    entitlements: Entitlements | null | undefined;
}) => {
    const period = planPeriodOf(entitlements);
    const endsAt = period?.kind === 'trial' && isTrialEndingSoon(period) ? period.endsAt : null;
    const key = endsAt ? trialBannerStorageKey(userId, endsAt) : null;
    const [dismissedKey, setDismissedKey] = useState<string | null>(null);
    const [interval, setBillingInterval] = useState<BillingInterval | null>(null);

    const visible = endsAt !== null && dismissedKey !== key && !readTrialBannerDismissed(userId, endsAt);

    useEffect(() => {
        if (!visible) {
            return;
        }
        void loadTrialPriceId(userId).then((priceId) => setBillingInterval(billingIntervalForPriceId(priceId)));
    }, [visible, userId]);

    if (!visible) {
        return null;
    }

    const price = interval
        ? formatTrialBannerPrice(interval, currencyForCountry(initialBillingCountry()))
        : 'your plan price';

    const dismiss = () => {
        writeTrialBannerDismissed(userId, endsAt);
        setDismissedKey(key);
    };

    return (
        <div role="status" className="mb-5 rounded-xl border border-stone-200 bg-white/70 px-4 py-3">
            <p className="text-sm text-stone-800">
                Your Teacher trial ends {formatShortPlanDate(endsAt)}. Keep it and you’ll pay {price} then, or cancel
                from{' '}
                <Link to="/account" className="underline">
                    Account
                </Link>
                .
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={dismiss}>
                    Dismiss
                </Button>
            </div>
        </div>
    );
};
