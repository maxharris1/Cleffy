import {
    cancellableSubscription,
    cancelLinkMailBudget,
    cancelLinkToken,
    cancelSecret,
    confirmationMailBudget,
    saveToken,
    sha256Hex,
    userForEmail,
} from './billingCancelStore.ts';
import { emailOfUser, sendBillingEmail, storefrontOrigin } from './billingMail.ts';
import {
    type AccessGrantInviteDeps,
    type AccessGrantReminderDeps,
    type AccessGrantReminderGrant,
    type BudgetedSendDeps,
    cardLast4Of,
    deliverAccessGrantInvite,
    deliverAccessGrantReminder,
    deliverCancellationConfirmation,
    deliverPurchaseConfirmation,
    deliverTrialReminder,
    deliverTrialStarted,
    type ConfirmationDeps,
    type Delivery,
    drainBillingMail,
    type DrainSummary,
    OUTBOX_LEASE,
    type OutboxKind,
    type OutboxRow,
    sendRequestMailWithinBudget,
    type SendResult,
    type TrialReminderDeps,
    type TrialSubscriptionSnapshot,
} from './billingOutbox.ts';
import * as billingTerms from './billingTerms.ts';
import { LEGAL_VERSIONS } from './legalVersions.ts';
import { type CancelLinkDeps, type CancelLinkRequest, deliverCancelLink } from './cancelFlow.ts';
import { logError } from './errorReporting.ts';
import { checkRateLimit, refundRateLimit, serviceClient } from './rateLimit.ts';
import { resendIdempotencyKey } from './resendDelivery.ts';
import { retryDelayMs } from './retryDelay.ts';
import { slotForPrice, stripeClient, type StripeMode } from './stripe.ts';
import { liveSubscriptionOf, trialPeriodOf } from './stripeEvents.ts';

/**
 * The Deno wiring of the billing mail outbox (billingOutbox.ts holds the
 * decisions): claiming and settling rows through the RPCs in migration
 * 20261020160200, and the send itself.
 *
 * Drained from three places, all of them safe to overlap (claims are SKIP
 * LOCKED and leased): straight after the webhook or /cancel enqueues something
 * (`drainInBackground`, after the response has gone), and every minute by
 * the billing-mail-outbox function the cron pokes, which is the retry path.
 */

interface OutboxRecord {
    id: string;
    kind: OutboxRow['kind'];
    mode: OutboxRow['mode'];
    payload: Record<string, unknown>;
    attempts: number;
    claim_token: string;
    created_at: string;
    link_expires_at: string | null;
}

const admin = () => {
    const client = serviceClient();
    if (!client) {
        throw new Error('Billing is not configured');
    }
    return client;
};

const budgetedSendDeps = (): BudgetedSendDeps => ({
    checkRateLimit,
    refundRateLimit,
    mailBudget: confirmationMailBudget(),
    sendEmail: sendBillingEmail,
    idempotencyKey: resendIdempotencyKey,
});

/**
 * Billing mail sent from a request rather than the outbox (billing-cancel's
 * refund request to support), inside the same budget share as the
 * confirmations, with the Idempotency-Key the caller derived. Anything but
 * `sent` -- a spent window, a rejection, an outcome Resend left unknown -- the
 * cancel page answers by telling the buyer to write to support themselves.
 */
export const sendBillingEmailWithinBudget = (
    to: string,
    message: billingTerms.BillingEmail,
    options: { replyTo?: string; tag: string; idempotencyKey: string },
): Promise<SendResult> => sendRequestMailWithinBudget(budgetedSendDeps(), to, message, options);

const readTrialSubscription = async (
    mode: StripeMode,
    subscriptionId: string,
): Promise<TrialSubscriptionSnapshot | 'missing'> => {
    const stripe = stripeClient(mode);
    if (!stripe) {
        throw new Error(`Stripe is not configured for ${mode}`);
    }
    try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId, {
            expand: [
                'default_payment_method',
                'customer.invoice_settings.default_payment_method',
                'items.data.price.currency_options',
            ],
        });
        const live = liveSubscriptionOf(sub);
        const price = sub.items.data[0]?.price;
        return {
            status: live.status,
            cancelling: live.cancelling,
            trialEnd: trialPeriodOf(sub)?.endIso ?? null,
            priceId: price?.id ?? null,
            amountMinor:
                price?.currency_options?.[sub.currency]?.unit_amount ??
                (price && price.currency === sub.currency ? price.unit_amount : null),
            cardLast4: cardLast4Of(sub),
        };
    } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'resource_missing') {
            return 'missing';
        }
        throw err;
    }
};

const saveOutboxPayload = async (row: OutboxRow, payload: Record<string, unknown>): Promise<boolean> => {
    const { data, error } = await admin()
        .from('billing_mail_outbox')
        .update({ payload })
        .eq('id', row.id)
        .eq('claim_token', row.claimToken)
        .eq('status', 'pending')
        .select('id')
        .maybeSingle();
    if (error) {
        throw new Error(`could not save billing mail payload ${row.id}: ${error.message}`);
    }
    return data !== null;
};

const confirmationDeps = (): ConfirmationDeps => ({
    ...budgetedSendDeps(),
    emailOfUser,
    slotForPrice,
    storefrontOrigin,
    readTrialSubscription,
    savePayload: saveOutboxPayload,
    terms: billingTerms,
    legalVersions: LEGAL_VERSIONS,
    log: (message) => console.log(message),
});

export const scheduleBillingMail = async (
    kind: OutboxKind,
    dedupeKey: string,
    mode: StripeMode,
    payload: Record<string, unknown>,
    sendAt: string,
): Promise<string> => {
    const { data, error } = await admin().rpc('schedule_billing_mail', {
        p_kind: kind,
        p_dedupe_key: dedupeKey,
        p_mode: mode,
        p_payload: payload,
        p_send_at: sendAt,
    });
    if (error || !data) {
        throw new Error(`could not schedule the ${kind} mail: ${error?.message ?? 'no row id'}`);
    }
    return data;
};

const recipientOfUser = async (userId: string): Promise<{ email: string | null; firstName: string | null } | null> => {
    const { data, error } = await admin().auth.admin.getUserById(userId);
    if (error) {
        if (error.code === 'user_not_found') {
            return null;
        }
        throw new Error(`could not read the reminder recipient: ${error.message}`);
    }
    if (!data.user) {
        return null;
    }
    const metadata = data.user.user_metadata ?? {};
    const name = metadata.display_name ?? metadata.full_name ?? metadata.name;
    return {
        email: data.user.email ?? null,
        firstName: typeof name === 'string' ? (name.match(/\S+/)?.[0] ?? null) : null,
    };
};

const trialReminderDeps = (): TrialReminderDeps => ({
    ...confirmationDeps(),
    recipientOfUser,
    scheduleMail: scheduleBillingMail,
});

const cancelLinkDeps = (): CancelLinkDeps => ({
    checkRateLimit,
    refundRateLimit,
    mailBudget: cancelLinkMailBudget(),
    sha256Hex,
    secret: cancelSecret,
    linkToken: cancelLinkToken,
    userForEmail,
    cancellableSubscription,
    saveToken,
    sendEmail: sendBillingEmail,
    idempotencyKey: resendIdempotencyKey,
    terms: billingTerms,
    logError: (code, err) => logError('billing-cancel', err, { code }),
});

const accessGrantInviteDeps = (): AccessGrantInviteDeps => ({
    ...budgetedSendDeps(),
    replyTo: Deno.env.get('ACCESS_GRANT_REPLY_TO')?.trim() || undefined,
    scrubPayload: saveOutboxPayload,
    log: (message) => console.log(message),
});

interface AccessGrantReminderRow {
    user_id: string | null;
    tier: string;
    first_name: string | null;
    ends_at: string | null;
    revoked_at: string | null;
    ended_processed_at: string | null;
}

const readAccessGrant = async (grantId: string): Promise<AccessGrantReminderGrant | null> => {
    const { data, error } = await admin()
        .from('access_grants')
        .select('user_id, tier, first_name, ends_at, revoked_at, ended_processed_at')
        .eq('id', grantId)
        .maybeSingle();
    if (error) {
        throw new Error(`could not read access grant ${grantId}: ${error.message}`);
    }
    const row = data as AccessGrantReminderRow | null;
    if (!row || !row.user_id || !row.ends_at || (row.tier !== 'teacher' && row.tier !== 'personal')) {
        return null;
    }
    return {
        userId: row.user_id,
        tier: row.tier,
        firstName: row.first_name ?? null,
        endsAt: row.ends_at,
        revokedAt: row.revoked_at ?? null,
        endedProcessedAt: row.ended_processed_at ?? null,
    };
};

const hasLiveSubscription = async (userId: string): Promise<boolean> => {
    const { data, error } = await admin().rpc('resolve_entitlements', { p_user: userId });
    if (error || !data || typeof data !== 'object') {
        throw new Error(`could not resolve entitlements for ${userId}: ${error?.message ?? 'empty response'}`);
    }
    return (data as { source?: unknown }).source === 'subscription';
};

const accessGrantReminderDeps = (mode: StripeMode): AccessGrantReminderDeps => ({
    ...budgetedSendDeps(),
    readGrant: readAccessGrant,
    hasLiveSubscription,
    recipientOfUser,
    appUrl: storefrontOrigin(mode),
    replyTo: Deno.env.get('ACCESS_GRANT_REPLY_TO')?.trim() || undefined,
    log: (message) => console.log(message),
});

const deliver = async (row: OutboxRow): Promise<Delivery> => {
    switch (row.kind) {
        case 'purchase_confirmation':
            return deliverPurchaseConfirmation(confirmationDeps(), row);
        case 'trial_started':
            return deliverTrialStarted(confirmationDeps(), row);
        case 'trial_ending_reminder':
            return deliverTrialReminder(trialReminderDeps(), row);
        case 'cancellation_confirmation':
            return deliverCancellationConfirmation(confirmationDeps(), row);
        case 'cancel_link':
            return deliverCancelLink(cancelLinkDeps(), row.mode, row.payload as unknown as CancelLinkRequest, row.id, {
                claimToken: row.claimToken,
                linkExpiresAt: row.linkExpiresAt,
            });
        case 'access_grant_invite':
            return deliverAccessGrantInvite(accessGrantInviteDeps(), row);
        case 'access_ending_reminder':
            return deliverAccessGrantReminder(accessGrantReminderDeps(row.mode), row);
        default:
            return { outcome: 'retry', reason: `no deliverer for ${row.kind as string}` };
    }
};

export const drainBillingMailNow = (): Promise<DrainSummary> =>
    drainBillingMail({
        retryDelayMs,
        claim: async (limit) => {
            const { data, error } = await admin().rpc('claim_billing_mail', {
                p_limit: limit,
                p_lease: OUTBOX_LEASE,
            });
            if (error) {
                throw new Error(`could not claim billing mail: ${error.message}`);
            }
            return ((data as OutboxRecord[] | null) ?? []).map((record) => ({
                id: record.id,
                kind: record.kind,
                mode: record.mode,
                payload: record.payload,
                attempts: record.attempts,
                claimToken: record.claim_token,
                createdAt: record.created_at,
                linkExpiresAt: record.link_expires_at ?? null,
            }));
        },
        settle: async (row, delivery, retryAfterMs) => {
            const { data, error } = await admin().rpc('settle_billing_mail', {
                p_id: row.id,
                p_claim: row.claimToken,
                p_outcome: delivery.outcome,
                p_error: delivery.outcome === 'sent' ? null : delivery.reason,
                p_retry_after: delivery.outcome === 'retry' ? `${Math.ceil(retryAfterMs / 1000)} seconds` : null,
            });
            if (error) {
                throw new Error(`could not settle billing mail ${row.id}: ${error.message}`);
            }
            return data === true;
        },
        deliver,
        log: (message) => console.log(message),
        logError: (code, err) => logError('billing-mail', err, { code }),
    });

interface EdgeRuntimeLike {
    waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Drains after the response, so nobody waits on Resend -- and, for /cancel, so
 * nothing about whether a mail is sent can show in the answer or its timing.
 * Where waitUntil is missing (an older local runtime) the drain still runs,
 * unawaited; the cron catches anything it does not finish.
 */
export const drainInBackground = (): void => {
    const pending = drainBillingMailNow().catch((err) => logError('billing-mail', err, { code: 'drain_failed' }));
    const runtime = (globalThis as { EdgeRuntime?: EdgeRuntimeLike }).EdgeRuntime;
    if (runtime?.waitUntil) {
        runtime.waitUntil(pending);
    }
};
