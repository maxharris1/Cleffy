import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    acceptedChargeDates,
    acceptedTrialEndDates,
    autoRenewalConsentText,
    cancellationConfirmationEmail,
    checkoutSubmitMessage,
    CONSENT_WORDING_VERSION,
    currencyForCountry,
    endOfLocalDate,
    EUR_COUNTRIES,
    formatMoney,
    formatTrialDate,
    formatTrialWeekdayDate,
    hasStatutoryWithdrawalRight,
    isTrialSlot,
    isValidTimeZone,
    isoDateInZone,
    MODEL_WITHDRAWAL_FORM,
    PLAN_PRICES,
    PLAN_SLOTS,
    purchaseConfirmationEmail,
    purchaseTermsFor,
    REFUND_SUMMARY,
    refundRequestEmail,
    TAX_INCLUSIVE,
    TRADER,
    TRIAL_CONSENT_WORDING_VERSION,
    TRIAL_DAYS,
    TRIAL_SLOTS,
    trialCheckoutSubmitMessage,
    trialConsentText,
    trialEndsOnFor,
    trialEndsOnInZone,
    formatChargeDate,
    grantCheckoutSubmitMessage,
    grantConsentText,
    localIsoDate,
    trialPreCheckoutFacts,
    trialReminderEmail,
    trialRemindOn,
    trialStartedEmail,
    trialTaxPhrase,
    WITHDRAWAL_SUMMARY,
    withinRefundWindow,
    zonedInstant,
} from '../../supabase/functions/_shared/billingTerms';
import { LEGAL_OPERATOR, LEGAL_VERSIONS } from '../../supabase/functions/_shared/legalVersions';
import { CATALOG_KEYS } from '../../supabase/functions/_shared/stripeMode';

/**
 * The words a buyer is shown before paying and sent afterwards. Most of this
 * is the launch decisions written down as assertions, so a change to a price
 * or to the wording is a change someone has to make on purpose.
 */

describe('prices', () => {
    it('sells the launch monthly prices in each currency', () => {
        // USD 7/19/49, EUR 8/21/55, GBP 7/18/45 (launch packet, item 17).
        expect(PLAN_PRICES.personalMonthly).toEqual({ usd: 700, eur: 800, gbp: 700 });
        expect(PLAN_PRICES.teacherMonthly).toEqual({ usd: 1900, eur: 2100, gbp: 1800 });
        expect(PLAN_PRICES.academyMonthly).toEqual({ usd: 4900, eur: 5500, gbp: 4500 });
    });

    it('keeps the USD annual and Founding prices the storefront already sells', () => {
        expect(PLAN_PRICES.personalAnnual.usd).toBe(7000);
        expect(PLAN_PRICES.teacherAnnual.usd).toBe(19000);
        expect(PLAN_PRICES.academyAnnual.usd).toBe(49000);
        expect(PLAN_PRICES.foundingAnnual.usd).toBe(9900);
    });

    it('prices every catalogue slot, so no plan can be offered without a price', () => {
        expect([...PLAN_SLOTS].sort()).toEqual([...CATALOG_KEYS].sort());
    });

    it('is VAT-inclusive in EUR and GBP and tax-exclusive in USD', () => {
        expect(TAX_INCLUSIVE).toEqual({ usd: false, eur: true, gbp: true });
    });

    it('formats without depending on the ICU build', () => {
        expect(formatMoney(2100, 'eur')).toBe('€21');
        expect(formatMoney(750, 'usd')).toBe('$7.50');
        expect(formatMoney(123400, 'gbp')).toBe('£1,234');
    });
});

describe('currency by country', () => {
    it.each([
        ['GB', 'gbp'],
        ['gb', 'gbp'],
        ['DE', 'eur'],
        ['IE', 'eur'],
        ['NO', 'eur'],
        ['SE', 'eur'],
        ['US', 'usd'],
        ['CA', 'usd'],
        ['CH', 'usd'],
        [null, 'usd'],
        ['nonsense', 'usd'],
    ])('%s pays in %s', (country, currency) => {
        expect(currencyForCountry(country)).toBe(currency);
    });

    it('lists every EU member state and the EEA', () => {
        expect(EUR_COUNTRIES).toHaveLength(30);
        expect(new Set(EUR_COUNTRIES).size).toBe(30);
    });

    it('gives the statutory withdrawal right to the EU, the EEA and the UK only', () => {
        expect(hasStatutoryWithdrawalRight('FR')).toBe(true);
        expect(hasStatutoryWithdrawalRight('GB')).toBe(true);
        expect(hasStatutoryWithdrawalRight('US')).toBe(false);
    });
});

describe('the auto-renewal consent wording (CA BPC §17602 / NY GBL §527-a)', () => {
    const usd = autoRenewalConsentText(purchaseTermsFor('teacherMonthly', 'usd'));
    const eur = autoRenewalConsentText(purchaseTermsFor('academyAnnual', 'eur'));

    it('says it renews until cancelled, how much, how often, and how to cancel', () => {
        expect(usd).toContain('renews automatically every month');
        expect(usd).toContain('$19');
        expect(usd).toContain('until I cancel');
        expect(usd).toContain('There is no minimum term');
        expect(usd).toContain('cleffy.io/cancel');
        expect(usd).toContain(TRADER.name);
    });

    it('states the tax treatment of the price', () => {
        expect(usd).toContain('plus any applicable sales tax');
        expect(eur).toContain('€550 (VAT included)');
        expect(eur).toContain('every year');
    });

    it('fits on Stripe Checkout above the Pay button', () => {
        for (const slot of PLAN_SLOTS) {
            for (const currency of ['usd', 'eur', 'gbp'] as const) {
                expect(checkoutSubmitMessage(purchaseTermsFor(slot, currency)).length).toBeLessThanOrEqual(1200);
            }
        }
    });

    it('keeps paid CONSENT_WORDING_VERSION and autoRenewalConsentText unchanged', () => {
        expect(CONSENT_WORDING_VERSION).toBe('auto-renewal-v1');
        expect(TRIAL_CONSENT_WORDING_VERSION).toBe('auto-renewal-trial-v1');
        expect(usd).toBe(
            'I agree that my Cleffy Teacher subscription renews automatically every month and that Cleffy LLC will ' +
                'charge $19 (plus any applicable sales tax, shown before you pay) to my payment method every month ' +
                'until I cancel. There is no minimum term. I can cancel at any time from my Account page or at ' +
                'cleffy.io/cancel; cancelling stops the next renewal and I keep access until the end of the period I ' +
                'have paid for.',
        );
        expect(eur).toBe(
            'I agree that my Cleffy Academy subscription renews automatically every year and that Cleffy LLC will ' +
                'charge €550 (VAT included) to my payment method every year until I cancel. There is no minimum ' +
                'term. I can cancel at any time from my Account page or at cleffy.io/cancel; cancelling stops the ' +
                'next renewal and I keep access until the end of the period I have paid for.',
        );
    });
});

describe('14-day Teacher trial terms', () => {
    it('isTrialSlot is true only for teacherMonthly and teacherAnnual, false for the other 5 slots including foundingAnnual', () => {
        expect(TRIAL_DAYS).toBe(14);
        expect(TRIAL_SLOTS).toEqual(['teacherMonthly', 'teacherAnnual']);
        expect(isTrialSlot('teacherMonthly')).toBe(true);
        expect(isTrialSlot('teacherAnnual')).toBe(true);
        expect(isTrialSlot('personalMonthly')).toBe(false);
        expect(isTrialSlot('personalAnnual')).toBe(false);
        expect(isTrialSlot('academyMonthly')).toBe(false);
        expect(isTrialSlot('academyAnnual')).toBe(false);
        expect(isTrialSlot('foundingAnnual')).toBe(false);
        expect(PLAN_SLOTS.filter(isTrialSlot)).toEqual(['teacherMonthly', 'teacherAnnual']);
    });

    it('builds trial consent and Pay-button wording in USD, EUR and GBP', () => {
        const endsOn = '2027-01-02';
        expect(trialConsentText(purchaseTermsFor('teacherMonthly', 'usd'), endsOn)).toBe(
            'I agree that my Teacher plan starts free today and renews at $19 a month + tax from Jan 2 until I cancel.',
        );
        expect(trialConsentText(purchaseTermsFor('teacherMonthly', 'eur'), endsOn)).toBe(
            'I agree that my Teacher plan starts free today and renews at €21 a month (VAT included) from Jan 2 until I cancel.',
        );
        expect(trialConsentText(purchaseTermsFor('teacherAnnual', 'gbp'), endsOn)).toBe(
            'I agree that my Teacher plan starts free today and renews at £180 a year (VAT included) from Jan 2 until I cancel.',
        );

        expect(trialCheckoutSubmitMessage(purchaseTermsFor('teacherMonthly', 'usd'), endsOn)).toBe(
            'Free for 14 days, then $19 a month + tax from Jan 2 until you cancel at cleffy.io/cancel or from your ' +
                'Account page. Full refund within 14 days of your first charge.',
        );
        expect(trialCheckoutSubmitMessage(purchaseTermsFor('teacherMonthly', 'eur'), endsOn)).toBe(
            'Free for 14 days, then €21 a month (VAT included) from Jan 2 until you cancel at cleffy.io/cancel or ' +
                'from your Account page. Full refund within 14 days of your first charge.',
        );
        expect(trialCheckoutSubmitMessage(purchaseTermsFor('teacherAnnual', 'gbp'), endsOn)).toBe(
            'Free for 14 days, then £180 a year (VAT included) from Jan 2 until you cancel at cleffy.io/cancel or ' +
                'from your Account page. Full refund within 14 days of your first charge.',
        );

        for (const slot of TRIAL_SLOTS) {
            for (const currency of ['usd', 'eur', 'gbp'] as const) {
                expect(trialCheckoutSubmitMessage(purchaseTermsFor(slot, currency), endsOn).length).toBeLessThanOrEqual(
                    1200,
                );
            }
        }
    });

    it('computes UTC-12..+14 trial end dates, Mon D format, and 3-day reminder across month/year end', () => {
        expect(acceptedTrialEndDates(Date.parse('2026-12-18T10:00:00Z'))).toEqual([
            '2026-12-31',
            '2027-01-01',
            '2027-01-02',
        ]);
        expect(acceptedTrialEndDates(Date.parse('2026-12-18T05:00:00Z'))).toEqual(['2026-12-31', '2027-01-01']);
        expect(acceptedTrialEndDates(Date.parse('2026-12-18T15:00:00Z'))).toEqual(['2027-01-01', '2027-01-02']);

        expect(formatTrialDate('2027-01-02')).toBe('Jan 2');
        expect(formatTrialDate('2026-12-31')).toBe('Dec 31');

        expect(trialRemindOn('2027-01-02')).toBe('2026-12-30');
        expect(trialRemindOn('2027-03-01')).toBe('2027-02-26');
        expect(trialRemindOn('2028-03-01')).toBe('2028-02-27');

        expect(() => formatTrialDate('2027-02-30')).toThrow(RangeError);
        expect(() => trialRemindOn('2027-02-30')).toThrow(RangeError);
        expect(() => formatTrialDate('2027-1-2')).toThrow(RangeError);
        expect(() => formatTrialDate('not-a-date')).toThrow(RangeError);
    });

    it('builds the six exact trial review bullets in USD, EUR and GBP', () => {
        const endsOn = '2027-01-02';
        expect(trialPreCheckoutFacts(purchaseTermsFor('teacherMonthly', 'usd'), endsOn)).toEqual([
            'Free for 14 days, today until Jan 2.',
            'Then $19 a month + tax, charged on Jan 2 and every month after until you cancel.',
            'We email you on Dec 30, 3 days before the first charge.',
            'Cancel any time before Jan 2 from your Account page or cleffy.io/cancel, and you pay nothing.',
            'Full refund if you ask within 14 days of your first charge.',
            'Sold by Cleffy LLC. Card details are collected by Stripe.',
        ]);

        expect(trialPreCheckoutFacts(purchaseTermsFor('teacherAnnual', 'usd'), endsOn)).toEqual([
            'Free for 14 days, today until Jan 2.',
            'Then $190 a year + tax, charged on Jan 2 and every year after until you cancel.',
            'We email you on Dec 30, 3 days before the first charge.',
            'Cancel any time before Jan 2 from your Account page or cleffy.io/cancel, and you pay nothing.',
            'Full refund if you ask within 14 days of your first charge.',
            'Sold by Cleffy LLC. Card details are collected by Stripe.',
        ]);

        expect(trialPreCheckoutFacts(purchaseTermsFor('teacherMonthly', 'eur'), endsOn)).toEqual([
            'Free for 14 days, today until Jan 2.',
            'Then €21 a month (VAT included), charged on Jan 2 and every month after until you cancel.',
            'We email you on Dec 30, 3 days before the first charge.',
            'Cancel any time before Jan 2 from your Account page or cleffy.io/cancel, and you pay nothing.',
            'Full refund if you ask within 14 days of your first charge.',
            'Sold by Cleffy LLC. Card details are collected by Stripe.',
        ]);

        expect(trialPreCheckoutFacts(purchaseTermsFor('teacherAnnual', 'gbp'), endsOn)).toEqual([
            'Free for 14 days, today until Jan 2.',
            'Then £180 a year (VAT included), charged on Jan 2 and every year after until you cancel.',
            'We email you on Dec 30, 3 days before the first charge.',
            'Cancel any time before Jan 2 from your Account page or cleffy.io/cancel, and you pay nothing.',
            'Full refund if you ask within 14 days of your first charge.',
            'Sold by Cleffy LLC. Card details are collected by Stripe.',
        ]);

        expect(() => trialPreCheckoutFacts(purchaseTermsFor('teacherMonthly', 'usd'), '2027-02-30')).toThrow(
            RangeError,
        );
    });

    it('computes local trialEndsOnFor across month and year ends inside acceptedTrialEndDates', () => {
        const cases = [
            { now: new Date(2026, 11, 19, 12, 0, 0), expected: '2027-01-02' },
            { now: new Date(2027, 0, 20, 12, 0, 0), expected: '2027-02-03' },
            { now: new Date(2027, 1, 18, 12, 0, 0), expected: '2027-03-04' },
            { now: new Date(2028, 1, 18, 12, 0, 0), expected: '2028-03-03' },
        ];
        for (const { now, expected } of cases) {
            const endsOn = trialEndsOnFor(now);
            expect(endsOn).toBe(expected);
            expect(acceptedTrialEndDates(now.getTime())).toContain(endsOn);
        }

        for (const iso of ['2026-12-18T00:00:00Z', '2026-12-18T12:00:00Z', '2026-12-18T23:59:59Z']) {
            const now = new Date(iso);
            expect(acceptedTrialEndDates(now.getTime())).toContain(trialEndsOnFor(now));
        }
    });
});

describe('the consented trial charge date', () => {
    const startedAtMs = Date.parse('2026-12-20T01:00Z');
    const trialEndMs = startedAtMs + 14 * 86_400_000;
    const terms = purchaseTermsFor('teacherMonthly', 'usd');
    const chargeOn = '2027-01-02';

    it('uses Saturday, Jan 2 throughout the reminder for a Los Angeles evening checkout', () => {
        expect(trialConsentText(terms, chargeOn)).toContain('from Jan 2');
        const email = trialReminderEmail({ ...terms, trialEndMs, chargeOn, firstName: null, cardLast4: null });
        expect(email.subject).toBe('Your Cleffy trial ends on Jan 2');
        for (const body of [email.text, email.html]) {
            expect(body).toContain('ends on Saturday, Jan 2');
            expect(body).toContain('cancel before Jan 2');
            expect(body).not.toContain('Jan 3');
        }
    });

    it('dates the trial-started email and its reminder promise from the same calendar day', () => {
        const email = trialStartedEmail({
            ...terms,
            trialEndMs,
            chargeOn,
            startedAtMs,
            recurringAmountMinor: terms.amountMinor,
            cardLast4: null,
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(email.text).toContain('ends on Jan 2');
        expect(email.text).toContain('Trial ends: Jan 2, 2027');
        expect(email.text).toContain('Cancel any time before Jan 2');
        expect(email.text).toContain('a reminder on Dec 30');
    });

    it('retains the UTC date for a legacy trial without a consented charge date', () => {
        const email = trialReminderEmail({ ...terms, trialEndMs, chargeOn: null, firstName: null, cardLast4: null });
        expect(email.subject).toBe('Your Cleffy trial ends on Jan 3');
        expect(email.text).toContain('ends on Sunday, Jan 3');
    });
});

describe('the trial reminder email', () => {
    const jan2 = Date.UTC(2027, 0, 2, 15);

    it('renders the exact mockup subject and six-paragraph body for monthly USD', () => {
        const email = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: 'Ana',
            trialEndMs: jan2,
            interval: 'month',
            currency: 'usd',
            amountMinor: PLAN_PRICES.teacherMonthly.usd,
            cardLast4: '4242',
        });

        expect(email.subject).toBe('Your Cleffy trial ends on Jan 2');
        expect(email.text).toBe(
            [
                'Hi Ana,',
                "Your free Teacher trial ends on Saturday, Jan 2. On that day we'll charge $19 + tax to your card ending 4242, then the same each month until you cancel.",
                "If you'd like to keep your roster, there's nothing to do.",
                "If not, cancel before Jan 2 at cleffy.io/cancel or from your Account page and you won't be charged. Your scores stay in your library either way.",
                'Questions? Just reply to this email.',
                'Cleffy',
            ].join('\n\n'),
        );
        expect(email.text).not.toContain('Charged today');
        expect(email.html).not.toContain('Charged today');
    });

    it('renders annual USD and VAT-inclusive EUR and GBP prices', () => {
        const annualUsd = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: 'Ana',
            trialEndMs: jan2,
            interval: 'year',
            currency: 'usd',
            amountMinor: PLAN_PRICES.teacherAnnual.usd,
            cardLast4: '4242',
        });
        expect(annualUsd.text).toContain(
            "On that day we'll charge $190 + tax to your card ending 4242, then the same each year until you cancel.",
        );

        const monthlyEur = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: 'Ana',
            trialEndMs: jan2,
            interval: 'month',
            currency: 'eur',
            amountMinor: PLAN_PRICES.teacherMonthly.eur,
            cardLast4: '4242',
        });
        expect(monthlyEur.text).toContain(
            "On that day we'll charge €21 (VAT included) to your card ending 4242, then the same each month until you cancel.",
        );

        const annualGbp = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: 'Ana',
            trialEndMs: jan2,
            interval: 'year',
            currency: 'gbp',
            amountMinor: PLAN_PRICES.teacherAnnual.gbp,
            cardLast4: '4242',
        });
        expect(annualGbp.text).toContain(
            "On that day we'll charge £180 (VAT included) to your card ending 4242, then the same each year until you cancel.",
        );
    });

    it('omits the card phrase unless a 4-digit last4 is given', () => {
        for (const cardLast4 of [null, '', '  ', '42', '42424', 'abcd']) {
            const email = trialReminderEmail({
                planName: 'Teacher',
                chargeOn: null,
                firstName: 'Ana',
                trialEndMs: jan2,
                interval: 'month',
                currency: 'usd',
                amountMinor: PLAN_PRICES.teacherMonthly.usd,
                cardLast4,
            });
            expect(email.text).toContain(
                "On that day we'll charge $19 + tax, then the same each month until you cancel.",
            );
            expect(email.text).not.toContain('card ending');
        }
    });

    it('falls back to "Hi," for missing or blank names and escapes HTML in firstName', () => {
        for (const firstName of [null, '', '  ']) {
            const email = trialReminderEmail({
                planName: 'Teacher',
                chargeOn: null,
                firstName,
                trialEndMs: jan2,
                interval: 'month',
                currency: 'usd',
                amountMinor: PLAN_PRICES.teacherMonthly.usd,
                cardLast4: '4242',
            });
            expect(email.text.startsWith('Hi,\n\n')).toBe(true);
        }

        const trimmed = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: '  Ana  ',
            trialEndMs: jan2,
            interval: 'month',
            currency: 'usd',
            amountMinor: PLAN_PRICES.teacherMonthly.usd,
            cardLast4: '4242',
        });
        expect(trimmed.text.startsWith('Hi Ana,\n\n')).toBe(true);

        const hostile = trialReminderEmail({
            planName: 'Teacher',
            chargeOn: null,
            firstName: '<b>',
            trialEndMs: jan2,
            interval: 'month',
            currency: 'usd',
            amountMinor: PLAN_PRICES.teacherMonthly.usd,
            cardLast4: '4242',
        });
        expect(hostile.html).toContain('Hi &lt;b&gt;,');
        expect(hostile.html).not.toContain('<b>');
    });

    it('formats trial weekday dates in UTC and agrees with formatTrialDate', () => {
        expect(formatTrialWeekdayDate(Date.UTC(2027, 0, 2, 15))).toBe('Saturday, Jan 2');
        expect(formatTrialWeekdayDate(Date.UTC(2027, 11, 31, 0))).toBe('Friday, Dec 31');
        expect(formatTrialWeekdayDate(Date.UTC(2027, 0, 2, 23, 59))).toBe('Saturday, Jan 2');
        expect(formatTrialWeekdayDate(Date.UTC(2027, 0, 2, 15)).split(', ')[1]).toBe(formatTrialDate('2027-01-02'));
        expect(formatTrialWeekdayDate(Date.UTC(2027, 11, 31, 0)).split(', ')[1]).toBe(formatTrialDate('2027-12-31'));
    });
});

describe('the trial-started email', () => {
    const startedAtMs = Date.UTC(2026, 11, 19, 15, 0);
    const trialEndMs = Date.UTC(2027, 0, 2, 15, 0);

    it('exports trialTaxPhrase for USD, EUR and GBP', () => {
        expect(trialTaxPhrase('usd')).toBe('+ tax');
        expect(trialTaxPhrase('eur')).toBe('(VAT included)');
        expect(trialTaxPhrase('gbp')).toBe('(VAT included)');
    });

    it('includes trial end date, first charge, cancel routes, reminder promise, refund line and legal footer without Charged today', () => {
        const email = trialStartedEmail({
            chargeOn: null,
            planName: 'Teacher',
            interval: 'month',
            currency: 'usd',
            recurringAmountMinor: PLAN_PRICES.teacherMonthly.usd,
            trialEndMs,
            startedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });

        expect(email.subject).toBe('Your Cleffy Teacher trial has started');
        expect(email.text).toContain('14 days');
        expect(email.text).toContain('Jan 2');
        expect(email.text).toContain('Plan: Teacher, billed monthly');
        expect(email.text).toContain('Started: 19 December 2026, 15:00 UTC');
        expect(email.text).toContain('Trial ends: 2 January 2027');
        expect(email.text).toContain(
            'On Jan 2, Cleffy LLC will charge $19 + tax a month to your card ending 4242, and then the same every month until you cancel. There is no minimum term.',
        );
        expect(email.text).toContain('Account page');
        expect(email.text).toContain('https://cleffy.io/cancel');
        expect(email.text).toContain('pay nothing');
        expect(email.text).toContain('Dec 30');
        expect(email.text).toContain('3 days before the first charge');
        expect(email.text).toContain('Full refund if you ask within 14 days of your first charge.');
        expect(email.text).not.toContain('first purchase');
        expect(email.text).toContain('right to withdraw');
        expect(email.text).toContain(MODEL_WITHDRAWAL_FORM);
        expect(email.text).toContain(`version ${LEGAL_VERSIONS.terms}`);
        expect(email.text).toContain(`version ${LEGAL_VERSIONS.refunds}`);
        expect(email.text).toContain('https://cleffy.io/terms');
        expect(email.text).toContain('https://cleffy.io/refunds');
        expect(email.text).toContain('245 East 37th Street');
        expect(email.subject).not.toContain('Charged today');
        expect(email.text).not.toContain('Charged today');
        expect(email.html).not.toContain('Charged today');
    });

    it('renders annual USD and VAT-inclusive EUR and GBP prices', () => {
        const annualUsd = trialStartedEmail({
            chargeOn: null,
            planName: 'Teacher',
            interval: 'year',
            currency: 'usd',
            recurringAmountMinor: PLAN_PRICES.teacherAnnual.usd,
            trialEndMs,
            startedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(annualUsd.text).toContain('Plan: Teacher, billed yearly');
        expect(annualUsd.text).toContain('$190 + tax a year to your card ending 4242');
        expect(annualUsd.text).toContain('every year until you cancel');

        const monthlyEur = trialStartedEmail({
            chargeOn: null,
            planName: 'Teacher',
            interval: 'month',
            currency: 'eur',
            recurringAmountMinor: PLAN_PRICES.teacherMonthly.eur,
            trialEndMs,
            startedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(monthlyEur.text).toContain('€21 (VAT included) a month to your card ending 4242');

        const annualGbp = trialStartedEmail({
            chargeOn: null,
            planName: 'Teacher',
            interval: 'year',
            currency: 'gbp',
            recurringAmountMinor: PLAN_PRICES.teacherAnnual.gbp,
            trialEndMs,
            startedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(annualGbp.text).toContain('£180 (VAT included) a year to your card ending 4242');
    });

    it('omits the card phrase unless a 4-digit last4 is given', () => {
        for (const cardLast4 of [null, '', '  ', '42', '42424', 'abcd']) {
            const email = trialStartedEmail({
                chargeOn: null,
                planName: 'Teacher',
                interval: 'month',
                currency: 'usd',
                recurringAmountMinor: PLAN_PRICES.teacherMonthly.usd,
                trialEndMs,
                startedAtMs,
                cardLast4,
                origin: 'https://cleffy.io',
                termsVersion: LEGAL_VERSIONS.terms,
                refundsVersion: LEGAL_VERSIONS.refunds,
            });
            expect(email.text).toContain(
                'On Jan 2, Cleffy LLC will charge $19 + tax a month, and then the same every month until you cancel.',
            );
            expect(email.text).not.toContain('card ending');
        }

        const trimmed = trialStartedEmail({
            chargeOn: null,
            planName: 'Teacher',
            interval: 'month',
            currency: 'usd',
            recurringAmountMinor: PLAN_PRICES.teacherMonthly.usd,
            trialEndMs,
            startedAtMs,
            cardLast4: ' 4242 ',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(trimmed.text).toContain('to your card ending 4242');
    });

    it('escapes interpolated values in HTML', () => {
        const hostile = trialStartedEmail({
            chargeOn: null,
            planName: '<script>x</script>',
            interval: 'month',
            currency: 'usd',
            recurringAmountMinor: PLAN_PRICES.teacherMonthly.usd,
            trialEndMs,
            startedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io?a=1&b=2',
            termsVersion: '<v1>',
            refundsVersion: '"v2"',
        });
        expect(hostile.html).not.toContain('<script>');
        expect(hostile.html).toContain('&lt;script&gt;x&lt;/script&gt;');
        expect(hostile.html).toContain('&amp;b=2');
        expect(hostile.html).toContain('&lt;v1&gt;');
        expect(hostile.html).toContain('&quot;v2&quot;');
    });
});

describe('the purchase confirmation email', () => {
    const email = purchaseConfirmationEmail({
        planName: 'Teacher',
        interval: 'month',
        currency: 'gbp',
        amountTotalMinor: 1800,
        amountTaxMinor: 300,
        recurringAmountMinor: 1800,
        amountDiscountMinor: null,
        renewsAtMs: Date.parse('2026-11-20T12:00:00Z'),
        purchasedAtMs: Date.parse('2026-10-20T12:00:00Z'),
        origin: 'https://cleffy.io',
        termsVersion: LEGAL_VERSIONS.terms,
        refundsVersion: LEGAL_VERSIONS.refunds,
    });

    it('states the regular renewal price beside what was charged today', () => {
        expect(email.text).toContain('renews automatically every month at £18 per month (VAT included)');
        expect(email.text).not.toContain('at the same price');
        expect(email.text).not.toContain('promotional discount');
    });

    it('states the first charge date only when firstChargeOn is set', () => {
        const grant = purchaseConfirmationEmail({
            planName: 'Teacher',
            interval: 'month',
            currency: 'usd',
            amountTotalMinor: 0,
            amountTaxMinor: null,
            recurringAmountMinor: 1900,
            amountDiscountMinor: null,
            renewsAtMs: null,
            purchasedAtMs: Date.parse('2026-10-20T12:00:00Z'),
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
            firstChargeOn: '2027-01-09',
        });
        expect(grant.text).toContain(
            'Your first charge of $19 per month (plus any applicable sales tax) is on Jan 9, 2027; nothing was charged today.',
        );
        expect(email.text).not.toContain('nothing was charged today');
    });

    it('gives a grant purchase the agreed first charge date, not the UTC renewal date (f-1)', () => {
        const grant = purchaseConfirmationEmail({
            planName: 'Teacher',
            interval: 'month',
            currency: 'usd',
            amountTotalMinor: 0,
            amountTaxMinor: null,
            recurringAmountMinor: 1900,
            amountDiscountMinor: null,
            renewsAtMs: Date.parse('2027-01-10T01:00:00Z'),
            purchasedAtMs: Date.parse('2026-12-31T12:00:00Z'),
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
            firstChargeOn: '2027-01-09',
        });
        expect(grant.text).toContain('First charge: Jan 9, 2027');
        expect(grant.text).not.toContain('10 January 2027');
        expect(grant.text).not.toContain('Next renewal');
        expect(email.text).toContain('Next renewal:');
    });

    it('does not promise a discounted price will renew (Codex minor 1 on #62)', () => {
        const discounted = purchaseConfirmationEmail({
            planName: 'Teacher',
            interval: 'month',
            currency: 'usd',
            amountTotalMinor: 950,
            amountTaxMinor: null,
            recurringAmountMinor: 1900,
            amountDiscountMinor: 950,
            renewsAtMs: null,
            purchasedAtMs: Date.parse('2026-10-20T12:00:00Z'),
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(discounted.text).toContain('Charged today: $9.50');
        expect(discounted.text).toContain('Discount applied today: $9.50');
        expect(discounted.text).toContain('at $19 per month (plus any applicable sales tax)');
        expect(discounted.text).toContain('each renewal is charged at the regular price above');
    });

    it('carries everything item 18 lists', () => {
        expect(email.text).toContain('Plan: Teacher, billed monthly');
        expect(email.text).toContain('£18 (including £3 tax)');
        expect(email.text).toContain('renews automatically every month');
        expect(email.text).toContain('https://cleffy.io/cancel');
        expect(email.text).toContain('Cleffy LLC');
        expect(email.text).toContain('245 East 37th Street');
        expect(email.text).toContain(`version ${LEGAL_VERSIONS.terms}`);
        expect(email.text).toContain('full refund if you ask within 14 days');
        expect(email.text).toContain('right to withdraw');
        expect(email.text).toContain(MODEL_WITHDRAWAL_FORM);
        expect(email.text).toContain('Next renewal: 20 November 2026');
    });

    it('escapes what it puts into HTML', () => {
        const hostile = cancellationConfirmationEmail({
            planName: '<script>x</script>',
            cancelledAtMs: 0,
            endsAtMs: null,
            origin: 'https://cleffy.io',
        });
        expect(hostile.html).not.toContain('<script>');
        expect(hostile.html).toContain('&lt;script&gt;');
    });
});

describe('the cancellation confirmation email', () => {
    it('gives the date and time of the cancellation and when access ends', () => {
        const email = cancellationConfirmationEmail({
            planName: 'Personal',
            cancelledAtMs: Date.parse('2026-10-20T23:05:00Z'),
            endsAtMs: Date.parse('2026-11-20T23:05:00Z'),
            origin: 'https://cleffy.io',
        });
        expect(email.text).toContain('Cancelled: 20 October 2026, 23:05 UTC');
        expect(email.text).toContain('Access until: 20 November 2026, 23:05 UTC');
    });
});

describe('the refund window', () => {
    const day = 24 * 60 * 60_000;
    it('is 14 days from the first charge', () => {
        expect(withinRefundWindow(0, 14 * day)).toBe(true);
        expect(withinRefundWindow(0, 14 * day + 1)).toBe(false);
        expect(withinRefundWindow(null, 0)).toBe(false);
    });

    it('uses "first charge" (not "first purchase") in refund copy and the support email', () => {
        expect(REFUND_SUMMARY).toContain('first charge');
        expect(REFUND_SUMMARY).not.toContain('first purchase');
        for (const slot of PLAN_SLOTS) {
            for (const currency of ['usd', 'eur', 'gbp'] as const) {
                const submit = checkoutSubmitMessage(purchaseTermsFor(slot, currency));
                expect(submit).toContain('first charge');
                expect(submit).not.toContain('first purchase');
            }
        }
        const supportMail = refundRequestEmail({
            userId: 'user_1',
            email: 'ada@example.com',
            subscriptionId: 'sub_1',
            planName: 'Teacher',
            mode: 'live',
            firstChargeAtMs: Date.parse('2026-10-20T12:00:00Z'),
        });
        expect(supportMail.text).toContain('First charge: 20 October 2026, 12:00 UTC');
        expect(supportMail.text).not.toContain('First purchase');
    });

    it('leaves the EU/UK statutory withdrawal wording unchanged', () => {
        expect(WITHDRAWAL_SUMMARY).toBe(
            'If you live in the EU or UK, you also have a legal right to withdraw from this contract within 14 days ' +
                'of the day you subscribe, without giving any reason. To withdraw, tell us clearly — by email to ' +
                'support@cleffy.io or using the model withdrawal form in our Refund Policy — before the 14 days ' +
                'are up. We refund every payment you made for the subscription within 14 days of hearing from you, ' +
                'using the same payment method.',
        );
    });
});

describe('the legal versions checkout records', () => {
    const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

    it('come from the one server source, not a copy in billingTerms', () => {
        // Codex cross-PR minor 3: checkout carried a third copy of the policy
        // versions, so a bump to the published versions left consent records
        // and confirmation emails naming the old one.
        expect(read('supabase/functions/_shared/billingTerms.ts')).not.toMatch(/export const LEGAL_VERSIONS/);
        expect(read('supabase/functions/stripe-checkout/index.ts')).toContain(
            "import { LEGAL_VERSIONS } from '../_shared/legalVersions.ts';",
        );
        expect(read('supabase/functions/stripe-checkout/index.ts')).toContain('legalVersions: LEGAL_VERSIONS');
        expect(read('supabase/functions/_shared/billingMailWorker.ts')).toContain('legalVersions: LEGAL_VERSIONS');
        expect(read('supabase/functions/_shared/checkoutFlow.ts')).toContain('deps.legalVersions.terms');
        expect(LEGAL_VERSIONS.terms).toMatch(/^\d{4}-\d{2}-\d{2}(-draft)?$/);
        expect(LEGAL_VERSIONS.refunds).toMatch(/^\d{4}-\d{2}-\d{2}(-draft)?$/);
    });

    it('names the same trader as the legal pages', () => {
        expect(TRADER.name).toBe(LEGAL_OPERATOR.name);
        expect(TRADER.legalEmail).toBe(LEGAL_OPERATOR.legalEmail);
        expect(TRADER.privacyEmail).toBe(LEGAL_OPERATOR.privacyEmail);
        expect(TRADER.supportEmail).toBe(LEGAL_OPERATOR.supportEmail);
        expect(TRADER.website).toBe(LEGAL_OPERATOR.website);
        expect(LEGAL_OPERATOR.postalAddress).toContain(TRADER.addressLines[0]);
    });
});

describe('free-access grant first-charge terms', () => {
    const terms = purchaseTermsFor('teacherMonthly', 'usd');

    it('accepts the grant end as a date in every civil timezone', () => {
        expect(acceptedChargeDates(Date.parse('2027-06-15T10:00:00Z'))).toEqual([
            '2027-06-14',
            '2027-06-15',
            '2027-06-16',
        ]);
        expect(acceptedChargeDates(Date.parse('2027-06-15T05:00:00Z'))).toEqual(['2027-06-14', '2027-06-15']);
    });

    it('reads a local calendar date', () => {
        const ms = new Date(2027, 0, 9, 23, 30).getTime();
        expect(localIsoDate(ms)).toBe('2027-01-09');
    });

    it('names the first charge date, the price and how to cancel in the consent and submit message', () => {
        expect(formatChargeDate('2027-06-15')).toBe('Jun 15, 2027');
        const consent = grantConsentText(terms, '2027-06-15');
        expect(consent).toContain('nothing is charged before Jun 15, 2027');
        expect(consent).toContain(`charge ${terms.price} (plus any applicable sales tax`);
        expect(consent).toContain('renews automatically every month');
        expect(consent).toContain('cleffy.io/cancel');
        expect(grantConsentText(terms, '2027-06-16')).not.toBe(consent);
        expect(grantCheckoutSubmitMessage(terms, '2027-06-15')).toContain(`First charge of ${terms.price}`);
    });
});

describe('isoDateInZone / zonedInstant', () => {
    const DAY_MS = 86_400_000;

    it('reads the right local date across UTC, LA and Auckland, including instants spanning calendar dates', () => {
        const dec19La = Date.parse('2026-12-20T07:50:00Z');
        expect(isoDateInZone(dec19La, 'America/Los_Angeles')).toBe('2026-12-19');
        expect(isoDateInZone(dec19La, 'UTC')).toBe('2026-12-20');
        expect(isoDateInZone(dec19La, 'Pacific/Auckland')).toBe('2026-12-20');

        const dec21Nz = Date.parse('2026-12-20T11:30:00Z');
        expect(isoDateInZone(dec21Nz, 'America/Los_Angeles')).toBe('2026-12-20');
        expect(isoDateInZone(dec21Nz, 'UTC')).toBe('2026-12-20');
        expect(isoDateInZone(dec21Nz, 'Pacific/Auckland')).toBe('2026-12-21');

        const threeDates = Date.parse('2026-12-20T10:30:00Z');
        expect(isoDateInZone(threeDates, 'Pacific/Pago_Pago')).toBe('2026-12-19');
        expect(isoDateInZone(threeDates, 'UTC')).toBe('2026-12-20');
        expect(isoDateInZone(threeDates, 'Pacific/Kiritimati')).toBe('2026-12-21');
    });

    it.each([
        ['2027-01-02', 'UTC'],
        ['2027-01-02', 'America/Los_Angeles'],
        ['2027-01-02', 'Pacific/Auckland'],
        ['2027-03-14', 'America/Los_Angeles'],
        ['2027-03-16', 'America/Los_Angeles'],
    ])('round-trips zonedInstant(%s, %s, 23:59:59) back to the same local date', (isoDate, zone) => {
        const instant = zonedInstant(isoDate, zone, '23:59:59');
        expect(isoDateInZone(instant, zone)).toBe(isoDate);
    });

    it('resolves a spring-forward gap time forward and a fall-back overlap to the earlier instant', () => {
        expect(zonedInstant('2027-03-14', 'America/Los_Angeles', '02:30:00')).toBe(Date.parse('2027-03-14T10:30:00Z'));
        expect(zonedInstant('2027-11-07', 'America/Los_Angeles', '01:30:00')).toBe(Date.parse('2027-11-07T08:30:00Z'));
        expect(zonedInstant('2027-04-04', 'Pacific/Auckland', '02:30:00')).toBe(Date.parse('2027-04-03T13:30:00Z'));
    });

    it('validates IANA time zones with isValidTimeZone', () => {
        expect(isValidTimeZone('UTC')).toBe(true);
        expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
        expect(isValidTimeZone('Pacific/Auckland')).toBe(true);
        expect(isValidTimeZone('Not/AZone')).toBe(false);
        expect(isValidTimeZone('')).toBe(false);
        expect(isValidTimeZone(' UTC ')).toBe(false);
    });

    it.each([
        ['UTC', Date.parse('2026-12-19T23:50:00Z'), '2027-01-02'],
        ['America/Los_Angeles', Date.parse('2026-12-20T07:50:00Z'), '2027-01-02'],
        ['Pacific/Auckland', Date.parse('2026-12-19T10:50:00Z'), '2027-01-02'],
        ['America/Los_Angeles', Date.parse('2027-03-02T07:50:00Z'), '2027-03-16'],
    ])('trialEndsOnInZone matches elapsed now + 14d in %s', (zone, nowMs, expectedDate) => {
        expect(trialEndsOnInZone(nowMs, zone)).toBe(expectedDate);
        expect(trialEndsOnInZone(nowMs, zone)).toBe(isoDateInZone(nowMs + TRIAL_DAYS * DAY_MS, zone));
    });

    it('matches trialEndsOnFor in the runtime zone', () => {
        const runtimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        for (const nowMs of [
            Date.parse('2026-12-20T07:50:00Z'),
            Date.parse('2027-03-02T07:50:00Z'),
            Date.parse('2027-11-01T07:50:00Z'),
        ]) {
            expect(trialEndsOnInZone(nowMs, runtimeZone)).toBe(trialEndsOnFor(new Date(nowMs)));
        }
    });

    it.each([
        ['America/Santiago fall-back 23:xx overlap (start)', 'America/Santiago', 1_774_148_400_000, '2026-04-04'],
        ['America/Santiago fall-back 23:xx overlap (late)', 'America/Santiago', 1_774_151_100_000, '2026-04-04'],
        ['Africa/Cairo fall-back 23:xx overlap', 'Africa/Cairo', 1_792_098_000_000, '2026-10-29'],
        ['America/Godthab spring-forward 23:xx gap', 'America/Godthab', 1_773_453_600_000, '2026-03-28'],
        ['America/Nuuk spring-forward 23:xx gap', 'America/Nuuk', 1_773_453_600_000, '2026-03-28'],
        [
            'America/Havana midnight spring-forward gap',
            'America/Havana',
            Date.parse('2027-02-27T23:50:00-05:00'),
            '2027-03-13',
        ],
    ])(
        'endOfLocalDate stays on the consented date without shortening the trial for %s',
        (_label, zone, nowMs, expectedDate) => {
            const endsOn = trialEndsOnInZone(nowMs, zone);
            expect(endsOn).toBe(expectedDate);
            const end = endOfLocalDate(endsOn, zone);
            expect(isoDateInZone(end, zone)).toBe(endsOn);
            expect(isoDateInZone(end + 1000, zone)).not.toBe(endsOn);
            expect(end).toBeGreaterThanOrEqual(nowMs + TRIAL_DAYS * DAY_MS);
        },
    );

    it('endOfLocalDate stays on the consented date and never shortens trials across all IANA zones near transitions', () => {
        const start = Date.UTC(2026, 0, 1);
        const stop = Date.UTC(2027, 0, 1);
        const step = 12 * 3_600_000;
        const deltas = [-3_600_000, -1000, 0, 1000, 3_600_000];
        let transitionCount = 0;

        for (const zone of Intl.supportedValuesOf('timeZone')) {
            const dtf = new Intl.DateTimeFormat('en-CA', {
                timeZone: zone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hourCycle: 'h23',
            });
            const offsetOf = (ms: number): number => {
                const parts = dtf.formatToParts(new Date(ms));
                const get = (type: Intl.DateTimeFormatPartTypes) =>
                    Number(parts.find((part) => part.type === type)?.value ?? 0);
                return (
                    Date.UTC(
                        get('year'),
                        get('month') - 1,
                        get('day'),
                        get('hour') % 24,
                        get('minute'),
                        get('second'),
                    ) - ms
                );
            };
            let prev = offsetOf(start);
            for (let t = start + step; t <= stop; t += step) {
                const next = offsetOf(t);
                if (next === prev) {
                    continue;
                }
                transitionCount += 1;
                let lo = t - step;
                let hi = t;
                while (hi - lo > 1000) {
                    const mid = Math.floor((lo + hi) / 2000) * 1000;
                    if (offsetOf(mid) === prev) {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                for (const delta of deltas) {
                    const target = hi + delta;
                    const nowMs = target - TRIAL_DAYS * DAY_MS;
                    const endsOn = trialEndsOnInZone(nowMs, zone);
                    const pinned = endOfLocalDate(endsOn, zone);
                    expect(isoDateInZone(pinned, zone), `${zone} ${endsOn}`).toBe(endsOn);
                    expect(isoDateInZone(pinned + 1000, zone), `${zone} ${endsOn} +1s`).not.toBe(endsOn);
                    expect(pinned, `${zone} ${endsOn}`).toBeGreaterThanOrEqual(nowMs + TRIAL_DAYS * DAY_MS);
                }
                prev = next;
            }
        }
        expect(transitionCount).toBeGreaterThan(100);
    });
});
