import { PAID_VISION_READS } from '@/features/billing/paidAllowances';
import { features } from '@/lib/features';
import type { BillingTier, EffectiveTier } from '@/types/database';

import {
    formatMoney,
    formatTrialDate,
    PLAN_PRICES,
    purchaseTermsFor,
    TAX_INCLUSIVE,
    TRIAL_DAYS,
    trialEndsOnFor,
    trialTaxPhrase,
    type Currency,
    type PlanSlot,
    type PurchaseTerms,
} from '../../../supabase/functions/_shared/billingTerms';

export type { Currency, PlanSlot };

/**
 * Pricing catalogue. Every price id comes from env — nothing is hardcoded, so
 * the Stripe catalogue can be re-created without a code change.
 *
 * Two personas, four tiers: Personal is the practice tool for one player,
 * Teacher is the same app plus a student roster, and Academy is Teacher for a
 * team of up to five instructors.
 *
 * The same bundle serves cleffy.io and dev.cleffy.io, so it ships BOTH price
 * catalogues and picks by hostname — one committed `.env.production` rather than
 * a Vercel-only setting nobody can see from the repo. Price ids are not secrets
 * (see `supabase/functions/_shared/stripeMode.ts`), so publishing both grants
 * nothing. The Edge Functions decide the account for real, from the request
 * Origin; if this ever disagreed the server would re-price into its own mode, so
 * the worst case is a display quirk rather than a charge on the wrong account.
 *
 * Env is read inside functions rather than at module scope so tests can
 * `vi.stubEnv` without having to re-import the module.
 */

export type BillingInterval = 'monthly' | 'annual';

export type StripeMode = 'live' | 'test';

type PriceSuffix =
    | 'PERSONAL_MONTHLY'
    | 'PERSONAL_ANNUAL'
    | 'TEACHER_MONTHLY'
    | 'TEACHER_ANNUAL'
    | 'ACADEMY_MONTHLY'
    | 'ACADEMY_ANNUAL'
    | 'FOUNDING_ANNUAL';

interface PriceVars {
    /** `VITE_STRIPE_PRICE_*`: an explicit price for this build. */
    explicit: string | undefined;
    /** `VITE_STRIPE_LIVE_PRICE_*`, for the production storefront. */
    live: string | undefined;
    /** `VITE_STRIPE_TEST_PRICE_*`, for previews and localhost. */
    test: string | undefined;
}

/**
 * Every price variable, each named outright. Vite inlines an
 * `import.meta.env.VITE_X` read as that one value; a read by computed key made
 * it inline the whole env object — every VITE_ variable the build had —
 * instead. Built per call so tests can `vi.stubEnv`.
 */
const priceVars = (): Record<PriceSuffix, PriceVars> => ({
    PERSONAL_MONTHLY: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_PERSONAL_MONTHLY,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_PERSONAL_MONTHLY,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY,
    },
    PERSONAL_ANNUAL: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_PERSONAL_ANNUAL,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_PERSONAL_ANNUAL,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_PERSONAL_ANNUAL,
    },
    TEACHER_MONTHLY: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_TEACHER_MONTHLY,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_TEACHER_MONTHLY,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY,
    },
    TEACHER_ANNUAL: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_TEACHER_ANNUAL,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_TEACHER_ANNUAL,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL,
    },
    ACADEMY_MONTHLY: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_ACADEMY_MONTHLY,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_ACADEMY_MONTHLY,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_ACADEMY_MONTHLY,
    },
    ACADEMY_ANNUAL: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_ACADEMY_ANNUAL,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_ACADEMY_ANNUAL,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_ACADEMY_ANNUAL,
    },
    FOUNDING_ANNUAL: {
        explicit: import.meta.env.VITE_STRIPE_PRICE_FOUNDING_ANNUAL,
        live: import.meta.env.VITE_STRIPE_LIVE_PRICE_FOUNDING_ANNUAL,
        test: import.meta.env.VITE_STRIPE_TEST_PRICE_FOUNDING_ANNUAL,
    },
});

const nonEmpty = (value: string | undefined): string | null => (value && value.length > 0 ? value : null);

/** Only the production storefront is live; previews and localhost are sandbox. */
const LIVE_HOSTS = ['cleffy.io', 'www.cleffy.io'];

export const stripeMode = (): StripeMode => {
    if (typeof location === 'undefined') {
        return 'test';
    }
    return LIVE_HOSTS.includes(location.hostname.toLowerCase()) ? 'live' : 'test';
};

/**
 * An explicit `VITE_STRIPE_PRICE_*` wins — that is what a local `.env` sets, and
 * what the tests stub. Otherwise the per-mode catalogue decides.
 */
const priceEnv = (suffix: PriceSuffix): string | null => {
    const vars = priceVars()[suffix];
    return nonEmpty(vars.explicit) ?? nonEmpty(stripeMode() === 'live' ? vars.live : vars.test);
};

export const stripePrices = () => ({
    personalMonthly: priceEnv('PERSONAL_MONTHLY'),
    personalAnnual: priceEnv('PERSONAL_ANNUAL'),
    teacherMonthly: priceEnv('TEACHER_MONTHLY'),
    teacherAnnual: priceEnv('TEACHER_ANNUAL'),
    academyMonthly: priceEnv('ACADEMY_MONTHLY'),
    academyAnnual: priceEnv('ACADEMY_ANNUAL'),
    foundingAnnual: priceEnv('FOUNDING_ANNUAL'),
});

/** Checkout cannot run without both individual plans — Academy is the extra, not the offer. */
export const isBillingConfigured = (): boolean => {
    const prices = stripePrices();
    return Boolean(prices.personalMonthly && prices.personalAnnual && prices.teacherMonthly && prices.teacherAnnual);
};

/**
 * Founding Teacher is a launch offer we can switch off. Grandfathering needs no
 * code: existing subscribers simply keep renewing at the price they bought.
 */
export const isFoundingOfferEnabled = (): boolean => {
    const prices = stripePrices();
    return import.meta.env.VITE_STRIPE_FOUNDING_OFFER === 'true' && Boolean(prices.foundingAnnual);
};

export interface TierCard {
    tier: BillingTier;
    name: string;
    tagline: string;
    /** Marketing copy for the tier's ceilings — on Free, the numbers enforced in SQL. */
    features: string[];
}

/** The release flags the cards depend on (src/lib/features.ts). */
export type TierCardFlags = Pick<typeof features, 'playalong' | 'fingering'>;

/**
 * The tier cards for a build. Play-along analyses (omr_runs) and fingering are
 * still metered server-side, but a release that switches them off must not
 * sell them: a line on a card is a promise to a paying customer. The two
 * meters every build uses are named for what actually draws on them —
 * `smart_imports` is spent by an IMSLP import, `vision_reads` by the AI pass of
 * Import marks (and by fingering note reads where that ships).
 */
export const tierCards = (flags: TierCardFlags): TierCard[] => {
    const playalong = flags.playalong;
    const fingering = flags.fingering;
    const aiReads = fingering ? 'AI page reads (Import marks and fingering)' : 'AI page reads for Import marks';
    return [
        {
            tier: 'free',
            name: 'Free',
            tagline: 'A taste of Personal — the whole practice tool for one player, in small amounts.',
            features: [
                '3 active cloud scores',
                ...(playalong ? ['3 play-along analyses a month'] : []),
                '2 imports a month from Find a score',
                `5 ${aiReads} a month`,
                '10 PDF exports a month',
                fingering ? 'Unlimited annotation and fingering tools' : 'Unlimited annotation',
            ],
        },
        {
            tier: 'personal',
            name: 'Personal',
            tagline: 'Your personal practice tool — the whole app for one player, with no student features.',
            features: [
                'Unlimited cloud scores',
                ...(playalong ? ['Unlimited play-along analysis'] : []),
                'Unlimited imports from Find a score',
                // Paid AI reads carry a fair-use ceiling (tier_limits() in SQL),
                // so the card states it rather than promising "unlimited".
                `${PAID_VISION_READS} ${aiReads} a month (fair use)`,
                'Unlimited PDF export',
                'No roster — this plan is just for you',
            ],
        },
        {
            tier: 'teacher',
            name: 'Teacher',
            tagline: 'For a teaching studio: one price, however many students you teach.',
            features: [
                'Unlimited students',
                'Everything in Personal',
                'One roster for everyone you teach',
                'Practice notes on every lesson',
            ],
        },
        {
            tier: 'academy',
            name: 'Academy',
            tagline: 'Teacher for every instructor on your team, up to five seats.',
            features: [
                'Everything in Teacher, for up to 5 teachers',
                'One invoice for the whole academy',
                'Add and remove teacher seats by email',
                'Students always join free',
            ],
        },
    ];
};

/** The cards this build sells. */
export const TIER_CARDS: TierCard[] = tierCards(features);

export interface PriceDisplay {
    priceId: string | null;
    /** Which catalogue slot this is, for the consent wording; null on Free. */
    slot: PlanSlot | null;
    amount: string;
    caption: string;
    note?: string;
}

/** "per month, VAT incl." / "per year + tax" -- every paid price says how tax applies to it. */
const withTax = (caption: string, currency: Currency): string =>
    `${caption}${TAX_INCLUSIVE[currency] ? ', VAT incl.' : ' + tax'}`;

const paid = (
    slot: PlanSlot,
    priceId: string | null,
    currency: Currency,
    caption: string,
    note?: string,
): PriceDisplay => ({
    priceId,
    slot,
    amount: formatMoney(PLAN_PRICES[slot][currency], currency),
    caption: withTax(caption, currency),
    ...(note ? { note } : {}),
});

/**
 * A tier's price in the buyer's currency. The amounts live in billingTerms.ts,
 * which the checkout function also reads, so the card, the consent wording and
 * the charge cannot name three different numbers.
 */
export const priceFor = (
    tier: BillingTier,
    interval: BillingInterval,
    currency: Currency = 'usd',
): PriceDisplay | null => {
    const prices = stripePrices();
    const monthly = interval === 'monthly';
    if (tier === 'free') {
        return { priceId: null, slot: null, amount: 'Free', caption: 'no card required' };
    }
    if (tier === 'personal') {
        return monthly
            ? paid('personalMonthly', prices.personalMonthly, currency, 'per month')
            : paid('personalAnnual', prices.personalAnnual, currency, 'per year', 'Two months free');
    }
    if (tier === 'academy') {
        return monthly
            ? paid('academyMonthly', prices.academyMonthly, currency, 'per month, up to 5 teachers')
            : paid('academyAnnual', prices.academyAnnual, currency, 'per year, up to 5 teachers', 'Two months free');
    }
    return monthly
        ? paid('teacherMonthly', prices.teacherMonthly, currency, 'per month')
        : paid('teacherAnnual', prices.teacherAnnual, currency, 'per year', 'Two months free');
};

export const trialSummary = (terms: PurchaseTerms) => {
    const renewal = `${terms.price} a ${terms.interval} ${trialTaxPhrase(terms)}`;
    return terms.interval === 'month'
        ? `Free until ${formatTrialDate(trialEndsOnFor())}, then ${renewal}. Cancel before then and you pay nothing.`
        : `Free for ${TRIAL_DAYS} days, then ${renewal}.`;
};

/** The Founding Teacher price -- a second annual price on the Teacher product. */
export const foundingPrice = (currency: Currency = 'usd'): PriceDisplay | null => {
    if (!isFoundingOfferEnabled()) {
        return null;
    }
    const amount = formatMoney(PLAN_PRICES.foundingAnnual[currency], currency);
    return paid(
        'foundingAnnual',
        stripePrices().foundingAnnual,
        currency,
        'per year, forever',
        `Founding Teacher — ${amount}/yr on Teacher, and it keeps this price for as long as you stay subscribed`,
    );
};

/** "plans from $7/month" -- the cheapest monthly plan, for the landing page. */
export const lowestMonthlyPrice = (currency: Currency = 'usd'): string =>
    formatMoney(PLAN_PRICES.personalMonthly[currency], currency);

export const TIER_LABELS: Record<BillingTier, string> = {
    free: 'Free',
    personal: 'Personal',
    teacher: 'Teacher',
    academy: 'Academy',
};

export const PLAN_LABELS: Record<EffectiveTier, string> = { ...TIER_LABELS, student: 'Student' };

const teacherSlotFor = (interval: BillingInterval): PlanSlot =>
    interval === 'monthly' ? 'teacherMonthly' : 'teacherAnnual';

export const billingIntervalForPriceId = (priceId: string | null | undefined): BillingInterval | null => {
    if (!priceId) {
        return null;
    }
    const prices = stripePrices();
    if (priceId === prices.teacherMonthly) {
        return 'monthly';
    }
    if (priceId === prices.teacherAnnual) {
        return 'annual';
    }
    const vars = priceVars();
    const matches = (entry: PriceVars) =>
        nonEmpty(entry.explicit) === priceId || nonEmpty(entry.live) === priceId || nonEmpty(entry.test) === priceId;
    if (matches(vars.TEACHER_MONTHLY)) {
        return 'monthly';
    }
    if (matches(vars.TEACHER_ANNUAL)) {
        return 'annual';
    }
    return null;
};

export const formatTrialCharge = (
    interval: BillingInterval,
    currency: Currency = 'usd',
    cardLast4?: string | null,
): string => {
    const terms = purchaseTermsFor(teacherSlotFor(interval), currency);
    const last4 = cardLast4?.trim() ?? '';
    const cardSuffix = /^\d{4}$/.test(last4) ? ` to the card ending ${last4}` : '';
    return `${terms.price} a ${terms.interval} ${trialTaxPhrase(terms)}${cardSuffix}`;
};

export const formatTrialBannerPrice = (interval: BillingInterval, currency: Currency = 'usd'): string => {
    const terms = purchaseTermsFor(teacherSlotFor(interval), currency);
    return `${terms.price} ${trialTaxPhrase(terms)}`;
};
