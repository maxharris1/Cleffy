import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountPage } from '@/features/account/AccountPage';
import type * as SessionModule from '@/features/auth/session';
import { CheckoutReview } from '@/features/billing/CheckoutReview';
import { TrialEndingBanner } from '@/features/billing/TrialEndingBanner';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import type { EntitlementQuote, Entitlements } from '@/types/database';

import {
    type Delivery,
    deliverTrialReminder,
    deliverTrialStarted,
    drainBillingMail,
    type OutboxDeps,
    type OutboxRow,
    type PurchaseMail,
    purchaseMailsFor,
    type TrialReminderDeps,
    type TrialSubscriptionSnapshot,
} from '../../supabase/functions/_shared/billingOutbox';
import * as billingTerms from '../../supabase/functions/_shared/billingTerms';
import {
    type CheckoutDeps,
    type CheckoutSessionParams,
    type ConsentRecord,
    handleCheckout,
} from '../../supabase/functions/_shared/checkoutFlow';
import { LEGAL_VERSIONS } from '../../supabase/functions/_shared/legalVersions';
import { mailLimit } from '../../supabase/functions/_shared/mailBudget';
import { readCappedJson } from '../../supabase/functions/_shared/readCappedJson';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';
import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';
import {
    handleStripeEvent,
    holdsRunningSubscription,
    type PurchaseNotice,
    type StripeEventLike,
    type StripePriceLike,
    type StripeSubscriptionLike,
    type SubscriptionUpsert,
    type WebhookStore,
} from '../../supabase/functions/_shared/stripeEvents';
import { checkOutcome } from '../qa/trialBrowser/harness';
import { FakeBilling } from './fakeBilling';
import { FakeResend } from './fakeResend';

export type BoundaryKind = 'real_local' | 'simulated_boundary' | 'unproven';

export type JourneyStage =
    | 'review'
    | 'checkout'
    | 'webhook'
    | 'plan_change'
    | 'account'
    | 'banner'
    | 'trial_started_mail'
    | 'trial_reminder_mail';

export interface ObservedEntitlements {
    tier: Entitlements['tier'];
    trialRecorded: boolean;
    trialEnd: string | null;
    quoteKnown: boolean;
    renderedTrialSurface: boolean;
}

export interface StageReceipt {
    stage: JourneyStage;
    accountId: string;
    subscriptionId: string | null;
    recipientEmail?: string | null;
    entitlements?: ObservedEntitlements;
    summary: string;
}

export interface ProofBoundaryEntry {
    stage: JourneyStage | 'external';
    assertion: string;
    boundary: BoundaryKind;
    component: string;
    required: boolean;
    summary: string;
}

export interface JourneyVerdict {
    verdict: 'complete' | 'incomplete';
    reasons: string[];
    report: Record<BoundaryKind, ProofBoundaryEntry[]>;
}

export interface EvaluateJourneyVerdictInput {
    expectedAccountId: string;
    expectedSubscriptionId: string | null;
    expectedEmail?: string;
    requiredStages: readonly JourneyStage[];
    receipts: readonly StageReceipt[];
    entries: readonly ProofBoundaryEntry[];
}

export const BASELINE_STAGES: readonly JourneyStage[] = [
    'review',
    'checkout',
    'webhook',
    'account',
    'banner',
    'trial_started_mail',
    'trial_reminder_mail',
];

const POST_CHECKOUT_STAGES: ReadonlySet<JourneyStage> = new Set([
    'webhook',
    'plan_change',
    'account',
    'banner',
    'trial_started_mail',
    'trial_reminder_mail',
]);

export const evaluateJourneyVerdict = (input: EvaluateJourneyVerdictInput): JourneyVerdict => {
    const report: Record<BoundaryKind, ProofBoundaryEntry[]> = {
        real_local: [],
        simulated_boundary: [],
        unproven: [],
    };
    const reasons: string[] = [];
    const executedStages = new Set<JourneyStage>();
    const provenStages = new Set<JourneyStage>();

    for (const entry of input.entries) {
        checkOutcome(entry.summary);
        report[entry.boundary].push(entry);
        if (entry.stage !== 'external') {
            executedStages.add(entry.stage);
            if (entry.boundary === 'real_local' || entry.boundary === 'simulated_boundary') {
                provenStages.add(entry.stage);
            }
        }
        if (entry.required && entry.boundary === 'unproven') {
            reasons.push(`required assertion "${entry.assertion}" (${entry.stage}) is unproven`);
        }
    }

    const receiptsByStage = new Map<JourneyStage, StageReceipt[]>();
    for (const receipt of input.receipts) {
        checkOutcome(receipt.summary);
        const list = receiptsByStage.get(receipt.stage) ?? [];
        list.push(receipt);
        receiptsByStage.set(receipt.stage, list);

        if (receipt.summary.trim().length === 0) {
            reasons.push(`stage "${receipt.stage}" has an empty receipt summary`);
        }
        if (receipt.accountId !== input.expectedAccountId) {
            reasons.push(`stage "${receipt.stage}" account mismatch`);
        }
        if (
            POST_CHECKOUT_STAGES.has(receipt.stage) &&
            (!input.expectedSubscriptionId ||
                !receipt.subscriptionId ||
                receipt.subscriptionId !== input.expectedSubscriptionId)
        ) {
            reasons.push(`stage "${receipt.stage}" subscription mismatch`);
        }
        if (
            input.expectedEmail !== undefined &&
            receipt.recipientEmail !== undefined &&
            receipt.recipientEmail !== input.expectedEmail
        ) {
            reasons.push(`stage "${receipt.stage}" recipient mismatch`);
        }
        if (
            (receipt.stage === 'account' || receipt.stage === 'banner') &&
            receipt.entitlements &&
            (receipt.entitlements.tier !== 'teacher' ||
                !receipt.entitlements.trialRecorded ||
                !receipt.entitlements.trialEnd ||
                !receipt.entitlements.quoteKnown ||
                !receipt.entitlements.renderedTrialSurface)
        ) {
            reasons.push(`stage "${receipt.stage}" did not render an active trial with agreed quote`);
        }
    }

    const missingExecuted = new Set<JourneyStage>();
    for (const stage of executedStages) {
        if (!receiptsByStage.has(stage)) {
            missingExecuted.add(stage);
            reasons.push(`executed stage "${stage}" is missing a receipt`);
        }
    }

    if (input.requiredStages.length === 0) {
        reasons.push('no required stages declared');
    }
    for (const stage of input.requiredStages) {
        if (!receiptsByStage.has(stage) && !missingExecuted.has(stage)) {
            reasons.push(`required stage "${stage}" was skipped`);
        } else if (!provenStages.has(stage)) {
            reasons.push(`required stage "${stage}" lacks proof`);
        }
    }

    return {
        verdict: reasons.length === 0 ? 'complete' : 'incomplete',
        reasons,
        report,
    };
};

const uiState: {
    userId: string;
    email: string;
    displayName: string;
    createdAt: string;
    entitlements: Entitlements | null;
} = {
    userId: 'teacher-1',
    email: 'teacher@example.test',
    displayName: 'Ms. Davis',
    createdAt: '2026-11-01T10:00:00Z',
    entitlements: null,
};

vi.mock('@/features/auth/session', async (importOriginal) => ({
    ...(await importOriginal<typeof SessionModule>()),
    useSession: () => ({
        session: {
            user: {
                id: uiState.userId,
                email: uiState.email,
                created_at: uiState.createdAt,
                user_metadata: { display_name: uiState.displayName },
            },
        },
        loading: false,
        lastEvent: null,
    }),
}));

vi.mock('@/features/billing/useEntitlements', () => ({
    useEntitlements: () => ({
        entitlements: uiState.entitlements,
        loading: false,
        refresh: async () => {},
    }),
}));

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

type TeacherTrialSlot = 'teacherMonthly' | 'teacherAnnual';

const SLOT_PRICES: Record<TeacherTrialSlot, { request: string; live: string }> = {
    teacherMonthly: { request: 'price_teacher_monthly', live: 'price_teacher_monthly_live' },
    teacherAnnual: { request: 'price_teacher_annual', live: 'price_teacher_annual_live' },
};

const REQUEST_TO_LIVE = new Map(Object.values(SLOT_PRICES).map((p) => [p.request, p.live]));
const LIVE_TO_SLOT = new Map(
    (Object.entries(SLOT_PRICES) as Array<[TeacherTrialSlot, { live: string }]>).map(([slot, p]) => [p.live, slot]),
);
const PRICE_TIERS = {
    [SLOT_PRICES.teacherMonthly.live]: 'teacher',
    [SLOT_PRICES.teacherAnnual.live]: 'teacher',
} as const;

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const withTimeZone = <T>(zone: string, fn: () => T): T => {
    const prior = process.env.TZ;
    vi.stubEnv('TZ', zone);
    try {
        return fn();
    } finally {
        vi.stubEnv('TZ', prior);
    }
};

interface StoredConsent extends ConsentRecord {
    id: string;
    sessionId: string | null;
    subscriptionId: string | null;
    billingCountry: string | null;
}

interface StoredOutboxRow extends OutboxRow {
    dedupeKey: string;
    status: 'pending' | 'sent';
    dueAt: number;
    claimedUntil: number | null;
}

export interface TrialScenarioConfig {
    accountId?: string;
    accountLabel?: string;
    subscriptionId?: string;
    subscriptionLabel?: string;
    customerId?: string;
    email?: string;
    displayName?: string;
    slot?: TeacherTrialSlot;
    country?: string;
    timeZone?: string;
    startIso?: string;
    cardLast4?: string;
}

type ResolvedScenarioConfig = Required<TrialScenarioConfig>;

const DEFAULTS: ResolvedScenarioConfig = {
    accountId: '00000000-0000-4000-8000-000000000101',
    accountLabel: 'acct-1',
    subscriptionId: 'sub_trial_1',
    subscriptionLabel: 'sub-1',
    customerId: 'cus_trial_1',
    email: 'teacher@example.test',
    displayName: 'Ms. Davis',
    slot: 'teacherAnnual',
    country: 'US',
    timeZone: 'America/New_York',
    startIso: '2026-12-01T15:00:00.000Z',
    cardLast4: '4242',
};

export class TrialAgreementHarness {
    readonly config: ResolvedScenarioConfig;
    readonly billing: FakeBilling;
    readonly resend = new FakeResend();
    readonly claimedEvents = new Set<string>();
    readonly customers = new Map<string, string>();
    readonly users = new Map<string, { email: string; displayName: string }>();
    readonly consents = new Map<string, StoredConsent>();
    readonly subscriptions = new Map<string, SubscriptionUpsert>();
    readonly trials: Array<{ userId: string; subscriptionId: string; trialStartIso: string; trialEndIso: string }> = [];
    readonly outbox: StoredOutboxRow[] = [];
    readonly receipts: StageReceipt[] = [];
    readonly entries: ProofBoundaryEntry[] = [];

    trialEndsOn: string | null = null;
    consentText: string | null = null;
    sessionId: string | null = null;
    sessionParams: CheckoutSessionParams | null = null;
    reviewHtml = '';
    accountHtml = '';
    bannerHtml = '';

    private webhookRan = false;
    private remoteSub: StripeSubscriptionLike | null = null;
    private planChangeSeq = 0;
    private claimSeq = 0;
    private consentSeq = 0;
    private outboxSeq = 0;
    private attemptSeq = 0;

    constructor(overrides: TrialScenarioConfig = {}) {
        this.config = { ...DEFAULTS, ...overrides };
        this.users.set(this.config.accountId, {
            email: this.config.email,
            displayName: this.config.displayName,
        });
        this.billing = new FakeBilling({ now: new Date(this.config.startIso) });
        this.setClock(Date.parse(this.config.startIso));
    }

    setClock(epochMs: number): void {
        vi.setSystemTime(epochMs);
        this.billing.now = new Date(epochMs);
    }

    recordReceipt(receipt: StageReceipt): void {
        checkOutcome(receipt.summary);
        this.receipts.push(receipt);
    }

    recordBoundary(entry: ProofBoundaryEntry): void {
        checkOutcome(entry.summary);
        this.entries.push(entry);
    }

    runReview(): { trialEndsOn: string; consentText: string; html: string } {
        const { accountId, accountLabel, slot, country, timeZone, startIso } = this.config;
        this.setClock(Date.parse(startIso));

        const { trialEndsOn, consentText, html } = withTimeZone(timeZone, () => {
            const endsOn = billingTerms.trialEndsOnFor(new Date(this.billing.now.getTime()));
            const terms = billingTerms.purchaseTermsFor(slot, billingTerms.currencyForCountry(country));
            const text = billingTerms.trialConsentText(terms, endsOn);
            const markup = renderToStaticMarkup(
                createElement(CheckoutReview, {
                    slot,
                    country,
                    onCountryChange: () => {},
                    trialEndsOn: endsOn,
                    onConfirm: () => {},
                    onBack: () => {},
                    busy: false,
                    error: null,
                }),
            );
            return { trialEndsOn: endsOn, consentText: text, html: markup };
        });

        if (!html.includes(consentText)) {
            throw new Error('CheckoutReview markup did not include the expected trial consent text');
        }

        this.trialEndsOn = trialEndsOn;
        this.consentText = consentText;
        this.reviewHtml = html;

        this.recordReceipt({
            stage: 'review',
            accountId,
            subscriptionId: null,
            summary: `${accountLabel} reviewed ${slot} ${country} trial ending ${trialEndsOn}`,
        });
        this.recordBoundary({
            stage: 'review',
            assertion: 'CheckoutReview renders trial terms and consent',
            boundary: 'real_local',
            component: 'CheckoutReview',
            required: true,
            summary: `${accountLabel} rendered pre-checkout review`,
        });

        return { trialEndsOn, consentText, html };
    }

    browseRegion(country: string): { html: string } {
        const { accountId, accountLabel, slot, timeZone } = this.config;
        const html = withTimeZone(timeZone, () => {
            const endsOn = this.trialEndsOn ?? billingTerms.trialEndsOnFor(new Date(this.billing.now.getTime()));
            return renderToStaticMarkup(
                createElement(CheckoutReview, {
                    slot,
                    country,
                    onCountryChange: () => {},
                    trialEndsOn: endsOn,
                    onConfirm: () => {},
                    onBack: () => {},
                    busy: false,
                    error: null,
                }),
            );
        });

        this.recordReceipt({
            stage: 'review',
            accountId,
            subscriptionId: null,
            summary: `${accountLabel} browsed ${slot} ${country} review without changing agreement`,
        });
        this.recordBoundary({
            stage: 'review',
            assertion: 'CheckoutReview renders browsed region pricing without mutating the active agreement',
            boundary: 'real_local',
            component: 'CheckoutReview',
            required: true,
            summary: `${accountLabel} rendered browsed region review for ${country}`,
        });
        this.recordBoundary({
            stage: 'review',
            assertion: 'Browsed country prop stands in for persisted cleffy.billingCountry selection (#1155)',
            boundary: 'simulated_boundary',
            component: 'useBillingCountry / localStorage',
            required: true,
            summary: `${accountLabel} supplied browsed country prop without browser storage`,
        });

        return { html };
    }

    async runCheckout(): Promise<{ status: number; sessionId: string; sessionParams: CheckoutSessionParams }> {
        if (!this.trialEndsOn || !this.consentText) {
            throw new Error('runReview() must run before runCheckout()');
        }
        const { accountId, accountLabel, customerId, email, slot, country, timeZone } = this.config;
        let capturedParams: CheckoutSessionParams | null = null;
        const createdSessionId = 'cs_trial_1';

        const deps: CheckoutDeps = {
            legalVersions: LEGAL_VERSIONS,
            json: jsonResponse,
            readJson: readCappedJson,
            options: () => new Response(null, { status: 204 }),
            clientKey: () => '127.0.0.1',
            checkRateLimit: async () => ({ ok: true }),
            authenticate: async () => ({ userId: accountId, email: async () => email }),
            modeForRequest: () => 'live',
            resolvePrice: (id) => REQUEST_TO_LIVE.get(id) ?? null,
            slotForPrice: (id) => LIVE_TO_SLOT.get(id) ?? null,
            terms: billingTerms,
            recordConsent: async (record) => {
                const id = `consent-${++this.consentSeq}`;
                this.consents.set(id, { ...record, id, sessionId: null, subscriptionId: null, billingCountry: null });
                return id;
            },
            linkConsent: async (consentId, sessionId) => {
                const row = this.consents.get(consentId);
                if (row) {
                    row.sessionId = sessionId;
                }
            },
            appOrigin: () => 'https://cleffy.io',
            billingConfigured: () => true,
            runningSubscriptions: async () => ({
                ok: true,
                rows: [...this.subscriptions.values()]
                    .filter((row) => row.user_id === accountId)
                    .map((row) => ({ status: row.status, current_period_end: row.current_period_end })),
            }),
            beginAttempt: async () => ({
                ok: true,
                holder: 'holder-1',
                stored: { sessionId: null, priceId: null, attemptId: null, consentId: null, paramsHash: null },
            }),
            stageAttempt: async () => true,
            finishAttempt: async () => true,
            discardAttempt: async () => undefined,
            releaseAttempt: async () => undefined,
            newAttemptId: () => `attempt-${++this.attemptSeq}`,
            findCustomer: async () => ({ ok: true, customerId }),
            createCustomer: async () => customerId,
            stripeSubscriptionStatuses: async () => ({ ok: true, statuses: [], hasMore: false, lastId: null }),
            trialEligible: async () => ({
                ok: true,
                eligible: !this.trials.some((t) => t.userId === accountId),
            }),
            accessGrantEnd: async () => ({ ok: true, endsAtMs: null }),
            fetchSession: async () => ({ ok: true, session: null }),
            subscriptionStatus: async () => ({ ok: true, status: null }),
            expireOpenSessions: async () => 0,
            expireSession: async () => undefined,
            createSession: async (params) => {
                capturedParams = params;
                return { id: createdSessionId, url: `https://checkout.stripe.test/c/${createdSessionId}` };
            },
            holdsRunningSubscription,
            now: () => this.billing.now.getTime(),
            log: () => undefined,
            logError: () => undefined,
        };

        const req = new Request('https://edge.test/functions/v1/stripe-checkout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://cleffy.io' },
            body: JSON.stringify({
                priceId: SLOT_PRICES[slot].request,
                consent: {
                    accepted: true,
                    country,
                    text: this.consentText,
                    trial: true,
                    trialEndsOn: this.trialEndsOn,
                    timeZone,
                },
            }),
        });

        const res = await handleCheckout(req, deps);
        const sessionParams = capturedParams as CheckoutSessionParams | null;
        if (res.status !== 200 || !sessionParams) {
            throw new Error(`handleCheckout failed with status ${res.status}`);
        }

        this.sessionId = createdSessionId;
        this.sessionParams = sessionParams;

        this.recordReceipt({
            stage: 'checkout',
            accountId: sessionParams.client_reference_id,
            subscriptionId: null,
            summary: `${accountLabel} opened trial checkout for ${slot} ${country}`,
        });
        this.recordBoundary({
            stage: 'checkout',
            assertion: 'handleCheckout validates trial consent and builds Stripe params',
            boundary: 'real_local',
            component: 'handleCheckout',
            required: true,
            summary: `${accountLabel} validated trial checkout request`,
        });
        this.recordBoundary({
            stage: 'checkout',
            assertion: 'CheckoutDeps captures Stripe session params locally',
            boundary: 'simulated_boundary',
            component: 'CheckoutDeps',
            required: true,
            summary: `${accountLabel} captured synthetic checkout session`,
        });
        this.recordBoundary({
            stage: 'external',
            assertion: 'Live Stripe hosted checkout page',
            boundary: 'unproven',
            component: 'Stripe Checkout',
            required: false,
            summary: 'live Stripe hosted checkout is outside local scope',
        });

        return { status: res.status, sessionId: createdSessionId, sessionParams };
    }

    async runWebhook(): Promise<{ status: number; row: SubscriptionUpsert }> {
        if (!this.sessionId || !this.sessionParams) {
            throw new Error('runCheckout() must run before runWebhook()');
        }
        const { accountLabel, subscriptionId, subscriptionLabel, customerId, slot, country } = this.config;
        const startSec = Math.floor(this.billing.now.getTime() / 1000);
        const currency = this.sessionParams.currency;
        const lineItem = this.sessionParams.line_items[0];
        if (!lineItem) {
            throw new Error('checkout session has no line item');
        }
        const priceId = lineItem.price;
        const trialEndSec =
            this.sessionParams.subscription_data?.trial_end ?? startSec + billingTerms.TRIAL_DAYS * (DAY_MS / 1000);
        const amountMinor = billingTerms.PLAN_PRICES[slot][currency];
        const interval = billingTerms.PLAN_INTERVALS[slot];
        const taxBehavior = billingTerms.TAX_INCLUSIVE[currency] ? 'inclusive' : 'exclusive';

        this.remoteSub = {
            id: subscriptionId,
            customer: customerId,
            status: 'trialing',
            currency,
            trial_start: startSec,
            trial_end: trialEndSec,
            current_period_end: trialEndSec,
            cancel_at_period_end: false,
            metadata: this.sessionParams.subscription_data?.metadata ?? {},
            items: {
                data: [
                    {
                        quantity: 1,
                        price: {
                            id: priceId,
                            currency,
                            unit_amount: amountMinor,
                            billing_scheme: 'per_unit',
                            tax_behavior: taxBehavior,
                            recurring: { interval, interval_count: 1, usage_type: 'licensed' },
                        },
                    },
                ],
            },
        };

        const event: StripeEventLike = {
            id: 'evt_checkout_1',
            type: 'checkout.session.completed',
            created: startSec,
            data: {
                object: {
                    id: this.sessionId,
                    mode: 'subscription',
                    customer: customerId,
                    subscription: subscriptionId,
                    client_reference_id: this.sessionParams.client_reference_id,
                    currency,
                    amount_total: 0,
                    created: startSec,
                    customer_details: { address: { country } },
                    metadata: this.sessionParams.metadata,
                },
            },
        };

        const result = await handleStripeEvent(event, this.webhookStore(), PRICE_TIERS);
        const mirrored = this.subscriptions.get(subscriptionId);
        if (result.status !== 200 || !mirrored) {
            throw new Error(`handleStripeEvent failed with status ${result.status}`);
        }
        this.webhookRan = true;

        this.recordReceipt({
            stage: 'webhook',
            accountId: mirrored.user_id,
            subscriptionId: mirrored.stripe_subscription_id,
            summary: `${accountLabel} mirrored ${subscriptionLabel} trial and queued mail`,
        });
        this.recordBoundary({
            stage: 'webhook',
            assertion: 'handleStripeEvent mirrors subscription terms and queues outbox mail',
            boundary: 'real_local',
            component: 'handleStripeEvent',
            required: true,
            summary: `${accountLabel} processed webhook into mirror and outbox`,
        });
        this.recordBoundary({
            stage: 'webhook',
            assertion: 'WebhookStore and FakeBilling stand in for Postgres and Stripe fetch',
            boundary: 'simulated_boundary',
            component: 'WebhookStore / FakeBilling',
            required: true,
            summary: `${accountLabel} stored mirrored row in FakeBilling`,
        });

        return { status: result.status, row: mirrored };
    }

    private webhookStore(): WebhookStore {
        return {
            claimEvent: async (id) => {
                if (this.claimedEvents.has(id)) {
                    return 'done';
                }
                this.claimedEvents.add(id);
                return 'claimed';
            },
            markEventDone: async () => undefined,
            releaseEvent: async (id) => {
                this.claimedEvents.delete(id);
            },
            userIdForCustomer: async (cid) => this.customers.get(cid) ?? null,
            linkCustomer: async (cid, uid) => {
                this.customers.set(cid, uid);
            },
            recordTrialUse: async (userId, subId, trialStartIso, trialEndIso) => {
                this.trials.push({ userId, subscriptionId: subId, trialStartIso, trialEndIso });
            },
            upsertSubscription: async (row) => {
                this.subscriptions.set(row.stripe_subscription_id, row);
                this.billing.subscriptions = [...this.subscriptions.values()].map((entry) => ({
                    user_id: entry.user_id,
                    tier: entry.tier,
                    status: entry.status,
                    current_period_end: entry.current_period_end,
                    cancel_at_period_end: entry.cancel_at_period_end,
                }));
                return { outcome: 'written' };
            },
            fetchSubscription: async (id) => (this.remoteSub && id === this.remoteSub.id ? this.remoteSub : null),
            userIdForSubscription: async (id) => this.subscriptions.get(id)?.user_id ?? null,
            storedStatusOf: async (id) => this.subscriptions.get(id)?.status ?? null,
            applyFreeTierArchival: async (uid) => {
                await this.billing.applyFreeTierArchival(uid);
            },
            restorePlanArchivedScores: async (uid) => {
                await this.billing.restorePlanArchivedScores(uid);
            },
            lockSubscription: async () => 'lock-1',
            unlockSubscription: async () => undefined,
            cancelDuplicateSubscription: async () => ({
                stopped: true,
                refund: 'nothing_to_refund',
                detail: 'not reached',
            }),
            pendingDuplicateUndo: async () => null,
            recordPendingDuplicateUndo: async () => undefined,
            settleDuplicateUndo: async () => undefined,
            recordPurchaseNotice: async (notice: PurchaseNotice) => {
                const consent = notice.consentId ? this.consents.get(notice.consentId) : undefined;
                if (consent) {
                    consent.subscriptionId = notice.subscriptionId;
                    consent.billingCountry = notice.billingCountry;
                }
                const mail: PurchaseMail = {
                    ...notice,
                    termsVersion: consent?.termsVersion ?? null,
                    refundsVersion: consent?.refundPolicyVersion ?? null,
                    recurringAmountMinor: consent?.amountMinor ?? null,
                };
                for (const entry of purchaseMailsFor(mail)) {
                    this.enqueueOutbox(entry.kind, entry.dedupeKey, entry.payload, entry.sendAt);
                }
            },
            recordCancellationNotice: async () => undefined,
            accountDeletionPending: async () => 'clear',
            subscriptionForCharge: async () => ({ kind: 'no_invoice' }),
            refundedByDuplicateLedger: async () => false,
            cancelSubscriptionNow: async () => 'failed',
            log: () => undefined,
        };
    }

    async runPlanChange(
        nextSlot: TeacherTrialSlot,
        options: { atMs?: number; currencyOverride?: billingTerms.Currency } = {},
    ): Promise<{ status: number; row: SubscriptionUpsert }> {
        if (!this.webhookRan || !this.remoteSub) {
            throw new Error('runWebhook() must run before runPlanChange()');
        }
        const { accountLabel, subscriptionId, subscriptionLabel } = this.config;
        if (options.atMs !== undefined) {
            this.setClock(options.atMs);
        }
        const currency = options.currencyOverride ?? (this.remoteSub.currency as billingTerms.Currency | null);
        if (!currency) {
            throw new Error('remote subscription has no currency');
        }
        const previousItems = this.remoteSub.items;
        const nextPrice: StripePriceLike = {
            id: SLOT_PRICES[nextSlot].live,
            currency,
            unit_amount: billingTerms.PLAN_PRICES[nextSlot][currency],
            billing_scheme: 'per_unit',
            tax_behavior: billingTerms.TAX_INCLUSIVE[currency] ? 'inclusive' : 'exclusive',
            recurring: {
                interval: billingTerms.PLAN_INTERVALS[nextSlot],
                interval_count: 1,
                usage_type: 'licensed',
            },
        };
        this.remoteSub = {
            ...this.remoteSub,
            currency,
            items: { data: [{ quantity: 1, price: nextPrice }] },
        };

        const event: StripeEventLike = {
            id: `evt_plan_change_${++this.planChangeSeq}`,
            type: 'customer.subscription.updated',
            created: Math.floor(this.billing.now.getTime() / 1000),
            data: {
                object: this.remoteSub,
                previous_attributes: { items: previousItems },
            },
        };

        const result = await handleStripeEvent(event, this.webhookStore(), PRICE_TIERS);
        const mirrored = this.subscriptions.get(subscriptionId);
        if (result.status !== 200 || !mirrored || result.body.applied !== 'subscription_upserted') {
            throw new Error(`handleStripeEvent(plan_change) failed with status ${result.status}`);
        }

        this.recordReceipt({
            stage: 'plan_change',
            accountId: mirrored.user_id,
            subscriptionId: mirrored.stripe_subscription_id,
            summary: `${accountLabel} updated ${subscriptionLabel} to ${nextSlot} ${currency}`,
        });
        this.recordBoundary({
            stage: 'plan_change',
            assertion: 'handleStripeEvent mirrors updated subscription terms on customer.subscription.updated',
            boundary: 'real_local',
            component: 'handleStripeEvent',
            required: true,
            summary: `${accountLabel} processed subscription.updated into mirror`,
        });
        this.recordBoundary({
            stage: 'plan_change',
            assertion: 'WebhookStore and mutated remote subscription stand in for Stripe update fetch',
            boundary: 'simulated_boundary',
            component: 'WebhookStore / remoteSub',
            required: true,
            summary: `${accountLabel} simulated remote subscription update`,
        });

        return { status: result.status, row: mirrored };
    }

    private async projectAccountState(): Promise<{ entitlements: Entitlements; subscriptionId: string | null }> {
        const { accountId } = this.config;
        const resolved = await this.billing.getEntitlements(accountId);
        if (!resolved) {
            throw new Error('FakeBilling failed to resolve entitlements');
        }
        const mirrored =
            resolved.source === 'subscription'
                ? [...this.subscriptions.values()].find(
                      (row) =>
                          row.user_id === accountId &&
                          (row.status === 'trialing' || row.status === 'active') &&
                          row.tier === resolved.tier,
                  )
                : undefined;
        const trialRecord = mirrored
            ? this.trials.find((t) => t.userId === accountId && t.subscriptionId === mirrored.stripe_subscription_id)
            : undefined;
        const trialRecorded = Boolean(
            mirrored && mirrored.status === 'trialing' && trialRecord && mirrored.current_period_end,
        );
        const quote: EntitlementQuote = !mirrored
            ? { known: false, reason: 'no_subscription' }
            : mirrored.cancel_at_period_end
              ? { known: false, reason: 'not_renewing' }
              : mirrored.amount_minor !== null &&
                  mirrored.currency !== null &&
                  mirrored.renewal_interval !== null &&
                  mirrored.tax_inclusive !== null
                ? {
                      known: true,
                      amount_minor: mirrored.amount_minor,
                      currency: mirrored.currency,
                      interval: mirrored.renewal_interval,
                      tax_inclusive: mirrored.tax_inclusive,
                  }
                : { known: false, reason: 'missing_terms' };

        const entitlements: Entitlements = {
            ...resolved,
            trial_end: trialRecorded ? mirrored!.current_period_end : null,
            trial_recorded: trialRecorded,
            quote,
        };
        const observedSubId =
            mirrored && resolved.tier === 'teacher' && trialRecorded ? mirrored.stripe_subscription_id : null;
        return { entitlements, subscriptionId: observedSubId };
    }

    async projectEntitlements(): Promise<Entitlements> {
        return (await this.projectAccountState()).entitlements;
    }

    async runAccount(atMs?: number): Promise<{ html: string; entitlements: Entitlements }> {
        if (!this.webhookRan) {
            throw new Error('runWebhook() must run before runAccount()');
        }
        const { accountLabel, subscriptionLabel, email, displayName, timeZone } = this.config;
        if (atMs !== undefined) {
            this.setClock(atMs);
        }
        const { entitlements, subscriptionId: observedSubId } = await this.projectAccountState();
        uiState.userId = entitlements.user_id;
        uiState.email = email;
        uiState.displayName = displayName;
        uiState.entitlements = entitlements;

        const outlet: LibraryOutletContext = {
            canManageStudents: true,
            userId: entitlements.user_id,
            userLabel: displayName,
            uploadPct: null,
            uploading: false,
            onUpload: async () => {},
            onImportImslp: async () => ({ ok: true }),
            clearUploadError: () => {},
            uploadLimit: null,
            tier: entitlements.tier,
            openPricing: () => {},
        };

        const html = withTimeZone(timeZone, () =>
            renderToStaticMarkup(
                createElement(
                    MemoryRouter,
                    { initialEntries: ['/account'] },
                    createElement(
                        Routes,
                        null,
                        createElement(
                            Route,
                            { element: createElement(Outlet, { context: outlet }) },
                            createElement(Route, { path: '/account', element: createElement(AccountPage) }),
                        ),
                    ),
                ),
            ),
        );
        this.accountHtml = html;

        this.recordReceipt({
            stage: 'account',
            accountId: entitlements.user_id,
            subscriptionId: observedSubId,
            entitlements: {
                tier: entitlements.tier,
                trialRecorded: entitlements.trial_recorded === true,
                trialEnd: entitlements.trial_end ?? null,
                quoteKnown: entitlements.quote?.known === true,
                renderedTrialSurface: html.includes('free trial ends'),
            },
            summary: `${accountLabel} rendered Account view for ${subscriptionLabel}`,
        });
        this.recordBoundary({
            stage: 'account',
            assertion: 'AccountPage renders the given trial entitlements and agreed charge',
            boundary: 'real_local',
            component: 'AccountPage',
            required: true,
            summary: `${accountLabel} rendered AccountPage markup`,
        });
        this.recordBoundary({
            stage: 'account',
            assertion: 'projectEntitlements approximates get_entitlements/entitlement_quote via mocked hooks',
            boundary: 'simulated_boundary',
            component: 'projectEntitlements / useEntitlements mock',
            required: true,
            summary: `${accountLabel} supplied projected entitlements to AccountPage`,
        });

        return { html, entitlements };
    }

    async runBanner(atMs?: number): Promise<{ html: string; entitlements: Entitlements }> {
        if (!this.webhookRan) {
            throw new Error('runWebhook() must run before runBanner()');
        }
        const { accountId, accountLabel, subscriptionId, subscriptionLabel, timeZone } = this.config;
        const trialRecord =
            this.trials.find((t) => t.userId === accountId && t.subscriptionId === subscriptionId) ??
            this.trials.find((t) => t.subscriptionId === subscriptionId);
        if (atMs !== undefined) {
            this.setClock(atMs);
        } else if (trialRecord) {
            this.setClock(Date.parse(trialRecord.trialEndIso) - 2 * DAY_MS);
        }
        const { entitlements, subscriptionId: observedSubId } = await this.projectAccountState();

        const html = withTimeZone(timeZone, () =>
            renderToStaticMarkup(
                createElement(
                    MemoryRouter,
                    null,
                    createElement(TrialEndingBanner, { userId: entitlements.user_id, entitlements }),
                ),
            ),
        );
        this.bannerHtml = html;

        this.recordReceipt({
            stage: 'banner',
            accountId: entitlements.user_id,
            subscriptionId: observedSubId,
            entitlements: {
                tier: entitlements.tier,
                trialRecorded: entitlements.trial_recorded === true,
                trialEnd: entitlements.trial_end ?? null,
                quoteKnown: entitlements.quote?.known === true,
                renderedTrialSurface: html.includes('Your Teacher trial ends'),
            },
            summary: `${accountLabel} rendered Library banner for ${subscriptionLabel}`,
        });
        this.recordBoundary({
            stage: 'banner',
            assertion: 'TrialEndingBanner renders the given reminder window entitlements and agreed charge',
            boundary: 'real_local',
            component: 'TrialEndingBanner',
            required: true,
            summary: `${accountLabel} rendered TrialEndingBanner markup`,
        });
        this.recordBoundary({
            stage: 'banner',
            assertion: 'projectEntitlements approximates get_entitlements/entitlement_quote from FakeBilling',
            boundary: 'simulated_boundary',
            component: 'projectEntitlements',
            required: true,
            summary: `${accountLabel} supplied projected entitlements to TrialEndingBanner`,
        });

        return { html, entitlements };
    }

    async runTrialStartedMail(): Promise<{ subject: string; text: string }> {
        const { accountLabel, subscriptionLabel, startIso } = this.config;
        this.setClock(Date.parse(startIso));
        const sent = await this.drainOneEmail('trial_started');

        this.recordReceipt({
            stage: 'trial_started_mail',
            accountId: sent.accountId,
            subscriptionId: sent.subscriptionId,
            recipientEmail: sent.recipientEmail,
            summary: `${accountLabel} delivered trial start mail for ${subscriptionLabel}`,
        });
        this.recordBoundary({
            stage: 'trial_started_mail',
            assertion: 'drainBillingMail and deliverTrialStarted send via sendViaResend',
            boundary: 'real_local',
            component: 'deliverTrialStarted',
            required: true,
            summary: `${accountLabel} drained trial start outbox row`,
        });
        this.recordBoundary({
            stage: 'trial_started_mail',
            assertion: 'In-memory outbox claim/settle and FakeResend capture outbound mail locally',
            boundary: 'simulated_boundary',
            component: 'OutboxDeps / FakeResend',
            required: true,
            summary: `${accountLabel} captured synthetic Resend call`,
        });
        this.recordBoundary({
            stage: 'external',
            assertion: 'External Resend email provider delivery',
            boundary: 'unproven',
            component: 'Resend API',
            required: false,
            summary: 'external mail delivery is outside local scope',
        });

        return { subject: sent.subject, text: sent.text };
    }

    async runTrialReminderMail(): Promise<{ subject: string; text: string; sendAt: string; trialEnd: string | null }> {
        const { accountLabel, subscriptionLabel } = this.config;
        const reminderRow = this.outbox.find((row) => row.kind === 'trial_ending_reminder');
        if (!reminderRow) {
            throw new Error('no trial_ending_reminder row queued');
        }
        const trialEnd = typeof reminderRow.payload.trialEnd === 'string' ? reminderRow.payload.trialEnd : null;
        this.setClock(reminderRow.dueAt);
        const sent = await this.drainOneEmail('trial_ending_reminder');

        this.recordReceipt({
            stage: 'trial_reminder_mail',
            accountId: sent.accountId,
            subscriptionId: sent.subscriptionId,
            recipientEmail: sent.recipientEmail,
            summary: `${accountLabel} delivered trial reminder mail for ${subscriptionLabel}`,
        });
        this.recordBoundary({
            stage: 'trial_reminder_mail',
            assertion: 'drainBillingMail and deliverTrialReminder send scheduled reminder',
            boundary: 'real_local',
            component: 'deliverTrialReminder',
            required: true,
            summary: `${accountLabel} drained trial reminder outbox row`,
        });
        this.recordBoundary({
            stage: 'trial_reminder_mail',
            assertion: 'In-memory outbox, readTrialSubscription stub, and FakeResend simulate Stripe and Resend',
            boundary: 'simulated_boundary',
            component: 'OutboxDeps / readTrialSubscription stub / FakeResend',
            required: true,
            summary: `${accountLabel} simulated reminder subscription read and mail transport`,
        });

        return {
            subject: sent.subject,
            text: sent.text,
            sendAt: new Date(reminderRow.dueAt).toISOString(),
            trialEnd,
        };
    }

    private async drainOneEmail(expectedKind: OutboxRow['kind']): Promise<{
        subject: string;
        text: string;
        accountId: string;
        subscriptionId: string | null;
        recipientEmail: string | null;
    }> {
        const before = this.resend.delivered.length;
        const sentRows = await this.drainDueMail();
        const sentEmails = this.resend.delivered.slice(before);
        const sentRow = sentRows[0];
        const delivered = sentEmails[0];
        if (sentRows.length !== 1 || !sentRow || sentRow.kind !== expectedKind) {
            throw new Error(
                `expected 1 ${expectedKind} outbox row, got ${sentRows.map((row) => row.kind).join(',') || 'none'}`,
            );
        }
        if (sentEmails.length !== 1 || !delivered || delivered.to.length !== 1) {
            throw new Error(`expected 1 ${expectedKind} email, got ${sentEmails.length}`);
        }
        const body = JSON.parse(delivered.body) as { subject: string; text: string };
        return {
            subject: body.subject,
            text: body.text,
            accountId: typeof sentRow.payload.userId === 'string' ? sentRow.payload.userId : '',
            subscriptionId: typeof sentRow.payload.subscriptionId === 'string' ? sentRow.payload.subscriptionId : null,
            recipientEmail: delivered.to[0] ?? null,
        };
    }

    evaluate(requiredStages: readonly JourneyStage[] = BASELINE_STAGES): JourneyVerdict {
        return evaluateJourneyVerdict({
            expectedAccountId: this.config.accountId,
            expectedSubscriptionId: this.config.subscriptionId,
            expectedEmail: this.config.email,
            requiredStages,
            receipts: this.receipts,
            entries: this.entries,
        });
    }

    private enqueueOutbox(
        kind: OutboxRow['kind'],
        dedupeKey: string,
        payload: Record<string, unknown>,
        sendAt?: string,
    ): string {
        const existing = this.outbox.find((row) => row.kind === kind && row.dedupeKey === dedupeKey);
        if (existing) {
            return existing.id;
        }
        const id = `mail-${++this.outboxSeq}`;
        const nowMs = this.billing.now.getTime();
        this.outbox.push({
            id,
            kind,
            mode: 'live',
            dedupeKey,
            payload: { ...payload },
            attempts: 0,
            claimToken: '',
            createdAt: new Date(nowMs).toISOString(),
            linkExpiresAt: null,
            status: 'pending',
            dueAt: sendAt ? Date.parse(sendAt) : nowMs,
            claimedUntil: null,
        });
        return id;
    }

    private async drainDueMail(): Promise<StoredOutboxRow[]> {
        const { cardLast4 } = this.config;
        const sentRows: StoredOutboxRow[] = [];
        const deliveryDeps: TrialReminderDeps = {
            checkRateLimit: async () => ({ ok: true }),
            refundRateLimit: async () => undefined,
            mailBudget: {
                hour: mailLimit('billingConfirmation', 'hour'),
                day: mailLimit('billingConfirmation', 'day'),
            },
            emailOfUser: async (uid) => this.users.get(uid)?.email ?? null,
            recipientOfUser: async (uid) => {
                const user = this.users.get(uid);
                return user ? { email: user.email, firstName: user.displayName.split(' ')[0] ?? null } : null;
            },
            sendEmail: (to, message, options) =>
                sendViaResend({
                    apiKey: 're_test_local',
                    idempotencyKey: options.idempotencyKey,
                    email: {
                        from: 'Cleffy <noreply@cleffy.io>',
                        to: [to],
                        subject: message.subject,
                        text: message.text,
                        html: message.html,
                    },
                    fetch: this.resend.fetch,
                }),
            idempotencyKey: resendIdempotencyKey,
            slotForPrice: (id) => LIVE_TO_SLOT.get(id) ?? null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription: async (_mode, subId): Promise<TrialSubscriptionSnapshot | 'missing'> => {
                const row = this.subscriptions.get(subId);
                const trial = this.trials.find((t) => t.subscriptionId === subId);
                if (!row) {
                    return 'missing';
                }
                return {
                    status: row.status,
                    cancelling: row.cancel_at_period_end,
                    trialEnd: trial?.trialEndIso ?? null,
                    priceId: row.price_id,
                    amountMinor: row.amount_minor,
                    cardLast4,
                };
            },
            savePayload: async (claimed, payload) => {
                const row = this.outbox.find((entry) => entry.id === claimed.id);
                if (!row || row.status !== 'pending' || row.claimToken !== claimed.claimToken) {
                    return false;
                }
                row.payload = { ...payload };
                return true;
            },
            scheduleMail: async (kind, dedupeKey, _mode, payload, sendAt) =>
                this.enqueueOutbox(kind, dedupeKey, payload, sendAt),
            terms: billingTerms,
            legalVersions: LEGAL_VERSIONS,
            log: () => undefined,
        };

        const outboxDeps: OutboxDeps = {
            retryDelayMs,
            claim: async (limit) => {
                const nowMs = this.billing.now.getTime();
                return this.outbox
                    .filter(
                        (row) =>
                            row.status === 'pending' &&
                            row.dueAt <= nowMs &&
                            (row.claimedUntil === null || row.claimedUntil < nowMs),
                    )
                    .slice(0, limit)
                    .map((row) => {
                        row.claimToken = `claim-${++this.claimSeq}`;
                        row.claimedUntil = nowMs + 2 * MINUTE_MS;
                        row.attempts += 1;
                        return { ...row, payload: { ...row.payload } };
                    });
            },
            settle: async (claimed, delivery: Delivery, retryAfterMs) => {
                const row = this.outbox.find((entry) => entry.id === claimed.id);
                if (!row || row.claimToken !== claimed.claimToken) {
                    return false;
                }
                if (delivery.outcome === 'sent') {
                    row.status = 'sent';
                    row.claimedUntil = null;
                    sentRows.push(row);
                } else if (delivery.outcome === 'retry') {
                    row.claimedUntil = null;
                    row.dueAt = this.billing.now.getTime() + retryAfterMs;
                } else {
                    const idx = this.outbox.indexOf(row);
                    if (idx >= 0) {
                        this.outbox.splice(idx, 1);
                    }
                }
                return true;
            },
            deliver: async (row) => {
                if (row.kind === 'trial_started') {
                    return deliverTrialStarted(deliveryDeps, row);
                }
                if (row.kind === 'trial_ending_reminder') {
                    return deliverTrialReminder(deliveryDeps, row);
                }
                return { outcome: 'done', reason: 'ignored' };
            },
            log: () => undefined,
            logError: () => undefined,
        };

        await drainBillingMail(outboxDeps);
        return sentRows;
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

const runBaselineJourney = async () => {
    const harness = new TrialAgreementHarness();
    const review = harness.runReview();
    const checkout = await harness.runCheckout();
    const webhook = await harness.runWebhook();
    const account = await harness.runAccount();
    const banner = await harness.runBanner();
    const startedMail = await harness.runTrialStartedMail();
    const reminderMail = await harness.runTrialReminderMail();
    return { harness, review, checkout, webhook, account, banner, startedMail, reminderMail };
};

const verdictOf = (
    harness: TrialAgreementHarness,
    overrides: Partial<Pick<EvaluateJourneyVerdictInput, 'requiredStages' | 'receipts' | 'entries'>> = {},
): JourneyVerdict =>
    evaluateJourneyVerdict({
        expectedAccountId: harness.config.accountId,
        expectedSubscriptionId: harness.config.subscriptionId,
        expectedEmail: harness.config.email,
        requiredStages: overrides.requiredStages ?? BASELINE_STAGES,
        receipts: overrides.receipts ?? harness.receipts,
        entries: overrides.entries ?? harness.entries,
    });

describe('ac-1 / ac-4: joined trial agreement harness and proof-boundary verdict', () => {
    it('completes a connected Teacher trial journey and reports real, simulated, and unproven boundaries', async () => {
        const { harness, review, checkout, webhook, account, banner, startedMail, reminderMail } =
            await runBaselineJourney();

        expect(review.trialEndsOn).toBe('2026-12-15');
        expect(review.html).toContain('Start your Teacher trial');
        expect(review.html).toContain('$190');
        expect(review.html).toContain(review.consentText);
        expect(checkout.status).toBe(200);
        expect(checkout.sessionParams.subscription_data?.metadata?.first_charge_on).toBe('2026-12-15');
        expect(checkout.sessionParams.subscription_data?.metadata?.buyer_time_zone).toBe('America/New_York');
        expect(webhook.status).toBe(200);
        expect(webhook.row.status).toBe('trialing');
        expect(webhook.row.amount_minor).toBe(19000);
        expect(webhook.row.currency).toBe('usd');
        expect(account.html).toContain('Your free trial ends on Dec 15');
        expect(account.html).toContain('$190 a year + tax');
        expect(banner.html).toContain('Your Teacher trial ends Dec 15');
        expect(banner.html).toContain('$190 a year + tax');
        expect(startedMail.subject).toBe('Your Cleffy Teacher trial has started');
        expect(startedMail.text).toContain('Dec 15');
        expect(startedMail.text).toContain('$190');
        expect(reminderMail.subject).toBe('Your Cleffy trial ends on Dec 15');
        expect(reminderMail.text).toContain('$190');

        const result = harness.evaluate();
        expect(result.verdict).toBe('complete');
        expect(result.reasons).toEqual([]);
        expect(result.report.real_local.map((entry) => entry.component)).toEqual([
            'CheckoutReview',
            'handleCheckout',
            'handleStripeEvent',
            'AccountPage',
            'TrialEndingBanner',
            'deliverTrialStarted',
            'deliverTrialReminder',
        ]);
        expect(result.report.simulated_boundary.map((entry) => entry.component)).toEqual([
            'CheckoutDeps',
            'WebhookStore / FakeBilling',
            'projectEntitlements / useEntitlements mock',
            'projectEntitlements',
            'OutboxDeps / FakeResend',
            'OutboxDeps / readTrialSubscription stub / FakeResend',
        ]);
        expect(result.report.unproven.map((entry) => entry.component)).toEqual(['Stripe Checkout', 'Resend API']);
        expect(result.report.unproven.every((entry) => entry.required === false)).toBe(true);
    });

    it('rejects a complete verdict when the mirrored subscription belongs to a disconnected account', async () => {
        const harness = new TrialAgreementHarness();
        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();

        const row = harness.subscriptions.get(harness.config.subscriptionId)!;
        harness.subscriptions.set(harness.config.subscriptionId, { ...row, user_id: 'someone-else' });
        harness.billing.subscriptions = [...harness.subscriptions.values()].map((entry) => ({
            user_id: entry.user_id,
            tier: entry.tier,
            status: entry.status,
            current_period_end: entry.current_period_end,
            cancel_at_period_end: entry.cancel_at_period_end,
        }));

        const account = await harness.runAccount();
        const banner = await harness.runBanner();
        await harness.runTrialStartedMail();
        await harness.runTrialReminderMail();

        expect(account.entitlements.tier).toBe('free');
        expect(account.entitlements.trial_recorded).toBe(false);
        expect(account.entitlements.quote).toEqual({ known: false, reason: 'no_subscription' });
        expect(account.html).not.toContain('free trial ends');
        expect(banner.html).toBe('');

        const result = harness.evaluate();
        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "account" subscription mismatch');
        expect(result.reasons).toContain('stage "account" did not render an active trial with agreed quote');
        expect(result.reasons).toContain('stage "banner" subscription mismatch');
        expect(result.reasons).toContain('stage "banner" did not render an active trial with agreed quote');
    });

    it('rejects a complete verdict when the webhook mirrors the checkout session onto another account', async () => {
        const otherAccountId = '00000000-0000-4000-8000-000000000999';
        const harness = new TrialAgreementHarness();
        harness.users.set(otherAccountId, { email: 'other@example.test', displayName: 'Mr. Other' });

        harness.runReview();
        await harness.runCheckout();
        harness.sessionParams = {
            ...harness.sessionParams!,
            client_reference_id: otherAccountId,
            metadata: { ...harness.sessionParams!.metadata, user_id: otherAccountId },
        };
        await harness.runWebhook();
        await harness.runAccount();
        await harness.runBanner();
        await harness.runTrialStartedMail();
        await harness.runTrialReminderMail();

        const result = harness.evaluate();
        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "webhook" account mismatch');
        expect(result.reasons).toContain('stage "account" subscription mismatch');
        expect(result.reasons).toContain('stage "banner" subscription mismatch');
        expect(result.reasons).toContain('stage "trial_started_mail" account mismatch');
        expect(result.reasons).toContain('stage "trial_started_mail" recipient mismatch');
        expect(result.reasons).toContain('stage "trial_reminder_mail" account mismatch');
        expect(result.reasons).toContain('stage "trial_reminder_mail" recipient mismatch');
    });

    it('rejects a complete verdict when mail outbox payloads or recipients are disconnected', async () => {
        const otherAccountId = '00000000-0000-4000-8000-000000000888';
        const harness = new TrialAgreementHarness();
        harness.users.set(otherAccountId, { email: 'other@example.test', displayName: 'Ms. Wrong' });

        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runAccount();
        await harness.runBanner();

        const startedRow = harness.outbox.find((row) => row.kind === 'trial_started')!;
        startedRow.payload = { ...startedRow.payload, userId: otherAccountId };
        await harness.runTrialStartedMail();

        harness.users.set(harness.config.accountId, { email: 'wrong-dest@example.test', displayName: 'Ms. Davis' });
        await harness.runTrialReminderMail();

        const result = harness.evaluate();
        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "trial_started_mail" account mismatch');
        expect(result.reasons).toContain('stage "trial_started_mail" recipient mismatch');
        expect(result.reasons).toContain('stage "trial_reminder_mail" recipient mismatch');
    });

    it('completes when a custom account, subscription, and recipient stay connected end to end', async () => {
        const harness = new TrialAgreementHarness({
            accountId: '00000000-0000-4000-8000-000000000202',
            accountLabel: 'acct-2',
            subscriptionId: 'sub_trial_2',
            subscriptionLabel: 'sub-2',
            customerId: 'cus_trial_2',
            email: 'teacher2@example.test',
        });

        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runAccount();
        await harness.runBanner();
        await harness.runTrialStartedMail();
        await harness.runTrialReminderMail();

        const result = harness.evaluate();
        expect(result.verdict).toBe('complete');
        expect(result.reasons).toEqual([]);
    });

    it('reports simulated boundaries on account, banner, and trial_reminder_mail stages', async () => {
        const { harness } = await runBaselineJourney();
        const result = harness.evaluate();
        const simulatedStages = new Set(result.report.simulated_boundary.map((entry) => entry.stage));

        expect(simulatedStages.has('account')).toBe(true);
        expect(simulatedStages.has('banner')).toBe(true);
        expect(simulatedStages.has('trial_started_mail')).toBe(true);
        expect(simulatedStages.has('trial_reminder_mail')).toBe(true);
    });

    it('rejects a complete verdict when a required stage has a receipt but lacks proof entries', async () => {
        const { harness } = await runBaselineJourney();
        const emptyEntriesResult = verdictOf(harness, { entries: [] });
        expect(emptyEntriesResult.verdict).toBe('incomplete');
        expect(emptyEntriesResult.reasons).toContain('required stage "account" lacks proof');

        const missingOneProof = verdictOf(harness, {
            entries: harness.entries.filter((entry) => entry.stage !== 'account'),
        });
        expect(missingOneProof.verdict).toBe('incomplete');
        expect(missingOneProof.reasons).toContain('required stage "account" lacks proof');
    });

    it('rejects a complete verdict when an executed stage is missing its receipt', async () => {
        const { harness } = await runBaselineJourney();
        const result = verdictOf(harness, {
            receipts: harness.receipts.filter((receipt) => receipt.stage !== 'account'),
        });

        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('executed stage "account" is missing a receipt');
    });

    it('rejects a complete verdict when a receipt summary is empty', async () => {
        const { harness } = await runBaselineJourney();
        const result = verdictOf(harness, {
            receipts: harness.receipts.map((receipt) =>
                receipt.stage === 'review' ? { ...receipt, summary: '   ' } : receipt,
            ),
        });

        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "review" has an empty receipt summary');
    });

    it('rejects a complete verdict when a required stage is skipped', async () => {
        const harness = new TrialAgreementHarness();
        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runAccount();
        await harness.runBanner();
        await harness.runTrialStartedMail();

        const result = harness.evaluate();
        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('required stage "trial_reminder_mail" was skipped');
    });

    it('rejects a complete verdict when stages carry disconnected accountIds', async () => {
        const { harness } = await runBaselineJourney();
        const result = verdictOf(harness, {
            receipts: harness.receipts.map((receipt) =>
                receipt.stage === 'banner'
                    ? { ...receipt, accountId: '00000000-0000-4000-8000-000000000999' }
                    : receipt,
            ),
        });

        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "banner" account mismatch');
    });

    it('rejects a complete verdict when post-checkout stages carry missing or disconnected subscriptionIds', async () => {
        const { harness } = await runBaselineJourney();
        const result = verdictOf(harness, {
            receipts: harness.receipts.map((receipt) => {
                if (receipt.stage === 'account') {
                    return { ...receipt, subscriptionId: null };
                }
                if (receipt.stage === 'trial_reminder_mail') {
                    return { ...receipt, subscriptionId: 'sub_other_999' };
                }
                return receipt;
            }),
        });

        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('stage "account" subscription mismatch');
        expect(result.reasons).toContain('stage "trial_reminder_mail" subscription mismatch');
    });

    it('rejects a complete verdict when a required assertion is classified unproven', async () => {
        const { harness } = await runBaselineJourney();
        const result = verdictOf(harness, {
            entries: [
                ...harness.entries,
                {
                    stage: 'webhook',
                    assertion: 'Mirror persists agreed currency',
                    boundary: 'unproven',
                    component: 'subscriptions',
                    required: true,
                    summary: 'currency mirror check not executed',
                },
            ],
        });

        expect(result.verdict).toBe('incomplete');
        expect(result.reasons).toContain('required assertion "Mirror persists agreed currency" (webhook) is unproven');
        expect(result.report.unproven.some((entry) => entry.assertion === 'Mirror persists agreed currency')).toBe(
            true,
        );
    });

    it.each([
        ['email address', 'acct-1 mailed teacher@example.test'],
        ['URL', 'acct-1 visited https://cleffy.io/account'],
        ['token word', 'acct-1 verified bearer token'],
        ['key word', 'acct-1 checked idempotency key'],
        ['32+ char raw ID', 'acct-1 matched 00000000-0000-4000-8000-000000000101'],
    ])('rejects unredacted summaries containing a %s via checkOutcome', async (_label, leakySummary) => {
        const { harness } = await runBaselineJourney();
        expect(() =>
            verdictOf(harness, {
                receipts: harness.receipts.map((receipt) =>
                    receipt.stage === 'review' ? { ...receipt, summary: leakySummary } : receipt,
                ),
            }),
        ).toThrow(/refused text/);

        expect(() =>
            verdictOf(harness, {
                entries: harness.entries.map((entry, idx) => (idx === 0 ? { ...entry, summary: leakySummary } : entry)),
            }),
        ).toThrow(/refused text/);
    });
});

const ALL_CURRENCY_SYMBOLS: readonly ('$' | '£' | '€')[] = ['$', '£', '€'];

interface AgreementSpec {
    readonly currency: 'usd' | 'gbp' | 'eur';
    readonly symbol: '$' | '£' | '€';
    readonly amountMinor: number;
    readonly interval: 'month' | 'year';
    readonly taxInclusive: boolean;
    readonly trialEndIso: string;
}

interface ObservedAgreement {
    reviewConsent?: string;
    checkoutCurrency?: string;
    mirror?: Pick<
        SubscriptionUpsert,
        'amount_minor' | 'currency' | 'renewal_interval' | 'tax_inclusive' | 'current_period_end'
    >;
    accountHtml?: string;
    bannerHtml?: string;
    reminder?: { text: string; trialEnd: string | null };
}

const agreementMismatches = (spec: AgreementSpec, observed: ObservedAgreement): string[] => {
    const whole = spec.amountMinor % 100 === 0 ? String(spec.amountMinor / 100) : (spec.amountMinor / 100).toFixed(2);
    const price = `${spec.symbol}${whole}`;
    const tax = spec.taxInclusive ? '(VAT included)' : '+ tax';
    const chargePhrase = `${price} a ${spec.interval} ${tax}`;
    const foreignSymbols = ALL_CURRENCY_SYMBOLS.filter((sym) => sym !== spec.symbol);
    const mismatches: string[] = [];

    const checkForeignSymbols = (surface: string, text: string) => {
        for (const sym of foreignSymbols) {
            if (text.includes(sym)) {
                mismatches.push(`${surface}: unexpected currency symbol ${sym}`);
            }
        }
    };

    if (observed.reviewConsent !== undefined) {
        const expectedReview = `renews at ${chargePhrase}`;
        if (!observed.reviewConsent.includes(expectedReview)) {
            mismatches.push(`review: expected "${expectedReview}"`);
        }
        checkForeignSymbols('review', observed.reviewConsent);
    }

    if (observed.checkoutCurrency !== undefined && observed.checkoutCurrency !== spec.currency) {
        mismatches.push(`checkout: currency ${observed.checkoutCurrency} !== ${spec.currency}`);
    }

    if (observed.mirror !== undefined) {
        if (observed.mirror.currency !== spec.currency) {
            mismatches.push(`mirror: currency ${String(observed.mirror.currency)} !== ${spec.currency}`);
        }
        if (observed.mirror.amount_minor !== spec.amountMinor) {
            mismatches.push(`mirror: amount_minor ${String(observed.mirror.amount_minor)} !== ${spec.amountMinor}`);
        }
        if (observed.mirror.renewal_interval !== spec.interval) {
            mismatches.push(
                `mirror: renewal_interval ${String(observed.mirror.renewal_interval)} !== ${spec.interval}`,
            );
        }
        if (observed.mirror.tax_inclusive !== spec.taxInclusive) {
            mismatches.push(`mirror: tax_inclusive ${String(observed.mirror.tax_inclusive)} !== ${spec.taxInclusive}`);
        }
        if (observed.mirror.current_period_end !== spec.trialEndIso) {
            mismatches.push(
                `mirror: current_period_end ${String(observed.mirror.current_period_end)} !== ${spec.trialEndIso}`,
            );
        }
    }

    if (observed.accountHtml !== undefined) {
        if (!observed.accountHtml.includes(chargePhrase)) {
            mismatches.push(`account: expected "${chargePhrase}"`);
        }
        checkForeignSymbols('account', observed.accountHtml);
    }

    if (observed.bannerHtml !== undefined) {
        if (!observed.bannerHtml.includes(chargePhrase)) {
            mismatches.push(`banner: expected "${chargePhrase}"`);
        }
        checkForeignSymbols('banner', observed.bannerHtml);
    }

    if (observed.reminder !== undefined) {
        const expectedCharge = `charge ${price} ${tax}`;
        const expectedInterval = `each ${spec.interval}`;
        if (!observed.reminder.text.includes(expectedCharge)) {
            mismatches.push(`reminder: expected "${expectedCharge}"`);
        }
        if (!observed.reminder.text.includes(expectedInterval)) {
            mismatches.push(`reminder: expected "${expectedInterval}"`);
        }
        checkForeignSymbols('reminder', observed.reminder.text);
        if (observed.reminder.trialEnd !== spec.trialEndIso) {
            mismatches.push(`reminder: trialEnd ${String(observed.reminder.trialEnd)} !== ${spec.trialEndIso}`);
        }
    }

    return mismatches;
};

const MONTHLY_USD_AGREED: AgreementSpec = {
    currency: 'usd',
    symbol: '$',
    amountMinor: 1900,
    interval: 'month',
    taxInclusive: false,
    trialEndIso: '2026-12-16T04:59:59.000Z',
};

const ANNUAL_USD_CHANGED: AgreementSpec = {
    currency: 'usd',
    symbol: '$',
    amountMinor: 19000,
    interval: 'year',
    taxInclusive: false,
    trialEndIso: '2026-12-16T04:59:59.000Z',
};

const ANNUAL_GBP_AGREED: AgreementSpec = {
    currency: 'gbp',
    symbol: '£',
    amountMinor: 18000,
    interval: 'year',
    taxInclusive: true,
    trialEndIso: '2026-12-15T23:59:59.000Z',
};

const MONTHLY_GBP_CHANGED: AgreementSpec = {
    currency: 'gbp',
    symbol: '£',
    amountMinor: 1800,
    interval: 'month',
    taxInclusive: true,
    trialEndIso: '2026-12-15T23:59:59.000Z',
};

const PLAN_CHANGE_STAGES: readonly JourneyStage[] = [...BASELINE_STAGES, 'plan_change'];

const runJoinedQuoteJourney = async (input: {
    config: TrialScenarioConfig;
    browseCountry: string;
    nextSlot: TeacherTrialSlot;
}) => {
    const harness = new TrialAgreementHarness(input.config);
    const review = harness.runReview();
    const checkout = await harness.runCheckout();
    const webhook = await harness.runWebhook();
    const accountBefore = await harness.runAccount();
    const bannerBefore = await harness.runBanner();
    const browsed = harness.browseRegion(input.browseCountry);
    const accountReloaded = await harness.runAccount();
    const bannerReloaded = await harness.runBanner();
    const startedMail = await harness.runTrialStartedMail();

    const reminderDueBefore = harness.outbox.find((row) => row.kind === 'trial_ending_reminder')?.dueAt ?? null;
    const planChange = await harness.runPlanChange(input.nextSlot, {
        atMs: Date.parse(harness.config.startIso) + DAY_MS,
    });
    const accountAfter = await harness.runAccount();
    const bannerAfter = await harness.runBanner();
    const reminderMail = await harness.runTrialReminderMail();

    return {
        harness,
        review,
        checkout,
        webhook,
        accountBefore,
        bannerBefore,
        browsed,
        accountReloaded,
        bannerReloaded,
        startedMail,
        reminderDueBefore,
        planChange,
        accountAfter,
        bannerAfter,
        reminderMail,
        agreedObserved: {
            reviewConsent: review.consentText,
            checkoutCurrency: checkout.sessionParams.currency,
            mirror: webhook.row,
            accountHtml: accountBefore.html,
            bannerHtml: bannerBefore.html,
        } satisfies ObservedAgreement,
        reloadedObserved: {
            accountHtml: accountReloaded.html,
            bannerHtml: bannerReloaded.html,
        } satisfies ObservedAgreement,
        changedObserved: {
            mirror: planChange.row,
            accountHtml: accountAfter.html,
            bannerHtml: bannerAfter.html,
            reminder: { text: reminderMail.text, trialEnd: reminderMail.trialEnd },
        } satisfies ObservedAgreement,
    };
};

const USD_SCENARIO: TrialScenarioConfig = {
    accountId: '00000000-0000-4000-8000-000000000301',
    accountLabel: 'acct-usd',
    subscriptionId: 'sub_trial_usd_1',
    subscriptionLabel: 'sub-usd',
    customerId: 'cus_trial_usd_1',
    email: 'teacher-usd@example.test',
    slot: 'teacherMonthly',
    country: 'US',
    timeZone: 'America/New_York',
    startIso: '2026-12-01T15:00:00.000Z',
};

const GBP_SCENARIO: TrialScenarioConfig = {
    accountId: '00000000-0000-4000-8000-000000000302',
    accountLabel: 'acct-gbp',
    subscriptionId: 'sub_trial_gbp_1',
    subscriptionLabel: 'sub-gbp',
    customerId: 'cus_trial_gbp_1',
    email: 'teacher-gbp@example.test',
    slot: 'teacherAnnual',
    country: 'GB',
    timeZone: 'Europe/London',
    startIso: '2026-12-01T15:00:00.000Z',
};

describe('ac-2: joined USD and GBP quote stability through a controlled plan change', () => {
    it('keeps a monthly USD trial quote stable across region browsing and updates cleanly to annual USD on subscription.updated', async () => {
        const journey = await runJoinedQuoteJourney({
            config: USD_SCENARIO,
            browseCountry: 'GB',
            nextSlot: 'teacherAnnual',
        });

        expect(agreementMismatches(MONTHLY_USD_AGREED, journey.agreedObserved)).toEqual([]);
        expect(journey.browsed.html).toContain('£18');
        expect(journey.browsed.html).toContain('(VAT included)');
        expect(agreementMismatches(MONTHLY_USD_AGREED, journey.reloadedObserved)).toEqual([]);
        expect(journey.startedMail.text).toContain('$19 + tax a month');
        expect(journey.startedMail.text).not.toContain('£');
        expect(journey.startedMail.text).not.toContain('€');

        expect(agreementMismatches(ANNUAL_USD_CHANGED, journey.changedObserved)).toEqual([]);
        expect(journey.harness.outbox.filter((row) => row.kind === 'trial_ending_reminder')).toHaveLength(1);
        expect(journey.reminderMail.sendAt).toBe(new Date(journey.reminderDueBefore!).toISOString());

        const verdict = journey.harness.evaluate(PLAN_CHANGE_STAGES);
        expect(verdict.verdict).toBe('complete');
        expect(verdict.reasons).toEqual([]);
        expect(
            verdict.report.real_local.some((e) => e.stage === 'plan_change' && e.component === 'handleStripeEvent'),
        ).toBe(true);
        expect(
            verdict.report.simulated_boundary.some(
                (e) => e.stage === 'plan_change' && e.component === 'WebhookStore / remoteSub',
            ),
        ).toBe(true);
        expect(
            verdict.report.simulated_boundary.some(
                (e) => e.stage === 'review' && e.component === 'useBillingCountry / localStorage',
            ),
        ).toBe(true);
    });

    it('keeps an annual GBP trial quote stable across region browsing and updates cleanly to monthly GBP on subscription.updated', async () => {
        const journey = await runJoinedQuoteJourney({
            config: GBP_SCENARIO,
            browseCountry: 'DE',
            nextSlot: 'teacherMonthly',
        });

        expect(agreementMismatches(ANNUAL_GBP_AGREED, journey.agreedObserved)).toEqual([]);
        expect(journey.browsed.html).toContain('€210');
        expect(journey.browsed.html).toContain('(VAT included)');
        expect(agreementMismatches(ANNUAL_GBP_AGREED, journey.reloadedObserved)).toEqual([]);
        expect(journey.startedMail.text).toContain('£180 (VAT included) a year');
        expect(journey.startedMail.text).not.toContain('$');
        expect(journey.startedMail.text).not.toContain('€');

        expect(agreementMismatches(MONTHLY_GBP_CHANGED, journey.changedObserved)).toEqual([]);
        expect(journey.harness.outbox.filter((row) => row.kind === 'trial_ending_reminder')).toHaveLength(1);
        expect(journey.reminderMail.sendAt).toBe(new Date(journey.reminderDueBefore!).toISOString());

        const verdict = journey.harness.evaluate(PLAN_CHANGE_STAGES);
        expect(verdict.verdict).toBe('complete');
        expect(verdict.reasons).toEqual([]);
    });

    it('fails when USD and GBP surfaces are swapped or when a plan change swaps subscription currency through the pipeline', async () => {
        const usd = await runJoinedQuoteJourney({
            config: USD_SCENARIO,
            browseCountry: 'GB',
            nextSlot: 'teacherAnnual',
        });
        const gbp = await runJoinedQuoteJourney({
            config: GBP_SCENARIO,
            browseCountry: 'DE',
            nextSlot: 'teacherMonthly',
        });

        const usdSpecOnGbpAgreed = agreementMismatches(MONTHLY_USD_AGREED, gbp.agreedObserved);
        for (const prefix of ['review:', 'checkout:', 'mirror:', 'account:', 'banner:']) {
            expect(usdSpecOnGbpAgreed.some((m) => m.startsWith(prefix))).toBe(true);
        }
        const usdSpecOnGbpChanged = agreementMismatches(ANNUAL_USD_CHANGED, gbp.changedObserved);
        for (const prefix of ['mirror:', 'account:', 'banner:', 'reminder:']) {
            expect(usdSpecOnGbpChanged.some((m) => m.startsWith(prefix))).toBe(true);
        }

        const gbpSpecOnUsdAgreed = agreementMismatches(ANNUAL_GBP_AGREED, usd.agreedObserved);
        for (const prefix of ['review:', 'checkout:', 'mirror:', 'account:', 'banner:']) {
            expect(gbpSpecOnUsdAgreed.some((m) => m.startsWith(prefix))).toBe(true);
        }
        const gbpSpecOnUsdChanged = agreementMismatches(MONTHLY_GBP_CHANGED, usd.changedObserved);
        for (const prefix of ['mirror:', 'account:', 'banner:', 'reminder:']) {
            expect(gbpSpecOnUsdChanged.some((m) => m.startsWith(prefix))).toBe(true);
        }

        const harness = new TrialAgreementHarness(USD_SCENARIO);
        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runTrialStartedMail();

        const swappedPlanChange = await harness.runPlanChange('teacherAnnual', {
            atMs: Date.parse(harness.config.startIso) + DAY_MS,
            currencyOverride: 'gbp',
        });
        const accountAfterSwap = await harness.runAccount();
        const bannerAfterSwap = await harness.runBanner();
        const reminderAfterSwap = await harness.runTrialReminderMail();

        expect(swappedPlanChange.row.currency).toBe('gbp');
        expect(swappedPlanChange.row.amount_minor).toBe(18000);
        expect(swappedPlanChange.row.tax_inclusive).toBe(true);
        expect(accountAfterSwap.html).toContain('£180 a year (VAT included)');
        expect(bannerAfterSwap.html).toContain('£180 a year (VAT included)');
        expect(reminderAfterSwap.text).toContain('$180 + tax');

        const swapMismatches = agreementMismatches(ANNUAL_USD_CHANGED, {
            mirror: swappedPlanChange.row,
            accountHtml: accountAfterSwap.html,
            bannerHtml: bannerAfterSwap.html,
            reminder: { text: reminderAfterSwap.text, trialEnd: reminderAfterSwap.trialEnd },
        });
        expect(swapMismatches).toContain('mirror: currency gbp !== usd');
        expect(swapMismatches).toContain('account: unexpected currency symbol £');
        expect(swapMismatches).toContain('banner: unexpected currency symbol £');
        expect(swapMismatches).toContain('reminder: expected "charge $190 + tax"');
    });

    it('fails when renewal interval, tax treatment, or reminder trialEnd disagrees with the oracle', async () => {
        const journey = await runJoinedQuoteJourney({
            config: USD_SCENARIO,
            browseCountry: 'GB',
            nextSlot: 'teacherAnnual',
        });

        const flippedIntervalAgreed = agreementMismatches(
            { ...MONTHLY_USD_AGREED, interval: 'year' },
            journey.agreedObserved,
        );
        expect(flippedIntervalAgreed).toContain('review: expected "renews at $19 a year + tax"');
        expect(flippedIntervalAgreed).toContain('mirror: renewal_interval month !== year');
        expect(flippedIntervalAgreed).toContain('account: expected "$19 a year + tax"');
        expect(flippedIntervalAgreed).toContain('banner: expected "$19 a year + tax"');

        const flippedIntervalChanged = agreementMismatches(
            { ...ANNUAL_USD_CHANGED, interval: 'month' },
            journey.changedObserved,
        );
        expect(flippedIntervalChanged).toContain('mirror: renewal_interval year !== month');
        expect(flippedIntervalChanged).toContain('reminder: expected "each month"');

        const flippedTaxAgreed = agreementMismatches(
            { ...MONTHLY_USD_AGREED, taxInclusive: true },
            journey.agreedObserved,
        );
        expect(flippedTaxAgreed).toContain('review: expected "renews at $19 a month (VAT included)"');
        expect(flippedTaxAgreed).toContain('mirror: tax_inclusive false !== true');
        expect(flippedTaxAgreed).toContain('account: expected "$19 a month (VAT included)"');
        expect(flippedTaxAgreed).toContain('banner: expected "$19 a month (VAT included)"');

        const flippedTaxChanged = agreementMismatches(
            { ...ANNUAL_USD_CHANGED, taxInclusive: true },
            journey.changedObserved,
        );
        expect(flippedTaxChanged).toContain('mirror: tax_inclusive false !== true');
        expect(flippedTaxChanged).toContain('reminder: expected "charge $190 (VAT included)"');

        const shiftedTrialEnd = agreementMismatches(
            { ...ANNUAL_USD_CHANGED, trialEndIso: '2026-12-17T04:59:59.000Z' },
            journey.changedObserved,
        );
        expect(shiftedTrialEnd).toContain(
            'mirror: current_period_end 2026-12-16T04:59:59.000Z !== 2026-12-17T04:59:59.000Z',
        );
        expect(shiftedTrialEnd).toContain('reminder: trialEnd 2026-12-16T04:59:59.000Z !== 2026-12-17T04:59:59.000Z');
    });
});
