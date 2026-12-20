import { stripeMode } from '@/features/billing/pricing';
import type { EntitlementQuote, Entitlements } from '@/types/database';

import { formatMoney } from '../../../supabase/functions/_shared/billingTerms';

/**
 * What the current period's end date means for this plan: a renewal, or the
 * last day of it. Read from get_entitlements(), which carries Stripe's
 * cancel_at_period_end since 20261009120101 -- an older server, or entitlements
 * cached from one, lack the flag and read as renewing, as they always did.
 */
export type PlanPeriod =
    | { kind: 'grant'; endsAt: string }
    | { kind: 'trial'; endsAt: string; cancelling: boolean }
    | { kind: 'renews'; endsAt: string }
    /**
     * A first charge deferred to `endsAt` (Stripe `trialing` with no recorded
     * trial). `confirmed` is false when the payload predates trial_recorded, so
     * it may equally be a trial.
     */
    | { kind: 'deferred'; endsAt: string; confirmed: boolean }
    /** Cancelled at period end: the plan stops on `endsAt` unless resumed. */
    | { kind: 'ends'; endsAt: string; viaAcademy: boolean };

export const planPeriodOf = (entitlements: Entitlements | null | undefined): PlanPeriod | null => {
    if (!entitlements || entitlements.tier === 'free' || entitlements.tier === 'student') {
        return null;
    }
    if (
        entitlements.source === 'subscription' &&
        entitlements.status === 'trialing' &&
        entitlements.trial_recorded === true
    ) {
        const endsAt = entitlements.trial_end || entitlements.current_period_end;
        if (!endsAt) {
            return null;
        }
        return {
            kind: 'trial',
            endsAt,
            cancelling: entitlements.cancel_at_period_end === true,
        };
    }
    if (!entitlements.current_period_end) {
        return null;
    }
    if (entitlements.source === 'grant') {
        return { kind: 'grant', endsAt: entitlements.current_period_end };
    }
    if (entitlements.cancel_at_period_end === true) {
        return {
            kind: 'ends',
            endsAt: entitlements.current_period_end,
            viaAcademy: entitlements.source === 'studio_member',
        };
    }
    if (entitlements.source === 'subscription' && entitlements.status === 'trialing') {
        return {
            kind: 'deferred',
            endsAt: entitlements.current_period_end,
            confirmed: entitlements.trial_recorded === false,
        };
    }
    return { kind: 'renews', endsAt: entitlements.current_period_end };
};

/**
 * The subscription this account pays for itself, if any -- the one the billing
 * portal manages. An Academy seat is the owner's subscription, not theirs.
 */
export interface OwnSubscription {
    /** current_period_end, when the server knows it. */
    endsAt: string | null;
    /** Cancelled at period end; resuming it is done in the billing portal. */
    cancelling: boolean;
}

export const ownSubscriptionOf = (entitlements: Entitlements | null | undefined): OwnSubscription | null => {
    if (!entitlements || entitlements.source !== 'subscription') {
        return null;
    }
    if (entitlements.tier === 'free' || entitlements.tier === 'student') {
        return null;
    }
    return { endsAt: entitlements.current_period_end, cancelling: entitlements.cancel_at_period_end === true };
};

/** A period end as the date the teacher reads; local time, the browser's format. */
export const formatPlanDate = (iso: string): string => new Date(iso).toLocaleDateString();

export const formatShortPlanDate = (iso: string): string =>
    new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export const grantDaysLeft = (endsAt: string, nowMs = Date.now()): number =>
    Math.max(0, Math.ceil((Date.parse(endsAt) - nowMs) / 86_400_000));

const TRIAL_ENDING_SOON_DAYS = 3;
export const TRIAL_ENDING_SOON_MS = TRIAL_ENDING_SOON_DAYS * 86_400_000;

export const trialDaysLeft = (endsAt: string, nowMs = Date.now()): number => {
    const endMs = Date.parse(endsAt);
    if (!Number.isFinite(endMs)) {
        return 0;
    }
    return Math.max(0, Math.ceil((endMs - nowMs) / 86_400_000));
};

export const formatTrialDaysLeft = (days: number): string => {
    const n = Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0;
    return `Trial · ${n} ${n === 1 ? 'day' : 'days'} left`;
};

export const isTrialEndingSoon = (period: PlanPeriod | null | undefined, nowMs = Date.now()): boolean => {
    if (period?.kind !== 'trial' || period.cancelling) {
        return false;
    }
    const days = trialDaysLeft(period.endsAt, nowMs);
    return days >= 1 && days <= TRIAL_ENDING_SOON_DAYS;
};

export const trialBannerStorageKey = (userId: string, endsAt: string): string =>
    `cleffy:trial-banner:${userId}:${endsAt}`;

export const readTrialBannerDismissed = (userId: string, endsAt: string): boolean => {
    try {
        return localStorage.getItem(trialBannerStorageKey(userId, endsAt)) === '1';
    } catch {
        return false;
    }
};

/** False when storage refused the write. */
export const writeTrialBannerDismissed = (userId: string, endsAt: string): boolean => {
    try {
        localStorage.setItem(trialBannerStorageKey(userId, endsAt), '1');
        return true;
    } catch {
        return false;
    }
};

export const agreedTrialCharge = (quote: EntitlementQuote | undefined): string | null => {
    if (!quote?.known) {
        return null;
    }
    return `${formatMoney(quote.amount_minor, quote.currency)} a ${quote.interval} ${quote.tax_inclusive ? '(VAT included)' : '+ tax'}`;
};

export const loadTrialPriceId = async (userId: string): Promise<string | null> => {
    try {
        const supabase = await import('@/lib/supabase');
        if (
            typeof supabase.isSupabaseConfigured !== 'function' ||
            !supabase.isSupabaseConfigured() ||
            typeof supabase.getSupabase !== 'function'
        ) {
            return null;
        }
        const { data, error } = await supabase
            .getSupabase()
            .from('subscriptions')
            .select('price_id')
            .eq('user_id', userId)
            .eq('status', 'trialing')
            .eq('mode', stripeMode())
            .order('updated_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (error) {
            return null;
        }
        return data?.price_id ?? null;
    } catch {
        return null;
    }
};
