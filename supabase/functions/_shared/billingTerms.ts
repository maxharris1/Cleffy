/**
 * What a buyer is told before they pay, and what they are sent afterwards: the
 * trader's identity, the price of each plan in each currency we sell in, the
 * auto-renewal consent wording, and the purchase / cancellation emails.
 *
 * ONE copy, read by both halves. The pricing dialog imports it (the way
 * src/features/imslp/popularWorks.ts imports its list from here), and so do
 * stripe-checkout and stripe-webhook. That is what makes the consent record
 * mean something: the checkout function rebuilds the wording from the plan and
 * currency it is about to charge and refuses a checkout whose wording differs
 * from what the dialog showed, so the text stored in `checkout_consents` is,
 * byte for byte, the text the buyer ticked.
 *
 * NO imports, for the reason stripeMode.ts gives: Deno loads this with the
 * `.ts` extension and vitest and Vite without it.
 *
 * Legal basis for the shape of the wording (summarised, not legal advice — the
 * final text is with counsel):
 *  * California BPC §17602 and New York GBL §527-a: before an automatic-renewal
 *    purchase, a clear and conspicuous statement that the subscription renews
 *    until cancelled, the recurring charge and how often it is made, the length
 *    of the renewal term, any minimum purchase obligation, and how to cancel —
 *    and the buyer's affirmative consent to exactly that (the checkbox).
 *  * EU Consumer Rights Directive arts. 6 and 8 / UK CCR 2013: trader identity
 *    and address, total price including taxes, the 14-day right of withdrawal
 *    and the model withdrawal form, all before the order and again on a durable
 *    medium (the confirmation email) afterwards.
 */

export type Currency = 'usd' | 'eur' | 'gbp';

export const CURRENCIES: readonly Currency[] = ['usd', 'eur', 'gbp'];

/** Same keys as stripeMode.ts's PriceCatalog — re-declared because this module takes no imports. */
export type PlanSlot =
    | 'personalMonthly'
    | 'personalAnnual'
    | 'teacherMonthly'
    | 'teacherAnnual'
    | 'academyMonthly'
    | 'academyAnnual'
    | 'foundingAnnual';

export const PLAN_SLOTS: readonly PlanSlot[] = [
    'personalMonthly',
    'personalAnnual',
    'teacherMonthly',
    'teacherAnnual',
    'academyMonthly',
    'academyAnnual',
    'foundingAnnual',
];

export type RenewalInterval = 'month' | 'year';

/**
 * The trader, as the buyer must be told it before paying.
 *
 * TEMPORARY MIRROR of `src/features/legal/legalEntity.ts` as Session B's
 * mh/launch-legal-pages restructures it (Cleffy LLC, the New York address, the
 * three mailboxes). The Edge Functions cannot import from src/, so a server copy
 * is needed either way; once B lands, a sync test belongs beside this one.
 */
export const TRADER = {
    name: 'Cleffy LLC',
    /** A New York limited liability company (formation pending). */
    description: 'a New York limited liability company',
    addressLines: ['245 East 37th Street, Apt 3E', 'New York, NY 10016', 'United States'],
    legalEmail: 'legal@cleffy.io',
    privacyEmail: 'privacy@cleffy.io',
    supportEmail: 'support@cleffy.io',
    website: 'cleffy.io',
} as const;

export const traderAddress = (): string => TRADER.addressLines.join(', ');

/*
 * The policy versions a buyer agrees to are NOT restated here: checkout and the
 * confirmation email read them from _shared/legalVersions.ts, the one server
 * source the legal pages also publish from (src/features/legal/legalVersions.ts
 * is held equal to it by legalVersions.test.ts). They arrive through `deps`, so
 * this file stays import-free.
 */

/** Bumped whenever autoRenewalConsentText changes shape, so old records stay interpretable. */
export const CONSENT_WORDING_VERSION = 'auto-renewal-v1';

/** Bumped whenever trialConsentText changes shape, independent of paid CONSENT_WORDING_VERSION. */
export const TRIAL_CONSENT_WORDING_VERSION = 'auto-renewal-trial-v1';

/** Bumped whenever grantConsentText changes shape. */
export const GRANT_CONSENT_WORDING_VERSION = 'auto-renewal-grant-v1';

export const TRIAL_DAYS = 14;

export const TRIAL_SLOTS: readonly PlanSlot[] = ['teacherMonthly', 'teacherAnnual'];

export const isTrialSlot = (slot: PlanSlot): boolean => TRIAL_SLOTS.includes(slot);

/** Public paths on the storefront, named once so the dialog, emails and tests agree. */
export const BILLING_PATHS = {
    cancel: '/cancel',
    terms: '/terms',
    refunds: '/refunds',
    account: '/account',
} as const;

/** The full-refund window every buyer gets, worldwide, on their first charge. */
export const REFUND_WINDOW_DAYS = 14;

/**
 * EU member states plus the rest of the EEA, as ISO 3166-1 alpha-2. Every one of
 * them is sold to in euros, including those whose own currency is not the euro:
 * three storefront currencies is the launch decision, and a buyer in Sweden or
 * Poland paying in EUR is ordinary for a SaaS.
 */
export const EUR_COUNTRIES: readonly string[] = [
    'AT',
    'BE',
    'BG',
    'HR',
    'CY',
    'CZ',
    'DK',
    'EE',
    'FI',
    'FR',
    'DE',
    'GR',
    'HU',
    'IE',
    'IT',
    'LV',
    'LT',
    'LU',
    'MT',
    'NL',
    'PL',
    'PT',
    'RO',
    'SK',
    'SI',
    'ES',
    'SE',
    // EEA, outside the EU
    'IS',
    'LI',
    'NO',
];

/** Countries whose buyers get the statutory 14-day withdrawal right and its model form. */
export const hasStatutoryWithdrawalRight = (country: string | null | undefined): boolean => {
    const code = normalizeCountry(country);
    return code !== null && (code === 'GB' || EUR_COUNTRIES.includes(code));
};

/** Upper-cased two-letter code, or null for anything that is not one. */
export const normalizeCountry = (country: string | null | undefined): string | null => {
    const code = country?.trim().toUpperCase() ?? '';
    return /^[A-Z]{2}$/.test(code) ? code : null;
};

/** EUR for the EU/EEA, GBP for the UK, USD for everyone else. */
export const currencyForCountry = (country: string | null | undefined): Currency => {
    const code = normalizeCountry(country);
    if (code === 'GB') {
        return 'gbp';
    }
    return code !== null && EUR_COUNTRIES.includes(code) ? 'eur' : 'usd';
};

/**
 * Whether the listed price already contains tax. EUR and GBP are sold
 * VAT-inclusive — the price on the card is what the buyer pays — and USD is
 * sold tax-exclusive, with US sales tax added by Stripe Tax from the billing
 * address. This must agree with each price's `tax_behavior` in Stripe
 * (scripts/stripe/configure-tax.mjs sets it).
 */
export const TAX_INCLUSIVE: Record<Currency, boolean> = { usd: false, eur: true, gbp: true };

/**
 * Prices in minor units (cents, pence).
 *
 * Monthly prices are the launch decision: USD 7/19/49, EUR 8/21/55, GBP 7/18/45.
 * The ANNUAL EUR/GBP figures, and the Founding Teacher price outside USD, are
 * PROPOSALS pending Max's confirmation — "two months free" (ten times monthly)
 * like the USD annual prices, and Founding at roughly the USD discount. They are
 * only display until the matching `currency_options` exist on the Stripe price;
 * Stripe charges what the price says, so the two must be kept equal.
 */
export const PLAN_PRICES: Record<PlanSlot, Record<Currency, number>> = {
    personalMonthly: { usd: 700, eur: 800, gbp: 700 },
    personalAnnual: { usd: 7000, eur: 8000, gbp: 7000 },
    teacherMonthly: { usd: 1900, eur: 2100, gbp: 1800 },
    teacherAnnual: { usd: 19000, eur: 21000, gbp: 18000 },
    academyMonthly: { usd: 4900, eur: 5500, gbp: 4500 },
    academyAnnual: { usd: 49000, eur: 55000, gbp: 45000 },
    foundingAnnual: { usd: 9900, eur: 10900, gbp: 9500 },
};

export const PLAN_NAMES: Record<PlanSlot, string> = {
    personalMonthly: 'Personal',
    personalAnnual: 'Personal',
    teacherMonthly: 'Teacher',
    teacherAnnual: 'Teacher',
    academyMonthly: 'Academy',
    academyAnnual: 'Academy',
    foundingAnnual: 'Founding Teacher',
};

export const PLAN_INTERVALS: Record<PlanSlot, RenewalInterval> = {
    personalMonthly: 'month',
    personalAnnual: 'year',
    teacherMonthly: 'month',
    teacherAnnual: 'year',
    academyMonthly: 'month',
    academyAnnual: 'year',
    foundingAnnual: 'year',
};

const SYMBOLS: Record<Currency, string> = { usd: '$', eur: '€', gbp: '£' };

/**
 * `€21`, `$7.50`, `£1,234`. Hand-rolled rather than Intl.NumberFormat because
 * the consent wording is compared byte for byte between a browser and Deno, and
 * two ICU builds are free to disagree about spacing and symbol placement.
 */
export const formatMoney = (minor: number, currency: Currency): string => {
    const whole = Math.floor(Math.abs(minor) / 100);
    const cents = Math.abs(minor) % 100;
    const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const sign = minor < 0 ? '-' : '';
    return `${sign}${SYMBOLS[currency]}${grouped}${cents === 0 ? '' : `.${String(cents).padStart(2, '0')}`}`;
};

/** How a price relates to tax, in the words the buyer reads next to it. */
export const taxPhrase = (currency: Currency): string =>
    TAX_INCLUSIVE[currency] ? 'VAT included' : 'plus any applicable sales tax';

/** "per month" / "per year". */
export const intervalPhrase = (interval: RenewalInterval): string => (interval === 'month' ? 'per month' : 'per year');

/** Everything about one purchase that the buyer is told before paying. */
export interface PurchaseTerms {
    slot: PlanSlot;
    currency: Currency;
    planName: string;
    interval: RenewalInterval;
    amountMinor: number;
    /** `€21` */
    price: string;
    taxInclusive: boolean;
}

export const purchaseTermsFor = (slot: PlanSlot, currency: Currency): PurchaseTerms => {
    const amountMinor = PLAN_PRICES[slot][currency];
    return {
        slot,
        currency,
        planName: PLAN_NAMES[slot],
        interval: PLAN_INTERVALS[slot],
        amountMinor,
        price: formatMoney(amountMinor, currency),
        taxInclusive: TAX_INCLUSIVE[currency],
    };
};

/**
 * The sentence the checkbox stands for, and the exact string stored as consent.
 *
 * Every element CA BPC §17602(a)(1) and NY GBL §527-a list is in it: continues
 * until cancelled, the charge and its frequency, the renewal term, no minimum
 * obligation, and how to cancel. The price comes first and with its tax
 * treatment, because "the amount that will be charged" is what both statutes
 * make the clear-and-conspicuous point.
 */
export const autoRenewalConsentText = (terms: PurchaseTerms): string => {
    const every = terms.interval === 'month' ? 'month' : 'year';
    const tax = terms.taxInclusive ? '(VAT included)' : '(plus any applicable sales tax, shown before you pay)';
    return (
        `I agree that my Cleffy ${terms.planName} subscription renews automatically every ${every} ` +
        `and that ${TRADER.name} will charge ${terms.price} ${tax} to my payment method every ${every} ` +
        'until I cancel. There is no minimum term. I can cancel at any time from my Account page or at ' +
        `${TRADER.website}${BILLING_PATHS.cancel}; cancelling stops the next renewal and I keep access ` +
        'until the end of the period I have paid for.'
    );
};

/** The refund promise, as one sentence for the dialog, Checkout and the emails. */
export const REFUND_SUMMARY =
    `Changed your mind? You get a full refund if you ask within ${REFUND_WINDOW_DAYS} days of your first ` +
    `charge — just email ${TRADER.supportEmail} or tick the refund box when you cancel.`;

/**
 * The statutory withdrawal right, for buyers in the EU and UK. Placeholder text:
 * the final wording (and Annex A of the Refund Policy) is with counsel.
 */
export const WITHDRAWAL_SUMMARY =
    'If you live in the EU or UK, you also have a legal right to withdraw from this contract within 14 days ' +
    'of the day you subscribe, without giving any reason. To withdraw, tell us clearly — by email to ' +
    `${TRADER.supportEmail} or using the model withdrawal form in our Refund Policy — before the 14 days ` +
    'are up. We refund every payment you made for the subscription within 14 days of hearing from you, ' +
    'using the same payment method.';

/**
 * The model withdrawal form, after Annex I(B) of Directive 2011/83/EU and
 * Schedule 3 of the UK Consumer Contracts Regulations 2013. Sent in full in
 * every confirmation email so the buyer has it on a durable medium.
 */
export const MODEL_WITHDRAWAL_FORM = [
    'Model withdrawal form',
    '(Complete and return this form only if you wish to withdraw from the contract.)',
    '',
    `To: ${TRADER.name}, ${traderAddress()}, ${TRADER.supportEmail}`,
    '',
    'I hereby give notice that I withdraw from my contract for the supply of the following service:',
    'Cleffy subscription — plan: ____________________',
    'Ordered on: ____________________',
    'Name of consumer: ____________________',
    'Address of consumer: ____________________',
    'Email address used for Cleffy: ____________________',
    'Date: ____________________',
    '(Signature of consumer, only if this form is notified on paper)',
].join('\n');

/** The paragraph-level facts the dialog shows before the checkbox (item 15 of the launch packet). */
export const preCheckoutFacts = (terms: PurchaseTerms): string[] => [
    `${terms.price} ${intervalPhrase(terms.interval)}, ${taxPhrase(terms.currency)}` +
        (terms.taxInclusive ? '.' : ' (calculated from your billing address and shown before you pay).'),
    `Renews automatically every ${terms.interval} until you cancel. No minimum term.`,
    `Cancel any time from your Account page or at ${TRADER.website}${BILLING_PATHS.cancel} — you keep access until ` +
        'the end of the period you have paid for.',
    REFUND_SUMMARY,
];

/** The short line Stripe Checkout shows above its Pay button (`custom_text.submit`, max 1200 chars). */
export const checkoutSubmitMessage = (terms: PurchaseTerms): string =>
    `Renews automatically every ${terms.interval} at ${terms.price} (${taxPhrase(terms.currency)}) until you ` +
    `cancel at ${TRADER.website}${BILLING_PATHS.cancel} or from your Account page. Full refund within ` +
    `${REFUND_WINDOW_DAYS} days of your first charge.`;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const parseIsoDateUtc = (iso: string): number => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!match) {
        throw new RangeError(`Invalid ISO date: ${iso}`);
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const ms = Date.UTC(year, month - 1, day);
    const date = new Date(ms);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        throw new RangeError(`Invalid calendar date: ${iso}`);
    }
    return ms;
};

const formatIsoDateUtc = (epochMs: number): string => {
    const date = new Date(epochMs);
    const year = String(date.getUTCFullYear()).padStart(4, '0');
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

/** UTC calendar dates spanning UTC-12..UTC+14 at `targetMs`, covering every civil timezone. */
export const acceptedChargeDates = (targetMs: number): string[] => [
    ...new Set([targetMs - 12 * HOUR_MS, targetMs, targetMs + 14 * HOUR_MS].map(formatIsoDateUtc)),
];

export const acceptedTrialEndDates = (nowMs: number): string[] => acceptedChargeDates(nowMs + TRIAL_DAYS * DAY_MS);

/** The calendar date of `epochMs` in the runtime's own timezone: the buyer's, in the browser. */
export const localIsoDate = (epochMs: number): string => {
    const date = new Date(epochMs);
    const year = String(date.getFullYear()).padStart(4, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

export const trialEndsOnFor = (now: Date = new Date()): string => localIsoDate(now.getTime() + TRIAL_DAYS * DAY_MS);

export const isValidTimeZone = (zone: string): boolean => {
    if (!zone || zone !== zone.trim()) {
        return false;
    }
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
};

const readDatePart = (parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';

const formatZonedParts = (epochMs: number, zone: string, withTime: boolean): Intl.DateTimeFormatPart[] =>
    new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        ...(withTime ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' as const } : {}),
    }).formatToParts(new Date(epochMs));

export const isoDateInZone = (epochMs: number, zone: string): string => {
    const parts = formatZonedParts(epochMs, zone, false);
    const year = readDatePart(parts, 'year').padStart(4, '0');
    const month = readDatePart(parts, 'month').padStart(2, '0');
    const day = readDatePart(parts, 'day').padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const wallClockAsUtc = (epochMs: number, zone: string): number => {
    const parts = formatZonedParts(epochMs, zone, true);
    return Date.UTC(
        Number(readDatePart(parts, 'year')),
        Number(readDatePart(parts, 'month')) - 1,
        Number(readDatePart(parts, 'day')),
        Number(readDatePart(parts, 'hour')) % 24,
        Number(readDatePart(parts, 'minute')),
        Number(readDatePart(parts, 'second')),
    );
};

export const zonedInstant = (isoDate: string, zone: string, time = '00:00:00'): number => {
    const dateUtc = parseIsoDateUtc(isoDate);
    const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(time);
    if (!match) {
        throw new RangeError(`Invalid time: ${time}`);
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const second = Number(match[3]);
    if (hour > 23 || minute > 59 || second > 59) {
        throw new RangeError(`Invalid time: ${time}`);
    }
    const targetAsUtc = dateUtc + ((hour * 60 + minute) * 60 + second) * 1000;
    const offsetAt = (epochMs: number): number => wallClockAsUtc(epochMs, zone) - epochMs;
    const approx = targetAsUtc - offsetAt(targetAsUtc);
    const candBefore = targetAsUtc - offsetAt(approx - 3 * HOUR_MS);
    if (wallClockAsUtc(candBefore, zone) === targetAsUtc) {
        return candBefore;
    }
    const candAfter = targetAsUtc - offsetAt(approx + 3 * HOUR_MS);
    if (wallClockAsUtc(candAfter, zone) === targetAsUtc) {
        return candAfter;
    }
    return candBefore;
};

export const endOfLocalDate = (isoDate: string, zone: string): number =>
    zonedInstant(formatIsoDateUtc(parseIsoDateUtc(isoDate) + DAY_MS), zone, '00:00:00') - 1000;

export const trialEndsOnInZone = (nowMs: number, zone: string): string =>
    isoDateInZone(nowMs + TRIAL_DAYS * DAY_MS, zone);

/** Stripe refuses a `trial_end` less than 48 hours away, so a grant ending sooner is a plain paid checkout. */
export const GRANT_TRIAL_END_MIN_MS = 48 * HOUR_MS;

export const trialRemindOn = (endsOn: string): string => formatIsoDateUtc(parseIsoDateUtc(endsOn) - 3 * DAY_MS);

export const formatTrialDate = (iso: string): string => {
    const date = new Date(parseIsoDateUtc(iso));
    return `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
};

export const formatTrialWeekdayDate = (epochMs: number): string => {
    const iso = formatIsoDateUtc(epochMs);
    const day = new Date(epochMs).getUTCDay();
    return `${WEEKDAYS[day]}, ${formatTrialDate(iso)}`;
};

export const trialTaxPhrase = (input: Currency | PurchaseTerms): string => {
    const taxInclusive = typeof input === 'string' ? TAX_INCLUSIVE[input] : input.taxInclusive;
    return taxInclusive ? '(VAT included)' : '+ tax';
};

export const trialConsentText = (terms: PurchaseTerms, endsOn: string): string =>
    `I agree that my ${terms.planName} plan starts free today and renews at ${terms.price} a ${terms.interval} ` +
    `${trialTaxPhrase(terms.currency)} from ${formatTrialDate(endsOn)} until I cancel.`;

export const trialCheckoutSubmitMessage = (terms: PurchaseTerms, endsOn: string): string =>
    `Free for ${TRIAL_DAYS} days, then ${terms.price} a ${terms.interval} ${trialTaxPhrase(terms.currency)} from ` +
    `${formatTrialDate(endsOn)} until you cancel at ${TRADER.website}${BILLING_PATHS.cancel} or from your ` +
    `Account page. Full refund within ${REFUND_WINDOW_DAYS} days of your first charge.`;

/** `Jan 9, 2027` */
export const formatChargeDate = (iso: string): string =>
    `${formatTrialDate(iso)}, ${new Date(parseIsoDateUtc(iso)).getUTCFullYear()}`;

/** The consent for a free-access holder keeping their plan: nothing today, the first charge on the grant's end. */
export const grantConsentText = (terms: PurchaseTerms, chargeOn: string): string => {
    const every = terms.interval === 'month' ? 'month' : 'year';
    const tax = terms.taxInclusive ? '(VAT included)' : '(plus any applicable sales tax, shown before you pay)';
    const date = formatChargeDate(chargeOn);
    return (
        `I agree that nothing is charged before ${date}, that ${TRADER.name} will then charge ${terms.price} ${tax} ` +
        `to my payment method on ${date}, and that my Cleffy ${terms.planName} subscription renews automatically ` +
        `every ${every} at that price until I cancel. There is no minimum term. I can cancel at any time from my ` +
        `Account page or at ${TRADER.website}${BILLING_PATHS.cancel}; cancelling before ${date} means I am not charged.`
    );
};

export const grantCheckoutSubmitMessage = (terms: PurchaseTerms, chargeOn: string): string =>
    `Nothing is charged today. First charge of ${terms.price} (${taxPhrase(terms.currency)}) on ` +
    `${formatChargeDate(chargeOn)}, then every ${terms.interval} until you cancel at ` +
    `${TRADER.website}${BILLING_PATHS.cancel} or from your Account page. Full refund within ` +
    `${REFUND_WINDOW_DAYS} days of your first charge.`;

export const trialPreCheckoutFacts = (terms: PurchaseTerms, endsOn: string): string[] => {
    const end = formatTrialDate(endsOn);
    return [
        `Free for ${TRIAL_DAYS} days, today until ${end}.`,
        `Then ${terms.price} a ${terms.interval} ${trialTaxPhrase(terms.currency)}, charged on ${end} and every ${terms.interval} after until you cancel.`,
        `We email you on ${formatTrialDate(trialRemindOn(endsOn))}, 3 days before the first charge.`,
        `Cancel any time before ${end} from your Account page or ${TRADER.website}${BILLING_PATHS.cancel}, and you pay nothing.`,
        `Full refund if you ask within ${REFUND_WINDOW_DAYS} days of your first charge.`,
        `Sold by ${TRADER.name}. Card details are collected by Stripe.`,
    ];
};

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

export interface BillingEmail {
    subject: string;
    text: string;
    html: string;
}

const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

/** Plain paragraphs to the minimal HTML Resend sends beside the text part. */
const htmlFrom = (paragraphs: string[]): string =>
    paragraphs
        .map((paragraph) => `<p style="margin:0 0 12px">${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
        .join('');

const traderBlock = (): string =>
    [`${TRADER.name}, ${TRADER.description}`, traderAddress(), `${TRADER.supportEmail} · ${TRADER.website}`].join('\n');

/** `20 October 2026, 23:05 UTC` — UTC because the server has no idea of the reader's zone. */
export const formatUtc = (epochMs: number): string => {
    const date = new Date(epochMs);
    const months = [
        'January',
        'February',
        'March',
        'April',
        'May',
        'June',
        'July',
        'August',
        'September',
        'October',
        'November',
        'December',
    ];
    const hh = String(date.getUTCHours()).padStart(2, '0');
    const mm = String(date.getUTCMinutes()).padStart(2, '0');
    return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${hh}:${mm} UTC`;
};

export const formatUtcDate = (epochMs: number): string => formatUtc(epochMs).replace(/, \d{2}:\d{2} UTC$/, '');

export interface PurchaseEmailInput {
    planName: string;
    interval: RenewalInterval;
    currency: Currency;
    /** What Stripe charged today, tax included (session.amount_total). */
    amountTotalMinor: number;
    /** The tax inside that total (session.total_details.amount_tax), when Stripe says. */
    amountTaxMinor: number | null;
    /**
     * The plan's regular price per interval -- what each renewal charges once
     * any promotion is over (the consent's amount_minor). Null when unknown.
     */
    recurringAmountMinor: number | null;
    /** A promotion code's discount on today's charge (session.total_details.amount_discount). */
    amountDiscountMinor: number | null;
    /** When it next renews (seconds → ms), when known. */
    renewsAtMs: number | null;
    purchasedAtMs: number;
    /** The storefront origin, for links: https://cleffy.io */
    origin: string;
    termsVersion: string;
    refundsVersion: string;
    /** ISO YYYY-MM-DD of the first charge when nothing was charged today (grant-end checkout). */
    firstChargeOn?: string | null;
}

/** Sent on checkout.session.completed: the durable-medium confirmation of the contract. */
export const purchaseConfirmationEmail = (input: PurchaseEmailInput): BillingEmail => {
    const total = formatMoney(input.amountTotalMinor, input.currency);
    const tax =
        input.amountTaxMinor !== null && input.amountTaxMinor > 0
            ? ` (including ${formatMoney(input.amountTaxMinor, input.currency)} tax)`
            : TAX_INCLUSIVE[input.currency]
              ? ' (VAT included)'
              : '';
    const cancelUrl = `${input.origin}${BILLING_PATHS.cancel}`;
    const discounted = input.amountDiscountMinor !== null && input.amountDiscountMinor > 0;
    const renewalPrice =
        input.recurringAmountMinor !== null
            ? `${formatMoney(input.recurringAmountMinor, input.currency)} ${intervalPhrase(input.interval)} ` +
              `(${taxPhrase(input.currency)})`
            : "the plan's regular price";
    const paragraphs = [
        `Thank you for subscribing to Cleffy ${input.planName}.`,
        [
            `Plan: ${input.planName}, billed ${input.interval === 'month' ? 'monthly' : 'yearly'}`,
            `Charged today: ${total}${tax}`,
            discounted
                ? `Discount applied today: ${formatMoney(input.amountDiscountMinor ?? 0, input.currency)}`
                : null,
            `Purchased: ${formatUtc(input.purchasedAtMs)}`,
            input.firstChargeOn
                ? `First charge: ${formatChargeDate(input.firstChargeOn)}`
                : input.renewsAtMs !== null
                  ? `Next renewal: ${formatUtcDate(input.renewsAtMs)}`
                  : null,
        ]
            .filter((line): line is string => line !== null)
            .join('\n'),
        `Your subscription renews automatically every ${input.interval} at ${renewalPrice}, charged to the ` +
            'payment method you used today, until you cancel. There is no minimum term.' +
            (input.firstChargeOn
                ? ` Your first charge of ${renewalPrice} is on ${formatChargeDate(input.firstChargeOn)}; nothing was charged today.`
                : '') +
            // Codex minor 1 on #62: "at the same price" was wrong whenever a
            // promotion code discounted the first charge.
            (discounted
                ? ' Today’s charge includes a promotional discount, which applies only for as long as your ' +
                  'promotion code states; after that, each renewal is charged at the regular price above.'
                : ''),
        `To cancel, visit ${cancelUrl} (no sign-in needed) or use "Manage billing" on your Account page. ` +
            'Cancelling stops the next renewal; you keep access until the end of the period you have paid for.',
        REFUND_SUMMARY,
        WITHDRAWAL_SUMMARY,
        MODEL_WITHDRAWAL_FORM,
        `You agreed to our Terms of Service (version ${input.termsVersion}) and Refund Policy (version ` +
            `${input.refundsVersion}): ${input.origin}${BILLING_PATHS.terms} and ${input.origin}${BILLING_PATHS.refunds}.`,
        traderBlock(),
    ];
    return {
        subject: `Your Cleffy ${input.planName} subscription`,
        text: paragraphs.join('\n\n'),
        html: htmlFrom(paragraphs),
    };
};

const cardEndingPhrase = (cardLast4: string | null): string => {
    const last4 = cardLast4?.trim() ?? '';
    return /^\d{4}$/.test(last4) ? ` to your card ending ${last4}` : '';
};

export interface TrialStartedEmailInput {
    planName: string;
    interval: RenewalInterval;
    currency: Currency;
    recurringAmountMinor: number;
    trialEndMs: number;
    chargeOn: string | null;
    startedAtMs: number;
    cardLast4: string | null;
    origin: string;
    termsVersion: string;
    refundsVersion: string;
}

export const trialStartedEmail = (input: TrialStartedEmailInput): BillingEmail => {
    const endIso = input.chargeOn ?? formatIsoDateUtc(input.trialEndMs);
    const endDate = formatTrialDate(endIso);
    const remindDate = formatTrialDate(trialRemindOn(endIso));
    const price = formatMoney(input.recurringAmountMinor, input.currency);
    const tax = trialTaxPhrase(input.currency);
    const cardPhrase = cardEndingPhrase(input.cardLast4);
    const cancelUrl = `${input.origin}${BILLING_PATHS.cancel}`;
    const paragraphs = [
        `Your Cleffy ${input.planName} trial is free for ${TRIAL_DAYS} days and ends on ${endDate}.`,
        [
            `Plan: ${input.planName}, billed ${input.interval === 'month' ? 'monthly' : 'yearly'}`,
            `Started: ${formatUtc(input.startedAtMs)}`,
            `Trial ends: ${input.chargeOn ? formatChargeDate(input.chargeOn) : formatUtcDate(input.trialEndMs)}`,
        ].join('\n'),
        `On ${endDate}, ${TRADER.name} will charge ${price} ${tax} a ${input.interval}${cardPhrase}, ` +
            `and then the same every ${input.interval} until you cancel. There is no minimum term.`,
        `Cancel any time before ${endDate} from your Account page or at ${cancelUrl} (no sign-in needed), ` +
            'and you pay nothing.',
        `We will email you a reminder on ${remindDate}, 3 days before the first charge. ` +
            `Full refund if you ask within ${REFUND_WINDOW_DAYS} days of your first charge.`,
        WITHDRAWAL_SUMMARY,
        MODEL_WITHDRAWAL_FORM,
        `You agreed to our Terms of Service (version ${input.termsVersion}) and Refund Policy (version ` +
            `${input.refundsVersion}): ${input.origin}${BILLING_PATHS.terms} and ${input.origin}${BILLING_PATHS.refunds}.`,
        traderBlock(),
    ];
    return {
        subject: `Your Cleffy ${input.planName} trial has started`,
        text: paragraphs.join('\n\n'),
        html: htmlFrom(paragraphs),
    };
};

export interface TrialReminderEmailInput {
    firstName: string | null;
    planName: string;
    trialEndMs: number;
    chargeOn: string | null;
    interval: RenewalInterval;
    currency: Currency;
    amountMinor: number;
    cardLast4: string | null;
}

export const trialReminderEmail = (input: TrialReminderEmailInput): BillingEmail => {
    const endIso = input.chargeOn ?? formatIsoDateUtc(input.trialEndMs);
    const shortDate = formatTrialDate(endIso);
    const weekday = formatTrialWeekdayDate(parseIsoDateUtc(endIso));
    const firstName = input.firstName?.trim() ?? '';
    const cardPhrase = cardEndingPhrase(input.cardLast4);
    const price = formatMoney(input.amountMinor, input.currency);
    const tax = trialTaxPhrase(input.currency);
    const paragraphs = [
        firstName ? `Hi ${firstName},` : 'Hi,',
        `Your free ${input.planName} trial ends on ${weekday}. On that day we'll charge ${price} ${tax}${cardPhrase}, ` +
            `then the same each ${input.interval} until you cancel.`,
        "If you'd like to keep your roster, there's nothing to do.",
        `If not, cancel before ${shortDate} at ${TRADER.website}${BILLING_PATHS.cancel} or from your Account page ` +
            "and you won't be charged. Your scores stay in your library either way.",
        'Questions? Just reply to this email.',
        'Cleffy',
    ];
    return {
        subject: `Your Cleffy trial ends on ${shortDate}`,
        text: paragraphs.join('\n\n'),
        html: htmlFrom(paragraphs),
    };
};

export interface CancellationEmailInput {
    planName: string | null;
    /** When the cancellation was made. */
    cancelledAtMs: number;
    /** When access ends (the end of the paid period), when known. */
    endsAtMs: number | null;
    origin: string;
}

/** Sent when a subscription is set to cancel, whichever route set it (portal or /cancel). */
export const cancellationConfirmationEmail = (input: CancellationEmailInput): BillingEmail => {
    const plan = input.planName ? `Cleffy ${input.planName}` : 'Cleffy';
    const paragraphs = [
        `Your ${plan} subscription has been cancelled.`,
        [
            `Cancelled: ${formatUtc(input.cancelledAtMs)}`,
            input.endsAtMs !== null
                ? `Access until: ${formatUtc(input.endsAtMs)} — you will not be charged again.`
                : 'You will not be charged again.',
        ].join('\n'),
        `Changed your mind? You can resume it before then from your Account page (${input.origin}${BILLING_PATHS.account}).`,
        REFUND_SUMMARY,
        'If you did not cancel this yourself, reply to this email straight away.',
        traderBlock(),
    ];
    return {
        subject: `Your ${plan} subscription is cancelled`,
        text: paragraphs.join('\n\n'),
        html: htmlFrom(paragraphs),
    };
};

/**
 * The signed-out cancel link (the "magic link" of item 19). `expiresAtMs` is the link's own expiry, fixed when
 * it was asked for (billing_mail_outbox.link_expires_at): the email names that
 * moment rather than a duration, so it stays true for a link the mail budget
 * held back, and stays byte-identical on every retry of the row.
 */
export const cancelLinkEmail = (link: string, expiresAtMs: number): BillingEmail => {
    const paragraphs = [
        'Someone — hopefully you — asked to cancel the Cleffy subscription for this email address.',
        `Open this link to review and cancel it. It works once, until ${formatUtc(expiresAtMs)}:\n${link}`,
        'If you did not ask for this, you can ignore this email: nothing changes until the link is used.',
        traderBlock(),
    ];
    return { subject: 'Cancel your Cleffy subscription', text: paragraphs.join('\n\n'), html: htmlFrom(paragraphs) };
};

export interface RefundRequestInput {
    userId: string;
    email: string;
    subscriptionId: string;
    planName: string | null;
    mode: string;
    firstChargeAtMs: number | null;
}

/**
 * To support@: a buyer asked for the 14-day refund while cancelling. Reply-To is the buyer.
 *
 * Sent under one Resend key per cancel link, and the same for every send of
 * that link (Codex r1 finding 1 on #73): Resend answers a repeated key with the
 * first answer only when the payload matches, and a changed one is refused --
 * which the page reads as a failed send. So nothing in it moves between sends:
 * no clock (the email's own date is when it was asked for, and a repeat is
 * never mailed again) and no line that depends on whether the account was being
 * deleted at that moment (launch-fix item 16) -- which is why it tells support
 * to look at the subscription in Stripe instead.
 */
export const refundRequestEmail = (input: RefundRequestInput): BillingEmail => {
    const paragraphs = [
        `A customer asked for the ${REFUND_WINDOW_DAYS}-day full refund while cancelling.`,
        [
            `Email: ${input.email}`,
            `User id: ${input.userId}`,
            `Subscription: ${input.subscriptionId} (${input.mode})`,
            `Plan: ${input.planName ?? 'unknown'}`,
            `First charge: ${input.firstChargeAtMs !== null ? formatUtc(input.firstChargeAtMs) : 'unknown'}`,
            'Requested: when this email was sent (asking again with the same link never sends a second one).',
        ].join('\n'),
        'The subscription may be set to end at its period end, or already cancelled -- for example by the account being deleted, which cancels it at once. Check it in Stripe before refunding.',
        'Refund the payment(s) in the Stripe dashboard and reply to the customer (Reply-To is set to them).',
    ];
    return {
        subject: `[support] Refund request — ${input.email}`,
        text: paragraphs.join('\n\n'),
        html: htmlFrom(paragraphs),
    };
};

/** Whether a first charge at `firstChargeAtMs` is still inside the refund window at `nowMs`. */
export const withinRefundWindow = (firstChargeAtMs: number | null, nowMs: number): boolean =>
    firstChargeAtMs !== null && nowMs - firstChargeAtMs <= REFUND_WINDOW_DAYS * 24 * 60 * 60_000;
