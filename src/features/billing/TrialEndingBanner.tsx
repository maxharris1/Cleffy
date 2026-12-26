import { useEffect, useState } from 'react';
import { Link } from 'react-router';

import {
    agreedTrialCharge,
    formatShortPlanDate,
    isTrialEndingSoon,
    planPeriodOf,
    readTrialBannerDismissed,
    TRIAL_ENDING_SOON_MS,
    trialBannerStorageKey,
    writeTrialBannerDismissed,
} from '@/features/billing/planStatus';
import type { Entitlements } from '@/types/database';
import { Button } from '@/ui/Button';

/** Dismissals storage refused, kept for the rest of this page load. */
const dismissedInMemory = new Set<string>();

/** setTimeout's ceiling; a longer wait just schedules another check. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A 14-day Teacher trial: one the server marks as recorded in billing_trials.
 * A first charge deferred to a grant's end is also `trialing`, and servers
 * before trial_recorded, and payloads cached from them, gave it a trial_end.
 */
const teacherTrialEnd = (entitlements: Entitlements | null | undefined): string | null => {
    if (entitlements?.tier !== 'teacher' || entitlements.trial_recorded !== true || !entitlements.trial_end) {
        return null;
    }
    const period = planPeriodOf(entitlements);
    return period?.kind === 'trial' && !period.cancelling ? period.endsAt : null;
};

/** Rerenders when the banner's window opens and when the trial ends. */
const useWindowEdges = (endsAt: string | null): void => {
    const [tick, setTick] = useState(0);
    useEffect(() => {
        if (!endsAt) {
            return;
        }
        const endMs = Date.parse(endsAt);
        const now = Date.now();
        const next = [endMs - TRIAL_ENDING_SOON_MS, endMs].find((edge) => edge > now);
        if (next === undefined) {
            return;
        }
        const timer = setTimeout(() => setTick((tick) => tick + 1), Math.min(next - now + 1, MAX_TIMER_MS));
        return () => clearTimeout(timer);
    }, [endsAt, tick]);
};

/** Library nudge for the last 3 days of a Teacher trial that will convert; dismissed once per trial end. */
export const TrialEndingBanner = ({
    userId,
    entitlements,
}: {
    userId: string;
    entitlements: Entitlements | null | undefined;
}) => {
    const trialEnd = teacherTrialEnd(entitlements);
    useWindowEdges(trialEnd);
    const endsAt = trialEnd && isTrialEndingSoon(planPeriodOf(entitlements)) ? trialEnd : null;
    const key = endsAt ? trialBannerStorageKey(userId, endsAt) : null;
    const [dismissedKey, setDismissedKey] = useState<string | null>(null);

    if (
        endsAt === null ||
        key === null ||
        dismissedKey === key ||
        dismissedInMemory.has(key) ||
        readTrialBannerDismissed(userId, endsAt)
    ) {
        return null;
    }

    const dismiss = () => {
        if (!writeTrialBannerDismissed(userId, endsAt)) {
            dismissedInMemory.add(key);
        }
        setDismissedKey(key);
    };

    const charge = agreedTrialCharge(entitlements?.quote);

    return (
        <div role="status" className="mb-5 rounded-xl border border-stone-200 bg-white/70 px-4 py-3">
            <p className="text-sm text-stone-800">
                Your Teacher trial ends {formatShortPlanDate(endsAt)}.{' '}
                {charge
                    ? `Keep it and you’ll pay ${charge} then, or cancel from `
                    : 'We couldn’t confirm the amount you agreed to, so check Account before then, or cancel from '}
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
