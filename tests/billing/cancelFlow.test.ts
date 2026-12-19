import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Delivery, SendResult } from '../../supabase/functions/_shared/billingOutbox';
import * as billingTerms from '../../supabase/functions/_shared/billingTerms';
import {
    BODY_MAX_BYTES,
    CANCEL_LINK_SEND_MARGIN_S,
    CANCEL_LINK_TTL_MS,
    deliverCancelLink,
    firstChargeAtOf,
    handleCancel,
    maskEmail,
    type CancelDeps,
    type CancelLinkDeps,
    type CancelLinkRequest,
    type CancellableSubscription,
    type LiveSubscription,
    type RefundRequestMail,
} from '../../supabase/functions/_shared/cancelFlow';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';
import { liveSubscriptionOf } from '../../supabase/functions/_shared/stripeEvents';
import type { StripeMode } from '../../supabase/functions/_shared/stripeMode';
import { readCappedJson } from '../../supabase/functions/_shared/readCappedJson';
import { chunkedJson } from '../security/chunkedBody';
import { CONTROL_BODY_MAX_BYTES, PAYLOAD_TOO_LARGE } from '../../supabase/functions/_shared/readCappedJson';
import { FakeResend } from './fakeResend';

/**
 * The signed-out cancellation flow, run for real against in-memory stand-ins
 * for the token table, the rate limiter, Resend and Stripe.
 */

const NOW = Date.parse('2026-10-20T20:00:00Z');
const DAY = 24 * 60 * 60_000;
const USER = '0b5e0000-0000-4000-8000-0000000000c1';
const EMAIL = 'ada@example.com';

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const post = (body: unknown) =>
    new Request('https://edge.test/functions/v1/billing-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://cleffy.io' },
        body: JSON.stringify(body),
    });

const sha256Hex = async (value: string) => createHash('sha256').update(value).digest('hex');

/** billing_cancel_tokens, modelled: a link's stored row. */
interface StoredToken {
    userId: string;
    mode: StripeMode;
    expiresAt: string;
    usedAt: string | null;
    /** The refund request kept for the link the first time it was sent (keep_cancel_link_refund_request). */
    refundRequest?: RefundRequestMail;
}

const harness = (
    options: {
        subscription?: CancellableSubscription | null;
        firstChargeAt?: number | null;
        sendFails?: boolean;
        /** What every send answers instead of `sent` (sendFails is a definite rejection). */
        sendResult?: SendResult;
        /** Send through resendDelivery.ts to this Resend instead. */
        resend?: FakeResend;
        stripeFails?: boolean;
        limited?: string[];
        /**
         * Stripe's own copy of the subscription, which the flow reads before it
         * acts (Codex finding 2 on #62). Defaults to agreeing with the mirror;
         * set it to model a mirror the webhook has not caught up with. null is
         * a subscription Stripe does not have.
         */
        live?: LiveSubscription | null;
        stripeReadFails?: boolean;
        /** Stripe answers the update without the subscription cancelling. */
        updateNotApplied?: boolean;
        /** billing_mail_outbox cannot be written. */
        queueFails?: boolean;
        /** The mail budget windows, smaller to model them being spent. */
        mailBudget?: CancelLinkDeps['mailBudget'];
        /**
         * How far the database's clock runs ahead of the edge function's
         * (negative: behind). save_cancel_link_token counts what is left of a
         * link on its own clock (Codex round 5 on #62).
         */
        dbAheadMs?: number;
        /**
         * How far the edge function's clock runs ahead of the one the test
         * moves (negative: behind) -- the database's, when dbAheadMs is 0.
         * Neither the send nor the link's expiry is decided on it (Codex
         * round 6 on #62); skewEdge moves it on its own.
         */
        edgeAheadMs?: number;
        /** account_deletion_pending() for the link's account (launch-fix item 16); clear by default. */
        deletion?: 'clear' | 'pending' | 'unknown';
    } = {},
) => {
    const tokens = new Map<string, StoredToken>();
    const sent: Array<{ to: string; subject: string; text: string; replyTo?: string; idempotencyKey: string }> = [];
    const limiter = new Map<string, number>();
    const refunded: string[] = [];
    const errors: string[] = [];
    /** Every call the HANDLER makes, in order -- what an observer could time. */
    const trace: string[] = [];
    /** billing_mail_outbox, modelled: what /cancel wrote down, and what the worker made of it. */
    const queue: Array<{ id: string; request: CancelLinkRequest; mode: StripeMode }> = [];
    /** Each row's lease and its link's expiry, fixed when it was written down (link_expires_at). */
    const outbox = new Map<string, { mode: StripeMode; claimToken: string; linkExpiresAt: string }>();
    let rows = 0;
    let claims = 0;
    const clock = { now: NOW, edgeAheadMs: options.edgeAheadMs ?? 0 };
    const account = {
        deletion: options.deletion ?? ('clear' as 'clear' | 'pending' | 'unknown'),
        /** release_cancel_link_token_for_deletion cannot be reached. */
        releaseFails: false,
    };
    const edgeNow = () => clock.now + clock.edgeAheadMs;
    const dbNow = () => clock.now + (options.dbAheadMs ?? 0);
    const deliveries: Delivery[] = [];
    const subscription: CancellableSubscription | null =
        options.subscription === undefined
            ? {
                  subscriptionId: 'sub_1',
                  priceId: 'price_teacher_monthly',
                  status: 'active',
                  periodEnd: '2026-11-20T20:00:00.000Z',
                  cancelAtPeriodEnd: false,
              }
            : options.subscription;
    let live: LiveSubscription | null =
        options.live !== undefined
            ? options.live
            : subscription && {
                  status: subscription.status,
                  cancelling: subscription.cancelAtPeriodEnd,
                  endsAt: subscription.periodEnd,
              };
    const checkRateLimit = vi.fn(async (key: string, limit: number, _windowMs?: number) => {
        if (options.limited?.some((prefix) => key.startsWith(prefix))) {
            return { ok: false as const, retryAfterSec: 60 };
        }
        const used = (limiter.get(key) ?? 0) + 1;
        limiter.set(key, used);
        return used > limit ? { ok: false as const, retryAfterSec: 60 } : { ok: true as const };
    });
    const sendEmail = vi.fn(
        async (
            to: string,
            message: billingTerms.BillingEmail,
            mailOptions: { replyTo?: string; tag: string; idempotencyKey: string },
        ): Promise<SendResult> => {
            if (options.resend) {
                return sendViaResend({
                    apiKey: 're_test_key',
                    idempotencyKey: mailOptions.idempotencyKey,
                    email: {
                        from: 'Cleffy <noreply@cleffy.io>',
                        to: [to],
                        reply_to: mailOptions.replyTo ?? 'support@cleffy.io',
                        subject: message.subject,
                        text: message.text,
                        html: message.html,
                    },
                    fetch: options.resend.fetch,
                });
            }
            if (options.sendFails) {
                return { outcome: 'rejected', reason: 'http_422' };
            }
            if (options.sendResult) {
                return options.sendResult;
            }
            sent.push({
                to,
                subject: message.subject,
                text: message.text,
                replyTo: mailOptions.replyTo,
                idempotencyKey: mailOptions.idempotencyKey,
            });
            return { outcome: 'sent', reason: 'sent' };
        },
    );
    const cancellableSubscription = vi.fn(async () => subscription);
    const deps: CancelDeps = {
        json,
        readJson: readCappedJson,
        options: () => new Response(null, { status: 204 }),
        clientKey: () => '203.0.113.7',
        checkRateLimit: async (key, limit, windowMs) => {
            trace.push(`rate:${key.replace(/[^:]+$/, '*')}`);
            return checkRateLimit(key, limit, windowMs);
        },
        modeForRequest: () => 'live',
        appOrigin: () => 'https://cleffy.io',
        sha256Hex,
        queueCancelLink: vi.fn(async (request: CancelLinkRequest, mode: StripeMode) => {
            trace.push('queue');
            if (options.queueFails) {
                throw new Error('connection reset');
            }
            const id = `row-${++rows}`;
            queue.push({ id, request, mode });
            outbox.set(id, {
                mode,
                claimToken: '',
                linkExpiresAt: new Date(clock.now + CANCEL_LINK_TTL_MS).toISOString(),
            });
        }),
        sendQueued: vi.fn(() => {
            trace.push('send-queued');
        }),
        emailOfUser: async () => EMAIL,
        cancellableSubscription,
        firstChargeAt: async () => (options.firstChargeAt === undefined ? NOW - 3 * DAY : options.firstChargeAt),
        // read_cancel_link_token, modelled: the database answers only for a
        // link that is unused and unexpired on ITS clock, with the refund
        // request kept for it as it stood at that read.
        readToken: async (hash) => {
            const row = tokens.get(hash);
            return row && row.usedAt === null && Date.parse(row.expiresAt) > dbNow()
                ? { userId: row.userId, mode: row.mode, refundRequest: row.refundRequest ?? null }
                : null;
        },
        // consume_cancel_link_token, modelled: one statement that spends the
        // link only while it is unused and unexpired on the DATABASE's clock,
        // and otherwise says why not (migration 20261020160700).
        consumeToken: vi.fn(async (hash: string) => {
            const row = tokens.get(hash);
            if (!row) {
                return 'not_found' as const;
            }
            if (row.usedAt !== null) {
                return 'used' as const;
            }
            if (Date.parse(row.expiresAt) <= dbNow()) {
                return 'expired' as const;
            }
            row.usedAt = new Date(dbNow()).toISOString();
            return 'consumed' as const;
        }),
        liveSubscription: vi.fn(async () => {
            if (options.stripeReadFails) {
                throw new Error('Stripe is down');
            }
            return live;
        }),
        cancelAtPeriodEnd: vi.fn(async () => {
            if (options.stripeFails) {
                throw new Error('Stripe is down');
            }
            if (!live) {
                throw new Error('No such subscription');
            }
            if (!options.updateNotApplied) {
                live = { ...live, cancelling: true, endsAt: '2026-11-20T20:00:00.000Z' };
                // The mirror catches up when the webhook lands, not before.
            }
            return live;
        }),
        sendEmail,
        idempotencyKey: resendIdempotencyKey,
        terms: billingTerms,
        planNameForPrice: (priceId) => (priceId === 'price_teacher_monthly' ? 'Teacher' : null),
        accountDeletionPending: vi.fn(async () => account.deletion),
        // release_cancel_link_token_for_deletion, modelled: under the
        // deletion's lock, a link whose account is being deleted is left
        // unspent (decision 72(1)); for any other it does nothing.
        releaseTokenIfDeletionPending: vi.fn(async (hash: string) => {
            if (account.releaseFails) {
                throw new Error('connection reset');
            }
            const row = tokens.get(hash);
            if (!row) {
                return 'not_found' as const;
            }
            if (account.deletion !== 'pending') {
                return 'clear' as const;
            }
            row.usedAt = null;
            return 'released' as const;
        }),
        // keep_cancel_link_refund_request, modelled: the first request kept
        // for a link is the one every later call answers with.
        keepRefundRequest: vi.fn(async (hash: string, request: RefundRequestMail) => {
            const row = tokens.get(hash);
            if (!row) {
                return null;
            }
            row.refundRequest ??= request;
            return row.refundRequest;
        }),
        now: edgeNow,
        logError: (code) => errors.push(code),
    };
    const linkDeps: CancelLinkDeps = {
        checkRateLimit,
        refundRateLimit: vi.fn(async (key: string) => {
            refunded.push(key);
            limiter.set(key, Math.max(0, (limiter.get(key) ?? 0) - 1));
        }),
        mailBudget: options.mailBudget ?? {
            hour: { limit: 10, windowMs: 3_600_000 },
            day: { limit: 50, windowMs: DAY },
        },
        sha256Hex,
        secret: () => 'pepper',
        // billingCancelStore.ts cancelLinkToken is an HMAC; any function of
        // the secret and the row will do here.
        linkToken: async (secret, rowId) => `token-${createHash('sha256').update(`${secret}:${rowId}`).digest('hex')}`,
        userForEmail: vi.fn(async (email: string) => (email === EMAIL ? USER : null)),
        cancellableSubscription,
        // save_cancel_link_token_v2, modelled: under the row's lease, with the
        // row's expiry, DO NOTHING for a token already saved, and refused --
        // the row settled -- with under 120 s left on the DATABASE's clock,
        // whose count of the seconds left is the answer.
        // tests/billing/cancelLinkStore.test.ts holds the real one to this.
        saveToken: async ({ hash, userId, outboxId, claimToken }) => {
            const row = outbox.get(outboxId);
            if (!row || row.claimToken !== claimToken) {
                return { answer: 'not_held', remainingSeconds: 0 };
            }
            const left = Math.floor((Date.parse(row.linkExpiresAt) - dbNow()) / 1000);
            if (left < CANCEL_LINK_SEND_MARGIN_S) {
                return { answer: 'expired', remainingSeconds: Math.max(0, left) };
            }
            if (!tokens.has(hash)) {
                tokens.set(hash, { userId, mode: row.mode, expiresAt: row.linkExpiresAt, usedAt: null });
            }
            return { answer: 'saved', remainingSeconds: left };
        },
        sendEmail,
        idempotencyKey: resendIdempotencyKey,
        terms: billingTerms,
        logError: (code) => errors.push(code),
    };
    // deliverCancelLink reads no clock of its own (Codex round 6 on #62). The
    // edge clock is handed in all the same, under the name it once read, so
    // a change that consults it again meets edgeAheadMs and skewEdge.
    Object.assign(linkDeps, { now: edgeNow });
    /**
     * The outbox worker, after the response: delivers everything queued, and
     * keeps what it is told to retry, as settle_billing_mail does.
     */
    const flush = async (): Promise<Delivery[]> => {
        const due = queue.splice(0);
        const outcomes: Delivery[] = [];
        for (const item of due) {
            const row = outbox.get(item.id);
            if (!row) {
                continue;
            }
            row.claimToken = `claim-${++claims}`;
            const outcome = await deliverCancelLink(linkDeps, item.mode, item.request, item.id, {
                claimToken: row.claimToken,
                linkExpiresAt: row.linkExpiresAt,
            });
            outcomes.push(outcome);
            if (outcome.outcome === 'retry') {
                queue.push(item);
            } else {
                outbox.delete(item.id);
            }
        }
        deliveries.push(...outcomes);
        return outcomes;
    };
    /** The window reopening: what the budget and recipient limits had counted is forgotten. */
    const newHour = () => limiter.clear();
    /** Time passing, for the worker and the cancel page alike. */
    const later = (ms: number) => {
        clock.now += ms;
    };
    /** The edge function's clock alone jumping, the database's staying put. */
    const skewEdge = (ms: number) => {
        clock.edgeAheadMs += ms;
    };
    return {
        deps,
        linkDeps,
        tokens,
        sent,
        refunded,
        errors,
        trace,
        queue,
        outbox,
        flush,
        newHour,
        later,
        skewEdge,
        deliveries,
        account,
    };
};

const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

/** The token out of the link in the last email sent. */
const tokenFrom = (text: string): string => {
    const match = text.match(/\/cancel\?token=([^\s]+)/);
    if (!match?.[1]) {
        throw new Error('no link in the email');
    }
    return decodeURIComponent(match[1]);
};

describe('billing-cancel: asking for a link', () => {
    it('mails a one-time link to an address with a running subscription, after answering', async () => {
        const h = harness();

        const response = await handleCancel(post({ action: 'start', email: ' Ada@Example.com ' }), h.deps);

        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({ sent: true });
        // Answered before anything was looked up or sent.
        expect(h.sent).toEqual([]);
        expect(h.queue).toEqual([
            { id: 'row-1', request: { email: EMAIL, origin: 'https://cleffy.io' }, mode: 'live' },
        ]);
        expect(h.deps.sendQueued).toHaveBeenCalledTimes(1);

        expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]?.to).toBe(EMAIL);
        expect(h.sent[0]?.text).toContain('https://cleffy.io/cancel?token=');
        // Only the hash is stored; the token itself exists only in the email.
        const token = tokenFrom(h.sent[0]?.text ?? '');
        expect([...h.tokens.keys()]).toEqual([await sha256Hex(token)]);
        expect(h.tokens.get(await sha256Hex(token))?.expiresAt).toBe(new Date(NOW + CANCEL_LINK_TTL_MS).toISOString());
    });

    it('sends nothing to an address with no account or no subscription, and keeps nothing of it', async () => {
        const stranger = harness();
        const lapsed = harness({ subscription: null });

        await handleCancel(post({ action: 'start', email: 'nobody@example.com' }), stranger.deps);
        await handleCancel(post({ action: 'start', email: EMAIL }), lapsed.deps);

        expect(await stranger.flush()).toEqual([{ outcome: 'done', reason: 'no_subscription' }]);
        expect(await lapsed.flush()).toEqual([{ outcome: 'done', reason: 'no_subscription' }]);
        expect(stranger.sent).toEqual([]);
        expect(lapsed.sent).toEqual([]);
        expect(lapsed.tokens.size).toBe(0);
        // `done` deletes the outbox row, address and all.
        expect(stranger.queue).toEqual([]);
    });

    /**
     * Codex finding 4 on #62: a subscriber was answered 503 when the mail budget
     * was spent or Resend failed, everyone else 200, and the subscriber's lookup
     * and send took time nobody else's did. The answer, and every call made
     * before it, must not depend on the address.
     */
    describe('answers every address the same, in the same way (Codex finding 4 on #62)', () => {
        const SCENARIOS: Array<[string, Parameters<typeof harness>[0], string]> = [
            ['a subscriber', {}, EMAIL],
            ['an address with no account', {}, 'nobody@example.com'],
            ['an account with no subscription', { subscription: null }, EMAIL],
            [
                'a subscriber while the mail budget is spent',
                { mailBudget: { hour: { limit: 0, windowMs: 3_600_000 }, day: { limit: 50, windowMs: DAY } } },
                EMAIL,
            ],
            ['a subscriber while Resend is failing', { sendFails: true }, EMAIL],
        ];

        it.each(SCENARIOS)('for %s', async (_label, options, email) => {
            const h = harness(options);
            const response = await handleCancel(post({ action: 'start', email }), h.deps);

            expect(response.status).toBe(200);
            expect(await body(response)).toEqual({ sent: true });
            // The same calls, in the same order, whoever the address belongs
            // to: an IP limit, one insert, the background send. No lookup, no
            // per-recipient limit, no budget and no Resend call before the
            // answer -- so nothing about the address can show in its timing.
            expect(h.trace).toEqual(['rate:billing-cancel:start:ip:*', 'queue', 'send-queued']);
            expect(h.deps.cancellableSubscription).not.toHaveBeenCalled();
            expect(h.linkDeps.userForEmail).not.toHaveBeenCalled();
            expect(h.deps.sendEmail).not.toHaveBeenCalled();
        });

        it('answers a failure to queue identically for every address', async () => {
            const answers = [];
            for (const email of [EMAIL, 'nobody@example.com']) {
                const h = harness({ queueFails: true });
                const response = await handleCancel(post({ action: 'start', email }), h.deps);
                answers.push([response.status, await body(response)]);
            }
            expect(answers[0]).toEqual([503, expect.objectContaining({ code: 'unavailable' })]);
            expect(answers[1]).toEqual(answers[0]);
        });
    });

    it('queues a link the mail budget holds back, and sends it when the window reopens', async () => {
        const h = harness({
            mailBudget: { hour: { limit: 1, windowMs: 3_600_000 }, day: { limit: 50, windowMs: DAY } },
        });
        // Someone else's link spends this hour's budget.
        h.linkDeps.checkRateLimit('billing-cancel:global', 1, 3_600_000);

        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'mail budget spent', afterMs: 60_000 }]);
        expect(h.sent).toEqual([]);
        // Still queued, and nothing it counted on the way is kept against it.
        expect(h.queue).toHaveLength(1);
        expect(h.refunded.some((key) => key.startsWith('billing-cancel:start:to:'))).toBe(true);

        h.newHour();
        expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
        expect(h.sent).toHaveLength(1);
        expect(h.queue).toEqual([]);
    });

    describe('the link keeps the expiry it was asked with (Codex round 4 on #62)', () => {
        it('a link the mail budget held back is good until an hour after it was asked for, and says so', async () => {
            const h = harness({
                mailBudget: { hour: { limit: 1, windowMs: 3_600_000 }, day: { limit: 50, windowMs: DAY } },
            });
            h.linkDeps.checkRateLimit('billing-cancel:global', 1, 3_600_000);
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'mail budget spent', afterMs: 60_000 }]);

            h.later(20 * 60_000);
            h.newHour();
            expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
            const asked = NOW + CANCEL_LINK_TTL_MS;
            const token = tokenFrom(h.sent[0]?.text ?? '');
            // Not an hour from the send: the hour it was asked for.
            expect(h.tokens.get(await sha256Hex(token))?.expiresAt).toBe(new Date(asked).toISOString());
            expect(h.sent[0]?.text).toContain(`It works once, until ${billingTerms.formatUtc(asked)}:`);
            expect(h.sent[0]?.text).not.toMatch(/expires in \d+ minutes/);
        });

        it('a retry after a lost answer mails the identical email, and leaves the expiry where it was', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            resend.dropNextAnswer = true;
            await h.flush();
            const [hash] = [...h.tokens.keys()];

            h.later(25 * 60_000);
            expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
            expect(resend.requests).toHaveLength(2);
            expect(resend.requests[1]).toEqual(resend.requests[0]);
            expect(h.tokens.get(hash ?? '')?.expiresAt).toBe(new Date(NOW + CANCEL_LINK_TTL_MS).toISOString());
        });

        it('a retry delayed past the expiry sends nothing, is settled for good, keeps the budget, and the link stays dead', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            resend.dropNextAnswer = true;
            expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'resend unknown: network', uncertain: true }]);
            const token = tokenFrom((JSON.parse(resend.delivered[0]?.body ?? '{}') as { text: string }).text);

            // The row comes round again an hour and a minute after it was asked for.
            h.later(CANCEL_LINK_TTL_MS + 60_000);
            expect(await h.flush()).toEqual([{ outcome: 'expired', reason: 'expired before delivery' }]);
            expect(resend.requests).toHaveLength(1);
            // The first attempt's outcome is unknown, so its reservation stays.
            expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);
            // Settled: not queued again.
            expect(h.queue).toEqual([]);
            expect((await handleCancel(post({ action: 'peek', token }), h.deps)).status).toBe(404);
        });

        it('a link used after a lost answer is never mailed or made usable again by a late retry (the round-4 major)', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            resend.dropNextAnswer = true;
            await h.flush();
            const token = tokenFrom((JSON.parse(resend.delivered[0]?.body ?? '{}') as { text: string }).text);
            expect(await body(await handleCancel(post({ action: 'cancel', token }), h.deps))).toMatchObject({
                cancelled: true,
            });

            // A day and more later the row comes round again.
            h.later(26 * 60 * 60_000);
            expect(await h.flush()).toEqual([{ outcome: 'expired', reason: 'expired before delivery' }]);
            expect(resend.requests).toHaveLength(1);
            expect((await handleCancel(post({ action: 'peek', token }), h.deps)).status).toBe(404);
            expect(h.tokens.get(await sha256Hex(token))?.usedAt).not.toBeNull();
        });

        it("the database's clock has the last word: a save it refuses as expired sends nothing", async () => {
            const h = harness();
            h.linkDeps.saveToken = async () => ({ answer: 'expired', remainingSeconds: 0 });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            expect(await h.flush()).toEqual([{ outcome: 'expired', reason: 'expired before delivery' }]);
            expect(h.sent).toEqual([]);
            expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);
        });

        describe("the database's clock decides whether it can still go (Codex round 5 on #62, decision 30)", () => {
            it('the edge clock running behind cannot send a link the database says has under 120 s left', async () => {
                // The edge function thinks the link was asked for a moment
                // ago; the database's clock is 59.5 minutes further on.
                const h = harness({ dbAheadMs: CANCEL_LINK_TTL_MS - 30_000 });
                await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
                expect(await h.flush()).toEqual([{ outcome: 'expired', reason: 'expired before delivery' }]);
                expect(h.sent).toEqual([]);
                expect(h.tokens.size).toBe(0);
                // Refused after the budget was counted: it stays counted, as for
                // any refusal an earlier attempt's unknown outcome may lie behind.
                expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);
            });

            it('the edge clock running ahead at entry does not refuse a link the database says is good (Codex round 6 on #62)', async () => {
                // By the edge function's clock the link expired an hour ago;
                // the database, whose clock decides, gives it its whole hour.
                const h = harness({ edgeAheadMs: 2 * CANCEL_LINK_TTL_MS });
                await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
                expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
                expect(h.sent).toHaveLength(1);
                expect(h.errors).toEqual([]);
                const token = tokenFrom(h.sent[0]?.text ?? '');
                // Good for the hour the database fixed, and the email says so.
                expect(h.tokens.get(await sha256Hex(token))?.expiresAt).toBe(
                    new Date(NOW + CANCEL_LINK_TTL_MS).toISOString(),
                );
                expect(h.sent[0]?.text).toContain(`until ${billingTerms.formatUtc(NOW + CANCEL_LINK_TTL_MS)}`);
            });

            it("sends on the database's count of the seconds left, not the edge function's", async () => {
                const h = harness();
                const save = h.linkDeps.saveToken;
                // 'saved' with less than the margin is refused all the same...
                h.linkDeps.saveToken = async (token) => ({
                    ...(await save(token)),
                    remainingSeconds: CANCEL_LINK_SEND_MARGIN_S - 1,
                });
                await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
                expect(await h.flush()).toEqual([{ outcome: 'expired', reason: 'expired before delivery' }]);
                expect(h.sent).toEqual([]);

                // ...and the edge clock jumping past the expiry while the save
                // ran does not override a database that says half an hour is left.
                const g = harness();
                const saveG = g.linkDeps.saveToken;
                g.linkDeps.saveToken = async (token) => {
                    const answer = await saveG(token);
                    g.later(CANCEL_LINK_TTL_MS + 60_000);
                    return { ...answer, remainingSeconds: 1800 };
                };
                await handleCancel(post({ action: 'start', email: EMAIL }), g.deps);
                expect(await g.flush()).toEqual([{ outcome: 'sent' }]);
                expect(g.sent).toHaveLength(1);
            });

            it('a link already spent or removed is refused for good, and nothing is sent', async () => {
                const h = harness();
                h.linkDeps.saveToken = async () => ({ answer: 'spent', remainingSeconds: 0 });
                await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
                expect(await h.flush()).toEqual([
                    { outcome: 'expired', reason: 'cancel link already spent or removed' },
                ]);
                expect(h.sent).toEqual([]);
                expect(h.queue).toEqual([]);
                expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);
            });
        });

        it('a row with no expiry is never mailed', async () => {
            const h = harness();
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            const [item] = h.queue;
            const outcome = await deliverCancelLink(
                h.linkDeps,
                'live',
                item?.request ?? { email: '', origin: '' },
                'row-1',
                {
                    claimToken: '',
                    linkExpiresAt: null,
                },
            );
            expect(outcome).toEqual({ outcome: 'expired', reason: 'expired before delivery' });
            expect(h.sent).toEqual([]);
            expect(h.linkDeps.userForEmail).not.toHaveBeenCalled();
        });

        it("a worker that lost the row's lease saves nothing and sends nothing", async () => {
            const h = harness();
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            const [item] = h.queue;
            const outcome = await deliverCancelLink(
                h.linkDeps,
                'live',
                item?.request ?? { email: '', origin: '' },
                'row-1',
                {
                    claimToken: 'a-lease-someone-else-holds',
                    linkExpiresAt: h.outbox.get('row-1')?.linkExpiresAt ?? null,
                },
            );
            expect(outcome).toEqual({ outcome: 'retry', reason: 'lease taken over' });
            expect(h.sent).toEqual([]);
            expect(h.tokens.size).toBe(0);
            expect(h.refunded).toEqual(expect.arrayContaining(['billing-cancel:global', 'billing-cancel:global-day']));
        });
    });

    it('retries a link Resend refused, handing the budget back', async () => {
        const h = harness({ sendFails: true });
        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);

        expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'resend rejected: http_422' }]);
        expect(h.refunded).toEqual(expect.arrayContaining(['billing-cancel:global', 'billing-cancel:global-day']));
        expect(h.queue).toHaveLength(1);
    });

    describe('a link Resend may have sent (Codex round 3, new major on #62)', () => {
        it('keeps the mail budget, hands back only the per-recipient count, and retries', async () => {
            const h = harness({ sendResult: { outcome: 'unknown', reason: 'timeout' } });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);

            expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'resend unknown: timeout', uncertain: true }]);
            expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);
            expect(h.refunded).toEqual([expect.stringMatching(/^billing-cancel:start:to:/)]);
            expect(h.queue).toHaveLength(1);
        });

        it('accepted, then the connection dropped: the retry mails the same link under the same key, once', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);

            resend.dropNextAnswer = true;
            expect(await h.flush()).toEqual([{ outcome: 'retry', reason: 'resend unknown: network', uncertain: true }]);
            expect(resend.delivered).toHaveLength(1);
            expect(h.refunded.filter((key) => key.startsWith('billing-cancel:global'))).toEqual([]);

            expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
            // Byte-identical retry, so Resend answered it from the first
            // request: one email, and its link is the one that works.
            expect(resend.delivered).toHaveLength(1);
            expect(resend.requests).toHaveLength(2);
            expect(resend.requests[0]?.key).toBe('billing-outbox-row-1');
            expect(resend.requests[1]).toEqual(resend.requests[0]);
            const text = (JSON.parse(resend.delivered[0]?.body ?? '{}') as { text: string }).text;
            const peek = await handleCancel(post({ action: 'peek', token: tokenFrom(text) }), h.deps);
            expect(peek.status).toBe(200);
            expect(h.tokens.size).toBe(1);
        });

        it('a row retried through several lost answers is not dropped by its own per-recipient count', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);

            resend.failNext = [503, 503, 503, 503];
            for (let attempt = 0; attempt < 4; attempt += 1) {
                expect((await h.flush())[0]).toMatchObject({ outcome: 'retry', uncertain: true });
            }
            expect(await h.flush()).toEqual([{ outcome: 'sent' }]);
            expect(resend.delivered).toHaveLength(1);
            expect(new Set(resend.requests.map((request) => request.key))).toEqual(new Set(['billing-outbox-row-1']));
        });

        it('different requests get different links and keys', async () => {
            const resend = new FakeResend();
            const h = harness({ resend });
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
            await h.flush();
            expect(resend.delivered.map((email) => email.key)).toEqual([
                'billing-outbox-row-1',
                'billing-outbox-row-2',
            ]);
            expect(resend.delivered[0]?.body).not.toBe(resend.delivered[1]?.body);
            expect(h.tokens.size).toBe(2);
        });
    });

    it('limits how many links one address can be sent', async () => {
        const h = harness();
        for (let i = 0; i < 5; i += 1) {
            expect(await body(await handleCancel(post({ action: 'start', email: EMAIL }), h.deps))).toEqual({
                sent: true,
            });
        }
        await h.flush();
        expect(h.sent).toHaveLength(3);
        expect(h.deliveries.filter((d) => d.outcome === 'done')).toEqual([
            { outcome: 'done', reason: 'recipient_limited' },
            { outcome: 'done', reason: 'recipient_limited' },
        ]);
    });

    it('refuses a caller over the per-IP limit, before writing anything down', async () => {
        const h = harness({ limited: ['billing-cancel:start:ip:'] });
        const response = await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        expect(response.status).toBe(429);
        expect(h.deps.queueCancelLink).not.toHaveBeenCalled();
    });

    it('rejects something that is not an email address', async () => {
        const h = harness();
        const response = await handleCancel(post({ action: 'start', email: 'not an email' }), h.deps);
        expect(response.status).toBe(400);
        expect(await body(response)).toMatchObject({ code: 'invalid_email' });
        expect(h.deps.queueCancelLink).not.toHaveBeenCalled();
    });
});

describe('billing-cancel: using the link', () => {
    const linked = async (options: Parameters<typeof harness>[0] = {}) => {
        const h = harness(options);
        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        await h.flush();
        return { ...h, token: tokenFrom(h.sent[0]?.text ?? '') };
    };

    it('shows what it would cancel, without the full address', async () => {
        const h = await linked();
        const response = await handleCancel(post({ action: 'peek', token: h.token }), h.deps);
        expect(await body(response)).toEqual({
            email: maskEmail(EMAIL),
            plan: 'Teacher',
            status: 'active',
            periodEnd: '2026-11-20T20:00:00.000Z',
            alreadyCancelling: false,
            refundEligible: true,
        });
    });

    it('cancels at the end of the period and spends the link', async () => {
        const h = await linked();

        const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);

        expect(await body(response)).toEqual({
            cancelled: true,
            cancelledAt: new Date(NOW).toISOString(),
            endsAt: '2026-11-20T20:00:00.000Z',
            refundRequested: false,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        const again = await handleCancel(post({ action: 'peek', token: h.token }), h.deps);
        expect(again.status).toBe(404);
        expect(await body(again)).toMatchObject({ code: 'link_invalid' });
    });

    it('emails support@ once when a refund is asked for inside the window, replying to the buyer', async () => {
        const h = await linked();

        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);

        expect(await body(response)).toMatchObject({ refundRequested: true });
        const toSupport = h.sent.filter((mail) => mail.to === 'support@cleffy.io');
        expect(toSupport).toHaveLength(1);
        expect(toSupport[0]?.replyTo).toBe(EMAIL);
        expect(toSupport[0]?.subject).toContain('[support]');
        expect(toSupport[0]?.text).toContain('sub_1');
        expect(toSupport[0]?.text).toContain('First charge:');
        expect(toSupport[0]?.text).not.toContain('First purchase:');
        // One request per spent link, keyed by the link's stored hash -- never the address.
        expect(toSupport[0]?.idempotencyKey).toBe(`billing-refund-request-${await sha256Hex(h.token)}`);
    });

    it('trialing: no refund offered and a forged refund request is ignored', async () => {
        const h = await linked({
            subscription: {
                subscriptionId: 'sub_trial',
                priceId: 'price_teacher_monthly',
                status: 'trialing',
                periodEnd: '2026-11-03T20:00:00.000Z',
                cancelAtPeriodEnd: false,
            },
            firstChargeAt: null,
        });

        const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
        expect(peek).toMatchObject({ status: 'trialing', refundEligible: false });

        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(await body(response)).toMatchObject({
            cancelled: true,
            refundRequested: false,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_trial', 'live');
        expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toEqual([]);
    });

    describe('trial converted on day 14', () => {
        it('allows a refund until 14 days after the first charge', async () => {
            const h = await linked({ firstChargeAt: NOW - 13 * DAY });

            const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
            expect(peek.refundEligible).toBe(true);

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );
            expect(await body(response)).toMatchObject({ cancelled: true, refundRequested: true });
            const toSupport = h.sent.filter((mail) => mail.to === 'support@cleffy.io');
            expect(toSupport).toHaveLength(1);
            expect(toSupport[0]?.text).toContain('First charge:');
        });

        it('refuses a refund 1 ms past 14 days after the first charge', async () => {
            const h = await linked({ firstChargeAt: NOW - 14 * DAY - 1 });

            const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
            expect(peek.refundEligible).toBe(false);

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );
            expect(await body(response)).toMatchObject({
                cancelled: true,
                refundRequested: false,
                refundRequestFailed: false,
            });
            expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toEqual([]);
        });
    });

    it('tells the buyer to write in when Resend may or may not have passed the refund request on', async () => {
        const h = await linked();
        h.deps.sendEmail = async () => ({ outcome: 'unknown', reason: 'timeout' });
        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(await body(response)).toMatchObject({ refundRequested: false, refundRequestFailed: true });
        expect(h.errors).toContain('refund_request_not_sent');
    });

    it('sends no refund request once the 14 days are over', async () => {
        const h = await linked({ firstChargeAt: NOW - 20 * DAY });
        const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
        expect(peek.refundEligible).toBe(false);

        await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toEqual([]);
    });

    it('refuses an expired link and one it never issued', async () => {
        const h = await linked();
        const [hash] = [...h.tokens.keys()];
        const row = h.tokens.get(hash ?? '');
        if (row) {
            row.expiresAt = new Date(NOW - 1).toISOString();
        }
        expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(404);
        expect((await handleCancel(post({ action: 'cancel', token: 'made-up-token-0123456789' }), h.deps)).status).toBe(
            404,
        );
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
    });

    describe("whether the link has expired is the database's call, on its clock (Codex round 6 on #62)", () => {
        it('a link the database holds good opens and cancels however far ahead the edge clock runs', async () => {
            const h = await linked();
            h.skewEdge(2 * CANCEL_LINK_TTL_MS);

            expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(200);
            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
            expect(await body(response)).toMatchObject({ cancelled: true });
            expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
            expect(h.tokens.get(await sha256Hex(h.token))?.usedAt).not.toBeNull();
        });

        it('a link past its expiry on the database is refused however far behind the edge clock runs', async () => {
            const h = await linked();
            h.later(CANCEL_LINK_TTL_MS + 1000);
            // By the edge function's clock the link was asked for a moment ago.
            h.skewEdge(-CANCEL_LINK_TTL_MS);

            expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(404);
            expect((await handleCancel(post({ action: 'cancel', token: h.token }), h.deps)).status).toBe(404);
            expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        });
    });

    describe('the link is spent first, on the database clock, before any Stripe call or email (Codex round 7 on #62, decisions 38 and 39)', () => {
        /** Every call the cancel button makes that matters, in order. */
        const ordered = (h: Awaited<ReturnType<typeof linked>>) => {
            const order: string[] = [];
            const { consumeToken, liveSubscription, cancelAtPeriodEnd, sendEmail } = h.deps;
            h.deps.consumeToken = async (hash) => {
                const answer = await consumeToken(hash);
                order.push(`consume:${answer}`);
                return answer;
            };
            h.deps.liveSubscription = vi.fn(async (...args: Parameters<CancelDeps['liveSubscription']>) => {
                order.push('stripe:read');
                return liveSubscription(...args);
            });
            h.deps.cancelAtPeriodEnd = vi.fn(async (...args: Parameters<CancelDeps['cancelAtPeriodEnd']>) => {
                order.push('stripe:update');
                return cancelAtPeriodEnd(...args);
            });
            h.deps.sendEmail = vi.fn(async (...args: Parameters<CancelDeps['sendEmail']>) => {
                order.push('email');
                return sendEmail(...args);
            });
            return order;
        };
        /** Something happening to the link between the read that opened it and the spend. */
        const meanwhile = (h: Awaited<ReturnType<typeof linked>>, change: () => void) => {
            const firstChargeAt = h.deps.firstChargeAt;
            h.deps.firstChargeAt = async (...args) => {
                const answer = await firstChargeAt(...args);
                change();
                return answer;
            };
        };
        const storedRow = async (h: Awaited<ReturnType<typeof linked>>) => h.tokens.get(await sha256Hex(h.token));

        it('spends the link before Stripe is read or updated and before support is mailed', async () => {
            const h = await linked();
            const order = ordered(h);

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );

            expect(await body(response)).toMatchObject({ cancelled: true, refundRequested: true });
            expect(order).toEqual(['consume:consumed', 'stripe:read', 'stripe:update', 'email']);
        });

        it('a link read as good that expires before it is spent is refused: no Stripe call, no email, still unused', async () => {
            const h = await linked();
            const order = ordered(h);
            // The read finds it good; the lookups after it outlast its hour. By
            // the edge function's clock nothing has passed at all.
            meanwhile(h, () => {
                h.later(CANCEL_LINK_TTL_MS);
                h.skewEdge(-CANCEL_LINK_TTL_MS);
            });
            const refunds = h.refunded.length;

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );

            expect(response.status).toBe(404);
            expect(await body(response)).toMatchObject({ code: 'link_invalid', reason: 'expired' });
            expect(order).toEqual(['consume:expired']);
            expect(h.deps.liveSubscription).not.toHaveBeenCalled();
            expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
            expect(h.deps.sendEmail).not.toHaveBeenCalled();
            expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toEqual([]);
            expect((await storedRow(h))?.usedAt).toBeNull();
            // Nothing is handed back for it either (decision 38).
            expect(h.refunded).toHaveLength(refunds);
        });

        it.each([
            ['used', (row: { usedAt: string | null }) => (row.usedAt = new Date(NOW).toISOString())],
            ['not_found', null],
        ] as const)(
            'a link %s by the time it is spent is refused, with no Stripe call and no email',
            async (reason, change) => {
                const h = await linked();
                const order = ordered(h);
                const hash = await sha256Hex(h.token);
                meanwhile(h, () => {
                    const row = h.tokens.get(hash);
                    if (change && row) {
                        change(row);
                    } else {
                        h.tokens.delete(hash);
                    }
                });

                const response = await handleCancel(
                    post({ action: 'cancel', token: h.token, requestRefund: true }),
                    h.deps,
                );

                expect(response.status).toBe(404);
                expect(await body(response)).toMatchObject({ code: 'link_invalid', reason });
                expect(order).toEqual([`consume:${reason}`]);
                expect(h.deps.sendEmail).not.toHaveBeenCalled();
            },
        );

        it('two clicks at once: one spends the link and goes on to Stripe and support, the other stops at the spend', async () => {
            const h = await linked();
            const order = ordered(h);

            const [first, second] = await Promise.all([
                handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps),
                handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps),
            ]);

            expect([first.status, second.status].sort()).toEqual([200, 404]);
            expect(order.filter((step) => step.startsWith('consume:')).sort()).toEqual([
                'consume:consumed',
                'consume:used',
            ]);
            expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledTimes(1);
            expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toHaveLength(1);
        });

        it('a Stripe failure after the spend leaves the link spent, and the buyer asks for a new one (decision 27)', async () => {
            const h = await linked({ stripeFails: true });
            const order = ordered(h);

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'not_cancelled' });
            expect(order).toEqual(['consume:consumed', 'stripe:read', 'stripe:update']);
            expect((await storedRow(h))?.usedAt).not.toBeNull();
            expect(h.sent.filter((mail) => mail.to === 'support@cleffy.io')).toEqual([]);
            // Pressed again: refused (the read already says spent), and Stripe
            // is not asked again.
            const again = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
            expect(again.status).toBe(404);
            expect(await body(again)).toMatchObject({ code: 'link_invalid' });
            expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledTimes(1);
        });

        it('a spend the database could not answer touches neither Stripe nor support', async () => {
            const h = await linked();
            const order = ordered(h);
            h.deps.consumeToken = async () => {
                throw new Error('connection reset');
            };

            const response = await handleCancel(
                post({ action: 'cancel', token: h.token, requestRefund: true }),
                h.deps,
            );

            expect(response.status).toBe(503);
            expect(order).toEqual([]);
            expect(h.errors).toContain('cancel_token_consume_failed');
        });

        it('nothing to cancel in the mirror leaves the link unspent', async () => {
            const h = await linked();
            h.deps.cancellableSubscription = async () => null;
            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
            expect(await body(response)).toMatchObject({ code: 'nothing_to_cancel' });
            expect(h.deps.consumeToken).not.toHaveBeenCalled();
            expect((await storedRow(h))?.usedAt).toBeNull();
        });
    });

    it('does not call Stripe again for a subscription Stripe says is already set to cancel', async () => {
        const h = await linked({
            subscription: {
                subscriptionId: 'sub_1',
                priceId: 'price_teacher_monthly',
                status: 'active',
                periodEnd: '2026-11-20T20:00:00.000Z',
                cancelAtPeriodEnd: true,
            },
        });
        const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
        expect(await body(response)).toMatchObject({ cancelled: true, endsAt: '2026-11-20T20:00:00.000Z' });
        expect(h.deps.liveSubscription).toHaveBeenCalledWith('sub_1', 'live');
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
    });

    describe("acts on Stripe's copy of the subscription, never the mirror's (Codex finding 2 on #62)", () => {
        const cancellingMirror: CancellableSubscription = {
            subscriptionId: 'sub_1',
            priceId: 'price_teacher_monthly',
            status: 'active',
            periodEnd: '2026-11-20T20:00:00.000Z',
            cancelAtPeriodEnd: true,
        };

        it('cancels in Stripe when the buyer resumed in the portal before the webhook landed', async () => {
            // The review's scenario: the mirror still says cancelling, Stripe
            // says it will renew. Trusting the mirror skipped Stripe, spent the
            // link and promised a cancellation that was never made.
            const h = await linked({
                subscription: cancellingMirror,
                live: { status: 'active', cancelling: false, endsAt: '2026-11-20T20:00:00.000Z' },
            });

            const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
            expect(peek.alreadyCancelling).toBe(false);

            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);

            expect(await body(response)).toMatchObject({ cancelled: true, endsAt: '2026-11-20T20:00:00.000Z' });
            expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        });

        it('never reports success when Stripe does not confirm the subscription is cancelling', async () => {
            const h = await linked({ updateNotApplied: true });

            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'not_cancelled' });
            expect(h.errors).toContain('cancel_not_confirmed');
            // The link was spent before Stripe was asked (decision 27): the
            // buyer asks for a new one.
            expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(404);
        });

        it('still cancels at period end when Stripe holds a cancel_at months after it', async () => {
            // Codex round 2, finding 1 on #62: billing-cancel read ANY cancel_at
            // as already cancelling, skipped the update, spent the link and
            // said "cancelled" while the renewals before that date still billed.
            // The Stripe object goes through the adapter billing-cancel uses.
            const periodEnd = Date.parse('2026-11-20T20:00:00.000Z') / 1000;
            const live = liveSubscriptionOf({
                id: 'sub_1',
                status: 'active',
                cancel_at_period_end: false,
                cancel_at: periodEnd + 90 * 24 * 60 * 60,
                items: { data: [{ price: { id: 'price_teacher_monthly' }, current_period_end: periodEnd }] },
            });
            const h = await linked({ live });

            const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
            expect(peek).toMatchObject({ alreadyCancelling: false, periodEnd: '2026-11-20T20:00:00.000Z' });

            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
            expect(await body(response)).toMatchObject({ cancelled: true, endsAt: '2026-11-20T20:00:00.000Z' });
            expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        });

        it('shows Stripe saying it is already cancelling even when the mirror has not caught up', async () => {
            const h = await linked({
                live: { status: 'active', cancelling: true, endsAt: '2026-11-05T00:00:00.000Z' },
            });
            const peek = await body(await handleCancel(post({ action: 'peek', token: h.token }), h.deps));
            expect(peek).toMatchObject({ alreadyCancelling: true, periodEnd: '2026-11-05T00:00:00.000Z' });
        });

        it('has nothing to cancel once Stripe has ended the subscription the mirror still holds', async () => {
            for (const live of [{ status: 'canceled', cancelling: false, endsAt: null }, null]) {
                const h = await linked({ live });
                const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
                expect(response.status).toBe(404);
                expect(await body(response)).toMatchObject({ code: 'nothing_to_cancel' });
                expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
            }
        });

        it('refuses to guess when Stripe cannot be read', async () => {
            const h = await linked({ stripeReadFails: true });
            expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(503);
            const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'not_cancelled' });
            expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        });
    });
});

/**
 * Launch-fix item 16, decision 70(1): while the link's account is being
 * deleted, the page leaves Stripe alone (the deletion cancels the subscription)
 * and leaves the link unspent, so it still works if the deletion is abandoned
 * -- but a refund request inside the 14 days always goes to support.
 */
describe('billing-cancel: while the account is being deleted', () => {
    const linked = async (options: Parameters<typeof harness>[0] = {}) => {
        const h = harness(options);
        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        await h.flush();
        return { ...h, token: tokenFrom(h.sent[0]?.text ?? '') };
    };
    const toSupport = (h: { sent: Array<{ to: string; text: string; idempotencyKey: string }> }) =>
        h.sent.filter((mail) => mail.to === 'support@cleffy.io');

    it('shows the subscription and says the account is being deleted, without reading Stripe', async () => {
        const h = await linked();
        h.account.deletion = 'pending';
        const response = await handleCancel(post({ action: 'peek', token: h.token }), h.deps);
        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({
            email: maskEmail(EMAIL),
            plan: 'Teacher',
            status: 'active',
            periodEnd: '2026-11-20T20:00:00.000Z',
            alreadyCancelling: false,
            refundEligible: true,
            deletionPending: true,
        });
        expect(h.deps.accountDeletionPending).toHaveBeenCalledWith(USER);
        expect(h.deps.liveSubscription).not.toHaveBeenCalled();
    });

    it('still offers the refund when the deletion has already cancelled the subscription in Stripe', async () => {
        const h = await linked({ live: { status: 'canceled', cancelling: false, endsAt: null } });
        h.account.deletion = 'pending';
        const response = await handleCancel(post({ action: 'peek', token: h.token }), h.deps);
        expect(response.status).toBe(200);
        expect(await body(response)).toMatchObject({ deletionPending: true, refundEligible: true });
    });

    it('sends the refund request, touches no Stripe subscription and leaves the link unspent', async () => {
        const h = await linked();
        h.account.deletion = 'pending';
        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({
            cancelled: false,
            deletionPending: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        expect(h.deps.liveSubscription).not.toHaveBeenCalled();
        expect(h.deps.consumeToken).not.toHaveBeenCalled();
        const mails = toSupport(h);
        expect(mails).toHaveLength(1);
        expect(mails[0]?.text).toContain('sub_1');
        // The same email as any other cancel's (Codex r1 finding 1 on #73).
        expect(mails[0]?.text).not.toContain('Requested: 2026');
        expect(mails[0]?.idempotencyKey).toBe(`billing-refund-request-${await sha256Hex(h.token)}`);
        // Unspent: the link still opens.
        expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(200);
    });

    it('sends nothing to support when no refund was asked for, and still says what happened', async () => {
        const h = await linked();
        h.account.deletion = 'pending';
        const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
        expect(await body(response)).toEqual({
            cancelled: false,
            deletionPending: true,
            refundRequested: false,
            refundRequestFailed: false,
        });
        expect(toSupport(h)).toEqual([]);
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
    });

    it('tells the buyer to write in when the refund request could not be sent', async () => {
        const h = await linked();
        h.account.deletion = 'pending';
        h.deps.sendEmail = async () => ({ outcome: 'rejected', reason: 'http_500' });
        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(await body(response)).toMatchObject({
            deletionPending: true,
            refundRequested: false,
            refundRequestFailed: true,
        });
        expect(h.errors).toContain('refund_request_not_sent');
    });

    it('sends no refund request once the 14 days are over', async () => {
        const h = await linked({ firstChargeAt: NOW - 20 * DAY });
        h.account.deletion = 'pending';
        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(await body(response)).toMatchObject({ deletionPending: true, refundRequested: false });
        expect(toSupport(h)).toEqual([]);
    });

    it('deletion abandoned: the same link then cancels at Stripe as usual, and support hears once', async () => {
        const h = await linked();
        h.account.deletion = 'pending';
        await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);

        h.account.deletion = 'clear';
        const response = await handleCancel(post({ action: 'cancel', token: h.token, requestRefund: true }), h.deps);
        expect(await body(response)).toMatchObject({ cancelled: true, refundRequested: true });
        expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        // Both requests carry the link's one key, so Resend mails support once.
        const keys = new Set(toSupport(h).map((mail) => mail.idempotencyKey));
        expect(keys.size).toBe(1);
        // Now it is spent.
        expect((await handleCancel(post({ action: 'peek', token: h.token }), h.deps)).status).toBe(404);
    });

    it('refuses with a retry when the check cannot be answered: nothing spent, read, changed or sent', async () => {
        const h = await linked();
        h.account.deletion = 'unknown';
        for (const action of ['peek', 'cancel']) {
            const response = await handleCancel(post({ action, token: h.token, requestRefund: true }), h.deps);
            expect(response.status).toBe(503);
            expect(await body(response)).toMatchObject({ code: 'unavailable' });
        }
        expect(h.deps.consumeToken).not.toHaveBeenCalled();
        expect(h.deps.liveSubscription).not.toHaveBeenCalled();
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        expect(toSupport(h)).toEqual([]);
        expect(h.errors).toContain('cancel_deletion_check_failed');
    });

    it('asks before the link is spent, and a clear account cancels exactly as before', async () => {
        const h = await linked();
        const response = await handleCancel(post({ action: 'cancel', token: h.token }), h.deps);
        expect(await body(response)).toMatchObject({ cancelled: true });
        const asked = vi.mocked(h.deps.accountDeletionPending).mock.invocationCallOrder[0] ?? Infinity;
        const spent = vi.mocked(h.deps.consumeToken).mock.invocationCallOrder[0] ?? -Infinity;
        expect(asked).toBeLessThan(spent);
    });
});

/**
 * Codex r1 finding 1 on #73: the refund request is keyed by the link's hash,
 * and Resend answers a repeat of a key with the first answer only when the
 * payload is the same -- a changed one is a 409, which reads as a failed send
 * and tells a buyer whose request support already has to write in. So the
 * email is the same on every send for one link: no clock in it, and nothing
 * that depends on whether the account was being deleted when it went.
 */
describe('billing-cancel: the refund request is one email per link, whenever it is sent again', () => {
    const viaResend = async (options: Parameters<typeof harness>[0] = {}) => {
        const resend = new FakeResend();
        const h = harness({ ...options, resend });
        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        await h.flush();
        const link = resend.delivered[0];
        if (!link) {
            throw new Error('no cancel link went out');
        }
        const token = tokenFrom((JSON.parse(link.body) as { text: string }).text);
        const toSupport = () => resend.delivered.filter((mail) => mail.to.includes('support@cleffy.io'));
        return { ...h, resend, token, toSupport };
    };
    const refund = (token: string) => post({ action: 'cancel', token, requestRefund: true });

    it('FakeResend, like Resend, refuses a reused key with a different payload', async () => {
        const resend = new FakeResend();
        const send = (text: string) =>
            sendViaResend({
                apiKey: 're_test_key',
                idempotencyKey: 'billing-refund-request-same',
                email: { from: 'a@cleffy.io', to: ['support@cleffy.io'], subject: 's', text, html: text },
                fetch: resend.fetch,
            });
        expect((await send('one')).outcome).toBe('sent');
        expect((await send('one')).outcome).toBe('sent');
        expect(await send('two')).toMatchObject({ outcome: 'unknown' });
        expect(resend.delivered).toHaveLength(1);
    });

    it('a second press a minute later, while the account is being deleted, is the same email', async () => {
        const h = await viaResend({ deletion: 'pending' });
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
            refundRequested: true,
            refundRequestFailed: false,
        });
        h.later(60_000);
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
            deletionPending: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.toSupport()).toHaveLength(1);
        expect(h.errors).not.toContain('refund_request_not_sent');
    });

    it('deletion abandoned: the retry that cancels sends the same email, answered as sent', async () => {
        const h = await viaResend({ deletion: 'pending' });
        await handleCancel(refund(h.token), h.deps);
        h.later(5 * 60_000);
        h.account.deletion = 'clear';
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
            cancelled: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        expect(h.toSupport()).toHaveLength(1);
        // Every request under the link's key carried the one payload.
        const bodies = new Set(h.resend.requests.filter((r) => r.key.startsWith('billing-refund')).map((r) => r.body));
        expect(bodies.size).toBe(1);
    });

    // Codex r2 finding 2 on #73: every press reloads the account's email and
    // its subscription, which can change while the link is still good. The
    // email is the one kept for the link the first time it went, so a retry
    // after an abandoned deletion is the request support already has.
    describe('the account changed between the first send and the retry', () => {
        const refundBodies = (h: Awaited<ReturnType<typeof viaResend>>) =>
            new Set(h.resend.requests.filter((r) => r.key.startsWith('billing-refund')).map((r) => r.body));

        it('a new email address: the retry is the same email, Reply-To included, answered as sent', async () => {
            const h = await viaResend({ deletion: 'pending' });
            await handleCancel(refund(h.token), h.deps);
            h.later(5 * 60_000);
            h.account.deletion = 'clear';
            h.deps.emailOfUser = async () => 'ada.lovelace@example.org';
            expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                cancelled: true,
                refundRequested: true,
                refundRequestFailed: false,
            });
            expect(h.toSupport()).toHaveLength(1);
            expect(refundBodies(h).size).toBe(1);
            const kept = JSON.parse(h.toSupport()[0]?.body ?? '{}') as { reply_to: string; subject: string };
            expect(kept.reply_to).toBe(EMAIL);
            expect(kept.subject).toContain(EMAIL);
            expect(h.errors).not.toContain('refund_request_not_sent');
        });

        it('a new plan: the retry is the same email, answered as sent', async () => {
            const h = await viaResend({ deletion: 'pending' });
            await handleCancel(refund(h.token), h.deps);
            h.later(5 * 60_000);
            h.account.deletion = 'clear';
            h.deps.cancellableSubscription = async () => ({
                subscriptionId: 'sub_2',
                priceId: 'price_studio_annual',
                status: 'active',
                periodEnd: '2027-10-20T20:00:00.000Z',
                cancelAtPeriodEnd: false,
            });
            expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                cancelled: true,
                refundRequested: true,
                refundRequestFailed: false,
            });
            expect(h.toSupport()).toHaveLength(1);
            expect(refundBodies(h).size).toBe(1);
            expect(h.toSupport()[0]?.body).toContain('Plan: Teacher');
            expect(h.toSupport()[0]?.body).toContain('sub_1');
            expect(h.errors).not.toContain('refund_request_not_sent');
        });

        it('both, with the deletion still pending on the second press: the same email', async () => {
            const h = await viaResend({ deletion: 'pending' });
            await handleCancel(refund(h.token), h.deps);
            h.later(60_000);
            h.deps.emailOfUser = async () => 'ada.lovelace@example.org';
            h.deps.cancellableSubscription = async () => ({
                subscriptionId: 'sub_1',
                priceId: 'price_studio_annual',
                status: 'active',
                periodEnd: '2027-10-20T20:00:00.000Z',
                cancelAtPeriodEnd: false,
            });
            expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                deletionPending: true,
                refundRequested: true,
                refundRequestFailed: false,
            });
            expect(h.toSupport()).toHaveLength(1);
            expect(refundBodies(h).size).toBe(1);
        });

        it('a request that could not be kept is not sent, and the buyer is told to write in', async () => {
            const h = await viaResend({ deletion: 'pending' });
            h.deps.keepRefundRequest = async () => {
                throw new Error('connection reset');
            };
            expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                deletionPending: true,
                refundRequested: false,
                refundRequestFailed: true,
            });
            expect(h.toSupport()).toHaveLength(0);
            expect(h.errors).toContain('refund_request_keep_failed');
        });

        // Codex r3 on #73: the deletion removes the link after a press has
        // read it and before its request is kept, so keep_cancel_link_refund_request
        // answers not_found. The request read with the link is still the one
        // support has, and the one sent again under its key.
        describe('the link removed by the deletion between the read and the keep', () => {
            const removedAfterRead = async (h: Awaited<ReturnType<typeof viaResend>>) => {
                const hash = await sha256Hex(h.token);
                const pending = h.deps.accountDeletionPending;
                h.deps.accountDeletionPending = async (userId) => {
                    const answer = await pending(userId);
                    h.tokens.delete(hash);
                    return answer;
                };
                return hash;
            };

            it('a retry with a new email address, deletion still pending: the kept email, answered as sent', async () => {
                const h = await viaResend({ deletion: 'pending' });
                await handleCancel(refund(h.token), h.deps);
                h.later(60_000);
                h.deps.emailOfUser = async () => 'ada.lovelace@example.org';
                const hash = await removedAfterRead(h);
                expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                    deletionPending: true,
                    refundRequested: true,
                    refundRequestFailed: false,
                });
                expect(h.tokens.has(hash)).toBe(false);
                expect(h.toSupport()).toHaveLength(1);
                expect(refundBodies(h).size).toBe(1);
                expect(JSON.parse(h.toSupport()[0]?.body ?? '{}')).toMatchObject({ reply_to: EMAIL });
                expect(h.errors).not.toContain('refund_request_not_sent');
            });

            it('a retry with a new plan after the deletion was abandoned: the kept email, answered as sent', async () => {
                const h = await viaResend({ deletion: 'pending' });
                await handleCancel(refund(h.token), h.deps);
                h.later(5 * 60_000);
                h.account.deletion = 'clear';
                h.deps.cancellableSubscription = async () => ({
                    subscriptionId: 'sub_1',
                    priceId: 'price_studio_annual',
                    status: 'active',
                    periodEnd: '2027-10-20T20:00:00.000Z',
                    cancelAtPeriodEnd: false,
                });
                const hash = await sha256Hex(h.token);
                // A second deletion begins, and completes, while Stripe is updated.
                const cancel = h.deps.cancelAtPeriodEnd;
                h.deps.cancelAtPeriodEnd = async (subscriptionId, mode) => {
                    const updated = await cancel(subscriptionId, mode);
                    h.tokens.delete(hash);
                    return updated;
                };
                expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                    cancelled: true,
                    refundRequested: true,
                    refundRequestFailed: false,
                });
                expect(h.toSupport()).toHaveLength(1);
                expect(refundBodies(h).size).toBe(1);
                expect(h.toSupport()[0]?.body).toContain('Plan: Teacher');
            });

            it('a first press, with nothing kept yet, still mails support the request it built', async () => {
                const h = await viaResend({ deletion: 'pending' });
                await removedAfterRead(h);
                expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
                    deletionPending: true,
                    refundRequested: true,
                    refundRequestFailed: false,
                });
                expect(h.toSupport()).toHaveLength(1);
            });
        });
    });
});

/**
 * Codex r1 finding 3 on #73, decision 72(1): the deletion check before the link
 * is spent is a moment, not a lock. A deletion that begins after it can cancel
 * the subscription before the link reaches Stripe. The link is then spent and
 * Stripe says there is nothing to cancel -- which must neither drop the refund
 * request the buyer asked for, nor leave the link spent for a deletion that is
 * later abandoned.
 */
describe('billing-cancel: a deletion that begins after the check', () => {
    const viaResend = async (options: Parameters<typeof harness>[0] = {}) => {
        const resend = new FakeResend();
        const h = harness({ ...options, resend });
        await handleCancel(post({ action: 'start', email: EMAIL }), h.deps);
        await h.flush();
        const token = tokenFrom((JSON.parse(resend.delivered[0]?.body ?? '{}') as { text: string }).text);
        const toSupport = () => resend.delivered.filter((mail) => mail.to.includes('support@cleffy.io'));
        const usedAt = async () => h.tokens.get(await sha256Hex(token))?.usedAt;
        return { ...h, resend, token, toSupport, usedAt };
    };
    const refund = (token: string) => post({ action: 'cancel', token, requestRefund: true });
    const ENDED: LiveSubscription = { status: 'canceled', cancelling: false, endsAt: null };

    it('cancelled the subscription before the link reached Stripe: the refund goes, and the link is not left spent', async () => {
        const h = await viaResend();
        // Clear when asked; by Stripe's read the deletion has begun and cancelled it.
        h.deps.liveSubscription = vi.fn(async () => {
            if (vi.mocked(h.deps.liveSubscription).mock.calls.length === 1) {
                h.account.deletion = 'pending';
            }
            return ENDED;
        });
        const response = await handleCancel(refund(h.token), h.deps);
        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({
            cancelled: false,
            deletionPending: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        expect(h.toSupport()).toHaveLength(1);
        expect(await h.usedAt()).toBeNull();

        // Abandoned: the link still opens, and pressing it again finds the
        // subscription ended -- the refund request is the one support has.
        h.account.deletion = 'clear';
        h.later(60_000);
        const again = await handleCancel(refund(h.token), h.deps);
        expect(again.status).toBe(404);
        expect(await body(again)).toMatchObject({
            code: 'nothing_to_cancel',
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.toSupport()).toHaveLength(1);
    });

    it('began but has not cancelled it yet: Stripe is left alone, the refund goes, the link stays good', async () => {
        const h = await viaResend();
        const read = h.deps.liveSubscription;
        h.deps.liveSubscription = vi.fn(async (id: string, mode: StripeMode) => {
            h.account.deletion = 'pending';
            return read(id, mode);
        });
        expect(await body(await handleCancel(refund(h.token), h.deps))).toEqual({
            cancelled: false,
            deletionPending: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
        expect(await h.usedAt()).toBeNull();

        // Abandoned: the same link cancels at Stripe as usual, and support still hears once.
        h.account.deletion = 'clear';
        h.deps.liveSubscription = read;
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
            cancelled: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.deps.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1', 'live');
        expect(h.toSupport()).toHaveLength(1);
        expect(await h.usedAt()).not.toBeNull();
    });

    it('began between the re-check and the update, which Stripe refuses: the refund goes, the link stays good', async () => {
        const h = await viaResend();
        h.deps.cancelAtPeriodEnd = vi.fn(async () => {
            h.account.deletion = 'pending';
            throw new Error('This subscription has been canceled');
        });
        expect(await body(await handleCancel(refund(h.token), h.deps))).toEqual({
            cancelled: false,
            deletionPending: true,
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(await h.usedAt()).toBeNull();
        expect(h.errors).toContain('cancel_stripe_failed');
    });

    it('a subscription Stripe had already ended, with no deletion: still the refund request, and nothing to cancel', async () => {
        const h = await viaResend({ live: ENDED });
        const response = await handleCancel(refund(h.token), h.deps);
        expect(response.status).toBe(404);
        expect(await body(response)).toMatchObject({
            code: 'nothing_to_cancel',
            refundRequested: true,
            refundRequestFailed: false,
        });
        expect(h.toSupport()).toHaveLength(1);
        expect(h.toSupport()[0]?.body).toContain('sub_1');
        // No deletion to wait for: the link is spent, as for any other press.
        expect(await h.usedAt()).not.toBeNull();
        expect(h.deps.cancelAtPeriodEnd).not.toHaveBeenCalled();
    });

    it('asks again after the Stripe read and before the update', async () => {
        const h = await viaResend();
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({ cancelled: true });
        const order = (fn: unknown) => vi.mocked(fn as () => void).mock.invocationCallOrder[0] ?? NaN;
        expect(order(h.deps.consumeToken)).toBeLessThan(order(h.deps.liveSubscription));
        expect(order(h.deps.liveSubscription)).toBeLessThan(order(h.deps.releaseTokenIfDeletionPending));
        expect(order(h.deps.releaseTokenIfDeletionPending)).toBeLessThan(order(h.deps.cancelAtPeriodEnd));
    });

    it('a re-check that cannot be answered goes on as before: the cancel the check before the spend allowed', async () => {
        const h = await viaResend();
        h.account.releaseFails = true;
        expect(await body(await handleCancel(refund(h.token), h.deps))).toMatchObject({
            cancelled: true,
            refundRequested: true,
        });
        expect(h.errors).toContain('cancel_token_release_failed');
    });
});

describe('billing-cancel/index.ts is wiring only', () => {
    const source = readFileSync(resolve(process.cwd(), 'supabase/functions/billing-cancel/index.ts'), 'utf8');
    const config = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8');

    it('runs the flow this file tests', () => {
        expect(source).toMatch(/Deno\.serve\(\(req\) =>\s*\n\s*handleCancel\(req, \{/);
    });

    it('asks account_deletion_pending() for the link’s account, and a failed check is `unknown` (item 16)', () => {
        const port = source.slice(source.indexOf('accountDeletionPending: async (userId) =>'));
        expect(port.slice(0, 500)).toContain('await accountDeletionPending(admin(), userId)');
        expect(port.slice(0, 500)).toMatch(/if \(!pending\.ok\) \{[\s\S]{0,200}?return 'unknown';/);
        expect(port.slice(0, 500)).toContain("return pending.pending ? 'pending' : 'clear';");
    });

    it('binds the post-spend re-check to release_cancel_link_token_for_deletion (decision 72(1))', () => {
        expect(source).toContain('releaseTokenIfDeletionPending,');
        const store = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingCancelStore.ts'), 'utf8');
        expect(store).toContain("admin().rpc('release_cancel_link_token_for_deletion', { p_hash: hash })");
    });

    it('binds the kept refund request to keep_cancel_link_refund_request (Codex r2 finding 2 on #73)', () => {
        expect(source).toContain('keepRefundRequest,');
        const store = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingCancelStore.ts'), 'utf8');
        expect(store).toContain("admin().rpc('keep_cancel_link_refund_request', {");
    });

    it('reads the kept refund request with the link, through the same clock-checked read (Codex r3 on #73)', () => {
        expect(source).toContain('refund_request: kept');
        expect(source).toContain('return { userId, mode, refundRequest };');
        const migration = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261022160000_cancel_link_release_for_deletion.sql'),
            'utf8',
        );
        expect(migration).toMatch(
            /function public\.read_cancel_link_token[\s\S]*?'refund_request', t\.refund_request[\s\S]*?t\.used_at is null\s+and t\.expires_at > pg_catalog\.clock_timestamp\(\)/,
        );
    });

    it('cancels at the period end, as the Customer Portal does', () => {
        expect(source).toContain('cancel_at_period_end: true');
        expect(source).not.toMatch(/subscriptions\.cancel\(/);
    });

    it('writes every address down and sends after the answer, through the billing mail outbox', () => {
        expect(source).toContain("enqueueBillingMail('cancel_link', null, mode");
        expect(source).toContain('sendQueued: drainInBackground');
        // Nothing that looks an address up or sends a link runs in the request.
        expect(source).not.toContain('userForEmail');
        expect(source).not.toContain('mailLimit(');
        const worker = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingMailWorker.ts'), 'utf8');
        expect(worker).toMatch(/case 'cancel_link':\s*\n\s*return deliverCancelLink\(/);
    });

    it('saves a link only through save_cancel_link_token, with the expiry the database fixed (Codex round 4 on #62)', () => {
        const store = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingCancelStore.ts'), 'utf8');
        expect(store).toContain("rpc('save_cancel_link_token_v2', {");
        // The upsert that refreshed the expiry on every retry is gone, and so is
        // the per-account cleanup that deleted a spent token while its row
        // could still retry: the store no longer writes the token table at all.
        expect(store).not.toContain('.upsert(');
        expect(store).not.toContain("from('billing_cancel_tokens')");
        const worker = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingMailWorker.ts'), 'utf8');
        expect(worker).toContain('linkExpiresAt: row.linkExpiresAt');
        expect(worker).toContain('linkExpiresAt: record.link_expires_at');
        // The hour the database counts from created_at is the hour this module knows.
        const migration = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261020160300_cancel_link_token_lifetime.sql'),
            'utf8',
        );
        expect(CANCEL_LINK_TTL_MS).toBe(60 * 60_000);
        expect(migration).toContain("then new.created_at + interval '1 hour'");
    });

    it("sends only on the database's count of the time left, with the margin it refuses below (Codex round 5 on #62)", () => {
        const migration = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261020160500_cancel_link_save_replayable.sql'),
            'utf8',
        );
        expect(CANCEL_LINK_SEND_MARGIN_S).toBe(120);
        expect(migration).toContain("v_expires - clock_timestamp() < interval '120 seconds'");
        // ... counted again as the save's last step, after its INSERT (Codex round 6 on #62).
        const final = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261020160600_cancel_link_serialized_history.sql'),
            'utf8',
        );
        expect(final).toMatch(
            /on conflict \(token_hash\) do nothing;\s+v_inserted := found;[\s\S]*?v_remaining := v_expires - clock_timestamp\(\);[\s\S]*?v_remaining < interval '120 seconds'/,
        );
        const flow = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/cancelFlow.ts'), 'utf8');
        expect(flow).toContain('saved.remainingSeconds < CANCEL_LINK_SEND_MARGIN_S');
    });

    it('decides no expiry on the edge clock, anywhere in the flow (Codex round 6 on #62, decision 34)', () => {
        const flow = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/cancelFlow.ts'), 'utf8');
        const code = flow.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
        // No comparison with the edge clock, either way round, and no clock of
        // its own: the send goes on the database's seconds left, and a link's
        // expiry is read_cancel_link_token's answer.
        expect(code).not.toMatch(/[<>]=?\s*deps\.now\(\)/);
        expect(code).not.toMatch(/deps\.now\(\)\s*[<>]=?/);
        expect(code).not.toMatch(/Date\.now\(\)/);
        expect(code).not.toMatch(/expiresAt\b/);
        // deliverCancelLink is given no clock at all.
        const deliver = code.slice(code.indexOf('export const deliverCancelLink'), code.indexOf('const liveToken'));
        expect(deliver).not.toMatch(/\bnow\b/);
        const linkDepsType = code.slice(
            code.indexOf('export interface CancelLinkDeps'),
            code.indexOf('export interface CancelDeps'),
        );
        expect(linkDepsType).not.toMatch(/\bnow\s*:/);
        // The token is read through the database's own expiry check.
        expect(source).toContain("rpc('read_cancel_link_token', { p_hash: hash })");
        expect(source).not.toContain('expires_at');
        const migration = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261020160600_cancel_link_serialized_history.sql'),
            'utf8',
        );
        expect(migration).toMatch(
            /function public\.read_cancel_link_token[\s\S]*?t\.used_at is null\s+and t\.expires_at > pg_catalog\.clock_timestamp\(\)/,
        );
    });

    it('spends a link only through consume_cancel_link_token, gated on the database clock (Codex round 7 on #62)', () => {
        const store = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/billingCancelStore.ts'), 'utf8');
        expect(store).toContain("rpc('consume_cancel_link_token', { p_hash: hash })");
        expect(source).toContain('consumeToken,');
        expect(source).not.toContain('used_at');
        expect(source).not.toContain("from('billing_cancel_tokens')");
        const migration = readFileSync(
            resolve(process.cwd(), 'supabase/migrations/20261020160700_cancel_link_consume_db_clock.sql'),
            'utf8',
        );
        expect(migration).toMatch(
            /perform public\.billing_cancel_link_lock \(v_outbox, p_hash\);[\s\S]*?update public\.billing_cancel_tokens t\s+set used_at = pg_catalog\.clock_timestamp\(\)\s+where t\.token_hash = p_hash\s+and t\.used_at is null\s+and t\.expires_at > pg_catalog\.clock_timestamp\(\)/,
        );
        // The flow: the spend comes before the first Stripe call.
        const flow = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/cancelFlow.ts'), 'utf8');
        const confirm = flow.slice(flow.indexOf('const confirmCancel'), flow.indexOf('export const handleCancel'));
        expect(confirm.indexOf('deps.consumeToken(')).toBeGreaterThan(0);
        expect(confirm.indexOf('deps.consumeToken(')).toBeLessThan(confirm.indexOf('liveCopy(deps'));
        expect(confirm.indexOf('deps.consumeToken(')).toBeLessThan(confirm.indexOf('deps.cancelAtPeriodEnd('));
        expect(confirm.indexOf('deps.consumeToken(')).toBeLessThan(confirm.indexOf('deps.sendEmail('));
    });

    it("reads the subscription back from Stripe rather than trusting the mirror's copy", () => {
        expect(source).toContain('subscriptions.retrieve(subscriptionId)');
    });

    it('reads the first charge from paid Stripe invoices rather than subscriptions.created_at', () => {
        expect(source).toContain('firstChargeAt:');
        expect(source).toContain('firstChargeAtOf(');
        expect(source).toContain("stripe.invoices.list({ subscription, status: 'paid', limit: 100 })");
        expect(source).not.toContain('firstPurchaseAt');
        expect(source).not.toContain(".select('created_at')");
    });

    it('is reachable without signing in', () => {
        expect(config).toMatch(/\[functions\.billing-cancel\]\s*\nverify_jwt = false/);
    });
});

describe("reading Stripe's subscription for the cancel page (stripeEvents.ts liveSubscriptionOf)", () => {
    const PERIOD_END = Date.parse('2026-11-20T20:00:00.000Z') / 1000;
    const stripeSub = (fields: { cancel_at_period_end?: boolean; cancel_at?: number | null }) =>
        liveSubscriptionOf({
            id: 'sub_1',
            status: 'active',
            items: { data: [{ price: { id: 'price_teacher_monthly' }, current_period_end: PERIOD_END }] },
            ...fields,
        });

    it('counts a cancel_at later than the period end as not cancelling yet', () => {
        expect(stripeSub({ cancel_at: PERIOD_END + 90 * 86_400 })).toEqual({
            status: 'active',
            cancelling: false,
            endsAt: '2026-11-20T20:00:00.000Z',
        });
    });

    it('counts a cancel_at at or before the period end as the last period, ending then', () => {
        expect(stripeSub({ cancel_at: PERIOD_END })).toMatchObject({
            cancelling: true,
            endsAt: '2026-11-20T20:00:00.000Z',
        });
        expect(stripeSub({ cancel_at: PERIOD_END - 86_400 })).toMatchObject({
            cancelling: true,
            endsAt: '2026-11-19T20:00:00.000Z',
        });
    });

    it('counts cancel_at_period_end as cancelling, and nothing at all as renewing', () => {
        expect(stripeSub({ cancel_at_period_end: true })).toMatchObject({ cancelling: true });
        expect(stripeSub({})).toMatchObject({ cancelling: false, endsAt: '2026-11-20T20:00:00.000Z' });
    });

    it('is what billing-cancel reads Stripe with', () => {
        const fn = readFileSync(resolve(process.cwd(), 'supabase/functions/billing-cancel/index.ts'), 'utf8');
        expect(fn).toContain('liveSubscriptionOf(sub)');
        expect(fn).not.toMatch(/cancelAt !== null/);
    });
});

describe('firstChargeAtOf', () => {
    const T0 = Math.floor(Date.parse('2026-10-01T12:00:00Z') / 1000);
    const DAY_S = 24 * 60 * 60;

    it('returns null for a trial $0 invoice paid at trial start', () => {
        expect(
            firstChargeAtOf([{ status: 'paid', amount_paid: 0, created: T0, status_transitions: { paid_at: T0 } }]),
        ).toBeNull();
    });

    it('ignores a $0 coupon invoice and picks the first non-zero paid charge', () => {
        expect(
            firstChargeAtOf([{ status: 'paid', amount_paid: 0, created: T0, status_transitions: { paid_at: T0 } }]),
        ).toBeNull();
        expect(
            firstChargeAtOf([
                { status: 'paid', amount_paid: 0, created: T0, status_transitions: { paid_at: T0 } },
                {
                    status: 'paid',
                    amount_paid: 1900,
                    created: T0 + 30 * DAY_S,
                    status_transitions: { paid_at: T0 + 30 * DAY_S + 15 },
                },
            ]),
        ).toBe((T0 + 30 * DAY_S + 15) * 1000);
    });

    it('ignores draft, open, uncollectible, and void invoices', () => {
        expect(
            firstChargeAtOf([
                { status: 'draft', amount_paid: 1900, created: T0, status_transitions: { paid_at: T0 } },
                { status: 'open', amount_paid: 1900, created: T0, status_transitions: { paid_at: null } },
                { status: 'uncollectible', amount_paid: 1900, created: T0, status_transitions: { paid_at: T0 } },
                { status: 'void', amount_paid: 1900, created: T0, status_transitions: { paid_at: T0 } },
                { status: 'paid', amount_paid: 1900, created: T0, status_transitions: { paid_at: null } },
            ]),
        ).toBeNull();
    });

    it('returns the earliest paid_at across multiple paid non-zero invoices', () => {
        expect(
            firstChargeAtOf([
                {
                    status: 'paid',
                    amount_paid: 1900,
                    created: T0 + 44 * DAY_S,
                    status_transitions: { paid_at: T0 + 44 * DAY_S + 60 },
                },
                {
                    status: 'paid',
                    amount_paid: 1900,
                    created: T0 + 14 * DAY_S,
                    status_transitions: { paid_at: T0 + 14 * DAY_S + 30 },
                },
            ]),
        ).toBe((T0 + 14 * DAY_S + 30) * 1000);
    });

    it('uses status_transitions.paid_at rather than invoice created time', () => {
        const created = T0 + 14 * DAY_S;
        const paidAt = T0 + 17 * DAY_S;
        expect(
            firstChargeAtOf([{ status: 'paid', amount_paid: 1900, created, status_transitions: { paid_at: paidAt } }]),
        ).toBe(paidAt * 1000);
    });

    it('matches a no-trial buyer whose first invoice is paid seconds after subscription start', () => {
        const paidAt = T0 + 2;
        const result = firstChargeAtOf([
            { status: 'paid', amount_paid: 1900, created: T0, status_transitions: { paid_at: paidAt } },
        ]);
        expect(result).toBe(paidAt * 1000);
        expect(billingTerms.withinRefundWindow(result, result! + 14 * DAY)).toBe(true);
        expect(billingTerms.withinRefundWindow(result, result! + 14 * DAY + 1)).toBe(false);
    });
});

describe('billing-cancel body cap', () => {
    it('answers 413 to a chunked body past the control cap', async () => {
        expect(BODY_MAX_BYTES).toBe(CONTROL_BODY_MAX_BYTES);
        const h = harness();
        const response = await handleCancel(
            chunkedJson({ action: 'start', email: 'ada@example.com' }, BODY_MAX_BYTES + 1),
            h.deps,
        );
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual(PAYLOAD_TOO_LARGE);
        expect(h.sent).toHaveLength(0);
    });
});
