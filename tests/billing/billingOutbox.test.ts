import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    ALERT_AFTER_ATTEMPTS,
    BILLING_OUTBOX_KEY,
    cancellationMailKey,
    cardLast4Of,
    type ConfirmationDeps,
    type Delivery,
    deliverCancellationConfirmation,
    CONFIRMATION_BUDGET_KEYS,
    deliverPurchaseConfirmation,
    deliverTrialReminder,
    deliverTrialStarted,
    drainBillingMail,
    OUTBOX_BATCH,
    OUTBOX_MAX_ROUNDS,
    type OutboxDeps,
    type OutboxRow,
    type PurchaseMail,
    purchaseMailsFor,
    type SendResult,
    sendRequestMailWithinBudget,
    type TrialReminderDeps,
    type TrialReminderMail,
    trialReminderKey,
    trialReminderSendAt,
    type TrialStartedMail,
    type TrialSubscriptionSnapshot,
} from '../../supabase/functions/_shared/billingOutbox';
import * as billingTerms from '../../supabase/functions/_shared/billingTerms';
import { LEGAL_VERSIONS } from '../../supabase/functions/_shared/legalVersions';
import { LAUNCH_MAIL_SPLIT, mailLimit } from '../../supabase/functions/_shared/mailBudget';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';
import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';
import { FakeResend } from './fakeResend';

/**
 * The billing mail outbox (Codex findings 3 and 4 on #62), run against an
 * in-memory `billing_mail_outbox` that models claim_billing_mail's leases and
 * settle_billing_mail's claim-token scoping.
 *
 * What it has to show: a confirmation is never lost to a failed send or a
 * worker that dies holding it -- it is retried, with backoff, until it goes
 * out -- and it is never sent twice.
 */

const MINUTE = 60_000;

interface StoredRow extends OutboxRow {
    status: 'pending' | 'sent';
    dedupeKey?: string;
    dueAt: number;
    claimedUntil: number | null;
    lastError: string | null;
}

class FakeOutbox {
    rows: StoredRow[] = [];
    clock = 0;
    tokens = 0;

    add(kind: OutboxRow['kind'], payload: Record<string, unknown>): StoredRow {
        const row: StoredRow = {
            id: `mail-${this.rows.length + 1}`,
            kind,
            mode: 'live',
            payload,
            attempts: 0,
            claimToken: '',
            createdAt: new Date(this.clock).toISOString(),
            linkExpiresAt: kind === 'cancel_link' ? new Date(this.clock + 60 * MINUTE).toISOString() : null,
            status: 'pending',
            dueAt: this.clock,
            claimedUntil: null,
            lastError: null,
        };
        this.rows.push(row);
        return row;
    }

    claim = (limit: number, leaseMs = 2 * MINUTE): OutboxRow[] => {
        const due = this.rows
            .filter(
                (row) =>
                    row.status === 'pending' &&
                    row.dueAt <= this.clock &&
                    (row.claimedUntil === null || row.claimedUntil < this.clock),
            )
            .slice(0, limit);
        return due.map((row) => {
            row.claimToken = `claim-${++this.tokens}`;
            row.claimedUntil = this.clock + leaseMs;
            row.attempts += 1;
            return { ...row, payload: { ...row.payload } };
        });
    };

    savePayload = (claimed: OutboxRow, payload: Record<string, unknown>): boolean => {
        const row = this.rows.find((candidate) => candidate.id === claimed.id);
        if (!row || row.status !== 'pending' || row.claimToken !== claimed.claimToken) {
            return false;
        }
        row.payload = { ...payload };
        return true;
    };

    settle = (claimed: OutboxRow, delivery: Delivery, retryAfterMs: number): boolean => {
        const row = this.rows.find((candidate) => candidate.id === claimed.id);
        if (!row || row.claimToken !== claimed.claimToken) {
            return false;
        }
        if (delivery.outcome === 'sent' && row.kind !== 'cancel_link') {
            row.status = 'sent';
            row.claimedUntil = null;
        } else if (delivery.outcome === 'retry') {
            row.claimedUntil = null;
            row.lastError = delivery.reason;
            row.dueAt = this.clock + retryAfterMs;
        } else {
            this.rows = this.rows.filter((candidate) => candidate !== row);
        }
        return true;
    };
}

const harness = (deliver: (row: OutboxRow) => Promise<Delivery>) => {
    const outbox = new FakeOutbox();
    const logs: string[] = [];
    const errors: string[] = [];
    const deps: OutboxDeps = {
        retryDelayMs,
        claim: async (limit) => outbox.claim(limit),
        settle: async (row, delivery, retryAfterMs) => outbox.settle(row, delivery, retryAfterMs),
        deliver: vi.fn(deliver),
        log: (message) => logs.push(message),
        logError: (code) => errors.push(code),
    };
    return { outbox, deps, logs, errors };
};

const SENT: SendResult = { outcome: 'sent', reason: 'sent' };

const PURCHASE: PurchaseMail = {
    userId: 'teacher-9',
    sessionId: 'cs_9',
    subscriptionId: 'sub_9',
    consentId: 'consent-1',
    priceId: 'price_academy_annual',
    billingCountry: 'DE',
    currency: 'eur',
    amountTotalMinor: 2100,
    amountTaxMinor: 335,
    renewsAt: '2027-01-15T08:00:00.000Z',
    purchasedAt: '2026-10-21T08:00:00.000Z',
    amountDiscountMinor: null,
    termsVersion: '2026-10-01-consented',
    refundsVersion: '2026-10-01-refunds-consented',
    recurringAmountMinor: 55000,
    trialEnd: null,
    firstChargeOn: null,
};

const TRIAL_STARTED: TrialStartedMail = {
    userId: 'teacher-11',
    sessionId: 'cs_trial_11',
    subscriptionId: 'sub_trial_11',
    consentId: 'consent-trial-11',
    priceId: 'price_teacher_monthly',
    billingCountry: 'US',
    currency: 'usd',
    amountTotalMinor: 0,
    amountTaxMinor: 0,
    renewsAt: '2027-01-02T15:00:00.000Z',
    purchasedAt: '2026-12-19T15:00:00.000Z',
    amountDiscountMinor: null,
    termsVersion: '2026-12-01-consented',
    refundsVersion: '2026-12-01-refunds-consented',
    recurringAmountMinor: 1900,
    trialEnd: '2027-01-02T15:00:00.000Z',
    firstChargeOn: null,
};

const TRIAL_SUBSCRIPTION: TrialSubscriptionSnapshot = {
    status: 'trialing',
    priceId: 'price_teacher_monthly',
    amountMinor: 1900,
    cancelling: false,
    trialEnd: '2027-01-02T15:00:00.000Z',
    cardLast4: '4242',
};

describe('draining the billing mail outbox', () => {
    it('sends what is due and keeps the record that it went', async () => {
        const h = harness(async () => ({ outcome: 'sent' }));
        h.outbox.add('purchase_confirmation', { ...PURCHASE });

        expect(await drainBillingMail(h.deps)).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
        expect(h.outbox.rows[0]?.status).toBe('sent');
        // Sent once: a second drain finds nothing due.
        expect(await drainBillingMail(h.deps)).toEqual({ claimed: 0, sent: 0, done: 0, retried: 0 });
        expect(h.deps.deliver).toHaveBeenCalledTimes(1);
    });

    it('retries a failed send with backoff until it goes out, never dropping it', async () => {
        let resendUp = false;
        const h = harness(async () => (resendUp ? { outcome: 'sent' } : { outcome: 'retry', reason: 'resend failed' }));
        h.outbox.add('purchase_confirmation', { ...PURCHASE });

        for (let attempt = 1; attempt <= ALERT_AFTER_ATTEMPTS + 1; attempt += 1) {
            await drainBillingMail(h.deps);
            const row = h.outbox.rows[0];
            expect(row?.status).toBe('pending');
            expect(row?.dueAt).toBe(h.outbox.clock + retryDelayMs(attempt));
            // Not due again until the backoff is over.
            expect((await drainBillingMail(h.deps)).claimed).toBe(0);
            h.outbox.clock = row?.dueAt ?? 0;
        }
        // Past the threshold, every further failure is an ALERT a human sees.
        expect(h.logs.filter((line) => line.startsWith('ALERT'))).toHaveLength(2);

        resendUp = true;
        await drainBillingMail(h.deps);
        expect(h.outbox.rows[0]?.status).toBe('sent');
    });

    it('caps the backoff at six hours', () => {
        expect(retryDelayMs(1)).toBe(MINUTE);
        expect(retryDelayMs(2)).toBe(2 * MINUTE);
        expect(retryDelayMs(30)).toBe(6 * 60 * MINUTE);
    });

    it('turns a deliverer that throws into a retry rather than a lost mail', async () => {
        const h = harness(async () => {
            throw new Error('could not read the account email: connection reset');
        });
        h.outbox.add('cancellation_confirmation', { userId: 'teacher-1' });

        expect(await drainBillingMail(h.deps)).toMatchObject({ retried: 1 });
        expect(h.outbox.rows[0]?.lastError).toContain('connection reset');
    });

    it('picks up a mail whose worker died holding it, once the lease runs out, and sends it once', async () => {
        // Codex finding 3: a crash after claiming a notice in billing_notices
        // left a claim nobody would ever release, and the mail was never sent.
        const h = harness(async () => ({ outcome: 'sent' }));
        h.outbox.add('purchase_confirmation', { ...PURCHASE });
        const dead = h.outbox.claim(OUTBOX_BATCH);
        expect(dead).toHaveLength(1);

        // Inside the lease the row is the dead worker's.
        expect((await drainBillingMail(h.deps)).claimed).toBe(0);

        h.outbox.clock += 2 * MINUTE + 1;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1 });
        // And the dead worker, were it to come back, cannot settle a row that
        // is no longer its own.
        expect(h.outbox.settle(dead[0] as OutboxRow, { outcome: 'retry', reason: 'late' }, MINUTE)).toBe(false);
        expect(h.outbox.rows[0]?.status).toBe('sent');
        expect(h.deps.deliver).toHaveBeenCalledTimes(1);
    });

    it('stops after a bounded number of rounds however much is queued', async () => {
        const h = harness(async () => ({ outcome: 'sent' }));
        for (let i = 0; i < OUTBOX_BATCH * (OUTBOX_MAX_ROUNDS + 2); i += 1) {
            h.outbox.add('purchase_confirmation', { ...PURCHASE, sessionId: `cs_${i}` });
        }
        expect((await drainBillingMail(h.deps)).sent).toBe(OUTBOX_BATCH * OUTBOX_MAX_ROUNDS);
    });

    it('never throws, even when the outbox cannot be read', async () => {
        const h = harness(async () => ({ outcome: 'sent' }));
        h.deps.claim = async () => {
            throw new Error('connection reset');
        };
        expect(await drainBillingMail(h.deps)).toEqual({ claimed: 0, sent: 0, done: 0, retried: 0 });
        expect(h.errors).toEqual(['billing_outbox_claim_failed']);
    });
});

describe('the confirmations the outbox sends', () => {
    const confirmation = (overrides: Partial<ConfirmationDeps> = {}) => {
        const sent: Array<{ to: string; subject: string; text: string; tag: string; idempotencyKey: string }> = [];
        const logs: string[] = [];
        // check_edge_rate_limit / refund_edge_rate_limit, modelled: a count per
        // key against the limit it is asked with.
        const counts = new Map<string, number>();
        const deps: ConfirmationDeps = {
            checkRateLimit: async (key, limit) => {
                const used = counts.get(key) ?? 0;
                if (used >= limit) {
                    return { ok: false, retryAfterSec: 120 };
                }
                counts.set(key, used + 1);
                return { ok: true };
            },
            refundRateLimit: async (key) => {
                counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1));
            },
            mailBudget: {
                hour: mailLimit('billingConfirmation', 'hour'),
                day: mailLimit('billingConfirmation', 'day'),
            },
            emailOfUser: async () => 'ada@example.com',
            sendEmail: async (to, message, options) => {
                sent.push({
                    to,
                    subject: message.subject,
                    text: message.text,
                    tag: options.tag,
                    idempotencyKey: options.idempotencyKey,
                });
                return SENT;
            },
            idempotencyKey: resendIdempotencyKey,
            slotForPrice: (priceId) =>
                priceId === 'price_academy_annual'
                    ? 'academyAnnual'
                    : priceId === 'price_teacher_monthly'
                      ? 'teacherMonthly'
                      : priceId === 'price_teacher_annual'
                        ? 'teacherAnnual'
                        : null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription: async () => TRIAL_SUBSCRIPTION,
            savePayload: async () => true,
            terms: billingTerms,
            legalVersions: LEGAL_VERSIONS,
            log: (message) => logs.push(message),
            ...overrides,
        };
        return { deps, sent, logs, counts };
    };
    const row = (kind: OutboxRow['kind'], payload: Record<string, unknown>): OutboxRow => ({
        id: 'mail-1',
        kind,
        mode: 'live',
        payload,
        attempts: 1,
        claimToken: 'claim-1',
        createdAt: '2026-10-21T08:00:00.000Z',
        linkExpiresAt: null,
    });

    it('names the policy versions the buyer consented under, not the ones deployed now', async () => {
        // Codex minor 2 on #62.
        const h = confirmation();
        expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
            outcome: 'sent',
        });
        expect(h.sent[0]?.to).toBe('ada@example.com');
        expect(h.sent[0]?.text).toContain('version 2026-10-01-consented');
        expect(h.sent[0]?.text).toContain('version 2026-10-01-refunds-consented');
        expect(h.sent[0]?.text).not.toContain(LEGAL_VERSIONS.terms);
    });

    it('states the first charge date for a grant-end purchase', async () => {
        const h = confirmation();
        await deliverPurchaseConfirmation(
            h.deps,
            row('purchase_confirmation', { ...PURCHASE, firstChargeOn: '2027-01-09' }),
        );
        expect(h.sent[0]?.text).toContain('nothing was charged today.');
        expect(h.sent[0]?.text).toContain('is on Jan 9, 2027;');
    });

    it('reads a payload queued before firstChargeOn existed as null and still delivers', async () => {
        const h = confirmation();
        const { firstChargeOn: _omitted, ...legacy } = PURCHASE;
        expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', legacy))).toEqual({
            outcome: 'sent',
        });
        expect(h.sent[0]?.text).not.toContain('nothing was charged today');
    });

    it('renews at the price the buyer consented to, whatever a promotion took off today', async () => {
        const h = confirmation();
        await deliverPurchaseConfirmation(
            h.deps,
            row('purchase_confirmation', { ...PURCHASE, amountTotalMinor: 1050, amountDiscountMinor: 52_950 }),
        );
        expect(h.sent[0]?.text).toContain('at €550 per year (VAT included)');
        expect(h.sent[0]?.text).toContain('Discount applied today: €529.50');
    });

    it('falls back to the published versions when no consent was found', async () => {
        const h = confirmation();
        await deliverPurchaseConfirmation(
            h.deps,
            row('purchase_confirmation', { ...PURCHASE, termsVersion: null, refundsVersion: null }),
        );
        expect(h.sent[0]?.text).toContain(`version ${LEGAL_VERSIONS.terms}`);
    });

    it('waits, rather than giving up, for a send Resend refused or a Resend key that is missing', async () => {
        for (const reason of ['http_422', 'unconfigured']) {
            const h = confirmation({ sendEmail: async () => ({ outcome: 'rejected', reason }) });
            expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
                outcome: 'retry',
                reason: `resend rejected: ${reason}`,
            });
        }
    });

    it("sends each confirmation under its outbox row's Idempotency-Key", async () => {
        const h = confirmation();
        await deliverPurchaseConfirmation(h.deps, { ...row('purchase_confirmation', { ...PURCHASE }), id: 'row-a' });
        await deliverPurchaseConfirmation(h.deps, {
            ...row('purchase_confirmation', { ...PURCHASE }),
            id: 'row-a',
            attempts: 2,
            claimToken: 'claim-2',
        });
        await deliverCancellationConfirmation(h.deps, {
            ...row('cancellation_confirmation', {
                userId: 'teacher-1',
                subscriptionId: 'sub_1',
                priceId: null,
                endsAt: null,
                cancelledAt: '2026-10-21T08:00:00.000Z',
            }),
            id: 'row-b',
        });
        expect(h.sent.map((mail) => mail.idempotencyKey)).toEqual([
            'billing-outbox-row-a',
            'billing-outbox-row-a',
            'billing-outbox-row-b',
        ]);
        expect(BILLING_OUTBOX_KEY).toBe('billing-outbox');
    });

    it('sends inside the billingConfirmation share of the mail budget, and waits when it is spent', async () => {
        // Codex round 2, cross-PR finding 1: confirmations went out past the
        // registered 60/300. They are now counted in their own share of it,
        // and a spent window defers the mail in the outbox rather than
        // dropping it or sending anyway.
        const h = confirmation();
        const hourly = LAUNCH_MAIL_SPLIT.billingConfirmation.hour;
        for (let sent = 0; sent < hourly; sent += 1) {
            expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
                outcome: 'sent',
            });
        }
        const held = await deliverCancellationConfirmation(
            h.deps,
            row('cancellation_confirmation', {
                userId: 'teacher-1',
                subscriptionId: 'sub_1',
                priceId: 'price_academy_annual',
                endsAt: '2027-01-15T08:00:00.000Z',
                cancelledAt: '2026-10-21T08:00:00.000Z',
            }),
        );
        expect(held).toEqual({ outcome: 'retry', reason: 'mail budget spent', afterMs: 120_000 });
        expect(h.sent).toHaveLength(hourly);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(hourly);
        // Not counted against the day for a mail that did not go out.
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(hourly);
    });

    it('hands back what it counted when Resend certainly sent nothing, so the retry is counted once', async () => {
        // Codex round 3, new major on #62: only a DEFINITE rejection is
        // refunded now (a 4xx, or a send that never left: no API key).
        for (const reason of ['http_422', 'http_401', 'unconfigured']) {
            const h = confirmation({ sendEmail: async () => ({ outcome: 'rejected', reason }) });
            expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
                outcome: 'retry',
                reason: `resend rejected: ${reason}`,
            });
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour), reason).toBe(0);
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.day), reason).toBe(0);
        }
    });

    it('waits as long as a 429 asks, and hands its place back: Resend sent nothing', async () => {
        const h = confirmation({
            sendEmail: async () => ({ outcome: 'rejected', reason: 'http_429', retryAfterMs: 5 * MINUTE }),
        });
        expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
            outcome: 'retry',
            reason: 'resend rejected: http_429',
            afterMs: 5 * MINUTE,
        });
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(0);
    });

    it('KEEPS what it counted when Resend may have sent it, and retries', async () => {
        // Codex round 3, new major on #62: the connection dropped after
        // Resend had the request, a timeout, a 5xx, a 409 -- the email may be
        // out, so its place in the 60/300 stays taken.
        for (const reason of ['network', 'timeout', 'http_500', 'http_503', 'http_409', 'unparseable_response']) {
            const h = confirmation({ sendEmail: async () => ({ outcome: 'unknown', reason }) });
            expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toEqual({
                outcome: 'retry',
                reason: `resend unknown: ${reason}`,
                uncertain: true,
            });
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour), reason).toBe(1);
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.day), reason).toBe(1);
        }
    });

    it("answers billing-cancel's refund request by what certainly happened", async () => {
        const message = billingTerms.cancelLinkEmail(
            'https://cleffy.io/cancel?token=x',
            Date.parse('2026-10-21T09:00:00Z'),
        );
        const options = { tag: 'refund_request', idempotencyKey: 'billing-refund-request-abc' };
        for (const [result, expected, kept] of [
            [SENT, 'sent', 1],
            [{ outcome: 'rejected', reason: 'http_422' }, 'rejected', 0],
            [{ outcome: 'unknown', reason: 'network' }, 'unknown', 1],
        ] as const) {
            const h = confirmation({ sendEmail: async () => result });
            expect((await sendRequestMailWithinBudget(h.deps, 'support@cleffy.io', message, options)).outcome).toBe(
                expected,
            );
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour), expected).toBe(kept);
        }
        // A spent budget sent nothing.
        const spent = confirmation({
            mailBudget: { hour: { limit: 0, windowMs: 3_600_000 }, day: mailLimit('billingConfirmation', 'day') },
        });
        expect((await sendRequestMailWithinBudget(spent.deps, 'support@cleffy.io', message, options)).outcome).toBe(
            'rejected',
        );
    });

    it('spends nothing on a confirmation with nobody to go to', async () => {
        const h = confirmation({ emailOfUser: async () => null });
        await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }));
        expect(h.counts.size).toBe(0);
    });

    it('waits for configuration, rather than giving up, on a price it does not know', async () => {
        const h = confirmation({ slotForPrice: () => null });
        expect(await deliverPurchaseConfirmation(h.deps, row('purchase_confirmation', { ...PURCHASE }))).toMatchObject({
            outcome: 'retry',
        });
        expect(h.sent).toEqual([]);
    });

    it('settles a confirmation for an account with no address loudly, not silently', async () => {
        const h = confirmation({ emailOfUser: async () => null });
        expect(
            await deliverCancellationConfirmation(
                h.deps,
                row('cancellation_confirmation', {
                    userId: 'gone',
                    subscriptionId: 'sub_1',
                    priceId: null,
                    endsAt: null,
                    cancelledAt: '2026-10-21T08:00:00.000Z',
                }),
            ),
        ).toEqual({ outcome: 'done', reason: 'no_address' });
        expect(h.logs.some((line) => line.startsWith('ALERT'))).toBe(true);
    });

    it('sends the cancellation confirmation, keyed once per subscription and end date', async () => {
        const h = confirmation();
        const notice = {
            userId: 'teacher-1',
            subscriptionId: 'sub_1',
            priceId: 'price_academy_annual',
            endsAt: '2027-01-15T08:00:00.000Z',
            cancelledAt: '2026-10-21T08:00:00.000Z',
        };
        expect(await deliverCancellationConfirmation(h.deps, row('cancellation_confirmation', notice))).toEqual({
            outcome: 'sent',
        });
        expect(h.sent[0]?.tag).toBe('cancellation_confirmation');
        expect(cancellationMailKey(notice)).toBe('sub_1:2027-01-15T08:00:00.000Z');
    });
});

describe('a confirmation Resend accepted but whose answer was lost (Codex round 3, new major on #62)', () => {
    /**
     * The whole path, end to end: the drain claims the row, the deliverer
     * reserves the budget, resendDelivery.ts sends it to a Resend that keeps
     * Resend's idempotency rules, and the connection drops after Resend has
     * accepted the email.
     */
    const run = (overrides: Partial<ConfirmationDeps> = {}) => {
        const resend = new FakeResend();
        const counts = new Map<string, number>();
        const refunds: string[] = [];
        const h = harness((row) =>
            row.kind === 'cancellation_confirmation'
                ? deliverCancellationConfirmation(confirmationDeps, row)
                : deliverPurchaseConfirmation(confirmationDeps, row),
        );
        const confirmationDeps: ConfirmationDeps = {
            checkRateLimit: async (key, limit) => {
                const used = counts.get(key) ?? 0;
                if (used >= limit) {
                    return { ok: false, retryAfterSec: 120 };
                }
                counts.set(key, used + 1);
                return { ok: true };
            },
            refundRateLimit: async (key) => {
                refunds.push(key);
                counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1));
            },
            mailBudget: {
                hour: mailLimit('billingConfirmation', 'hour'),
                day: mailLimit('billingConfirmation', 'day'),
            },
            emailOfUser: async () => 'ada@example.com',
            // billingMail.ts sendBillingEmail, minus Deno.env.
            sendEmail: (to, message, options) =>
                sendViaResend({
                    apiKey: 're_test_key',
                    idempotencyKey: options.idempotencyKey,
                    email: {
                        from: 'Cleffy <noreply@cleffy.io>',
                        to: [to],
                        subject: message.subject,
                        text: message.text,
                        html: message.html,
                    },
                    fetch: resend.fetch,
                }),
            idempotencyKey: resendIdempotencyKey,
            slotForPrice: (priceId) =>
                priceId === 'price_academy_annual'
                    ? 'academyAnnual'
                    : priceId === 'price_teacher_monthly'
                      ? 'teacherMonthly'
                      : priceId === 'price_teacher_annual'
                        ? 'teacherAnnual'
                        : null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription: async () => TRIAL_SUBSCRIPTION,
            savePayload: async (row, payload) => h.outbox.savePayload(row, payload),
            terms: billingTerms,
            legalVersions: LEGAL_VERSIONS,
            log: () => undefined,
            ...overrides,
        };
        return { ...h, resend, counts, refunds };
    };

    it('keeps the reservation, and the retry reuses the key: one email, never two', async () => {
        const h = run();
        const mail = h.outbox.add('purchase_confirmation', { ...PURCHASE });

        h.resend.dropNextAnswer = true;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        // Resend has it; we do not know that.
        expect(h.resend.delivered).toHaveLength(1);
        expect(mail.status).toBe('pending');
        expect(mail.lastError).toBe('resend unknown: network');
        // Nothing handed back: the email may be out, so its place stays taken.
        expect(h.refunds).toEqual([]);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(1);

        h.outbox.clock = mail.dueAt;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1 });
        expect(mail.status).toBe('sent');
        // Resend answered the retry from the first request: still one email.
        expect(h.resend.delivered).toHaveLength(1);
        expect(h.resend.requests.map((request) => request.key)).toEqual([
            `billing-outbox-${mail.id}`,
            `billing-outbox-${mail.id}`,
        ]);
        // Each attempt reserves its own place (billingOutbox.ts
        // sendWithinBudget): this one email is counted twice, never zero times.
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(2);
        expect(h.refunds).toEqual([]);
    });

    it('a 5xx is kept and retried under the same key, stable per row and distinct between rows', async () => {
        const h = run();
        const mail = h.outbox.add('purchase_confirmation', { ...PURCHASE });
        const other = h.outbox.add('purchase_confirmation', { ...PURCHASE, sessionId: 'cs_10' });
        h.resend.failNext = [503, 503];

        await drainBillingMail(h.deps);
        expect(h.refunds).toEqual([]);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(2);
        h.outbox.clock = Math.max(mail.dueAt, other.dueAt);
        await drainBillingMail(h.deps);

        expect(mail.status).toBe('sent');
        expect(other.status).toBe('sent');
        expect(h.resend.delivered.map((email) => email.key).sort()).toEqual(
            [`billing-outbox-${mail.id}`, `billing-outbox-${other.id}`].sort(),
        );
        // Stable per row, distinct between rows.
        const keysOf = (id: string) =>
            h.resend.requests.filter((request) => request.key === `billing-outbox-${id}`).length;
        expect(keysOf(mail.id)).toBe(2);
        expect(keysOf(other.id)).toBe(2);
    });

    it('a definite rejection is handed back, and the retry is counted once', async () => {
        const h = run();
        const mail = h.outbox.add('purchase_confirmation', { ...PURCHASE });
        h.resend.failNext = [422];

        await drainBillingMail(h.deps);
        expect(mail.lastError).toBe('resend rejected: http_422');
        expect(h.refunds).toEqual([CONFIRMATION_BUDGET_KEYS.hour, CONFIRMATION_BUDGET_KEYS.day]);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(0);

        h.outbox.clock = mail.dueAt;
        await drainBillingMail(h.deps);
        expect(mail.status).toBe('sent');
        expect(h.resend.delivered).toHaveLength(1);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(1);
    });

    it('reuses the persisted message on purchase and cancellation retries even when fallback values change', async () => {
        let origin = 'https://a.cleffy.io';
        const h = run({ storefrontOrigin: () => origin });
        const purchase = h.outbox.add('purchase_confirmation', { ...PURCHASE, termsVersion: null });
        const cancel = h.outbox.add('cancellation_confirmation', {
            userId: 'teacher-1',
            subscriptionId: 'sub_1',
            priceId: 'price_academy_annual',
            endsAt: '2027-01-15T08:00:00.000Z',
            cancelledAt: '2026-10-21T08:00:00.000Z',
        });

        h.resend.dropNextAnswer = true;
        await drainBillingMail(h.deps);
        expect(purchase.status).toBe('pending');
        expect(cancel.status).toBe('sent');

        origin = 'https://b.cleffy.io';
        h.outbox.clock = purchase.dueAt;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        expect(purchase.status).toBe('sent');
        expect(h.resend.delivered).toHaveLength(2);

        const cancelOnly = run({ storefrontOrigin: () => origin });
        const cancelRetry = cancelOnly.outbox.add('cancellation_confirmation', {
            userId: 'teacher-1',
            subscriptionId: 'sub_2',
            priceId: 'price_academy_annual',
            endsAt: '2027-01-15T08:00:00.000Z',
            cancelledAt: '2026-10-21T08:00:00.000Z',
        });
        cancelOnly.resend.dropNextAnswer = true;
        await drainBillingMail(cancelOnly.deps);
        expect(cancelRetry.status).toBe('pending');

        origin = 'https://c.cleffy.io';
        cancelOnly.outbox.clock = cancelRetry.dueAt;
        expect(await drainBillingMail(cancelOnly.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        expect(cancelRetry.status).toBe('sent');
        expect(cancelOnly.resend.delivered).toHaveLength(1);
    });

    it('does not persist renderedMessage when the mail budget delays a purchase confirmation', async () => {
        let origin = 'https://a.cleffy.io';
        const h = run({ storefrontOrigin: () => origin });
        h.counts.set(CONFIRMATION_BUDGET_KEYS.hour, mailLimit('billingConfirmation', 'hour').limit);
        const purchase = h.outbox.add('purchase_confirmation', { ...PURCHASE });

        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(purchase.lastError).toBe('mail budget spent');
        expect(purchase.payload.renderedMessage).toBeUndefined();
        expect(h.resend.requests).toEqual([]);

        h.counts.clear();
        origin = 'https://b.cleffy.io';
        h.outbox.clock = purchase.dueAt;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sent.text).toContain('https://b.cleffy.io/cancel');
    });
});

describe('cardLast4Of', () => {
    it('prefers subscription.default_payment_method over subscription.default_source and customer defaults', () => {
        expect(
            cardLast4Of({
                default_payment_method: { type: 'card', card: { last4: '4242' } },
                default_source: { object: 'card', last4: '3333' },
                customer: {
                    invoice_settings: { default_payment_method: { type: 'card', card: { last4: '1111' } } },
                    default_source: { object: 'card', last4: '2222' },
                },
            }),
        ).toBe('4242');
    });

    it('falls back to subscription.default_source or customer defaults only when higher-priority fields are absent', () => {
        const customer = {
            invoice_settings: { default_payment_method: { type: 'card', card: { last4: ' 1111 ' } } },
            default_source: { object: 'card', last4: '2222' },
        };
        expect(
            cardLast4Of({ default_payment_method: null, default_source: { object: 'card', last4: '3333' }, customer }),
        ).toBe('3333');
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: { object: 'source', type: 'card', card: { last4: '4444' } },
                customer,
            }),
        ).toBe('4444');
        expect(cardLast4Of({ default_payment_method: null, default_source: null, customer })).toBe('1111');
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: null,
                customer: {
                    invoice_settings: { default_payment_method: null },
                    default_source: { object: 'card', last4: '2222' },
                },
            }),
        ).toBe('2222');
    });

    it('never falls back past a selected payment method or source without known card digits', () => {
        const customerWithCard = {
            invoice_settings: { default_payment_method: { type: 'card', card: { last4: '1111' } } },
            default_source: { object: 'card', last4: '2222' },
        };
        expect(
            cardLast4Of({
                default_payment_method: { type: 'sepa_debit', card: null },
                default_source: { object: 'card', last4: '3333' },
                customer: customerWithCard,
            }),
        ).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: { type: 'sepa_debit', card: { last4: '1234' } },
                customer: customerWithCard,
            }),
        ).toBeNull();
        expect(cardLast4Of({ default_payment_method: 'pm_unexpanded', customer: customerWithCard })).toBeNull();
        expect(cardLast4Of({ default_payment_method: { card: null }, customer: customerWithCard })).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: 'src_unexpanded',
                customer: customerWithCard,
            }),
        ).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: { object: 'bank_account', last4: '6789' },
                customer: customerWithCard,
            }),
        ).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: null,
                customer: {
                    invoice_settings: { default_payment_method: { type: 'sepa_debit' } },
                    default_source: { object: 'card', last4: '2222' },
                },
            }),
        ).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                default_source: null,
                customer: {
                    invoice_settings: { default_payment_method: 'pm_unexpanded' },
                    default_source: { object: 'card', last4: '2222' },
                },
            }),
        ).toBeNull();
    });

    it('ignores unexpanded customers, deleted customers, non-card methods, and invalid last4 values', () => {
        expect(cardLast4Of(null)).toBeNull();
        expect(cardLast4Of({ default_payment_method: 'pm_123', customer: 'cus_123' })).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                customer: { deleted: true, invoice_settings: { default_payment_method: { card: { last4: '4242' } } } },
            }),
        ).toBeNull();
        expect(
            cardLast4Of({
                default_payment_method: null,
                customer: { invoice_settings: { default_payment_method: 'pm_unexpanded' } },
            }),
        ).toBeNull();
        for (const bad of ['', '42', '42424', 'abcd', null]) {
            expect(cardLast4Of({ default_payment_method: { card: { last4: bad } } })).toBeNull();
        }
    });
});

describe('trial mail delivery', () => {
    const trialRun = (overrides: Partial<ConfirmationDeps> = {}) => {
        const resend = new FakeResend();
        const counts = new Map<string, number>();
        const refunds: string[] = [];
        const logs: string[] = [];
        const readTrialSubscription = vi.fn<ConfirmationDeps['readTrialSubscription']>(async () => TRIAL_SUBSCRIPTION);
        const h = harness((row) => deliverTrialStarted(confirmationDeps, row));
        const confirmationDeps: ConfirmationDeps = {
            checkRateLimit: async (key, limit) => {
                const used = counts.get(key) ?? 0;
                if (used >= limit) {
                    return { ok: false, retryAfterSec: 120 };
                }
                counts.set(key, used + 1);
                return { ok: true };
            },
            refundRateLimit: async (key) => {
                refunds.push(key);
                counts.set(key, Math.max(0, (counts.get(key) ?? 0) - 1));
            },
            mailBudget: {
                hour: mailLimit('billingConfirmation', 'hour'),
                day: mailLimit('billingConfirmation', 'day'),
            },
            emailOfUser: async () => 'ada@example.com',
            sendEmail: (to, message, options) =>
                sendViaResend({
                    apiKey: 're_test_key',
                    idempotencyKey: options.idempotencyKey,
                    email: {
                        from: 'Cleffy <noreply@cleffy.io>',
                        to: [to],
                        subject: message.subject,
                        text: message.text,
                        html: message.html,
                    },
                    fetch: resend.fetch,
                }),
            idempotencyKey: resendIdempotencyKey,
            slotForPrice: (priceId) =>
                priceId === 'price_teacher_monthly'
                    ? 'teacherMonthly'
                    : priceId === 'price_teacher_annual'
                      ? 'teacherAnnual'
                      : null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription,
            savePayload: async (row, payload) => h.outbox.savePayload(row, payload),
            terms: billingTerms,
            legalVersions: LEGAL_VERSIONS,
            log: (message) => logs.push(message),
            ...overrides,
        };
        return { ...h, resend, counts, refunds, confirmationLogs: logs, readTrialSubscription, confirmationDeps };
    };

    it('delivers the trial start with the consented day even when the Stripe end falls on the next UTC day', async () => {
        const h = trialRun();
        h.outbox.add('trial_started', {
            ...TRIAL_STARTED,
            trialEnd: '2027-01-03T01:00:00.000Z',
            firstChargeOn: '2027-01-02',
        });
        expect((await drainBillingMail(h.deps)).sent).toBe(1);
        expect(h.resend.delivered[0]?.body).toContain('Trial ends: Jan 2, 2027');
    });

    it('sends trial-started email with card last4 through FakeResend and accepts 0 or null amountTotalMinor', async () => {
        for (const amountTotalMinor of [0, null]) {
            const h = trialRun();
            const row = h.outbox.add('trial_started', {
                ...TRIAL_STARTED,
                amountTotalMinor,
                recurringAmountMinor: null,
                termsVersion: null,
                refundsVersion: null,
            });

            expect(await drainBillingMail(h.deps)).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
            expect(row.status).toBe('sent');
            expect(h.readTrialSubscription).toHaveBeenCalledWith('live', 'sub_trial_11');
            expect(h.resend.delivered).toHaveLength(1);
            const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as {
                to: string[];
                subject: string;
                text: string;
                html: string;
            };
            expect(sent.to).toEqual(['ada@example.com']);
            expect(sent.subject).toBe('Your Cleffy Teacher trial has started');
            expect(sent.text).toContain('$19 + tax a month to your card ending 4242');
            expect(sent.text).toContain('https://cleffy.io/cancel');
            expect(sent.text).toContain('Full refund if you ask within 14 days of your first charge.');
            expect(sent.text).toContain(`version ${LEGAL_VERSIONS.terms}`);
            expect(sent.text).not.toContain('Charged today');
            expect(sent.html).not.toContain('Charged today');
            expect(h.resend.delivered[0]?.key).toBe(`billing-outbox-${row.id}`);
        }
    });

    it('retries idempotently after a dropped Resend answer without sending a second email', async () => {
        const h = trialRun();
        const row = h.outbox.add('trial_started', { ...TRIAL_STARTED });

        h.resend.dropNextAnswer = true;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(h.resend.delivered).toHaveLength(1);
        expect(row.status).toBe('pending');
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);

        h.outbox.clock = row.dueAt;
        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        expect(row.status).toBe('sent');
        expect(h.resend.delivered).toHaveLength(1);
        expect(h.resend.requests.map((request) => request.key)).toEqual([
            `billing-outbox-${row.id}`,
            `billing-outbox-${row.id}`,
        ]);
    });

    it('reuses the persisted trial-started message across retries even when Stripe payment details change', async () => {
        for (const [firstCard, secondCard, expectedPhrase] of [
            ['4242', '9000', 'to your card ending 4242'],
            [null, '9000', 'will charge $19 + tax a month, and then'],
        ] as const) {
            const h = trialRun();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: firstCard });
            const row = h.outbox.add('trial_started', { ...TRIAL_STARTED });

            h.resend.dropNextAnswer = true;
            expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
            expect(h.resend.delivered).toHaveLength(1);
            expect(row.status).toBe('pending');

            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: secondCard });
            h.outbox.clock = row.dueAt;
            expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
            expect(row.status).toBe('sent');
            expect(h.readTrialSubscription).toHaveBeenCalledTimes(1);
            expect(h.resend.delivered).toHaveLength(1);
            expect(h.resend.requests[0]?.body).toBe(h.resend.requests[1]?.body);
            const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as { text: string };
            expect(sent.text).toContain(expectedPhrase);
            expect(sent.text).not.toContain('9000');
        }
    });

    it('omits the card phrase when the subscription uses a non-card default even if customer has a default card', async () => {
        const cardLast4 = cardLast4Of({
            default_payment_method: { type: 'sepa_debit' },
            customer: { invoice_settings: { default_payment_method: { type: 'card', card: { last4: '1111' } } } },
        });
        const h = trialRun({
            readTrialSubscription: async () => ({ ...TRIAL_SUBSCRIPTION, cardLast4 }),
        });
        h.outbox.add('trial_started', {
            ...TRIAL_STARTED,
            currency: 'eur',
            billingCountry: 'DE',
            recurringAmountMinor: 2100,
        });

        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sent.text).toContain('will charge €21 (VAT included) a month, and then');
        expect(sent.text).not.toContain('card ending');
        expect(sent.text).not.toContain('1111');
    });

    it('re-reads Stripe payment details when the mail budget delays the first send', async () => {
        for (const [window, nextCard, expectedPhrase, forbiddenPhrase] of [
            ['hour', '9000', 'to your card ending 9000', '4242'],
            ['day', '9000', 'to your card ending 9000', '4242'],
            ['hour', null, 'will charge $19 + tax a month, and then', 'card ending'],
        ] as const) {
            const h = trialRun();
            h.counts.set(CONFIRMATION_BUDGET_KEYS[window], h.confirmationDeps.mailBudget[window].limit);
            const row = h.outbox.add('trial_started', { ...TRIAL_STARTED });

            expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
            expect(row.status).toBe('pending');
            expect(row.lastError).toBe('mail budget spent');
            expect(row.payload.renderedMessage).toBeUndefined();
            expect(h.resend.requests).toEqual([]);

            h.counts.clear();
            h.outbox.clock = row.dueAt;
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: nextCard });

            expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
            expect(row.status).toBe('sent');
            expect(h.readTrialSubscription).toHaveBeenCalledTimes(2);
            expect(h.resend.delivered).toHaveLength(1);
            const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as { text: string };
            expect(sent.text).toContain(expectedPhrase);
            expect(sent.text).not.toContain(forbiddenPhrase);
        }
    });

    it('re-reads Stripe after a first-attempt definite Resend rejection, while keeping persisted copy after an unknown outcome', async () => {
        // First attempt definitely rejected (429): Resend never accepted it, so a retry must name the new card.
        const rejectedFirst = trialRun();
        const rejectedRow = rejectedFirst.outbox.add('trial_started', { ...TRIAL_STARTED });
        rejectedFirst.resend.failNext = [429];

        expect(await drainBillingMail(rejectedFirst.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(rejectedRow.lastError).toBe('resend rejected: http_429');
        expect(rejectedRow.payload.renderedMessage).toBeUndefined();
        expect(rejectedFirst.refunds).toEqual([CONFIRMATION_BUDGET_KEYS.hour, CONFIRMATION_BUDGET_KEYS.day]);

        rejectedFirst.outbox.clock = rejectedRow.dueAt;
        rejectedFirst.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: '9000' });
        expect(await drainBillingMail(rejectedFirst.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        expect(rejectedFirst.resend.delivered).toHaveLength(1);
        const sentRejected = JSON.parse(rejectedFirst.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sentRejected.text).toContain('to your card ending 9000');
        expect(sentRejected.text).not.toContain('4242');

        // First attempt unknown (Resend may have accepted 4242), second attempt gets 429: third attempt must still send 4242.
        const unknownThenRejected = trialRun();
        const unknownRow = unknownThenRejected.outbox.add('trial_started', { ...TRIAL_STARTED });
        unknownThenRejected.resend.dropNextAnswer = true;
        expect(await drainBillingMail(unknownThenRejected.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });

        unknownThenRejected.outbox.clock = unknownRow.dueAt;
        unknownThenRejected.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: '9000' });
        unknownThenRejected.resend.failNext = [429];
        expect(await drainBillingMail(unknownThenRejected.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(unknownRow.payload.renderedMessage).toBeDefined();

        unknownThenRejected.outbox.clock = unknownRow.dueAt;
        expect(await drainBillingMail(unknownThenRejected.deps)).toMatchObject({ claimed: 1, sent: 1, retried: 0 });
        expect(unknownThenRejected.readTrialSubscription).toHaveBeenCalledTimes(1);
        expect(unknownThenRejected.resend.delivered).toHaveLength(1);
        const sentUnknown = JSON.parse(unknownThenRejected.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sentUnknown.text).toContain('to your card ending 4242');
    });

    it('returns budget reservations and does not send if the lease is lost or persistence fails', async () => {
        const lost = trialRun({ savePayload: async () => false });
        const lostRow = lost.outbox.add('trial_started', { ...TRIAL_STARTED });

        expect(await drainBillingMail(lost.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(lostRow.status).toBe('pending');
        expect(lostRow.lastError).toBe('lease lost before send');
        expect(lost.refunds).toEqual([CONFIRMATION_BUDGET_KEYS.hour, CONFIRMATION_BUDGET_KEYS.day]);
        expect(lost.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(0);
        expect(lost.counts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(0);
        expect(lost.resend.requests).toEqual([]);

        const failed = trialRun({
            savePayload: async () => {
                throw new Error('db write failed');
            },
        });
        const failedRow = failed.outbox.add('trial_started', { ...TRIAL_STARTED });

        expect(await drainBillingMail(failed.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(failedRow.status).toBe('pending');
        expect(failedRow.lastError).toBe('db write failed');
        expect(failed.refunds).toEqual([CONFIRMATION_BUDGET_KEYS.hour, CONFIRMATION_BUDGET_KEYS.day]);
        expect(failed.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(0);
        expect(failed.counts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(0);
        expect(failed.resend.requests).toEqual([]);
    });

    it('refunds the hourly reservation without persisting or sending if the daily budget check throws', async () => {
        const savePayload = vi.fn<ConfirmationDeps['savePayload']>(async () => true);
        const h = trialRun({
            savePayload,
            checkRateLimit: async (key) => {
                if (key === CONFIRMATION_BUDGET_KEYS.day) {
                    throw new Error('rate limit db timeout');
                }
                h.counts.set(key, (h.counts.get(key) ?? 0) + 1);
                return { ok: true };
            },
        });
        const row = h.outbox.add('trial_started', { ...TRIAL_STARTED });

        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(row.lastError).toBe('rate limit db timeout');
        expect(h.refunds).toEqual([CONFIRMATION_BUDGET_KEYS.hour]);
        expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(0);
        expect(savePayload).not.toHaveBeenCalled();
        expect(h.resend.requests).toEqual([]);
    });

    it('still sends without the card phrase when the subscription is missing or subscriptionId is empty', async () => {
        const missing = trialRun({ readTrialSubscription: async () => 'missing' });
        missing.outbox.add('trial_started', { ...TRIAL_STARTED });
        expect(await drainBillingMail(missing.deps)).toMatchObject({ sent: 1 });
        const sentMissing = JSON.parse(missing.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sentMissing.text).toContain('On Jan 2, Cleffy LLC will charge $19 + tax a month, and then');
        expect(sentMissing.text).not.toContain('card ending');

        const emptySub = trialRun();
        emptySub.outbox.add('trial_started', { ...TRIAL_STARTED, subscriptionId: '' });
        expect(await drainBillingMail(emptySub.deps)).toMatchObject({ sent: 1 });
        expect(emptySub.readTrialSubscription).not.toHaveBeenCalled();
        const sentEmpty = JSON.parse(emptySub.resend.delivered[0]?.body ?? '{}') as { text: string };
        expect(sentEmpty.text).not.toContain('card ending');
    });

    it('turns a transient Stripe read failure into a retry without spending mail budget', async () => {
        const h = trialRun({
            readTrialSubscription: async () => {
                throw new Error('stripe timeout');
            },
        });
        const row = h.outbox.add('trial_started', { ...TRIAL_STARTED });

        expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
        expect(row.status).toBe('pending');
        expect(row.lastError).toBe('stripe timeout');
        expect(h.counts.size).toBe(0);
        expect(h.resend.requests).toEqual([]);
    });

    it('retries without reading Stripe or spending budget when price, currency, trialEnd, or purchasedAt is missing/invalid', async () => {
        for (const bad of [
            { priceId: 'price_unknown' },
            { currency: 'jpy' },
            { trialEnd: '' },
            { trialEnd: 'not-a-date' },
            { purchasedAt: 'not-a-date' },
        ]) {
            const h = trialRun();
            const row = h.outbox.add('trial_started', { ...TRIAL_STARTED, ...bad });
            expect(await drainBillingMail(h.deps)).toMatchObject({ claimed: 1, sent: 0, retried: 1 });
            expect(row.lastError).toMatch(/^lacks /);
            expect(h.readTrialSubscription).not.toHaveBeenCalled();
            expect(h.counts.size).toBe(0);
            expect(h.resend.requests).toEqual([]);
        }
    });

    it('settles no_address as done with an ALERT without reading Stripe or spending budget', async () => {
        const h = trialRun({ emailOfUser: async () => null });
        h.outbox.add('trial_started', { ...TRIAL_STARTED });

        expect(await drainBillingMail(h.deps)).toEqual({ claimed: 1, sent: 0, done: 1, retried: 0 });
        expect(h.confirmationLogs.some((line) => line.startsWith('ALERT'))).toBe(true);
        expect(h.readTrialSubscription).not.toHaveBeenCalled();
        expect(h.counts.size).toBe(0);
        expect(h.resend.requests).toEqual([]);
    });

    describe('trial-ending reminder delivery', () => {
        const reminder: TrialReminderMail = {
            userId: 'teacher-11',
            subscriptionId: 'sub_trial_11',
            priceId: 'price_teacher_monthly',
            currency: 'usd',
            recurringAmountMinor: 2100,
            trialEnd: TRIAL_STARTED.trialEnd,
            firstChargeOn: '2027-01-02',
        };
        const newEnd = '2027-01-10T15:00:00.000Z';
        const reminderRun = () => {
            const h = trialRun();
            h.outbox.clock = Date.parse('2026-12-30T15:00:00.000Z');
            const recipientOfUser = vi.fn<TrialReminderDeps['recipientOfUser']>(async () => ({
                email: 'ada@example.com',
                firstName: 'Ada',
            }));
            const scheduleMail = vi.fn<TrialReminderDeps['scheduleMail']>(async (kind, key, mode, payload, sendAt) => {
                const prior = h.outbox.rows.find((row) => row.kind === kind && row.dedupeKey === key);
                if (prior) {
                    return prior.id;
                }
                const row = h.outbox.add(kind, payload);
                row.dedupeKey = key;
                row.mode = mode;
                row.dueAt = Math.max(h.outbox.clock, Date.parse(sendAt));
                return row.id;
            });
            const deps = { ...h.confirmationDeps, recipientOfUser, scheduleMail };
            h.deps.deliver = (row) => deliverTrialReminder(deps, row);
            return { ...h, recipientOfUser, scheduleMail, drain: () => drainBillingMail(h.deps) };
        };

        it.each([
            ['missing', 'missing'],
            ['active', { ...TRIAL_SUBSCRIPTION, status: 'active' }],
            ['canceled', { ...TRIAL_SUBSCRIPTION, status: 'canceled' }],
            ['incomplete_expired', { ...TRIAL_SUBSCRIPTION, status: 'incomplete_expired' }],
            ['cancelling', { ...TRIAL_SUBSCRIPTION, cancelling: true, trialEnd: newEnd }],
            ['no trial end', { ...TRIAL_SUBSCRIPTION, trialEnd: null }],
        ] as const)('skips %s without spending budget', async (_, snapshot) => {
            const h = reminderRun();
            h.readTrialSubscription.mockResolvedValue(snapshot);
            h.outbox.add('trial_ending_reminder', reminder);
            expect(await h.drain()).toEqual({ claimed: 1, sent: 0, done: 1, retried: 0 });
            expect(h.outbox.rows).toHaveLength(0);
            expect(h.recipientOfUser).not.toHaveBeenCalled();
            expect(h.scheduleMail).not.toHaveBeenCalled();
            expect(h.counts.size).toBe(0);
            expect(h.resend.requests).toEqual([]);
        });

        it('renders the plan the trial switched to', async () => {
            const h = reminderRun();
            h.outbox.add('trial_ending_reminder', { ...reminder, recurringAmountMinor: 1900 });
            h.readTrialSubscription.mockResolvedValue({
                ...TRIAL_SUBSCRIPTION,
                priceId: 'price_teacher_annual',
                amountMinor: 19000,
            });
            expect((await h.drain()).sent).toBe(1);
            const { text } = JSON.parse(h.resend.delivered[0]?.body ?? '{}');
            expect(text).toContain('$190 + tax');
            expect(text).toContain('each year');
            expect(text).not.toContain('each month');
        });

        it('falls back to the new plan price when the live amount is unavailable', async () => {
            const h = reminderRun();
            h.outbox.add('trial_ending_reminder', { ...reminder, currency: 'gbp' });
            h.readTrialSubscription.mockResolvedValue({
                ...TRIAL_SUBSCRIPTION,
                priceId: 'price_teacher_annual',
                amountMinor: null,
            });
            expect((await h.drain()).sent).toBe(1);
            expect(h.resend.delivered[0]?.body).toContain('£180 (VAT included)');
        });

        it('retries an unknown live price without sending the old plan', async () => {
            const h = reminderRun();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, priceId: 'unknown' });
            const row = h.outbox.add('trial_ending_reminder', reminder);
            expect((await h.drain()).retried).toBe(1);
            expect(row.lastError).toBe('lacks a known price');
            expect(h.resend.requests).toEqual([]);
        });

        it('clears the consented date when the trial moves by a partial day', async () => {
            const h = reminderRun();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, trialEnd: '2027-01-03T01:00:00.000Z' });
            h.outbox.add('trial_ending_reminder', reminder);
            expect((await h.drain()).done).toBe(1);
            expect(h.outbox.rows[0]?.payload.firstChargeOn).toBeNull();
        });

        it('replaces a stale message with one due 72 hours before the new end', async () => {
            const h = reminderRun();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, trialEnd: newEnd });
            h.outbox.add('trial_ending_reminder', {
                ...reminder,
                firstChargeOn: '2027-01-03',
                renderedMessage: { subject: 'old', text: 'old', html: 'old' },
            }).mode = 'test';
            expect(await h.drain()).toMatchObject({ done: 1, sent: 0 });
            expect(h.scheduleMail).toHaveBeenCalledExactlyOnceWith(
                'trial_ending_reminder',
                'sub_trial_11:' + newEnd,
                'test',
                { ...reminder, trialEnd: newEnd, firstChargeOn: '2027-01-11' },
                '2027-01-07T15:00:00.000Z',
            );
            expect(h.outbox.rows).toHaveLength(1);
            expect(h.counts.size).toBe(0);
            h.outbox.clock = Date.parse('2027-01-07T14:59:59.999Z');
            expect((await h.drain()).claimed).toBe(0);
            h.outbox.clock += 1;
            expect((await h.drain()).sent).toBe(1);
            expect(h.resend.delivered).toHaveLength(1);
            expect(h.resend.delivered[0]?.body).toContain('Your Cleffy trial ends on Jan 11');
        });

        it('reschedules a zoned reminder onto the shifted local remind date in buyerTimeZone', async () => {
            const h = reminderRun();
            const zone = 'America/Los_Angeles';
            const shiftedEnd = new Date(billingTerms.endOfLocalDate('2027-01-06', zone)).toISOString();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, trialEnd: shiftedEnd });
            h.outbox.add('trial_ending_reminder', {
                ...reminder,
                trialEnd: new Date(billingTerms.endOfLocalDate('2027-01-02', zone)).toISOString(),
                firstChargeOn: '2027-01-02',
                buyerTimeZone: zone,
            }).mode = 'test';

            expect(await h.drain()).toMatchObject({ done: 1, sent: 0 });
            const expectedSendAt = new Date(billingTerms.zonedInstant('2027-01-03', zone, '09:00:00')).toISOString();
            expect(h.scheduleMail).toHaveBeenCalledExactlyOnceWith(
                'trial_ending_reminder',
                'sub_trial_11:' + shiftedEnd,
                'test',
                { ...reminder, trialEnd: shiftedEnd, firstChargeOn: '2027-01-06', buyerTimeZone: zone },
                expectedSendAt,
            );
            const firstCronTickMs = Math.ceil(Date.parse(expectedSendAt) / MINUTE) * MINUTE;
            expect(billingTerms.isoDateInZone(firstCronTickMs, zone)).toBe('2027-01-03');

            h.readTrialSubscription.mockResolvedValue({
                ...TRIAL_SUBSCRIPTION,
                trialEnd: shiftedEnd,
                priceId: 'price_teacher_annual',
                amountMinor: 19_000,
            });
            h.outbox.clock = Date.parse(expectedSendAt) - 1;
            expect((await h.drain()).claimed).toBe(0);
            h.outbox.clock += 1;
            expect(await h.drain()).toMatchObject({ claimed: 1, sent: 1, done: 0, retried: 0 });
            expect(h.resend.delivered).toHaveLength(1);
            const sent = JSON.parse(h.resend.delivered[0]?.body ?? '{}') as {
                subject: string;
                text: string;
                html: string;
            };
            expect(sent.subject).toBe('Your Cleffy trial ends on Jan 6');
            for (const content of [sent.text, sent.html]) {
                expect(content).toContain('Wednesday, Jan 6');
                expect(content).toContain('cancel before Jan 6');
                expect(content).toContain('$190 + tax');
                expect(content).toContain('each year');
            }
        });

        it('schedules only one replacement if the worker loses the settlement', async () => {
            const h = reminderRun();
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, trialEnd: newEnd });
            h.outbox.add('trial_ending_reminder', reminder);
            h.deps.settle = vi.fn(h.deps.settle).mockRejectedValueOnce(new Error('lost settlement'));
            await h.drain();
            h.outbox.clock += 3 * MINUTE;
            expect((await h.drain()).done).toBe(1);
            expect(h.scheduleMail).toHaveBeenCalledTimes(2);
            expect(h.outbox.rows).toHaveLength(1);
            expect(h.outbox.rows[0]?.payload.trialEnd).toBe(newEnd);
        });

        it('sends once for webhook replays before and after delivery', async () => {
            const h = reminderRun();
            const enqueue = () =>
                h.scheduleMail(
                    'trial_ending_reminder',
                    trialReminderKey(reminder.subscriptionId, reminder.trialEnd),
                    'live',
                    reminder,
                    trialReminderSendAt(reminder.trialEnd),
                );
            const id = await enqueue();
            expect(await enqueue()).toBe(id);
            expect((await h.drain()).sent).toBe(1);
            expect(await enqueue()).toBe(id);
            expect((await h.drain()).claimed).toBe(0);
            expect(h.readTrialSubscription).toHaveBeenCalledExactlyOnceWith('live', reminder.subscriptionId);
            expect(h.recipientOfUser).toHaveBeenCalledExactlyOnceWith(reminder.userId);
            expect(h.resend.delivered).toHaveLength(1);
            expect(JSON.parse(h.resend.delivered[0]?.body ?? '{}')).toMatchObject({
                to: ['ada@example.com'],
                subject: 'Your Cleffy trial ends on Jan 2',
                text: expect.stringMatching(/^Hi Ada,[\s\S]*\$21 \+ tax to your card ending 4242/),
            });
        });

        it('rechecks Stripe but retries identical mail after a dropped Resend answer', async () => {
            const h = reminderRun();
            const row = h.outbox.add('trial_ending_reminder', { ...reminder, recurringAmountMinor: null });
            h.recipientOfUser.mockResolvedValueOnce({ email: 'ada@example.com', firstName: null });
            h.resend.dropNextAnswer = true;
            expect((await h.drain()).retried).toBe(1);
            h.outbox.clock = row.dueAt;
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cardLast4: '9999' });
            expect((await h.drain()).sent).toBe(1);
            expect(h.readTrialSubscription).toHaveBeenCalledTimes(2);
            expect(h.resend.delivered).toHaveLength(1);
            expect(h.resend.requests).toHaveLength(2);
            expect(h.resend.requests[1]).toEqual(h.resend.requests[0]);
            expect(h.resend.delivered[0]?.key).toBe('billing-outbox-' + row.id);
            expect(JSON.parse(h.resend.delivered[0]?.body ?? '{}').text).toMatch(/^Hi,[\s\S]*\$19/);
        });

        it('stops retrying a persisted message on cancellation', async () => {
            const h = reminderRun();
            const row = h.outbox.add('trial_ending_reminder', reminder);
            h.resend.dropNextAnswer = true;
            expect((await h.drain()).retried).toBe(1);
            h.outbox.clock = row.dueAt;
            h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, cancelling: true });
            expect((await h.drain()).done).toBe(1);
            expect(h.resend.requests).toHaveLength(1);
            expect(h.counts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);
        });

        it('retries read and scheduling failures before settling the old row', async () => {
            const h = reminderRun();
            const row = h.outbox.add('trial_ending_reminder', reminder);
            h.readTrialSubscription
                .mockRejectedValueOnce(new Error('timeout'))
                .mockResolvedValue({ ...TRIAL_SUBSCRIPTION, trialEnd: newEnd });
            h.scheduleMail.mockRejectedValueOnce(new Error('schedule failed'));
            for (const error of ['timeout', 'schedule failed']) {
                expect((await h.drain()).retried).toBe(1);
                expect(row.lastError).toBe(error);
                h.outbox.clock = row.dueAt;
            }
            expect((await h.drain()).done).toBe(1);
            expect(h.counts.size).toBe(0);
        });

        it('alerts and skips a missing address', async () => {
            const h = reminderRun();
            h.recipientOfUser.mockResolvedValue(null);
            h.outbox.add('trial_ending_reminder', reminder);
            expect((await h.drain()).done).toBe(1);
            expect(h.confirmationLogs[0]).toMatch(/^ALERT/);
            expect(h.counts.size).toBe(0);
        });

        it.each([{ subscriptionId: '' }, { trialEnd: 'invalid' }, { priceId: 'unknown' }, { currency: 'unknown' }])(
            'retries invalid payload %o',
            async (bad) => {
                const h = reminderRun();
                h.readTrialSubscription.mockResolvedValue({ ...TRIAL_SUBSCRIPTION, priceId: null, amountMinor: null });
                const row = h.outbox.add('trial_ending_reminder', { ...reminder, ...bad });
                expect((await h.drain()).retried).toBe(1);
                expect(row.lastError).toMatch(/^lacks /);
                expect(h.counts.size).toBe(0);
            },
        );
    });
});

describe('purchaseMailsFor', () => {
    it('queues only purchase_confirmation unchanged for a paid checkout', () => {
        const entries = purchaseMailsFor(PURCHASE);
        expect(entries).toEqual([
            {
                kind: 'purchase_confirmation',
                dedupeKey: PURCHASE.sessionId,
                payload: PURCHASE,
            },
        ]);
        expect('sendAt' in entries[0]!).toBe(false);
    });

    it('queues only purchase_confirmation for a grant-end purchase and carries firstChargeOn', () => {
        const entries = purchaseMailsFor({ ...PURCHASE, firstChargeOn: '2027-01-09' });
        expect(entries.map((entry) => entry.kind)).toEqual(['purchase_confirmation']);
        expect(entries[0]?.payload.firstChargeOn).toBe('2027-01-09');
    });

    it('queues trial_started and one trial_ending_reminder 72h before trialEnd for a trial checkout', () => {
        const entries = purchaseMailsFor(TRIAL_STARTED);
        expect(entries).toHaveLength(2);
        expect(entries.some((entry) => entry.kind === 'purchase_confirmation')).toBe(false);

        const [started, reminder] = entries;
        expect(started).toEqual({
            kind: 'trial_started',
            dedupeKey: TRIAL_STARTED.sessionId,
            payload: TRIAL_STARTED,
        });
        expect('sendAt' in started!).toBe(false);

        expect(reminder).toEqual({
            kind: 'trial_ending_reminder',
            dedupeKey: trialReminderKey(TRIAL_STARTED.subscriptionId, TRIAL_STARTED.trialEnd),
            payload: {
                userId: TRIAL_STARTED.userId,
                subscriptionId: TRIAL_STARTED.subscriptionId,
                priceId: TRIAL_STARTED.priceId,
                currency: TRIAL_STARTED.currency,
                recurringAmountMinor: TRIAL_STARTED.recurringAmountMinor,
                firstChargeOn: TRIAL_STARTED.firstChargeOn,
                trialEnd: TRIAL_STARTED.trialEnd,
            },
            sendAt: trialReminderSendAt(TRIAL_STARTED.trialEnd),
        });
        expect(Date.parse(reminder!.sendAt!)).toBe(Date.parse(TRIAL_STARTED.trialEnd) - 72 * 60 * 60 * 1000);
        expect(Object.keys(reminder!.payload).sort()).toEqual([
            'currency',
            'firstChargeOn',
            'priceId',
            'recurringAmountMinor',
            'subscriptionId',
            'trialEnd',
            'userId',
        ]);
    });

    it('schedules a zoned trial reminder on the promised local date before the next cron tick (LA midnight replay)', () => {
        const zone = 'America/Los_Angeles';
        const firstChargeOn = '2027-01-02';
        const trialEnd = new Date(billingTerms.endOfLocalDate(firstChargeOn, zone)).toISOString();
        const entries = purchaseMailsFor({
            ...TRIAL_STARTED,
            trialEnd,
            firstChargeOn,
            buyerTimeZone: zone,
        });
        const reminder = entries.find((entry) => entry.kind === 'trial_ending_reminder');
        expect(reminder?.sendAt).toBeDefined();

        const sendAtMs = Date.parse(reminder!.sendAt!);
        const firstCronTickMs = Math.ceil(sendAtMs / MINUTE) * MINUTE;
        const promisedRemindOn = billingTerms.trialRemindOn(firstChargeOn);
        expect(promisedRemindOn).toBe('2026-12-30');
        expect(sendAtMs).toBe(billingTerms.zonedInstant(promisedRemindOn, zone, '09:00:00'));
        expect(billingTerms.isoDateInZone(sendAtMs, zone)).toBe(promisedRemindOn);
        expect(billingTerms.isoDateInZone(firstCronTickMs, zone)).toBe(promisedRemindOn);
        expect(sendAtMs).toBeLessThan(Date.parse(trialEnd));
        expect(reminder!.payload.buyerTimeZone).toBe(zone);
    });

    it.each([
        ['UTC', '2027-01-02', '2026-12-30'],
        ['America/Los_Angeles', '2027-03-16', '2027-03-13'],
        ['America/Los_Angeles', '2027-11-09', '2027-11-06'],
        ['Europe/London', '2027-11-02', '2027-10-30'],
        ['Europe/London', '2027-11-03', '2027-10-31'],
        ['Pacific/Auckland', '2027-01-02', '2026-12-30'],
        ['America/Nuuk', '2026-03-28', '2026-03-25'],
        ['America/Santiago', '2026-04-04', '2026-04-01'],
    ])('delivers the reminder in %s when trial ends %s on local date %s', (zone, firstChargeOn, expectedRemindOn) => {
        const trialEnd = new Date(billingTerms.endOfLocalDate(firstChargeOn, zone)).toISOString();
        const entries = purchaseMailsFor({
            ...TRIAL_STARTED,
            trialEnd,
            firstChargeOn,
            buyerTimeZone: zone,
        });
        const reminder = entries.find((entry) => entry.kind === 'trial_ending_reminder')!;
        const sendAtMs = Date.parse(reminder.sendAt!);
        const firstCronTickMs = Math.ceil(sendAtMs / MINUTE) * MINUTE;
        expect(billingTerms.isoDateInZone(sendAtMs, zone)).toBe(expectedRemindOn);
        expect(billingTerms.isoDateInZone(firstCronTickMs, zone)).toBe(expectedRemindOn);
        expect(sendAtMs).toBe(billingTerms.zonedInstant(expectedRemindOn, zone, '09:00:00'));
    });

    it('falls back to trialEnd - 72h when buyerTimeZone is invalid or omitted', () => {
        const trialEnd = '2027-01-03T07:59:59.000Z';
        expect(trialReminderSendAt(trialEnd)).toBe('2026-12-31T07:59:59.000Z');
        expect(trialReminderSendAt(trialEnd, '2027-01-02', 'Not/AZone')).toBe('2026-12-31T07:59:59.000Z');
        expect(trialReminderSendAt(trialEnd, null, 'America/Los_Angeles')).toBe('2026-12-31T07:59:59.000Z');
    });
});

describe('the outbox wiring', () => {
    const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

    it('records webhook notices into the outbox and sends them after the response', () => {
        const webhook = read('supabase/functions/stripe-webhook/index.ts');
        expect(webhook).toContain('purchaseMailsFor(');
        expect(webhook).toContain('scheduleBillingMail(');
        expect(webhook).not.toContain("enqueueBillingMail('purchase_confirmation'");
        expect(webhook).toContain("enqueueBillingMail('cancellation_confirmation', cancellationMailKey(notice), mode");
        expect(webhook).toContain('drainInBackground()');
        expect(webhook).not.toContain('sendBillingEmail');
    });

    it('never handles customer.subscription.trial_will_end and keeps schedule_billing_mail in billingMailWorker.ts', () => {
        expect(read('supabase/functions/_shared/stripeEvents.ts')).not.toContain(
            'customer.subscription.trial_will_end',
        );
        expect(read('supabase/functions/stripe-webhook/index.ts')).not.toContain(
            'customer.subscription.trial_will_end',
        );

        const functionsRoot = resolve(process.cwd(), 'supabase/functions');
        const tsFiles = readdirSync(functionsRoot, { recursive: true })
            .map((entry) => String(entry))
            .filter((entry) => entry.endsWith('.ts'));
        const callers = tsFiles.filter((file) => read(`supabase/functions/${file}`).includes('schedule_billing_mail'));
        expect(callers).toEqual(['_shared/billingMailWorker.ts']);
    });

    it('sends every billing mail through a share of the mail budget', () => {
        // The only callers of Resend's send in the billing functions:
        // confirmations and the refund request go through sendWithinBudget
        // (billingConfirmation), the cancel link through its own share
        // (billingCancelLink, cancelFlow.ts deliverCancelLink).
        const worker = read('supabase/functions/_shared/billingMailWorker.ts');
        expect(worker).toContain('mailBudget: confirmationMailBudget()');
        expect(worker).toContain('mailBudget: cancelLinkMailBudget()');
        // Every send carries a row-derived Resend Idempotency-Key, through the
        // one shared helper (Codex round 3, new major on #62).
        expect(worker.match(/idempotencyKey: resendIdempotencyKey/g)).toHaveLength(2);
        expect(worker).toContain("case 'trial_started':");
        expect(worker).toContain('deliverTrialStarted(confirmationDeps(), row)');
        expect(worker).toContain('liveSubscriptionOf(');
        expect(worker).toContain('trialPeriodOf(');
        expect(worker).toContain('cardLast4Of(');
        expect(worker).toContain("'resource_missing'");
        expect(worker).toContain('savePayload: saveOutboxPayload');
        expect(worker).toContain(".from('billing_mail_outbox')");
        expect(worker).toContain(".eq('claim_token', row.claimToken)");
        const mail = read('supabase/functions/_shared/billingMail.ts');
        expect(mail).toContain('sendViaResend({');
        expect(mail).toContain('idempotencyKey: options.idempotencyKey');
        expect(mail).not.toMatch(/\bfetch\(/);
        expect(read('supabase/functions/_shared/billingCancelStore.ts')).toContain(
            "mailLimit('billingConfirmation', 'hour', env)",
        );
        const cancel = read('supabase/functions/billing-cancel/index.ts');
        expect(cancel).toContain('sendEmail: sendBillingEmailWithinBudget');
        expect(cancel).toContain('idempotencyKey: resendIdempotencyKey');
        expect(cancel).not.toContain('sendBillingEmail,');
        expect(read('supabase/functions/_shared/cancelFlow.ts')).toMatch(/billing-cancel:global/);
    });

    it('keeps billing_notices through a migrations-first rollout, so the previous webhook loses nothing', () => {
        // Codex round 2, finding 2 on #62. The rollout applies migrations
        // before functions, and until the new stripe-webhook is live the
        // previous one claims each confirmation by inserting into
        // billing_notices -- a dropped table turned every one of those into a
        // swallowed error and an acknowledged event, so the confirmation
        // reached neither path. tests/sql/launch_checkout_fixes.sql 43-48 runs
        // the old claim, duplicate and release against the migrated schema.
        const migrations = readdirSync(resolve(process.cwd(), 'supabase/migrations'))
            .filter((name) => name.endsWith('.sql'))
            .sort();
        const creating = migrations.filter((name) =>
            /create table public\.billing_notices/.test(read(`supabase/migrations/${name}`)),
        );
        expect(creating).toEqual(['20261020160000_checkout_consents_and_self_service_cancel.sql']);
        for (const name of migrations) {
            expect(read(`supabase/migrations/${name}`), name).not.toMatch(/drop\s+table[^;]*billing_notices/i);
        }
        // The new functions never touch it, so the later migration that drops
        // it (SETUP_SUPABASE.md, "Billing mail rollout") is safe once they are live.
        for (const path of [
            'supabase/functions/stripe-webhook/index.ts',
            'supabase/functions/_shared/billingMail.ts',
            'supabase/functions/_shared/billingMailWorker.ts',
            'supabase/functions/billing-cancel/index.ts',
        ]) {
            expect(read(path), path).not.toContain('billing_notices');
        }
        expect(read('SETUP_SUPABASE.md')).toContain('drop table if exists public.billing_notices;');
    });

    it('has a retry path the cron can reach, behind a shared secret', () => {
        const fn = read('supabase/functions/billing-mail-outbox/index.ts');
        expect(fn).toContain("req.headers.get('x-billing-outbox-secret')");
        expect(fn).toContain("Deno.env.get('BILLING_OUTBOX_SECRET')");
        expect(read('supabase/config.toml')).toMatch(/\[functions\.billing-mail-outbox\]\s*\nverify_jwt = false/);
        const migration = read('supabase/migrations/20261020160200_billing_mail_outbox.sql');
        expect(migration).toContain("'x-billing-outbox-secret', v_secret");
        expect(migration).toMatch(/cron\.schedule \('billing-mail-outbox'/);
        expect(migration).toMatch(/for update skip locked/);
    });
});
