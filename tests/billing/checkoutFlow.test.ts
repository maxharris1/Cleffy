import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    CONFIRMATION_BUDGET_KEYS,
    deliverTrialReminder,
    deliverTrialStarted,
    drainBillingMail,
    purchaseMailsFor,
    type Delivery,
    type OutboxDeps,
    type OutboxRow,
    type TrialReminderDeps,
    type TrialSubscriptionSnapshot,
} from '../../supabase/functions/_shared/billingOutbox';
import * as billingTerms from '../../supabase/functions/_shared/billingTerms';
import { LEGAL_VERSIONS } from '../../supabase/functions/_shared/legalVersions';
import { mailLimit } from '../../supabase/functions/_shared/mailBudget';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';
import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';
import { FakeResend } from './fakeResend';
import {
    BODY_MAX_BYTES,
    CHECKOUT_ATTEMPT_STALE_AFTER,
    CHECKOUT_ATTEMPT_STALE_AFTER_MS,
    CHECKOUT_DELETION_CHECK_UNAVAILABLE,
    CHECKOUT_DELETION_PENDING,
    checkoutIdempotencyKey,
    CONSENT_OUTDATED,
    EDGE_FUNCTION_WALL_CLOCK_MS,
    handleCheckout,
    purchaseKey,
    SUBSCRIPTION_HISTORY_MAX_PAGES,
    TRIAL_UNAVAILABLE,
    type CheckoutDeps,
    type CheckoutSessionParams,
    type ConsentRecord,
    type StagedAttempt,
    type SubscriptionPageLookup,
} from '../../supabase/functions/_shared/checkoutFlow';
import {
    EDGE_FUNCTION_WALL_CLOCK_MS as WEBHOOK_WALL_CLOCK_MS,
    holdsRunningSubscription,
    purchaseNoticeFrom,
} from '../../supabase/functions/_shared/stripeEvents';
import { readCappedJson } from '../../supabase/functions/_shared/readCappedJson';
import { chunkedJson } from '../security/chunkedBody';
import { CONTROL_BODY_MAX_BYTES, PAYLOAD_TOO_LARGE } from '../../supabase/functions/_shared/readCappedJson';

/**
 * The checkout flow, run for real against a fake Stripe that models open
 * Checkout Sessions, paid ones whose webhook has not landed, and a fake
 * `checkout_attempts` table that models the (user, mode) lock the way
 * begin_checkout_attempt does.
 *
 * The point of it (QA round 4, D1): opening TWO Checkout Sessions used to be
 * allowed, because the only guard read the `subscriptions` mirror — which the
 * webhook writes when a session is PAID, not when one is opened. Both sessions
 * stayed payable for 24 hours, and paying both (two tabs, a double-click, the
 * back button) produced two `active` subscriptions billing the same period
 * twice, with nothing in the app to show it. Reproduced live in Stripe test
 * mode against customer cus_VQjG7mYC8wK6M6.
 *
 * So what is asserted here is Max's acceptance test in those words: two
 * concurrent sessions, only one of which can be paid — and concurrent here
 * means genuinely overlapping, one request suspended INSIDE the flow while the
 * other runs from end to end. The first round of fixes passed a sequential
 * version of this test and still allowed the double charge: two requests that
 * disagree about the price, or that straddle the old ten-minute key bucket,
 * computed different idempotency keys, so Stripe made them a session each and
 * neither expire saw the other's.
 */

const USER = '0b5e0000-0000-4000-8000-000000000001';
const NOW = 1_760_000_000_000;
const PRICE = 'price_teacher_annual_live';
const ACADEMY_PRICE = 'price_academy_annual_live';

const SLOT_PRICES: Record<billingTerms.PlanSlot, { request: string; live: string }> = {
    personalMonthly: { request: 'price_personal_monthly', live: 'price_personal_monthly_live' },
    personalAnnual: { request: 'price_personal_annual', live: 'price_personal_annual_live' },
    teacherMonthly: { request: 'price_teacher_monthly', live: 'price_teacher_monthly_live' },
    teacherAnnual: { request: 'price_teacher_annual', live: PRICE },
    academyMonthly: { request: 'price_academy_monthly', live: 'price_academy_monthly_live' },
    academyAnnual: { request: 'price_academy_annual', live: ACADEMY_PRICE },
    foundingAnnual: { request: 'price_founding_annual', live: 'price_founding_annual_live' },
};

const REQUEST_TO_LIVE = new Map(Object.values(SLOT_PRICES).map((entry) => [entry.request, entry.live]));
const LIVE_TO_SLOT = new Map(
    (Object.entries(SLOT_PRICES) as Array<[billingTerms.PlanSlot, { live: string }]>).map(([slot, entry]) => [
        entry.live,
        slot,
    ]),
);

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What the lock and the idempotency key match on: the price AND the currency the consent named. */
const PRICE_KEY = purchaseKey(PRICE, 'usd');
const ACADEMY_KEY = purchaseKey(ACADEMY_PRICE, 'usd');

/** The consent the pricing dialog sends with a checkout, for a buyer in `country`. */
const consentFor = (slot: billingTerms.PlanSlot, country = 'US') => ({
    accepted: true,
    country,
    text: billingTerms.autoRenewalConsentText(
        billingTerms.purchaseTermsFor(slot, billingTerms.currencyForCountry(country)),
    ),
});

const post = (
    body: unknown = { priceId: 'price_teacher_annual', consent: consentFor('teacherAnnual') },
    method = 'POST',
) =>
    new Request('https://edge.test/functions/v1/stripe-checkout', {
        method,
        headers: { 'Content-Type': 'application/json', Origin: 'https://cleffy.io', Authorization: 'Bearer jwt' },
        body: method === 'POST' ? JSON.stringify(body) : undefined,
    });

/** A request for Academy rather than Teacher: the other half of a two-tab race. */
const postAcademy = () => post({ priceId: 'price_academy_annual', consent: consentFor('academyAnnual') });

interface FakeSession {
    id: string;
    customer: string;
    status: 'open' | 'complete' | 'expired';
    url: string | null;
    subscriptionId: string | null;
    metadata: Record<string, string>;
}

/**
 * A place to suspend one request while another runs: `arrived` resolves when the
 * flow reaches the step, and it does not continue until `release` is called.
 * That is what makes the overlap in these tests real rather than sequential.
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

type Latch = ReturnType<typeof latch>;

/**
 * Stripe, reduced to what this flow turns on: a Checkout Session stays `open`
 * (and payable) until something expires it; a paid one becomes `complete` and
 * carries the subscription it created; a repeated idempotency key replays the
 * first response verbatim; and a customer's subscriptions can be listed.
 */
class FakeStripe {
    sessions: FakeSession[] = [];
    customers: string[] = [];
    /**
     * Stripe's idempotency memory: key -> the response it answered with,
     * FAILURES INCLUDED. Stripe saves the first answer a key got whether it
     * succeeded or not and replays it for 24 hours, which is the half of the
     * idempotency layer this fake used not to model -- and the half that locked
     * a buyer out of a plan when a create came back 500 (Codex round 2 of #56).
     */
    replays = new Map<string, { id: string; url: string } | { error: string }>();
    /**
     * The parameters each key was FIRST sent with. Stripe compares a replayed
     * key's parameters with these and refuses any difference with an
     * idempotency error rather than replaying (Codex finding 1 on #62: a stub
     * that replayed whatever it was sent is how a replay carrying a fresh
     * consent id passed here and would have failed in Stripe).
     */
    keyParams = new Map<string, string>();
    /** Replays Stripe refused for differing parameters. */
    idempotencyErrors: string[] = [];
    /** The customer's subscriptions, as Stripe holds them. */
    subscriptions = new Map<string, string>();
    expireFails = false;
    listFails = false;
    /** Pages after this many fail, as a later Stripe list call that errors. */
    pageFailsAfter: number | null = null;
    repeatCursor = false;
    endless = false;
    /** [customer, mode, starting_after] per list call. */
    pageCalls: Array<[string, string, string | undefined]> = [];
    sessionReadFails = false;
    /** Stripe's answer to the next create: set it to the message it fails with. */
    createFails: string | null = null;
    keysUsed: string[] = [];

    listPage = (customerId: string, mode: string, startingAfter?: string): SubscriptionPageLookup => {
        this.pageCalls.push([customerId, mode, startingAfter]);
        const page = this.pageCalls.length;
        if (this.listFails || (this.pageFailsAfter !== null && page > this.pageFailsAfter)) {
            return { ok: false, error: new Error('Stripe is down') };
        }
        if (this.endless) {
            if (page > SUBSCRIPTION_HISTORY_MAX_PAGES) {
                throw new Error(`page ${page} requested past the history bound`);
            }
            return { ok: true, statuses: ['incomplete_expired'], lastId: `sub_endless_${page}`, hasMore: true };
        }
        if (this.repeatCursor && startingAfter) {
            return { ok: true, statuses: ['incomplete_expired'], lastId: startingAfter, hasMore: true };
        }
        const entries = [...this.subscriptions];
        const start = startingAfter ? entries.findIndex(([id]) => id === startingAfter) + 1 : 0;
        const slice = entries.slice(start, start + 100);
        return {
            ok: true,
            statuses: slice.map(([, status]) => status),
            lastId: slice.at(-1)?.[0] ?? null,
            hasMore: start + 100 < entries.length,
        };
    };

    openSessions = (): FakeSession[] => this.sessions.filter((session) => session.status === 'open');

    createCustomer = (): string => {
        const id = `cus_${this.customers.length + 1}`;
        this.customers.push(id);
        return id;
    };

    expireOpenSessions = (customerId: string): number => {
        if (this.expireFails) {
            throw new Error('Stripe could not be reached');
        }
        let expired = 0;
        for (const session of this.sessions) {
            if (session.customer !== customerId || session.status !== 'open') {
                continue;
            }
            session.status = 'expired';
            session.url = null;
            expired += 1;
        }
        return expired;
    };

    /** Expires one session by id, as Stripe does for a session that is still open. */
    expireSession = (sessionId: string): void => {
        if (this.expireFails) {
            throw new Error('Stripe could not be reached');
        }
        const session = this.sessions.find((candidate) => candidate.id === sessionId);
        if (session?.status === 'open') {
            session.status = 'expired';
            session.url = null;
        }
    };

    createSession = (
        params: CheckoutSessionParams,
        options: { idempotencyKey: string },
    ): { id: string; url: string } => {
        this.keysUsed.push(options.idempotencyKey);
        const sent = JSON.stringify(params);
        const first = this.keyParams.get(options.idempotencyKey);
        if (first !== undefined && first !== sent) {
            this.idempotencyErrors.push(options.idempotencyKey);
            throw new Error(
                'Keys for idempotent requests can only be used with the same parameters they were first used with.',
            );
        }
        this.keyParams.set(options.idempotencyKey, sent);
        const replay = this.replays.get(options.idempotencyKey);
        if (replay) {
            if ('error' in replay) {
                throw new Error(replay.error);
            }
            return replay;
        }
        if (this.createFails) {
            // Saved against the key, exactly like a success: this is what a
            // replay of a failed create gets back for the next 24 hours.
            this.replays.set(options.idempotencyKey, { error: this.createFails });
            throw new Error(this.createFails);
        }
        const id = `cs_${this.sessions.length + 1}`;
        this.sessions.push({
            id,
            customer: params.customer,
            status: 'open',
            url: `https://checkout.stripe.com/${id}`,
            subscriptionId: null,
            metadata: params.metadata,
        });
        const response = { id, url: `https://checkout.stripe.com/${id}` };
        this.replays.set(options.idempotencyKey, response);
        return response;
    };

    /** The buyer pays: Stripe closes the session and creates the subscription. */
    pay = (sessionId: string, status = 'active'): string => {
        const session = this.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) {
            throw new Error(`no session ${sessionId}`);
        }
        const subscriptionId = `sub_${this.subscriptions.size + 1}`;
        session.status = 'complete';
        session.url = null;
        session.subscriptionId = subscriptionId;
        this.subscriptions.set(subscriptionId, status);
        return subscriptionId;
    };
}

/**
 * How long begin_checkout_attempt lets a lease sit. Derived from the interval
 * the function actually passes Postgres, and cross-checked against the
 * milliseconds constant beside it, so the fake cannot model a lease the flow no
 * longer asks for.
 */
const LEASE_MS = 60_000 * Number(CHECKOUT_ATTEMPT_STALE_AFTER.split(' ')[0]);

/**
 * `checkout_attempts` and begin/finish/release_checkout_attempt, modelled: one
 * holder at a time per (user, mode), a lease that can be taken over once stale,
 * and a memory of the session the last attempt opened.
 */
class FakeAttempts {
    holder: string | null = null;
    claimedAt = 0;
    attemptId: string | null = null;
    priceId: string | null = null;
    sessionId: string | null = null;
    consentId: string | null = null;
    paramsHash: string | null = null;
    /** Attempts begun, holders issued in order — for assertions about the lock. */
    holders: string[] = [];
    beginFails = false;
    /** The service clock, so a lease can be left to go stale without waiting. */
    clock = 0;

    begin = (): {
        holder: string;
        attemptId: string | null;
        priceId: string | null;
        sessionId: string | null;
        consentId: string | null;
        paramsHash: string | null;
    } | null => {
        if (this.holder !== null && this.clock - this.claimedAt < LEASE_MS) {
            return null;
        }
        this.holder = `holder-${this.holders.length + 1}`;
        this.claimedAt = this.clock;
        this.holders.push(this.holder);
        return {
            holder: this.holder,
            attemptId: this.attemptId,
            priceId: this.priceId,
            sessionId: this.sessionId,
            consentId: this.consentId,
            paramsHash: this.paramsHash,
        };
    };

    /**
     * stage_checkout_attempt: the idempotency key persisted under the CURRENT
     * lease, keeping the lock. Scoped to the holder like finish and release, so
     * an attempt whose lease has been taken over cannot stage -- which is what
     * stops it reaching the Stripe create at all.
     */
    stage = (holder: string, attempt: StagedAttempt): boolean => {
        if (this.holder !== holder) {
            return false;
        }
        this.attemptId = attempt.attemptId;
        this.priceId = attempt.priceId;
        this.sessionId = null;
        this.consentId = attempt.consentId;
        this.paramsHash = attempt.paramsHash;
        return true;
    };

    finish = (
        holder: string,
        attempt: { attemptId: string | null; priceId: string | null; sessionId: string | null },
    ): boolean => {
        if (this.holder !== holder) {
            return false;
        }
        this.holder = null;
        this.attemptId = attempt.attemptId;
        this.priceId = attempt.priceId;
        this.sessionId = attempt.sessionId;
        // finish_checkout_attempt clears the replay inputs with the key.
        this.consentId = null;
        this.paramsHash = null;
        return true;
    };

    /**
     * finish_checkout_attempt with nothing to remember, which is how the flow
     * discards a staged key: the lock goes back and the row keeps no attempt for
     * a later request to replay.
     */
    discard = (holder: string): boolean => this.finish(holder, { attemptId: null, priceId: null, sessionId: null });

    release = (holder: string): boolean => {
        if (this.holder !== holder) {
            return false;
        }
        this.holder = null;
        return true;
    };
}

const harness = (
    options: {
        running?: Array<{ status: string; current_period_end: string | null }>;
        runningFails?: boolean;
        customerFails?: boolean;
        customerId?: string | null;
        caller?: Response;
        rateLimited?: boolean;
        now?: () => number;
        /** Suspends the flow just before it creates a session in Stripe. */
        pauseBeforeCreate?: Latch;
        /**
         * Suspends the FIRST request to reach the staging of its idempotency
         * key, and only that one, so a second request can run past it from end
         * to end -- which is what a lease takeover mid-attempt looks like.
         */
        pauseBeforeStage?: Latch;
        /** checkout_consents cannot be written. */
        consentFails?: boolean;
        trialEligible?: boolean;
        trialEligibleFails?: boolean;
        /** The caller's live free-access grant end; absent means no grant. */
        grantEndsAtMs?: number | null;
        grantFails?: boolean;
    } = {},
) => {
    const stripe = new FakeStripe();
    const attempts = new FakeAttempts();
    const params: CheckoutSessionParams[] = [];
    const calls: string[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    let attemptIds = 0;
    let paused = false;
    let pausedCreate = false;
    let customerId = options.customerId ?? null;
    const consents: Array<ConsentRecord & { id: string; sessionId: string | null }> = [];
    const deps: CheckoutDeps = {
        json,
        readJson: readCappedJson,
        options: () => new Response(null, { status: 204 }),
        clientKey: () => '203.0.113.9',
        checkRateLimit: vi.fn(async () => {
            calls.push('rate');
            return options.rateLimited ? { ok: false as const, retryAfterSec: 30 } : { ok: true as const };
        }),
        authenticate: vi.fn(async () => {
            calls.push('auth');
            return options.caller ?? { userId: USER, email: async () => 'ada@example.com' };
        }),
        modeForRequest: (req) => (req.headers.get('Origin') === 'https://cleffy.io' ? 'live' : null),
        resolvePrice: (priceId, mode) => (mode === 'live' ? (REQUEST_TO_LIVE.get(priceId) ?? null) : null),
        slotForPrice: (priceId) => LIVE_TO_SLOT.get(priceId) ?? null,
        terms: billingTerms,
        legalVersions: LEGAL_VERSIONS,
        recordConsent: vi.fn(async (record: ConsentRecord) => {
            if (options.consentFails) {
                throw new Error('connection reset');
            }
            const id = `consent-${consents.length + 1}`;
            consents.push({ ...record, id, sessionId: null });
            return id;
        }),
        linkConsent: vi.fn(async (consentId: string, sessionId: string) => {
            const row = consents.find((candidate) => candidate.id === consentId);
            if (row) {
                row.sessionId = sessionId;
            }
        }),
        appOrigin: () => 'https://cleffy.io',
        billingConfigured: () => true,
        runningSubscriptions: vi.fn(async () => {
            calls.push('running');
            return options.runningFails
                ? { ok: false as const, error: new Error('connection reset') }
                : { ok: true as const, rows: options.running ?? [] };
        }),
        beginAttempt: vi.fn(async () => {
            calls.push('begin-attempt');
            if (attempts.beginFails) {
                return { ok: false as const, reason: 'error' as const, error: new Error('connection reset') };
            }
            const taken = attempts.begin();
            return taken
                ? {
                      ok: true as const,
                      holder: taken.holder,
                      stored: {
                          attemptId: taken.attemptId,
                          priceId: taken.priceId,
                          sessionId: taken.sessionId,
                          consentId: taken.consentId,
                          paramsHash: taken.paramsHash,
                      },
                  }
                : { ok: false as const, reason: 'in_flight' as const };
        }),
        stageAttempt: vi.fn(async (_userId, _mode, holder: string, attempt) => {
            calls.push('stage-attempt');
            if (options.pauseBeforeStage && !paused) {
                paused = true;
                options.pauseBeforeStage.arrive();
                await options.pauseBeforeStage.released;
            }
            return attempts.stage(holder, attempt);
        }),
        finishAttempt: vi.fn(async (_userId, _mode, holder: string, attempt) => {
            calls.push('finish-attempt');
            return attempts.finish(holder, attempt);
        }),
        discardAttempt: vi.fn(async (_userId, _mode, holder: string) => {
            calls.push('discard-attempt');
            attempts.discard(holder);
        }),
        releaseAttempt: vi.fn(async (_userId, _mode, holder: string) => {
            calls.push('release-attempt');
            attempts.release(holder);
        }),
        newAttemptId: () => `attempt-${++attemptIds}`,
        findCustomer: vi.fn(async () => {
            calls.push('find-customer');
            return options.customerFails
                ? { ok: false as const, error: new Error('connection reset') }
                : { ok: true as const, customerId };
        }),
        createCustomer: vi.fn(async () => {
            calls.push('create-customer');
            customerId = stripe.createCustomer();
            return customerId;
        }),
        stripeSubscriptionStatuses: vi.fn(async (customer: string, mode: string, startingAfter?: string) => {
            calls.push('stripe-subscriptions');
            return stripe.listPage(customer, mode, startingAfter);
        }),
        trialEligible: vi.fn(async () => {
            calls.push('trial-eligible');
            return options.trialEligibleFails
                ? { ok: false as const, error: new Error('eligibility lookup failed') }
                : { ok: true as const, eligible: options.trialEligible ?? false };
        }),
        accessGrantEnd: vi.fn(async () =>
            options.grantFails
                ? { ok: false as const, error: new Error('entitlements read failed') }
                : { ok: true as const, endsAtMs: options.grantEndsAtMs ?? null },
        ),
        fetchSession: vi.fn(async (sessionId: string) => {
            calls.push('fetch-session');
            if (stripe.sessionReadFails) {
                return { ok: false as const, error: new Error('Stripe is down') };
            }
            const session = stripe.sessions.find((candidate) => candidate.id === sessionId);
            return {
                ok: true as const,
                session: session
                    ? { status: session.status, url: session.url, subscriptionId: session.subscriptionId }
                    : null,
            };
        }),
        subscriptionStatus: vi.fn(async (subscriptionId: string) => {
            calls.push('subscription-status');
            return { ok: true as const, status: stripe.subscriptions.get(subscriptionId) ?? null };
        }),
        expireOpenSessions: vi.fn(async (customer: string) => {
            calls.push('expire');
            return stripe.expireOpenSessions(customer);
        }),
        expireSession: vi.fn(async (sessionId: string) => {
            calls.push('expire-session');
            stripe.expireSession(sessionId);
        }),
        createSession: vi.fn(
            async (sessionParams: CheckoutSessionParams, sessionOptions: { idempotencyKey: string }) => {
                calls.push('create-session');
                // The FIRST request to get here, and only that one, so a second
                // can run past it from end to end -- a create still in flight
                // when its lease is taken off it.
                if (options.pauseBeforeCreate && !pausedCreate) {
                    pausedCreate = true;
                    options.pauseBeforeCreate.arrive();
                    await options.pauseBeforeCreate.released;
                }
                params.push(sessionParams);
                return stripe.createSession(sessionParams, sessionOptions);
            },
        ),
        holdsRunningSubscription,
        now: options.now ?? (() => NOW),
        log: (message) => logs.push(message),
        logError: vi.fn((code: string) => {
            errors.push(code);
        }),
    };
    return { deps, stripe, attempts, params, calls, logs, errors, consents };
};

const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

type Harness = ReturnType<typeof harness>;

/**
 * An isolate killed inside `checkout.sessions.create`, as it is really killed:
 * Stripe makes the session and the invocation stops there. Nothing after the
 * create runs -- no discard of the key it staged, no release of the lock, no
 * answer to the buyer -- so what is left behind is the row layer 4b was written
 * for (an attempt id, the price, no session) and a lease nobody hands back,
 * which the next request takes over once it has gone stale.
 *
 * The flow never sees an error here, and that is the point of modelling the
 * death this way rather than as a throw from the create: a create whose failure
 * the flow DOES see has its key discarded, because Stripe replays a saved
 * failure for 24 hours as readily as a saved session (Codex round 2 of #56).
 * The two leave Stripe in the same state and must leave `checkout_attempts` in
 * different ones.
 */
const diesInsideCreate = async (h: Harness): Promise<void> => {
    const create = h.deps.createSession;
    let created = () => {};
    const didCreate = new Promise<void>((resolve_) => {
        created = () => resolve_();
    });
    h.deps.createSession = async (params, sessionOptions, mode) => {
        const made = await create(params, sessionOptions, mode);
        created();
        // The isolate is gone: nothing below this line ever runs, and the
        // request it was serving never answers.
        await new Promise<never>(() => {});
        return made;
    };
    void handleCheckout(post(), h.deps);
    await didCreate;
    h.deps.createSession = create;
    h.attempts.clock += LEASE_MS + 1_000;
};

describe('stripe-checkout flow', () => {
    it('opens one session for a first-time buyer, under the lock, with an attempt-keyed idempotency key', async () => {
        const h = harness();

        const response = await handleCheckout(post(), h.deps);

        expect(response.status).toBe(200);
        expect(await body(response)).toEqual({ url: 'https://checkout.stripe.com/cs_1' });
        expect(h.stripe.openSessions()).toHaveLength(1);
        expect(h.stripe.keysUsed).toEqual([checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1')]);
        // The lock before anything is read from Stripe, the customer before the
        // sessions that belong to it, and the expiries before the new session.
        // The lock is released by the record, not beside it.
        expect(h.calls).toEqual([
            'rate',
            'auth',
            'running',
            'begin-attempt',
            'find-customer',
            'create-customer',
            'stripe-subscriptions',
            'expire',
            // The key is durable BEFORE Stripe is asked to make a session with
            // it, which is what a dead isolate's successor replays.
            'stage-attempt',
            'create-session',
            'finish-attempt',
        ]);
        expect(h.deps.releaseAttempt).not.toHaveBeenCalled();
        // And the session is remembered, so the next request can hand it back.
        expect(h.attempts.sessionId).toBe('cs_1');
        expect(h.attempts.priceId).toBe(PRICE_KEY);
        expect(h.attempts.holder).toBeNull();
    });

    it('sends the buyer back to Stripe with both user_id copies and the attempt key', async () => {
        const h = harness({ customerId: 'cus_existing' });

        await handleCheckout(post(), h.deps);

        expect(h.params[0]).toMatchObject({
            mode: 'subscription',
            customer: 'cus_existing',
            line_items: [{ price: PRICE, quantity: 1 }],
            client_reference_id: USER,
            subscription_data: { metadata: { user_id: USER, consent_id: 'consent-1' } },
            metadata: {
                user_id: USER,
                checkout_key: checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                consent_id: 'consent-1',
            },
            success_url: 'https://cleffy.io/settings?checkout=success',
            cancel_url: 'https://cleffy.io/settings?checkout=cancelled',
            allow_promotion_codes: true,
        });
        // An existing customer is reused: a second Stripe customer would have
        // its own open sessions, and expiring one customer's would not touch it.
        expect(h.deps.createCustomer).not.toHaveBeenCalled();
    });

    describe('two concurrent sessions, only one of which can be paid', () => {
        it('refuses a second request that genuinely overlaps the first', async () => {
            // The double-click, as it really happens: the second request arrives
            // while the first is still inside the flow, between Stripe calls.
            // Nothing the two share but the database decides this.
            const gate = latch();
            const h = harness({ customerId: 'cus_1', pauseBeforeCreate: gate });

            const first = handleCheckout(post(), h.deps);
            await gate.arrived;
            const second = await handleCheckout(post(), h.deps);

            expect(second.status).toBe(409);
            expect(await body(second)).toMatchObject({ code: 'checkout_in_progress' });

            gate.release();
            const firstResponse = await first;
            expect(firstResponse.status).toBe(200);
            // One session created, one session payable.
            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
        });

        it('refuses an overlapping request for a DIFFERENT price, which no idempotency key could', async () => {
            // Teacher in one tab, Academy in the other. The keys differ by
            // construction, so Stripe would have made two sessions and each
            // request's expire would have run before the other's existed --
            // which is the double charge the first round of fixes left open.
            const gate = latch();
            const h = harness({ customerId: 'cus_1', pauseBeforeCreate: gate });

            const teacher = handleCheckout(post(), h.deps);
            await gate.arrived;
            const academy = await handleCheckout(postAcademy(), h.deps);

            expect(academy.status).toBe(409);
            expect(await body(academy)).toMatchObject({ code: 'checkout_in_progress' });
            gate.release();
            await teacher;

            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.params.map((p) => p.line_items[0]?.price)).toEqual([PRICE]);
        });

        it('hands the same session back to a buyer who comes back for the same plan', async () => {
            // Sequentially now: the lock is free, and the session the last
            // attempt opened is still open for the price being asked for. The
            // buyer gets the page they already had, and no second session is
            // created for them to pay.
            const h = harness({ customerId: 'cus_1' });

            const first = await body(await handleCheckout(post(), h.deps));
            const second = await body(await handleCheckout(post(), h.deps));

            expect(second).toEqual(first);
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.deps.expireOpenSessions).toHaveBeenCalledTimes(1);
            expect(h.logs.some((line) => line.includes('reusing open session cs_1'))).toBe(true);
        });

        it('expires the first session, and uses a new key, when the buyer changes plan', async () => {
            // A different price is a different purchase: the stored session is
            // not reusable, so it is expired and a new one opened. The new key
            // carries a FRESH attempt id, so Stripe cannot replay the response
            // whose session we just expired (QA round 4, D1, fourth leg: with a
            // time bucket in the key, Teacher -> Academy -> Teacher inside one
            // bucket was answered with the dead first session's URL).
            const h = harness({ customerId: 'cus_1' });

            const teacher = await body(await handleCheckout(post(), h.deps));
            const academy = await body(await handleCheckout(postAcademy(), h.deps));
            const again = await body(await handleCheckout(post(), h.deps));

            expect(new Set(h.stripe.keysUsed).size).toBe(3);
            expect(h.stripe.sessions).toHaveLength(3);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.stripe.openSessions()[0]?.url).toBe(again.url);
            expect(again.url).not.toBe(teacher.url);
            expect(again.url).not.toBe(academy.url);
            expect(h.logs.some((line) => line.includes('expired 1 open session'))).toBe(true);
        });

        it('refuses the checkout when the open sessions cannot be expired', async () => {
            // Fail closed. A session we could not de-duplicate is a session that
            // can be paid beside another one, and a buyer asked to retry is
            // strictly better than a buyer charged twice.
            const h = harness({ customerId: 'cus_1' });
            h.stripe.expireFails = true;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.stripe.sessions).toEqual([]);
            expect(h.errors).toEqual(['expire_open_sessions_failed']);
            // And the lock is handed back, so the retry we just asked for is not
            // refused as an attempt in flight.
            expect(h.attempts.holder).toBeNull();
        });

        it('keys the idempotency on the buyer, the account, the price and the attempt', () => {
            const key = checkoutIdempotencyKey(USER, 'live', PRICE, 'attempt-1');
            // A second attempt is a second session, never a replay of the first.
            expect(checkoutIdempotencyKey(USER, 'live', PRICE, 'attempt-2')).not.toBe(key);
            // A different plan, another account, another buyer: all different.
            expect(checkoutIdempotencyKey(USER, 'live', ACADEMY_PRICE, 'attempt-1')).not.toBe(key);
            expect(checkoutIdempotencyKey(USER, 'test', PRICE, 'attempt-1')).not.toBe(key);
            expect(checkoutIdempotencyKey('someone-else', 'live', PRICE, 'attempt-1')).not.toBe(key);
            // Nothing in it comes from a clock any more: two isolates serving
            // one double-click agree through the lock, not through arithmetic on
            // the time, so there is no boundary left for them to straddle.
            expect(key).toBe(`checkout:live:${USER}:${PRICE}:attempt-1`);
        });

        it('takes the lock over once the lease of a dead isolate has gone stale', async () => {
            // Why the lock is a LEASE: an isolate killed mid-checkout (a
            // timeout, a deploy) releases nothing, and a lock without a lease
            // would stop that buyer paying us ever again.
            const h = harness({ customerId: 'cus_1' });
            const dead = h.attempts.begin();

            const refused = await handleCheckout(post(), h.deps);
            expect(refused.status).toBe(409);
            expect(await body(refused)).toMatchObject({ code: 'checkout_in_progress' });

            h.attempts.clock += LEASE_MS + 1_000;
            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(200);
            expect(h.stripe.openSessions()).toHaveLength(1);
            // And the dead isolate's lease is not its to give back any more.
            expect(h.attempts.release(dead?.holder ?? '')).toBe(false);
        });
    });

    /**
     * The lease was shorter than the invocation holding it could legally run, and
     * the idempotency key existed only in that invocation's memory. Either one on
     * its own is a second payable session (QA round 4 review of #56, finding 1).
     */
    describe('an attempt that outlives, or dies inside, its own lease', () => {
        it('agrees with stripeEvents.ts about what an invocation can run for', () => {
            // The number is stated twice because neither module may import the
            // other at runtime -- Deno wants the `.ts` extension and vitest
            // wants it gone, which is why checkoutFlow.ts takes
            // holdsRunningSubscription through `deps` rather than importing it.
            // Two copies of a platform limit is exactly the kind of thing that
            // drifts, and both leases are sized against it.
            expect(EDGE_FUNCTION_WALL_CLOCK_MS).toBe(WEBHOOK_WALL_CLOCK_MS);
        });

        it('leases the lock for longer than an invocation can run', () => {
            // Two minutes was the bug stated as a number: an invocation may run
            // longer than that, so a request that was merely SLOW inside
            // `checkout.sessions.create` had its lock taken off it while it was
            // still going to create a session.
            expect(CHECKOUT_ATTEMPT_STALE_AFTER_MS).toBeGreaterThan(EDGE_FUNCTION_WALL_CLOCK_MS);
            // And the two spellings of the lease agree, because the interval is
            // what Postgres compares and the number is what this file models.
            expect(LEASE_MS).toBe(CHECKOUT_ATTEMPT_STALE_AFTER_MS);
        });

        it('replays the dead attempt key instead of opening a second session', async () => {
            // The isolate dies between the Stripe create and the record of it:
            // Stripe has a payable session, `checkout_attempts` has no session
            // id, and nothing in the old design could connect the two -- the key
            // was gone with the isolate, so the buyer's next attempt minted a
            // fresh one and Stripe made them a SECOND session. Both payable.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);

            // Stripe's side of the half-finished attempt: one payable session
            // nobody recorded.
            expect(h.stripe.openSessions()).toHaveLength(1);
            // Our side: the key it was created with, which is the whole fix.
            expect(h.attempts.attemptId).toBe('attempt-1');
            expect(h.attempts.sessionId).toBeNull();
            // And the lock it never gave back, which is why the next request
            // can only have it once the lease has gone stale.
            expect(h.attempts.holder).toBe('holder-1');

            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            // The SAME key, so Stripe answers with the session it already made.
            expect(h.stripe.keysUsed).toEqual([
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
            ]);
            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(await body(next)).toEqual({ url: 'https://checkout.stripe.com/cs_1' });
            // And it is recorded this time, so the attempt after it is layer 4.
            expect(h.attempts.sessionId).toBe('cs_1');
        });

        it('does not expire the session it is about to replay the key for', async () => {
            // The trap in the paragraph above: expiring first and then replaying
            // the key hands the buyer the URL of a session we have just killed --
            // exactly the dead Checkout page the per-attempt key replaced the old
            // time-bucket key to avoid.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);
            const expiresBefore = (h.deps.expireOpenSessions as ReturnType<typeof vi.fn>).mock.calls.length;

            const next = await handleCheckout(post(), h.deps);

            expect((h.deps.expireOpenSessions as ReturnType<typeof vi.fn>).mock.calls.length).toBe(expiresBefore);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(await body(next)).toEqual({ url: h.stripe.openSessions()[0]?.url });
        });

        it('replays the dead attempt with the consent it recorded, so Stripe sees the same request', async () => {
            // Codex finding 1 on #62: the replay used to record a FRESH consent
            // and put its id in the metadata, so the replayed key arrived with
            // different parameters and Stripe refused it. The stub above now
            // compares parameters the way Stripe does, so this is the real test.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);
            expect(h.attempts.consentId).toBe('consent-1');
            expect(h.attempts.paramsHash).toMatch(/^[0-9a-f]{64}$/);

            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(h.stripe.idempotencyErrors).toEqual([]);
            expect(h.stripe.sessions).toHaveLength(1);
            // Both creates named the consent the dead attempt recorded, and the
            // replay recorded none of its own.
            expect(h.params.map((p) => p.metadata.consent_id)).toEqual(['consent-1', 'consent-1']);
            expect(h.params.map((p) => p.subscription_data.metadata.consent_id)).toEqual(['consent-1', 'consent-1']);
            expect(h.consents).toHaveLength(1);
            expect(h.consents[0]?.sessionId).toBe('cs_1');
            // Recorded, so the replay inputs are spent with the key.
            expect(h.attempts.consentId).toBeNull();
            expect(h.attempts.paramsHash).toBeNull();
        });

        it('mints a fresh key, and expires the orphan, when the request differs from the dead one', async () => {
            // Same plan, same currency -- but a request whose parameters would
            // not match (here, it came from another origin, so the return URLs
            // differ). Replaying would be refused by Stripe; this is a
            // different request and gets a key and a session of its own, and
            // the dead attempt's orphan is expired so only one stays payable.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);
            h.deps.appOrigin = () => 'https://www.cleffy.io';

            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(h.stripe.idempotencyErrors).toEqual([]);
            expect(h.stripe.keysUsed).toEqual([
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-2'),
            ]);
            expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_2']);
            expect(h.params[1]?.metadata.consent_id).toBe('consent-2');
            expect(h.logs.some((line) => line.includes('other parameters than this request'))).toBe(true);
        });

        it('does not replay a key staged without its replay inputs (before migration 20261020160100)', async () => {
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);
            h.attempts.consentId = null;
            h.attempts.paramsHash = null;

            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(h.stripe.idempotencyErrors).toEqual([]);
            expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_2']);
        });

        it('still expires, and uses a fresh key, when the dead attempt was for another plan', async () => {
            // The replay is only right for the SAME purchase. Teacher died
            // half-done and the buyer now wants Academy: Teacher's orphan session
            // has to be expired, and Academy needs a key of its own.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);

            const academy = await handleCheckout(postAcademy(), h.deps);

            expect(academy.status).toBe(200);
            expect(h.stripe.keysUsed).toEqual([
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                checkoutIdempotencyKey(USER, 'live', ACADEMY_KEY, 'attempt-2'),
            ]);
            // Two sessions made over the two attempts, exactly one payable.
            expect(h.stripe.sessions).toHaveLength(2);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.stripe.openSessions()[0]?.id).toBe('cs_2');
        });

        it('opens nothing for an attempt whose lease was taken over while it ran', async () => {
            // The review's own scenario, end to end: A stalls inside the Stripe
            // create long enough for its lease to go stale, B takes the lock
            // over. Before the fix B saw no open session yet (A's create had not
            // returned), expired nothing, and opened its own -- two payable
            // sessions, reached THROUGH the lock. Now A cannot stage its key
            // under a lease it no longer holds, so it never reaches the create.
            const gate = latch();
            const h = harness({ customerId: 'cus_1', pauseBeforeStage: gate });
            // A is suspended at the staging of its key, one step before the
            // create...
            const stalled = handleCheckout(post(), h.deps);
            await gate.arrived;
            // ...and its lease goes stale while it is there, so B takes the lock
            // over and runs the whole flow for a different plan.
            h.attempts.clock += LEASE_MS + 1_000;
            const tookOver = await handleCheckout(postAcademy(), h.deps);
            gate.release();
            const stalledResponse = await stalled;

            expect(tookOver.status).toBe(200);
            expect(stalledResponse.status).toBe(409);
            expect(await body(stalledResponse)).toMatchObject({ code: 'checkout_in_progress' });
            // One create, one session, one payable session.
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.params.map((p) => p.line_items[0]?.price)).toEqual([ACADEMY_PRICE]);
            expect(h.logs.some((line) => line.includes('taken over before a session was opened'))).toBe(true);
        });

        it('asks the buyer to retry rather than hand out a session it could not record', async () => {
            // The narrower version of the same thing: the lease is lost while the
            // create is in flight, so by the time it returns another request has
            // run the expiry and the URL may already be dead. A 409 costs the
            // buyer a click; a dead Checkout page costs them the purchase.
            const h = harness({ customerId: 'cus_1' });
            h.deps.finishAttempt = async () => false;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'checkout_in_progress' });
            expect(h.logs.some((line) => line.includes('taken over before session cs_1 could be recorded'))).toBe(true);
            // And the session it opened is not left payable: nobody will ever be
            // sent to it, and the request that took the lease over has one of its
            // own, so an open orphan beside it is two payable sessions.
            expect(h.deps.expireSession).toHaveBeenCalledWith('cs_1', 'live');
            expect(h.stripe.openSessions()).toHaveLength(0);
        });

        it('expires the orphan it opened, and leaves the live session alone', async () => {
            // The same thing with both requests real: A's create is still in
            // flight when its lease goes stale, B takes the lock over and runs
            // the whole flow, and A's session arrives AFTER B's expiry has
            // already been and gone. Two sessions exist in Stripe -- A's create
            // could not be called back -- so the only question is how many are
            // payable, and expiring A's by id is what makes the answer one
            // without killing the URL B has just handed the buyer.
            const gate = latch();
            const h = harness({ customerId: 'cus_1', pauseBeforeCreate: gate });
            const stalled = handleCheckout(post(), h.deps);
            await gate.arrived;
            h.attempts.clock += LEASE_MS + 1_000;
            const tookOver = await handleCheckout(postAcademy(), h.deps);
            gate.release();
            const stalledResponse = await stalled;

            expect(tookOver.status).toBe(200);
            expect(await body(tookOver)).toEqual({ url: 'https://checkout.stripe.com/cs_1' });
            expect(stalledResponse.status).toBe(409);
            expect(h.stripe.sessions).toHaveLength(2);
            expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_1']);
            expect(h.deps.expireSession).toHaveBeenCalledWith('cs_2', 'live');
            expect(h.logs.some((line) => line.includes('expired orphan session cs_2'))).toBe(true);
        });

        it('still refuses the buyer when the orphan cannot be expired', async () => {
            // A Stripe call we cannot make is not a reason to hand out a URL the
            // other request's expiry may already have killed. The next attempt's
            // layer 5 finds the orphan anyway.
            const h = harness({ customerId: 'cus_1' });
            h.deps.finishAttempt = async () => false;
            h.deps.expireSession = async () => {
                throw new Error('Stripe could not be reached');
            };

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(h.errors).toEqual(['orphan_session_expire_failed']);
        });

        it('refuses the checkout when the key cannot be made durable', async () => {
            // Fail closed, for the same reason the failed expiry does: a session
            // created under a key nothing can read back is a session the next
            // attempt cannot recognise, and it would open a second one beside it.
            const h = harness({ customerId: 'cus_1' });
            h.deps.stageAttempt = async () => {
                throw new Error('connection reset');
            };

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['checkout_attempt_stage_failed']);
            // The lock is handed back, so the retry we just asked for is not
            // refused as an attempt in flight.
            expect(h.attempts.holder).toBeNull();
        });
    });

    /**
     * Stripe's idempotency layer saves the answer a key got -- a session OR an
     * error -- and replays it for 24 hours. Staging the key before the create
     * (above) made a dead isolate's session recoverable; it also made a FAILED
     * create's key recoverable, which is not the same favour (Codex round 2 of
     * #56).
     */
    describe('a create whose failure this request lived to see', () => {
        it('mints a fresh key instead of replaying the 500 Stripe remembers', async () => {
            // The lockout: the create came back 500, the row kept the attempt id
            // it had staged, and layer 4b read that as "replay this key". Stripe
            // answered the replay with the same 500 it had saved -- so did the
            // retry after that, for 24 hours. The buyer could not buy that plan
            // at all, and switching plan was the only way out.
            const h = harness({ customerId: 'cus_1' });
            h.stripe.createFails = 'Stripe had an internal error';

            const failed = await handleCheckout(post(), h.deps);

            expect(failed.status).toBe(502);
            // Nothing staged for a later attempt to replay: a key Stripe has
            // saved a failure against is a key nothing may use again.
            expect(h.attempts.attemptId).toBeNull();
            expect(h.attempts.priceId).toBeNull();
            expect(h.attempts.sessionId).toBeNull();
            expect(h.attempts.holder).toBeNull();

            h.stripe.createFails = null;
            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(await body(next)).toEqual({ url: 'https://checkout.stripe.com/cs_1' });
            // A FRESH key, so Stripe creates a session rather than replaying its
            // own error at the buyer.
            expect(h.stripe.keysUsed).toEqual([
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-2'),
            ]);
            expect(h.stripe.openSessions()).toHaveLength(1);
        });

        it('expires the session a lost answer may have opened, rather than replay its key', async () => {
            // The other shape of a watched failure: the create DID reach Stripe
            // and the answer went missing (a timeout, a reset), so Stripe holds a
            // session whose id we never saw. Discarding the key gives that up,
            // and gives up nothing: the next request has no key to replay, so it
            // runs layer 5, where the orphan is expired like any other open
            // session before a new one is opened. One payable session either way,
            // and no key that can replay a failure.
            const h = harness({ customerId: 'cus_1' });
            const realCreate = h.deps.createSession;
            h.deps.createSession = async (params, sessionOptions, mode) => {
                await realCreate(params, sessionOptions, mode);
                throw new Error('socket hang up');
            };

            const lost = await handleCheckout(post(), h.deps);
            expect(lost.status).toBe(502);
            expect(h.attempts.attemptId).toBeNull();

            h.deps.createSession = realCreate;
            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(await body(next)).toEqual({ url: 'https://checkout.stripe.com/cs_2' });
            expect(h.stripe.sessions).toHaveLength(2);
            expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_2']);
            expect(h.stripe.keysUsed).toEqual([
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-1'),
                checkoutIdempotencyKey(USER, 'live', PRICE_KEY, 'attempt-2'),
            ]);
        });

        it('reads a replayed answer back, and refuses rather than send the buyer to a dead page', async () => {
            // What Stripe replays is the response it SAVED, not the session as it
            // stands today, so a key staged a day ago can hand back the URL of a
            // session that has since been expired or paid. The read is what turns
            // that into a retry the buyer can act on instead of a Checkout page
            // that refuses them with nothing to go back to.
            const h = harness({ customerId: 'cus_1' });
            await diesInsideCreate(h);
            // Something else has since expired the orphan -- here, the account's
            // own open sessions being cleared -- while the staged key lives on.
            h.stripe.expireOpenSessions('cus_1');

            const replayed = await handleCheckout(post(), h.deps);

            expect(replayed.status).toBe(502);
            expect(await body(replayed)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.logs.some((line) => line.includes('replayed key'))).toBe(true);
            // The spent key is given up with it, so the retry is a clean attempt
            // rather than the same replay again.
            expect(h.attempts.attemptId).toBeNull();

            const next = await handleCheckout(post(), h.deps);

            expect(next.status).toBe(200);
            expect(await body(next)).toEqual({ url: 'https://checkout.stripe.com/cs_2' });
            expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_2']);
        });

        it('forgets the key when Stripe answers without a URL', async () => {
            // Nothing payable came back, so the key is spent on that answer
            // exactly as it is on an error -- and replaying it would get the same
            // URL-less answer back for a day.
            const h = harness({ customerId: 'cus_1' });
            h.deps.createSession = async () => ({ id: 'cs_no_url', url: null });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(h.attempts.attemptId).toBeNull();
            expect(h.attempts.holder).toBeNull();
        });

        it('still answers the buyer when the key cannot be discarded', async () => {
            // Best effort: a discard that fails leaves the buyer where this fix
            // found them, which is a reason to log it and not a reason to answer
            // them differently.
            const h = harness({ customerId: 'cus_1' });
            h.stripe.createFails = 'Stripe had an internal error';
            h.deps.discardAttempt = async () => {
                throw new Error('connection reset');
            };

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(h.errors).toEqual(['checkout_attempt_discard_failed', 'checkout_failed']);
            // The lock is still given back, by the release every unrecorded path
            // runs.
            expect(h.attempts.holder).toBeNull();
        });
    });

    describe('a session that has been PAID but whose webhook has not landed', () => {
        it('refuses a second checkout because STRIPE says the buyer is subscribed', async () => {
            // The mirror is still empty -- the webhook has not landed -- and the
            // paid session is no longer open, so there is nothing to expire
            // either. Only Stripe knows, so Stripe is asked (QA round 4, D1,
            // second leg).
            const h = harness({ customerId: 'cus_1' });
            await handleCheckout(post(), h.deps);
            h.stripe.pay('cs_1');

            const second = await handleCheckout(post(), h.deps);

            expect(second.status).toBe(409);
            expect(await body(second)).toMatchObject({ code: 'already_subscribed' });
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.attempts.holder).toBeNull();
        });

        it('asks the buyer to wait while the first payment is still being confirmed', async () => {
            // `incomplete`: Stripe took the session and is still settling the
            // first invoice, so it is not "subscribed" yet and never would be
            // caught by the status check above. The stored session is what
            // remembers that this buyer has already paid.
            const h = harness({ customerId: 'cus_1' });
            await handleCheckout(post(), h.deps);
            h.stripe.pay('cs_1', 'incomplete');

            const second = await handleCheckout(post(), h.deps);

            expect(second.status).toBe(409);
            expect(await body(second)).toMatchObject({ code: 'checkout_pending' });
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
        });

        it('lets a buyer whose payment ultimately failed start over', async () => {
            // The purchase did not stick: Stripe ended the subscription. A
            // pending state that outlived the purchase would lock this buyer out
            // of paying us for good.
            const h = harness({ customerId: 'cus_1' });
            await handleCheckout(post(), h.deps);
            h.stripe.pay('cs_1', 'incomplete_expired');

            const second = await handleCheckout(post(), h.deps);

            expect(second.status).toBe(200);
            expect(h.deps.createSession).toHaveBeenCalledTimes(2);
            expect(h.stripe.openSessions()).toHaveLength(1);
        });
    });

    describe('one subscription per buyer per account', () => {
        it.each([
            ['active', { status: 'active', current_period_end: '2027-01-01T00:00:00Z' }],
            ['trialing', { status: 'trialing', current_period_end: '2027-01-01T00:00:00Z' }],
            // Stripe is still retrying the card; fixing it in the portal revives it.
            ['past_due', { status: 'past_due', current_period_end: '2026-09-01T00:00:00Z' }],
        ])('refuses a second checkout beside a %s subscription', async (_name, row) => {
            const h = harness({ running: [row], customerId: 'cus_1' });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.deps.expireOpenSessions).not.toHaveBeenCalled();
            // The cheapest layer answers without taking the lock or calling Stripe.
            expect(h.deps.beginAttempt).not.toHaveBeenCalled();
        });

        it.each([['active'], ['trialing'], ['past_due']])(
            'refuses a second checkout beside a %s subscription Stripe holds but we have not recorded',
            async (status) => {
                const h = harness({ customerId: 'cus_1' });
                h.stripe.subscriptions.set('sub_existing', status);

                const response = await handleCheckout(post(), h.deps);

                expect(response.status).toBe(409);
                expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
                expect(h.deps.createSession).not.toHaveBeenCalled();
                expect(h.deps.expireOpenSessions).not.toHaveBeenCalled();
            },
        );

        it('still refuses while a subscription cancelling at period end runs out', async () => {
            // The row the webhook writes for a portal cancellation is `active`
            // with the period end it stops on — it still runs, and resuming it
            // is one click in the portal. Phase 1 verified this case WAS
            // protected (409 already_subscribed) while the double-charge path
            // was not, so it is here to stay protected.
            const h = harness({
                running: [{ status: 'active', current_period_end: '2027-01-01T00:00:00Z' }],
                customerId: 'cus_1',
            });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
        });

        it('lets a buyer whose subscription has ended check out again', async () => {
            const h = harness({
                running: [{ status: 'canceled', current_period_end: '2026-09-01T00:00:00Z' }],
                customerId: 'cus_1',
            });
            h.stripe.subscriptions.set('sub_old', 'canceled');

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(200);
            expect(h.stripe.openSessions()).toHaveLength(1);
        });
    });

    describe('fails closed on every read it cannot make', () => {
        it('refuses when the subscription check fails', async () => {
            const h = harness({ runningFails: true });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['subscription_check_failed']);
        });

        it('refuses when the lock cannot be taken', async () => {
            const h = harness({ customerId: 'cus_1' });
            h.attempts.beginFails = true;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['checkout_attempt_lock_failed']);
            // Nothing was taken, so nothing is released.
            expect(h.deps.releaseAttempt).not.toHaveBeenCalled();
        });

        it('refuses, as 409 account_deletion_pending, when the account is being deleted', async () => {
            // 20261022110600_account_deletion_barrier.sql refuses the lease, so
            // no session can be opened behind the deletion's billing sweeps.
            const h = harness({ customerId: 'cus_1' });
            (h.deps.beginAttempt as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
                ok: false,
                reason: 'deletion_pending',
            });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toEqual(CHECKOUT_DELETION_PENDING);
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.deps.releaseAttempt).not.toHaveBeenCalled();
        });

        it('refuses, as a 503 retry prompt, when it cannot tell whether the account is being deleted', async () => {
            // Fails closed (decision 60(b)): nothing was taken, and the next try
            // usually gets its answer.
            const h = harness({ customerId: 'cus_1' });
            (h.deps.beginAttempt as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
                ok: false,
                reason: 'deletion_check_failed',
                error: new Error('rpc down'),
            });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(503);
            expect(await body(response)).toEqual(CHECKOUT_DELETION_CHECK_UNAVAILABLE);
            expect(CHECKOUT_DELETION_CHECK_UNAVAILABLE.error).toMatch(/try again in a minute/);
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.deps.releaseAttempt).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['deletion_check_failed']);
        });

        it("refuses when Stripe's own subscription list cannot be read", async () => {
            // Without this read a paid-but-unlanded purchase is invisible, so a
            // failure to make it has to refuse rather than fall through.
            const h = harness({ customerId: 'cus_1' });
            h.stripe.listFails = true;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['stripe_subscription_list_failed']);
            expect(h.attempts.holder).toBeNull();
        });

        it('refuses when the stored session cannot be read back', async () => {
            const h = harness({ customerId: 'cus_1' });
            await handleCheckout(post(), h.deps);
            h.stripe.sessionReadFails = true;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.errors).toEqual(['checkout_session_read_failed']);
        });

        it('refuses when the customer lookup fails, rather than creating a second customer', async () => {
            // This one was a live hole: the lookup's error was ignored, so a
            // transient failure created a NEW Stripe customer — whose open
            // sessions are not the ones the expire step would have found, which
            // is two payable sessions again.
            const h = harness({ customerFails: true });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(h.deps.createCustomer).not.toHaveBeenCalled();
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.errors).toEqual(['customer_lookup_failed']);
            expect(h.attempts.holder).toBeNull();
        });

        it('refuses when Stripe answers without a URL', async () => {
            const h = harness({ customerId: 'cus_1' });
            h.deps.createSession = async () => ({ url: null });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(h.attempts.holder).toBeNull();
        });

        it('refuses when session creation throws, and still gives the lock back', async () => {
            const h = harness({ customerId: 'cus_1' });
            h.deps.createSession = async () => {
                throw new Error('card_declined');
            };

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(502);
            expect(await body(response)).toMatchObject({ error: 'card_declined' });
            expect(h.errors).toEqual(['checkout_failed']);
            expect(h.attempts.holder).toBeNull();
        });

        it('still sends the buyer to a session it could not record', async () => {
            // The session exists and is payable; refusing it would be a failed
            // purchase for a bookkeeping failure. The next attempt expires it
            // and opens its own, so it is still one payable session.
            const h = harness({ customerId: 'cus_1' });
            h.deps.finishAttempt = async () => {
                throw new Error('connection reset');
            };

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(200);
            expect(await body(response)).toEqual({ url: 'https://checkout.stripe.com/cs_1' });
            expect(h.errors).toEqual(['checkout_attempt_record_failed']);
            expect(h.deps.releaseAttempt).toHaveBeenCalled();
            expect(h.attempts.holder).toBeNull();
        });

        it('reports a deployment with no Stripe key as a server error, not a bad request', async () => {
            const h = harness();
            h.deps.billingConfigured = () => false;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(500);
            expect(h.deps.runningSubscriptions).not.toHaveBeenCalled();
        });
    });

    describe('gates ahead of any Stripe call', () => {
        it('answers a preflight and refuses anything but POST', async () => {
            const h = harness();
            expect((await handleCheckout(post({}, 'OPTIONS'), h.deps)).status).toBe(204);
            expect((await handleCheckout(post({}, 'GET'), h.deps)).status).toBe(405);
            expect(h.deps.checkRateLimit).not.toHaveBeenCalled();
        });

        it('rate limits before it authenticates', async () => {
            const h = harness({ rateLimited: true });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(429);
            expect(await body(response)).toMatchObject({ retryAfterSec: 30 });
            expect(h.deps.authenticate).not.toHaveBeenCalled();
        });

        it('passes an auth refusal straight back', async () => {
            const h = harness({ caller: json({ error: 'Unauthorized' }, 401) });

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(401);
            expect(h.deps.runningSubscriptions).not.toHaveBeenCalled();
        });

        it('refuses an origin we do not publish from, and a price we do not sell', async () => {
            const h = harness();
            const elsewhere = new Request('https://edge.test/functions/v1/stripe-checkout', {
                method: 'POST',
                headers: { Origin: 'https://evil.example', Authorization: 'Bearer jwt' },
                body: JSON.stringify({ priceId: 'price_teacher_annual' }),
            });
            expect(await body(await handleCheckout(elsewhere, h.deps))).toMatchObject({ code: 'unknown_origin' });
            expect(await body(await handleCheckout(post({ priceId: 'price_made_up' }), h.deps))).toMatchObject({
                code: 'unknown_price',
            });
            expect(await body(await handleCheckout(post({}), h.deps))).toMatchObject({ code: 'unknown_price' });
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.deps.beginAttempt).not.toHaveBeenCalled();
        });
    });
});

describe('auto-renewal consent, currency and Stripe Tax (launch items 13-17)', () => {
    it('refuses a checkout whose box was not ticked, before taking the lock or recording anything', async () => {
        const h = harness();

        for (const consent of [undefined, { ...consentFor('teacherAnnual'), accepted: false }]) {
            const response = await handleCheckout(post({ priceId: 'price_teacher_annual', consent }), h.deps);
            expect(response.status).toBe(400);
            expect(await body(response)).toMatchObject({ code: 'consent_required' });
        }
        expect(h.deps.beginAttempt).not.toHaveBeenCalled();
        expect(h.consents).toEqual([]);
    });

    it('refuses a country it cannot price for', async () => {
        const h = harness();
        const response = await handleCheckout(
            post({ priceId: 'price_teacher_annual', consent: { ...consentFor('teacherAnnual'), country: 'Narnia' } }),
            h.deps,
        );
        expect(response.status).toBe(400);
        expect(await body(response)).toMatchObject({ code: 'country_required' });
    });

    it('refuses wording that is not what this server would charge under', async () => {
        // The euro wording sent from a US address, and a bundle from before a
        // wording change: neither is consent to the purchase about to be made.
        const h = harness();
        for (const text of [consentFor('teacherAnnual', 'DE').text, `${consentFor('teacherAnnual').text} `]) {
            const response = await handleCheckout(
                post({ priceId: 'price_teacher_annual', consent: { ...consentFor('teacherAnnual'), text } }),
                h.deps,
            );
            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'consent_outdated' });
        }
        expect(h.deps.createSession).not.toHaveBeenCalled();
        expect(h.consents).toEqual([]);
    });

    it('records the exact wording, versions, country and IP, and ties the session to it', async () => {
        const h = harness({ customerId: 'cus_1' });

        await handleCheckout(post(), h.deps);

        expect(h.consents).toEqual([
            {
                id: 'consent-1',
                sessionId: 'cs_1',
                userId: USER,
                mode: 'live',
                stripeCustomerId: 'cus_1',
                priceId: PRICE,
                planSlot: 'teacherAnnual',
                currency: 'usd',
                amountMinor: 19000,
                renewalInterval: 'year',
                taxInclusive: false,
                wording: consentFor('teacherAnnual').text,
                wordingVersion: billingTerms.CONSENT_WORDING_VERSION,
                termsVersion: LEGAL_VERSIONS.terms,
                refundPolicyVersion: LEGAL_VERSIONS.refunds,
                declaredCountry: 'US',
                ip: '203.0.113.9',
                userAgent: null,
            },
        ]);
    });

    it('opens the session with Stripe Tax, a required billing address and the renewal terms by the Pay button', async () => {
        const h = harness({ customerId: 'cus_1' });

        await handleCheckout(post(), h.deps);

        expect(h.params[0]).toMatchObject({
            currency: 'usd',
            automatic_tax: { enabled: true },
            billing_address_collection: 'required',
            customer_update: { address: 'auto', name: 'auto' },
            custom_text: {
                submit: {
                    message: billingTerms.checkoutSubmitMessage(billingTerms.purchaseTermsFor('teacherAnnual', 'usd')),
                },
            },
        });
        expect(h.params[0]?.custom_text.submit.message.length).toBeLessThanOrEqual(1200);
    });

    it('charges a buyer in Germany in euros, VAT included', async () => {
        const h = harness({ customerId: 'cus_1' });

        const response = await handleCheckout(
            post({ priceId: 'price_teacher_annual', consent: consentFor('teacherAnnual', 'DE') }),
            h.deps,
        );

        expect(response.status).toBe(200);
        expect(h.params[0]?.currency).toBe('eur');
        expect(h.consents[0]).toMatchObject({ currency: 'eur', amountMinor: 21000, taxInclusive: true });
        expect(h.consents[0]?.wording).toContain('€210 (VAT included)');
        expect(h.attempts.priceId).toBe(purchaseKey(PRICE, 'eur'));
    });

    it('never hands back an open session priced in the other currency', async () => {
        // Same plan, new country: the open USD session is not what the buyer
        // just agreed to, so it is expired and a euro one opened in its place.
        const h = harness({ customerId: 'cus_1' });

        const dollars = await body(await handleCheckout(post(), h.deps));
        const euros = await body(
            await handleCheckout(
                post({ priceId: 'price_teacher_annual', consent: consentFor('teacherAnnual', 'FR') }),
                h.deps,
            ),
        );

        expect(euros.url).not.toBe(dollars.url);
        expect(h.stripe.openSessions()).toHaveLength(1);
        expect(h.params.map((params) => params.currency)).toEqual(['usd', 'eur']);
    });

    it('records a fresh consent when the buyer is sent back to their open session', async () => {
        const h = harness({ customerId: 'cus_1' });

        const first = await body(await handleCheckout(post(), h.deps));
        const second = await body(await handleCheckout(post(), h.deps));

        expect(second.url).toBe(first.url);
        expect(h.consents.map((row) => [row.id, row.sessionId])).toEqual([
            ['consent-1', 'cs_1'],
            ['consent-2', 'cs_1'],
        ]);
    });

    it('opens nothing when the consent cannot be stored', async () => {
        const h = harness({ customerId: 'cus_1', consentFails: true });

        const response = await handleCheckout(post(), h.deps);

        expect(response.status).toBe(502);
        expect(h.deps.createSession).not.toHaveBeenCalled();
        expect(h.deps.expireOpenSessions).not.toHaveBeenCalled();
        expect(h.errors).toContain('consent_record_failed');
        // And the lock is given back for the retry.
        expect(h.attempts.holder).toBeNull();
    });
});

describe('14-day Teacher trial', () => {
    const validEndDates = () => billingTerms.acceptedTrialEndDates(NOW);
    const trialConsentFor = (slot: billingTerms.PlanSlot, country = 'US', endsOn = validEndDates()[0]!) => ({
        accepted: true,
        country,
        trial: true,
        trialEndsOn: endsOn,
        text: billingTerms.trialConsentText(
            billingTerms.purchaseTermsFor(slot, billingTerms.currencyForCountry(country)),
            endsOn,
        ),
    });
    const postTrial = () => post({ priceId: 'price_teacher_annual', consent: trialConsentFor('teacherAnnual') });

    it.each(['teacherMonthly', 'teacherAnnual'] as const)(
        'opens a trial session with trial_period_days=14 and payment_method_collection=always for %s',
        async (slot) => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            const endsOn = validEndDates()[0]!;

            const response = await handleCheckout(
                post({ priceId: SLOT_PRICES[slot].request, consent: trialConsentFor(slot, 'US', endsOn) }),
                h.deps,
            );

            expect(response.status).toBe(200);
            expect(h.params[0]?.subscription_data).toEqual({
                metadata: { user_id: USER, consent_id: 'consent-1', first_charge_on: endsOn },
                trial_period_days: 14,
            });
            expect(h.params[0]?.payment_method_collection).toBe('always');
            expect(h.params[0]?.custom_text.submit.message).toBe(
                billingTerms.trialCheckoutSubmitMessage(billingTerms.purchaseTermsFor(slot, 'usd'), endsOn),
            );
            expect(h.params[0]?.allow_promotion_codes).toBe(true);
            expect(h.calls.indexOf('trial-eligible')).toBeGreaterThan(h.calls.indexOf('stripe-subscriptions'));
            expect(h.calls.indexOf('trial-eligible')).toBeLessThan(h.calls.indexOf('create-session'));
        },
    );

    it('pins trial_end on the consented local date when consent carries timeZone', async () => {
        const nowMs = Date.parse('2026-12-20T07:50:00Z');
        const zone = 'America/Los_Angeles';
        const endsOn = '2027-01-02';
        const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => nowMs });

        const response = await handleCheckout(
            post({
                priceId: 'price_teacher_annual',
                consent: { ...trialConsentFor('teacherAnnual', 'US', endsOn), timeZone: zone },
            }),
            h.deps,
        );

        expect(response.status).toBe(200);
        const expectedTrialEnd = Math.floor(billingTerms.endOfLocalDate(endsOn, zone) / 1000);
        expect(h.params[0]?.subscription_data).toEqual({
            metadata: {
                user_id: USER,
                consent_id: 'consent-1',
                first_charge_on: endsOn,
                buyer_time_zone: zone,
            },
            trial_end: expectedTrialEnd,
        });
        expect('trial_period_days' in (h.params[0]?.subscription_data ?? {})).toBe(false);
        expect(billingTerms.isoDateInZone(expectedTrialEnd * 1000, zone)).toBe(endsOn);
        expect(expectedTrialEnd * 1000).toBeGreaterThanOrEqual(nowMs + billingTerms.TRIAL_DAYS * 86_400_000);
        expect(h.attempts.priceId).toBe(`${PRICE}|usd|trial:${endsOn}@${zone}`);
    });

    it('refuses a zoned consent whose date no longer matches now + 14d as 409 consent_outdated and records nothing', async () => {
        const cases: Array<{ label: string; nowMs: number; endsOn: string; timeZone: unknown }> = [
            {
                label: 'clock moved past LA local midnight',
                nowMs: Date.parse('2026-12-20T08:10:00Z'),
                endsOn: '2027-01-02',
                timeZone: 'America/Los_Angeles',
            },
            {
                label: 'date matches LA but not UTC',
                nowMs: Date.parse('2026-12-20T07:50:00Z'),
                endsOn: '2027-01-02',
                timeZone: 'UTC',
            },
            {
                label: 'invalid IANA zone',
                nowMs: Date.parse('2026-12-20T07:50:00Z'),
                endsOn: '2027-01-02',
                timeZone: 'Not/AZone',
            },
            {
                label: 'empty zone string',
                nowMs: Date.parse('2026-12-20T07:50:00Z'),
                endsOn: '2027-01-02',
                timeZone: '',
            },
        ];

        for (const testCase of cases) {
            const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => testCase.nowMs });
            const response = await handleCheckout(
                post({
                    priceId: 'price_teacher_annual',
                    consent: {
                        ...trialConsentFor('teacherAnnual', 'US', testCase.endsOn),
                        timeZone: testCase.timeZone,
                    },
                }),
                h.deps,
            );
            expect(response.status, testCase.label).toBe(409);
            expect(await body(response), testCase.label).toMatchObject({ code: 'consent_outdated' });
            expect(h.deps.recordConsent, testCase.label).not.toHaveBeenCalled();
            expect(h.deps.createSession, testCase.label).not.toHaveBeenCalled();
            expect(h.deps.beginAttempt, testCase.label).not.toHaveBeenCalled();
            expect(h.consents, testCase.label).toEqual([]);
        }
    });

    it('purchaseNoticeFrom exposes buyerTimeZone', async () => {
        const nowMs = Date.parse('2026-12-20T07:50:00Z');
        const zone = 'America/Los_Angeles';
        const endsOn = '2027-01-02';
        const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => nowMs });

        expect(
            (
                await handleCheckout(
                    post({
                        priceId: 'price_teacher_annual',
                        consent: { ...trialConsentFor('teacherAnnual', 'US', endsOn), timeZone: zone },
                    }),
                    h.deps,
                )
            ).status,
        ).toBe(200);

        const subData = h.params[0]!.subscription_data;
        const event = {
            id: 'evt_trial_1',
            type: 'checkout.session.completed',
            created: Math.floor(nowMs / 1000),
            data: { object: {} },
        };
        const session = { id: 'cs_1', metadata: subData.metadata, currency: 'usd', amount_total: 0 };
        const notice = purchaseNoticeFrom(
            event,
            session,
            {
                id: 'sub_1',
                status: 'trialing',
                customer: 'cus_1',
                trial_start: Math.floor(nowMs / 1000),
                trial_end: subData.trial_end,
                metadata: subData.metadata,
                items: { data: [{ price: { id: PRICE } }] },
            },
            USER,
        );

        expect(notice?.buyerTimeZone).toBe(zone);
        expect(notice?.firstChargeOn).toBe(endsOn);

        const withoutMeta = purchaseNoticeFrom(
            event,
            session,
            {
                id: 'sub_2',
                status: 'trialing',
                customer: 'cus_1',
                trial_start: Math.floor(nowMs / 1000),
                trial_end: subData.trial_end,
                items: { data: [{ price: { id: PRICE } }] },
            },
            USER,
        );
        expect(withoutMeta).not.toBeNull();
        expect('buyerTimeZone' in withoutMeta!).toBe(false);

        const invalidMeta = purchaseNoticeFrom(
            event,
            session,
            {
                id: 'sub_3',
                status: 'trialing',
                customer: 'cus_1',
                trial_start: Math.floor(nowMs / 1000),
                trial_end: subData.trial_end,
                metadata: { ...subData.metadata, buyer_time_zone: 'Not/AZone' },
                items: { data: [{ price: { id: PRICE } }] },
            },
            USER,
        );
        expect(invalidMeta).not.toBeNull();
        expect('buyerTimeZone' in invalidMeta!).toBe(false);

        const grantNotice = purchaseNoticeFrom(
            event,
            session,
            {
                id: 'sub_4',
                status: 'trialing',
                customer: 'cus_1',
                trial_start: Math.floor(nowMs / 1000),
                trial_end: subData.trial_end,
                metadata: { ...subData.metadata, first_charge: 'grant_end' },
                items: { data: [{ price: { id: PRICE } }] },
            },
            USER,
        );
        expect(grantNotice).not.toBeNull();
        expect('buyerTimeZone' in grantNotice!).toBe(false);

        const completedAtMs = Date.parse('2026-12-20T08:10:00Z');
        const mails = purchaseMailsFor({
            ...notice!,
            purchasedAt: new Date(completedAtMs).toISOString(),
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
            recurringAmountMinor: 19_000,
        });
        const reminderEntry = mails.find((entry) => entry.kind === 'trial_ending_reminder');
        expect(reminderEntry?.sendAt).toBeDefined();
        const sendAtMs = Date.parse(reminderEntry!.sendAt!);
        const firstCronTickMs = Math.ceil(sendAtMs / 60_000) * 60_000;
        const startedEmail = billingTerms.trialStartedEmail({
            planName: 'Teacher',
            interval: 'year',
            currency: 'usd',
            recurringAmountMinor: 19_000,
            trialEndMs: Date.parse(notice!.trialEnd!),
            chargeOn: notice!.firstChargeOn,
            startedAtMs: completedAtMs,
            cardLast4: '4242',
            origin: 'https://cleffy.io',
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
        });
        expect(startedEmail.text).toContain('We will email you a reminder on Dec 30');
        expect(billingTerms.isoDateInZone(sendAtMs, zone)).toBe('2026-12-30');
        expect(billingTerms.isoDateInZone(firstCronTickMs, zone)).toBe('2026-12-30');
    });

    it.each(['paid', 'grant'] as const)(
        'session params are byte-identical with or without consent.timeZone for %s',
        async (kind) => {
            const grantEndsAtMs = NOW + 10 * 86_400_000;
            const chargeOn = billingTerms.acceptedChargeDates(grantEndsAtMs)[0]!;
            const baseConsent =
                kind === 'paid'
                    ? consentFor('teacherAnnual', 'US')
                    : {
                          accepted: true,
                          country: 'US',
                          firstChargeOn: chargeOn,
                          text: billingTerms.grantConsentText(
                              billingTerms.purchaseTermsFor('teacherAnnual', 'usd'),
                              chargeOn,
                          ),
                      };

            const withoutZone = harness({
                customerId: 'cus_1',
                grantEndsAtMs: kind === 'grant' ? grantEndsAtMs : null,
            });
            const withZone = harness({
                customerId: 'cus_1',
                grantEndsAtMs: kind === 'grant' ? grantEndsAtMs : null,
            });

            expect(
                (
                    await handleCheckout(
                        post({ priceId: 'price_teacher_annual', consent: baseConsent }),
                        withoutZone.deps,
                    )
                ).status,
            ).toBe(200);
            expect(
                (
                    await handleCheckout(
                        post({
                            priceId: 'price_teacher_annual',
                            consent: { ...baseConsent, timeZone: 'America/Los_Angeles' },
                        }),
                        withZone.deps,
                    )
                ).status,
            ).toBe(200);

            expect(JSON.stringify(withZone.params[0])).toBe(JSON.stringify(withoutZone.params[0]));
            const expectedSubscriptionData =
                kind === 'paid'
                    ? { metadata: { user_id: USER, consent_id: 'consent-1' } }
                    : {
                          metadata: {
                              user_id: USER,
                              consent_id: 'consent-1',
                              first_charge: 'grant_end',
                              first_charge_on: chargeOn,
                          },
                          trial_end: Math.floor(grantEndsAtMs / 1000),
                      };
            expect(withZone.params[0]?.subscription_data).toEqual(expectedSubscriptionData);
        },
    );

    it.each([
        ['UTC', 'UTC', Date.parse('2026-12-19T23:50:00Z'), '2027-01-02'],
        ['America/Los_Angeles', 'America/Los_Angeles', Date.parse('2026-12-20T07:50:00Z'), '2027-01-02'],
        ['Pacific/Auckland', 'Pacific/Auckland', Date.parse('2026-12-19T10:50:00Z'), '2027-01-02'],
        [
            'America/Los_Angeles across 2027-03-14 DST',
            'America/Los_Angeles',
            Date.parse('2027-03-02T07:50:00Z'),
            '2027-03-16',
        ],
        [
            'America/Santiago 23:xx fall-back overlap',
            'America/Santiago',
            Date.parse('2026-03-22T03:00:00Z'),
            '2026-04-04',
        ],
        [
            'America/Santiago 23:xx late fall-back overlap',
            'America/Santiago',
            Date.parse('2026-03-22T03:45:00Z'),
            '2026-04-04',
        ],
        ['Africa/Cairo 23:xx fall-back overlap', 'Africa/Cairo', Date.parse('2026-10-15T21:00:00Z'), '2026-10-29'],
        [
            'America/Godthab 23:xx spring-forward gap',
            'America/Godthab',
            Date.parse('2026-03-14T02:00:00Z'),
            '2026-03-28',
        ],
        ['America/Nuuk 23:xx spring-forward gap', 'America/Nuuk', Date.parse('2026-03-14T02:00:00Z'), '2026-03-28'],
    ])('pins trial_end on the consented date in %s', async (_label, zone, nowMs, endsOn) => {
        const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => nowMs });

        const response = await handleCheckout(
            post({
                priceId: 'price_teacher_annual',
                consent: { ...trialConsentFor('teacherAnnual', 'US', endsOn), timeZone: zone },
            }),
            h.deps,
        );

        expect(response.status).toBe(200);
        const subData = h.params[0]!.subscription_data;
        expect(subData.trial_period_days).toBeUndefined();
        expect(subData.trial_end).toBeTypeOf('number');
        expect(billingTerms.isoDateInZone(subData.trial_end! * 1000, zone)).toBe(endsOn);
        expect(subData.trial_end! * 1000).toBeGreaterThanOrEqual(nowMs + billingTerms.TRIAL_DAYS * 86_400_000);
    });

    it.each(['personalMonthly', 'personalAnnual', 'academyMonthly', 'academyAnnual', 'foundingAnnual'] as const)(
        'sends neither param for non-trial slot %s, and refuses trial requests for it',
        async (slot) => {
            const paidHarness = harness({ customerId: 'cus_1', trialEligible: true });
            const paid = await handleCheckout(
                post({ priceId: SLOT_PRICES[slot].request, consent: consentFor(slot) }),
                paidHarness.deps,
            );

            expect(paid.status).toBe(200);
            expect(paidHarness.params[0]?.subscription_data).toEqual({
                metadata: { user_id: USER, consent_id: 'consent-1' },
            });
            expect('trial_period_days' in (paidHarness.params[0]?.subscription_data ?? {})).toBe(false);
            expect('payment_method_collection' in (paidHarness.params[0] ?? {})).toBe(false);
            expect(paidHarness.deps.trialEligible).not.toHaveBeenCalled();

            const trialHarness = harness({ customerId: 'cus_1', trialEligible: true });
            const endsOn = validEndDates()[0]!;
            for (const consent of [
                trialConsentFor(slot, 'US', endsOn),
                { ...consentFor(slot), trial: true, trialEndsOn: endsOn },
            ]) {
                const refused = await handleCheckout(
                    post({ priceId: SLOT_PRICES[slot].request, consent }),
                    trialHarness.deps,
                );
                expect(refused.status).toBe(409);
                expect(await body(refused)).toMatchObject({ code: 'consent_outdated' });
            }
            expect(trialHarness.deps.beginAttempt).not.toHaveBeenCalled();
            expect(trialHarness.deps.trialEligible).not.toHaveBeenCalled();
            expect(trialHarness.deps.createSession).not.toHaveBeenCalled();
            expect(trialHarness.consents).toEqual([]);
        },
    );

    it.each(['canceled', 'unpaid', 'paused', 'unknown'])(
        'refuses a trial but allows paid checkout when Stripe reports subscription status %s',
        async (status) => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            h.stripe.subscriptions.set('sub_abandoned', 'incomplete_expired');
            h.stripe.subscriptions.set('sub_previous', status);

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toEqual(TRIAL_UNAVAILABLE);
            expect(h.consents).toEqual([]);
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.deps.expireOpenSessions).not.toHaveBeenCalled();
            expect(h.attempts.holder).toBeNull();
            expect((await handleCheckout(post(), h.deps)).status).toBe(200);
            expect(h.deps.trialEligible).not.toHaveBeenCalled();
        },
    );

    it('checks the buyer and mode for a trial when Stripe only lists abandoned subscriptions', async () => {
        const h = harness({ customerId: 'cus_1', trialEligible: true });
        h.stripe.subscriptions.set('sub_pending', 'incomplete');
        h.stripe.subscriptions.set('sub_expired', 'incomplete_expired');

        expect((await handleCheckout(postTrial(), h.deps)).status).toBe(200);
        expect(h.deps.trialEligible).toHaveBeenCalledWith(USER, 'live');
        expect(h.params[0]?.subscription_data.trial_period_days).toBe(14);
    });

    describe('Stripe history across pages', () => {
        const fill = (stripe: FakeStripe, count: number, status: string) => {
            for (let i = 0; i < count; i++) {
                stripe.subscriptions.set(`sub_${stripe.subscriptions.size + 1}`, status);
            }
        };
        const expectNothingOpened = (h: ReturnType<typeof harness>) => {
            expect(h.consents).toEqual([]);
            expect(h.deps.recordConsent).not.toHaveBeenCalled();
            expect(h.deps.fetchSession).not.toHaveBeenCalled();
            expect(h.deps.expireOpenSessions).not.toHaveBeenCalled();
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.attempts.holder).toBeNull();
        };

        it.each([
            [100, 'canceled', 1],
            [101, 'canceled', 2],
            [100, 'unpaid', 1],
            [101, 'unpaid', 2],
            [100, 'paused', 1],
            [101, 'paused', 2],
        ])(
            'refuses a trial when the paid history sits at position %i (%s) with an empty local ledger',
            async (position, status, pages) => {
                const h = harness({ customerId: 'cus_1', trialEligible: true });
                fill(h.stripe, position - 1, 'incomplete_expired');
                fill(h.stripe, 1, status);

                const response = await handleCheckout(postTrial(), h.deps);

                expect(response.status).toBe(409);
                expect(await body(response)).toEqual(TRIAL_UNAVAILABLE);
                expectNothingOpened(h);
                expect(h.deps.trialEligible).not.toHaveBeenCalled();
                expect(h.stripe.pageCalls).toHaveLength(pages);
            },
        );

        it('opens the trial for abandoned-only history across two pages', async () => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            fill(h.stripe, 100, 'incomplete_expired');
            fill(h.stripe, 50, 'incomplete');

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(200);
            expect(h.params[0]?.subscription_data.trial_period_days).toBe(14);
            expect(h.params[0]?.payment_method_collection).toBe('always');
            expect(h.deps.trialEligible).toHaveBeenCalledWith(USER, 'live');
            expect(h.stripe.pageCalls).toEqual([
                ['cus_1', 'live', undefined],
                ['cus_1', 'live', 'sub_100'],
            ]);
        });

        it('keeps the local ledger refusal for abandoned-only history across two pages', async () => {
            const h = harness({ customerId: 'cus_1', trialEligible: false });
            fill(h.stripe, 100, 'incomplete_expired');
            fill(h.stripe, 50, 'incomplete');

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toEqual(TRIAL_UNAVAILABLE);
            expect(h.deps.trialEligible).toHaveBeenCalledWith(USER, 'live');
            expectNothingOpened(h);
        });

        it('returns already_subscribed for a running subscription on the second page', async () => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            fill(h.stripe, 100, 'incomplete_expired');
            fill(h.stripe, 1, 'active');

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
            expect(h.deps.trialEligible).not.toHaveBeenCalled();
            expectNothingOpened(h);
        });

        it.each([
            ['active', 100, 1],
            ['active', 101, 2],
            ['active', 201, 3],
            ['trialing', 100, 1],
            ['trialing', 101, 2],
            ['trialing', 201, 3],
            ['past_due', 100, 1],
            ['past_due', 101, 2],
            ['past_due', 201, 3],
        ] as const)(
            'refuses a paid checkout with already_subscribed when %s sits at position %i',
            async (status, position, pages) => {
                const h = harness({ customerId: 'cus_1' });
                fill(h.stripe, position - 1, 'incomplete_expired');
                fill(h.stripe, 1, status);

                const response = await handleCheckout(post(), h.deps);

                expect(response.status).toBe(409);
                expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
                expectNothingOpened(h);
                expect(h.stripe.pageCalls).toHaveLength(pages);
            },
        );

        it('does not reuse a stored open session when a paid checkout finds a running subscription on page two', async () => {
            const h = harness({ customerId: 'cus_1' });
            h.stripe.sessions.push({
                id: 'cs_open',
                customer: 'cus_1',
                status: 'open',
                url: 'https://checkout.stripe.test/c/pay/cs_open',
                subscriptionId: null,
                metadata: {},
            });
            h.attempts.priceId = PRICE_KEY;
            h.attempts.sessionId = 'cs_open';
            fill(h.stripe, 100, 'incomplete_expired');
            fill(h.stripe, 1, 'active');

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
            expectNothingOpened(h);
            expect(h.stripe.pageCalls).toHaveLength(2);
        });

        it('stops paginating paid checkout as soon as page one holds a running subscription', async () => {
            const h = harness({ customerId: 'cus_1' });
            fill(h.stripe, 99, 'incomplete_expired');
            fill(h.stripe, 1, 'active');
            fill(h.stripe, 50, 'incomplete_expired');
            h.stripe.pageFailsAfter = 1;

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
            expectNothingOpened(h);
            expect(h.stripe.pageCalls).toEqual([['cus_1', 'live', undefined]]);
        });

        it('opens one ordinary paid session for abandoned and canceled history across two pages', async () => {
            const h = harness({ customerId: 'cus_1' });
            fill(h.stripe, 100, 'incomplete_expired');
            fill(h.stripe, 5, 'incomplete');
            fill(h.stripe, 1, 'canceled');

            const response = await handleCheckout(post(), h.deps);

            expect(response.status).toBe(200);
            expect(await body(response)).toMatchObject({ url: expect.any(String) });
            expect(h.stripe.pageCalls).toEqual([
                ['cus_1', 'live', undefined],
                ['cus_1', 'live', 'sub_100'],
            ]);
            expect(h.params).toHaveLength(1);
            expect(h.params[0]?.subscription_data).not.toHaveProperty('trial_period_days');
            expect(h.params[0]?.payment_method_collection).toBeUndefined();
            expect(h.consents).toHaveLength(1);
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.deps.trialEligible).not.toHaveBeenCalled();
            expect(h.attempts.holder).toBeNull();
        });

        it.each([
            [
                'first_page_failed',
                1,
                'stripe_subscription_list_failed',
                'Stripe is down',
                (stripe: FakeStripe): void => {
                    stripe.listFails = true;
                },
            ],
            [
                'page_failed',
                2,
                'stripe_subscription_history_incomplete',
                'page_failed',
                (stripe: FakeStripe): void => {
                    stripe.pageFailsAfter = 1;
                },
            ],
            [
                'repeated_cursor',
                2,
                'stripe_subscription_history_incomplete',
                'repeated_cursor',
                (stripe: FakeStripe): void => {
                    stripe.repeatCursor = true;
                },
            ],
            [
                'page_limit',
                SUBSCRIPTION_HISTORY_MAX_PAGES,
                'stripe_subscription_history_incomplete',
                'page_limit',
                (stripe: FakeStripe): void => {
                    stripe.endless = true;
                },
            ],
        ] as const)(
            'fails closed on paid checkout for inconclusive history (%s) and lets a subsequent clean read proceed',
            async (_label, pages, logCode, messagePart, configure) => {
                const h = harness({ customerId: 'cus_1' });
                fill(h.stripe, 101, 'incomplete_expired');
                configure(h.stripe);

                const refused = await handleCheckout(post(), h.deps);

                expect(refused.status).toBe(502);
                expect(await body(refused)).toMatchObject({ code: 'checkout_unavailable' });
                expect(h.deps.logError).toHaveBeenCalledWith(
                    logCode,
                    expect.objectContaining({ message: expect.stringContaining(messagePart) }),
                );
                expectNothingOpened(h);
                expect(h.stripe.pageCalls).toHaveLength(pages);
                expect(h.stripe.pageCalls.length).toBeLessThanOrEqual(SUBSCRIPTION_HISTORY_MAX_PAGES);

                h.stripe.listFails = false;
                h.stripe.pageFailsAfter = null;
                h.stripe.repeatCursor = false;
                h.stripe.endless = false;
                h.stripe.pageCalls = [];

                const retry = await handleCheckout(post(), h.deps);

                expect(retry.status).toBe(200);
                expect(await body(retry)).toMatchObject({ url: expect.any(String) });
                expect(h.consents).toHaveLength(1);
                expect(h.deps.createSession).toHaveBeenCalledTimes(1);
                expect(h.attempts.holder).toBeNull();
                expect(h.stripe.pageCalls).toEqual([
                    ['cus_1', 'live', undefined],
                    ['cus_1', 'live', 'sub_100'],
                ]);
            },
        );

        it.each([
            [
                'page_failed',
                2,
                (stripe: FakeStripe): void => {
                    stripe.pageFailsAfter = 1;
                },
            ],
            [
                'repeated_cursor',
                2,
                (stripe: FakeStripe): void => {
                    stripe.repeatCursor = true;
                },
            ],
            [
                'page_limit',
                SUBSCRIPTION_HISTORY_MAX_PAGES,
                (stripe: FakeStripe): void => {
                    stripe.endless = true;
                },
            ],
        ] as const)(
            'answers an inconclusive history (%s) with checkout_unavailable and opens nothing',
            async (reason, pages, configure) => {
                const h = harness({ customerId: 'cus_1', trialEligible: true });
                fill(h.stripe, 101, 'incomplete_expired');
                configure(h.stripe);

                const response = await handleCheckout(postTrial(), h.deps);

                expect(response.status).toBe(502);
                expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
                expect(h.deps.logError).toHaveBeenCalledWith(
                    'trial_history_incomplete',
                    expect.objectContaining({ message: expect.stringContaining(reason) }),
                );
                expect(h.deps.trialEligible).not.toHaveBeenCalled();
                expectNothingOpened(h);
                expect(h.stripe.pageCalls).toHaveLength(pages);
                expect(h.stripe.pageCalls.length).toBeLessThanOrEqual(SUBSCRIPTION_HISTORY_MAX_PAGES);
            },
        );
    });

    it.each(['active', 'trialing', 'past_due'])(
        'returns already_subscribed before checking trial history for subscription status %s',
        async (status) => {
            const h = harness({ customerId: 'cus_1' });
            h.stripe.subscriptions.set('sub_previous', 'canceled');
            h.stripe.subscriptions.set('sub_current', status);

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'already_subscribed' });
            expect(h.deps.trialEligible).not.toHaveBeenCalled();
            expect(h.consents).toEqual([]);
            expect(h.attempts.holder).toBeNull();
        },
    );

    it.each(['ledger', 'Stripe'])(
        'refuses a second trial after cancellation before day 14 with only %s history',
        async (history) => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            expect((await handleCheckout(postTrial(), h.deps)).status).toBe(200);
            const subscription = h.stripe.pay('cs_1', 'trialing');
            h.stripe.subscriptions.set(subscription, 'canceled');
            if (history === 'ledger') {
                h.stripe.subscriptions.clear();
                vi.mocked(h.deps.trialEligible).mockResolvedValue({ ok: true, eligible: false });
            }

            const response = await handleCheckout(postTrial(), h.deps);

            expect(response.status).toBe(409);
            expect(await body(response)).toEqual(TRIAL_UNAVAILABLE);
            expect(h.consents).toHaveLength(1);
            expect(h.deps.fetchSession).not.toHaveBeenCalled();
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.attempts.holder).toBeNull();
            expect((await handleCheckout(post(), h.deps)).status).toBe(200);
            expect(h.params[1]?.subscription_data).not.toHaveProperty('trial_period_days');
        },
    );

    it('refuses with 409 trial_unavailable and records nothing when trialEligible is false, and fails closed with 502 on read failure', async () => {
        const ineligible = harness({ customerId: 'cus_1', trialEligible: false });
        const response = await handleCheckout(postTrial(), ineligible.deps);

        expect(response.status).toBe(409);
        expect(await body(response)).toEqual(TRIAL_UNAVAILABLE);
        expect(ineligible.consents).toEqual([]);
        expect(ineligible.deps.fetchSession).not.toHaveBeenCalled();
        expect(ineligible.deps.createSession).not.toHaveBeenCalled();
        expect(ineligible.attempts.holder).toBeNull();

        const failed = harness({ customerId: 'cus_1', trialEligibleFails: true });
        const failureResponse = await handleCheckout(postTrial(), failed.deps);

        expect(failureResponse.status).toBe(502);
        expect(await body(failureResponse)).toMatchObject({ code: 'checkout_unavailable' });
        expect(failed.errors).toEqual(['trial_eligibility_check_failed']);
        expect(failed.consents).toEqual([]);
        expect(failed.deps.createSession).not.toHaveBeenCalled();
        expect(failed.attempts.holder).toBeNull();
    });

    it('separates open paid and trial sessions by purchase key', async () => {
        const h = harness({ customerId: 'cus_1', trialEligible: true });
        const [firstDate, secondDate] = validEndDates();

        const paid = await body(await handleCheckout(post(), h.deps));
        const trial = await body(
            await handleCheckout(
                post({ priceId: 'price_teacher_annual', consent: trialConsentFor('teacherAnnual', 'US', firstDate) }),
                h.deps,
            ),
        );
        const reused = await body(
            await handleCheckout(
                post({ priceId: 'price_teacher_annual', consent: trialConsentFor('teacherAnnual', 'US', firstDate) }),
                h.deps,
            ),
        );

        expect(trial.url).not.toBe(paid.url);
        expect(reused.url).toBe(trial.url);
        expect(h.attempts.priceId).toBe(purchaseKey(PRICE, 'usd', firstDate));
        expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_2']);

        const nextDateTrial = await body(
            await handleCheckout(
                post({ priceId: 'price_teacher_annual', consent: trialConsentFor('teacherAnnual', 'US', secondDate) }),
                h.deps,
            ),
        );
        expect(nextDateTrial.url).not.toBe(trial.url);
        expect(h.attempts.priceId).toBe(purchaseKey(PRICE, 'usd', secondDate));
        expect(h.stripe.openSessions().map((session) => session.id)).toEqual(['cs_3']);

        (h.deps.trialEligible as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, eligible: false });
        const revoked = await handleCheckout(
            post({ priceId: 'price_teacher_annual', consent: trialConsentFor('teacherAnnual', 'US', secondDate) }),
            h.deps,
        );
        expect(revoked.status).toBe(409);
        expect(await body(revoked)).toEqual(TRIAL_UNAVAILABLE);
    });

    it('verifies trial consent byte for byte and records it with auto-renewal-trial-v1 while keeping paid consent on auto-renewal-v1', async () => {
        const endsOn = validEndDates()[0]!;
        const trialHarness = harness({ customerId: 'cus_1', trialEligible: true });
        const trialConsent = trialConsentFor('teacherAnnual', 'DE', endsOn);

        const trialResponse = await handleCheckout(
            post({ priceId: 'price_teacher_annual', consent: trialConsent }),
            trialHarness.deps,
        );

        expect(trialResponse.status).toBe(200);
        expect(trialHarness.consents).toEqual([
            expect.objectContaining({
                id: 'consent-1',
                sessionId: 'cs_1',
                planSlot: 'teacherAnnual',
                currency: 'eur',
                amountMinor: 21000,
                taxInclusive: true,
                wording: trialConsent.text,
                wordingVersion: 'auto-renewal-trial-v1',
            }),
        ]);

        const paidHarness = harness({ customerId: 'cus_1', trialEligible: true });
        const paidResponse = await handleCheckout(post(), paidHarness.deps);

        expect(paidResponse.status).toBe(200);
        expect(paidHarness.consents[0]?.wording).toBe(consentFor('teacherAnnual').text);
        expect(paidHarness.consents[0]?.wordingVersion).toBe('auto-renewal-v1');
    });

    it('refuses missing, malformed, or out-of-window trialEndsOn and mismatched trial wording as 409 consent_outdated before the lock', async () => {
        const h = harness({ customerId: 'cus_1', trialEligible: true });
        const endsOn = validEndDates()[0]!;
        const valid = trialConsentFor('teacherAnnual', 'US', endsOn);

        const invalidConsents = [
            { ...valid, trialEndsOn: undefined },
            { ...valid, trialEndsOn: 20270102 },
            { ...valid, trialEndsOn: '2027-02-30' },
            { ...valid, trialEndsOn: 'not-a-date' },
            { ...valid, trialEndsOn: '2020-01-01' },
            { ...valid, text: consentFor('teacherAnnual').text },
            { ...valid, text: `${valid.text} ` },
        ];

        for (const consent of invalidConsents) {
            const response = await handleCheckout(post({ priceId: 'price_teacher_annual', consent }), h.deps);
            expect(response.status).toBe(409);
            expect(await body(response)).toMatchObject({ code: 'consent_outdated' });
        }

        expect(h.deps.beginAttempt).not.toHaveBeenCalled();
        expect(h.deps.trialEligible).not.toHaveBeenCalled();
        expect(h.deps.createSession).not.toHaveBeenCalled();
        expect(h.consents).toEqual([]);
    });

    describe('trial eligibility matrix', () => {
        const PERIOD_END = new Date(NOW + 20 * 86_400_000).toISOString();
        const PAST_END = new Date(NOW - 20 * 86_400_000).toISOString();

        // `ledgerEligible` stands for what the trial_eligible RPC answers from
        // billing_trials, the subscriptions mirror and completed consents;
        // tests/sql/trial_ledger.sql proves the SQL gives that answer.
        const rows: Array<{
            buyer: string;
            slot: billingTerms.PlanSlot;
            history: {
                running?: Array<{ status: string; current_period_end: string | null }>;
                stripe?: Record<string, string>;
                ledgerEligible: boolean;
            };
            asksLedger: boolean;
            refusal: string | null;
        }> = [
            ...(['teacherMonthly', 'teacherAnnual'] as const).map((slot) => ({
                buyer: 'first-time buyer',
                slot,
                history: { ledgerEligible: true },
                asksLedger: true,
                refusal: null,
            })),
            {
                buyer: 'past trial in the ledger only',
                slot: 'teacherAnnual',
                history: { ledgerEligible: false },
                asksLedger: true,
                refusal: 'trial_unavailable',
            },
            {
                buyer: 'past trial in Stripe only',
                slot: 'teacherMonthly',
                history: { stripe: { sub_trial: 'canceled' }, ledgerEligible: true },
                asksLedger: false,
                refusal: 'trial_unavailable',
            },
            {
                buyer: 'active paid plan in the mirror and Stripe',
                slot: 'teacherAnnual',
                history: {
                    running: [{ status: 'active', current_period_end: PERIOD_END }],
                    stripe: { sub_paid: 'active' },
                    ledgerEligible: false,
                },
                asksLedger: false,
                refusal: 'already_subscribed',
            },
            {
                buyer: 'active paid plan in Stripe before the webhook lands',
                slot: 'teacherMonthly',
                history: { stripe: { sub_paid: 'active' }, ledgerEligible: true },
                asksLedger: false,
                refusal: 'already_subscribed',
            },
            {
                buyer: 'past-due paid plan in the mirror and Stripe',
                slot: 'teacherMonthly',
                history: {
                    running: [{ status: 'past_due', current_period_end: PAST_END }],
                    stripe: { sub_paid: 'past_due' },
                    ledgerEligible: false,
                },
                asksLedger: false,
                refusal: 'already_subscribed',
            },
            {
                buyer: 'cancelled paid plan in Stripe',
                slot: 'teacherAnnual',
                history: { stripe: { sub_paid: 'canceled' }, ledgerEligible: true },
                asksLedger: false,
                refusal: 'trial_unavailable',
            },
            {
                buyer: 'cancelled paid plan in the mirror only',
                slot: 'teacherAnnual',
                history: {
                    running: [{ status: 'canceled', current_period_end: PAST_END }],
                    ledgerEligible: false,
                },
                asksLedger: true,
                refusal: 'trial_unavailable',
            },
            ...(
                ['foundingAnnual', 'personalMonthly', 'personalAnnual', 'academyMonthly', 'academyAnnual'] as const
            ).map((slot) => ({
                buyer: 'first-time buyer on a non-trial slot',
                slot,
                history: { ledgerEligible: true },
                asksLedger: false,
                refusal: 'consent_outdated',
            })),
        ];

        it.each(rows.map((row) => [`${row.buyer}, ${row.slot}: ${row.refusal ?? 'trial'}`, row] as const))(
            '%s',
            async (_, row) => {
                const h = harness({
                    customerId: 'cus_1',
                    running: row.history.running,
                    trialEligible: row.history.ledgerEligible,
                });
                for (const [id, status] of Object.entries(row.history.stripe ?? {})) {
                    h.stripe.subscriptions.set(id, status);
                }

                const response = await handleCheckout(
                    post({ priceId: SLOT_PRICES[row.slot].request, consent: trialConsentFor(row.slot) }),
                    h.deps,
                );

                expect(response.status).toBe(row.refusal === null ? 200 : 409);
                const trialSessions = h.params.filter((p) => p.subscription_data.trial_period_days !== undefined);
                if (row.refusal === null) {
                    expect(trialSessions.map((p) => p.subscription_data.trial_period_days)).toEqual([14]);
                    expect(h.stripe.openSessions()).toHaveLength(1);
                    expect(h.consents).toHaveLength(1);
                } else {
                    expect(await body(response)).toMatchObject({ code: row.refusal });
                    expect(trialSessions).toEqual([]);
                    expect(h.deps.createSession).not.toHaveBeenCalled();
                    expect(h.consents).toEqual([]);
                }
                expect(h.attempts.holder).toBeNull();
                expect(vi.mocked(h.deps.trialEligible).mock.calls.length).toBe(row.asksLedger ? 1 : 0);
            },
        );
    });

    describe('overlapping trial checkouts for one buyer', () => {
        const trialFor = (slot: 'teacherMonthly' | 'teacherAnnual') => () =>
            post({ priceId: SLOT_PRICES[slot].request, consent: trialConsentFor(slot) });
        const paidAnnual = () => post();

        it.each([
            ['the same trial twice', trialFor('teacherAnnual'), trialFor('teacherAnnual')],
            ['a monthly trial over an annual trial', trialFor('teacherAnnual'), trialFor('teacherMonthly')],
            ['a paid checkout over a trial', trialFor('teacherAnnual'), paidAnnual],
            ['a trial over a paid checkout', paidAnnual, trialFor('teacherAnnual')],
        ])('refuses %s while the first is inside the flow, leaving one payable session', async (_, first, second) => {
            const gate = latch();
            const h = harness({ customerId: 'cus_1', trialEligible: true, pauseBeforeCreate: gate });

            const firstResponse = handleCheckout(first(), h.deps);
            await gate.arrived;
            const secondResponse = await handleCheckout(second(), h.deps);

            expect(secondResponse.status).toBe(409);
            expect(await body(secondResponse)).toMatchObject({ code: 'checkout_in_progress' });
            gate.release();
            expect((await firstResponse).status).toBe(200);

            expect(h.stripe.sessions).toHaveLength(1);
            expect(h.stripe.openSessions()).toHaveLength(1);
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.consents).toHaveLength(1);
            expect(h.attempts.holder).toBeNull();
        });

        it('refuses a second trial once the first is paid but its webhook has not landed', async () => {
            const h = harness({ customerId: 'cus_1', trialEligible: true });
            expect((await handleCheckout(trialFor('teacherAnnual')(), h.deps)).status).toBe(200);
            h.stripe.pay('cs_1', 'trialing');
            vi.mocked(h.deps.trialEligible).mockClear();

            const second = await handleCheckout(trialFor('teacherMonthly')(), h.deps);

            expect(second.status).toBe(409);
            expect(await body(second)).toMatchObject({ code: 'already_subscribed' });
            expect(h.deps.trialEligible).not.toHaveBeenCalled();
            expect(h.deps.createSession).toHaveBeenCalledTimes(1);
            expect(h.stripe.openSessions()).toEqual([]);
            expect(h.stripe.subscriptions.size).toBe(1);
            expect(h.consents).toHaveLength(1);
        });
    });
});

describe('stripe-checkout/index.ts is wiring only', () => {
    const source = readFileSync(resolve(process.cwd(), 'supabase/functions/stripe-checkout/index.ts'), 'utf8');

    it('runs the flow this file tests, and makes no decisions of its own', () => {
        expect(source).toMatch(/import \{[^}]*handleCheckout[^}]*\} from '\.\.\/_shared\/checkoutFlow\.ts';/);
        expect(source).toMatch(/Deno\.serve\(\(req\) =>\s*\n\s*handleCheckout\(req, \{/);
        // Every refusal and every ordering decision belongs to the flow; the
        // handler keeping one of its own is how the two drift apart.
        expect(source).not.toMatch(/holdsRunningSubscription\(/);
        expect(source).not.toMatch(/already_subscribed/);
    });

    it('expires open sessions through the helper delete-account shares', () => {
        expect(source).toContain('expireOpenCheckoutSessions');
        // And one session by id, for the orphan of a create that lost its lease:
        // expiring that buyer's open sessions would kill the live one too.
        expect(source).toContain('expireCheckoutSession');
    });

    it('takes the cross-isolate lock through the RPCs that hold it', () => {
        expect(source).toContain('begin_checkout_attempt');
        expect(source).toContain('stage_checkout_attempt');
        expect(source).toContain('finish_checkout_attempt');
        expect(source).toContain('release_checkout_attempt');
        expect(source).toContain('CHECKOUT_ATTEMPT_STALE_AFTER');
    });

    it('discards a staged key through finish_checkout_attempt with nothing to remember', () => {
        // No migration of its own: the discard is the record statement with no
        // attempt, no price and no session, under the same lease scoping. A
        // reader of the SQL sees only finish_checkout_attempt, so the nulls are
        // asserted here.
        expect(source).toMatch(/p_attempt_id: null,\s*\n\s*p_price_id: null,\s*\n\s*p_session_id: null,/);
    });

    it('checks trial eligibility in the checkout mode and fails closed on RPC errors and malformed answers', () => {
        const lookup = source.slice(source.indexOf('trialEligible:'), source.indexOf('fetchSession:'));
        expect(lookup).toContain("billing(mode).admin.rpc('trial_eligible',");
        expect(lookup).toContain('p_user: userId');
        expect(lookup).toContain('p_modes: [mode]');
        expect(lookup).toMatch(/if \(error \|\| typeof data !== 'boolean'\) \{\s*return \{ ok: false,/);
        expect(lookup).toContain('return { ok: true, eligible: data }');
        expect(lookup).toMatch(/catch \(error\) \{\s*return \{ ok: false, error \}/);
    });
});

describe('stripe-checkout body cap', () => {
    it('answers 413 to a chunked body past the control cap, before Stripe is called', async () => {
        expect(BODY_MAX_BYTES).toBe(CONTROL_BODY_MAX_BYTES);
        const h = harness();
        const response = await handleCheckout(
            chunkedJson({ priceId: 'price_teacher_annual' }, BODY_MAX_BYTES + 1, {
                url: 'https://edge.test/functions/v1/stripe-checkout',
                headers: { Origin: 'https://cleffy.io', Authorization: 'Bearer jwt' },
            }),
            h.deps,
        );
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual(PAYLOAD_TOO_LARGE);
        expect(h.params).toHaveLength(0);
    });

    it('refuses a JSON body that is not an object', async () => {
        const h = harness();
        expect((await handleCheckout(post(null), h.deps)).status).toBe(400);
        expect((await handleCheckout(post([1, 2]), h.deps)).status).toBe(400);
    });
});

describe('Keep Teacher: a free-access grant charges first at its end', () => {
    const DAY = 86_400_000;
    const grantConsentFor = (endsAtMs: number, chargeOn = billingTerms.acceptedChargeDates(endsAtMs)[0]!) => ({
        accepted: true,
        country: 'US',
        firstChargeOn: chargeOn,
        text: billingTerms.grantConsentText(billingTerms.purchaseTermsFor('teacherMonthly', 'usd'), chargeOn),
    });
    const postGrant = (endsAtMs: number) =>
        post({ priceId: 'price_teacher_monthly', consent: grantConsentFor(endsAtMs) });

    it('grant holder with 30 days left: trial_end is the grant end, payment_method_collection always, no trial_period_days', async () => {
        const endsAtMs = NOW + 30 * DAY;
        const chargeOn = billingTerms.acceptedChargeDates(endsAtMs)[0]!;
        const h = harness({ customerId: 'cus_1', grantEndsAtMs: endsAtMs });

        const response = await handleCheckout(postGrant(endsAtMs), h.deps);

        expect(response.status).toBe(200);
        expect(h.params[0]?.subscription_data).toEqual({
            metadata: { user_id: USER, consent_id: 'consent-1', first_charge: 'grant_end', first_charge_on: chargeOn },
            trial_end: Math.floor(endsAtMs / 1000),
        });
        expect('trial_period_days' in (h.params[0]?.subscription_data ?? {})).toBe(false);
        expect(h.params[0]?.payment_method_collection).toBe('always');
        expect(h.params[0]?.custom_text.submit.message).toBe(
            billingTerms.grantCheckoutSubmitMessage(billingTerms.purchaseTermsFor('teacherMonthly', 'usd'), chargeOn),
        );
        expect(h.deps.trialEligible).not.toHaveBeenCalled();
        expect(h.consents[0]).toMatchObject({
            wording: grantConsentFor(endsAtMs).text,
            wordingVersion: billingTerms.GRANT_CONSENT_WORDING_VERSION,
        });
    });

    it('grant holder with 1 day left: params carry neither trial_end nor trial_period_days', async () => {
        const h = harness({ customerId: 'cus_1', grantEndsAtMs: NOW + DAY });

        const response = await handleCheckout(
            post({ priceId: 'price_teacher_monthly', consent: consentFor('teacherMonthly') }),
            h.deps,
        );

        expect(response.status).toBe(200);
        expect(h.params[0]?.subscription_data).toEqual({ metadata: { user_id: USER, consent_id: 'consent-1' } });
        expect('payment_method_collection' in (h.params[0] ?? {})).toBe(false);
        expect(h.consents[0]?.wordingVersion).toBe(billingTerms.CONSENT_WORDING_VERSION);
    });

    it('two attempts whose grant end dates differ stage different paramsHash values', async () => {
        const first = NOW + 30 * DAY;
        const second = NOW + 60 * DAY;
        const h = harness({ customerId: 'cus_1', grantEndsAtMs: first });

        expect((await handleCheckout(postGrant(first), h.deps)).status).toBe(200);
        h.deps.accessGrantEnd = vi.fn(async () => ({ ok: true as const, endsAtMs: second }));
        expect((await handleCheckout(postGrant(second), h.deps)).status).toBe(200);

        const hashes = vi.mocked(h.deps.stageAttempt).mock.calls.map((call) => call[3].paramsHash);
        expect(hashes).toHaveLength(2);
        expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
        expect(hashes[1]).not.toBe(hashes[0]);
        expect(h.params.map((p) => p.subscription_data.trial_end)).toEqual([
            Math.floor(first / 1000),
            Math.floor(second / 1000),
        ]);
    });

    it('opens a new checkout when a retry agrees to a different local charge date for the same grant end (f-2)', async () => {
        const endsAtMs = NOW + 30 * DAY;
        const [first, second] = billingTerms.acceptedChargeDates(endsAtMs);
        const h = harness({ customerId: 'cus_1', grantEndsAtMs: endsAtMs });
        const grantPost = (chargeOn: string) =>
            post({ priceId: 'price_teacher_monthly', consent: grantConsentFor(endsAtMs, chargeOn) });

        expect((await handleCheckout(grantPost(first!), h.deps)).status).toBe(200);
        expect((await handleCheckout(grantPost(first!), h.deps)).status).toBe(200);
        expect(h.deps.createSession).toHaveBeenCalledTimes(1);

        expect((await handleCheckout(grantPost(second!), h.deps)).status).toBe(200);
        expect(h.deps.createSession).toHaveBeenCalledTimes(2);
        expect(h.params[1]?.subscription_data.metadata.first_charge_on).toBe(second);
        expect(h.params[1]?.custom_text.submit.message).toBe(
            billingTerms.grantCheckoutSubmitMessage(billingTerms.purchaseTermsFor('teacherMonthly', 'usd'), second!),
        );
        expect(h.stripe.openSessions()).toHaveLength(1);
    });

    it('refuses a live grant holder whose consent is not the grant wording for the grant end', async () => {
        const endsAtMs = NOW + 30 * DAY;
        const wrongDay = billingTerms.acceptedChargeDates(endsAtMs + 3 * DAY)[0]!;
        const refusals = [
            consentFor('teacherMonthly'),
            grantConsentFor(endsAtMs, wrongDay),
            { ...grantConsentFor(endsAtMs), trial: true, trialEndsOn: billingTerms.acceptedTrialEndDates(NOW)[0] },
        ];
        for (const consent of refusals) {
            const h = harness({ customerId: 'cus_1', grantEndsAtMs: endsAtMs, trialEligible: true });
            const response = await handleCheckout(post({ priceId: 'price_teacher_monthly', consent }), h.deps);
            expect(response.status).toBe(409);
            expect(await body(response)).toEqual(CONSENT_OUTDATED);
            expect(h.deps.createSession).not.toHaveBeenCalled();
            expect(h.consents).toEqual([]);
        }
    });

    it('refuses grant wording from a caller with no live grant', async () => {
        const h = harness({ customerId: 'cus_1' });

        const response = await handleCheckout(postGrant(NOW + 30 * DAY), h.deps);

        expect(response.status).toBe(409);
        expect(await body(response)).toEqual(CONSENT_OUTDATED);
        expect(h.deps.beginAttempt).not.toHaveBeenCalled();
    });

    it('answers checkout_unavailable when the grant cannot be read', async () => {
        const h = harness({ customerId: 'cus_1', grantFails: true });

        const response = await handleCheckout(post(), h.deps);

        expect(response.status).toBe(502);
        expect(await body(response)).toMatchObject({ code: 'checkout_unavailable' });
        expect(h.errors).toEqual(['access_grant_read_failed']);
        expect(h.deps.beginAttempt).not.toHaveBeenCalled();
    });
});

describe('trial checkout across local midnight', () => {
    const DAY_MS = 86_400_000;
    const MINUTE_MS = 60_000;

    interface DeliveredEmail {
        to: string[];
        subject: string;
        text: string;
        html: string;
    }

    interface TrialFlowOptions {
        slot?: 'teacherMonthly' | 'teacherAnnual';
        consentAtMs: number;
        completedAtMs: number;
        endsOn: string;
        timeZone?: string;
        liveSnapshot?: Partial<TrialSubscriptionSnapshot>;
    }

    interface TrialAgreementCheck {
        consentAtMs: number;
        consentedEndsOn: string;
        timeZone: string;
        subTrialEndMs: number;
        reminderSendAtMs: number;
        startedEmail: DeliveredEmail;
        reminderEmail: DeliveredEmail;
    }

    const localDateInZone = (epochMs: number, timeZone: string): string => {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(new Date(epochMs));
        const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
        return `${read('year').padStart(4, '0')}-${read('month').padStart(2, '0')}-${read('day').padStart(2, '0')}`;
    };

    const trialConsent = (slot: 'teacherMonthly' | 'teacherAnnual', endsOn: string, timeZone?: string) => ({
        accepted: true,
        country: 'US',
        trial: true,
        trialEndsOn: endsOn,
        text: billingTerms.trialConsentText(billingTerms.purchaseTermsFor(slot, 'usd'), endsOn),
        ...(timeZone !== undefined ? { timeZone } : {}),
    });

    const completeTrialSession = (params: CheckoutSessionParams, completedAtMs: number) => {
        const trialStartSec = Math.floor(completedAtMs / 1000);
        const trialEndSec =
            typeof params.subscription_data.trial_end === 'number'
                ? params.subscription_data.trial_end
                : trialStartSec + (params.subscription_data.trial_period_days ?? 0) * 86_400;
        return {
            id: 'sub_trial_1',
            status: 'trialing',
            customer: params.customer,
            trial_start: trialStartSec,
            trial_end: trialEndSec,
            metadata: params.subscription_data.metadata,
            items: { data: [{ price: { id: params.line_items[0]!.price } }] },
        };
    };

    const runOutboxDelivery = async (
        entries: ReturnType<typeof purchaseMailsFor>,
        completedAtMs: number,
        initialSnapshot: TrialSubscriptionSnapshot,
        liveSnapshot?: Partial<TrialSubscriptionSnapshot>,
    ) => {
        interface StoredMail extends OutboxRow {
            status: 'pending' | 'sent';
            dedupeKey: string;
            dueAt: number;
            claimedUntil: number | null;
        }

        const resend = new FakeResend();
        const budgetCounts = new Map<string, number>();
        const rows: StoredMail[] = [];
        let clock = completedAtMs;
        let tokens = 0;
        let currentSnapshot: TrialSubscriptionSnapshot = { ...initialSnapshot };

        const enqueue = (
            kind: OutboxRow['kind'],
            dedupeKey: string,
            mode: 'test' | 'live',
            payload: Record<string, unknown>,
            sendAt?: string,
        ) => {
            const existing = rows.find((row) => row.kind === kind && row.dedupeKey === dedupeKey);
            if (existing) {
                return existing.id;
            }
            const id = `mail-${rows.length + 1}`;
            rows.push({
                id,
                kind,
                mode,
                dedupeKey,
                payload: { ...payload },
                attempts: 0,
                claimToken: '',
                createdAt: new Date(clock).toISOString(),
                linkExpiresAt: null,
                status: 'pending',
                dueAt: sendAt ? Date.parse(sendAt) : clock,
                claimedUntil: null,
            });
            return id;
        };

        for (const entry of entries) {
            enqueue(
                entry.kind,
                entry.dedupeKey,
                'live',
                entry.payload as unknown as Record<string, unknown>,
                entry.sendAt,
            );
        }

        const mailDeps: TrialReminderDeps = {
            checkRateLimit: async (key, limit) => {
                const used = budgetCounts.get(key) ?? 0;
                if (used >= limit) {
                    return { ok: false, retryAfterSec: 120 };
                }
                budgetCounts.set(key, used + 1);
                return { ok: true };
            },
            refundRateLimit: async (key) => {
                budgetCounts.set(key, Math.max(0, (budgetCounts.get(key) ?? 0) - 1));
            },
            mailBudget: {
                hour: mailLimit('billingConfirmation', 'hour'),
                day: mailLimit('billingConfirmation', 'day'),
            },
            emailOfUser: async () => 'ada@example.com',
            recipientOfUser: async () => ({ email: 'ada@example.com', firstName: 'Ada' }),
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
            slotForPrice: (priceId) => LIVE_TO_SLOT.get(priceId) ?? null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription: async () => ({ ...currentSnapshot }),
            scheduleMail: async (kind, dedupeKey, mode, payload, sendAt) =>
                enqueue(kind, dedupeKey, mode, payload, sendAt),
            savePayload: async (claimed, payload) => {
                const row = rows.find((candidate) => candidate.id === claimed.id);
                if (!row || row.status !== 'pending' || row.claimToken !== claimed.claimToken) {
                    return false;
                }
                row.payload = { ...payload };
                return true;
            },
            terms: billingTerms,
            legalVersions: LEGAL_VERSIONS,
            log: () => {},
        };

        const outboxDeps: OutboxDeps = {
            retryDelayMs,
            claim: async (limit) =>
                rows
                    .filter(
                        (row) =>
                            row.status === 'pending' &&
                            row.dueAt <= clock &&
                            (row.claimedUntil === null || row.claimedUntil < clock),
                    )
                    .slice(0, limit)
                    .map((row) => {
                        row.claimToken = `claim-${++tokens}`;
                        row.claimedUntil = clock + 2 * MINUTE_MS;
                        row.attempts += 1;
                        return { ...row, payload: { ...row.payload } };
                    }),
            settle: async (claimed, delivery: Delivery, retryAfterMs) => {
                const row = rows.find((candidate) => candidate.id === claimed.id);
                if (!row || row.claimToken !== claimed.claimToken) {
                    return false;
                }
                if (delivery.outcome === 'sent') {
                    row.status = 'sent';
                    row.claimedUntil = null;
                } else if (delivery.outcome === 'retry') {
                    row.claimedUntil = null;
                    row.dueAt = clock + retryAfterMs;
                } else {
                    const index = rows.indexOf(row);
                    if (index >= 0) {
                        rows.splice(index, 1);
                    }
                }
                return true;
            },
            deliver: (row) =>
                row.kind === 'trial_ending_reminder'
                    ? deliverTrialReminder(mailDeps, row)
                    : deliverTrialStarted(mailDeps, row),
            log: () => {},
            logError: () => {},
        };

        const startedDrain = await drainBillingMail(outboxDeps);
        const reminderEntry = entries.find((entry) => entry.kind === 'trial_ending_reminder');
        const reminderSendAtMs = Date.parse(reminderEntry!.sendAt!);
        if (liveSnapshot) {
            currentSnapshot = { ...currentSnapshot, ...liveSnapshot };
        }
        clock = reminderSendAtMs - 1;
        const beforeDueDrain = await drainBillingMail(outboxDeps);
        clock = reminderSendAtMs;
        const reminderDrain = await drainBillingMail(outboxDeps);

        const parseDelivered = (index: number): DeliveredEmail | undefined => {
            const raw = resend.delivered[index]?.body;
            return raw ? (JSON.parse(raw) as DeliveredEmail) : undefined;
        };

        return {
            reminderEntry: reminderEntry!,
            reminderSendAtMs,
            startedDrain,
            beforeDueDrain,
            reminderDrain,
            startedEmail: parseDelivered(0)!,
            reminderEmail: parseDelivered(1),
            resend,
            budgetCounts,
        };
    };

    const runTrialCheckoutFlow = async (options: TrialFlowOptions) => {
        const slot = options.slot ?? 'teacherMonthly';
        const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => options.consentAtMs });
        const response = await handleCheckout(
            post({
                priceId: SLOT_PRICES[slot].request,
                consent: trialConsent(slot, options.endsOn, options.timeZone),
            }),
            h.deps,
        );
        expect(response.status).toBe(200);

        const sessionParams = h.params[0]!;
        const sub = completeTrialSession(sessionParams, options.completedAtMs);
        const event = {
            id: 'evt_trial_midnight',
            type: 'checkout.session.completed',
            created: Math.floor(options.completedAtMs / 1000),
            data: { object: {} },
        };
        const session = {
            id: 'cs_1',
            created: Math.floor(options.completedAtMs / 1000),
            currency: 'usd',
            amount_total: 0,
            customer_details: { address: { country: 'US' } },
            metadata: sessionParams.metadata,
        };
        const notice = purchaseNoticeFrom(event, session, sub, USER);
        expect(notice).not.toBeNull();

        const recurringAmountMinor = billingTerms.PLAN_PRICES[slot].usd;
        const entries = purchaseMailsFor({
            ...notice!,
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
            recurringAmountMinor,
        });
        const delivery = await runOutboxDelivery(
            entries,
            options.completedAtMs,
            {
                status: 'trialing',
                cancelling: false,
                trialEnd: notice!.trialEnd!,
                priceId: sessionParams.line_items[0]!.price,
                amountMinor: recurringAmountMinor,
                cardLast4: '4242',
            },
            options.liveSnapshot,
        );

        return {
            consentAtMs: options.consentAtMs,
            consentedEndsOn: options.endsOn,
            timeZone: options.timeZone,
            consentRecord: h.consents[0]!,
            sessionParams,
            subTrialEndMs: sub.trial_end * 1000,
            notice: notice!,
            ...delivery,
        };
    };

    const assertTrialTermsAgree = (outcome: TrialAgreementCheck) => {
        const expectedEnd = billingTerms.formatTrialDate(outcome.consentedEndsOn);
        const expectedCharge = billingTerms.formatChargeDate(outcome.consentedEndsOn);
        const expectedRemindIso = billingTerms.trialRemindOn(outcome.consentedEndsOn);
        const expectedRemind = billingTerms.formatTrialDate(expectedRemindIso);
        const expectedWeekday = billingTerms.formatTrialWeekdayDate(Date.parse(`${outcome.consentedEndsOn}T00:00:00Z`));
        const firstCronTickMs = Math.ceil(outcome.reminderSendAtMs / MINUTE_MS) * MINUTE_MS;

        expect({
            trialEndLocalDate: localDateInZone(outcome.subTrialEndMs, outcome.timeZone),
            reminderLocalDate: localDateInZone(outcome.reminderSendAtMs, outcome.timeZone),
            firstCronTickLocalDate: localDateInZone(firstCronTickMs, outcome.timeZone),
        }).toEqual({
            trialEndLocalDate: outcome.consentedEndsOn,
            reminderLocalDate: expectedRemindIso,
            firstCronTickLocalDate: expectedRemindIso,
        });
        expect(outcome.subTrialEndMs).toBeGreaterThanOrEqual(outcome.consentAtMs + billingTerms.TRIAL_DAYS * DAY_MS);
        expect(outcome.reminderSendAtMs).toBeLessThan(outcome.subTrialEndMs);

        expect(outcome.startedEmail.subject).toBe('Your Cleffy Teacher trial has started');
        for (const content of [outcome.startedEmail.text, outcome.startedEmail.html]) {
            expect(content).toContain(`ends on ${expectedEnd}.`);
            expect(content).toContain(`Trial ends: ${expectedCharge}`);
            expect(content).toContain(`Cancel any time before ${expectedEnd}`);
            expect(content).toContain(`reminder on ${expectedRemind}`);
        }

        expect(outcome.reminderEmail.subject).toBe(`Your Cleffy trial ends on ${expectedEnd}`);
        for (const content of [outcome.reminderEmail.text, outcome.reminderEmail.html]) {
            expect(content).toContain(`ends on ${expectedWeekday}.`);
            expect(content).toContain(`cancel before ${expectedEnd}`);
        }
    };

    it('aligns consent, synthetic subscription end, reminder schedule, and rendered emails across LA midnight', async () => {
        const outcome = await runTrialCheckoutFlow({
            consentAtMs: Date.parse('2026-12-20T07:50:00Z'),
            completedAtMs: Date.parse('2026-12-20T08:10:00Z'),
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
        });

        expect(outcome.startedDrain).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
        expect(outcome.beforeDueDrain.claimed).toBe(0);
        expect(outcome.reminderDrain).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
        expect(outcome.consentRecord.wording).toContain('from Jan 2');
        expect(outcome.sessionParams.custom_text.submit.message).toContain('from Jan 2');
        assertTrialTermsAgree({
            ...outcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: outcome.reminderEmail!,
        });
    });

    it('detects stale subscription end, stale reminder instant, mismatched email copy, and shortened trial', async () => {
        const outcome = await runTrialCheckoutFlow({
            consentAtMs: Date.parse('2026-12-20T07:50:00Z'),
            completedAtMs: Date.parse('2026-12-20T08:10:00Z'),
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
        });
        const valid: TrialAgreementCheck = {
            ...outcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: outcome.reminderEmail!,
        };

        assertTrialTermsAgree(valid);
        expect(() => assertTrialTermsAgree({ ...valid, subTrialEndMs: Date.parse('2027-01-03T08:10:00Z') })).toThrow();
        expect(() =>
            assertTrialTermsAgree({ ...valid, reminderSendAtMs: Date.parse('2026-12-31T08:10:00Z') }),
        ).toThrow();
        expect(() =>
            assertTrialTermsAgree({
                ...valid,
                startedEmail: { ...valid.startedEmail, text: valid.startedEmail.text.replaceAll('Jan 2', 'Jan 3') },
            }),
        ).toThrow();
        expect(() =>
            assertTrialTermsAgree({
                ...valid,
                reminderEmail: { ...valid.reminderEmail, html: valid.reminderEmail.html.replaceAll('Jan 2', 'Jan 3') },
            }),
        ).toThrow();
        expect(() => assertTrialTermsAgree({ ...valid, subTrialEndMs: valid.consentAtMs + 13 * DAY_MS })).toThrow();
    });

    it('agrees across checkout, notice, outbox, and rendered emails for same-day LA completion', async () => {
        const outcome = await runTrialCheckoutFlow({
            consentAtMs: Date.parse('2026-12-20T01:00:00Z'),
            completedAtMs: Date.parse('2026-12-20T01:20:00Z'),
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
        });

        assertTrialTermsAgree({
            ...outcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: outcome.reminderEmail!,
        });
    });

    it('requires explicit fresh agreement when a pre-midnight review is submitted after midnight', async () => {
        const afterMidnightMs = Date.parse('2026-12-20T08:10:00Z');
        const h = harness({ customerId: 'cus_1', trialEligible: true, now: () => afterMidnightMs });
        const staleResponse = await handleCheckout(
            post({
                priceId: SLOT_PRICES.teacherMonthly.request,
                consent: trialConsent('teacherMonthly', '2027-01-02', 'America/Los_Angeles'),
            }),
            h.deps,
        );

        expect(staleResponse.status).toBe(409);
        expect(await body(staleResponse)).toMatchObject({ code: 'consent_outdated' });
        expect(h.consents).toEqual([]);
        expect(h.deps.createSession).not.toHaveBeenCalled();

        const freshOutcome = await runTrialCheckoutFlow({
            consentAtMs: afterMidnightMs,
            completedAtMs: Date.parse('2026-12-20T08:20:00Z'),
            endsOn: '2027-01-03',
            timeZone: 'America/Los_Angeles',
        });
        assertTrialTermsAgree({
            ...freshOutcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: freshOutcome.reminderEmail!,
        });
    });

    it('preserves same-instant consent across UTC and America/Los_Angeles', async () => {
        const consentAtMs = Date.parse('2026-12-20T07:50:00Z');
        const completedAtMs = Date.parse('2026-12-20T08:10:00Z');

        const utcOutcome = await runTrialCheckoutFlow({
            consentAtMs,
            completedAtMs,
            endsOn: '2027-01-03',
            timeZone: 'UTC',
        });
        const laOutcome = await runTrialCheckoutFlow({
            consentAtMs,
            completedAtMs,
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
        });

        assertTrialTermsAgree({ ...utcOutcome, timeZone: 'UTC', reminderEmail: utcOutcome.reminderEmail! });
        assertTrialTermsAgree({
            ...laOutcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: laOutcome.reminderEmail!,
        });
    });

    it('renders updated annual plan pricing in the reminder email while preserving the agreed date', async () => {
        const outcome = await runTrialCheckoutFlow({
            slot: 'teacherMonthly',
            consentAtMs: Date.parse('2026-12-20T07:50:00Z'),
            completedAtMs: Date.parse('2026-12-20T08:10:00Z'),
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
            liveSnapshot: { priceId: SLOT_PRICES.teacherAnnual.live, amountMinor: 19_000 },
        });

        assertTrialTermsAgree({
            ...outcome,
            timeZone: 'America/Los_Angeles',
            reminderEmail: outcome.reminderEmail!,
        });
        for (const content of [outcome.startedEmail.text, outcome.startedEmail.html]) {
            expect(content).toContain('$19 + tax');
            expect(content).toContain('monthly');
        }
        for (const content of [outcome.reminderEmail!.text, outcome.reminderEmail!.html]) {
            expect(content).toContain('$190 + tax');
            expect(content).toContain('each year');
            expect(content).not.toContain('$19 + tax');
        }
    });

    it('suppresses the trial reminder and spends no reminder budget when the trial is cancelling', async () => {
        const outcome = await runTrialCheckoutFlow({
            consentAtMs: Date.parse('2026-12-20T07:50:00Z'),
            completedAtMs: Date.parse('2026-12-20T08:10:00Z'),
            endsOn: '2027-01-02',
            timeZone: 'America/Los_Angeles',
            liveSnapshot: { cancelling: true },
        });

        expect(outcome.startedDrain).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
        expect(outcome.reminderDrain).toEqual({ claimed: 1, sent: 0, done: 1, retried: 0 });
        expect(outcome.reminderEmail).toBeUndefined();
        expect(outcome.resend.delivered).toHaveLength(1);
        expect(outcome.budgetCounts.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);
        expect(outcome.budgetCounts.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(1);
    });

    it('preserves legacy trial_period_days and trialEnd - 72h fallback when consent.timeZone is omitted', async () => {
        const outcome = await runTrialCheckoutFlow({
            consentAtMs: Date.parse('2026-12-20T07:50:00Z'),
            completedAtMs: Date.parse('2026-12-20T08:10:00Z'),
            endsOn: '2027-01-02',
        });

        expect(outcome.sessionParams.subscription_data.trial_period_days).toBe(14);
        expect(outcome.sessionParams.subscription_data.trial_end).toBeUndefined();
        expect('buyer_time_zone' in outcome.sessionParams.subscription_data.metadata).toBe(false);
        expect('buyerTimeZone' in outcome.notice).toBe(false);
        expect('buyerTimeZone' in outcome.reminderEntry.payload).toBe(false);
        expect(outcome.reminderSendAtMs).toBe(outcome.subTrialEndMs - 3 * DAY_MS);
        expect(outcome.reminderEmail!.subject).toBe('Your Cleffy trial ends on Jan 2');
        for (const content of [outcome.startedEmail.text, outcome.startedEmail.html]) {
            expect(content).toContain('ends on Jan 2.');
            expect(content).toContain('Trial ends: Jan 2, 2027');
        }
        for (const content of [outcome.reminderEmail!.text, outcome.reminderEmail!.html]) {
            expect(content).toContain('ends on Saturday, Jan 2.');
            expect(content).toContain('cancel before Jan 2');
        }

        const missingChargeEntries = purchaseMailsFor({
            ...outcome.notice,
            firstChargeOn: null,
            termsVersion: LEGAL_VERSIONS.terms,
            refundsVersion: LEGAL_VERSIONS.refunds,
            recurringAmountMinor: billingTerms.PLAN_PRICES.teacherMonthly.usd,
        });
        const utcFallback = await runOutboxDelivery(missingChargeEntries, Date.parse('2026-12-20T08:10:00Z'), {
            status: 'trialing',
            cancelling: false,
            trialEnd: outcome.notice.trialEnd!,
            priceId: outcome.sessionParams.line_items[0]!.price,
            amountMinor: billingTerms.PLAN_PRICES.teacherMonthly.usd,
            cardLast4: '4242',
        });
        expect(utcFallback.reminderSendAtMs).toBe(outcome.subTrialEndMs - 3 * DAY_MS);
        expect(utcFallback.reminderEmail!.subject).toBe('Your Cleffy trial ends on Jan 3');
        for (const content of [utcFallback.reminderEmail!.text, utcFallback.reminderEmail!.html]) {
            expect(content).toContain('ends on Sunday, Jan 3.');
            expect(content).toContain('cancel before Jan 3');
        }
    });

    it.each([
        [
            'Pacific/Auckland (positive offset)',
            'Pacific/Auckland',
            '2026-12-19T10:50:00Z',
            '2026-12-19T11:10:00Z',
            '2027-01-02',
        ],
        [
            'America/Los_Angeles spring-forward DST',
            'America/Los_Angeles',
            '2027-03-01T07:30:00Z',
            '2027-03-01T08:10:00Z',
            '2027-03-15',
        ],
        [
            'America/Los_Angeles fall-back DST',
            'America/Los_Angeles',
            '2027-10-27T06:50:00Z',
            '2027-10-27T07:10:00Z',
            '2027-11-09',
        ],
        ['Europe/London fall-back DST', 'Europe/London', '2027-10-19T22:50:00Z', '2027-10-19T23:10:00Z', '2027-11-02'],
    ])(
        'keeps end date, reminder schedule, and rendered emails aligned in %s',
        async (_label, timeZone, consentIso, completedIso, endsOn) => {
            const outcome = await runTrialCheckoutFlow({
                consentAtMs: Date.parse(consentIso),
                completedAtMs: Date.parse(completedIso),
                endsOn,
                timeZone,
            });

            assertTrialTermsAgree({
                ...outcome,
                timeZone,
                reminderEmail: outcome.reminderEmail!,
            });
        },
    );
});
