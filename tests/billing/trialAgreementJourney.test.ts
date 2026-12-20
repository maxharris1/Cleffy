import { createHash } from 'node:crypto';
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
    CONFIRMATION_BUDGET_KEYS,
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
    CANCELLABLE_STATUSES,
    type CancelDeps,
    firstChargeAtOf,
    handleCancel,
    type InvoiceLike,
} from '../../supabase/functions/_shared/cancelFlow';
import {
    type CheckoutDeps,
    type CheckoutSessionParams,
    type ConsentRecord,
    handleCheckout,
} from '../../supabase/functions/_shared/checkoutFlow';
import { TIER_LIMITS } from '../../supabase/functions/_shared/entitlements';
import { LEGAL_VERSIONS } from '../../supabase/functions/_shared/legalVersions';
import { mailLimit } from '../../supabase/functions/_shared/mailBudget';
import { readCappedJson } from '../../supabase/functions/_shared/readCappedJson';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';
import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';
import {
    type CancellationNotice,
    handleStripeEvent,
    holdsRunningSubscription,
    liveSubscriptionOf,
    type PurchaseNotice,
    type StripeEventLike,
    type StripePriceLike,
    type StripeSubscriptionLike,
    type SubscriptionUpsert,
    trialPeriodOf,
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
    | 'conversion'
    | 'cancel'
    | 'lapse'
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
    'conversion',
    'cancel',
    'lapse',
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

const sha256Hex = async (value: string) => createHash('sha256').update(value).digest('hex');

const cancelPost = (body: unknown) =>
    new Request('https://edge.test/functions/v1/billing-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://cleffy.io' },
        body: JSON.stringify(body),
    });

export interface CancelPeekResult {
    email?: string | null;
    plan?: string | null;
    status?: string;
    periodEnd?: string | null;
    alreadyCancelling?: boolean;
    refundEligible?: boolean;
    code?: string;
}

export interface CancelConfirmResult {
    cancelled?: boolean;
    cancelledAt?: string;
    endsAt?: string | null;
    refundRequested?: boolean;
    refundRequestFailed?: boolean;
    code?: string;
}

export interface RunCancelResult {
    peekStatus: number;
    peek: CancelPeekResult;
    cancelStatus: number;
    cancel: CancelConfirmResult;
    webhookStatus: number | null;
    row: SubscriptionUpsert | null;
    refundEmailsSent: number;
}

export interface RunConversionResult {
    status: number;
    row: SubscriptionUpsert;
    paidAtIso: string;
    amountPaid: number;
}

export interface RunLapseResult {
    status: number;
    row: SubscriptionUpsert;
}

const advanceIntervalSec = (startSec: number, interval: billingTerms.RenewalInterval): number => {
    const date = new Date(startSec * 1000);
    if (interval === 'year') {
        date.setUTCFullYear(date.getUTCFullYear() + 1);
    } else {
        date.setUTCMonth(date.getUTCMonth() + 1);
    }
    return Math.floor(date.getTime() / 1000);
};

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

export class JourneyBillingStore implements WebhookStore {
    readonly claimedEvents = new Set<string>();
    readonly customers = new Map<string, string>();
    readonly subscriptions = new Map<string, SubscriptionUpsert>();
    readonly remote = new Map<string, StripeSubscriptionLike>();
    readonly trials: Array<{ userId: string; subscriptionId: string; trialStartIso: string; trialEndIso: string }> = [];
    readonly invoices: InvoiceLike[] = [];
    readonly cancellationNotices: CancellationNotice[] = [];
    readonly archivedCounts: number[] = [];

    constructor(
        readonly billing: FakeBilling,
        private readonly onPurchaseNotice?: (notice: PurchaseNotice) => Promise<void> | void,
    ) {}

    claimEvent: WebhookStore['claimEvent'] = async (id) => {
        if (this.claimedEvents.has(id)) {
            return 'done';
        }
        this.claimedEvents.add(id);
        return 'claimed';
    };
    markEventDone = async () => undefined;
    releaseEvent = async (id: string) => {
        this.claimedEvents.delete(id);
    };

    userIdForCustomer = async (customerId: string) => this.customers.get(customerId) ?? null;
    linkCustomer = async (customerId: string, userId: string) => {
        this.customers.set(customerId, userId);
    };
    recordTrialUse: WebhookStore['recordTrialUse'] = async (userId, subscriptionId, trialStartIso, trialEndIso) => {
        this.trials.push({ userId, subscriptionId, trialStartIso, trialEndIso });
    };

    upsertSubscription: WebhookStore['upsertSubscription'] = async (row) => {
        this.subscriptions.set(row.stripe_subscription_id, row);
        this.billing.subscriptions = [...this.subscriptions.values()].map((entry) => ({
            user_id: entry.user_id,
            tier: entry.tier,
            status: entry.status,
            current_period_end: entry.current_period_end,
            cancel_at_period_end: entry.cancel_at_period_end,
        }));
        return { outcome: 'written' };
    };
    fetchSubscription = async (id: string) => this.remote.get(id) ?? null;
    userIdForSubscription = async (id: string) => this.subscriptions.get(id)?.user_id ?? null;
    storedStatusOf = async (id: string) => this.subscriptions.get(id)?.status ?? null;
    applyFreeTierArchival = async (userId: string) => {
        this.archivedCounts.push(await this.billing.applyFreeTierArchival(userId));
    };
    restorePlanArchivedScores = async (userId: string) => {
        await this.billing.restorePlanArchivedScores(userId);
    };

    lockSubscription = async () => 'lock-1';
    unlockSubscription = async () => undefined;
    cancelDuplicateSubscription: WebhookStore['cancelDuplicateSubscription'] = async () => ({
        stopped: true,
        refund: 'nothing_to_refund',
        detail: 'not reached',
    });
    pendingDuplicateUndo = async () => null;
    recordPendingDuplicateUndo = async () => undefined;
    settleDuplicateUndo = async () => undefined;
    recordPurchaseNotice = async (notice: PurchaseNotice) => this.onPurchaseNotice?.(notice);
    recordCancellationNotice = async (notice: CancellationNotice) => {
        this.cancellationNotices.push(notice);
    };
    accountDeletionPending: WebhookStore['accountDeletionPending'] = async () => 'clear';
    subscriptionForCharge: WebhookStore['subscriptionForCharge'] = async () => ({ kind: 'no_invoice' });
    refundedByDuplicateLedger = async () => false;
    cancelSubscriptionNow: WebhookStore['cancelSubscriptionNow'] = async () => 'failed';
    log = () => undefined;
}

export class TrialAgreementHarness {
    readonly config: ResolvedScenarioConfig;
    readonly billing: FakeBilling;
    readonly resend = new FakeResend();
    readonly store: JourneyBillingStore;
    readonly subscriptions: JourneyBillingStore['subscriptions'];
    readonly trials: JourneyBillingStore['trials'];
    readonly users = new Map<string, { email: string; displayName: string }>();
    readonly consents = new Map<string, StoredConsent>();
    readonly settled: Array<{ kind: OutboxRow['kind']; outcome: Delivery['outcome']; reason: string | null }> = [];
    readonly budgetReserved = new Map<string, number>();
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
    private planChangeSeq = 0;
    private conversionSeq = 0;
    private cancelSeq = 0;
    private lapseSeq = 0;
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
        this.store = new JourneyBillingStore(this.billing, (notice) => this.recordPurchaseNotice(notice));
        this.subscriptions = this.store.subscriptions;
        this.trials = this.store.trials;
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

    runReview(atMs?: number): { trialEndsOn: string; consentText: string; html: string } {
        const { accountId, accountLabel, slot, country, timeZone, startIso } = this.config;
        this.setClock(atMs ?? Date.parse(startIso));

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

    async attemptCheckout(): Promise<{
        status: number;
        body: unknown;
        sessionId: string | null;
        sessionParams: CheckoutSessionParams | null;
    }> {
        if (!this.trialEndsOn || !this.consentText) {
            throw new Error('runReview() must run before attemptCheckout()');
        }
        const { accountId, customerId, email, slot, country, timeZone } = this.config;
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
        const body = (await res.json().catch(() => null)) as unknown;
        const sessionParams = capturedParams as CheckoutSessionParams | null;
        return {
            status: res.status,
            body,
            sessionId: res.status === 200 && sessionParams ? createdSessionId : null,
            sessionParams,
        };
    }

    async runCheckout(): Promise<{ status: number; sessionId: string; sessionParams: CheckoutSessionParams }> {
        const { accountLabel, slot, country } = this.config;
        const attempt = await this.attemptCheckout();
        if (attempt.status !== 200 || !attempt.sessionId || !attempt.sessionParams) {
            throw new Error(`handleCheckout failed with status ${attempt.status}`);
        }

        const { sessionId, sessionParams } = attempt;
        this.sessionId = sessionId;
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

        return { status: attempt.status, sessionId, sessionParams };
    }

    async runWebhook(options?: { trialEndIso?: string }): Promise<{ status: number; row: SubscriptionUpsert }> {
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
        const trialEndSec = options?.trialEndIso
            ? Math.floor(Date.parse(options.trialEndIso) / 1000)
            : (this.sessionParams.subscription_data?.trial_end ?? startSec + billingTerms.TRIAL_DAYS * (DAY_MS / 1000));
        const amountMinor = billingTerms.PLAN_PRICES[slot][currency];
        const interval = billingTerms.PLAN_INTERVALS[slot];
        const taxBehavior = billingTerms.TAX_INCLUSIVE[currency] ? 'inclusive' : 'exclusive';

        this.store.remote.set(subscriptionId, {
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
        });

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

        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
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

    private recordPurchaseNotice(notice: PurchaseNotice): void {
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
    }

    async runPlanChange(
        nextSlot: TeacherTrialSlot,
        options: { atMs?: number; currencyOverride?: billingTerms.Currency } = {},
    ): Promise<{ status: number; row: SubscriptionUpsert }> {
        const { accountLabel, subscriptionId, subscriptionLabel } = this.config;
        const remote = this.store.remote.get(subscriptionId);
        if (!this.webhookRan || !remote) {
            throw new Error('runWebhook() must run before runPlanChange()');
        }
        if (options.atMs !== undefined) {
            this.setClock(options.atMs);
        }
        const currency = options.currencyOverride ?? (remote.currency as billingTerms.Currency | null);
        if (!currency) {
            throw new Error('remote subscription has no currency');
        }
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
        const updated = {
            ...remote,
            currency,
            items: { data: [{ quantity: 1, price: nextPrice }] },
        };
        this.store.remote.set(subscriptionId, updated);

        const event: StripeEventLike = {
            id: `evt_plan_change_${++this.planChangeSeq}`,
            type: 'customer.subscription.updated',
            created: Math.floor(this.billing.now.getTime() / 1000),
            data: {
                object: updated,
                previous_attributes: { items: remote.items },
            },
        };

        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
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

    async runConversion(
        options: { atMs?: number; renewalEndIso?: string; amountPaid?: number } = {},
    ): Promise<RunConversionResult> {
        const { accountLabel, subscriptionId, subscriptionLabel, slot } = this.config;
        const remote = this.store.remote.get(subscriptionId);
        if (!this.webhookRan || !remote) {
            throw new Error('runWebhook() must run before runConversion()');
        }
        const atMs =
            options.atMs ??
            (typeof remote.trial_end === 'number' ? remote.trial_end * 1000 : this.billing.now.getTime());
        this.setClock(atMs);
        const convertedSec = Math.floor(atMs / 1000);

        const price = remote.items?.data?.[0]?.price;
        const interval: billingTerms.RenewalInterval =
            price?.recurring?.interval === 'month' || price?.recurring?.interval === 'year'
                ? price.recurring.interval
                : billingTerms.PLAN_INTERVALS[slot];
        const nextPeriodEndSec = options.renewalEndIso
            ? Math.floor(Date.parse(options.renewalEndIso) / 1000)
            : advanceIntervalSec(convertedSec, interval);

        const currency = (remote.currency as billingTerms.Currency | null) ?? 'usd';
        const amountPaid = options.amountPaid ?? price?.unit_amount ?? billingTerms.PLAN_PRICES[slot][currency];
        if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
            throw new Error(`conversion amountPaid must be positive, got ${String(amountPaid)}`);
        }

        const active: StripeSubscriptionLike = {
            ...remote,
            status: 'active',
            current_period_end: nextPeriodEndSec,
            cancel_at_period_end: false,
        };
        this.store.remote.set(subscriptionId, active);
        this.store.invoices.push({
            status: 'paid',
            amount_paid: amountPaid,
            created: convertedSec,
            status_transitions: { paid_at: convertedSec },
        });

        const event: StripeEventLike = {
            id: `evt_conversion_updated_${++this.conversionSeq}`,
            type: 'customer.subscription.updated',
            created: convertedSec,
            data: {
                object: active,
                previous_attributes: { status: remote.status },
            },
        };
        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
        const row = this.subscriptions.get(subscriptionId);
        if (result.status !== 200 || result.body.applied !== 'subscription_upserted' || !row) {
            throw new Error(`handleStripeEvent(conversion) failed with status ${result.status}`);
        }

        this.recordReceipt({
            stage: 'conversion',
            accountId: row.user_id,
            subscriptionId: row.stripe_subscription_id,
            summary: `${accountLabel} converted ${subscriptionLabel} to active`,
        });
        this.recordBoundary({
            stage: 'conversion',
            assertion: 'handleStripeEvent mirrors trial-to-active conversion on customer.subscription.updated',
            boundary: 'real_local',
            component: 'handleStripeEvent',
            required: true,
            summary: `${accountLabel} processed conversion subscription.updated into mirror`,
        });
        this.recordBoundary({
            stage: 'conversion',
            assertion: 'JourneyBillingStore synthetic remote active subscription and paid positive invoice',
            boundary: 'simulated_boundary',
            component: 'JourneyBillingStore / remoteSub / invoices',
            required: true,
            summary: `${accountLabel} simulated remote active subscription and positive paid invoice`,
        });

        return {
            status: result.status,
            row,
            paidAtIso: new Date(convertedSec * 1000).toISOString(),
            amountPaid,
        };
    }

    async runResubscribe({ atMs, amountPaid }: { atMs: number; amountPaid?: number }) {
        const { customerId, subscriptionId, slot, country } = this.config;
        const trial = this.store.remote.get(subscriptionId);
        if (trial?.status !== 'canceled' || !this.sessionParams || !this.sessionId) {
            throw new Error('runLapse() must run before runResubscribe()');
        }

        const currency = this.sessionParams.currency;
        const paid = amountPaid ?? billingTerms.PLAN_PRICES[slot][currency];
        if (!Number.isFinite(paid) || paid <= 0) {
            throw new Error('resubscription amountPaid must be positive');
        }
        this.setClock(atMs);
        const paidSec = Math.floor(atMs / 1000);
        const newId = `${subscriptionId}_resub`;
        this.store.remote.set(newId, {
            id: newId,
            customer: customerId,
            status: 'active',
            currency,
            items: trial.items,
            current_period_end: advanceIntervalSec(paidSec, billingTerms.PLAN_INTERVALS[slot]),
            cancel_at_period_end: false,
        });
        this.store.invoices.push({
            status: 'paid',
            amount_paid: paid,
            created: paidSec,
            status_transitions: { paid_at: paidSec },
        });

        const event: StripeEventLike = {
            id: 'evt_checkout_resub',
            type: 'checkout.session.completed',
            created: paidSec,
            data: {
                object: {
                    id: `${this.sessionId}_resub`,
                    mode: 'subscription',
                    customer: customerId,
                    subscription: newId,
                    client_reference_id: this.sessionParams.client_reference_id,
                    currency,
                    amount_total: paid,
                    created: paidSec,
                    customer_details: { address: { country } },
                },
            },
        };
        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
        const row = this.subscriptions.get(newId);
        if (result.status !== 200 || result.body.applied !== 'subscription_upserted' || !row) {
            throw new Error(`handleStripeEvent(resubscribe) failed with status ${result.status}`);
        }
        return { row, paidAtIso: new Date(paidSec * 1000).toISOString() };
    }

    private cancelDeps(tokenHash: string, subscriptionId: string): CancelDeps {
        const { accountId } = this.config;
        let used = false;
        return {
            json: jsonResponse,
            readJson: readCappedJson,
            options: () => new Response(null, { status: 204 }),
            clientKey: () => '127.0.0.1',
            checkRateLimit: async () => ({ ok: true }),
            modeForRequest: () => 'live',
            appOrigin: () => 'https://cleffy.io',
            sha256Hex,
            queueCancelLink: async () => undefined,
            sendQueued: () => undefined,
            emailOfUser: async (id) => this.users.get(id)?.email ?? null,
            cancellableSubscription: async (userId) => {
                const row = this.subscriptions.get(subscriptionId);
                if (!row || row.user_id !== userId || !CANCELLABLE_STATUSES.includes(row.status)) {
                    return null;
                }
                return {
                    subscriptionId: row.stripe_subscription_id,
                    priceId: row.price_id,
                    status: row.status,
                    periodEnd: row.current_period_end,
                    cancelAtPeriodEnd: row.cancel_at_period_end,
                };
            },
            firstChargeAt: async () => firstChargeAtOf(this.store.invoices),
            readToken: async (hash) =>
                hash === tokenHash && !used ? { userId: accountId, mode: 'live', refundRequest: null } : null,
            consumeToken: async (hash) => {
                if (hash !== tokenHash) {
                    return 'not_found';
                }
                if (used) {
                    return 'used';
                }
                used = true;
                return 'consumed';
            },
            liveSubscription: async (id) => {
                const remote = this.store.remote.get(id);
                return remote ? liveSubscriptionOf(remote) : null;
            },
            cancelAtPeriodEnd: async (id) => {
                const remote = this.store.remote.get(id);
                if (!remote) {
                    throw new Error('missing remote subscription');
                }
                const updated = { ...remote, cancel_at_period_end: true };
                this.store.remote.set(id, updated);
                return liveSubscriptionOf(updated);
            },
            sendEmail: this.sendEmail,
            idempotencyKey: resendIdempotencyKey,
            terms: billingTerms,
            planNameForPrice: (id) => {
                const slot = id && LIVE_TO_SLOT.get(id);
                return slot ? billingTerms.PLAN_NAMES[slot] : null;
            },
            accountDeletionPending: async () => 'clear',
            releaseTokenIfDeletionPending: async () => 'clear',
            keepRefundRequest: async (_hash, request) => request,
            now: () => this.billing.now.getTime(),
            logError: () => undefined,
        };
    }

    async runCancel(
        options: { atMs?: number; requestRefund?: boolean; subscriptionId?: string } = {},
    ): Promise<RunCancelResult> {
        if (!this.webhookRan) {
            throw new Error('runWebhook() must run before runCancel()');
        }
        if (options.atMs !== undefined) {
            this.setClock(options.atMs);
        }
        const { accountLabel } = this.config;
        const subscriptionId = options.subscriptionId ?? this.config.subscriptionId;
        const subscriptionLabel =
            subscriptionId === this.config.subscriptionId ? this.config.subscriptionLabel : 'resubscription';
        const seq = ++this.cancelSeq;
        const token = `synthetic-cancel-link-${seq}`;
        const deps = this.cancelDeps(await sha256Hex(token), subscriptionId);
        const prevCancelling = this.store.remote.get(subscriptionId)?.cancel_at_period_end;
        const sentBefore = this.resend.delivered.length;
        const peekResponse = await handleCancel(cancelPost({ action: 'peek', token }), deps);
        const peek: CancelPeekResult = await peekResponse.json();
        const cancelResponse = await handleCancel(
            cancelPost({ action: 'cancel', token, requestRefund: options.requestRefund ?? false }),
            deps,
        );
        const cancel: CancelConfirmResult = await cancelResponse.json();
        const responses = {
            peekStatus: peekResponse.status,
            peek,
            cancelStatus: cancelResponse.status,
            cancel,
            refundEmailsSent: this.resend.delivered.length - sentBefore,
        };
        if (cancelResponse.status !== 200 || cancel.cancelled !== true) {
            return { ...responses, webhookStatus: null, row: this.subscriptions.get(subscriptionId) ?? null };
        }

        const event: StripeEventLike = {
            id: `evt_cancel_updated_${seq}`,
            type: 'customer.subscription.updated',
            created: Math.floor(this.billing.now.getTime() / 1000),
            data: {
                object: this.store.remote.get(subscriptionId)!,
                previous_attributes: { cancel_at_period_end: prevCancelling },
            },
        };
        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
        const row = this.subscriptions.get(subscriptionId);
        if (result.status !== 200 || result.body.applied !== 'subscription_upserted' || !row) {
            throw new Error(`handleStripeEvent(cancel) failed with status ${result.status}`);
        }
        this.recordReceipt({
            stage: 'cancel',
            accountId: row.user_id,
            subscriptionId: row.stripe_subscription_id,
            summary: `${accountLabel} scheduled cancellation of ${subscriptionLabel}`,
        });
        this.recordBoundary({
            stage: 'cancel',
            assertion: 'handleCancel schedules cancellation and handleStripeEvent mirrors the update',
            boundary: 'real_local',
            component: 'handleCancel / handleStripeEvent',
            required: true,
            summary: `${accountLabel} processed cancellation and subscription update`,
        });
        this.recordBoundary({
            stage: 'cancel',
            assertion: 'In-memory cancel link, invoices, Stripe subscription and mail transport',
            boundary: 'simulated_boundary',
            component: 'CancelDeps / JourneyBillingStore / FakeResend',
            required: true,
            summary: `${accountLabel} used a synthetic cancel link and local subscription store`,
        });
        return { ...responses, webhookStatus: result.status, row };
    }

    async runLapse(options: { atMs?: number } = {}): Promise<RunLapseResult> {
        const { accountLabel, subscriptionId, subscriptionLabel } = this.config;
        const remote = this.store.remote.get(subscriptionId);
        if (!this.webhookRan || !remote) {
            throw new Error('runWebhook() must run before runLapse()');
        }
        if (options.atMs !== undefined) {
            this.setClock(options.atMs);
        }
        const endedSec = Math.floor(this.billing.now.getTime() / 1000);
        const deleted: StripeSubscriptionLike = { ...remote, status: 'canceled', ended_at: endedSec };
        this.store.remote.set(subscriptionId, deleted);

        const event: StripeEventLike = {
            id: `evt_lapse_deleted_${++this.lapseSeq}`,
            type: 'customer.subscription.deleted',
            created: endedSec,
            data: { object: deleted },
        };
        const result = await handleStripeEvent(event, this.store, PRICE_TIERS);
        const row = this.subscriptions.get(subscriptionId);
        if (result.status !== 200 || result.body.applied !== 'subscription_upserted' || !row) {
            throw new Error(`handleStripeEvent(lapse) failed with status ${result.status}`);
        }
        this.recordReceipt({
            stage: 'lapse',
            accountId: row.user_id,
            subscriptionId: row.stripe_subscription_id,
            summary: `${accountLabel} lapsed ${subscriptionLabel} to free tier`,
        });
        this.recordBoundary({
            stage: 'lapse',
            assertion: 'handleStripeEvent mirrors customer.subscription.deleted and archives excess scores',
            boundary: 'real_local',
            component: 'handleStripeEvent',
            required: true,
            summary: `${accountLabel} processed subscription.deleted into mirror`,
        });
        this.recordBoundary({
            stage: 'lapse',
            assertion: 'JourneyBillingStore and FakeBilling stand in for Postgres subscription mirror and archival',
            boundary: 'simulated_boundary',
            component: 'JourneyBillingStore / FakeBilling',
            required: true,
            summary: `${accountLabel} archived excess scores in FakeBilling on lapse`,
        });
        return { status: result.status, row };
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

    async runTrialStartedMail(atMs?: number): Promise<{ subject: string; text: string; html: string }> {
        const { accountLabel, subscriptionLabel, startIso } = this.config;
        this.setClock(atMs ?? Date.parse(startIso));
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

        return { subject: sent.subject, text: sent.text, html: sent.html };
    }

    async runTrialReminderMail(options?: {
        allowReschedule?: boolean;
    }): Promise<{ subject: string; text: string; html: string; sendAt: string; trialEnd: string | null }> {
        const { accountLabel, subscriptionLabel } = this.config;
        let reminderRow = this.outbox.find((row) => row.kind === 'trial_ending_reminder' && row.status === 'pending');
        if (!reminderRow) {
            throw new Error('no trial_ending_reminder row queued');
        }
        this.setClock(reminderRow.dueAt);
        if (options?.allowReschedule) {
            const remote = this.store.remote.get(this.config.subscriptionId);
            const trial = remote && trialPeriodOf(remote);
            if (trial && reminderRow.payload.trialEnd !== trial.endIso) {
                const firstPass = await this.drainDueMail();
                if (firstPass.length !== 0) {
                    throw new Error('expected shifted reminder to reschedule before sending');
                }
                reminderRow = this.outbox.find(
                    (row) => row.kind === 'trial_ending_reminder' && row.status === 'pending',
                );
                if (!reminderRow) {
                    throw new Error('trial_ending_reminder was dropped instead of rescheduled');
                }
                this.setClock(reminderRow.dueAt);
            }
        }
        const trialEnd = typeof reminderRow.payload.trialEnd === 'string' ? reminderRow.payload.trialEnd : null;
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
            html: sent.html,
            sendAt: new Date(reminderRow.dueAt).toISOString(),
            trialEnd,
        };
    }

    private async drainOneEmail(expectedKind: OutboxRow['kind']): Promise<{
        subject: string;
        text: string;
        html: string;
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
        const body = JSON.parse(delivered.body) as { subject: string; text: string; html: string };
        return {
            subject: body.subject,
            text: body.text,
            html: body.html,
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

    private sendEmail: TrialReminderDeps['sendEmail'] = (to, message, options) =>
        sendViaResend({
            apiKey: 're_test_local',
            idempotencyKey: options.idempotencyKey,
            email: {
                from: 'Cleffy <noreply@cleffy.io>',
                to: [to],
                subject: message.subject,
                text: message.text,
                html: message.html,
                reply_to: options.replyTo,
            },
            fetch: this.resend.fetch,
        });

    async drainDueMail(): Promise<StoredOutboxRow[]> {
        const { cardLast4 } = this.config;
        const sentRows: StoredOutboxRow[] = [];
        const deliveryDeps: TrialReminderDeps = {
            checkRateLimit: async (key) => {
                this.budgetReserved.set(key, (this.budgetReserved.get(key) ?? 0) + 1);
                return { ok: true };
            },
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
            sendEmail: this.sendEmail,
            idempotencyKey: resendIdempotencyKey,
            slotForPrice: (id) => LIVE_TO_SLOT.get(id) ?? null,
            storefrontOrigin: () => 'https://cleffy.io',
            readTrialSubscription: async (_mode, subId): Promise<TrialSubscriptionSnapshot | 'missing'> => {
                const sub = this.store.remote.get(subId);
                if (!sub) {
                    return 'missing';
                }
                const live = liveSubscriptionOf(sub);
                const price = sub.items?.data?.[0]?.price;
                const { currency } = sub;
                const optionAmount = currency ? price?.currency_options?.[currency]?.unit_amount : null;
                const baseAmount = currency && price?.currency === currency ? price.unit_amount : null;
                return {
                    status: live.status,
                    cancelling: live.cancelling,
                    trialEnd: trialPeriodOf(sub)?.endIso ?? null,
                    priceId: price?.id ?? null,
                    amountMinor: optionAmount ?? baseAmount ?? null,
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
                this.settled.push({
                    kind: claimed.kind,
                    outcome: delivery.outcome,
                    reason: 'reason' in delivery ? delivery.reason : null,
                });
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

describe('JourneyBillingStore remote read and outbox observation', () => {
    it('settles a remotely cancelling trial reminder without reserving mail budget', async () => {
        const harness = new TrialAgreementHarness();
        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runTrialStartedMail();

        const budgetBefore = new Map(harness.budgetReserved);
        expect(budgetBefore.get(CONFIRMATION_BUDGET_KEYS.hour)).toBe(1);
        expect(budgetBefore.get(CONFIRMATION_BUDGET_KEYS.day)).toBe(1);
        const settledBefore = harness.settled.length;
        const sentBefore = harness.resend.delivered.length;
        const { subscriptionId } = harness.config;
        const remote = harness.store.remote.get(subscriptionId)!;
        harness.store.remote.set(subscriptionId, { ...remote, cancel_at_period_end: true });
        expect(harness.subscriptions.get(subscriptionId)?.cancel_at_period_end).toBe(false);

        const reminder = harness.outbox.find((row) => row.kind === 'trial_ending_reminder')!;
        harness.setClock(reminder.dueAt);
        expect(await harness.drainDueMail()).toHaveLength(0);
        expect(harness.resend.delivered).toHaveLength(sentBefore);
        expect(harness.settled.slice(settledBefore)).toEqual([
            { kind: 'trial_ending_reminder', outcome: 'done', reason: 'cancelling' },
        ]);
        expect(harness.budgetReserved).toEqual(budgetBefore);
    });
});

export const TRIAL_END_ORACLE = '2026-12-16T04:59:59.000Z';

describe('ac-1: Teacher trial cancellation before expiry', () => {
    const cancelledAt = '2026-12-04T15:00:00.000Z';
    const stages = ['review', 'checkout', 'webhook', 'trial_started_mail', 'cancel'] as const;

    const startTrial = async (amountPaid: number) => {
        const harness = new TrialAgreementHarness();
        const review = harness.runReview();
        const checkout = await harness.runCheckout();
        await harness.runWebhook();
        await harness.runTrialStartedMail();
        harness.store.invoices.push({
            status: 'paid',
            amount_paid: amountPaid,
            status_transitions: { paid_at: Math.floor(Date.now() / 1000) },
        });
        return { harness, review, checkout };
    };

    it('keeps the agreed end, declines a refund for a $0 invoice and suppresses the queued reminder', async () => {
        const { harness, review, checkout } = await startTrial(0);
        const { accountId, subscriptionId } = harness.config;
        expect(review.trialEndsOn).toBe('2026-12-15');
        expect(checkout.sessionParams.subscription_data?.trial_end).toBe(Date.parse(TRIAL_END_ORACLE) / 1000);
        expect(firstChargeAtOf(harness.store.invoices)).toBeNull();
        const reminder = harness.outbox.find((row) => row.kind === 'trial_ending_reminder')!;
        expect(reminder.payload).toMatchObject({ userId: accountId, subscriptionId, trialEnd: TRIAL_END_ORACLE });
        expect(reminder.dueAt).toBeGreaterThan(Date.parse(cancelledAt));
        expect(reminder.dueAt).toBeLessThan(Date.parse(TRIAL_END_ORACLE));

        const result = await harness.runCancel({ atMs: Date.parse(cancelledAt), requestRefund: true });
        expect(result).toMatchObject({
            peekStatus: 200,
            peek: { status: 'trialing', alreadyCancelling: false, periodEnd: TRIAL_END_ORACLE, refundEligible: false },
            cancelStatus: 200,
            cancel: {
                cancelled: true,
                cancelledAt,
                endsAt: TRIAL_END_ORACLE,
                refundRequested: false,
                refundRequestFailed: false,
            },
            refundEmailsSent: 0,
            webhookStatus: 200,
            row: { status: 'trialing', cancel_at_period_end: true, current_period_end: TRIAL_END_ORACLE },
        });
        expect(harness.store.cancellationNotices).toMatchObject([
            { userId: accountId, subscriptionId, endsAt: TRIAL_END_ORACLE, cancelledAt },
        ]);

        const budgetBefore = new Map(harness.budgetReserved);
        const settledBefore = harness.settled.length;
        harness.setClock(reminder.dueAt);
        expect(await harness.drainDueMail()).toEqual([]);
        expect(harness.settled.slice(settledBefore)).toEqual([
            { kind: 'trial_ending_reminder', outcome: 'done', reason: 'cancelling' },
        ]);
        expect(harness.resend.delivered).toHaveLength(1);
        expect(harness.resend.requests).toHaveLength(1);
        expect(harness.budgetReserved).toEqual(budgetBefore);

        const verdict = harness.evaluate(stages);
        expect(verdict).toMatchObject({ verdict: 'complete', reasons: [] });
        for (const boundary of ['real_local', 'simulated_boundary'] as const) {
            expect(verdict.report[boundary]).toContainEqual(
                expect.objectContaining({ stage: 'cancel', required: true }),
            );
        }
    });

    it('allows a refund request for a recent nonzero payment', async () => {
        const { harness } = await startTrial(100);
        const result = await harness.runCancel({ atMs: Date.parse(cancelledAt), requestRefund: true });
        expect(result.peek.refundEligible).toBe(true);
        expect(result.cancel.refundRequested).toBe(true);
        expect(result.refundEmailsSent).toBe(1);
    });

    it('rejects disconnected or unredacted cancel receipts', async () => {
        const { harness } = await startTrial(0);
        await harness.runCancel({ atMs: Date.parse(cancelledAt) });
        const withCancel = (changes: Partial<StageReceipt>) =>
            verdictOf(harness, {
                requiredStages: stages,
                receipts: harness.receipts.map((r) => (r.stage === 'cancel' ? { ...r, ...changes } : r)),
            });
        expect(withCancel({ subscriptionId: 'sub_other' }).reasons).toContain('stage "cancel" subscription mismatch');
        expect(() => withCancel({ summary: harness.config.email })).toThrow(/outcome\(\) refused/);
    });
});

interface ObservedCancellationLifecycle {
    cancel: RunCancelResult;
    cancellationNoticeEndsAt: string | null;
    reminderDrained: number;
    reminderSettled: Array<{ kind: OutboxRow['kind']; outcome: Delivery['outcome']; reason: string | null }>;
    reminderEmailsSent: number;
    reminderBudgetDelta: number;
    beforeEnd: Entitlements;
    planLapseBeforeEnd: number;
    atEndBeforeLapse: Entitlements;
    planLapseBeforeWebhook: number;
    archivedCountsBeforeLapse: number[];
    lapse: RunLapseResult;
    atEndAfterLapse: Entitlements;
    activeScoresAfterLapse: string[];
    archivedScoresAfterLapse: Array<{ id: string; reason: 'plan_lapse' | 'owner' }>;
    archivedCountsAfterLapse: number[];
    firstChargeAt: number | null;
    refundEligibleAfterLapse: boolean;
    postLapseCancel: RunCancelResult;
    totalDeliveredEmails: number;
}

const CANCEL_LAPSE_STAGES: readonly JourneyStage[] = [
    'review',
    'checkout',
    'webhook',
    'trial_started_mail',
    'cancel',
    'lapse',
];

const probeLifecycle = async (
    probeEndIso: string,
    options: { webhookTrialEndIso?: string } = {},
): Promise<{ harness: TrialAgreementHarness; observed: ObservedCancellationLifecycle }> => {
    const cancelledAtMs = Date.parse('2026-12-04T15:00:00.000Z');
    const probeEndMs = Date.parse(probeEndIso);
    const harness = new TrialAgreementHarness();
    const { accountId } = harness.config;

    harness.runReview();
    await harness.runCheckout();
    await harness.runWebhook(options.webhookTrialEndIso ? { trialEndIso: options.webhookTrialEndIso } : undefined);
    await harness.runTrialStartedMail();

    harness.store.invoices.push({
        status: 'paid',
        amount_paid: 0,
        status_transitions: { paid_at: Math.floor(harness.billing.now.getTime() / 1000) },
    });
    for (const id of ['score-1', 'score-2', 'score-3', 'score-4', 'score-5']) {
        await harness.billing.insertScore(accountId, id);
    }
    await harness.billing.insertScore(accountId, 'score-owner');
    harness.billing.archiveScore(accountId, 'score-owner');

    const cancel = await harness.runCancel({ atMs: cancelledAtMs, requestRefund: true });
    const reminder = harness.outbox.find((row) => row.kind === 'trial_ending_reminder')!;
    const budgetBefore = new Map(harness.budgetReserved);
    const settledBefore = harness.settled.length;
    const deliveredBefore = harness.resend.delivered.length;

    harness.setClock(reminder.dueAt);
    const drained = await harness.drainDueMail();
    const budgetKeys = new Set([...budgetBefore.keys(), ...harness.budgetReserved.keys()]);
    let reminderBudgetDelta = 0;
    for (const key of budgetKeys) {
        reminderBudgetDelta += (harness.budgetReserved.get(key) ?? 0) - (budgetBefore.get(key) ?? 0);
    }

    const planLapseCount = () =>
        (harness.billing.archivedScores.get(accountId) ?? []).filter((entry) => entry.reason === 'plan_lapse').length;

    harness.setClock(probeEndMs - 1);
    const beforeEnd = await harness.projectEntitlements();
    const planLapseBeforeEnd = planLapseCount();

    harness.setClock(probeEndMs);
    const atEndBeforeLapse = await harness.projectEntitlements();
    const planLapseBeforeWebhook = planLapseCount();
    const archivedCountsBeforeLapse = [...harness.store.archivedCounts];

    const lapse = await harness.runLapse({ atMs: probeEndMs });
    const atEndAfterLapse = await harness.projectEntitlements();
    const firstChargeAt = firstChargeAtOf(harness.store.invoices);
    const refundEligibleAfterLapse = billingTerms.withinRefundWindow(firstChargeAt, probeEndMs);
    const postLapseCancel = await harness.runCancel({ atMs: probeEndMs, requestRefund: true });

    return {
        harness,
        observed: {
            cancel,
            cancellationNoticeEndsAt: harness.store.cancellationNotices[0]?.endsAt ?? null,
            reminderDrained: drained.length,
            reminderSettled: harness.settled.slice(settledBefore),
            reminderEmailsSent: harness.resend.delivered.length - deliveredBefore,
            reminderBudgetDelta,
            beforeEnd,
            planLapseBeforeEnd,
            atEndBeforeLapse,
            planLapseBeforeWebhook,
            archivedCountsBeforeLapse,
            lapse,
            atEndAfterLapse,
            activeScoresAfterLapse: [...(harness.billing.activeScores.get(accountId) ?? [])],
            archivedScoresAfterLapse: [...(harness.billing.archivedScores.get(accountId) ?? [])],
            archivedCountsAfterLapse: [...harness.store.archivedCounts],
            firstChargeAt,
            refundEligibleAfterLapse,
            postLapseCancel,
            totalDeliveredEmails: harness.resend.delivered.length,
        },
    };
};

const lifecycleMismatches = (oracleEndIso: string, observed: ObservedCancellationLifecycle): string[] => {
    const mismatches: string[] = [];
    const check = (ok: boolean, message: string) => {
        if (!ok) {
            mismatches.push(message);
        }
    };
    const { cancel, beforeEnd, atEndBeforeLapse, lapse, atEndAfterLapse, postLapseCancel } = observed;

    check(cancel.peekStatus === 200, `cancel: peekStatus ${cancel.peekStatus} !== 200`);
    check(
        cancel.peek.periodEnd === oracleEndIso,
        `cancel: peek.periodEnd ${String(cancel.peek.periodEnd)} !== ${oracleEndIso}`,
    );
    check(
        cancel.cancelStatus === 200 && cancel.cancel.cancelled === true,
        `cancel: cancelStatus ${cancel.cancelStatus}`,
    );
    check(cancel.cancel.endsAt === oracleEndIso, `cancel: endsAt ${String(cancel.cancel.endsAt)} !== ${oracleEndIso}`);
    check(cancel.webhookStatus === 200, `cancel: webhookStatus ${String(cancel.webhookStatus)} !== 200`);
    check(
        cancel.row?.current_period_end === oracleEndIso,
        `cancel: mirror current_period_end ${String(cancel.row?.current_period_end)} !== ${oracleEndIso}`,
    );
    check(cancel.row?.cancel_at_period_end === true, 'cancel: mirror cancel_at_period_end !== true');
    check(
        observed.cancellationNoticeEndsAt === oracleEndIso,
        `cancel: cancellationNotice.endsAt ${String(observed.cancellationNoticeEndsAt)} !== ${oracleEndIso}`,
    );

    check(observed.reminderDrained === 0, `reminder: drained ${observed.reminderDrained} !== 0`);
    check(
        observed.reminderSettled.length === 1 &&
            observed.reminderSettled[0]?.kind === 'trial_ending_reminder' &&
            observed.reminderSettled[0]?.outcome === 'done' &&
            observed.reminderSettled[0]?.reason === 'cancelling',
        `reminder: settled ${JSON.stringify(observed.reminderSettled)}`,
    );
    check(observed.reminderEmailsSent === 0, `reminder: emailsSent ${observed.reminderEmailsSent} !== 0`);
    check(observed.reminderBudgetDelta === 0, `reminder: budgetDelta ${observed.reminderBudgetDelta} !== 0`);

    check(beforeEnd.tier === 'teacher', `beforeEnd: tier ${beforeEnd.tier} !== teacher`);
    check(
        beforeEnd.limits.cloud_scores === TIER_LIMITS.teacher.cloud_scores,
        `beforeEnd: cloud_scores ${beforeEnd.limits.cloud_scores} !== ${TIER_LIMITS.teacher.cloud_scores}`,
    );
    check(beforeEnd.cancel_at_period_end === true, 'beforeEnd: cancel_at_period_end !== true');
    check(observed.planLapseBeforeEnd === 0, `beforeEnd: plan_lapse archived ${observed.planLapseBeforeEnd} !== 0`);

    check(atEndBeforeLapse.tier === 'free', `atEndBeforeLapse: tier ${atEndBeforeLapse.tier} !== free`);
    check(
        atEndBeforeLapse.limits.cloud_scores === TIER_LIMITS.free.cloud_scores,
        `atEndBeforeLapse: cloud_scores ${atEndBeforeLapse.limits.cloud_scores} !== ${TIER_LIMITS.free.cloud_scores}`,
    );
    check(
        observed.planLapseBeforeWebhook === 0,
        `atEndBeforeLapse: plan_lapse archived ${observed.planLapseBeforeWebhook} !== 0`,
    );
    check(
        observed.archivedCountsBeforeLapse.length === 0,
        `atEndBeforeLapse: archivedCounts ${JSON.stringify(observed.archivedCountsBeforeLapse)}`,
    );

    check(lapse.status === 200, `lapse: status ${lapse.status} !== 200`);
    check(lapse.row.tier === 'free', `lapse: mirror tier ${lapse.row.tier} !== free`);
    check(lapse.row.status === 'canceled', `lapse: mirror status ${lapse.row.status} !== canceled`);
    check(
        lapse.row.ended_at === oracleEndIso,
        `lapse: mirror ended_at ${String(lapse.row.ended_at)} !== ${oracleEndIso}`,
    );
    check(atEndAfterLapse.tier === 'free', `atEndAfterLapse: tier ${atEndAfterLapse.tier} !== free`);
    check(
        atEndAfterLapse.limits.cloud_scores === TIER_LIMITS.free.cloud_scores,
        `atEndAfterLapse: cloud_scores ${atEndAfterLapse.limits.cloud_scores} !== ${TIER_LIMITS.free.cloud_scores}`,
    );
    check(
        observed.activeScoresAfterLapse.join(',') === 'score-5,score-4,score-3',
        `lapse: activeScores ${observed.activeScoresAfterLapse.join(',')}`,
    );
    const archivedBy = (reason: 'plan_lapse' | 'owner') =>
        observed.archivedScoresAfterLapse
            .filter((entry) => entry.reason === reason)
            .map((entry) => entry.id)
            .join(',');
    check(archivedBy('plan_lapse') === 'score-2,score-1', `lapse: plan_lapse ids ${archivedBy('plan_lapse')}`);
    check(archivedBy('owner') === 'score-owner', `lapse: owner archived ids ${archivedBy('owner')}`);
    check(
        observed.archivedCountsAfterLapse.join(',') === '2',
        `lapse: archivedCounts ${observed.archivedCountsAfterLapse.join(',')} !== 2`,
    );

    check(cancel.peek.refundEligible === false, 'refund: mid-trial peek.refundEligible !== false');
    check(
        cancel.cancel.refundRequested === false && cancel.refundEmailsSent === 0,
        'refund: mid-trial sent unexpected refund request',
    );
    check(observed.firstChargeAt === null, `refund: firstChargeAt ${String(observed.firstChargeAt)} !== null`);
    check(observed.refundEligibleAfterLapse === false, 'refund: refundEligibleAfterLapse !== false');
    check(
        postLapseCancel.peekStatus === 404 && postLapseCancel.peek.code === 'nothing_to_cancel',
        `refund: post-lapse peek ${postLapseCancel.peekStatus}/${String(postLapseCancel.peek.code)}`,
    );
    check(
        postLapseCancel.cancelStatus === 404 && postLapseCancel.cancel.code === 'nothing_to_cancel',
        `refund: post-lapse cancel ${postLapseCancel.cancelStatus}/${String(postLapseCancel.cancel.code)}`,
    );
    check(
        postLapseCancel.refundEmailsSent === 0,
        `refund: post-lapse refundEmailsSent ${postLapseCancel.refundEmailsSent} !== 0`,
    );
    check(observed.totalDeliveredEmails === 1, `refund: totalDeliveredEmails ${observed.totalDeliveredEmails} !== 1`);

    return mismatches;
};

const CONVERSION_REMINDER_ORACLE = '2026-12-12T14:00:00.000Z';
const CONVERSION_RENEWAL_END_ORACLE = '2027-12-16T04:59:59.000Z';
const REFUND_DEADLINE_ORACLE = '2026-12-30T04:59:59.000Z';
const REFUND_EXPIRED_ORACLE = '2026-12-30T04:59:59.001Z';

const CONVERSION_STAGES: readonly JourneyStage[] = [
    'review',
    'checkout',
    'webhook',
    'trial_started_mail',
    'trial_reminder_mail',
    'conversion',
    'cancel',
];

interface RefundOracle {
    firstChargeIso: string;
    renewalEndIso: string;
}

interface ConversionOracle extends RefundOracle {
    reminderSendAtIso: string;
    amountMinor: number;
    currency: billingTerms.Currency;
    interval: billingTerms.RenewalInterval;
}

const CONVERSION_ORACLE: ConversionOracle = {
    reminderSendAtIso: CONVERSION_REMINDER_ORACLE,
    firstChargeIso: TRIAL_END_ORACLE,
    renewalEndIso: CONVERSION_RENEWAL_END_ORACLE,
    amountMinor: 19000,
    currency: 'usd',
    interval: 'year',
};

interface ObservedRefundBoundary {
    firstChargeAt: number | null;
    atDeadline: RunCancelResult;
    afterDeadline: RunCancelResult;
}

interface ObservedConversionLifecycle extends ObservedRefundBoundary {
    reminderSendAt: string;
    reminderTrialEnd: string | null;
    conversion: RunConversionResult;
    entitlementsAfterConversion: Entitlements;
    emailsBeforeCancel: number;
}

const probeConversion = async (
    options: { chargeAtIso?: string } = {},
): Promise<{
    harness: TrialAgreementHarness;
    expiredHarness: TrialAgreementHarness;
    observed: ObservedConversionLifecycle;
}> => {
    const conversionOptions = options.chargeAtIso ? { atMs: Date.parse(options.chargeAtIso) } : undefined;

    const setupConverted = async () => {
        const harness = new TrialAgreementHarness();
        harness.runReview();
        await harness.runCheckout();
        await harness.runWebhook();
        await harness.runTrialStartedMail();
        const startSec = Math.floor(harness.billing.now.getTime() / 1000);
        harness.store.invoices.push({
            status: 'paid',
            amount_paid: 0,
            created: startSec,
            status_transitions: { paid_at: startSec },
        });
        const reminder = await harness.runTrialReminderMail();
        const conversion = await harness.runConversion(conversionOptions);
        const entitlementsAfterConversion = await harness.projectEntitlements();
        const firstChargeAt = firstChargeAtOf(harness.store.invoices);
        const emailsBeforeCancel = harness.resend.delivered.length;
        return { harness, reminder, conversion, entitlementsAfterConversion, firstChargeAt, emailsBeforeCancel };
    };

    const eligible = await setupConverted();
    const expired = await setupConverted();

    const atDeadline = await eligible.harness.runCancel({
        atMs: Date.parse(REFUND_DEADLINE_ORACLE),
        requestRefund: true,
    });
    const afterDeadline = await expired.harness.runCancel({
        atMs: Date.parse(REFUND_EXPIRED_ORACLE),
        requestRefund: true,
    });

    return {
        harness: eligible.harness,
        expiredHarness: expired.harness,
        observed: {
            reminderSendAt: eligible.reminder.sendAt,
            reminderTrialEnd: eligible.reminder.trialEnd,
            conversion: eligible.conversion,
            entitlementsAfterConversion: eligible.entitlementsAfterConversion,
            firstChargeAt: eligible.firstChargeAt,
            emailsBeforeCancel: eligible.emailsBeforeCancel,
            atDeadline,
            afterDeadline,
        },
    };
};

const conversionMismatches = (oracle: ConversionOracle, observed: ObservedConversionLifecycle): string[] => {
    const mismatches: string[] = [];
    const check = (ok: boolean, message: string) => {
        if (!ok) {
            mismatches.push(message);
        }
    };
    const { conversion, entitlementsAfterConversion } = observed;

    check(
        observed.reminderSendAt === oracle.reminderSendAtIso,
        `reminder: sendAt ${observed.reminderSendAt} !== ${oracle.reminderSendAtIso}`,
    );
    check(
        observed.reminderTrialEnd === oracle.firstChargeIso,
        `reminder: trialEnd ${String(observed.reminderTrialEnd)} !== ${oracle.firstChargeIso}`,
    );

    check(conversion.status === 200, `conversion: status ${conversion.status} !== 200`);
    check(conversion.row.status === 'active', `conversion: mirror status ${conversion.row.status} !== active`);
    check(conversion.row.tier === 'teacher', `conversion: mirror tier ${conversion.row.tier} !== teacher`);
    check(
        conversion.row.current_period_end === oracle.renewalEndIso,
        `conversion: mirror current_period_end ${String(conversion.row.current_period_end)} !== ${oracle.renewalEndIso}`,
    );
    check(
        conversion.row.amount_minor === oracle.amountMinor,
        `conversion: mirror amount_minor ${String(conversion.row.amount_minor)} !== ${oracle.amountMinor}`,
    );
    check(
        conversion.row.currency === oracle.currency,
        `conversion: mirror currency ${String(conversion.row.currency)} !== ${oracle.currency}`,
    );
    check(
        conversion.row.renewal_interval === oracle.interval,
        `conversion: mirror renewal_interval ${String(conversion.row.renewal_interval)} !== ${oracle.interval}`,
    );
    check(conversion.row.cancel_at_period_end === false, 'conversion: mirror cancel_at_period_end !== false');

    check(
        entitlementsAfterConversion.tier === 'teacher',
        `entitlementsAfterConversion: tier ${entitlementsAfterConversion.tier} !== teacher`,
    );
    check(
        entitlementsAfterConversion.trial_recorded === false,
        `entitlementsAfterConversion: trial_recorded ${String(entitlementsAfterConversion.trial_recorded)} !== false`,
    );
    check(
        entitlementsAfterConversion.trial_end === null,
        `entitlementsAfterConversion: trial_end ${String(entitlementsAfterConversion.trial_end)} !== null`,
    );
    check(
        entitlementsAfterConversion.quote?.known === true,
        `entitlementsAfterConversion: quote.known ${String(entitlementsAfterConversion.quote?.known)} !== true`,
    );

    check(observed.emailsBeforeCancel === 2, `conversion: emailsBeforeCancel ${observed.emailsBeforeCancel} !== 2`);
    return [...mismatches, ...refundMismatches(oracle, observed)];
};

const refundMismatches = (oracle: RefundOracle, observed: ObservedRefundBoundary): string[] => {
    const mismatches: string[] = [];
    const check = (ok: boolean, message: string) => {
        if (!ok) {
            mismatches.push(message);
        }
    };
    const { atDeadline, afterDeadline } = observed;
    const expectedFirstChargeMs = Date.parse(oracle.firstChargeIso);
    check(
        observed.firstChargeAt === expectedFirstChargeMs,
        `firstChargeAt: ${String(observed.firstChargeAt)} !== ${expectedFirstChargeMs}`,
    );

    check(atDeadline.peekStatus === 200, `atDeadline: peekStatus ${atDeadline.peekStatus} !== 200`);
    check(atDeadline.peek.status === 'active', `atDeadline: peek.status ${String(atDeadline.peek.status)} !== active`);
    check(
        atDeadline.peek.alreadyCancelling === false,
        `atDeadline: peek.alreadyCancelling ${String(atDeadline.peek.alreadyCancelling)} !== false`,
    );
    check(
        atDeadline.peek.refundEligible === true,
        `atDeadline: peek.refundEligible ${String(atDeadline.peek.refundEligible)} !== true`,
    );
    check(atDeadline.cancelStatus === 200, `atDeadline: cancelStatus ${atDeadline.cancelStatus} !== 200`);
    check(
        atDeadline.cancel.cancelled === true,
        `atDeadline: cancel.cancelled ${String(atDeadline.cancel.cancelled)} !== true`,
    );
    check(
        atDeadline.cancel.endsAt === oracle.renewalEndIso,
        `atDeadline: cancel.endsAt ${String(atDeadline.cancel.endsAt)} !== ${oracle.renewalEndIso}`,
    );
    check(
        atDeadline.cancel.refundRequested === true,
        `atDeadline: cancel.refundRequested ${String(atDeadline.cancel.refundRequested)} !== true`,
    );
    check(
        atDeadline.cancel.refundRequestFailed === false,
        `atDeadline: cancel.refundRequestFailed ${String(atDeadline.cancel.refundRequestFailed)} !== false`,
    );
    check(atDeadline.refundEmailsSent === 1, `atDeadline: refundEmailsSent ${atDeadline.refundEmailsSent} !== 1`);

    check(afterDeadline.peekStatus === 200, `afterDeadline: peekStatus ${afterDeadline.peekStatus} !== 200`);
    check(
        afterDeadline.peek.status === 'active',
        `afterDeadline: peek.status ${String(afterDeadline.peek.status)} !== active`,
    );
    check(
        afterDeadline.peek.alreadyCancelling === false,
        `afterDeadline: peek.alreadyCancelling ${String(afterDeadline.peek.alreadyCancelling)} !== false`,
    );
    check(
        afterDeadline.peek.refundEligible === false,
        `afterDeadline: peek.refundEligible ${String(afterDeadline.peek.refundEligible)} !== false`,
    );
    check(afterDeadline.cancelStatus === 200, `afterDeadline: cancelStatus ${afterDeadline.cancelStatus} !== 200`);
    check(
        afterDeadline.cancel.cancelled === true,
        `afterDeadline: cancel.cancelled ${String(afterDeadline.cancel.cancelled)} !== true`,
    );
    check(
        afterDeadline.cancel.endsAt === oracle.renewalEndIso,
        `afterDeadline: cancel.endsAt ${String(afterDeadline.cancel.endsAt)} !== ${oracle.renewalEndIso}`,
    );
    check(
        afterDeadline.cancel.refundRequested === false,
        `afterDeadline: cancel.refundRequested ${String(afterDeadline.cancel.refundRequested)} !== false`,
    );
    check(
        afterDeadline.cancel.refundRequestFailed === false,
        `afterDeadline: cancel.refundRequestFailed ${String(afterDeadline.cancel.refundRequestFailed)} !== false`,
    );
    check(
        afterDeadline.refundEmailsSent === 0,
        `afterDeadline: refundEmailsSent ${afterDeadline.refundEmailsSent} !== 0`,
    );

    return mismatches;
};

const RESUB_CHARGE_ORACLE = '2027-01-20T17:00:00.000Z';
const RESUB_REFUND_DEADLINE_ORACLE = '2027-02-03T17:00:00.000Z';
const RESUB_REFUND_EXPIRED_ORACLE = '2027-02-03T17:00:00.001Z';
const RESUB_ORACLE: RefundOracle = {
    firstChargeIso: RESUB_CHARGE_ORACLE,
    renewalEndIso: '2028-01-20T17:00:00.000Z',
};

const probeResubscription = async (chargeAtIso: string) => {
    const run = async (cancelAtIso: string) => {
        const { harness, observed: trial } = await probeLifecycle(TRIAL_END_ORACLE);
        const { row, paidAtIso } = await harness.runResubscribe({ atMs: Date.parse(chargeAtIso) });
        expect(row).toMatchObject({ user_id: trial.lapse.row.user_id, status: 'active', tier: 'teacher' });
        expect(row.stripe_subscription_id).not.toBe(trial.lapse.row.stripe_subscription_id);
        expect(harness.trials.map((entry) => entry.subscriptionId)).not.toContain(row.stripe_subscription_id);
        expect(harness.store.invoices.map((invoice) => invoice.amount_paid)).toEqual([0, 19000]);
        expect(paidAtIso).toBe(chargeAtIso);

        const firstChargeAt = firstChargeAtOf(harness.store.invoices);
        const sentBefore = harness.resend.delivered.length;
        const cancel = await harness.runCancel({
            subscriptionId: row.stripe_subscription_id,
            atMs: Date.parse(cancelAtIso),
            requestRefund: true,
        });
        expect(cancel.row).toMatchObject({
            stripe_subscription_id: row.stripe_subscription_id,
            cancel_at_period_end: true,
        });
        const recipients = harness.resend.delivered.slice(sentBefore).map((mail) => mail.to);
        return { trial, firstChargeAt, cancel, recipients };
    };

    const eligible = await run(RESUB_REFUND_DEADLINE_ORACLE);
    const expired = await run(RESUB_REFUND_EXPIRED_ORACLE);
    expect(expired.firstChargeAt).toBe(eligible.firstChargeAt);
    return { eligible, expired };
};

const resubscriptionMismatches = (
    oracle: RefundOracle,
    { eligible, expired }: Awaited<ReturnType<typeof probeResubscription>>,
): string[] => [
    ...lifecycleMismatches(TRIAL_END_ORACLE, eligible.trial),
    ...lifecycleMismatches(TRIAL_END_ORACLE, expired.trial),
    ...refundMismatches(oracle, {
        firstChargeAt: eligible.firstChargeAt,
        atDeadline: eligible.cancel,
        afterDeadline: expired.cancel,
    }),
];

describe('ac-3: controlled-clock trial cancellation, conversion and refund boundary', () => {
    describe('cancel branch', () => {
        it('proves cancel endsAt, reminder suppression, millisecond boundary, plan_lapse archival, and $0 refund posture against the oracle', async () => {
            const { harness, observed } = await probeLifecycle(TRIAL_END_ORACLE);

            expect(lifecycleMismatches(TRIAL_END_ORACLE, observed)).toEqual([]);
            await expect(harness.billing.insertScore(harness.config.accountId, 'score-6')).rejects.toMatchObject({
                code: 'P0001',
                message: 'limit_reached',
            });

            const verdict = harness.evaluate(CANCEL_LAPSE_STAGES);
            expect(verdict).toMatchObject({ verdict: 'complete', reasons: [] });
            for (const stage of ['cancel', 'lapse'] as const) {
                for (const boundary of ['real_local', 'simulated_boundary'] as const) {
                    expect(verdict.report[boundary]).toContainEqual(expect.objectContaining({ stage, required: true }));
                }
            }
        });

        it('declines refund mail on a webhook-lag lapsed trial with only a $0 invoice', async () => {
            const trialEndMs = Date.parse(TRIAL_END_ORACLE);
            const harness = new TrialAgreementHarness();
            const { subscriptionId } = harness.config;

            harness.runReview();
            await harness.runCheckout();
            await harness.runWebhook();
            await harness.runTrialStartedMail();
            harness.store.invoices.push({
                status: 'paid',
                amount_paid: 0,
                status_transitions: { paid_at: Math.floor(harness.billing.now.getTime() / 1000) },
            });

            const remote = harness.store.remote.get(subscriptionId)!;
            harness.store.remote.set(subscriptionId, {
                ...remote,
                status: 'canceled',
                ended_at: Math.floor(trialEndMs / 1000),
            });
            expect(harness.subscriptions.get(subscriptionId)?.status).toBe('trialing');
            expect(firstChargeAtOf(harness.store.invoices)).toBeNull();
            expect(billingTerms.withinRefundWindow(null, trialEndMs)).toBe(false);

            const lagCancel = await harness.runCancel({ atMs: trialEndMs, requestRefund: true });
            expect(lagCancel).toMatchObject({
                peekStatus: 404,
                peek: { code: 'nothing_to_cancel' },
                cancelStatus: 404,
                cancel: { code: 'nothing_to_cancel', refundRequested: false, refundRequestFailed: false },
                webhookStatus: null,
                refundEmailsSent: 0,
            });
            expect(harness.resend.delivered).toHaveLength(1);
        });

        it.each([
            {
                name: 'oracle shifted +1s',
                oracleEndIso: '2026-12-16T05:00:00.000Z',
                probeEndIso: '2026-12-16T05:00:00.000Z',
                expectedPatterns: [/cancel: endsAt/, /beforeEnd: tier free !== teacher/],
            },
            {
                name: 'oracle shifted +1 day',
                oracleEndIso: '2026-12-17T04:59:59.000Z',
                probeEndIso: '2026-12-17T04:59:59.000Z',
                expectedPatterns: [/cancel: endsAt/, /beforeEnd: tier free !== teacher/],
            },
            {
                name: 'oracle shifted -1ms',
                oracleEndIso: '2026-12-16T04:59:58.999Z',
                probeEndIso: '2026-12-16T04:59:58.999Z',
                expectedPatterns: [/cancel: endsAt/, /atEndBeforeLapse: tier teacher !== free/],
            },
            {
                name: 'subscription end shifted +1s against fixed oracle',
                oracleEndIso: TRIAL_END_ORACLE,
                probeEndIso: TRIAL_END_ORACLE,
                webhookTrialEndIso: '2026-12-16T05:00:00.000Z',
                expectedPatterns: [/cancel: endsAt/, /atEndBeforeLapse: tier teacher !== free/],
            },
            {
                name: 'subscription end shifted -1s against fixed oracle',
                oracleEndIso: TRIAL_END_ORACLE,
                probeEndIso: TRIAL_END_ORACLE,
                webhookTrialEndIso: '2026-12-16T04:59:58.000Z',
                expectedPatterns: [/cancel: endsAt/, /beforeEnd: tier free !== teacher/],
            },
        ])(
            'fails loudly when the end instant is deliberately shifted ($name)',
            async ({ oracleEndIso, probeEndIso, webhookTrialEndIso, expectedPatterns }) => {
                const { observed } = await probeLifecycle(probeEndIso, { webhookTrialEndIso });
                const mismatches = lifecycleMismatches(oracleEndIso, observed);
                expect(mismatches.length).toBeGreaterThan(0);
                for (const pattern of expectedPatterns) {
                    expect(mismatches.some((entry) => pattern.test(entry))).toBe(true);
                }
            },
        );

        it('returns incomplete when the cancel receipt is dropped', async () => {
            const { harness } = await probeLifecycle(TRIAL_END_ORACLE);
            const index = harness.receipts.findIndex((receipt) => receipt.stage === 'cancel');
            expect(index).toBeGreaterThanOrEqual(0);
            harness.receipts.splice(index, 1);

            expect(harness.evaluate(CANCEL_LAPSE_STAGES)).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['executed stage "cancel" is missing a receipt']),
            });
        });

        it('rejects disconnected or unredacted lapse receipts', async () => {
            const { harness } = await probeLifecycle(TRIAL_END_ORACLE);
            const withLapse = (changes: Partial<StageReceipt>) =>
                verdictOf(harness, {
                    requiredStages: CANCEL_LAPSE_STAGES,
                    receipts: harness.receipts.map((r) => (r.stage === 'lapse' ? { ...r, ...changes } : r)),
                });

            expect(withLapse({ subscriptionId: 'sub_other' })).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['stage "lapse" subscription mismatch']),
            });
            expect(withLapse({ accountId: '00000000-0000-4000-8000-000000000999' })).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['stage "lapse" account mismatch']),
            });
            expect(() => withLapse({ summary: harness.config.email })).toThrow(/outcome\(\) refused/);
        });
    });

    describe('conversion branch', () => {
        it('proves reminder timing, firstChargeAtOf, millisecond 14-day refund boundary, and complete conversion verdict against the oracle', async () => {
            const { harness, expiredHarness, observed } = await probeConversion();

            expect(conversionMismatches(CONVERSION_ORACLE, observed)).toEqual([]);
            expect(harness.store.invoices).toHaveLength(2);
            expect(observed.firstChargeAt).toBe(Date.parse(TRIAL_END_ORACLE));
            expect(firstChargeAtOf(harness.store.invoices)).toBe(Date.parse(TRIAL_END_ORACLE));

            expect(harness.resend.delivered).toHaveLength(3);
            expect(harness.resend.delivered[2]?.to).toEqual(['support@cleffy.io']);
            expect(expiredHarness.resend.delivered).toHaveLength(2);

            for (const run of [harness, expiredHarness]) {
                const verdict = run.evaluate(CONVERSION_STAGES);
                expect(verdict).toMatchObject({ verdict: 'complete', reasons: [] });
                for (const boundary of ['real_local', 'simulated_boundary'] as const) {
                    expect(verdict.report[boundary]).toContainEqual(
                        expect.objectContaining({ stage: 'conversion', required: true }),
                    );
                }
            }
        });

        it.each([
            {
                name: 'charge shifted -1 day',
                chargeAtIso: '2026-12-15T04:59:59.000Z',
                expectedPatterns: [
                    /firstChargeAt:/,
                    /atDeadline: peek\.refundEligible/,
                    /atDeadline: refundEmailsSent/,
                ],
            },
            {
                name: 'charge shifted +1 day',
                chargeAtIso: '2026-12-17T04:59:59.000Z',
                expectedPatterns: [
                    /firstChargeAt:/,
                    /afterDeadline: peek\.refundEligible/,
                    /afterDeadline: refundEmailsSent/,
                ],
            },
        ])(
            'fails conversionMismatches loudly when the conversion charge is shifted ($name)',
            async ({ chargeAtIso, expectedPatterns }) => {
                const { observed } = await probeConversion({ chargeAtIso });
                const mismatches = conversionMismatches(CONVERSION_ORACLE, observed);
                expect(mismatches.length).toBeGreaterThan(0);
                for (const pattern of expectedPatterns) {
                    expect(mismatches.some((entry) => pattern.test(entry))).toBe(true);
                }
            },
        );

        it('returns incomplete when the conversion receipt is dropped, disconnected, or unredacted', async () => {
            const { harness } = await probeConversion();

            const withConversion = (changes: Partial<StageReceipt>) =>
                verdictOf(harness, {
                    requiredStages: CONVERSION_STAGES,
                    receipts: harness.receipts.map((r) => (r.stage === 'conversion' ? { ...r, ...changes } : r)),
                });

            expect(withConversion({ subscriptionId: 'sub_other' })).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['stage "conversion" subscription mismatch']),
            });
            expect(withConversion({ accountId: '00000000-0000-4000-8000-000000000999' })).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['stage "conversion" account mismatch']),
            });
            expect(() => withConversion({ summary: harness.config.email })).toThrow(/outcome\(\) refused/);

            const droppedIndex = harness.receipts.findIndex((r) => r.stage === 'conversion');
            expect(droppedIndex).toBeGreaterThanOrEqual(0);
            harness.receipts.splice(droppedIndex, 1);
            expect(harness.evaluate(CONVERSION_STAGES)).toMatchObject({
                verdict: 'incomplete',
                reasons: expect.arrayContaining(['executed stage "conversion" is missing a receipt']),
            });
        });
    });

    describe('paid resubscription after a lapsed trial', () => {
        it('starts the refund clock at the first positive charge and sends one support request through day 14', async () => {
            const observed = await probeResubscription(RESUB_CHARGE_ORACLE);
            expect(resubscriptionMismatches(RESUB_ORACLE, observed)).toEqual([]);
            expect(observed.eligible.recipients).toEqual([['support@cleffy.io']]);
            expect(observed.expired.recipients).toEqual([]);
        });

        it.each([
            { chargeAtIso: '2027-01-19T17:00:00.000Z', boundary: 'atDeadline' },
            { chargeAtIso: '2027-01-21T17:00:00.000Z', boundary: 'afterDeadline' },
        ])('detects a one-day charge shift to $chargeAtIso at $boundary', async ({ chargeAtIso, boundary }) => {
            const observed = await probeResubscription(chargeAtIso);
            expect(resubscriptionMismatches(RESUB_ORACLE, observed)).toEqual(
                expect.arrayContaining([
                    expect.stringContaining('firstChargeAt:'),
                    expect.stringContaining(`${boundary}: peek.refundEligible`),
                    expect.stringContaining(`${boundary}: refundEmailsSent`),
                ]),
            );
        });
    });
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

interface AgreementOracle {
    zone: string;
    reviewAtIso: string;
    consentAtIso: string;
    completeAtIso: string;
    nominalTrialEndIso: string;
    chargeOn: string;
    checkoutTrialEndIso: string;
    effectiveEndIso: string;
    reminderOn: string;
    reminderAtIso: string;
}

interface ObservedDeadlineAgreement {
    zone: string;
    reviewChargeUntil: string | null;
    reviewChargedOn: string | null;
    reviewCancelBefore: string | null;
    reviewReminderOn: string | null;
    consentChargeFrom: string | null;
    storedConsentChargeFrom: string | null;
    checkoutSubmitFrom: string | null;
    checkoutFirstChargeOn: string | null;
    checkoutTimeZone: string | null;
    checkoutTrialEndIso: string | null;
    effectiveEndIso: string | null;
    trialRecordEndIso: string | null;
    accountEndsOn: string | null;
    bannerEndsOn: string | null;
    startedMailEndsOn: string | null;
    startedMailTrialEnds: string | null;
    startedMailChargedOn: string | null;
    startedMailCancelBefore: string | null;
    startedMailReminderOn: string | null;
    startedMailHtmlEndsOn: string | null;
    startedMailHtmlTrialEnds: string | null;
    startedMailHtmlChargedOn: string | null;
    startedMailHtmlCancelBefore: string | null;
    startedMailHtmlReminderOn: string | null;
    reminderDueAtIso: string | null;
    reminderMailSubjectEndsOn: string | null;
    reminderMailBodyEndsOn: string | null;
    reminderMailCancelBefore: string | null;
    reminderMailHtmlBodyEndsOn: string | null;
    reminderMailHtmlCancelBefore: string | null;
}

const HOUR_MS = 3_600_000;
const TRIAL_LENGTH_DAYS = 14;
const REMINDER_LEAD_DAYS = 3;
const FIXED_TRIAL_END_ISO = '2027-01-02T02:30:00.000Z';

const zonedDateTimeParts = (epochMs: number, zone: string): Record<string, string> =>
    Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', {
            timeZone: zone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        })
            .formatToParts(new Date(epochMs))
            .map((part) => [part.type, part.value]),
    );

const zonedIsoDate = (epochMs: number, zone: string): string => {
    const parts = zonedDateTimeParts(epochMs, zone);
    return `${parts.year}-${parts.month}-${parts.day}`;
};

const shiftCalendarIsoDate = (isoDate: string, deltaDays: number): string => {
    const [year, month, day] = isoDate.split('-').map(Number);
    return new Date(Date.UTC(year!, month! - 1, day! + deltaDays)).toISOString().slice(0, 10);
};

const zonedWallClockIso = (isoDate: string, zone: string, hour: number, minute: number, second: number): string => {
    const [year, month, day] = isoDate.split('-').map(Number);
    const targetAsUtc = Date.UTC(year!, month! - 1, day!, hour, minute, second);
    const localAsUtc = (epochMs: number): number => {
        const parts = zonedDateTimeParts(epochMs, zone);
        return Date.UTC(
            Number(parts.year),
            Number(parts.month) - 1,
            Number(parts.day),
            Number(parts.hour) % 24,
            Number(parts.minute),
            Number(parts.second),
        );
    };
    const offsetAt = (epochMs: number): number => localAsUtc(epochMs) - epochMs;
    const approx = targetAsUtc - offsetAt(targetAsUtc);
    const exact = [approx - 3 * HOUR_MS, approx, approx + 3 * HOUR_MS]
        .map((probe) => targetAsUtc - offsetAt(probe))
        .find((candidate) => localAsUtc(candidate) === targetAsUtc);
    if (exact === undefined) {
        throw new Error(`No exact UTC instant for ${isoDate} ${hour}:${minute}:${second} in ${zone}`);
    }
    return new Date(exact).toISOString();
};

const formatOracleDate = (isoDate: string, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options }).format(new Date(`${isoDate}T00:00:00.000Z`));

const formatOracleShortDate = (isoDate: string): string =>
    formatOracleDate(isoDate, { month: 'short', day: 'numeric' });

const formatOracleFullDate = (isoDate: string): string =>
    formatOracleDate(isoDate, { month: 'short', day: 'numeric', year: 'numeric' });

const formatOracleWeekdayDate = (isoDate: string): string =>
    formatOracleDate(isoDate, { weekday: 'long', month: 'short', day: 'numeric' });

const deriveAgreementOracle = (
    input: Pick<AgreementOracle, 'zone' | 'reviewAtIso' | 'consentAtIso' | 'completeAtIso'> & {
        useNominalEnd?: boolean;
    },
): AgreementOracle => {
    const nominalEndMs = Date.parse(input.consentAtIso) + TRIAL_LENGTH_DAYS * DAY_MS;
    const nominalTrialEndIso = new Date(nominalEndMs).toISOString();
    const chargeOn = zonedIsoDate(nominalEndMs, input.zone);
    const checkoutTrialEndIso = zonedWallClockIso(chargeOn, input.zone, 23, 59, 59);
    const reminderOn = shiftCalendarIsoDate(chargeOn, -REMINDER_LEAD_DAYS);
    return {
        zone: input.zone,
        reviewAtIso: input.reviewAtIso,
        consentAtIso: input.consentAtIso,
        completeAtIso: input.completeAtIso,
        nominalTrialEndIso,
        chargeOn,
        checkoutTrialEndIso,
        effectiveEndIso: input.useNominalEnd ? nominalTrialEndIso : checkoutTrialEndIso,
        reminderOn,
        reminderAtIso: zonedWallClockIso(reminderOn, input.zone, 9, 0, 0),
    };
};

const AGREEMENT_ORACLES = {
    laFixed: {
        zone: 'America/Los_Angeles',
        reviewAtIso: '2026-12-19T02:30:00.000Z',
        consentAtIso: '2026-12-19T02:30:00.000Z',
        completeAtIso: '2026-12-19T02:30:00.000Z',
        nominalTrialEndIso: FIXED_TRIAL_END_ISO,
        chargeOn: '2027-01-01',
        checkoutTrialEndIso: '2027-01-02T07:59:59.000Z',
        effectiveEndIso: '2027-01-02T07:59:59.000Z',
        reminderOn: '2026-12-29',
        reminderAtIso: '2026-12-29T17:00:00.000Z',
    },
    laFixedExactEnd: {
        zone: 'America/Los_Angeles',
        reviewAtIso: '2026-12-19T02:30:00.000Z',
        consentAtIso: '2026-12-19T02:30:00.000Z',
        completeAtIso: '2026-12-19T02:30:00.000Z',
        nominalTrialEndIso: FIXED_TRIAL_END_ISO,
        chargeOn: '2027-01-01',
        checkoutTrialEndIso: '2027-01-02T07:59:59.000Z',
        effectiveEndIso: FIXED_TRIAL_END_ISO,
        reminderOn: '2026-12-29',
        reminderAtIso: '2026-12-29T17:00:00.000Z',
    },
    utcRepeat: {
        zone: 'UTC',
        reviewAtIso: '2026-12-19T02:30:00.000Z',
        consentAtIso: '2026-12-19T02:30:00.000Z',
        completeAtIso: '2026-12-19T02:30:00.000Z',
        nominalTrialEndIso: FIXED_TRIAL_END_ISO,
        chargeOn: '2027-01-02',
        checkoutTrialEndIso: '2027-01-02T23:59:59.000Z',
        effectiveEndIso: '2027-01-02T23:59:59.000Z',
        reminderOn: '2026-12-30',
        reminderAtIso: '2026-12-30T09:00:00.000Z',
    },
    utcRepeatExactEnd: {
        zone: 'UTC',
        reviewAtIso: '2026-12-19T02:30:00.000Z',
        consentAtIso: '2026-12-19T02:30:00.000Z',
        completeAtIso: '2026-12-19T02:30:00.000Z',
        nominalTrialEndIso: FIXED_TRIAL_END_ISO,
        chargeOn: '2027-01-02',
        checkoutTrialEndIso: '2027-01-02T23:59:59.000Z',
        effectiveEndIso: FIXED_TRIAL_END_ISO,
        reminderOn: '2026-12-30',
        reminderAtIso: '2026-12-30T09:00:00.000Z',
    },
    dstSpringForward: {
        zone: 'America/Los_Angeles',
        reviewAtIso: '2027-03-05T07:30:00.000Z',
        consentAtIso: '2027-03-05T07:30:00.000Z',
        completeAtIso: '2027-03-05T07:30:00.000Z',
        nominalTrialEndIso: '2027-03-19T07:30:00.000Z',
        chargeOn: '2027-03-19',
        checkoutTrialEndIso: '2027-03-20T06:59:59.000Z',
        effectiveEndIso: '2027-03-20T06:59:59.000Z',
        reminderOn: '2027-03-16',
        reminderAtIso: '2027-03-16T16:00:00.000Z',
    },
    midnightRollover: {
        zone: 'America/Los_Angeles',
        reviewAtIso: '2026-12-20T07:50:00.000Z',
        consentAtIso: '2026-12-20T07:50:00.000Z',
        completeAtIso: '2026-12-20T08:10:00.000Z',
        nominalTrialEndIso: '2027-01-03T07:50:00.000Z',
        chargeOn: '2027-01-02',
        checkoutTrialEndIso: '2027-01-03T07:59:59.000Z',
        effectiveEndIso: '2027-01-03T07:59:59.000Z',
        reminderOn: '2026-12-30',
        reminderAtIso: '2026-12-30T17:00:00.000Z',
    },
    midnightStaleResubmission: {
        zone: 'America/Los_Angeles',
        reviewAtIso: '2026-12-20T07:50:00.000Z',
        consentAtIso: '2026-12-20T08:10:00.000Z',
        completeAtIso: '2026-12-20T08:10:00.000Z',
        nominalTrialEndIso: '2027-01-03T08:10:00.000Z',
        chargeOn: '2027-01-03',
        checkoutTrialEndIso: '2027-01-04T07:59:59.000Z',
        effectiveEndIso: '2027-01-04T07:59:59.000Z',
        reminderOn: '2026-12-31',
        reminderAtIso: '2026-12-31T17:00:00.000Z',
    },
} as const satisfies Record<string, AgreementOracle>;

const matchOne = (text: string, pattern: RegExp): string | null => pattern.exec(text)?.[1] ?? null;

const observeAgreement = (input: {
    harness: TrialAgreementHarness;
    review: { consentText: string; html: string };
    checkout: { sessionParams: CheckoutSessionParams };
    account: { html: string };
    banner: { html: string };
    startedMail: { subject: string; text: string; html: string };
    reminderMail: { subject: string; text: string; html: string; sendAt: string };
}): ObservedDeadlineAgreement => {
    const { harness, review, checkout, account, banner, startedMail, reminderMail } = input;
    const subRow = harness.subscriptions.get(harness.config.subscriptionId);
    const trialRow = harness.trials.find((row) => row.subscriptionId === harness.config.subscriptionId);
    const consentRow = [...harness.consents.values()].at(-1);
    const trialEndSec = checkout.sessionParams.subscription_data?.trial_end;

    return {
        zone: harness.config.timeZone,
        reviewChargeUntil: matchOne(review.html, /Free for \d+ days, today until ([A-Z][a-z]{2} \d{1,2})\./),
        reviewChargedOn: matchOne(review.html, /charged on ([A-Z][a-z]{2} \d{1,2}) and every/),
        reviewCancelBefore: matchOne(
            review.html,
            /Cancel any time before ([A-Z][a-z]{2} \d{1,2}) from your Account page/,
        ),
        reviewReminderOn: matchOne(
            review.html,
            /We email you on ([A-Z][a-z]{2} \d{1,2}), 3 days before the first charge\./,
        ),
        consentChargeFrom: matchOne(review.consentText, /from ([A-Z][a-z]{2} \d{1,2}) until I cancel\./),
        storedConsentChargeFrom: consentRow
            ? matchOne(consentRow.wording, /from ([A-Z][a-z]{2} \d{1,2}) until I cancel\./)
            : null,
        checkoutSubmitFrom: checkout.sessionParams.custom_text?.submit?.message
            ? matchOne(
                  checkout.sessionParams.custom_text.submit.message,
                  /from ([A-Z][a-z]{2} \d{1,2}) until you cancel/,
              )
            : null,
        checkoutFirstChargeOn: checkout.sessionParams.subscription_data?.metadata?.first_charge_on ?? null,
        checkoutTimeZone: checkout.sessionParams.subscription_data?.metadata?.buyer_time_zone ?? null,
        checkoutTrialEndIso: typeof trialEndSec === 'number' ? new Date(trialEndSec * 1000).toISOString() : null,
        effectiveEndIso: subRow?.current_period_end ?? null,
        trialRecordEndIso: trialRow?.trialEndIso ?? null,
        accountEndsOn: matchOne(account.html, /Your free trial ends on ([A-Z][a-z]{2} \d{1,2})\./),
        bannerEndsOn: matchOne(banner.html, /Your Teacher trial ends ([A-Z][a-z]{2} \d{1,2})\./),
        startedMailEndsOn: matchOne(startedMail.text, /is free for \d+ days and ends on ([A-Z][a-z]{2} \d{1,2})\./),
        startedMailTrialEnds: matchOne(startedMail.text, /Trial ends: ([A-Z][a-z]{2} \d{1,2}, \d{4})/),
        startedMailChargedOn: matchOne(startedMail.text, /\nOn ([A-Z][a-z]{2} \d{1,2}), /),
        startedMailCancelBefore: matchOne(
            startedMail.text,
            /Cancel any time before ([A-Z][a-z]{2} \d{1,2}) from your Account page/,
        ),
        startedMailReminderOn: matchOne(
            startedMail.text,
            /We will email you a reminder on ([A-Z][a-z]{2} \d{1,2}), 3 days before the first charge\./,
        ),
        startedMailHtmlEndsOn: matchOne(startedMail.html, /is free for \d+ days and ends on ([A-Z][a-z]{2} \d{1,2})\./),
        startedMailHtmlTrialEnds: matchOne(startedMail.html, /Trial ends: ([A-Z][a-z]{2} \d{1,2}, \d{4})/),
        startedMailHtmlChargedOn: matchOne(startedMail.html, />On ([A-Z][a-z]{2} \d{1,2}), /),
        startedMailHtmlCancelBefore: matchOne(
            startedMail.html,
            /Cancel any time before ([A-Z][a-z]{2} \d{1,2}) from your Account page/,
        ),
        startedMailHtmlReminderOn: matchOne(
            startedMail.html,
            /We will email you a reminder on ([A-Z][a-z]{2} \d{1,2}), 3 days before the first charge\./,
        ),
        reminderDueAtIso: reminderMail.sendAt,
        reminderMailSubjectEndsOn: matchOne(
            reminderMail.subject,
            /^Your Cleffy trial ends on ([A-Z][a-z]{2} \d{1,2})$/,
        ),
        reminderMailBodyEndsOn: matchOne(
            reminderMail.text,
            /Your free Teacher trial ends on ([A-Z][a-z]+, [A-Z][a-z]{2} \d{1,2})\./,
        ),
        reminderMailCancelBefore: matchOne(reminderMail.text, /cancel before ([A-Z][a-z]{2} \d{1,2}) at/),
        reminderMailHtmlBodyEndsOn: matchOne(
            reminderMail.html,
            /Your free Teacher trial ends on ([A-Z][a-z]+, [A-Z][a-z]{2} \d{1,2})\./,
        ),
        reminderMailHtmlCancelBefore: matchOne(reminderMail.html, /cancel before ([A-Z][a-z]{2} \d{1,2}) at/),
    };
};

const compareAgreement = (observed: ObservedDeadlineAgreement, oracle: AgreementOracle): string[] => {
    const mismatches: string[] = [];
    const expectedShortCharge = formatOracleShortDate(oracle.chargeOn);
    const expectedFullCharge = formatOracleFullDate(oracle.chargeOn);
    const expectedWeekdayCharge = formatOracleWeekdayDate(oracle.chargeOn);
    const expectedShortReminder = formatOracleShortDate(oracle.reminderOn);
    const cancelBeforeMidnightIso = zonedWallClockIso(oracle.chargeOn, oracle.zone, 0, 0, 0);

    const exactChecks: Array<[string, string | null, string | null]> = [
        ['checkout buyer_time_zone', observed.checkoutTimeZone, oracle.zone],
        ['effective subscription trial_end', observed.effectiveEndIso, oracle.effectiveEndIso],
        ['trial record end', observed.trialRecordEndIso, observed.effectiveEndIso],
        ['checkout trial_end', observed.checkoutTrialEndIso, oracle.checkoutTrialEndIso],
        ['scheduled reminder dueAt', observed.reminderDueAtIso, oracle.reminderAtIso],
    ];
    for (const [surface, actual, expected] of exactChecks) {
        if (actual !== expected) {
            mismatches.push(`${surface}: expected ${expected ?? 'missing'}, got ${actual ?? 'missing'}`);
        }
    }

    const effectiveEndMs = observed.effectiveEndIso ? Date.parse(observed.effectiveEndIso) : Number.NaN;
    const effectiveLocalDate = Number.isFinite(effectiveEndMs) ? zonedIsoDate(effectiveEndMs, oracle.zone) : null;
    if (effectiveLocalDate !== oracle.chargeOn) {
        mismatches.push(
            `effective subscription end local date: expected ${oracle.chargeOn}, got ${effectiveLocalDate ?? 'missing'}`,
        );
    }

    const checkoutTrialEndMs = observed.checkoutTrialEndIso ? Date.parse(observed.checkoutTrialEndIso) : Number.NaN;
    const checkoutTrialEndLocalDate = Number.isFinite(checkoutTrialEndMs)
        ? zonedIsoDate(checkoutTrialEndMs, oracle.zone)
        : null;
    if (
        checkoutTrialEndLocalDate !== null &&
        effectiveLocalDate !== null &&
        checkoutTrialEndLocalDate !== effectiveLocalDate
    ) {
        mismatches.push(
            `checkout trial_end local date: ${checkoutTrialEndLocalDate} disagrees with effective subscription end ${effectiveLocalDate}`,
        );
    }

    const effectiveShortDate = effectiveLocalDate ? formatOracleShortDate(effectiveLocalDate) : null;
    const effectiveFullDate = effectiveLocalDate ? formatOracleFullDate(effectiveLocalDate) : null;
    const effectiveWeekdayDate = effectiveLocalDate ? formatOracleWeekdayDate(effectiveLocalDate) : null;
    const effectiveReminderOn = effectiveLocalDate
        ? shiftCalendarIsoDate(effectiveLocalDate, -REMINDER_LEAD_DAYS)
        : null;
    const effectiveShortReminder = effectiveReminderOn ? formatOracleShortDate(effectiveReminderOn) : null;

    const surfaceChecks: Array<[string, string | null, string, string | null]> = [
        ['review "today until"', observed.reviewChargeUntil, expectedShortCharge, effectiveShortDate],
        ['review "charged on"', observed.reviewChargedOn, expectedShortCharge, effectiveShortDate],
        ['review "cancel before"', observed.reviewCancelBefore, expectedShortCharge, effectiveShortDate],
        ['consent "from"', observed.consentChargeFrom, expectedShortCharge, effectiveShortDate],
        ['stored consent "from"', observed.storedConsentChargeFrom, expectedShortCharge, effectiveShortDate],
        ['checkout submit "from"', observed.checkoutSubmitFrom, expectedShortCharge, effectiveShortDate],
        ['checkout metadata first_charge_on', observed.checkoutFirstChargeOn, oracle.chargeOn, effectiveLocalDate],
        ['account "free trial ends on"', observed.accountEndsOn, expectedShortCharge, effectiveShortDate],
        ['banner "trial ends"', observed.bannerEndsOn, expectedShortCharge, effectiveShortDate],
        ['started mail "ends on"', observed.startedMailEndsOn, expectedShortCharge, effectiveShortDate],
        ['started mail "Trial ends:"', observed.startedMailTrialEnds, expectedFullCharge, effectiveFullDate],
        ['started mail "On <date>"', observed.startedMailChargedOn, expectedShortCharge, effectiveShortDate],
        ['started mail "cancel before"', observed.startedMailCancelBefore, expectedShortCharge, effectiveShortDate],
        ['started mail HTML "ends on"', observed.startedMailHtmlEndsOn, expectedShortCharge, effectiveShortDate],
        ['started mail HTML "Trial ends:"', observed.startedMailHtmlTrialEnds, expectedFullCharge, effectiveFullDate],
        ['started mail HTML "On <date>"', observed.startedMailHtmlChargedOn, expectedShortCharge, effectiveShortDate],
        [
            'started mail HTML "cancel before"',
            observed.startedMailHtmlCancelBefore,
            expectedShortCharge,
            effectiveShortDate,
        ],
        ['reminder mail subject', observed.reminderMailSubjectEndsOn, expectedShortCharge, effectiveShortDate],
        ['reminder mail body weekday', observed.reminderMailBodyEndsOn, expectedWeekdayCharge, effectiveWeekdayDate],
        ['reminder mail "cancel before"', observed.reminderMailCancelBefore, expectedShortCharge, effectiveShortDate],
        [
            'reminder mail HTML body weekday',
            observed.reminderMailHtmlBodyEndsOn,
            expectedWeekdayCharge,
            effectiveWeekdayDate,
        ],
        [
            'reminder mail HTML "cancel before"',
            observed.reminderMailHtmlCancelBefore,
            expectedShortCharge,
            effectiveShortDate,
        ],
        ['review "email you on"', observed.reviewReminderOn, expectedShortReminder, effectiveShortReminder],
        ['started mail "reminder on"', observed.startedMailReminderOn, expectedShortReminder, effectiveShortReminder],
        [
            'started mail HTML "reminder on"',
            observed.startedMailHtmlReminderOn,
            expectedShortReminder,
            effectiveShortReminder,
        ],
    ];
    for (const [surface, actual, expectedOracle, expectedEffective] of surfaceChecks) {
        if (actual !== expectedOracle) {
            mismatches.push(`${surface}: expected ${expectedOracle} (oracle), got ${actual ?? 'missing'}`);
        } else if (expectedEffective !== null && actual !== expectedEffective) {
            mismatches.push(
                `${surface}: stated ${actual} disagrees with effective subscription end ${expectedEffective}`,
            );
        }
    }

    const reminderDueAtMs = observed.reminderDueAtIso ? Date.parse(observed.reminderDueAtIso) : Number.NaN;
    const reminderLocalDate = Number.isFinite(reminderDueAtMs) ? zonedIsoDate(reminderDueAtMs, oracle.zone) : null;
    if (reminderLocalDate !== oracle.reminderOn) {
        mismatches.push(
            `scheduled reminder local date: expected ${oracle.reminderOn}, got ${reminderLocalDate ?? 'missing'}`,
        );
    } else if (effectiveReminderOn !== null && reminderLocalDate !== effectiveReminderOn) {
        mismatches.push(
            `scheduled reminder local date: ${reminderLocalDate} disagrees with effective subscription end reminder day ${effectiveReminderOn}`,
        );
    }

    if (Number.isFinite(reminderDueAtMs) && Number.isFinite(effectiveEndMs)) {
        const cancelBeforeMidnightMs = Date.parse(cancelBeforeMidnightIso);
        if (reminderDueAtMs >= effectiveEndMs) {
            mismatches.push('scheduled reminder dueAt is not before effective subscription end');
        }
        if (cancelBeforeMidnightMs > effectiveEndMs) {
            mismatches.push('cancel-before deadline falls after effective subscription end');
        }
        if (reminderDueAtMs >= cancelBeforeMidnightMs) {
            mismatches.push('scheduled reminder dueAt is not before cancel-before deadline');
        }
        if (effectiveLocalDate !== null) {
            const effectiveCancelBeforeMs = Date.parse(zonedWallClockIso(effectiveLocalDate, oracle.zone, 0, 0, 0));
            if (reminderDueAtMs >= effectiveCancelBeforeMs) {
                mismatches.push('scheduled reminder dueAt is not before effective cancel-before cutoff');
            }
        }
    }

    return mismatches;
};

const runAgreement = async (
    oracle: AgreementOracle,
    options?: {
        afterWebhook?: (harness: TrialAgreementHarness) => void;
        allowReschedule?: boolean;
        webhookTrialEndIso?: string;
    },
) => {
    const harness = new TrialAgreementHarness({
        timeZone: oracle.zone,
        startIso: oracle.consentAtIso,
    });
    const review = harness.runReview(Date.parse(oracle.consentAtIso));
    const checkout = await harness.runCheckout();
    const completeAtMs = Date.parse(oracle.completeAtIso);
    if (oracle.completeAtIso !== oracle.consentAtIso) {
        harness.setClock(completeAtMs);
    }
    const webhookTrialEndIso =
        options?.webhookTrialEndIso ??
        (oracle.effectiveEndIso !== oracle.checkoutTrialEndIso ? oracle.effectiveEndIso : undefined);
    const webhook = await harness.runWebhook(webhookTrialEndIso ? { trialEndIso: webhookTrialEndIso } : undefined);
    options?.afterWebhook?.(harness);
    const account = await harness.runAccount();
    const banner = await harness.runBanner();
    const startedMail = await harness.runTrialStartedMail(completeAtMs);
    const reminderMail = await harness.runTrialReminderMail({ allowReschedule: options?.allowReschedule });

    const verdict = harness.evaluate();
    expect(verdict.verdict).toBe('complete');
    expect(verdict.reasons).toEqual([]);

    const observed = observeAgreement({
        harness,
        review,
        checkout,
        account,
        banner,
        startedMail,
        reminderMail,
    });
    return { harness, observed, review, checkout, webhook, account, banner, startedMail, reminderMail };
};

describe('ac-1: agreed trial deadline and reminder consistency across zones, DST and midnight', () => {
    it('cross-checks every literal oracle row independently via Intl.DateTimeFormat', () => {
        for (const [key, oracle] of Object.entries(AGREEMENT_ORACLES)) {
            expect(
                deriveAgreementOracle({
                    ...oracle,
                    useNominalEnd: key.endsWith('ExactEnd'),
                }),
            ).toEqual(oracle);
        }
    });

    it('keeps review, consent, Account, banner, both emails, and effective subscription end consistent for 2027-01-02 02:30 UTC in Los Angeles', async () => {
        const oracle = AGREEMENT_ORACLES.laFixed;
        const { harness, observed, review, checkout, webhook, account, banner, startedMail, reminderMail } =
            await runAgreement(oracle);

        expect(compareAgreement(observed, oracle)).toEqual([]);
        expect(review.consentText).toContain('from Jan 1 until I cancel.');
        expect(review.html).toContain('We email you on Dec 29, 3 days before the first charge.');
        expect(account.html).toContain('Your free trial ends on Jan 1.');
        expect(banner.html).toContain('Your Teacher trial ends Jan 1.');
        expect(startedMail.text).toContain('Trial ends: Jan 1, 2027');
        expect(startedMail.text).toContain('We will email you a reminder on Dec 29, 3 days before the first charge.');
        expect(reminderMail.subject).toBe('Your Cleffy trial ends on Jan 1');
        expect(reminderMail.text).toContain('Your free Teacher trial ends on Friday, Jan 1.');
        expect(reminderMail.text).toContain('cancel before Jan 1 at');
        expect(reminderMail.sendAt).toBe('2026-12-29T17:00:00.000Z');
        expect(webhook.row.current_period_end).toBe('2027-01-02T07:59:59.000Z');
        expect([...harness.consents.values()]).toMatchObject([
            {
                sessionId: checkout.sessionId,
                subscriptionId: webhook.row.stripe_subscription_id,
                wording: review.consentText,
            },
        ]);
    });

    it('repeats the same fixed trial agreement consistently in UTC', async () => {
        const oracle = AGREEMENT_ORACLES.utcRepeat;
        const { observed, review, webhook, account, banner, startedMail, reminderMail } = await runAgreement(oracle);

        expect(compareAgreement(observed, oracle)).toEqual([]);
        expect(review.consentText).toContain('from Jan 2 until I cancel.');
        expect(account.html).toContain('Your free trial ends on Jan 2.');
        expect(banner.html).toContain('Your Teacher trial ends Jan 2.');
        expect(startedMail.text).toContain('Trial ends: Jan 2, 2027');
        expect(startedMail.text).toContain('We will email you a reminder on Dec 30, 3 days before the first charge.');
        expect(reminderMail.subject).toBe('Your Cleffy trial ends on Jan 2');
        expect(reminderMail.text).toContain('Your free Teacher trial ends on Saturday, Jan 2.');
        expect(reminderMail.sendAt).toBe('2026-12-30T09:00:00.000Z');
        expect(webhook.row.current_period_end).toBe('2027-01-02T23:59:59.000Z');
    });

    it('agrees across LA and UTC when the simulated subscription ends at the exact 2027-01-02 02:30 UTC instant', async () => {
        const la = await runAgreement(AGREEMENT_ORACLES.laFixedExactEnd);
        const utc = await runAgreement(AGREEMENT_ORACLES.utcRepeatExactEnd);

        expect(la.harness.trials[0]?.trialEndIso).toBe(FIXED_TRIAL_END_ISO);
        expect(la.webhook.row.current_period_end).toBe(FIXED_TRIAL_END_ISO);
        expect(la.account.entitlements.trial_end).toBe(FIXED_TRIAL_END_ISO);
        expect(la.banner.entitlements.trial_end).toBe(FIXED_TRIAL_END_ISO);
        expect(compareAgreement(la.observed, AGREEMENT_ORACLES.laFixedExactEnd)).toEqual([]);
        expect(la.account.html).toContain('Your free trial ends on Jan 1.');
        expect(la.banner.html).toContain('Your Teacher trial ends Jan 1.');
        expect(la.startedMail.html).toContain('Trial ends: Jan 1, 2027');
        expect(la.startedMail.html).toContain('reminder on Dec 29, 3 days before the first charge.');
        expect(la.reminderMail.html).toContain('Your free Teacher trial ends on Friday, Jan 1.');
        expect(la.reminderMail.sendAt).toBe('2026-12-29T17:00:00.000Z');

        expect(utc.harness.trials[0]?.trialEndIso).toBe(FIXED_TRIAL_END_ISO);
        expect(utc.webhook.row.current_period_end).toBe(FIXED_TRIAL_END_ISO);
        expect(utc.account.entitlements.trial_end).toBe(FIXED_TRIAL_END_ISO);
        expect(utc.banner.entitlements.trial_end).toBe(FIXED_TRIAL_END_ISO);
        expect(compareAgreement(utc.observed, AGREEMENT_ORACLES.utcRepeatExactEnd)).toEqual([]);
        expect(utc.account.html).toContain('Your free trial ends on Jan 2.');
        expect(utc.banner.html).toContain('Your Teacher trial ends Jan 2.');
        expect(utc.startedMail.html).toContain('Trial ends: Jan 2, 2027');
        expect(utc.startedMail.html).toContain('reminder on Dec 30, 3 days before the first charge.');
        expect(utc.reminderMail.html).toContain('Your free Teacher trial ends on Saturday, Jan 2.');
        expect(utc.reminderMail.sendAt).toBe('2026-12-30T09:00:00.000Z');
    });

    it('keeps deadline and reminder consistent across a US spring-forward DST transition', async () => {
        const oracle = AGREEMENT_ORACLES.dstSpringForward;
        const { observed, review, webhook, account, banner, startedMail, reminderMail } = await runAgreement(oracle);

        expect(compareAgreement(observed, oracle)).toEqual([]);
        expect(review.consentText).toContain('from Mar 19 until I cancel.');
        expect(account.html).toContain('Your free trial ends on Mar 19.');
        expect(banner.html).toContain('Your Teacher trial ends Mar 19.');
        expect(startedMail.text).toContain('Trial ends: Mar 19, 2027');
        expect(startedMail.text).toContain('We will email you a reminder on Mar 16, 3 days before the first charge.');
        expect(reminderMail.subject).toBe('Your Cleffy trial ends on Mar 19');
        expect(reminderMail.text).toContain('Your free Teacher trial ends on Friday, Mar 19.');
        expect(reminderMail.sendAt).toBe('2027-03-16T16:00:00.000Z');
        expect(webhook.row.current_period_end).toBe('2027-03-20T06:59:59.000Z');
    });

    it('preserves the Dec 19 23:50 Los Angeles agreement when the same checkout completes at Dec 20 00:10', async () => {
        const oracle = AGREEMENT_ORACLES.midnightRollover;
        const { harness, observed, review, checkout, webhook, account, banner, startedMail, reminderMail } =
            await runAgreement(oracle);

        expect(compareAgreement(observed, oracle)).toEqual([]);
        expect(harness.trials[0]?.trialStartIso).toBe('2026-12-20T08:10:00.000Z');
        expect(harness.trials[0]?.trialEndIso).toBe('2027-01-03T07:59:59.000Z');
        expect(webhook.row.current_period_end).toBe('2027-01-03T07:59:59.000Z');
        expect(Date.parse(webhook.row.current_period_end!)).toBeGreaterThanOrEqual(
            Date.parse(oracle.consentAtIso) + TRIAL_LENGTH_DAYS * DAY_MS,
        );
        expect(review.consentText).toContain('from Jan 2 until I cancel.');
        expect(account.html).toContain('Your free trial ends on Jan 2.');
        expect(banner.html).toContain('Your Teacher trial ends Jan 2.');
        expect(startedMail.text).toContain('Trial ends: Jan 2, 2027');
        expect(startedMail.text).toContain('We will email you a reminder on Dec 30, 3 days before the first charge.');
        expect(reminderMail.subject).toBe('Your Cleffy trial ends on Jan 2');
        expect(reminderMail.text).toContain('Your free Teacher trial ends on Saturday, Jan 2.');
        expect(reminderMail.sendAt).toBe('2026-12-30T17:00:00.000Z');

        for (const surface of [
            review.html,
            review.consentText,
            account.html,
            banner.html,
            startedMail.text,
            startedMail.html,
            reminderMail.subject,
            reminderMail.text,
            reminderMail.html,
        ]) {
            expect(surface).not.toContain('Jan 3');
            expect(surface).not.toContain('Dec 31');
            expect(surface).not.toContain('2027-01-03');
        }
        expect(harness.consents.size).toBe(1);
        expect([...harness.consents.values()][0]).toMatchObject({
            sessionId: checkout.sessionId,
            subscriptionId: webhook.row.stripe_subscription_id,
            wording: review.consentText,
        });
    });

    it('rejects stale Dec 19 23:50 Los Angeles consent after midnight and aligns all surfaces on Dec 20 00:10 re-review', async () => {
        const oracle = AGREEMENT_ORACLES.midnightStaleResubmission;
        const reviewAtMs = Date.parse(oracle.reviewAtIso);
        const completeAtMs = Date.parse(oracle.completeAtIso);
        const harness = new TrialAgreementHarness({
            timeZone: oracle.zone,
            startIso: oracle.reviewAtIso,
        });

        const staleReview = harness.runReview(reviewAtMs);
        expect(staleReview.trialEndsOn).toBe('2027-01-02');
        expect(staleReview.consentText).toContain('from Jan 2 until I cancel.');

        harness.setClock(completeAtMs);
        const staleCheckout = await harness.attemptCheckout();
        expect(staleCheckout.status).toBe(409);
        expect(staleCheckout.body).toMatchObject({ code: 'consent_outdated' });
        expect(staleCheckout.sessionId).toBeNull();
        expect(harness.consents.size).toBe(0);
        expect(harness.sessionId).toBeNull();

        const freshReview = harness.runReview(completeAtMs);
        expect(freshReview.trialEndsOn).toBe('2027-01-03');
        const checkout = await harness.runCheckout();
        const webhook = await harness.runWebhook();
        const account = await harness.runAccount();
        const banner = await harness.runBanner();
        const startedMail = await harness.runTrialStartedMail(completeAtMs);
        const reminderMail = await harness.runTrialReminderMail();

        const verdict = harness.evaluate();
        expect(verdict.verdict).toBe('complete');
        expect(verdict.reasons).toEqual([]);

        const observed = observeAgreement({
            harness,
            review: freshReview,
            checkout,
            account,
            banner,
            startedMail,
            reminderMail,
        });
        expect(compareAgreement(observed, oracle)).toEqual([]);

        for (const surface of [
            freshReview.html,
            freshReview.consentText,
            account.html,
            banner.html,
            startedMail.text,
            startedMail.html,
            reminderMail.subject,
            reminderMail.text,
            reminderMail.html,
        ]) {
            expect(surface).not.toContain('Jan 2');
            expect(surface).not.toContain('2027-01-02');
        }
        expect(harness.consents.size).toBe(1);
        expect([...harness.consents.values()][0]).toMatchObject({
            sessionId: checkout.sessionId,
            subscriptionId: webhook.row.stripe_subscription_id,
            wording: freshReview.consentText,
        });
    });

    it.each([
        {
            name: 'oracle chargeOn shifted +1 day',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixed);
                const shiftedIso = new Date(Date.parse(AGREEMENT_ORACLES.laFixed.consentAtIso) + DAY_MS).toISOString();
                const shiftedOracle = deriveAgreementOracle({
                    ...AGREEMENT_ORACLES.laFixed,
                    consentAtIso: shiftedIso,
                    completeAtIso: shiftedIso,
                });
                return compareAgreement(observed, shiftedOracle);
            },
            expectedPatterns: [
                /effective subscription trial_end/,
                /review "today until"/,
                /account/,
                /reminder mail subject/,
            ],
        },
        {
            name: 'remote and mirrored trial_end shifted +1 day before Account, banner, and reminder',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixed, {
                    afterWebhook: (harness) => {
                        const { subscriptionId } = harness.config;
                        const row = harness.subscriptions.get(subscriptionId)!;
                        const shiftedEndMs = Date.parse(row.current_period_end!) + DAY_MS;
                        const shiftedEndIso = new Date(shiftedEndMs).toISOString();
                        harness.store.remote.set(subscriptionId, {
                            ...harness.store.remote.get(subscriptionId)!,
                            trial_end: shiftedEndMs / 1000,
                            current_period_end: shiftedEndMs / 1000,
                        });
                        harness.subscriptions.set(subscriptionId, {
                            ...row,
                            current_period_end: shiftedEndIso,
                        });
                        harness.billing.subscriptions = [...harness.subscriptions.values()].map((entry) => ({
                            user_id: entry.user_id,
                            tier: entry.tier,
                            status: entry.status,
                            current_period_end: entry.current_period_end,
                            cancel_at_period_end: entry.cancel_at_period_end,
                        }));
                        for (const trial of harness.trials) {
                            if (trial.subscriptionId === subscriptionId) {
                                trial.trialEndIso = shiftedEndIso;
                            }
                        }
                    },
                    allowReschedule: true,
                });
                return compareAgreement(observed, AGREEMENT_ORACLES.laFixed);
            },
            expectedPatterns: [
                /effective subscription trial_end/,
                /account "free trial ends on"/,
                /banner "trial ends"/,
                /scheduled reminder dueAt/,
                /reminder mail subject/,
            ],
        },
        {
            name: 'reminder outbox dueAt shifted +1 day',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixed, {
                    afterWebhook: (harness) => {
                        const reminderRow = harness.outbox.find((row) => row.kind === 'trial_ending_reminder')!;
                        reminderRow.dueAt += DAY_MS;
                    },
                });
                return compareAgreement(observed, AGREEMENT_ORACLES.laFixed);
            },
            expectedPatterns: [/scheduled reminder dueAt/, /scheduled reminder local date/],
        },
        {
            name: 'effective subscription end shifted +1 day while all messages still agree with each other',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixed);
                const shiftedEffectiveEnd = new Date(Date.parse(observed.effectiveEndIso!) + DAY_MS).toISOString();
                return compareAgreement(
                    {
                        ...observed,
                        effectiveEndIso: shiftedEffectiveEnd,
                        trialRecordEndIso: shiftedEffectiveEnd,
                    },
                    AGREEMENT_ORACLES.laFixed,
                );
            },
            expectedPatterns: [
                /effective subscription trial_end/,
                /effective subscription end local date/,
                /checkout trial_end/,
                /disagrees with effective subscription end/,
                /scheduled reminder local date:.*effective subscription end/,
            ],
        },
        {
            name: 'email renderers falling back to UTC date around LA midnight',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixed, {
                    afterWebhook: (harness) => {
                        for (const row of harness.outbox) {
                            if (row.kind === 'trial_started' || row.kind === 'trial_ending_reminder') {
                                row.payload = { ...row.payload, firstChargeOn: null };
                            }
                        }
                    },
                });
                return compareAgreement(observed, AGREEMENT_ORACLES.laFixed);
            },
            expectedPatterns: [/started mail "ends on"/, /started mail "Trial ends:"/, /reminder mail subject/],
        },
        {
            name: 'exact fixed-end subscription shifted +1 day before Account, banner, and reminder',
            run: async () => {
                const { observed } = await runAgreement(AGREEMENT_ORACLES.laFixedExactEnd, {
                    webhookTrialEndIso: new Date(Date.parse(FIXED_TRIAL_END_ISO) + DAY_MS).toISOString(),
                });
                return compareAgreement(observed, AGREEMENT_ORACLES.laFixedExactEnd);
            },
            expectedPatterns: [
                /effective subscription trial_end/,
                /effective subscription end local date/,
                /checkout trial_end local date/,
                /account "free trial ends on"/,
                /banner "trial ends"/,
            ],
        },
        {
            name: 'delivered email HTML shifted +1 day while plain text stays unchanged',
            run: async () => {
                const run = await runAgreement(AGREEMENT_ORACLES.laFixedExactEnd);
                const observed = observeAgreement({
                    harness: run.harness,
                    review: run.review,
                    checkout: run.checkout,
                    account: run.account,
                    banner: run.banner,
                    startedMail: {
                        ...run.startedMail,
                        html: run.startedMail.html.replaceAll('Jan 1', 'Jan 2').replaceAll('Dec 29', 'Dec 30'),
                    },
                    reminderMail: {
                        ...run.reminderMail,
                        html: run.reminderMail.html
                            .replaceAll('Friday, Jan 1', 'Saturday, Jan 2')
                            .replaceAll('Jan 1', 'Jan 2'),
                    },
                });
                return compareAgreement(observed, AGREEMENT_ORACLES.laFixedExactEnd);
            },
            expectedPatterns: [
                /started mail HTML "ends on"/,
                /started mail HTML "Trial ends:"/,
                /started mail HTML "On <date>"/,
                /started mail HTML "cancel before"/,
                /started mail HTML "reminder on"/,
                /reminder mail HTML body weekday/,
                /reminder mail HTML "cancel before"/,
            ],
        },
    ])('fails loudly when a day is deliberately shifted ($name)', async ({ run, expectedPatterns }) => {
        const mismatches = await run();
        expect(mismatches.length).toBeGreaterThan(0);
        for (const pattern of expectedPatterns) {
            expect(mismatches.some((entry) => pattern.test(entry))).toBe(true);
        }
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
