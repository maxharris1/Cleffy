import type * as BillingTerms from './billingTerms.ts';
import type { LEGAL_VERSIONS } from './legalVersions.ts';
import type { MailWindow } from './mailBudget.ts';
import type { CancellationNotice, PurchaseNotice } from './stripeEvents.ts';
import type { StripeMode } from './stripeMode.ts';

/**
 * Delivering billing mail from the durable outbox (`billing_mail_outbox`,
 * migration 20261020160200) -- the half of Codex findings 3 and 4 on #62 that
 * runs after nobody is waiting on an answer.
 *
 * The webhook and /cancel only WRITE mail down; this sends it. Each row is
 * claimed under an expiring lease, delivered, and settled as one of:
 *
 *  * `sent`  -- it went out;
 *  * `done`  -- handled, nothing to send (a cancel link for an address with no
 *               subscription, an account deleted since the purchase);
 *  * `expired` -- a cancel link whose hour ran out before it could go: never
 *               sent, settled for good (migration 20261020160300);
 *  * `retry` -- not yet (Resend refused it or is unconfigured, Resend may or
 *               may not have taken it, the mail budget is spent, a read
 *               failed), due again after a backoff. Every attempt at a row
 *               carries the same Resend Idempotency-Key, so a retry of a
 *               mail Resend did take is not a second email.
 *
 * Nothing is dropped quietly. A confirmation is retried until it goes out, and
 * every retry past ALERT_AFTER_ATTEMPTS logs an ALERT line, which is what the
 * error log watches for; the only confirmation settled unsent is one whose
 * account no longer exists, and that is an ALERT too.
 *
 * NO runtime imports, for the reason checkoutFlow.ts gives: everything doing I/O
 * arrives in `deps`, and billingMailWorker.ts is the Deno wiring.
 */

export type OutboxKind =
    | 'purchase_confirmation'
    | 'cancellation_confirmation'
    | 'cancel_link'
    | 'trial_started'
    | 'trial_ending_reminder'
    | 'access_grant_invite'
    | 'access_ending_reminder';

export interface OutboxRow {
    id: string;
    kind: OutboxKind;
    mode: StripeMode;
    payload: Record<string, unknown>;
    /** Including the claim that handed this row over. */
    attempts: number;
    claimToken: string;
    createdAt: string;
    /** A cancel link's expiry, fixed when it was asked for (migration 20261020160300); null for the rest. */
    linkExpiresAt: string | null;
}

export type Delivery =
    | { outcome: 'sent' }
    | { outcome: 'done'; reason: string }
    /** A cancel link past its expiry: nothing sent, never retried. */
    | { outcome: 'expired'; reason: string }
    | {
          outcome: 'retry';
          reason: string;
          afterMs?: number;
          /** Resend may have sent it (resendDelivery.ts `unknown`); its share of the budget was kept. */
          uncertain?: true;
      };

/**
 * One send's result, as resendDelivery.ts sendViaResend places it: `sent`,
 * `rejected` (certainly not sent) or `unknown` (may have been). Declared here
 * rather than imported, for the reason below.
 */
export interface SendResult {
    outcome: 'sent' | 'rejected' | 'unknown';
    reason: string;
    /** On a 429: how long Resend asked us to wait. */
    retryAfterMs?: number;
}

/**
 * The outbox name in this outbox's Resend idempotency keys:
 * `billing-outbox-<row id>`, the same on every retry of a row.
 */
export const BILLING_OUTBOX_KEY = 'billing-outbox';

/** How long a worker may hold a row before another may take it (claim_billing_mail). */
export const OUTBOX_LEASE = '2 minutes';
/** Rows per claim, and claims per drain: a drain is bounded however much is queued. */
export const OUTBOX_BATCH = 10;
export const OUTBOX_MAX_ROUNDS = 5;
/** Past this many attempts, every further retry of a row is an ALERT. */
export const ALERT_AFTER_ATTEMPTS = 5;

export interface OutboxDeps {
    /** `retryDelayMs` from retryDelay.ts. This file cannot import it: Deno wants `.ts` and vitest does not. */
    retryDelayMs: (attempts: number) => number;
    claim: (limit: number) => Promise<OutboxRow[]>;
    /** False when the lease was taken over meanwhile; the row is then the new holder's. */
    settle: (row: OutboxRow, delivery: Delivery, retryAfterMs: number) => Promise<boolean>;
    deliver: (row: OutboxRow) => Promise<Delivery>;
    log: (message: string) => void;
    logError: (code: string, err: unknown) => void;
}

export interface DrainSummary {
    claimed: number;
    sent: number;
    done: number;
    retried: number;
}

/** Sends what is due. Never throws: a row it could not settle is retaken when its lease runs out. */
export const drainBillingMail = async (deps: OutboxDeps): Promise<DrainSummary> => {
    const summary: DrainSummary = { claimed: 0, sent: 0, done: 0, retried: 0 };
    for (let round = 0; round < OUTBOX_MAX_ROUNDS; round += 1) {
        let rows: OutboxRow[];
        try {
            rows = await deps.claim(OUTBOX_BATCH);
        } catch (err) {
            deps.logError('billing_outbox_claim_failed', err);
            return summary;
        }
        summary.claimed += rows.length;
        for (const row of rows) {
            let delivery: Delivery;
            try {
                delivery = await deps.deliver(row);
            } catch (err) {
                delivery = { outcome: 'retry', reason: err instanceof Error ? err.message : String(err) };
            }
            const retryAfterMs =
                delivery.outcome === 'retry' ? (delivery.afterMs ?? deps.retryDelayMs(row.attempts)) : 0;
            if (delivery.outcome === 'retry') {
                summary.retried += 1;
                const line = `billing mail ${row.kind} ${row.id}: attempt ${row.attempts} ${delivery.uncertain ? 'outcome unknown' : 'not sent'} (${delivery.reason})`;
                // A cancel link waiting for the budget is the system working;
                // a confirmation that keeps failing is a human's problem.
                deps.log(row.kind !== 'cancel_link' && row.attempts >= ALERT_AFTER_ATTEMPTS ? `ALERT ${line}` : line);
            } else if (delivery.outcome === 'sent') {
                summary.sent += 1;
            } else if (delivery.outcome === 'expired') {
                summary.done += 1;
                deps.log(`billing mail ${row.kind} ${row.id}: attempt ${row.attempts} not sent (${delivery.reason})`);
            } else {
                summary.done += 1;
            }
            try {
                if (!(await deps.settle(row, delivery, retryAfterMs))) {
                    deps.log(`billing mail ${row.kind} ${row.id}: lease taken over before it was settled`);
                }
            } catch (err) {
                deps.logError('billing_outbox_settle_failed', err);
            }
        }
        if (rows.length < OUTBOX_BATCH) {
            break;
        }
    }
    return summary;
};

/** What the webhook writes down for a purchase: the notice and the versions the buyer consented under. */
export interface PurchaseMail extends PurchaseNotice {
    /** From the consent record; null falls back to the versions this deployment publishes. */
    termsVersion: string | null;
    refundsVersion: string | null;
    /** The consent's amount_minor: the regular price each renewal charges. */
    recurringAmountMinor: number | null;
}

export interface TrialStartedMail extends PurchaseMail {
    trialEnd: string;
}

export type TrialReminderMail = Pick<
    TrialStartedMail,
    | 'userId'
    | 'subscriptionId'
    | 'priceId'
    | 'currency'
    | 'recurringAmountMinor'
    | 'trialEnd'
    | 'firstChargeOn'
    | 'buyerTimeZone'
>;

export interface PurchaseMailEntry {
    kind: OutboxKind;
    dedupeKey: string;
    payload: Record<string, unknown>;
    sendAt?: string;
}

export interface TrialSubscriptionSnapshot {
    status: string;
    cancelling: boolean;
    trialEnd: string | null;
    priceId: string | null;
    amountMinor: number | null;
    cardLast4: string | null;
}

export interface ExpandedPaymentMethodLike {
    type?: string | null;
    card?: { last4?: string | null } | null;
}

export interface ExpandedSourceLike {
    object?: string | null;
    type?: string | null;
    last4?: string | null;
    card?: { last4?: string | null } | null;
}

export interface ExpandedCustomerLike {
    deleted?: unknown;
    invoice_settings?: {
        default_payment_method?: string | ExpandedPaymentMethodLike | null;
    } | null;
    default_source?: string | ExpandedSourceLike | null;
}

export interface ExpandedSubscriptionCardSource {
    default_payment_method?: string | ExpandedPaymentMethodLike | null;
    default_source?: string | ExpandedSourceLike | null;
    customer?: string | ExpandedCustomerLike | null;
}

const hasPaymentRef = (value: unknown): boolean => {
    if (typeof value === 'string') {
        return value.trim().length > 0;
    }
    return value !== null && typeof value === 'object';
};

const validLast4 = (value: unknown): string | null => {
    const last4 = typeof value === 'string' ? value.trim() : '';
    return /^\d{4}$/.test(last4) ? last4 : null;
};

const last4FromPaymentMethod = (pm: string | ExpandedPaymentMethodLike | null | undefined): string | null => {
    if (!pm || typeof pm !== 'object') {
        return null;
    }
    if (pm.type != null && pm.type !== 'card') {
        return null;
    }
    return validLast4(pm.card?.last4);
};

const last4FromSource = (source: string | ExpandedSourceLike | null | undefined): string | null => {
    if (!source || typeof source !== 'object') {
        return null;
    }
    if (source.object === 'card') {
        return validLast4(source.last4);
    }
    if (source.object === 'source' && source.type === 'card') {
        return validLast4(source.card?.last4);
    }
    return null;
};

export const cardLast4Of = (sub: ExpandedSubscriptionCardSource | null | undefined): string | null => {
    if (!sub) {
        return null;
    }
    if (hasPaymentRef(sub.default_payment_method)) {
        return last4FromPaymentMethod(sub.default_payment_method);
    }
    if (hasPaymentRef(sub.default_source)) {
        return last4FromSource(sub.default_source);
    }
    const customer = sub.customer;
    if (!customer || typeof customer !== 'object' || customer.deleted === true) {
        return null;
    }
    const customerPm = customer.invoice_settings?.default_payment_method;
    if (hasPaymentRef(customerPm)) {
        return last4FromPaymentMethod(customerPm);
    }
    if (hasPaymentRef(customer.default_source)) {
        return last4FromSource(customer.default_source);
    }
    return null;
};

export type CancellationMail = CancellationNotice;

/** What sending inside a share of the mail budget needs (sendWithinBudget). */
export interface BudgetedSendDeps {
    checkRateLimit: (
        key: string,
        limit: number,
        windowMs: number,
    ) => Promise<{ ok: true } | { ok: false; retryAfterSec: number }>;
    refundRateLimit: (key: string) => Promise<void>;
    /** mailLimit('billingConfirmation', …) from mailBudget.ts. */
    mailBudget: { hour: MailWindow; day: MailWindow };
    /** billingMail.ts sendBillingEmail: Resend, with the Idempotency-Key it is given. */
    sendEmail: (to: string, message: BillingTerms.BillingEmail, options: BillingSendOptions) => Promise<SendResult>;
    /** resendDelivery.ts resendIdempotencyKey, handed in so this module has no runtime imports. */
    idempotencyKey: (outbox: string, rowId: string) => string;
}

export interface BillingSendOptions {
    fromName?: string;
    replyTo?: string;
    tag: string;
    /** The same on every attempt at this one mail, so Resend sends it at most once. */
    idempotencyKey: string;
}

export interface ConfirmationDeps extends BudgetedSendDeps {
    emailOfUser: (userId: string) => Promise<string | null>;
    slotForPrice: (priceId: string) => BillingTerms.PlanSlot | null;
    storefrontOrigin: (mode: StripeMode) => string;
    readTrialSubscription: (mode: StripeMode, subscriptionId: string) => Promise<TrialSubscriptionSnapshot | 'missing'>;
    /** Saves the row's payload under its active lease before the first send; false if the lease was lost. */
    savePayload: (row: OutboxRow, payload: Record<string, unknown>) => Promise<boolean>;
    terms: Pick<
        typeof BillingTerms,
        | 'purchaseConfirmationEmail'
        | 'trialStartedEmail'
        | 'trialReminderEmail'
        | 'cancellationConfirmationEmail'
        | 'PLAN_NAMES'
        | 'PLAN_INTERVALS'
        | 'CURRENCIES'
        | 'PLAN_PRICES'
    >;
    /** _shared/legalVersions.ts: what an email names when no consent recorded the versions. */
    legalVersions: Pick<typeof LEGAL_VERSIONS, 'terms' | 'refunds'>;
    log: (message: string) => void;
}

export interface TrialReminderDeps extends ConfirmationDeps {
    recipientOfUser: (userId: string) => Promise<{ email: string | null; firstName: string | null } | null>;
    scheduleMail: (
        kind: OutboxKind,
        dedupeKey: string,
        mode: StripeMode,
        payload: Record<string, unknown>,
        sendAt: string,
    ) => Promise<string>;
}

/** The limiter keys the confirmations' share of the mail budget is counted under. */
export const CONFIRMATION_BUDGET_KEYS = {
    hour: 'billing-confirmation:global',
    day: 'billing-confirmation:global-day',
} as const;

export interface BudgetedSendHooks {
    /** Runs after both budget checks pass and before sendEmail; false aborts without sending (lease lost). */
    beforeSend?: () => Promise<boolean>;
    /** Runs after a definite rejection and budget refund (e.g. to clear a newly persisted message). */
    onRejected?: () => Promise<void>;
}

/**
 * Sends billing mail inside the confirmations' share of the mail budget
 * (`billingConfirmation` in mailBudget.ts), so no billing mail goes out past
 * the project's 60/hour and 300/day (Codex round 2, cross-PR finding 1): the
 * purchase and cancellation confirmations here, and billing-cancel's refund
 * request to support. A spent window sends nothing and answers `retry` with
 * when it reopens -- an outbox row waits for it rather than being dropped.
 *
 * What was counted is handed back ONLY when Resend certainly sent nothing
 * (`rejected`). When it may have (`unknown`: the connection dropped after
 * Resend had the request, a timeout, a 5xx), the reservation is kept and the
 * row retried with the same Idempotency-Key, which Resend answers without
 * sending again (Codex round 3, new major on #62): refunding it let an
 * accepted email go uncounted and its retry mail the customer twice.
 *
 * Every attempt reserves its own place, a retry after an `unknown` included.
 * That can count one email twice, but never counts a real send zero times: a
 * retry whose first attempt never reached Resend sends now, in this window,
 * and only a reservation made now keeps this window under its ceiling.
 */
export const sendWithinBudget = async (
    deps: BudgetedSendDeps,
    to: string,
    message: BillingTerms.BillingEmail,
    options: BillingSendOptions,
    hooks?: BudgetedSendHooks,
): Promise<Delivery> => {
    const counted: string[] = [];
    const handBack = async () => {
        await Promise.all(counted.map((key) => deps.refundRateLimit(key).catch(() => undefined)));
    };
    for (const window of ['hour', 'day'] as const) {
        const key = CONFIRMATION_BUDGET_KEYS[window];
        let gate: { ok: true } | { ok: false; retryAfterSec: number };
        try {
            gate = await deps.checkRateLimit(key, deps.mailBudget[window].limit, deps.mailBudget[window].windowMs);
        } catch (err) {
            await handBack();
            throw err;
        }
        if (!gate.ok) {
            await handBack();
            return {
                outcome: 'retry',
                reason: 'mail budget spent',
                afterMs: Math.max(60, gate.retryAfterSec) * 1000,
            };
        }
        counted.push(key);
    }
    if (hooks?.beforeSend) {
        let ready: boolean;
        try {
            ready = await hooks.beforeSend();
        } catch (err) {
            await handBack();
            throw err;
        }
        if (!ready) {
            await handBack();
            return { outcome: 'retry', reason: 'lease lost before send' };
        }
    }
    const sent = await deps.sendEmail(to, message, options);
    if (sent.outcome === 'sent') {
        return { outcome: 'sent' };
    }
    if (sent.outcome === 'rejected') {
        await handBack();
        if (hooks?.onRejected) {
            await hooks.onRejected().catch(() => undefined);
        }
        return {
            outcome: 'retry',
            reason: `resend rejected: ${sent.reason}`,
            ...(sent.retryAfterMs !== undefined ? { afterMs: Math.max(60_000, sent.retryAfterMs) } : {}),
        };
    }
    // `unknown`, or anything else: it may be out. Keep what was counted.
    return { outcome: 'retry', reason: `resend unknown: ${sent.reason}`, uncertain: true };
};

/**
 * sendWithinBudget for mail sent from a request rather than the outbox
 * (billing-cancel's refund request to support), answered as a SendResult: a
 * spent budget is `rejected` (nothing went), a send Resend may have taken is
 * `unknown` and keeps its reservation.
 */
export const sendRequestMailWithinBudget = async (
    deps: BudgetedSendDeps,
    to: string,
    message: BillingTerms.BillingEmail,
    options: BillingSendOptions,
): Promise<SendResult> => {
    const delivery = await sendWithinBudget(deps, to, message, options);
    if (delivery.outcome === 'sent') {
        return { outcome: 'sent', reason: 'sent' };
    }
    const reason = delivery.reason;
    return { outcome: delivery.outcome === 'retry' && delivery.uncertain ? 'unknown' : 'rejected', reason };
};

const noAddress = (deps: ConfirmationDeps, row: OutboxRow, userId: string): Delivery => {
    deps.log(`ALERT billing mail ${row.kind} ${row.id}: account ${userId} has no address; not sent`);
    return { outcome: 'done', reason: 'no_address' };
};

/**
 * The address, or the answer for a confirmation that has nobody to go to. Read
 * at send time so a changed address gets the mail; a read that FAILS throws,
 * which the drain turns into a retry.
 */
const recipient = async (deps: ConfirmationDeps, row: OutboxRow, userId: string): Promise<string | Delivery> => {
    const email = await deps.emailOfUser(userId);
    return email || noAddress(deps, row, userId);
};

const persistedMessageOf = (payload: Record<string, unknown>): BillingTerms.BillingEmail | null => {
    const raw = payload.renderedMessage as Record<string, unknown> | null | undefined;
    if (
        !raw ||
        typeof raw !== 'object' ||
        typeof raw.subject !== 'string' ||
        !raw.subject ||
        typeof raw.text !== 'string' ||
        !raw.text ||
        typeof raw.html !== 'string' ||
        !raw.html
    ) {
        return null;
    }
    return { subject: raw.subject, text: raw.text, html: raw.html };
};

const withoutRenderedMessage = (payload: Record<string, unknown>): Record<string, unknown> => {
    const rest = { ...payload };
    delete rest.renderedMessage;
    return rest;
};

const deliverConfirmation = async (
    deps: ConfirmationDeps,
    row: OutboxRow,
    to: string,
    tag: string,
    build: () => Promise<BillingTerms.BillingEmail | Delivery> | BillingTerms.BillingEmail | Delivery,
): Promise<Delivery> => {
    const persisted = persistedMessageOf(row.payload);
    let message: BillingTerms.BillingEmail;
    if (persisted) {
        message = persisted;
    } else {
        const built = await build();
        if ('outcome' in built) {
            return built;
        }
        message = built;
    }
    const basePayload = withoutRenderedMessage(row.payload);
    return sendWithinBudget(
        deps,
        to,
        message,
        {
            tag,
            idempotencyKey: deps.idempotencyKey(BILLING_OUTBOX_KEY, row.id),
        },
        persisted
            ? undefined
            : {
                  beforeSend: () => deps.savePayload(row, { ...basePayload, renderedMessage: message }),
                  onRejected: async () => {
                      await deps.savePayload(row, basePayload);
                  },
              },
    );
};

export const deliverPurchaseConfirmation = async (deps: ConfirmationDeps, row: OutboxRow): Promise<Delivery> => {
    const mail = row.payload as unknown as PurchaseMail;
    const to = await recipient(deps, row, mail.userId);
    if (typeof to !== 'string') {
        return to;
    }
    return deliverConfirmation(deps, row, to, 'purchase_confirmation', () => {
        const slot = mail.priceId ? deps.slotForPrice(mail.priceId) : null;
        const currency = (deps.terms.CURRENCIES as readonly string[]).includes(mail.currency ?? '')
            ? (mail.currency as BillingTerms.Currency)
            : null;
        if (!slot || !currency || mail.amountTotalMinor === null) {
            // A price or currency this deployment does not know is configuration a
            // human can fix, so the mail waits for it rather than going unsent.
            return {
                outcome: 'retry',
                reason: `lacks ${[!slot && 'a known price', !currency && 'a known currency', mail.amountTotalMinor === null && 'an amount'].filter(Boolean).join(', ')}`,
            };
        }
        return deps.terms.purchaseConfirmationEmail({
            planName: deps.terms.PLAN_NAMES[slot],
            interval: deps.terms.PLAN_INTERVALS[slot],
            currency,
            amountTotalMinor: mail.amountTotalMinor,
            amountTaxMinor: mail.amountTaxMinor,
            // What the buyer consented to renew at, else this deployment's price
            // for the plan; distinct from today's charge, which a promotion code
            // may have discounted.
            recurringAmountMinor: mail.recurringAmountMinor ?? deps.terms.PLAN_PRICES[slot][currency],
            amountDiscountMinor: mail.amountDiscountMinor ?? null,
            firstChargeOn: mail.firstChargeOn ?? null,
            renewsAtMs: mail.renewsAt ? Date.parse(mail.renewsAt) : null,
            purchasedAtMs: Date.parse(mail.purchasedAt),
            origin: deps.storefrontOrigin(row.mode),
            // What the buyer agreed to, not what this deployment publishes now
            // (Codex minor 2 on #62): a policy updated between Checkout and
            // completion must not rewrite the version their email names.
            termsVersion: mail.termsVersion ?? deps.legalVersions.terms,
            refundsVersion: mail.refundsVersion ?? deps.legalVersions.refunds,
        });
    });
};

export const deliverTrialStarted = async (deps: ConfirmationDeps, row: OutboxRow): Promise<Delivery> => {
    const mail = row.payload as unknown as TrialStartedMail;
    const to = await recipient(deps, row, mail.userId);
    if (typeof to !== 'string') {
        return to;
    }
    return deliverConfirmation(deps, row, to, 'trial_started', async () => {
        const slot = mail.priceId ? deps.slotForPrice(mail.priceId) : null;
        const currency = (deps.terms.CURRENCIES as readonly string[]).includes(mail.currency ?? '')
            ? (mail.currency as BillingTerms.Currency)
            : null;
        const trialEndMs = typeof mail.trialEnd === 'string' ? Date.parse(mail.trialEnd) : Number.NaN;
        const startedAtMs = typeof mail.purchasedAt === 'string' ? Date.parse(mail.purchasedAt) : Number.NaN;
        if (!slot || !currency || !Number.isFinite(trialEndMs) || !Number.isFinite(startedAtMs)) {
            return {
                outcome: 'retry',
                reason: `lacks ${[
                    !slot && 'a known price',
                    !currency && 'a known currency',
                    !Number.isFinite(trialEndMs) && 'a trial end date',
                    !Number.isFinite(startedAtMs) && 'a start date',
                ]
                    .filter(Boolean)
                    .join(', ')}`,
            };
        }
        const sub = mail.subscriptionId ? await deps.readTrialSubscription(row.mode, mail.subscriptionId) : 'missing';
        const cardLast4 = sub === 'missing' ? null : sub.cardLast4;
        return deps.terms.trialStartedEmail({
            planName: deps.terms.PLAN_NAMES[slot],
            interval: deps.terms.PLAN_INTERVALS[slot],
            currency,
            recurringAmountMinor: mail.recurringAmountMinor ?? deps.terms.PLAN_PRICES[slot][currency],
            trialEndMs,
            chargeOn: mail.firstChargeOn ?? null,
            startedAtMs,
            cardLast4,
            origin: deps.storefrontOrigin(row.mode),
            termsVersion: mail.termsVersion ?? deps.legalVersions.terms,
            refundsVersion: mail.refundsVersion ?? deps.legalVersions.refunds,
        });
    });
};

export const trialReminderKey = (subscriptionId: string, trialEnd: string): string => `${subscriptionId}:${trialEnd}`;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const REMINDER_LOCAL_HOUR = 9;

const isValidTimeZone = (zone: string): boolean => {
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

const parseIsoDateUtc = (iso: string): number | null => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!match) {
        return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const ms = Date.UTC(year, month - 1, day);
    const date = new Date(ms);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return null;
    }
    return ms;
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

const isoDateInZone = (epochMs: number, zone: string): string => {
    const parts = formatZonedParts(epochMs, zone, false);
    return `${readDatePart(parts, 'year').padStart(4, '0')}-${readDatePart(parts, 'month').padStart(2, '0')}-${readDatePart(parts, 'day').padStart(2, '0')}`;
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

const zonedReminderInstant = (firstChargeOn: string, zone: string): number | null => {
    if (!isValidTimeZone(zone)) {
        return null;
    }
    const chargeDateUtc = parseIsoDateUtc(firstChargeOn);
    if (chargeDateUtc === null) {
        return null;
    }
    const targetAsUtc = chargeDateUtc - 3 * DAY_MS + REMINDER_LOCAL_HOUR * HOUR_MS;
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

export const trialReminderSendAt = (
    trialEnd: string,
    firstChargeOn?: string | null,
    buyerTimeZone?: string | null,
): string => {
    if (typeof firstChargeOn === 'string' && typeof buyerTimeZone === 'string') {
        const zoned = zonedReminderInstant(firstChargeOn, buyerTimeZone);
        if (zoned !== null) {
            return new Date(zoned).toISOString();
        }
    }
    return new Date(Date.parse(trialEnd) - 3 * DAY_MS).toISOString();
};

export const purchaseMailsFor = (mail: PurchaseMail): PurchaseMailEntry[] => {
    const { trialEnd } = mail;
    if (!trialEnd) {
        return [{ kind: 'purchase_confirmation', dedupeKey: mail.sessionId, payload: { ...mail } }];
    }
    const started: TrialStartedMail = { ...mail, trialEnd };
    const reminder: TrialReminderMail = {
        userId: mail.userId,
        subscriptionId: mail.subscriptionId,
        priceId: mail.priceId,
        currency: mail.currency,
        recurringAmountMinor: mail.recurringAmountMinor,
        firstChargeOn: mail.firstChargeOn,
        trialEnd,
        ...(mail.buyerTimeZone && isValidTimeZone(mail.buyerTimeZone) ? { buyerTimeZone: mail.buyerTimeZone } : {}),
    };
    return [
        { kind: 'trial_started', dedupeKey: mail.sessionId, payload: { ...started } },
        {
            kind: 'trial_ending_reminder',
            dedupeKey: trialReminderKey(mail.subscriptionId, trialEnd),
            payload: { ...reminder },
            sendAt: trialReminderSendAt(trialEnd, mail.firstChargeOn, mail.buyerTimeZone),
        },
    ];
};

export const deliverTrialReminder = async (deps: TrialReminderDeps, row: OutboxRow): Promise<Delivery> => {
    const mail = row.payload as TrialReminderMail;
    if (typeof mail.subscriptionId !== 'string' || !mail.subscriptionId.trim()) {
        return { outcome: 'retry', reason: 'lacks a subscription id' };
    }
    const trialEndMs = typeof mail.trialEnd === 'string' ? Date.parse(mail.trialEnd) : Number.NaN;
    if (!Number.isFinite(trialEndMs)) {
        return { outcome: 'retry', reason: 'lacks a trial end date' };
    }

    const sub = await deps.readTrialSubscription(row.mode, mail.subscriptionId);
    if (sub === 'missing' || sub.status !== 'trialing') {
        return { outcome: 'done', reason: 'not_trialing' };
    }
    if (sub.cancelling) {
        return { outcome: 'done', reason: 'cancelling' };
    }
    if (!sub.trialEnd) {
        return { outcome: 'done', reason: 'no_trial_end' };
    }
    const shiftMs = Date.parse(sub.trialEnd) - trialEndMs;
    if (shiftMs !== 0) {
        const firstChargeOn =
            typeof mail.buyerTimeZone === 'string' && isValidTimeZone(mail.buyerTimeZone)
                ? isoDateInZone(Date.parse(sub.trialEnd), mail.buyerTimeZone)
                : mail.firstChargeOn && shiftMs % DAY_MS === 0
                  ? new Date(Date.parse(mail.firstChargeOn) + shiftMs).toISOString().slice(0, 10)
                  : null;
        await deps.scheduleMail(
            'trial_ending_reminder',
            trialReminderKey(mail.subscriptionId, sub.trialEnd),
            row.mode,
            { ...withoutRenderedMessage(row.payload), trialEnd: sub.trialEnd, firstChargeOn },
            trialReminderSendAt(sub.trialEnd, firstChargeOn, mail.buyerTimeZone),
        );
        return { outcome: 'done', reason: 'rescheduled' };
    }

    const user = await deps.recipientOfUser(mail.userId);
    if (!user?.email) {
        return noAddress(deps, row, mail.userId);
    }
    return deliverConfirmation(deps, row, user.email, 'trial_ending_reminder', () => {
        const priceId = sub.priceId ?? mail.priceId;
        const slot = priceId ? deps.slotForPrice(priceId) : null;
        const currency = deps.terms.CURRENCIES.find((code) => code === mail.currency);
        if (!slot || !currency) {
            return { outcome: 'retry', reason: !slot ? 'lacks a known price' : 'lacks a known currency' };
        }
        const amountMinor = priceId === mail.priceId ? mail.recurringAmountMinor : sub.amountMinor;
        return deps.terms.trialReminderEmail({
            firstName: user.firstName,
            planName: deps.terms.PLAN_NAMES[slot],
            trialEndMs,
            chargeOn: mail.firstChargeOn ?? null,
            interval: deps.terms.PLAN_INTERVALS[slot],
            currency,
            amountMinor: amountMinor ?? deps.terms.PLAN_PRICES[slot][currency],
            cardLast4: sub.cardLast4,
        });
    });
};

export const deliverCancellationConfirmation = async (deps: ConfirmationDeps, row: OutboxRow): Promise<Delivery> => {
    const mail = row.payload as unknown as CancellationMail;
    const to = await recipient(deps, row, mail.userId);
    if (typeof to !== 'string') {
        return to;
    }
    return deliverConfirmation(deps, row, to, 'cancellation_confirmation', () => {
        const slot = mail.priceId ? deps.slotForPrice(mail.priceId) : null;
        return deps.terms.cancellationConfirmationEmail({
            planName: slot ? deps.terms.PLAN_NAMES[slot] : null,
            cancelledAtMs: Date.parse(mail.cancelledAt),
            endsAtMs: mail.endsAt ? Date.parse(mail.endsAt) : null,
            origin: deps.storefrontOrigin(row.mode),
        });
    });
};

/** The outbox key for a cancellation: one confirmation per subscription per end date. */
export const cancellationMailKey = (notice: CancellationNotice): string =>
    `${notice.subscriptionId}:${notice.endsAt ?? 'open'}`;

export type AccessGrantTier = 'teacher' | 'personal';

export interface AccessGrantInviteMail {
    grantId: string;
    email: string;
    firstName: string | null;
    tier: AccessGrantTier;
    days: number;
    link: string;
    tokenExpiresAt: string;
}

export interface AccessGrantInviteEmailInput {
    email: string;
    firstName: string | null;
    tier: AccessGrantTier;
    days: number;
    link: string;
    tokenExpiresAt: string | number;
}

export interface AccessGrantInviteDeps extends BudgetedSendDeps {
    replyTo?: string;
    now?: () => number;
    scrubPayload: (row: OutboxRow, payload: Record<string, unknown>) => Promise<boolean>;
    log: (message: string) => void;
}

export interface AccessGrantReminderMail {
    grantId: string;
    daysBefore: 14 | 3;
}

export interface AccessGrantReminderEmailInput {
    firstName: string | null;
    tier: AccessGrantTier;
    endsAt: string | number;
    accountUrl: string;
}

export interface AccessGrantReminderGrant {
    userId: string;
    tier: AccessGrantTier;
    firstName: string | null;
    endsAt: string;
    revokedAt: string | null;
    endedProcessedAt: string | null;
}

export interface AccessGrantReminderDeps extends BudgetedSendDeps {
    readGrant: (grantId: string) => Promise<AccessGrantReminderGrant | null>;
    hasLiveSubscription: (userId: string) => Promise<boolean>;
    recipientOfUser: (userId: string) => Promise<{ email: string | null; firstName: string | null } | null>;
    appUrl: string;
    replyTo?: string;
    now?: () => number;
    log: (message: string) => void;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const escapeHtml = (value: string): string =>
    value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

export const formatGrantLength = (days: number): string => {
    if (days >= 30 && days % 30 === 0) {
        const months = days / 30;
        return months === 1 ? '1 month' : `${months} months`;
    }
    return days === 1 ? '1 day' : `${days} days`;
};

export const formatGrantExpiryDate = (isoOrMs: string | number): string => {
    const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
    const date = new Date(ms);
    return `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
};

const grantEmailHtml = (
    beforeCta: readonly string[],
    cta: { label: string; href: string },
    afterCta: readonly string[],
    signOff: string,
    footnote?: string,
): string =>
    [
        `<div style="background:#ebe8df;padding:28px;font-family:'Instrument Sans',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1917">`,
        '<div style="max-width:584px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #d9d4c6;overflow:hidden">',
        '<div style="padding:28px 32px 32px;font-size:16px;line-height:1.55;color:#1c1917">',
        `<p style="margin:0 0 16px;font-family:'Bodoni Moda',Georgia,serif;font-size:26px;font-weight:600;color:#1c1917">Cleffy</p>`,
        ...beforeCta.map((paragraph) => `<p style="margin:0 0 16px">${escapeHtml(paragraph)}</p>`),
        `<p style="margin:0 0 16px"><a href="${escapeHtml(cta.href)}" style="display:inline-block;background:#4338ca;color:#fff;text-decoration:none;font-weight:600;border-radius:12px;padding:12px 22px;line-height:20px">${escapeHtml(cta.label)}</a></p>`,
        ...afterCta.map((paragraph) => `<p style="margin:0 0 16px">${escapeHtml(paragraph)}</p>`),
        footnote
            ? `<p style="margin:0 0 24px">${escapeHtml(signOff)}</p>`
            : `<p style="margin:0">${escapeHtml(signOff)}</p>`,
        ...(footnote
            ? [
                  `<p style="margin:0;font-size:13px;color:#57534e;line-height:1.5;border-top:1px solid #e3dfd3;padding-top:14px">${escapeHtml(footnote)}</p>`,
              ]
            : []),
        '</div>',
        '</div>',
        '</div>',
    ].join('');

export const accessGrantInviteEmail = (input: AccessGrantInviteEmailInput): BillingTerms.BillingEmail => {
    const tierLabel = input.tier === 'personal' ? 'Personal' : 'Teacher';
    const firstName = input.firstName?.trim() ?? '';
    const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
    const length = formatGrantLength(input.days);
    const expiryDate = formatGrantExpiryDate(input.tokenExpiresAt);
    const lead = `As promised, here's ${length} of Cleffy ${tierLabel}, free. You won't be asked for a card.`;
    const instruction = 'Click below to set up your account. It takes about a minute.';
    const ctaLabel = 'Set up my account';
    const replyLine = "I'd love to hear what works and what doesn't. Just reply to this email.";
    const signOff = 'Max';
    const footnote =
        `This link works once and only for ${input.email}. It stops working on ${expiryDate} if unused. ` +
        `Your free access lasts ${length} from when you set up your account, and we'll remind you before it ends. ` +
        'Nothing is charged unless you choose a paid plan.';

    const html = grantEmailHtml(
        [greeting, lead, instruction],
        { label: ctaLabel, href: input.link },
        [replyLine],
        signOff,
        footnote,
    );

    const text = [
        'Cleffy',
        greeting,
        lead,
        instruction,
        `${ctaLabel}: ${input.link}`,
        replyLine,
        signOff,
        footnote,
    ].join('\n\n');

    return {
        subject: `Your free Cleffy ${tierLabel} access`,
        text,
        html,
    };
};

export const accessGrantReminderEmail = (input: AccessGrantReminderEmailInput): BillingTerms.BillingEmail => {
    const tierLabel = input.tier === 'personal' ? 'Personal' : 'Teacher';
    const firstName = input.firstName?.trim() ?? '';
    const greeting = firstName ? `Hi ${firstName},` : 'Hi,';
    const endDate = formatGrantExpiryDate(input.endsAt);
    const body =
        `Your free ${tierLabel} time on Cleffy ends on ${endDate}. ` +
        `If you'd like to keep ${tierLabel}, you can add a card now and nothing is charged until ${endDate}. ` +
        'If you do nothing, your account moves to Free and nothing is charged.';
    const ctaLabel = `Keep ${tierLabel}`;
    const signOff = 'Max';

    const html = grantEmailHtml([greeting, body], { label: ctaLabel, href: input.accountUrl }, [], signOff);

    const text = ['Cleffy', greeting, body, `${ctaLabel}: ${input.accountUrl}`, signOff].join('\n\n');

    return {
        subject: `Your free Cleffy ${tierLabel} access ends ${endDate}`,
        text,
        html,
    };
};

export const deliverAccessGrantInvite = async (deps: AccessGrantInviteDeps, row: OutboxRow): Promise<Delivery> => {
    if (row.payload.sent === true) {
        return { outcome: 'sent' };
    }
    const grantId = typeof row.payload.grantId === 'string' ? row.payload.grantId.trim() : '';
    const email = typeof row.payload.email === 'string' ? row.payload.email.trim() : '';
    const tier = row.payload.tier === 'teacher' || row.payload.tier === 'personal' ? row.payload.tier : null;
    const days =
        typeof row.payload.days === 'number' && Number.isInteger(row.payload.days) && row.payload.days > 0
            ? row.payload.days
            : null;
    const link = typeof row.payload.link === 'string' ? row.payload.link.trim() : '';
    const tokenExpiresAt = typeof row.payload.tokenExpiresAt === 'string' ? row.payload.tokenExpiresAt : '';
    const expiresMs = Date.parse(tokenExpiresAt);
    const firstName = typeof row.payload.firstName === 'string' ? row.payload.firstName.trim() || null : null;

    if (!grantId || !email || !tier || days === null || !link || !Number.isFinite(expiresMs)) {
        deps.log(`ALERT billing mail ${row.kind} ${row.id}: invalid access grant invite payload; not sent`);
        return { outcome: 'done', reason: 'invalid_payload' };
    }

    const nowMs = (deps.now ?? Date.now)();
    if (expiresMs <= nowMs) {
        return { outcome: 'done', reason: 'link_expired' };
    }

    const message = accessGrantInviteEmail({
        email,
        firstName,
        tier,
        days,
        link,
        tokenExpiresAt,
    });

    const delivery = await sendWithinBudget(deps, email, message, {
        fromName: 'Max',
        ...(deps.replyTo ? { replyTo: deps.replyTo } : {}),
        tag: 'access_grant_invite',
        idempotencyKey: deps.idempotencyKey(BILLING_OUTBOX_KEY, row.id),
    });

    if (delivery.outcome === 'sent') {
        try {
            await deps.scrubPayload(row, { grantId, sent: true });
        } catch (err) {
            deps.log(
                `billing mail ${row.kind} ${row.id}: failed to scrub invite link after send (${err instanceof Error ? err.message : String(err)})`,
            );
        }
    }

    return delivery;
};

export const deliverAccessGrantReminder = async (deps: AccessGrantReminderDeps, row: OutboxRow): Promise<Delivery> => {
    const grantId = typeof row.payload.grantId === 'string' ? row.payload.grantId.trim() : '';
    const daysBefore = row.payload.daysBefore === 14 || row.payload.daysBefore === 3 ? row.payload.daysBefore : null;
    if (!grantId || daysBefore === null) {
        deps.log(`ALERT billing mail ${row.kind} ${row.id}: invalid access grant reminder payload; not sent`);
        return { outcome: 'done', reason: 'invalid_payload' };
    }

    const grant = await deps.readGrant(grantId);
    if (!grant) {
        deps.log(`ALERT billing mail ${row.kind} ${row.id}: access grant ${grantId} not found; not sent`);
        return { outcome: 'done', reason: 'grant_missing' };
    }

    if (grant.revokedAt) {
        return { outcome: 'done', reason: 'grant_revoked' };
    }
    if (grant.endedProcessedAt || Date.parse(grant.endsAt) <= (deps.now ?? Date.now)()) {
        return { outcome: 'done', reason: 'grant_ended' };
    }
    if (await deps.hasLiveSubscription(grant.userId)) {
        return { outcome: 'done', reason: 'subscribed' };
    }

    const recipient = await deps.recipientOfUser(grant.userId);
    const to = recipient?.email?.trim() ?? '';
    if (!to) {
        deps.log(`ALERT billing mail ${row.kind} ${row.id}: account ${grant.userId} has no address; not sent`);
        return { outcome: 'done', reason: 'no_address' };
    }

    const firstName = grant.firstName?.trim() || recipient?.firstName?.trim() || null;
    const accountUrl = `${deps.appUrl.replace(/\/+$/, '')}/account`;
    const message = accessGrantReminderEmail({
        firstName,
        tier: grant.tier,
        endsAt: grant.endsAt,
        accountUrl,
    });

    return sendWithinBudget(deps, to, message, {
        fromName: 'Max',
        ...(deps.replyTo ? { replyTo: deps.replyTo } : {}),
        tag: 'access_ending_reminder',
        idempotencyKey: deps.idempotencyKey(BILLING_OUTBOX_KEY, row.id),
    });
};
