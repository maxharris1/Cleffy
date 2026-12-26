import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
    cancellationMailKey,
    type PurchaseMail,
    type PurchaseMailEntry,
    purchaseMailsFor,
    trialReminderKey,
    trialReminderSendAt,
} from '../../supabase/functions/_shared/billingOutbox';
import {
    type DeletedAccountStripe,
    stopDeletedAccountSubscription,
} from '../../supabase/functions/_shared/deletedAccountBilling';
import { resolveEntitlements, TIER_LIMITS, UNLIMITED } from '../../supabase/functions/_shared/entitlements';
import { CURRENCIES } from '../../supabase/functions/_shared/billingTerms';
import {
    AGREED_TERM_CURRENCIES,
    agreedTermsOf,
    DISTRICT_PLAN_METADATA,
    duplicateUndoStateOf,
    EDGE_FUNCTION_WALL_CLOCK_MS,
    handleStripeEvent,
    holdsRunningSubscription,
    isEntitlingStatus,
    STRIPE_EVENT_CLAIM_STALE_AFTER,
    STRIPE_SUBSCRIPTION_LOCK_STALE_AFTER,
    STRIPE_SUBSCRIPTION_LOCK_STALE_AFTER_MS,
    SUBSCRIPTION_MISSING,
    subscriptionRowFrom,
    type CancellationNotice,
    type ChargeSubscription,
    type ClaimOutcome,
    type DuplicateUndo,
    type DuplicateUndoState,
    type ImmediateCancel,
    type PurchaseNotice,
    type StripeChargeLike,
    type StripeEventLike,
    type StripeSubscriptionLike,
    type SubscriptionUpsert,
    type SubscriptionWriteOutcome,
    type WebhookStore,
} from '../../supabase/functions/_shared/stripeEvents';
import {
    buildSignatureHeader,
    computeStripeSignature,
    parseSignatureHeader,
    verifyStripeSignature,
} from '../../supabase/functions/_shared/stripeSignature';

const SECRET = 'whsec_test_secret';
const NOW = 1_772_000_000;
/** The service clock a claim is taken on, in ms. */
const CLAIMED_AT = Date.parse('2026-10-12T22:35:00Z');
/**
 * Stripe's own `created` stamp on an event, in seconds. Every event a test
 * builds carries the same one unless it is testing the ordering guard: equal
 * stamps pass it, which is what keeps a retry of the SAME event applicable.
 */
const EVENT_CREATED = 1_760_000_000;

/**
 * The env-driven catalogue, as supabase/functions/_shared/stripe.ts builds it.
 * Founding Teacher is a second, cheaper price on the Teacher product, so it maps
 * to 'teacher' like any other Teacher price — no schema, no special case.
 */
const PRICE_TIERS = {
    price_personal_monthly: 'personal',
    price_personal_annual: 'personal',
    price_teacher_monthly: 'teacher',
    price_teacher_annual: 'teacher',
    price_founding_annual: 'teacher',
    price_academy_monthly: 'academy',
    price_academy_annual: 'academy',
} as const;

/** How long claim_stripe_event lets a claim sit unfinished; see the migration. */
const STALE_AFTER_MS = 10 * 60_000;

/**
 * How long claim_subscription_write lets a write lock sit. Taken from the
 * constant the function passes it rather than restated, so a change to the lease
 * cannot leave the fake modelling the old one.
 */
const LOCK_STALE_AFTER_MS = STRIPE_SUBSCRIPTION_LOCK_STALE_AFTER_MS;

/** A `stripe_events` row, in the three states the table can hold it in. */
interface FakeEvent {
    id: string;
    type: string;
    status: 'processing' | 'done';
    claimedAt: number;
}

/** In-memory stand-in for the tables the webhook writes. */
class FakeStore implements WebhookStore {
    events = new Map<string, FakeEvent>();
    customers = new Map<string, string>();
    subscriptions = new Map<string, SubscriptionUpsert>();
    archived: string[] = [];
    restored: string[] = [];
    released: string[] = [];
    logs: string[] = [];
    remote = new Map<string, StripeSubscriptionLike>();
    /** Ids Stripe answers resource_missing for, as opposed to merely not answering. */
    missing = new Set<string>();
    /** The service's clock, so a claim can be left to go stale without waiting. */
    clock = CLAIMED_AT;
    /** The claim stamp this delivery holds, as the real store keeps per request. */
    held: number | null = null;
    /** Writes the staleness trigger dropped, for the assertions about it. */
    staleWritesRefused: string[] = [];
    /** Writes write_subscription_under_lock refused for want of the lease. */
    writesRefusedWithoutLease: string[] = [];

    /**
     * claim_stripe_event, modelled: a fresh event is claimed, a finished one is
     * never re-claimed, an in-flight one is left to the delivery that holds it,
     * and one whose claim has gone stale is taken over (QA round 4, D2).
     */
    claimEvent = async (id: string, type: string): Promise<ClaimOutcome> => {
        const existing = this.events.get(id);
        if (existing?.status === 'done') {
            this.held = null;
            return 'done';
        }
        // A claim still inside its window belongs to a delivery that may be
        // running right now, and nobody has applied the event: that is the
        // answer Stripe has to be told to try again for (QA round 4, D2
        // follow-up).
        if (existing && this.clock - existing.claimedAt < STALE_AFTER_MS) {
            this.held = null;
            return 'in_flight';
        }
        this.events.set(id, { id, type, status: 'processing', claimedAt: this.clock });
        this.held = this.clock;
        return 'claimed';
    };
    markEventDone = async (id: string) => {
        const row = this.events.get(id);
        // Only our own claim, as the real store scopes its update: a claim that
        // went stale and was taken over belongs to the delivery holding it now.
        if (row && row.claimedAt === this.held) {
            row.status = 'done';
        }
    };
    userIdForCustomer = async (customerId: string) => this.customers.get(customerId) ?? null;
    linkCustomer = async (customerId: string, userId: string) => {
        // The user_id FK, as the real store meets it: a deleted account's
        // customer is not linked, and the event carries on (stripe-webhook).
        if (this.deletedUsers.has(userId)) {
            return;
        }
        this.customers.set(customerId, userId);
    };
    /**
     * account_deletion_pending(), per user (launch-fix item 16): absent is
     * clear, and `unknown` is a check that could not be answered.
     */
    deletion = new Map<string, 'pending' | 'unknown'>();
    deletionChecks: string[] = [];
    accountDeletionPending = async (userId: string) => {
        this.deletionChecks.push(userId);
        return this.deletion.get(userId) ?? 'clear';
    };
    /**
     * Accounts whose deletion completed: their Auth user is gone, so the
     * subscription write answers `missing_user`, which the real store hands to
     * deletedAccountBilling.ts -- driven here with the same function.
     */
    deletedUsers = new Set<string>();
    stripeCancelledForDeletedAccount: string[] = [];
    deletedAccountStripe: DeletedAccountStripe = {
        retrieveStatus: async (subscriptionId) => this.remote.get(subscriptionId)?.status ?? null,
        cancel: async (subscriptionId) => {
            this.stripeCancelledForDeletedAccount.push(subscriptionId);
        },
    };
    /** Every write that reached the table, applied or not. */
    writes: string[] = [];
    /**
     * The upsert, plus the two database guards that sit on it: the partial
     * unique index that refuses a SECOND entitling subscription for one user
     * (subscriptions_one_entitling_per_user_mode) and the BEFORE UPDATE trigger
     * that drops a write carrying an older event stamp than the row holds
     * (subscriptions_refuse_stale_event). Both are Postgres's to enforce -- the
     * SQL proof is tests/sql/billing_double_charge.sql -- and both change what
     * this handler must do, so the fake has to have them.
     */
    upsertSubscription = async (row: SubscriptionUpsert, holder: string): Promise<SubscriptionWriteOutcome> => {
        // The lease check, in the same step as the write
        // (write_subscription_under_lock, migration 20261013120101). Before it,
        // the write carried no lease at all and a delivery whose lease had been
        // taken over still landed its older read on top of the newer one.
        if (this.locks.get(row.stripe_subscription_id)?.holder !== holder) {
            this.writesRefusedWithoutLease.push(row.stripe_subscription_id);
            return { outcome: 'lost_lock' };
        }
        this.writes.push(row.stripe_subscription_id);
        if (this.deletedUsers.has(row.user_id)) {
            // write_subscription_under_lock's `missing_user`, as stripe-webhook
            // answers it: stop whatever can still bill, write no row.
            await stopDeletedAccountSubscription(
                row.stripe_subscription_id,
                row.status,
                this.deletedAccountStripe,
                this.log,
            );
            return { outcome: 'written' };
        }

        const other = [...this.subscriptions.values()].find(
            (existing) =>
                existing.user_id === row.user_id &&
                existing.stripe_subscription_id !== row.stripe_subscription_id &&
                isEntitlingStatus(existing.status),
        );
        if (other && isEntitlingStatus(row.status)) {
            return { outcome: 'duplicate', otherSubscriptionId: other.stripe_subscription_id };
        }

        const current = this.subscriptions.get(row.stripe_subscription_id);
        if (current) {
            if (row.last_event_created_at === null) {
                // An unstamped write never wipes out the high-water mark.
                this.subscriptions.set(row.stripe_subscription_id, {
                    ...row,
                    last_event_created_at: current.last_event_created_at,
                });
                return { outcome: 'written' };
            }
            if (current.last_event_created_at !== null && row.last_event_created_at < current.last_event_created_at) {
                this.staleWritesRefused.push(row.stripe_subscription_id);
                return { outcome: 'written' };
            }
        }

        this.subscriptions.set(row.stripe_subscription_id, row);
        return { outcome: 'written' };
    };
    fetchSubscription = async (id: string) =>
        this.missing.has(id) ? SUBSCRIPTION_MISSING : (this.remote.get(id) ?? null);
    userIdForSubscription = async (id: string) => this.subscriptions.get(id)?.user_id ?? null;
    storedStatusOf = async (id: string) => this.subscriptions.get(id)?.status ?? null;
    applyFreeTierArchival = async (userId: string) => {
        this.archived.push(userId);
    };
    restorePlanArchivedScores = async (userId: string) => {
        this.restored.push(userId);
    };
    /**
     * subscription_writes and claim/release_subscription_write, modelled: one
     * holder per subscription, with a lease another delivery can take over once
     * it has gone stale (QA round 4, D3 follow-up).
     */
    locks = new Map<string, { holder: string; claimedAt: number }>();
    locksTaken = 0;
    lockSubscription = async (subscriptionId: string): Promise<string | null> => {
        const held = this.locks.get(subscriptionId);
        if (held && this.clock - held.claimedAt < LOCK_STALE_AFTER_MS) {
            return null;
        }
        this.locksTaken += 1;
        const holder = `lock-${this.locksTaken}`;
        this.locks.set(subscriptionId, { holder, claimedAt: this.clock });
        return holder;
    };
    unlockSubscription = async (subscriptionId: string, holder: string) => {
        if (this.locks.get(subscriptionId)?.holder === holder) {
            this.locks.delete(subscriptionId);
        }
    };
    /** What cancelAndRefundDuplicate does in Stripe, as a ledger. */
    canceledInStripe: string[] = [];
    refundedInStripe: string[] = [];
    cancelFails = false;
    /** The four outcomes the refund half reports; see DuplicateUndo. */
    refundOutcome: DuplicateUndo['refund'] = 'refunded';
    cancelDuplicateSubscription = async (subscriptionId: string): Promise<DuplicateUndo> => {
        const stopped = !this.cancelFails;
        if (stopped) {
            this.canceledInStripe.push(subscriptionId);
        }
        if (this.refundOutcome === 'refunded') {
            this.refundedInStripe.push(subscriptionId);
        }
        return {
            stopped,
            refund: this.refundOutcome,
            detail: `stopped=${stopped} refund=${this.refundOutcome}`,
        };
    };
    /**
     * `duplicate_refunds` and its three functions, modelled (migration
     * 20261013120102): the durable record of a duplicate whose cancel-and-refund
     * has not finished, which is what survives the event that found it.
     */
    ledger = new Map<string, { userId: string | null; state: DuplicateUndoState; attempts: number; detail: string }>();
    pendingDuplicateUndo = async (subscriptionId: string): Promise<{ userId: string | null } | null> => {
        const row = this.ledger.get(subscriptionId);
        return row?.state === 'pending' ? { userId: row.userId } : null;
    };
    recordPendingDuplicateUndo = async (subscriptionId: string, userId: string | null) => {
        const row = this.ledger.get(subscriptionId);
        this.ledger.set(subscriptionId, {
            userId: userId ?? row?.userId ?? null,
            // A settled debt is not reopened by another attempt at it.
            state: row?.state === 'resolved' ? 'resolved' : 'pending',
            attempts: row?.attempts ?? 0,
            detail: row?.detail ?? '',
        });
    };
    settleDuplicateUndo = async (subscriptionId: string, state: DuplicateUndoState, undone: DuplicateUndo) => {
        const row = this.ledger.get(subscriptionId);
        this.ledger.set(subscriptionId, {
            userId: row?.userId ?? null,
            state,
            // One per attempt that reported back, the failures included.
            attempts: (row?.attempts ?? 0) + 1,
            detail: undone.detail,
        });
    };
    /**
     * Mirrors the real store: the claim is forgotten, so a redelivery is fresh
     * -- and only while it is still this delivery's claim.
     */
    releaseEvent = async (id: string) => {
        this.released.push(id);
        if (this.events.get(id)?.claimedAt === this.held) {
            this.events.delete(id);
        }
    };
    /**
     * The durable outbox, modelled: a notice is written down once per Stripe
     * object (enqueue_billing_mail's unique key), so a redelivery queues
     * nothing new.
     */
    purchases: PurchaseNotice[] = [];
    outbox = new Map<string, PurchaseMailEntry>();
    cancellations: CancellationNotice[] = [];
    /** Makes recording a notice throw, as the consent write or the outbox insert failing would. */
    noticeFails = false;
    recordPurchaseNotice = async (notice: PurchaseNotice) => {
        if (this.noticeFails) {
            throw new Error('could not queue the purchase_confirmation mail: connection reset');
        }
        if (!this.purchases.some((queued) => queued.sessionId === notice.sessionId)) {
            this.purchases.push(notice);
        }
        const mail: PurchaseMail = {
            ...notice,
            termsVersion: null,
            refundsVersion: null,
            recurringAmountMinor: null,
        };
        for (const entry of purchaseMailsFor(mail)) {
            const key = `${entry.kind}:${entry.dedupeKey}`;
            if (!this.outbox.has(key)) {
                this.outbox.set(key, entry);
            }
        }
    };
    recordCancellationNotice = async (notice: CancellationNotice) => {
        if (this.noticeFails) {
            throw new Error('could not queue the cancellation_confirmation mail: connection reset');
        }
        if (!this.cancellations.some((queued) => cancellationMailKey(queued) === cancellationMailKey(notice))) {
            this.cancellations.push(notice);
        }
    };
    chargeSubscriptions = new Map<string, ChargeSubscription>();
    subscriptionForCharge = async (charge: StripeChargeLike): Promise<ChargeSubscription> =>
        this.chargeSubscriptions.get(charge.id) ?? { kind: 'no_invoice' };
    refundedByDuplicateLedger = async (subscriptionId: string) => this.ledger.has(subscriptionId);
    cancelledNow: string[] = [];
    cancelNowAnswer: ImmediateCancel = 'cancelled';
    cancelSubscriptionNow = async (subscriptionId: string): Promise<ImmediateCancel> => {
        this.cancelledNow.push(subscriptionId);
        const remote = this.remote.get(subscriptionId);
        if (this.cancelNowAnswer === 'cancelled' && remote) {
            this.remote.set(subscriptionId, { ...remote, status: 'canceled' });
        }
        return this.cancelNowAnswer;
    };
    log = (message: string) => {
        this.logs.push(message);
    };
    trials = new Map<string, { subscriptionId: string; trialStart: string; trialEnd: string }>();
    trialRecordFails = false;
    recordTrialUse = async (userId: string, subscriptionId: string, trialStart: string, trialEnd: string) => {
        if (this.trialRecordFails) {
            throw new Error('could not record trial use: connection reset');
        }
        if (this.deletedUsers.has(userId)) {
            return;
        }
        if (!this.trials.has(userId)) {
            this.trials.set(userId, { subscriptionId, trialStart, trialEnd });
        }
    };
}

const subscriptionEvent = (
    id: string,
    type: string,
    overrides: Partial<StripeSubscriptionLike> = {},
    created = EVENT_CREATED,
): StripeEventLike => ({
    id,
    type,
    created,
    data: {
        object: {
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
            ...overrides,
        },
    },
});

describe('stripe signature verification', () => {
    it('accepts a correctly signed payload', async () => {
        const payload = JSON.stringify({ id: 'evt_1' });
        const header = await buildSignatureHeader(NOW, payload, SECRET);
        await expect(verifyStripeSignature(payload, header, SECRET, NOW)).resolves.toEqual({ ok: true });
    });

    it('rejects a tampered body', async () => {
        const header = await buildSignatureHeader(NOW, '{"amount":10}', SECRET);
        const result = await verifyStripeSignature('{"amount":1000}', header, SECRET, NOW);
        expect(result).toEqual({ ok: false, reason: 'signature_mismatch' });
    });

    it('rejects a signature made with a different secret', async () => {
        const payload = '{"id":"evt_1"}';
        const header = await buildSignatureHeader(NOW, payload, 'whsec_wrong');
        const result = await verifyStripeSignature(payload, header, SECRET, NOW);
        expect(result).toEqual({ ok: false, reason: 'signature_mismatch' });
    });

    it('rejects a replay outside the tolerance window', async () => {
        const payload = '{"id":"evt_1"}';
        const header = await buildSignatureHeader(NOW - 4000, payload, SECRET);
        const result = await verifyStripeSignature(payload, header, SECRET, NOW);
        expect(result).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
    });

    it('rejects a missing or malformed header', async () => {
        await expect(verifyStripeSignature('{}', null, SECRET, NOW)).resolves.toEqual({
            ok: false,
            reason: 'missing_header',
        });
        await expect(verifyStripeSignature('{}', 'nonsense', SECRET, NOW)).resolves.toEqual({
            ok: false,
            reason: 'malformed_header',
        });
        await expect(verifyStripeSignature('{}', `t=${NOW}`, SECRET, NOW)).resolves.toEqual({
            ok: false,
            reason: 'no_v1_signature',
        });
    });

    it('accepts any matching v1 entry, as sent during secret rotation', async () => {
        const payload = '{"id":"evt_1"}';
        const good = await computeStripeSignature(NOW, payload, SECRET);
        const header = `t=${NOW},v1=deadbeef,v1=${good}`;
        expect(parseSignatureHeader(header).signatures).toHaveLength(2);
        await expect(verifyStripeSignature(payload, header, SECRET, NOW)).resolves.toEqual({ ok: true });
    });

    it('is sensitive to the exact bytes, so a re-serialized body fails', async () => {
        // Why the function must use req.text() and never JSON.stringify(parsed).
        const raw = '{"id":"evt_1",  "type":"x"}';
        const header = await buildSignatureHeader(NOW, raw, SECRET);
        const reSerialized = JSON.stringify(JSON.parse(raw));
        expect((await verifyStripeSignature(reSerialized, header, SECRET, NOW)).ok).toBe(false);
    });
});

/**
 * A place to suspend one delivery while another arrives: `arrived` resolves when
 * the handler reaches the step, and it goes no further until `release` is
 * called. Two deliveries really overlapping is the only way to test what the
 * per-subscription lock is for.
 */
const latch = () => {
    let release = () => {};
    const released = new Promise<void>((resolve_) => {
        release = () => resolve_();
    });
    let arrive = () => {};
    const arrived = new Promise<void>((resolve_) => {
        arrive = () => resolve_();
    });
    return { released, release, arrived, arrive };
};

/**
 * Stripe sending `event` right after the change it reports: the object it
 * embeds IS the subscription's current state, so that is what a live re-read
 * answers from then on (a deleted subscription reads back as canceled).
 */
const deliver = (store: FakeStore, event: StripeEventLike) => {
    const object = event.data.object as StripeSubscriptionLike;
    store.remote.set(
        object.id,
        event.type === 'customer.subscription.deleted' ? { ...object, status: 'canceled' } : object,
    );
    return handleStripeEvent(event, store, PRICE_TIERS);
};

/**
 * Stripe redelivering an event whose first delivery failed, after the
 * subscription has moved on: the embedded object is stale, and the live
 * state stays whatever the newer events made it.
 */
const deliverLate = (store: FakeStore, event: StripeEventLike) => handleStripeEvent(event, store, PRICE_TIERS);

describe('stripe event handling', () => {
    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
    });

    it('is idempotent: a replayed event id applies exactly once', async () => {
        const event = subscriptionEvent('evt_1', 'customer.subscription.updated');

        const first = await deliver(store, event);
        expect(first.body).toMatchObject({ applied: 'subscription_upserted' });
        expect(store.subscriptions.get('sub_1')?.tier).toBe('teacher');

        store.subscriptions.clear();
        const second = await deliverLate(store, event);
        expect(second.status).toBe(200);
        expect(second.body).toMatchObject({ duplicate: true });
        // The replay must not have re-applied anything.
        expect(store.subscriptions.size).toBe(0);
    });

    it('does not re-archive on a replayed cancellation', async () => {
        const event = subscriptionEvent('evt_cancel', 'customer.subscription.deleted');
        await deliver(store, event);
        await deliverLate(store, event);
        expect(store.archived).toEqual(['teacher-1']);
    });

    it('links the customer and records the subscription on checkout completion', async () => {
        store.remote.set('sub_9', {
            id: 'sub_9',
            status: 'active',
            customer: 'cus_9',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_academy_annual' } }] },
        });

        const result = await handleStripeEvent(
            {
                id: 'evt_checkout',
                type: 'checkout.session.completed',
                data: { object: { customer: 'cus_9', subscription: 'sub_9', client_reference_id: 'teacher-9' } },
            },
            store,
            PRICE_TIERS,
        );

        expect(result.status).toBe(200);
        expect(store.customers.get('cus_9')).toBe('teacher-9');
        expect(store.subscriptions.get('sub_9')).toMatchObject({ user_id: 'teacher-9', tier: 'academy' });
        expect(store.archived).toEqual([]);
        // A checkout is how a lapsed teacher comes back, so it restores too.
        expect(store.restored).toEqual(['teacher-9']);
    });

    describe('purchase and cancellation notices', () => {
        const paidCheckout = (id = 'evt_checkout_paid'): StripeEventLike => ({
            id,
            type: 'checkout.session.completed',
            created: EVENT_CREATED,
            data: {
                object: {
                    id: 'cs_9',
                    customer: 'cus_9',
                    subscription: 'sub_9',
                    client_reference_id: 'teacher-9',
                    metadata: { user_id: 'teacher-9', consent_id: 'consent-1' },
                    amount_total: 2100,
                    currency: 'eur',
                    total_details: { amount_tax: 335 },
                    customer_details: { address: { country: 'de' } },
                },
            },
        });

        beforeEach(() => {
            store.remote.set('sub_9', {
                id: 'sub_9',
                status: 'active',
                customer: 'cus_9',
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_academy_annual' } }] },
            });
        });

        it('hands the applied purchase to the confirmation, with its consent and billing country', async () => {
            const result = await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);

            expect(result.status).toBe(200);
            expect(store.purchases).toEqual([
                {
                    userId: 'teacher-9',
                    sessionId: 'cs_9',
                    subscriptionId: 'sub_9',
                    consentId: 'consent-1',
                    priceId: 'price_academy_annual',
                    billingCountry: 'DE',
                    currency: 'eur',
                    amountTotalMinor: 2100,
                    amountTaxMinor: 335,
                    amountDiscountMinor: null,
                    renewsAt: new Date(1_800_000_000 * 1000).toISOString(),
                    purchasedAt: new Date(EVENT_CREATED * 1000).toISOString(),
                    trialEnd: null,
                    firstChargeOn: null,
                },
            ]);
        });

        it('confirms a purchase once, however often Stripe delivers it', async () => {
            await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);
            await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);
            expect(store.purchases).toHaveLength(1);
        });

        it('fails the event, not the mail, when the confirmation cannot be written down', async () => {
            // Codex finding 3 on #62: this used to be a log line and a 200, so
            // the event was marked done with the consent incomplete and the
            // confirmation unsent, and the redelivery exited as a duplicate.
            store.noticeFails = true;
            const failed = await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);

            expect(failed.status).toBe(500);
            expect(failed.body).toMatchObject({ error: 'notice_not_recorded', retry: true });
            expect(store.logs.some((line) => line.startsWith('ALERT') && line.includes('notice not recorded'))).toBe(
                true,
            );
            // Not done: the claim is released, so Stripe's redelivery is
            // processed rather than skipped as a duplicate.
            expect(store.released).toContain('evt_checkout_paid');
            expect(store.events.get('evt_checkout_paid')).toBeUndefined();

            // The redelivery re-applies the same purchase -- harmlessly -- and
            // this time the notice is recorded, once.
            store.noticeFails = false;
            const redelivered = await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);

            expect(redelivered.status).toBe(200);
            expect(store.events.get('evt_checkout_paid')?.status).toBe('done');
            expect(store.subscriptions.get('sub_9')).toMatchObject({ user_id: 'teacher-9', status: 'active' });
            expect(store.purchases).toHaveLength(1);
            expect(store.purchases[0]).toMatchObject({ sessionId: 'cs_9', consentId: 'consent-1' });
        });

        it('fails a scheduled cancellation whose confirmation cannot be written down, then records it once', async () => {
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                cancel_at_period_end: true,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            store.noticeFails = true;
            const failed = await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);
            expect(failed.status).toBe(500);
            expect(store.events.get('evt_cancel')).toBeUndefined();

            store.noticeFails = false;
            await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);
            await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);
            expect(store.cancellations).toHaveLength(1);
            expect(store.events.get('evt_cancel')?.status).toBe('done');
        });

        it('sends nothing for a duplicate purchase the unique index refused', async () => {
            store.subscriptions.set('sub_other', {
                ...subscriptionRowFrom(
                    {
                        id: 'sub_other',
                        status: 'active',
                        items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                    },
                    'teacher-9',
                    PRICE_TIERS,
                    null,
                ),
            });
            await handleStripeEvent(paidCheckout('evt_checkout_dup'), store, PRICE_TIERS);
            expect(store.purchases).toEqual([]);
        });

        const scheduled = (previous: Record<string, unknown> | null): StripeEventLike => ({
            ...subscriptionEvent('evt_cancel', 'customer.subscription.updated', { cancel_at_period_end: true }),
            data: {
                object: {
                    id: 'sub_1',
                    status: 'active',
                    customer: 'cus_1',
                    cancel_at_period_end: true,
                    current_period_end: 1_800_000_000,
                    items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                    metadata: { user_id: 'teacher-1' },
                },
                previous_attributes: previous,
            },
        });

        it('confirms a cancellation when one is scheduled, from the portal or /cancel alike', async () => {
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                cancel_at_period_end: true,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);

            expect(store.cancellations).toEqual([
                {
                    userId: 'teacher-1',
                    subscriptionId: 'sub_1',
                    priceId: 'price_teacher_annual',
                    endsAt: new Date(1_800_000_000 * 1000).toISOString(),
                    cancelledAt: new Date(EVENT_CREATED * 1000).toISOString(),
                },
            ]);
        });

        it('still records the confirmation when the subscription ended between the failed attempt and the redelivery', async () => {
            // Codex round 2, finding 3 on #62: the redelivery read the
            // subscription back as `canceled`, the live state said "not
            // cancelling", and the event was acknowledged with nothing recorded.
            // Whether a cancellation was scheduled is now read from the event.
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                cancel_at_period_end: true,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            store.noticeFails = true;
            const failed = await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);
            expect(failed.status).toBe(500);
            expect(store.cancellations).toEqual([]);

            // The period runs out before Stripe tries again.
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'canceled',
                customer: 'cus_1',
                cancel_at_period_end: true,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            store.noticeFails = false;
            const redelivered = await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);

            expect(redelivered.status).toBe(200);
            expect(store.events.get('evt_cancel')?.status).toBe('done');
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'canceled' });
            expect(store.cancellations).toEqual([
                {
                    userId: 'teacher-1',
                    subscriptionId: 'sub_1',
                    priceId: 'price_teacher_annual',
                    endsAt: new Date(1_800_000_000 * 1000).toISOString(),
                    cancelledAt: new Date(EVENT_CREATED * 1000).toISOString(),
                },
            ]);
        });

        it('still records the purchase confirmation when the subscription ended before the redelivery', async () => {
            store.noticeFails = true;
            expect((await handleStripeEvent(paidCheckout(), store, PRICE_TIERS)).status).toBe(500);

            store.remote.set('sub_9', {
                id: 'sub_9',
                status: 'canceled',
                customer: 'cus_9',
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_academy_annual' } }] },
            });
            store.noticeFails = false;
            const redelivered = await handleStripeEvent(paidCheckout(), store, PRICE_TIERS);

            expect(redelivered.status).toBe(200);
            expect(store.purchases).toHaveLength(1);
            expect(store.purchases[0]).toMatchObject({ sessionId: 'cs_9', consentId: 'consent-1' });
        });

        it('says nothing for an update that did not schedule the cancellation', async () => {
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                cancel_at_period_end: true,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            // Already cancelling before; only the metadata changed.
            await handleStripeEvent(scheduled({ metadata: {} }), store, PRICE_TIERS);
            expect(store.cancellations).toEqual([]);
        });

        it('says nothing when the cancellation was undone before the event was read', async () => {
            // Stripe's current state wins over the event, as for every update.
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                cancel_at_period_end: false,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            await handleStripeEvent(scheduled({ cancel_at_period_end: false }), store, PRICE_TIERS);
            expect(store.cancellations).toEqual([]);
        });
    });

    it('releases the claim and asks for a retry when checkout cannot read the subscription', async () => {
        // The purchase is in this event. Answering 200 while keeping the claim
        // would acknowledge it to Stripe and drop it: the retry would read as a
        // duplicate, and a paying customer would be left on Free.
        const checkout: StripeEventLike = {
            id: 'evt_checkout_flaky',
            type: 'checkout.session.completed',
            data: { object: { customer: 'cus_9', subscription: 'sub_9', client_reference_id: 'teacher-9' } },
        };

        const first = await handleStripeEvent(checkout, store, PRICE_TIERS);
        expect(first.status).toBeGreaterThanOrEqual(500);
        expect(first.body).toMatchObject({ retry: true });
        expect(store.released).toEqual(['evt_checkout_flaky']);
        expect(store.subscriptions.size).toBe(0);

        // Stripe's retry, once its API answers again, is processed, not skipped.
        store.remote.set('sub_9', {
            id: 'sub_9',
            status: 'active',
            customer: 'cus_9',
            items: { data: [{ price: { id: 'price_teacher_monthly' } }] },
        });
        const retry = await handleStripeEvent(checkout, store, PRICE_TIERS);
        expect(retry.status).toBe(200);
        expect(retry.body).toMatchObject({ applied: 'subscription_upserted' });
        expect(store.subscriptions.get('sub_9')).toMatchObject({ user_id: 'teacher-9', tier: 'teacher' });
    });

    it('releases the claim and asks for a retry when a failed invoice cannot read the subscription', async () => {
        const event: StripeEventLike = {
            id: 'evt_inv_flaky',
            type: 'invoice.payment_failed',
            data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
        };
        const result = await handleStripeEvent(event, store, PRICE_TIERS);
        expect(result.status).toBeGreaterThanOrEqual(500);
        expect(store.released).toEqual(['evt_inv_flaky']);
        expect(store.events.has('evt_inv_flaky')).toBe(false);
    });

    it.each([
        [
            'checkout.session.completed',
            { customer: 'cus_9', subscription: 'sub_gone', client_reference_id: 'teacher-9' },
        ],
        ['invoice.payment_failed', { customer: 'cus_1', subscription: 'sub_gone' }],
        [
            'customer.subscription.updated',
            { id: 'sub_gone', status: 'active', customer: 'cus_1', metadata: { user_id: 'teacher-1' } },
        ],
        [
            'customer.subscription.created',
            { id: 'sub_gone', status: 'active', customer: 'cus_1', metadata: { user_id: 'teacher-1' } },
        ],
    ])('acknowledges %s for a subscription Stripe says does not exist', async (type, object) => {
        // resource_missing is Stripe answering, not Stripe failing: three days
        // of 500s would fail identically and only trip endpoint alerts. The
        // claim is kept, so a redelivery is a duplicate, and the log is loud.
        store.missing.add('sub_gone');
        const event: StripeEventLike = { id: `evt_gone_${type}`, type, data: { object } };

        const result = await handleStripeEvent(event, store, PRICE_TIERS);

        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ignored: 'subscription_missing' });
        expect(store.released).toEqual([]);
        expect(store.subscriptions.size).toBe(0);
        expect(store.logs.some((line) => line.startsWith('ALERT') && line.includes('sub_gone'))).toBe(true);
        const replay = await handleStripeEvent(event, store, PRICE_TIERS);
        expect(replay.body).toMatchObject({ duplicate: true });
    });

    it('does not release the claim for a checkout it deliberately ignores', async () => {
        const result = await handleStripeEvent(
            {
                id: 'evt_one_off',
                type: 'checkout.session.completed',
                data: { object: { customer: 'cus_9', client_reference_id: 'teacher-9' } },
            },
            store,
            PRICE_TIERS,
        );
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ignored: 'no_subscription' });
        expect(store.released).toEqual([]);
    });

    it('archives past the free cap when a subscription is deleted', async () => {
        await deliver(store, subscriptionEvent('evt_d', 'customer.subscription.deleted'));
        expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'canceled', tier: 'free' });
        expect(store.archived).toEqual(['teacher-1']);
    });

    describe('events delivered out of order', () => {
        // Stripe guarantees delivery, not order, and every transient failure
        // here answers 500 with the claim released -- so the retry of an older
        // event landing after a newer one for the same subscription is the
        // normal path, not an exotic one. Each is a different event id, so
        // idempotency cannot see it.

        it('keeps a paid subscription active when a late unpaid copy arrives', async () => {
            // active -> unpaid (evt_unpaid) -> the customer pays -> active
            // (evt_paid). evt_unpaid's first delivery hit a transient failure,
            // so Stripe retries it after evt_paid.
            const unpaid = subscriptionEvent('evt_unpaid_first', 'customer.subscription.updated', {
                status: 'unpaid',
            });
            const first = await handleStripeEvent(unpaid, store, PRICE_TIERS);
            expect(first.status).toBeGreaterThanOrEqual(500);
            expect(store.released).toEqual(['evt_unpaid_first']);

            await deliver(store, subscriptionEvent('evt_paid_after', 'customer.subscription.updated'));
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });

            const late = await deliverLate(store, unpaid);

            expect(late.status).toBe(200);
            // The customer has paid: still Teacher, nothing archived.
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            expect(store.archived).toEqual([]);
        });

        it.each(['past_due', 'incomplete'])(
            'keeps a paid subscription active when a late %s copy arrives',
            async (status) => {
                await deliver(store, subscriptionEvent('evt_now_active', 'customer.subscription.updated'));
                await deliverLate(
                    store,
                    subscriptionEvent(`evt_late_${status}`, 'customer.subscription.updated', { status }),
                );
                expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            },
        );

        it('does not restore paid entitlements from a late active copy of an unpaid subscription', async () => {
            // active (evt_was_active) -> unpaid (evt_now_unpaid); the first
            // delivery of evt_was_active failed and is retried last.
            const wasActive = subscriptionEvent('evt_was_active', 'customer.subscription.updated');
            await deliver(
                store,
                subscriptionEvent('evt_now_unpaid', 'customer.subscription.updated', { status: 'unpaid' }),
            );
            expect(store.archived).toEqual(['teacher-1']);

            const late = await deliverLate(store, wasActive);

            expect(late.status).toBe(200);
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'unpaid', tier: 'free' });
            expect(store.restored).toEqual([]);
        });

        it('cannot reopen a cancelled subscription with a late updated event', async () => {
            // The `updated` that fires when a teacher cancels still reads
            // `active`; landing after the `deleted` it raced, it must not hand
            // Teacher entitlements back for the rest of the period on a
            // subscription that no longer exists.
            await deliver(store, subscriptionEvent('evt_del', 'customer.subscription.deleted'));
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'canceled', tier: 'free' });

            const late = await deliverLate(
                store,
                subscriptionEvent('evt_late_update', 'customer.subscription.updated', { status: 'active' }),
            );

            expect(late.status).toBe(200);
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'canceled', tier: 'free' });
            expect(store.restored).toEqual([]);
        });

        it('refuses to reopen an ended subscription even if a concurrent read saw it live', async () => {
            // The window the live read leaves: two deliveries in flight at once,
            // the older read landing second. An ended subscription never comes
            // back, so the floor holds whatever the read says.
            await deliver(store, subscriptionEvent('evt_del_c', 'customer.subscription.deleted'));
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'active',
                customer: 'cus_1',
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });

            const raced = await deliverLate(store, subscriptionEvent('evt_raced', 'customer.subscription.updated'));

            expect(raced.body).toMatchObject({ ignored: 'terminal_status' });
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'canceled', tier: 'free' });
            expect(store.restored).toEqual([]);
        });

        it('re-runs the archival on the retry of an event whose archival failed after its write', async () => {
            // The row reads `canceled` after the first attempt, so a floor
            // keyed on the EMBEDDED status (`active` here) would skip the retry
            // and leave every score writable on a lapsed plan.
            store.remote.set('sub_1', {
                id: 'sub_1',
                status: 'canceled',
                customer: 'cus_1',
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                metadata: { user_id: 'teacher-1' },
            });
            const event = subscriptionEvent('evt_archive_flaky', 'customer.subscription.updated');
            const archive = store.applyFreeTierArchival;
            store.applyFreeTierArchival = async () => {
                throw new Error('connection reset');
            };
            await expect(handleStripeEvent(event, store, PRICE_TIERS)).rejects.toThrow('connection reset');
            // What stripe-webhook/index.ts does with a thrown error.
            await store.releaseEvent(event.id);
            expect(store.subscriptions.get('sub_1')?.status).toBe('canceled');
            store.applyFreeTierArchival = archive;

            const retry = await deliverLate(store, event);

            expect(retry.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.archived).toEqual(['teacher-1']);
        });

        it('retries, rather than applying the embedded copy, when Stripe cannot be read', async () => {
            const result = await handleStripeEvent(
                subscriptionEvent('evt_unreadable', 'customer.subscription.updated', { status: 'unpaid' }),
                store,
                PRICE_TIERS,
            );
            expect(result.status).toBeGreaterThanOrEqual(500);
            expect(result.body).toMatchObject({ retry: true });
            expect(store.released).toEqual(['evt_unreadable']);
            expect(store.subscriptions.size).toBe(0);
            expect(store.archived).toEqual([]);
        });
    });

    it('restores lapse-archived scores when an unpaid subscription is paid', async () => {
        await deliver(store, subscriptionEvent('evt_unpaid_r', 'customer.subscription.updated', { status: 'unpaid' }));
        expect(store.archived).toEqual(['teacher-1']);
        expect(store.restored).toEqual([]);

        await deliver(store, subscriptionEvent('evt_paid_r', 'customer.subscription.updated', { status: 'active' }));
        expect(store.restored).toEqual(['teacher-1']);
        // Restoring is not archiving again.
        expect(store.archived).toEqual(['teacher-1']);
    });

    it('restores on a trial, and on a brand-new subscription after a cancellation', async () => {
        await deliver(
            store,
            subscriptionEvent('evt_trial', 'customer.subscription.created', { id: 'sub_t', status: 'trialing' }),
        );
        expect(store.restored).toEqual(['teacher-1']);

        await deliver(store, subscriptionEvent('evt_del_t', 'customer.subscription.deleted', { id: 'sub_t' }));
        await deliver(
            store,
            subscriptionEvent('evt_new', 'customer.subscription.created', { id: 'sub_new', status: 'active' }),
        );
        expect(store.archived).toEqual(['teacher-1']);
        expect(store.restored).toEqual(['teacher-1', 'teacher-1']);
    });

    it('neither archives nor restores while a payment is past due', async () => {
        await deliver(store, subscriptionEvent('evt_pd_r', 'customer.subscription.updated', { status: 'past_due' }));
        expect(store.archived).toEqual([]);
        expect(store.restored).toEqual([]);
    });

    it('still lets an unpaid subscription come back, because paying the invoice can revive it', async () => {
        // `unpaid` archives but is NOT terminal — a floor there would strand the
        // customer who just settled the outstanding invoice.
        await deliver(store, subscriptionEvent('evt_unpaid', 'customer.subscription.updated', { status: 'unpaid' }));
        expect(store.subscriptions.get('sub_1')?.status).toBe('unpaid');

        await deliver(store, subscriptionEvent('evt_paid', 'customer.subscription.updated', { status: 'active' }));
        expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
    });

    it('does not archive on past_due — Stripe is still retrying the card', async () => {
        await deliver(store, subscriptionEvent('evt_pd', 'customer.subscription.updated', { status: 'past_due' }));
        expect(store.subscriptions.get('sub_1')?.status).toBe('past_due');
        expect(store.archived).toEqual([]);
    });

    // Decisions 21 and 25 (Codex round-4 review of #61, new major 1): a
    // card-paid Academy past due is inside the same 30-day grace as Stripe
    // Invoicing, so its row keeps naming Academy (subscription_is_live() in
    // 20261020180900 decides how long it pays). A card Teacher plan does not.
    it('keeps a card-paid Academy past due on Academy, and records it free once unpaid', async () => {
        const academy = { items: { data: [{ price: { id: 'price_academy_monthly' } }] } };
        await deliver(
            store,
            subscriptionEvent('evt_pd_academy', 'customer.subscription.updated', { status: 'past_due', ...academy }),
        );
        expect(store.subscriptions.get('sub_1')).toMatchObject({
            status: 'past_due',
            tier: 'academy',
            collection_method: null,
        });
        expect(store.archived).toEqual([]);

        await deliver(
            store,
            subscriptionEvent(
                'evt_unpaid_academy',
                'customer.subscription.updated',
                { status: 'unpaid', ...academy },
                EVENT_CREATED + 60,
            ),
        );
        expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'unpaid', tier: 'free' });
    });

    it('records a card Teacher plan past due as free, as before', async () => {
        await deliver(
            store,
            subscriptionEvent('evt_pd_teacher', 'customer.subscription.updated', { status: 'past_due' }),
        );
        expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'past_due', tier: 'free' });
    });

    it('records a failed invoice against the current Stripe state', async () => {
        store.remote.set('sub_1', {
            id: 'sub_1',
            status: 'unpaid',
            customer: 'cus_1',
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
        });

        const result = await handleStripeEvent(
            {
                id: 'evt_inv',
                type: 'invoice.payment_failed',
                data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
            },
            store,
            PRICE_TIERS,
        );

        expect(result.status).toBe(200);
        expect(store.subscriptions.get('sub_1')?.status).toBe('unpaid');
        expect(store.archived).toEqual(['teacher-1']);
    });

    it('ignores events it cannot attribute to a user', async () => {
        const result = await deliver(
            store,
            subscriptionEvent('evt_orphan', 'customer.subscription.updated', {
                metadata: null,
                customer: 'cus_unknown',
            }),
        );
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ignored: 'unknown_user' });
    });

    it('ignores unrelated event types without failing', async () => {
        const result = await handleStripeEvent(
            { id: 'evt_other', type: 'customer.updated', data: { object: {} } },
            store,
            PRICE_TIERS,
        );
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ignored: 'customer.updated' });
    });

    describe('a claim whose delivery never finished', () => {
        // The isolate can die between claiming an event and applying it: a
        // timeout on the Stripe read-back, an OOM, a deploy restarting the
        // worker. No catch runs, so nothing releases the claim -- and before
        // this it stayed forever, so every Stripe retry for the next three days
        // answered `200 duplicate`. For checkout.session.completed that is a
        // customer charged and never entitled (QA round 4, D2).
        const diedHolding = async (event: StripeEventLike) => {
            await store.claimEvent(event.id, event.type);
        };

        it('agrees with the window claim_stripe_event is called with', () => {
            // The fake compares in milliseconds; the handler hands the migration
            // an interval. The two have to mean the same thing.
            expect(STRIPE_EVENT_CLAIM_STALE_AFTER).toBe(`${STALE_AFTER_MS / 60_000} minutes`);
        });

        it('is reprocessed once the claim has gone stale', async () => {
            const event = subscriptionEvent('evt_orphaned', 'customer.subscription.updated');
            await diedHolding(event);
            expect(store.events.get('evt_orphaned')?.status).toBe('processing');

            store.clock += STALE_AFTER_MS + 1_000;
            const retry = await deliver(store, event);

            expect(retry.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            expect(store.events.get('evt_orphaned')?.status).toBe('done');
        });

        it('is left alone while the delivery holding it may still be running, and Stripe keeps trying', async () => {
            // Inside the window, a second delivery is genuinely concurrent, and
            // both applying it is exactly what the claim exists to stop. But it
            // is NOT a duplicate: nobody has applied this event, so a 200 would
            // make Stripe forget it -- and if the delivery holding the claim is
            // the one that died, there would be no later delivery to take the
            // claim over once it went stale (QA round 4, D2 follow-up).
            const event = subscriptionEvent('evt_inflight', 'customer.subscription.updated');
            await diedHolding(event);

            store.clock += STALE_AFTER_MS - 1_000;
            const second = await deliver(store, event);

            expect(second.status).toBe(409);
            expect(second.body).toMatchObject({ retry: true });
            expect(store.subscriptions.size).toBe(0);
            // The claim belongs to the other delivery: not ours to release, and
            // not ours to finish.
            expect(store.released).toEqual([]);
            expect(store.events.get('evt_inflight')?.status).toBe('processing');
        });

        it('is never reprocessed once it is done, however long ago', async () => {
            const event = subscriptionEvent('evt_finished', 'customer.subscription.updated');
            await deliver(store, event);
            expect(store.events.get('evt_finished')?.status).toBe('done');

            store.subscriptions.clear();
            store.clock += STALE_AFTER_MS * 100;
            const replay = await deliverLate(store, event);

            expect(replay.body).toMatchObject({ duplicate: true });
            expect(store.subscriptions.size).toBe(0);
        });

        it('leaves no claim behind when it asks Stripe to retry', async () => {
            const event = subscriptionEvent('evt_unreadable_claim', 'customer.subscription.updated');

            const result = await handleStripeEvent(event, store, PRICE_TIERS);

            expect(result.status).toBeGreaterThanOrEqual(500);
            expect(store.events.has('evt_unreadable_claim')).toBe(false);
        });

        describe('finishes the claim on every outcome it is done with', () => {
            // An `ignored:` answer is a decision, not a failure. Left
            // `processing`, each of these would be re-processed every time the
            // claim went stale, for as long as Stripe kept retrying.
            it('a checkout with nothing to subscribe', async () => {
                await handleStripeEvent(
                    {
                        id: 'evt_done_one_off',
                        type: 'checkout.session.completed',
                        created: EVENT_CREATED,
                        data: { object: { customer: 'cus_9', client_reference_id: 'teacher-9' } },
                    },
                    store,
                    PRICE_TIERS,
                );
                expect(store.events.get('evt_done_one_off')?.status).toBe('done');
            });

            it('an event nobody can be resolved for', async () => {
                await deliver(
                    store,
                    subscriptionEvent('evt_done_orphan', 'customer.subscription.updated', {
                        metadata: null,
                        customer: 'cus_unknown',
                    }),
                );
                expect(store.events.get('evt_done_orphan')?.status).toBe('done');
            });

            it('a subscription Stripe says does not exist', async () => {
                store.missing.add('sub_gone');
                await deliverLate(
                    store,
                    subscriptionEvent('evt_done_gone', 'customer.subscription.updated', { id: 'sub_gone' }),
                );
                expect(store.events.get('evt_done_gone')?.status).toBe('done');
            });

            it('an event refused by the terminal-status floor', async () => {
                await deliver(store, subscriptionEvent('evt_done_del', 'customer.subscription.deleted'));
                store.remote.set('sub_1', {
                    id: 'sub_1',
                    status: 'active',
                    customer: 'cus_1',
                    items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                    metadata: { user_id: 'teacher-1' },
                });
                await deliverLate(store, subscriptionEvent('evt_done_raced', 'customer.subscription.updated'));
                expect(store.events.get('evt_done_raced')?.status).toBe('done');
            });

            it('an event type we do not handle', async () => {
                await handleStripeEvent(
                    { id: 'evt_done_other', type: 'customer.updated', data: { object: {} } },
                    store,
                    PRICE_TIERS,
                );
                expect(store.events.get('evt_done_other')?.status).toBe('done');
            });
        });
    });

    describe('a second entitling subscription for one user', () => {
        // What the partial unique index refuses, and what the handler does with
        // the refusal (QA round 4, D1). It can only happen if both the expiry
        // and the idempotency key in checkoutFlow.ts were bypassed -- which is
        // the point of a layer that does not depend on an Edge Function having
        // run at all.
        it('is acknowledged, left unrecorded, and alerted on', async () => {
            await deliver(store, subscriptionEvent('evt_one', 'customer.subscription.created'));
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });

            const second = await deliver(
                store,
                subscriptionEvent('evt_two', 'customer.subscription.created', { id: 'sub_2' }),
            );

            expect(second.status).toBe(200);
            expect(second.body).toMatchObject({ ignored: 'duplicate_active_subscription' });
            // No row, so get_entitlements cannot entitle the customer twice --
            // and delete-account still cancels it, because it lists
            // subscriptions from Stripe rather than from here.
            expect(store.subscriptions.has('sub_2')).toBe(false);
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            const alert = store.logs.find((line) => line.startsWith('ALERT'));
            expect(alert).toContain('teacher-1');
            expect(alert).toContain('sub_1');
            expect(alert).toContain('sub_2');
            // The refusal IS the detection, so the money stops here rather than
            // when a human reads the alert: the subscription that was refused is
            // the one cancelled and refunded, and the recorded one is left
            // entitling the customer.
            expect(store.canceledInStripe).toEqual(['sub_2']);
            expect(store.refundedInStripe).toEqual(['sub_2']);
            // Not retried: the constraint would refuse it identically for three
            // days, burying the endpoint failures that matter.
            expect(store.events.get('evt_two')?.status).toBe('done');
            expect(store.released).toEqual([]);
            // And nothing was archived or restored off a row that never landed.
            expect(store.restored).toEqual(['teacher-1']);
            expect(store.archived).toEqual([]);
        });

        it('does not stand in the way of the subscription updating itself', async () => {
            await deliver(store, subscriptionEvent('evt_live', 'customer.subscription.created'));
            const update = await deliver(
                store,
                subscriptionEvent('evt_live_2', 'customer.subscription.updated', { cancel_at_period_end: true }),
            );
            expect(update.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')).toMatchObject({ cancel_at_period_end: true });
        });

        it.each([
            ['the cancellation failed', { cancelFails: true }],
            ['the refund failed', { refundOutcome: 'failed' as const }],
        ])('asks Stripe to redeliver when %s', async (_name, failure) => {
            await deliver(store, subscriptionEvent('evt_dup_one', 'customer.subscription.created'));
            Object.assign(store, failure);

            const second = await deliver(
                store,
                subscriptionEvent('evt_dup_two', 'customer.subscription.created', { id: 'sub_2' }),
            );

            // An unrefunded duplicate is money we are holding that is not ours,
            // and both halves are safe to repeat, so the retry is the only thing
            // that can still put it right without a human.
            expect(second.status).toBeGreaterThanOrEqual(500);
            expect(second.body).toMatchObject({ retry: true });
            expect(store.released).toEqual(['evt_dup_two']);
            expect(store.subscriptions.has('sub_2')).toBe(false);
            expect(store.logs.some((line) => line.startsWith('ALERT') && line.includes('sub_2'))).toBe(true);
        });

        it.each([
            // Caught while still trialing: billed nothing, so nothing to hand back.
            ['there was nothing to refund', 'nothing_to_refund' as const],
            // A paid invoice whose payment cannot be identified reads the same
            // way on every retry, so three days of 500s would bury the alert
            // rather than surface it.
            ['only a human can refund it', 'needs_human' as const],
        ])('acknowledges the event when %s', async (_name, outcome) => {
            await deliver(store, subscriptionEvent('evt_dup_tri_one', 'customer.subscription.created'));
            store.refundOutcome = outcome;

            const second = await deliver(
                store,
                subscriptionEvent('evt_dup_tri_two', 'customer.subscription.created', { id: 'sub_2' }),
            );

            expect(second.status).toBe(200);
            expect(second.body).toMatchObject({ ignored: 'duplicate_active_subscription' });
            expect(store.canceledInStripe).toEqual(['sub_2']);
            expect(store.released).toEqual([]);
            expect(store.events.get('evt_dup_tri_two')?.status).toBe('done');
            const alert = store.logs.find((line) => line.startsWith('ALERT') && line.includes('sub_2'));
            expect(alert).toContain(outcome);
        });

        describe('a refund the event that found it could not finish', () => {
            /**
             * QA round 4 review of #56, finding 2. Asking Stripe to redeliver is
             * only a fix if the redelivery comes back to the refund, and it does
             * not: the CANCEL half succeeded, so the duplicate reads `canceled`
             * on the retry, `canceled` is not an entitling status, the partial
             * unique index has nothing to refuse, and the duplicate branch --
             * the only code that ever attempted a refund -- is never entered
             * again. The event is acknowledged 200 and the money stays ours.
             */
            const duplicateWithFailedRefund = async () => {
                await deliver(store, subscriptionEvent('evt_owed_one', 'customer.subscription.created'));
                store.refundOutcome = 'failed';
                const refused = await deliver(
                    store,
                    subscriptionEvent('evt_owed_two', 'customer.subscription.created', { id: 'sub_2' }),
                );
                return refused;
            };

            it('writes the debt down before it touches Stripe', async () => {
                // Before, not after: an isolate that dies between the cancel and
                // the refund has still charged the customer twice, and this row
                // is the only thing that would know.
                const order: string[] = [];
                const realRecord = store.recordPendingDuplicateUndo;
                store.recordPendingDuplicateUndo = async (id, userId) => {
                    order.push('record');
                    return realRecord(id, userId);
                };
                const realCancel = store.cancelDuplicateSubscription;
                store.cancelDuplicateSubscription = async (id) => {
                    order.push('stripe');
                    return realCancel(id);
                };

                await duplicateWithFailedRefund();

                expect(order).toEqual(['record', 'stripe']);
                expect(store.ledger.get('sub_2')).toMatchObject({ userId: 'teacher-1', state: 'pending' });
            });

            it('retries the refund from a later delivery, when nothing looks like a duplicate any more', async () => {
                const refused = await duplicateWithFailedRefund();
                expect(refused.status).toBeGreaterThanOrEqual(500);
                expect(store.refundedInStripe).toEqual([]);
                expect(store.ledger.get('sub_2')?.state).toBe('pending');

                // Stripe redelivers. By now our own cancel has landed, so the
                // duplicate is `canceled` in Stripe -- which is exactly why the
                // old code never got back to the refund.
                store.refundOutcome = 'refunded';
                store.remote.set('sub_2', {
                    id: 'sub_2',
                    status: 'canceled',
                    customer: 'cus_1',
                    items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                    metadata: { user_id: 'teacher-1' },
                });
                const redelivery = await handleStripeEvent(
                    subscriptionEvent('evt_owed_two', 'customer.subscription.created', {
                        id: 'sub_2',
                        status: 'canceled',
                    }),
                    store,
                    PRICE_TIERS,
                );

                // The duplicate branch is NOT what did it: the write went
                // through as an ordinary cancellation.
                expect(redelivery.status).toBe(200);
                expect(redelivery.body).toMatchObject({ applied: 'subscription_upserted' });
                // And the money is back.
                expect(store.refundedInStripe).toEqual(['sub_2']);
                expect(store.ledger.get('sub_2')?.state).toBe('resolved');
                expect(store.logs.some((line) => line.includes('was still owed an undo'))).toBe(true);
                // The subscription that was recorded is untouched throughout.
                expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            });

            it('is retried by an unrelated event about the duplicate too', async () => {
                // The cancel we issued produces its own events, and any of them
                // is another chance -- which matters because Stripe eventually
                // stops retrying the event that found the duplicate.
                await duplicateWithFailedRefund();
                store.refundOutcome = 'refunded';

                const deleted = await deliver(
                    store,
                    subscriptionEvent('evt_owed_deleted', 'customer.subscription.deleted', { id: 'sub_2' }),
                );

                expect(deleted.status).toBe(200);
                expect(store.refundedInStripe).toEqual(['sub_2']);
                expect(store.ledger.get('sub_2')?.state).toBe('resolved');
            });

            it('keeps asking while the refund keeps failing, and keeps the debt written down', async () => {
                await duplicateWithFailedRefund();

                const again = await deliver(
                    store,
                    subscriptionEvent('evt_owed_again', 'customer.subscription.deleted', { id: 'sub_2' }),
                );

                expect(again.status).toBeGreaterThanOrEqual(500);
                expect(again.body).toMatchObject({ error: 'duplicate_not_undone', retry: true });
                expect(store.released).toContain('evt_owed_again');
                expect(store.ledger.get('sub_2')).toMatchObject({ state: 'pending' });
                // Every attempt is counted, which is how a human tells "Stripe
                // had a bad minute" from "no delivery will ever manage this".
                expect(store.ledger.get('sub_2')?.attempts).toBeGreaterThan(1);
                // Nothing was applied off the back of it.
                expect(store.subscriptions.has('sub_2')).toBe(false);
            });

            it('stops retrying a refund only a human can make, and says so in the ledger', async () => {
                await deliver(store, subscriptionEvent('evt_human_one', 'customer.subscription.created'));
                store.refundOutcome = 'needs_human';
                const refused = await deliver(
                    store,
                    subscriptionEvent('evt_human_two', 'customer.subscription.created', { id: 'sub_2' }),
                );

                // Acknowledged, as before -- an unidentifiable payment reads the
                // same way on every retry, and three days of 500s would bury the
                // alert rather than surface it.
                expect(refused.status).toBe(200);
                expect(store.ledger.get('sub_2')?.state).toBe('needs_human');

                // And nothing retries it, so a later event about that
                // subscription is not held up by a debt no delivery can settle.
                store.cancelDuplicateSubscription = async () => {
                    throw new Error('should not be retried');
                };
                const later = await deliver(
                    store,
                    subscriptionEvent('evt_human_later', 'customer.subscription.deleted', { id: 'sub_2' }),
                );
                expect(later.status).toBe(200);
            });

            it('leaves the ledger clean when the first attempt settles it', async () => {
                // The common case, and the one that must not become slower: no
                // row left pending, and no retry asked for.
                await deliver(store, subscriptionEvent('evt_clean_one', 'customer.subscription.created'));
                const second = await deliver(
                    store,
                    subscriptionEvent('evt_clean_two', 'customer.subscription.created', { id: 'sub_2' }),
                );

                expect(second.status).toBe(200);
                expect(store.ledger.get('sub_2')?.state).toBe('resolved');
                expect(store.released).toEqual([]);
                // A later event about it asks Stripe for nothing.
                store.cancelDuplicateSubscription = async () => {
                    throw new Error('should not be retried');
                };
                expect((await deliver(store, subscriptionEvent('evt_clean_later', 'invoice.paid'))).status).toBe(200);
            });

            it.each([
                ['refunded', 'refunded' as const, 'resolved' as const],
                // Caught while still trialing: billed nothing, so nothing is owed.
                ['nothing was taken', 'nothing_to_refund' as const, 'resolved' as const],
                ['only a human can refund it', 'needs_human' as const, 'needs_human' as const],
                ['the refund failed', 'failed' as const, 'pending' as const],
            ])('records %s as %s', (_name, refund, state) => {
                expect(duplicateUndoStateOf({ stopped: true, refund, detail: '' })).toBe(state);
            });

            it('records a cancel that did not stop as still owed, whatever the refund did', () => {
                // A duplicate that can still bill is not undone even if the
                // money for the period already billed is back.
                expect(duplicateUndoStateOf({ stopped: false, refund: 'refunded', detail: '' })).toBe('pending');
            });
        });

        it('does not stand in the way of a new subscription after a cancellation', async () => {
            await deliver(store, subscriptionEvent('evt_old', 'customer.subscription.created'));
            await deliver(store, subscriptionEvent('evt_old_gone', 'customer.subscription.deleted'));
            const fresh = await deliver(
                store,
                subscriptionEvent('evt_fresh', 'customer.subscription.created', { id: 'sub_3' }),
            );
            expect(fresh.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_3')).toMatchObject({ status: 'active', tier: 'teacher' });
        });
    });

    describe('writes that land out of order', () => {
        // The window the live read-back cannot close (QA round 4, D3): both
        // deliveries read the CURRENT state, so neither applies a stale copy,
        // but their writes can still land in the wrong order -- A reads active,
        // B reads the newer past_due, B writes, A writes active. The row then
        // says a customer whose card failed is paid up until the next event
        // about them, a month or a year away.

        it('refuses a write carrying an older event stamp than the row holds', async () => {
            await deliver(
                store,
                subscriptionEvent(
                    'evt_newer',
                    'customer.subscription.updated',
                    { status: 'past_due' },
                    EVENT_CREATED + 60,
                ),
            );
            expect(store.subscriptions.get('sub_1')?.status).toBe('past_due');

            // A's read saw the state before B's change; its write lands second.
            const late = await deliver(
                store,
                subscriptionEvent('evt_older', 'customer.subscription.updated', { status: 'active' }, EVENT_CREATED),
            );

            // Still a 200: Stripe must not be asked to retry an event that is
            // simply too old to matter.
            expect(late.status).toBe(200);
            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'past_due', tier: 'free' });
            expect(store.staleWritesRefused).toEqual(['sub_1']);
            // The archival and restore that follow a write read the user's
            // entitlements back from the database, so the dropped write cannot
            // archive a customer whose row still says past_due either.
            expect(store.archived).toEqual([]);
        });

        it('applies a write carrying a newer stamp', async () => {
            await deliver(store, subscriptionEvent('evt_first_stamp', 'customer.subscription.updated'));
            const next = await deliver(
                store,
                subscriptionEvent(
                    'evt_second_stamp',
                    'customer.subscription.updated',
                    { status: 'past_due' },
                    EVENT_CREATED + 60,
                ),
            );
            expect(next.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')?.status).toBe('past_due');
        });

        it('lets a write through against a row written before the stamp existed', async () => {
            // Every row that predates the migration has no stamp. Refusing
            // those would freeze them for good.
            store.subscriptions.set('sub_1', {
                ...subscriptionRowFrom(
                    { id: 'sub_1', status: 'active', items: { data: [{ price: { id: 'price_teacher_annual' } }] } },
                    'teacher-1',
                    PRICE_TIERS,
                ),
                last_event_created_at: null,
            });

            await deliver(store, subscriptionEvent('evt_stamps_it', 'customer.subscription.updated'));

            expect(store.subscriptions.get('sub_1')?.last_event_created_at).toBe(
                new Date(EVENT_CREATED * 1000).toISOString(),
            );
            expect(store.staleWritesRefused).toEqual([]);
        });

        it('keeps the row stamp when a write carries none', async () => {
            // An unstamped write is applied -- refusing it would swallow a
            // legitimate change -- but it must not wipe the high-water mark, or
            // the next stale event walks straight in.
            await deliver(store, subscriptionEvent('evt_stamped', 'customer.subscription.updated'));
            const unstamped = {
                ...subscriptionEvent('evt_unstamped', 'customer.subscription.updated', { status: 'past_due' }),
                created: undefined,
            };

            await deliver(store, unstamped);

            expect(store.subscriptions.get('sub_1')).toMatchObject({
                status: 'past_due',
                last_event_created_at: new Date(EVENT_CREATED * 1000).toISOString(),
            });

            const older = await deliver(
                store,
                subscriptionEvent(
                    'evt_older_still',
                    'customer.subscription.updated',
                    { status: 'active' },
                    EVENT_CREATED - 60,
                ),
            );
            expect(older.status).toBe(200);
            expect(store.subscriptions.get('sub_1')?.status).toBe('past_due');
        });
    });

    describe('two deliveries about one subscription at once', () => {
        // What the staleness trigger cannot see (QA round 4, D3 follow-up).
        // Stripe stamps `created` to the second, and equal stamps have to pass
        // the trigger -- a retry of one event must be able to write its own
        // state again -- so two events created inside the SAME second and
        // delivered concurrently could still land in the order they READ in
        // rather than the order they wrote in. The per-subscription write lock
        // makes the read and the write one step, which is the only thing that
        // orders them.
        const activeRemote = { status: 'active' };
        const pastDueRemote = { status: 'past_due' };
        const remote = (overrides: Partial<StripeSubscriptionLike>): StripeSubscriptionLike => ({
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
            ...overrides,
        });

        it('agrees with the window claim_subscription_write is called with', () => {
            expect(STRIPE_SUBSCRIPTION_LOCK_STALE_AFTER).toBe(`${LOCK_STALE_AFTER_MS / 60_000} minutes`);
        });

        it('leases the write for longer than an invocation can run', () => {
            // "An Edge Function cannot run for anything like two minutes" was
            // the old comment, and it was wrong (QA round 4 review of #56,
            // finding 3): a delivery stalled inside the Stripe read this lock is
            // held across outlived its own lease.
            expect(STRIPE_SUBSCRIPTION_LOCK_STALE_AFTER_MS).toBeGreaterThan(EDGE_FUNCTION_WALL_CLOCK_MS);
        });

        it('refuses the write of a delivery whose lease was taken over', async () => {
            // The whole of finding 3, in order. A reads `past_due` and stalls on
            // its way to the write for longer than its own lease. B takes the
            // lease over, reads the newer `active`, writes it, releases. A then
            // writes -- and before the fix nothing refused it, because only the
            // RELEASE ever checked whose lease it was and the staleness trigger
            // cannot order two events Stripe stamped in the same second. The row
            // ended up saying a customer whose card had just been fixed was
            // past_due, until the next event about them a month or a year later.
            store.remote.set('sub_1', remote(pastDueRemote));
            const gate = latch();
            const realUpsert = store.upsertSubscription;
            let suspend = true;
            store.upsertSubscription = async (row, holder) => {
                if (suspend) {
                    suspend = false;
                    gate.arrive();
                    await gate.released;
                }
                return realUpsert(row, holder);
            };

            const stalled = handleStripeEvent(
                subscriptionEvent('evt_lease_a', 'customer.subscription.updated', pastDueRemote),
                store,
                PRICE_TIERS,
            );
            await gate.arrived;

            // A is still inside its write when its lease goes stale.
            store.clock += LOCK_STALE_AFTER_MS + 1_000;
            store.remote.set('sub_1', remote(activeRemote));
            const tookOver = await handleStripeEvent(
                subscriptionEvent('evt_lease_b', 'customer.subscription.updated', activeRemote),
                store,
                PRICE_TIERS,
            );

            expect(tookOver.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')?.status).toBe('active');

            gate.release();
            const stalledResult = await stalled;

            // Nothing was written, so the 503 is honest and the redelivery can
            // read Stripe again rather than re-applying a minutes-old answer.
            expect(stalledResult.status).toBe(503);
            expect(stalledResult.body).toMatchObject({ error: 'subscription_write_lease_lost', retry: true });
            expect(store.writesRefusedWithoutLease).toEqual(['sub_1']);
            expect(store.subscriptions.get('sub_1')?.status).toBe('active');
            // The claim goes with it: a 503 Stripe will redeliver must not read
            // as a duplicate when it does. (Only the call is asserted, not the
            // row: `held` on this fake is one claim stamp for the whole store,
            // where the real one closes over it per request, so across an
            // overlap it is the second delivery's.)
            expect(store.released).toEqual(['evt_lease_a']);
            // And the trigger never fired: the two stamps are equal, which is
            // exactly why the lease had to be checked at the write.
            expect(store.staleWritesRefused).toEqual([]);
        });

        it('carries the holder into the write, so there is a lease to check', async () => {
            // The mechanism the test above turns on: a write that did not carry
            // the lease token could not be refused by one.
            store.remote.set('sub_1', remote(activeRemote));
            const seen: string[] = [];
            const realUpsert = store.upsertSubscription;
            store.upsertSubscription = async (row, holder) => {
                seen.push(holder);
                return realUpsert(row, holder);
            };

            await deliverLate(store, subscriptionEvent('evt_holder', 'customer.subscription.updated'));

            expect(seen).toHaveLength(1);
            // The token claim_subscription_write answered with, and no other.
            expect(seen[0]).toBe(`lock-${store.locksTaken}`);
        });

        it('refuses the second delivery and asks Stripe to redeliver it', async () => {
            // A reads `active` and is suspended on its way to the write. The
            // card then fails in Stripe, in the same second, and B arrives
            // carrying the newer change. Without the lock B would read
            // `past_due`, write it, and then A's suspended write would put
            // `active` back -- a customer whose card failed, recorded as paid up
            // until the next event about them.
            store.remote.set('sub_1', remote(activeRemote));
            const gate = latch();
            const realUpsert = store.upsertSubscription;
            let suspend = true;
            store.upsertSubscription = async (row, holder) => {
                if (suspend) {
                    suspend = false;
                    gate.arrive();
                    await gate.released;
                }
                return realUpsert(row, holder);
            };

            const first = handleStripeEvent(
                subscriptionEvent('evt_race_a', 'customer.subscription.updated', activeRemote),
                store,
                PRICE_TIERS,
            );
            await gate.arrived;

            store.remote.set('sub_1', remote(pastDueRemote));
            const second = await handleStripeEvent(
                subscriptionEvent('evt_race_b', 'customer.subscription.updated', pastDueRemote),
                store,
                PRICE_TIERS,
            );

            expect(second.status).toBe(503);
            expect(second.body).toMatchObject({ retry: true });
            // Its claim is released, so the redelivery Stripe is being asked for
            // is processed rather than answered as a duplicate.
            expect(store.released).toEqual(['evt_race_b']);
            expect(store.events.has('evt_race_b')).toBe(false);

            gate.release();
            await first;
            expect(store.subscriptions.get('sub_1')?.status).toBe('active');
            // The lock is given back, so the redelivery gets it...
            expect(store.locks.size).toBe(0);

            const redelivery = await handleStripeEvent(
                subscriptionEvent('evt_race_b', 'customer.subscription.updated', pastDueRemote),
                store,
                PRICE_TIERS,
            );

            // ...and reads Stripe AFTER A's write, so what lands is the current
            // state and not whichever delivery happened to write last.
            expect(redelivery.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')?.status).toBe('past_due');
            // And the trigger never fired: the two stamps are equal, which is
            // exactly why the lock had to do this rather than the comparison.
            expect(store.staleWritesRefused).toEqual([]);
        });

        it('gives the lock back after every delivery, including a failed one', async () => {
            store.remote.set('sub_1', remote(activeRemote));
            await deliverLate(store, subscriptionEvent('evt_lock_ok', 'customer.subscription.updated'));
            expect(store.locks.size).toBe(0);

            store.applyFreeTierArchival = async () => {
                throw new Error('connection reset');
            };
            store.remote.set('sub_1', remote({ status: 'canceled' }));
            await expect(
                handleStripeEvent(
                    subscriptionEvent('evt_lock_throw', 'customer.subscription.updated', { status: 'canceled' }),
                    store,
                    PRICE_TIERS,
                ),
            ).rejects.toThrow('connection reset');

            // A lease nobody released would refuse every later event about this
            // subscription until it went stale.
            expect(store.locks.size).toBe(0);
        });

        it('takes a lock over once the delivery holding it is long gone', async () => {
            // The lease, for the same reason the event claim has one: an isolate
            // killed mid-write releases nothing.
            store.remote.set('sub_1', remote(activeRemote));
            await store.lockSubscription('sub_1');

            const refused = await deliverLate(
                store,
                subscriptionEvent('evt_locked_out', 'customer.subscription.updated'),
            );
            expect(refused.status).toBe(503);

            store.clock += LOCK_STALE_AFTER_MS + 1_000;
            const taken = await deliverLate(
                store,
                subscriptionEvent('evt_takes_over', 'customer.subscription.updated'),
            );

            expect(taken.body).toMatchObject({ applied: 'subscription_upserted' });
            expect(store.subscriptions.get('sub_1')?.status).toBe('active');
        });

        it('locks the subscription a checkout and an invoice are about too', async () => {
            // All three paths that read Stripe and write the row take it; a path
            // that did not would be free to interleave with the ones that do.
            store.remote.set('sub_1', remote(activeRemote));
            await store.lockSubscription('sub_1');

            const checkout = await handleStripeEvent(
                {
                    id: 'evt_checkout_locked',
                    type: 'checkout.session.completed',
                    created: EVENT_CREATED,
                    data: { object: { customer: 'cus_1', client_reference_id: 'teacher-1', subscription: 'sub_1' } },
                },
                store,
                PRICE_TIERS,
            );
            const invoice = await handleStripeEvent(
                {
                    id: 'evt_invoice_locked',
                    type: 'invoice.paid',
                    created: EVENT_CREATED,
                    data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
                },
                store,
                PRICE_TIERS,
            );

            expect(checkout.status).toBe(503);
            expect(invoice.status).toBe(503);
            expect(store.subscriptions.size).toBe(0);
            expect(store.released).toEqual(['evt_checkout_locked', 'evt_invoice_locked']);
        });
    });

    describe('renewals and pauses', () => {
        it.each(['invoice.paid', 'invoice.payment_succeeded'])(
            'applies the subscription Stripe holds now on %s',
            async (type) => {
                // Unhandled, these left the row holding the period end that had
                // just been superseded, so get_entitlements saw an expired plan
                // and dropped the teacher to free limits until some other event
                // arrived (QA round 4, D6). Same shape as
                // invoice.payment_failed: read the subscription back, apply it.
                store.remote.set('sub_1', {
                    id: 'sub_1',
                    status: 'active',
                    customer: 'cus_1',
                    current_period_end: 1_900_000_000,
                    items: { data: [{ price: { id: 'price_teacher_annual' } }] },
                    metadata: { user_id: 'teacher-1' },
                });

                const result = await handleStripeEvent(
                    {
                        id: `evt_${type}`,
                        type,
                        created: EVENT_CREATED,
                        data: { object: { customer: 'cus_1', subscription: 'sub_1' } },
                    },
                    store,
                    PRICE_TIERS,
                );

                expect(result.status).toBe(200);
                expect(result.body).toMatchObject({ applied: 'invoice_recorded' });
                expect(store.subscriptions.get('sub_1')).toMatchObject({
                    status: 'active',
                    tier: 'teacher',
                    current_period_end: new Date(1_900_000_000 * 1000).toISOString(),
                });
                expect(store.restored).toEqual(['teacher-1']);
            },
        );

        it('stops a paused subscription entitling, and entitles again on resume', async () => {
            // A pause bills nothing. Unhandled, the row kept saying `active` and
            // kept entitling for free (QA round 4, D6).
            await deliver(store, subscriptionEvent('evt_paused', 'customer.subscription.paused', { status: 'paused' }));

            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'paused', tier: 'free' });
            // Not archived: a pause is reversible, and `paused` is not an
            // archiving status, so the teacher's scores stay as they are.
            expect(store.archived).toEqual([]);

            await deliver(
                store,
                subscriptionEvent(
                    'evt_resumed',
                    'customer.subscription.resumed',
                    { status: 'active' },
                    EVENT_CREATED + 60,
                ),
            );

            expect(store.subscriptions.get('sub_1')).toMatchObject({ status: 'active', tier: 'teacher' });
            expect(store.restored).toEqual(['teacher-1']);
        });
    });
});

/**
 * Launch-fix item 16, decision 70(1): an event for an account whose deletion
 * is pending answers 503, writes nothing and releases its claim, so Stripe's
 * retry is processed normally if the deletion is abandoned, or by the
 * deleted-account path (deletedAccountBilling.ts) once it has completed.
 */
describe('an account whose deletion is pending', () => {
    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
    });

    const checkout = (id = 'evt_checkout_pending'): StripeEventLike => ({
        id,
        type: 'checkout.session.completed',
        created: EVENT_CREATED,
        data: {
            object: {
                id: 'cs_1',
                customer: 'cus_1',
                subscription: 'sub_1',
                client_reference_id: 'teacher-1',
                metadata: { user_id: 'teacher-1', consent_id: 'consent-1' },
                amount_total: 2100,
                currency: 'eur',
            },
        },
    });

    /** Nothing at all was written for the account, and the claim is gone. */
    const expectNothingWritten = (eventId: string) => {
        expect(store.writes).toEqual([]);
        expect(store.subscriptions.size).toBe(0);
        expect(store.customers.size).toBe(0);
        expect(store.archived).toEqual([]);
        expect(store.restored).toEqual([]);
        expect(store.purchases).toEqual([]);
        expect(store.cancellations).toEqual([]);
        expect(store.locks.size).toBe(0);
        expect(store.events.has(eventId)).toBe(false);
        expect(store.released).toContain(eventId);
    };

    it('refuses a subscription event with 503, writes nothing and releases the claim', async () => {
        store.deletion.set('teacher-1', 'pending');
        const result = await deliver(store, subscriptionEvent('evt_pending', 'customer.subscription.updated'));
        expect(result).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expectNothingWritten('evt_pending');
        // Refused before the lock: not even Stripe's copy was read under it.
        expect(store.locksTaken).toBe(0);
        expect(store.deletionChecks).toEqual(['teacher-1']);
    });

    it('refuses a cancellation the same way, so it neither archives nor queues the confirmation', async () => {
        store.deletion.set('teacher-1', 'pending');
        const event = subscriptionEvent('evt_pending_cancel', 'customer.subscription.updated', {
            cancel_at_period_end: true,
        });
        event.data = { ...event.data, previous_attributes: { cancel_at_period_end: false } };
        const result = await deliver(store, event);
        expect(result.status).toBe(503);
        expectNothingWritten('evt_pending_cancel');
    });

    it('refuses a checkout before it links the customer or completes the consent', async () => {
        store.deletion.set('teacher-1', 'pending');
        store.remote.set('sub_1', {
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
        });
        const result = await handleStripeEvent(checkout(), store, PRICE_TIERS);
        expect(result).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expectNothingWritten('evt_checkout_pending');
        expect(store.locksTaken).toBe(0);
    });

    it('refuses an invoice for a recorded subscription before the lock', async () => {
        await deliver(store, subscriptionEvent('evt_start', 'customer.subscription.created'));
        const before = { writes: store.writes.length, locks: store.locksTaken };
        store.deletion.set('teacher-1', 'pending');
        const result = await handleStripeEvent(
            { id: 'evt_inv_pending', type: 'invoice.payment_failed', data: { object: { subscription: 'sub_1' } } },
            store,
            PRICE_TIERS,
        );
        expect(result).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expect(store.writes.length).toBe(before.writes);
        expect(store.locksTaken).toBe(before.locks);
        expect(store.events.has('evt_inv_pending')).toBe(false);
    });

    it('refuses an invoice whose payer only Stripe names inside the lock, before the write, and unlocks', async () => {
        store.deletion.set('teacher-1', 'pending');
        store.remote.set('sub_1', {
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
        });
        const result = await handleStripeEvent(
            { id: 'evt_inv_first', type: 'invoice.paid', data: { object: { subscription: 'sub_1' } } },
            store,
            PRICE_TIERS,
        );
        expect(result).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expectNothingWritten('evt_inv_first');
        expect(store.locksTaken).toBe(1);
    });

    it('refuses on a check it could not answer, and asks for the retry', async () => {
        store.deletion.set('teacher-1', 'unknown');
        const result = await deliver(store, subscriptionEvent('evt_unknown', 'customer.subscription.updated'));
        expect(result).toEqual({ status: 503, body: { error: 'deletion_check_unavailable', retry: true } });
        expectNothingWritten('evt_unknown');
    });

    it('deletion abandoned: the retried event is processed normally, exactly once', async () => {
        const event = subscriptionEvent('evt_retry', 'customer.subscription.updated', { cancel_at_period_end: true });
        event.data = { ...event.data, previous_attributes: { cancel_at_period_end: false } };
        store.deletion.set('teacher-1', 'pending');
        expect((await deliver(store, event)).status).toBe(503);

        // The deletion is abandoned (settle_account_deletion_attempt): clear again.
        store.deletion.delete('teacher-1');
        const retried = await deliverLate(store, event);
        expect(retried).toEqual({ status: 200, body: { received: true, applied: 'subscription_upserted' } });
        expect(store.subscriptions.get('sub_1')).toMatchObject({ user_id: 'teacher-1', cancel_at_period_end: true });
        expect(store.cancellations).toHaveLength(1);
        expect(store.events.get('evt_retry')?.status).toBe('done');

        // Stripe redelivers once more: a duplicate, nothing applied again.
        const again = await deliverLate(store, event);
        expect(again).toEqual({ status: 200, body: { received: true, duplicate: true } });
        expect(store.writes).toEqual(['sub_1']);
        expect(store.cancellations).toHaveLength(1);
    });

    it('deletion abandoned: a retried checkout links, records and confirms the purchase once', async () => {
        store.remote.set('sub_1', {
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
        });
        store.deletion.set('teacher-1', 'pending');
        expect((await handleStripeEvent(checkout(), store, PRICE_TIERS)).status).toBe(503);
        store.deletion.delete('teacher-1');
        expect((await handleStripeEvent(checkout(), store, PRICE_TIERS)).status).toBe(200);
        expect((await handleStripeEvent(checkout(), store, PRICE_TIERS)).body).toMatchObject({ duplicate: true });
        expect(store.customers.get('cus_1')).toBe('teacher-1');
        expect(store.writes).toEqual(['sub_1']);
        expect(store.purchases).toHaveLength(1);
    });

    it('deletion completed: the retried event goes through the deleted-account path and cancels', async () => {
        const event = subscriptionEvent('evt_after', 'customer.subscription.updated');
        store.deletion.set('teacher-1', 'pending');
        expect((await deliver(store, event)).status).toBe(503);

        // The deletion completed: the Auth user is gone, and its marker with it.
        store.deletion.delete('teacher-1');
        store.deletedUsers.add('teacher-1');
        const retried = await deliverLate(store, event);
        expect(retried.status).toBe(200);
        // deletedAccountBilling.ts: still able to bill, so cancelled now; no row.
        expect(store.stripeCancelledForDeletedAccount).toEqual(['sub_1']);
        expect(store.subscriptions.size).toBe(0);
        expect(store.logs.some((line) => /belonged to a deleted account; cancelled it/.test(line))).toBe(true);
    });

    it('deletion completed: a retried checkout links nothing and its subscription is cancelled', async () => {
        store.remote.set('sub_1', {
            id: 'sub_1',
            status: 'active',
            customer: 'cus_1',
            current_period_end: 1_800_000_000,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: 'teacher-1' },
        });
        store.deletion.set('teacher-1', 'pending');
        expect((await handleStripeEvent(checkout(), store, PRICE_TIERS)).status).toBe(503);
        store.deletion.delete('teacher-1');
        store.deletedUsers.add('teacher-1');
        expect((await handleStripeEvent(checkout(), store, PRICE_TIERS)).status).toBe(200);
        expect(store.customers.size).toBe(0);
        expect(store.subscriptions.size).toBe(0);
        expect(store.stripeCancelledForDeletedAccount).toEqual(['sub_1']);
    });

    it('asks about every account an invoice is tied to, and leaves other accounts alone', async () => {
        await deliver(store, subscriptionEvent('evt_start', 'customer.subscription.created'));
        store.deletion.set('someone-else', 'pending');
        store.deletionChecks = [];
        const result = await handleStripeEvent(
            { id: 'evt_inv_ok', type: 'invoice.paid', data: { object: { customer: 'cus_1', subscription: 'sub_1' } } },
            store,
            PRICE_TIERS,
        );
        expect(result.status).toBe(200);
        // Before the lock; then, after Stripe's read, before the row and
        // before the scores (decision 72(2)).
        expect(store.deletionChecks).toEqual(['teacher-1', 'teacher-1', 'teacher-1']);
    });
});

/**
 * Codex r1 finding 3 on #73, decision 72(2): the check before the lock is a
 * moment, not a lock. A deletion can begin while the event reads Stripe, or
 * between the row's write and the archive or restore that follows it; the
 * webhook asks again right before each, and on a pending answer writes nothing
 * more, releases the claim and answers 503 -- so the retry is processed
 * normally if the deletion is abandoned.
 */
describe('a deletion that begins while the event is being applied', () => {
    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
    });

    const ACTIVE: StripeSubscriptionLike = {
        id: 'sub_1',
        status: 'active',
        customer: 'cus_1',
        current_period_end: 1_800_000_000,
        items: { data: [{ price: { id: 'price_teacher_annual' } }] },
        metadata: { user_id: 'teacher-1' },
    };
    /** Stripe's read is where the deletion begins: clear before it, pending after. */
    const deletionBeginsDuringStripeRead = () => {
        const read = store.fetchSubscription;
        store.fetchSubscription = async (id: string) => {
            store.deletion.set('teacher-1', 'pending');
            return read(id);
        };
    };
    const refusedAndReleased = (result: unknown, eventId: string) => {
        expect(result).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expect(store.events.has(eventId)).toBe(false);
        expect(store.released).toContain(eventId);
        expect(store.locks.size).toBe(0);
    };

    it('a subscription event: nothing written after the Stripe read, the claim released', async () => {
        deletionBeginsDuringStripeRead();
        const result = await deliver(store, subscriptionEvent('evt_race_sub', 'customer.subscription.updated'));
        refusedAndReleased(result, 'evt_race_sub');
        expect(store.writes).toEqual([]);
        expect(store.subscriptions.size).toBe(0);
        expect(store.restored).toEqual([]);
        expect(store.cancellations).toEqual([]);
    });

    it('a checkout: the customer link made before it stands, but no subscription row and no purchase notice', async () => {
        store.remote.set('sub_1', ACTIVE);
        deletionBeginsDuringStripeRead();
        const result = await handleStripeEvent(
            {
                id: 'evt_race_checkout',
                type: 'checkout.session.completed',
                created: EVENT_CREATED,
                data: {
                    object: {
                        id: 'cs_1',
                        customer: 'cus_1',
                        subscription: 'sub_1',
                        client_reference_id: 'teacher-1',
                        metadata: { user_id: 'teacher-1', consent_id: 'consent-1' },
                        amount_total: 2100,
                        currency: 'eur',
                    },
                },
            },
            store,
            PRICE_TIERS,
        );
        refusedAndReleased(result, 'evt_race_checkout');
        expect(store.writes).toEqual([]);
        expect(store.purchases).toEqual([]);
    });

    it('an invoice: nothing written after the Stripe read', async () => {
        await deliver(store, subscriptionEvent('evt_start', 'customer.subscription.created'));
        const writes = store.writes.length;
        deletionBeginsDuringStripeRead();
        const result = await handleStripeEvent(
            { id: 'evt_race_inv', type: 'invoice.paid', data: { object: { subscription: 'sub_1' } } },
            store,
            PRICE_TIERS,
        );
        refusedAndReleased(result, 'evt_race_inv');
        expect(store.writes.length).toBe(writes);
    });

    it('between the row and its restore: no scores restored, the claim released', async () => {
        const upsert = store.upsertSubscription;
        store.upsertSubscription = async (row, holder) => {
            const written = await upsert(row, holder);
            store.deletion.set('teacher-1', 'pending');
            return written;
        };
        const result = await deliver(store, subscriptionEvent('evt_race_restore', 'customer.subscription.updated'));
        refusedAndReleased(result, 'evt_race_restore');
        expect(store.restored).toEqual([]);
        expect(store.archived).toEqual([]);
    });

    it('between the row and its archive: no scores archived', async () => {
        const upsert = store.upsertSubscription;
        store.upsertSubscription = async (row, holder) => {
            const written = await upsert(row, holder);
            store.deletion.set('teacher-1', 'pending');
            return written;
        };
        const result = await deliver(
            store,
            subscriptionEvent('evt_race_archive', 'customer.subscription.updated', { status: 'unpaid' }),
        );
        refusedAndReleased(result, 'evt_race_archive');
        expect(store.archived).toEqual([]);
    });

    // Codex r2 finding 1 on #73: a district subscription links its customer to
    // the owner after the row. A deletion that begins while the row is written
    // must stop that link too, not only the scores after it.
    it('a district subscription, between the row and its customer link: no billing_customers write', async () => {
        const upsert = store.upsertSubscription;
        store.upsertSubscription = async (row, holder) => {
            const written = await upsert(row, holder);
            store.deletion.set('teacher-1', 'pending');
            return written;
        };
        const linked: string[] = [];
        const link = store.linkCustomer;
        store.linkCustomer = async (customerId, userId) => {
            linked.push(`${customerId}:${userId}`);
            await link(customerId, userId);
        };
        const result = await deliver(
            store,
            subscriptionEvent('evt_race_district', 'customer.subscription.updated', {
                collection_method: 'send_invoice',
                items: { data: [{ price: { id: 'price_district_custom' } }] },
                metadata: { user_id: 'teacher-1', [DISTRICT_PLAN_METADATA.key]: DISTRICT_PLAN_METADATA.value },
            }),
        );
        refusedAndReleased(result, 'evt_race_district');
        expect(linked).toEqual([]);
        expect(store.customers.size).toBe(0);
        expect(store.restored).toEqual([]);
    });

    it('a district subscription on a clear account still links its customer', async () => {
        const result = await deliver(
            store,
            subscriptionEvent('evt_district_ok', 'customer.subscription.updated', {
                collection_method: 'send_invoice',
                items: { data: [{ price: { id: 'price_district_custom' } }] },
                metadata: { user_id: 'teacher-1', [DISTRICT_PLAN_METADATA.key]: DISTRICT_PLAN_METADATA.value },
            }),
        );
        expect(result.status).toBe(200);
        expect(store.customers.get('cus_1')).toBe('teacher-1');
        expect(store.restored).toEqual(['teacher-1']);
    });

    it('deletion abandoned: the retried event is processed normally, once', async () => {
        const event = subscriptionEvent('evt_race_retry', 'customer.subscription.updated');
        const read = store.fetchSubscription;
        deletionBeginsDuringStripeRead();
        expect((await deliver(store, event)).status).toBe(503);

        store.fetchSubscription = read;
        store.deletion.delete('teacher-1');
        expect(await deliverLate(store, event)).toEqual({
            status: 200,
            body: { received: true, applied: 'subscription_upserted' },
        });
        expect(store.subscriptions.get('sub_1')).toMatchObject({ user_id: 'teacher-1', status: 'active' });
        expect(store.restored).toEqual(['teacher-1']);
        expect((await deliverLate(store, event)).body).toMatchObject({ duplicate: true });
        expect(store.writes).toEqual(['sub_1']);
    });
});

describe('subscription row mapping', () => {
    it('maps every published price to the tier it was sold as', () => {
        // Both intervals of all three products, so a mistyped env name in the
        // catalogue cannot silently drop a plan to free.
        for (const [priceId, tier] of Object.entries(PRICE_TIERS)) {
            const row = subscriptionRowFrom(
                { id: `sub_${priceId}`, status: 'active', items: { data: [{ price: { id: priceId } }] } },
                'teacher-1',
                PRICE_TIERS,
            );
            expect(row.tier).toBe(tier);
        }
    });

    it('maps the founding price to teacher, like any other teacher price', () => {
        const row = subscriptionRowFrom(
            {
                id: 'sub_f',
                status: 'active',
                items: { data: [{ price: { id: 'price_founding_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.tier).toBe('teacher');
        expect(row.price_id).toBe('price_founding_annual');
    });

    it('stores free for a non-entitling status regardless of price', () => {
        const row = subscriptionRowFrom(
            {
                id: 'sub_x',
                status: 'unpaid',
                items: { data: [{ price: { id: 'price_academy_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.tier).toBe('free');
    });

    // Decisions 21 and 25: past due is inside grace for a card-paid Academy, as
    // for Stripe Invoicing; subscription_is_live() bounds it to 30 days.
    it('stores Academy for a card-paid Academy past due, and free for a card Teacher plan past due', () => {
        const academy = subscriptionRowFrom(
            { id: 'sub_x', status: 'past_due', items: { data: [{ price: { id: 'price_academy_annual' } }] } },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(academy.tier).toBe('academy');
        const teacher = subscriptionRowFrom(
            { id: 'sub_x', status: 'past_due', items: { data: [{ price: { id: 'price_teacher_annual' } }] } },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(teacher.tier).toBe('free');
    });

    it('reads current_period_end from the subscription item when it is not on the subscription', () => {
        const row = subscriptionRowFrom(
            {
                id: 'sub_i',
                status: 'active',
                items: { data: [{ price: { id: 'price_teacher_annual' }, current_period_end: 1_800_000_000 }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.current_period_end).toBe(new Date(1_800_000_000 * 1000).toISOString());
    });

    it('treats a cancellation scheduled with cancel_at within the period as cancelling', () => {
        // The dashboard's "cancel on a custom date" sets cancel_at and leaves
        // cancel_at_period_end false; the owner must not be told it renews.
        const periodEnd = 1_800_000_000;
        const atPeriodEnd = subscriptionRowFrom(
            {
                id: 'sub_c1',
                status: 'active',
                cancel_at_period_end: false,
                cancel_at: periodEnd,
                current_period_end: periodEnd,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(atPeriodEnd.cancel_at_period_end).toBe(true);
        expect(atPeriodEnd.current_period_end).toBe(new Date(periodEnd * 1000).toISOString());

        // Mid-period: Stripe ends it at cancel_at, so that is the date shown.
        const midPeriod = subscriptionRowFrom(
            {
                id: 'sub_c2',
                status: 'active',
                cancel_at: periodEnd - 86_400,
                current_period_end: periodEnd,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(midPeriod.cancel_at_period_end).toBe(true);
        expect(midPeriod.current_period_end).toBe(new Date((periodEnd - 86_400) * 1000).toISOString());
    });

    it('still renews when cancel_at lies beyond the current period', () => {
        const periodEnd = 1_800_000_000;
        const row = subscriptionRowFrom(
            {
                id: 'sub_c3',
                status: 'active',
                cancel_at: periodEnd + 30 * 86_400,
                current_period_end: periodEnd,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.cancel_at_period_end).toBe(false);
        expect(row.current_period_end).toBe(new Date(periodEnd * 1000).toISOString());
    });

    it('keeps the portal flag as it is when no cancel_at is set', () => {
        const row = subscriptionRowFrom(
            {
                id: 'sub_c4',
                status: 'active',
                cancel_at_period_end: true,
                cancel_at: null,
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.cancel_at_period_end).toBe(true);
    });

    it('maps an unknown price to free rather than guessing', () => {
        const row = subscriptionRowFrom(
            { id: 'sub_u', status: 'active', items: { data: [{ price: { id: 'price_mystery' } }] } },
            'teacher-1',
            PRICE_TIERS,
        );
        expect(row.tier).toBe('free');
    });
});

describe('checkout guard', () => {
    const now = Date.parse('2026-10-09T12:00:00Z');
    const row = (status: string, current_period_end: string | null = '2026-11-09T12:00:00Z') => ({
        status,
        current_period_end,
    });

    it('refuses a second Checkout beside a running subscription, cancelling or not', () => {
        // Checkout always creates a new subscription: a Personal subscriber who
        // chose Teacher there was billed for both.
        expect(holdsRunningSubscription([row('active')], now)).toBe(true);
        expect(holdsRunningSubscription([row('trialing')], now)).toBe(true);
        expect(holdsRunningSubscription([row('active', null)], now)).toBe(true);
        // Stripe is still retrying it; fixing the card in the portal revives it.
        expect(holdsRunningSubscription([row('past_due', '2026-09-01T00:00:00Z')], now)).toBe(true);
    });

    it('leaves Checkout open once the subscription has ended or never started', () => {
        expect(holdsRunningSubscription([], now)).toBe(false);
        expect(holdsRunningSubscription([row('canceled')], now)).toBe(false);
        expect(holdsRunningSubscription([row('incomplete_expired')], now)).toBe(false);
        expect(holdsRunningSubscription([row('incomplete')], now)).toBe(false);
        expect(holdsRunningSubscription([row('unpaid')], now)).toBe(false);
        // Active on paper, but its period is over and no renewal has landed.
        expect(holdsRunningSubscription([row('active', '2026-10-01T00:00:00Z')], now)).toBe(false);
    });

    it('is wired into the checkout flow ahead of creating any session', () => {
        // The decisions moved to _shared/checkoutFlow.ts, where the suite can
        // drive them (tests/billing/checkoutFlow.test.ts); stripe-checkout is
        // wiring. The ORDER is what this holds in place, in the two functions it
        // is spread across: this guard before the lock is taken, and then --
        // inside the lock -- the customer, whose subscriptions and sessions are
        // the ones read, before the expiry, before a new session. Creating the
        // session before expiring the old ones leaves two that can be paid,
        // which is the double charge itself.
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/checkoutFlow.ts'), 'utf8');
        const guard = source.indexOf('deps.holdsRunningSubscription(running.rows');
        expect(guard).toBeGreaterThan(0);
        expect(guard).toBeLessThan(source.indexOf('deps.beginAttempt('));
        const order = [
            'deps.findCustomer(',
            'deps.stripeSubscriptionStatuses(',
            'deps.fetchSession(',
            'deps.expireOpenSessions(',
            'deps.createSession(',
            'deps.finishAttempt(',
        ].map((call) => {
            const at = source.indexOf(call);
            expect(at, call).toBeGreaterThan(0);
            return at;
        });
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(source).toMatch(/code: 'already_subscribed'/);
    });
});

const refundEvent = (
    id: string,
    charge: Partial<StripeChargeLike> = {},
    livemode: boolean | undefined = undefined,
): StripeEventLike => ({
    id,
    type: 'charge.refunded',
    created: EVENT_CREATED,
    ...(livemode === undefined ? {} : { livemode }),
    data: {
        object: { id: 'ch_1', amount: 1200, amount_refunded: 1200, refunded: true, ...charge },
    },
});

describe('charge.refunded', () => {
    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
        store.remote.set(
            'sub_1',
            subscriptionEvent('seed', 'customer.subscription.updated').data.object as StripeSubscriptionLike,
        );
        store.chargeSubscriptions.set('ch_1', { kind: 'subscription', subscriptionId: 'sub_1' });
    });

    const refund = (event: StripeEventLike) => handleStripeEvent(event, store, PRICE_TIERS);

    it('cancels the subscription now when its invoice charge is refunded in full', async () => {
        const result = await refund(refundEvent('evt_refund'));

        expect(result).toEqual({ status: 200, body: { received: true, applied: 'subscription_cancelled' } });
        expect(store.cancelledNow).toEqual(['sub_1']);
        expect(store.events.get('evt_refund')?.status).toBe('done');
        expect(store.logs).toHaveLength(1);
        expect(store.logs[0]).toContain('evt_refund');
    });

    it('writes no subscription row and archives nothing: customer.subscription.deleted does that', async () => {
        await refund(refundEvent('evt_refund'));

        expect(store.writes).toEqual([]);
        expect(store.archived).toEqual([]);
        expect(store.cancellations).toEqual([]);
    });

    it('counts a charge whose refunded amount reaches its amount as a full refund', async () => {
        const result = await refund(refundEvent('evt_refund', { refunded: false, amount_refunded: 1200 }));

        expect(result.body).toMatchObject({ applied: 'subscription_cancelled' });
        expect(store.cancelledNow).toEqual(['sub_1']);
    });

    it('cancels a past-due subscription too: anything not already ended can still bill', async () => {
        store.remote.set('sub_1', { ...store.remote.get('sub_1')!, status: 'past_due' });

        await refund(refundEvent('evt_refund'));

        expect(store.cancelledNow).toEqual(['sub_1']);
    });

    describe('cancels nothing and logs one line', () => {
        const ignored = async (event: StripeEventLike, reason: string) => {
            const result = await refund(event);
            expect(result).toEqual({ status: 200, body: { received: true, ignored: reason } });
            expect(store.cancelledNow).toEqual([]);
            expect(store.canceledInStripe).toEqual([]);
            expect(store.refundedInStripe).toEqual([]);
            expect(store.logs).toHaveLength(1);
            expect(store.logs[0]).toContain(event.id);
            expect(store.events.get(event.id)?.status).toBe('done');
        };

        it('for a partial refund', async () => {
            await ignored(refundEvent('evt_partial', { refunded: false, amount_refunded: 500 }), 'partial_refund');
        });

        it('for a charge with no invoice', async () => {
            store.chargeSubscriptions.delete('ch_1');
            await ignored(refundEvent('evt_one_off'), 'no_invoice');
        });

        it('for an invoice that belongs to no subscription', async () => {
            store.chargeSubscriptions.set('ch_1', { kind: 'no_subscription' });
            await ignored(refundEvent('evt_invoice_only'), 'no_subscription');
        });

        it.each(['canceled', 'incomplete_expired'])('for a subscription already %s', async (status) => {
            store.remote.set('sub_1', { ...store.remote.get('sub_1')!, status });
            await ignored(refundEvent('evt_ended'), 'already_canceled');
        });

        it.each(['resolved', 'pending', 'needs_human'] as const)(
            'for a refund the duplicate-undo ledger made, its row %s',
            async (state) => {
                store.ledger.set('sub_1', { userId: 'teacher-1', state, attempts: 1, detail: 'refunded re_1' });
                await ignored(refundEvent('evt_dup'), 'duplicate_ledger_refund');
                expect(store.ledger.get('sub_1')).toMatchObject({ state, attempts: 1 });
            },
        );

        it('for a duplicate-ledger refund whose pending undo could not cancel', async () => {
            store.ledger.set('sub_1', { userId: 'teacher-1', state: 'pending', attempts: 1, detail: 'refunded re_1' });
            store.cancelFails = true;
            await ignored(refundEvent('evt_dup'), 'duplicate_ledger_refund');
        });
    });

    it('releases the claim and asks for a retry when Stripe cannot say which invoice the charge paid', async () => {
        store.chargeSubscriptions.set('ch_1', { kind: 'unavailable' });

        const result = await refund(refundEvent('evt_refund'));

        expect(result.status).toBe(500);
        expect(store.released).toEqual(['evt_refund']);
        expect(store.cancelledNow).toEqual([]);
    });

    it('releases the claim and the lock when the cancel fails, and the retry cancels', async () => {
        store.cancelNowAnswer = 'failed';
        const failed = await refund(refundEvent('evt_refund'));
        expect(failed.status).toBe(500);
        expect(store.released).toEqual(['evt_refund']);
        expect(store.locks.size).toBe(0);

        store.cancelNowAnswer = 'cancelled';
        const retried = await refund(refundEvent('evt_refund'));
        expect(retried.body).toMatchObject({ applied: 'subscription_cancelled' });
    });

    it('acknowledges a cancel Stripe answers as already ended', async () => {
        store.cancelNowAnswer = 'already_ended';

        const result = await refund(refundEvent('evt_refund'));

        expect(result).toEqual({ status: 200, body: { received: true, applied: 'subscription_cancelled' } });
    });

    it('asks for a retry while another delivery holds the subscription', async () => {
        store.locks.set('sub_1', { holder: 'other', claimedAt: store.clock });

        const result = await refund(refundEvent('evt_refund'));

        expect(result.status).toBe(503);
        expect(store.cancelledNow).toEqual([]);
    });

    it('acknowledges a subscription Stripe says does not exist', async () => {
        store.missing.add('sub_1');

        const result = await refund(refundEvent('evt_refund'));

        expect(result.body).toMatchObject({ ignored: 'subscription_missing' });
        expect(store.cancelledNow).toEqual([]);
    });

    describe('is idempotent', () => {
        it('answers a redelivery of the same event as a duplicate and cancels once', async () => {
            const first = await refund(refundEvent('evt_refund'));
            const again = await refund(refundEvent('evt_refund'));

            expect(first.body, 'the first delivery cancels').toMatchObject({ applied: 'subscription_cancelled' });
            expect(again).toEqual({ status: 200, body: { received: true, duplicate: true } });
            expect(store.cancelledNow, 'one cancel across both deliveries').toEqual(['sub_1']);
        });

        it('cancels once when the redelivery comes after the cancel landed but before the claim was finished', async () => {
            const markDone = store.markEventDone;
            store.markEventDone = async () => {
                throw new Error('connection reset');
            };
            await expect(refund(refundEvent('evt_refund'))).rejects.toThrow('connection reset');
            await store.releaseEvent('evt_refund');
            store.markEventDone = markDone;

            const again = await refund(refundEvent('evt_refund'));

            expect(again).toEqual({ status: 200, body: { received: true, ignored: 'already_canceled' } });
            expect(store.cancelledNow, 'the redelivery reads the cancel and does not repeat it').toEqual(['sub_1']);
            expect(store.events.get('evt_refund')?.status, 'the redelivery finishes the claim').toBe('done');
        });

        it('cancels once for two refunds of different charges on the same subscription', async () => {
            store.chargeSubscriptions.set('ch_2', { kind: 'subscription', subscriptionId: 'sub_1' });

            const first = await refund(refundEvent('evt_refund_1'));
            const second = await refund(refundEvent('evt_refund_2', { id: 'ch_2' }));

            expect(first.body, 'the first refund cancels').toMatchObject({ applied: 'subscription_cancelled' });
            expect(second).toEqual({ status: 200, body: { received: true, ignored: 'already_canceled' } });
            expect(store.cancelledNow, 'one cancel across both refunds').toEqual(['sub_1']);
        });
    });

    it('routes each mode to its own store, so a test refund cancels nothing live and a live one nothing in test', async () => {
        const stores = { test: new FakeStore(), live: new FakeStore() };
        for (const [mode, modeStore] of Object.entries(stores)) {
            modeStore.remote.set(`sub_${mode}`, {
                ...(subscriptionEvent('seed', 'customer.subscription.updated').data.object as StripeSubscriptionLike),
                id: `sub_${mode}`,
            });
            modeStore.chargeSubscriptions.set(`ch_${mode}`, { kind: 'subscription', subscriptionId: `sub_${mode}` });
        }
        const route = (event: StripeEventLike) =>
            handleStripeEvent(event, event.livemode ? stores.live : stores.test, PRICE_TIERS);

        await route(refundEvent('evt_test', { id: 'ch_test' }, false));
        await route(refundEvent('evt_live', { id: 'ch_live' }, true));

        expect(stores.test.cancelledNow).toEqual(['sub_test']);
        expect(stores.live.cancelledNow).toEqual(['sub_live']);
    });

    it('is wired to the verified mode only: the Stripe client and the ledger read are both that mode', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/stripe-webhook/index.ts'), 'utf8');
        expect(source).toContain('const stripe = stripeClient(mode);');
        expect(source).toContain('subscriptionForCharge: (charge) => subscriptionForCharge(stripe, charge)');
        expect(source).toContain(
            'cancelSubscriptionNow: (subscriptionId) => cancelSubscriptionNow(stripe, subscriptionId)',
        );
        const ledger = source.slice(source.indexOf('refundedByDuplicateLedger:'));
        expect(ledger.slice(0, ledger.indexOf('},'))).toMatch(
            /from\('duplicate_refunds'\)[\s\S]*\.eq\('stripe_subscription_id', subscriptionId\)[\s\S]*\.eq\('mode', mode\)/,
        );
    });
});

describe('14-day Teacher trial', () => {
    const TRIAL_START = 1_790_000_000;
    const TRIAL_END = TRIAL_START + 14 * 24 * 60 * 60;
    const TRIAL_START_ISO = new Date(TRIAL_START * 1000).toISOString();
    const TRIAL_END_ISO = new Date(TRIAL_END * 1000).toISOString();
    const DURING_TRIAL_MS = (TRIAL_START + 24 * 60 * 60) * 1000;

    const trialSub = (overrides: Partial<StripeSubscriptionLike> = {}): StripeSubscriptionLike => ({
        id: 'sub_trial_1',
        status: 'trialing',
        customer: 'cus_trial_1',
        collection_method: 'charge_automatically',
        current_period_end: TRIAL_END,
        trial_start: TRIAL_START,
        trial_end: TRIAL_END,
        items: { data: [{ price: { id: 'price_teacher_monthly' } }] },
        metadata: { user_id: 'teacher-1' },
        ...overrides,
    });

    const resolveFromStore = (store: FakeStore, userId: string, nowMs: number) =>
        resolveEntitlements(
            {
                userId,
                subscriptions: [...store.subscriptions.values()].map((row) => ({
                    user_id: row.user_id,
                    tier: row.tier,
                    status: row.status,
                    current_period_end: row.current_period_end,
                    cancel_at_period_end: row.cancel_at_period_end,
                    collection_method: row.collection_method,
                })),
                studioOwnerIds: [],
                ownerSubscriptions: [],
            },
            nowMs,
        );

    let store: FakeStore;

    beforeEach(() => {
        store = new FakeStore();
    });

    it('records trial use and writes tier teacher when a trialing Teacher subscription lands (resolving to Teacher limits)', async () => {
        const sub = trialSub();
        store.remote.set(sub.id, sub);

        const checkoutResult = await handleStripeEvent(
            {
                id: 'evt_trial_checkout',
                type: 'checkout.session.completed',
                created: EVENT_CREATED,
                data: {
                    object: {
                        id: 'cs_trial_1',
                        customer: 'cus_trial_1',
                        subscription: sub.id,
                        client_reference_id: 'teacher-1',
                        metadata: { user_id: 'teacher-1', consent_id: 'consent-trial-1' },
                        amount_total: 0,
                        currency: 'usd',
                    },
                },
            },
            store,
            PRICE_TIERS,
        );
        expect(checkoutResult.status).toBe(200);

        const createdResult = await deliver(
            store,
            subscriptionEvent('evt_trial_created', 'customer.subscription.created', sub, EVENT_CREATED + 1),
        );
        expect(createdResult.status).toBe(200);

        const row = store.subscriptions.get(sub.id);
        expect(row).toMatchObject({
            stripe_subscription_id: sub.id,
            user_id: 'teacher-1',
            tier: 'teacher',
            status: 'trialing',
            price_id: 'price_teacher_monthly',
            current_period_end: TRIAL_END_ISO,
        });
        expect(store.trials.size).toBe(1);
        expect(store.trials.get('teacher-1')).toEqual({
            subscriptionId: sub.id,
            trialStart: TRIAL_START_ISO,
            trialEnd: TRIAL_END_ISO,
        });
        expect(store.restored).toEqual(['teacher-1', 'teacher-1']);

        const entitlements = resolveFromStore(store, 'teacher-1', DURING_TRIAL_MS);
        expect(entitlements.tier).toBe('teacher');
        expect(entitlements.status).toBe('trialing');
        expect(entitlements.source).toBe('subscription');
        expect(entitlements.limits).toEqual(TIER_LIMITS.teacher);
        expect(entitlements.limits.students).toBe(UNLIMITED);
    });

    it('records trial use once even when live read-back is already canceled or on customer.subscription.deleted, and stays idempotent on repeat events', async () => {
        const canceledReadBack = trialSub({ status: 'canceled', ended_at: TRIAL_START + 3600 });
        store.remote.set(canceledReadBack.id, canceledReadBack);

        const createdResult = await handleStripeEvent(
            subscriptionEvent(
                'evt_trial_created_canceled',
                'customer.subscription.created',
                trialSub({ status: 'trialing' }),
                EVENT_CREATED,
            ),
            store,
            PRICE_TIERS,
        );
        expect(createdResult.status).toBe(200);
        expect(store.trials.get('teacher-1')).toEqual({
            subscriptionId: canceledReadBack.id,
            trialStart: TRIAL_START_ISO,
            trialEnd: TRIAL_END_ISO,
        });

        const secondSub = trialSub({
            id: 'sub_trial_2',
            trial_start: TRIAL_START + 100,
            trial_end: TRIAL_END + 100,
        });
        store.remote.set(secondSub.id, secondSub);
        const repeatResult = await handleStripeEvent(
            subscriptionEvent('evt_trial_repeat', 'customer.subscription.updated', secondSub, EVENT_CREATED + 10),
            store,
            PRICE_TIERS,
        );
        expect(repeatResult.status).toBe(200);
        expect(store.trials.size).toBe(1);
        expect(store.trials.get('teacher-1')?.subscriptionId).toBe(canceledReadBack.id);

        const deletedSub = trialSub({
            id: 'sub_trial_deleted',
            metadata: { user_id: 'teacher-2' },
            customer: 'cus_trial_2',
            trial_end: null,
        });
        const deletedResult = await handleStripeEvent(
            subscriptionEvent('evt_trial_deleted_first', 'customer.subscription.deleted', deletedSub, EVENT_CREATED),
            store,
            PRICE_TIERS,
        );
        expect(deletedResult.status).toBe(200);
        expect(store.trials.get('teacher-2')).toEqual({
            subscriptionId: deletedSub.id,
            trialStart: TRIAL_START_ISO,
            trialEnd: TRIAL_END_ISO,
        });
    });

    it('does not record trial use for non-trial or incomplete / incomplete_expired subscriptions', async () => {
        const paidResult = await deliver(
            store,
            subscriptionEvent('evt_no_trial', 'customer.subscription.created', {
                id: 'sub_paid',
                status: 'active',
                metadata: { user_id: 'teacher-paid' },
            }),
        );
        expect(paidResult.status).toBe(200);
        expect(store.trials.size).toBe(0);

        for (const status of ['incomplete', 'incomplete_expired'] as const) {
            const sub = trialSub({
                id: `sub_${status}`,
                status,
                metadata: { user_id: `teacher-${status}` },
            });
            const result = await deliver(
                store,
                subscriptionEvent(`evt_${status}`, 'customer.subscription.created', sub),
            );
            expect(result.status).toBe(200);
        }
        expect(store.trials.size).toBe(0);
    });

    it.each(['price_teacher_monthly', 'price_teacher_annual'] as const)(
        'failed first charge after a Teacher trial (%s: invoice.payment_failed -> past_due) writes tier free, does not archive, drops entitlements to Free limits, and keeps the trial ledger row',
        async (priceId) => {
            const sub = trialSub({ items: { data: [{ price: { id: priceId } }] } });
            await deliver(store, subscriptionEvent('evt_trial_start', 'customer.subscription.created', sub));
            expect(store.subscriptions.get(sub.id)?.tier).toBe('teacher');
            expect(store.trials.get('teacher-1')?.subscriptionId).toBe(sub.id);

            const nextPeriodEnd = TRIAL_END + 30 * 24 * 60 * 60;
            store.remote.set(sub.id, {
                ...sub,
                status: 'past_due',
                current_period_end: nextPeriodEnd,
            });
            const failed = await handleStripeEvent(
                {
                    id: 'evt_first_charge_failed',
                    type: 'invoice.payment_failed',
                    created: EVENT_CREATED + 10,
                    data: { object: { customer: 'cus_trial_1', subscription: sub.id } },
                },
                store,
                PRICE_TIERS,
            );
            expect(failed.status).toBe(200);

            expect(store.subscriptions.get(sub.id)).toMatchObject({
                tier: 'free',
                status: 'past_due',
                price_id: priceId,
            });
            expect(store.archived).toEqual([]);
            expect(store.trials.get('teacher-1')).toEqual({
                subscriptionId: sub.id,
                trialStart: TRIAL_START_ISO,
                trialEnd: TRIAL_END_ISO,
            });

            const duringPastDue = resolveFromStore(store, 'teacher-1', (TRIAL_END + 60) * 1000);
            expect(duringPastDue.tier).toBe('free');
            expect(duringPastDue.source).toBe('none');
            expect(duringPastDue.limits).toEqual(TIER_LIMITS.free);

            store.remote.set(sub.id, {
                ...sub,
                status: 'active',
                current_period_end: nextPeriodEnd,
            });
            const paid = await handleStripeEvent(
                {
                    id: 'evt_retry_paid',
                    type: 'invoice.paid',
                    created: EVENT_CREATED + 20,
                    data: { object: { customer: 'cus_trial_1', subscription: sub.id } },
                },
                store,
                PRICE_TIERS,
            );
            expect(paid.status).toBe(200);
            expect(store.subscriptions.get(sub.id)).toMatchObject({ tier: 'teacher', status: 'active' });
            expect(resolveFromStore(store, 'teacher-1', (TRIAL_END + 120) * 1000).limits).toEqual(TIER_LIMITS.teacher);
            expect(store.restored).toEqual(['teacher-1', 'teacher-1']);

            store.remote.set(sub.id, {
                ...sub,
                status: 'unpaid',
                current_period_end: nextPeriodEnd,
            });
            const unpaid = await handleStripeEvent(
                {
                    id: 'evt_unpaid',
                    type: 'customer.subscription.updated',
                    created: EVENT_CREATED + 30,
                    data: { object: { ...sub, status: 'unpaid', current_period_end: nextPeriodEnd } },
                },
                store,
                PRICE_TIERS,
            );
            expect(unpaid.status).toBe(200);
            expect(store.subscriptions.get(sub.id)).toMatchObject({ tier: 'free', status: 'unpaid' });
            expect(store.archived).toEqual(['teacher-1']);
            expect(store.trials.get('teacher-1')?.subscriptionId).toBe(sub.id);
        },
    );

    it('retries on recordTrialUse failure (500 trial_not_recorded, releases claim and lock), refuses 503 on pending deletion without recording, and acknowledges 200 for a deleted account', async () => {
        const sub = trialSub();
        store.remote.set(sub.id, sub);
        store.trialRecordFails = true;

        const event = subscriptionEvent('evt_trial_fail', 'customer.subscription.created', sub);
        const failed = await handleStripeEvent(event, store, PRICE_TIERS);
        expect(failed).toEqual({ status: 500, body: { error: 'trial_not_recorded', retry: true } });
        expect(store.events.has(event.id)).toBe(false);
        expect(store.released).toContain(event.id);
        expect(store.locks.size).toBe(0);
        expect(store.trials.size).toBe(0);
        expect(
            store.logs.some(
                (line) =>
                    line.includes('ALERT') &&
                    line.includes(event.type) &&
                    line.includes(event.id) &&
                    line.includes(sub.id),
            ),
        ).toBe(true);

        store.trialRecordFails = false;
        const retried = await handleStripeEvent(event, store, PRICE_TIERS);
        expect(retried.status).toBe(200);
        expect(store.events.get(event.id)?.status).toBe('done');
        expect(store.trials.get('teacher-1')?.subscriptionId).toBe(sub.id);

        const racingStore = new FakeStore();
        const racingSub = trialSub({ id: 'sub_trial_race', metadata: { user_id: 'teacher-race' } });
        racingStore.remote.set(racingSub.id, racingSub);
        const origUpsert = racingStore.upsertSubscription;
        racingStore.upsertSubscription = async (row, holder) => {
            const outcome = await origUpsert(row, holder);
            racingStore.deletion.set('teacher-race', 'pending');
            return outcome;
        };
        const raceEvent = subscriptionEvent('evt_trial_race', 'customer.subscription.created', racingSub);
        const refused = await handleStripeEvent(raceEvent, racingStore, PRICE_TIERS);
        expect(refused).toEqual({ status: 503, body: { error: 'account_deletion_pending', retry: true } });
        expect(racingStore.events.has(raceEvent.id)).toBe(false);
        expect(racingStore.released).toContain(raceEvent.id);
        expect(racingStore.locks.size).toBe(0);
        expect(racingStore.trials.size).toBe(0);

        const deletedStore = new FakeStore();
        const deletedSub = trialSub({ id: 'sub_trial_gone', metadata: { user_id: 'teacher-gone' } });
        deletedStore.remote.set(deletedSub.id, deletedSub);
        deletedStore.deletedUsers.add('teacher-gone');
        const deletedResult = await handleStripeEvent(
            subscriptionEvent('evt_trial_gone', 'customer.subscription.created', deletedSub),
            deletedStore,
            PRICE_TIERS,
        );
        expect(deletedResult.status).toBe(200);
        expect(deletedStore.stripeCancelledForDeletedAccount).toEqual([deletedSub.id]);
        expect(deletedStore.subscriptions.size).toBe(0);
        expect(deletedStore.trials.size).toBe(0);
    });

    it('stripe-webhook/index.ts wires recordTrialUse to billing_trials with verified mode, ignoreDuplicates, and FOREIGN_KEY_VIOLATION handling', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/stripe-webhook/index.ts'), 'utf8');
        const start = source.indexOf('recordTrialUse:');
        expect(start).toBeGreaterThan(-1);
        const block = source.slice(start, start + 900);
        expect(block).toContain(".from('billing_trials')");
        expect(block).toContain('.upsert(');
        expect(block).toContain('user_id: userId');
        expect(block).toMatch(/\bmode\b/);
        expect(block).toContain('stripe_subscription_id: subscriptionId');
        expect(block).toContain('trial_start: trialStartIso');
        expect(block).toContain('trial_end: trialEndIso');
        expect(block).toContain("onConflict: 'user_id,mode'");
        expect(block).toContain('ignoreDuplicates: true');
        expect(block).toContain('error.code === FOREIGN_KEY_VIOLATION');
    });

    describe('purchase mails for a trial versus a paid checkout', () => {
        const trialCheckoutEvent = (
            id = 'evt_trial_mail_checkout',
            sessionId = 'cs_trial_mail_1',
        ): StripeEventLike => ({
            id,
            type: 'checkout.session.completed',
            created: EVENT_CREATED,
            data: {
                object: {
                    id: sessionId,
                    customer: 'cus_trial_1',
                    subscription: 'sub_trial_1',
                    client_reference_id: 'teacher-1',
                    metadata: { user_id: 'teacher-1', consent_id: 'consent-trial-1' },
                    amount_total: 0,
                    currency: 'usd',
                },
            },
        });

        it('queues trial_started and one reminder (no purchase_confirmation) for a trialing checkout', async () => {
            const sub = trialSub({ metadata: { user_id: 'teacher-1', first_charge_on: '2026-10-06' } });
            store.remote.set(sub.id, sub);

            const result = await handleStripeEvent(trialCheckoutEvent(), store, PRICE_TIERS);
            expect(result.status).toBe(200);
            expect(store.purchases).toHaveLength(1);
            expect(store.purchases[0]?.trialEnd).toBe(TRIAL_END_ISO);
            expect(store.purchases[0]?.firstChargeOn).toBe('2026-10-06');

            const entries = [...store.outbox.values()];
            expect(entries).toHaveLength(2);
            expect(entries.some((entry) => entry.kind === 'purchase_confirmation')).toBe(false);
            expect(store.outbox.get('trial_started:cs_trial_mail_1')).toMatchObject({
                kind: 'trial_started',
                dedupeKey: 'cs_trial_mail_1',
                payload: {
                    userId: 'teacher-1',
                    sessionId: 'cs_trial_mail_1',
                    subscriptionId: sub.id,
                    trialEnd: TRIAL_END_ISO,
                    firstChargeOn: '2026-10-06',
                },
            });
            expect('sendAt' in store.outbox.get('trial_started:cs_trial_mail_1')!).toBe(false);

            const reminderKey = trialReminderKey(sub.id, TRIAL_END_ISO);
            expect(store.outbox.get(`trial_ending_reminder:${reminderKey}`)).toEqual({
                kind: 'trial_ending_reminder',
                dedupeKey: reminderKey,
                payload: {
                    userId: 'teacher-1',
                    subscriptionId: sub.id,
                    priceId: 'price_teacher_monthly',
                    currency: 'usd',
                    recurringAmountMinor: null,
                    trialEnd: TRIAL_END_ISO,
                    firstChargeOn: '2026-10-06',
                },
                sendAt: trialReminderSendAt(TRIAL_END_ISO),
            });
        });

        it('queues only purchase_confirmation keyed on the session for a paid checkout', async () => {
            store.remote.set('sub_paid_1', {
                id: 'sub_paid_1',
                status: 'active',
                customer: 'cus_paid_1',
                current_period_end: 1_800_000_000,
                items: { data: [{ price: { id: 'price_teacher_monthly' } }] },
                metadata: { user_id: 'teacher-paid' },
            });

            const result = await handleStripeEvent(
                {
                    id: 'evt_paid_mail_checkout',
                    type: 'checkout.session.completed',
                    created: EVENT_CREATED,
                    data: {
                        object: {
                            id: 'cs_paid_mail_1',
                            customer: 'cus_paid_1',
                            subscription: 'sub_paid_1',
                            client_reference_id: 'teacher-paid',
                            metadata: { user_id: 'teacher-paid', consent_id: 'consent-paid-1' },
                            amount_total: 1900,
                            currency: 'usd',
                        },
                    },
                },
                store,
                PRICE_TIERS,
            );
            expect(result.status).toBe(200);
            expect(store.purchases).toHaveLength(1);
            expect(store.purchases[0]?.trialEnd).toBeNull();

            const entries = [...store.outbox.values()];
            expect(entries).toHaveLength(1);
            expect(entries[0]).toMatchObject({
                kind: 'purchase_confirmation',
                dedupeKey: 'cs_paid_mail_1',
                payload: {
                    userId: 'teacher-paid',
                    sessionId: 'cs_paid_mail_1',
                    subscriptionId: 'sub_paid_1',
                    trialEnd: null,
                },
            });
            expect('sendAt' in entries[0]!).toBe(false);
        });

        it('treats a grant-end first charge as no trial: no billing_trials row, no trial mails', async () => {
            const sub = trialSub({
                metadata: { user_id: 'teacher-1', first_charge: 'grant_end', first_charge_on: '2027-01-09' },
            });
            store.remote.set(sub.id, sub);
            const result = await handleStripeEvent(trialCheckoutEvent(), store, PRICE_TIERS);
            expect(result.status).toBe(200);
            expect(store.trials.size).toBe(0);
            expect(store.purchases[0]?.trialEnd).toBeNull();
            expect(store.purchases[0]?.firstChargeOn).toBe('2027-01-09');
            expect([...store.outbox.values()].map((entry) => entry.kind)).toEqual(['purchase_confirmation']);
        });

        it('reads a malformed first_charge_on as null', async () => {
            const sub = trialSub({
                metadata: { user_id: 'teacher-1', first_charge: 'grant_end', first_charge_on: 'soon' },
            });
            store.remote.set(sub.id, sub);
            await handleStripeEvent(trialCheckoutEvent(), store, PRICE_TIERS);
            expect(store.purchases[0]?.firstChargeOn).toBeNull();
        });

        it('dedupes trial mails across replays, failed-then-retried notice writes, and post-trial redeliveries', async () => {
            const sub = trialSub();
            store.remote.set(sub.id, sub);
            const event = trialCheckoutEvent('evt_trial_replay', 'cs_trial_replay');

            store.noticeFails = true;
            const failed = await handleStripeEvent(event, store, PRICE_TIERS);
            expect(failed).toEqual({ status: 500, body: { error: 'notice_not_recorded', retry: true } });
            expect(store.outbox.size).toBe(0);

            store.noticeFails = false;
            expect((await handleStripeEvent(event, store, PRICE_TIERS)).status).toBe(200);
            expect((await handleStripeEvent(event, store, PRICE_TIERS)).status).toBe(200);

            store.remote.set(sub.id, { ...sub, status: 'active' });
            const lateEvent = trialCheckoutEvent('evt_trial_late_redelivery', 'cs_trial_replay');
            expect((await handleStripeEvent(lateEvent, store, PRICE_TIERS)).status).toBe(200);

            const entries = [...store.outbox.values()];
            expect(entries.map((entry) => entry.kind)).toEqual(['trial_started', 'trial_ending_reminder']);
        });
    });
});

describe('agreed terms', () => {
    const NO_TERMS = { amount_minor: null, currency: null, renewal_interval: null, tax_inclusive: null };

    type Item = NonNullable<NonNullable<NonNullable<StripeSubscriptionLike['items']>['data']>[number]>;
    type Price = NonNullable<Item['price']>;

    const usdMonthlyPrice: Price = {
        id: 'price_teacher_monthly',
        currency: 'usd',
        unit_amount: 1234,
        tax_behavior: 'exclusive',
        billing_scheme: 'per_unit',
        transform_quantity: null,
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    };

    const gbpAnnualPrice: Price = {
        id: 'price_teacher_annual',
        currency: 'usd',
        unit_amount: 12000,
        tax_behavior: 'exclusive',
        billing_scheme: 'per_unit',
        transform_quantity: null,
        recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        currency_options: {
            usd: { unit_amount: 12000, tax_behavior: 'exclusive' },
            gbp: { unit_amount: 9876, tax_behavior: 'inclusive' },
        },
    };

    const sub = (
        currency: string,
        price: Price,
        overrides: Partial<StripeSubscriptionLike> = {},
        item: Partial<Item> = {},
    ): StripeSubscriptionLike => ({
        id: 'sub_terms',
        status: 'active',
        customer: 'cus_terms',
        current_period_end: 1_800_000_000,
        currency,
        discount: null,
        discounts: [],
        items: { data: [{ price, quantity: 1, discounts: [], ...item }] },
        metadata: { user_id: 'teacher-terms' },
        ...overrides,
    });

    const termsOf = (row: SubscriptionUpsert | undefined) => ({
        amount_minor: row?.amount_minor,
        currency: row?.currency,
        renewal_interval: row?.renewal_interval,
        tax_inclusive: row?.tax_inclusive,
    });

    const recordingStore = () => {
        const store = new FakeStore();
        const sent: SubscriptionUpsert[] = [];
        const upsert = store.upsertSubscription;
        store.upsertSubscription = async (row, holder) => {
            sent.push(row);
            return upsert(row, holder);
        };
        return { store, sent };
    };

    const updated = (id: string, object: StripeSubscriptionLike): StripeEventLike => ({
        id,
        type: 'customer.subscription.updated',
        created: EVENT_CREATED,
        data: { object },
    });

    it("sends a monthly USD subscription's own terms to upsertSubscription", async () => {
        const { store, sent } = recordingStore();
        await deliver(store, updated('evt_terms_usd', sub('usd', usdMonthlyPrice)));
        expect(sent).toHaveLength(1);
        expect(termsOf(sent[0])).toEqual({
            amount_minor: 1234,
            currency: 'usd',
            renewal_interval: 'month',
            tax_inclusive: false,
        });
    });

    it('sends the gbp currency option of an annual price that defaults to usd', async () => {
        const { store, sent } = recordingStore();
        await deliver(store, updated('evt_terms_gbp', sub('gbp', gbpAnnualPrice)));
        expect(termsOf(sent[0])).toEqual({
            amount_minor: 9876,
            currency: 'gbp',
            renewal_interval: 'year',
            tax_inclusive: true,
        });
    });

    it('sends two identical upserts when a failed delivery is replayed, and none once it is done', async () => {
        const { store, sent } = recordingStore();
        store.remote.set('sub_9', { ...sub('gbp', gbpAnnualPrice), id: 'sub_9', customer: 'cus_9', metadata: null });
        const checkout: StripeEventLike = {
            id: 'evt_terms_checkout',
            type: 'checkout.session.completed',
            created: EVENT_CREATED,
            data: {
                object: {
                    id: 'cs_terms',
                    customer: 'cus_9',
                    subscription: 'sub_9',
                    client_reference_id: 'teacher-9',
                    metadata: { user_id: 'teacher-9', consent_id: 'consent-terms' },
                    amount_total: 9876,
                    currency: 'gbp',
                    total_details: { amount_tax: 1646 },
                    customer_details: { address: { country: 'gb' } },
                },
            },
        };

        store.noticeFails = true;
        expect((await handleStripeEvent(checkout, store, PRICE_TIERS)).status).toBe(500);
        store.noticeFails = false;
        expect((await handleStripeEvent(checkout, store, PRICE_TIERS)).status).toBe(200);

        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(termsOf(sent[0])).toEqual({
            amount_minor: 9876,
            currency: 'gbp',
            renewal_interval: 'year',
            tax_inclusive: true,
        });

        expect((await handleStripeEvent(checkout, store, PRICE_TIERS)).body).toMatchObject({ duplicate: true });
        expect(sent).toHaveLength(2);
    });

    it("sends the switched-to annual price's own terms, never a catalogue price, and clears unprovable ones", async () => {
        const { store, sent } = recordingStore();
        await deliver(store, updated('evt_terms_monthly', sub('usd', usdMonthlyPrice)));

        const offCatalogueAnnual: Price = {
            ...usdMonthlyPrice,
            id: 'price_teacher_annual',
            unit_amount: 11111,
            tax_behavior: 'inclusive',
            recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
        };
        await deliver(store, updated('evt_terms_switch', sub('usd', offCatalogueAnnual)));
        expect(termsOf(sent[1])).toEqual({
            amount_minor: 11111,
            currency: 'usd',
            renewal_interval: 'year',
            tax_inclusive: true,
        });
        expect(termsOf(store.subscriptions.get('sub_terms'))).toEqual(termsOf(sent[1]));

        await deliver(
            store,
            updated('evt_terms_discounted', sub('usd', offCatalogueAnnual, { discounts: ['di_synthetic'] })),
        );
        expect(termsOf(sent[2])).toEqual(NO_TERMS);
    });

    it('agreedTermsOf answers all four fields or none', () => {
        const monthly = { ...usdMonthlyPrice };
        const cases: Array<[string, StripeSubscriptionLike]> = [
            ['a missing currency option with a different default currency', sub('eur', gbpAnnualPrice)],
            ['a default currency with no option and no match', sub('eur', monthly)],
            ['an unsupported currency', sub('jpy', { ...monthly, currency: 'jpy' })],
            ['no currency', sub('usd', monthly, { currency: null })],
            ['a subscription discount', sub('usd', monthly, { discount: { id: 'di_synthetic' } })],
            ['subscription discounts', sub('usd', monthly, { discounts: ['di_synthetic'] })],
            ['an item discount', sub('usd', monthly, {}, { discounts: ['di_synthetic'] })],
            [
                'more than one item',
                sub('usd', monthly, {
                    items: {
                        data: [
                            { price: monthly, quantity: 1 },
                            { price: monthly, quantity: 1 },
                        ],
                    },
                }),
            ],
            ['no items', sub('usd', monthly, { items: { data: [] } })],
            ['quantity 2', sub('usd', monthly, {}, { quantity: 2 })],
            ['no quantity', sub('usd', monthly, {}, { quantity: undefined })],
            ['no price', sub('usd', monthly, {}, { price: null })],
            ['interval_count 2', sub('usd', { ...monthly, recurring: { interval: 'month', interval_count: 2 } })],
            ['a weekly interval', sub('usd', { ...monthly, recurring: { interval: 'week', interval_count: 1 } })],
            ['a one-off price', sub('usd', { ...monthly, recurring: null })],
            [
                'metered usage',
                sub('usd', { ...monthly, recurring: { interval: 'month', interval_count: 1, usage_type: 'metered' } }),
            ],
            ['tiered billing', sub('usd', { ...monthly, billing_scheme: 'tiered' })],
            ['a quantity transform', sub('usd', { ...monthly, transform_quantity: { divide_by: 10 } })],
            ['tax_behavior unspecified', sub('usd', { ...monthly, tax_behavior: 'unspecified' })],
            ['no tax_behavior', sub('usd', { ...monthly, tax_behavior: null })],
            [
                'an option with unspecified tax_behavior',
                sub('gbp', {
                    ...gbpAnnualPrice,
                    currency_options: { gbp: { unit_amount: 9876, tax_behavior: 'unspecified' } },
                }),
            ],
            ['a null unit_amount', sub('usd', { ...monthly, unit_amount: null })],
            [
                'an option with a null unit_amount',
                sub('gbp', {
                    ...gbpAnnualPrice,
                    currency_options: { gbp: { unit_amount: null, tax_behavior: 'inclusive' } },
                }),
            ],
            ['a fractional unit_amount', sub('usd', { ...monthly, unit_amount: 12.5 })],
            ['a negative unit_amount', sub('usd', { ...monthly, unit_amount: -1 })],
        ];
        for (const [name, subscription] of cases) {
            expect({ name, terms: agreedTermsOf(subscription) }).toEqual({ name, terms: NO_TERMS });
        }
        expect(agreedTermsOf(sub('USD', monthly))).toEqual({
            amount_minor: 1234,
            currency: 'usd',
            renewal_interval: 'month',
            tax_inclusive: false,
        });
    });

    it('supports exactly the currencies billingTerms supports', () => {
        expect(AGREED_TERM_CURRENCIES).toEqual(CURRENCIES);
    });

    it('stripe-webhook/index.ts reads currency options and writes all four terms', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/stripe-webhook/index.ts'), 'utf8');
        const fetch = source.slice(source.indexOf('fetchSubscription:'));
        expect(fetch.slice(0, fetch.indexOf('} catch'))).toMatch(
            /stripe\.subscriptions\.retrieve\(subscriptionId, \{\s*expand: \['items\.data\.price\.currency_options'\],?\s*\}\)/,
        );
        const write = source.slice(source.indexOf("admin.rpc('write_subscription_under_lock'"));
        const params = write.slice(0, write.indexOf('});'));
        expect(params).toContain('p_amount_minor: row.amount_minor');
        expect(params).toContain('p_currency: row.currency');
        expect(params).toContain('p_renewal_interval: row.renewal_interval');
        expect(params).toContain('p_tax_inclusive: row.tax_inclusive');
    });
});
