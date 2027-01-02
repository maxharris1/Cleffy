import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseShareSessionAnswer } from '../../src/features/share/linkSession';
import { TRADER, refundRequestEmail, withinRefundWindow } from '../../supabase/functions/_shared/billingTerms';
import {
    CANCELLABLE_STATUSES,
    firstChargeAtOf,
    handleCancel,
    type CancelDeps,
    type InvoiceLike,
} from '../../supabase/functions/_shared/cancelFlow';
import { TIER_LIMITS, freeEntitlements, isEntitlingStatus } from '../../supabase/functions/_shared/entitlements';
import { readCappedJson } from '../../supabase/functions/_shared/readCappedJson';
import { resendIdempotencyKey } from '../../supabase/functions/_shared/resendDelivery';
import {
    handleStripeEvent,
    liveSubscriptionOf,
    scheduledCancellationOf,
    shouldArchiveOnStatus,
    subscriptionRowFrom,
    trialPeriodOf,
    type CancellationNotice,
    type PurchaseNotice,
    type StripeEventLike,
    type StripeSubscriptionLike,
    type SubscriptionUpsert,
    type WebhookStore,
} from '../../supabase/functions/_shared/stripeEvents';
import { FakeBilling } from './fakeBilling';

const TEACHER = '00000000-0000-4000-8000-0000000000a1';
const TEACHER_EMAIL = 'teacher@example.com';
const CUSTOMER_ID = 'cus_trial_teacher_1';

const SCORE_1 = '00000000-0000-4000-8000-000000000001';
const SCORE_2 = '00000000-0000-4000-8000-000000000002';
const SCORE_3 = '00000000-0000-4000-8000-000000000003';
const SCORE_4 = '00000000-0000-4000-8000-000000000004';
const SCORE_5 = '00000000-0000-4000-8000-000000000005';
const SCORE_OWNER = '00000000-0000-4000-8000-000000000006';
const COPY_1 = '00000000-0000-4000-8000-000000000007';

const ORIGINALS = [SCORE_1, SCORE_2, SCORE_3, SCORE_4, SCORE_5] as const;

const PRICE_TIERS = {
    price_teacher_annual: 'teacher',
} as const;

const TRIAL_START_MS = Date.parse('2026-12-01T12:00:00.000Z');
const TRIAL_END_MS = Date.parse('2026-12-15T12:00:00.000Z');
const MID_TRIAL_MS = Date.parse('2026-12-04T12:00:00.000Z');
const RESUB_MS = Date.parse('2026-12-17T12:00:00.000Z');
const RESUB_END_MS = Date.parse('2027-12-17T12:00:00.000Z');

const TRIAL_START_SEC = Math.floor(TRIAL_START_MS / 1000);
const TRIAL_END_SEC = Math.floor(TRIAL_END_MS / 1000);
const MID_TRIAL_SEC = Math.floor(MID_TRIAL_MS / 1000);
const RESUB_SEC = Math.floor(RESUB_MS / 1000);
const RESUB_END_SEC = Math.floor(RESUB_END_MS / 1000);

const TRIAL_START_ISO = new Date(TRIAL_START_MS).toISOString();
const TRIAL_END_ISO = new Date(TRIAL_END_MS).toISOString();

const SHARE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

interface ShareSessionModule {
    shareSigningKey: (env: (name: string) => string | undefined) => Promise<unknown>;
    signViewerJwt: (
        key: unknown,
        claims: { doc: string; link: string; v: 1 },
        nowSec: number,
    ) => Promise<{ jwt: string; exp: number }>;
    verifyViewerJwt: (
        key: unknown,
        jwt: string,
        nowSec: number,
        graceSec: number,
    ) => Promise<{ doc: string; link: string; v: 1 } | null>;
}

const loadShareSession = async (): Promise<ShareSessionModule> => {
    const modulePath = resolve(process.cwd(), 'supabase/functions/_shared/shareSession.ts');
    return (await import(/* @vite-ignore */ modulePath)) as ShareSessionModule;
};

const sha256Hex = async (value: string): Promise<string> => createHash('sha256').update(value).digest('hex');

interface StudentCopyRow {
    id: string;
    ownerId: string;
    copyKind: 'student';
    archivedAt: string | null;
}

interface ShareLinkRow {
    id: string;
    documentId: string;
    ownerId: string;
    title: string;
    token: string;
    role: 'viewer' | 'editor';
    general: boolean;
    revokedAt: string | null;
    expiresAt: string | null;
}

type ShareSessionResolution =
    | {
          state: 'live';
          role: 'viewer' | 'editor';
          link_id: string;
          doc: { id: string; title: string; page_count: number; content_rev: number };
          pdf_path: string;
          link_expires_at: string | null;
      }
    | { state: 'invalid' }
    | { state: 'revoked' | 'unavailable'; link_id: string }
    | { state: 'expired'; link_id: string; link_expires_at: string };

class TrialBillingStore implements WebhookStore {
    events = new Set<string>();
    eventTypes: Array<{ id: string; type: string }> = [];
    customers = new Map<string, string>();
    rows = new Map<string, SubscriptionUpsert>();
    remote = new Map<string, StripeSubscriptionLike>();
    trials: Array<{ userId: string; subscriptionId: string; trialStartIso: string; trialEndIso: string }> = [];
    purchaseNotices: PurchaseNotice[] = [];
    cancellationNotices: CancellationNotice[] = [];
    stripeInvoices: InvoiceLike[] = [];
    archivedCounts: number[] = [];
    restoredCounts: number[] = [];
    studentCopies: StudentCopyRow[] = [];
    shareLinks = new Map<string, ShareLinkRow>();

    constructor(readonly billing: FakeBilling) {}

    claimEvent = async (id: string, type: string) => {
        if (this.events.has(id)) {
            return 'done' as const;
        }
        this.events.add(id);
        this.eventTypes.push({ id, type });
        return 'claimed' as const;
    };

    markEventDone = async () => undefined;

    releaseEvent = async (id: string) => {
        this.events.delete(id);
    };

    userIdForCustomer = async (customerId: string) => this.customers.get(customerId) ?? null;

    linkCustomer = async (customerId: string, userId: string) => {
        this.customers.set(customerId, userId);
    };

    recordTrialUse = async (userId: string, subscriptionId: string, trialStartIso: string, trialEndIso: string) => {
        this.trials.push({ userId, subscriptionId, trialStartIso, trialEndIso });
    };

    upsertSubscription = async (row: SubscriptionUpsert) => {
        this.rows.set(row.stripe_subscription_id, row);
        this.billing.subscriptions = [...this.rows.values()].map((r) => ({
            user_id: r.user_id,
            tier: r.tier,
            status: r.status,
            current_period_end: r.current_period_end,
            cancel_at_period_end: r.cancel_at_period_end,
        }));
        return { outcome: 'written' as const };
    };

    fetchSubscription = async (id: string) => this.remote.get(id) ?? null;

    userIdForSubscription = async (id: string) => this.rows.get(id)?.user_id ?? null;

    storedStatusOf = async (id: string) => this.rows.get(id)?.status ?? null;

    applyFreeTierArchival = async (userId: string) => {
        this.archivedCounts.push(await this.billing.applyFreeTierArchival(userId));
    };

    restorePlanArchivedScores = async (userId: string) => {
        this.restoredCounts.push(await this.billing.restorePlanArchivedScores(userId));
    };

    lockSubscription = async () => 'lock';
    unlockSubscription = async () => undefined;
    cancelDuplicateSubscription = async () => ({
        stopped: true,
        refund: 'nothing_to_refund' as const,
        detail: 'not reached',
    });
    pendingDuplicateUndo = async () => null;
    recordPendingDuplicateUndo = async () => undefined;
    settleDuplicateUndo = async () => undefined;

    recordPurchaseNotice = async (notice: PurchaseNotice) => {
        this.purchaseNotices.push(notice);
    };

    recordCancellationNotice = async (notice: CancellationNotice) => {
        this.cancellationNotices.push(notice);
    };

    accountDeletionPending = async () => 'clear' as const;
    subscriptionForCharge = async () => ({ kind: 'no_invoice' }) as const;
    refundedByDuplicateLedger = async () => false;
    cancelSubscriptionNow = async () => 'failed' as const;
    log = () => undefined;

    addStudentCopy(ownerId: string, id: string): void {
        this.studentCopies.push({ id, ownerId, copyKind: 'student', archivedAt: null });
    }

    createGeneralViewerLink(ownerId: string, documentId: string, index: number): ShareLinkRow {
        const suffix = String(index).padStart(2, '0');
        const row: ShareLinkRow = {
            id: `00000000-0000-4000-8000-0000000001${suffix}`,
            documentId,
            ownerId,
            title: `Score ${index}`,
            token: `ShareLinkToken000000${suffix}`,
            role: 'viewer',
            general: true,
            revokedAt: null,
            expiresAt: null,
        };
        this.shareLinks.set(row.token, row);
        return row;
    }

    isDocumentLive(ownerId: string, documentId: string): boolean {
        const active = this.billing.activeScores.get(ownerId) ?? [];
        const archived = this.billing.archivedScores.get(ownerId) ?? [];
        return active.includes(documentId) && !archived.some((row) => row.id === documentId);
    }

    resolveShareLink(token: string, nowMs: number): ShareSessionResolution {
        if (!SHARE_TOKEN_PATTERN.test(token)) {
            return { state: 'invalid' };
        }
        const link = this.shareLinks.get(token);
        if (!link || !link.general) {
            return { state: 'invalid' };
        }
        if (link.revokedAt !== null) {
            return { state: 'revoked', link_id: link.id };
        }
        if (link.expiresAt !== null && Date.parse(link.expiresAt) <= nowMs) {
            return { state: 'expired', link_id: link.id, link_expires_at: link.expiresAt };
        }
        if (!this.isDocumentLive(link.ownerId, link.documentId)) {
            return { state: 'unavailable', link_id: link.id };
        }
        return {
            state: 'live',
            role: link.role,
            link_id: link.id,
            doc: { id: link.documentId, title: link.title, page_count: 1, content_rev: 0 },
            pdf_path: `${link.documentId}/original.pdf`,
            link_expires_at: link.expiresAt,
        };
    }
}

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const cancelPost = (body: unknown): Request =>
    new Request('https://edge.test/functions/v1/billing-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://cleffy.io' },
        body: JSON.stringify(body),
    });

const makeCancelHarness = async (store: TrialBillingStore, rawToken: string) => {
    const tokenHash = await sha256Hex(rawToken);
    let used = false;
    const sentEmails: Array<{ to: string; subject: string; tag: string }> = [];

    const deps: CancelDeps = {
        json: jsonResponse,
        readJson: readCappedJson,
        options: () => new Response(null, { status: 204 }),
        clientKey: () => '127.0.0.1',
        checkRateLimit: async () => ({ ok: true as const }),
        modeForRequest: () => 'live',
        appOrigin: () => 'https://cleffy.io',
        sha256Hex,
        queueCancelLink: async () => undefined,
        sendQueued: () => undefined,
        emailOfUser: async (userId) => (userId === TEACHER ? TEACHER_EMAIL : null),
        cancellableSubscription: async (userId) => {
            const row = [...store.rows.values()].find(
                (r) => r.user_id === userId && CANCELLABLE_STATUSES.includes(r.status),
            );
            if (!row) {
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
        firstChargeAt: async () => firstChargeAtOf(store.stripeInvoices),
        readToken: async (hash) => {
            if (hash !== tokenHash || used) {
                return null;
            }
            return { userId: TEACHER, mode: 'live', refundRequest: null };
        },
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
        liveSubscription: async (subscriptionId) => {
            const remote = store.remote.get(subscriptionId);
            return remote ? liveSubscriptionOf(remote) : null;
        },
        cancelAtPeriodEnd: async (subscriptionId) => {
            const remote = store.remote.get(subscriptionId);
            if (!remote) {
                throw new Error(`missing remote subscription ${subscriptionId}`);
            }
            const updated: StripeSubscriptionLike = { ...remote, cancel_at_period_end: true };
            store.remote.set(subscriptionId, updated);
            return liveSubscriptionOf(updated);
        },
        sendEmail: async (to, message, options) => {
            sentEmails.push({ to, subject: message.subject, tag: options.tag });
            return { outcome: 'sent' as const, reason: '' };
        },
        idempotencyKey: resendIdempotencyKey,
        terms: { refundRequestEmail, withinRefundWindow, TRADER },
        planNameForPrice: (priceId) => (priceId === 'price_teacher_annual' ? 'Teacher Annual' : null),
        accountDeletionPending: async () => 'clear',
        releaseTokenIfDeletionPending: async () => 'clear',
        keepRefundRequest: async (_hash, request) => request,
        now: () => store.billing.now.getTime(),
        logError: () => undefined,
    };

    return { deps, sentEmails };
};

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');

let cachedMigrations: Array<{ name: string; sql: string }> | null = null;
const migrations = (): Array<{ name: string; sql: string }> => {
    cachedMigrations ??= readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql') && !name.endsWith('_imslp_works_catalog.sql'))
        .sort()
        .map((name) => ({ name, sql: readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8') }));
    return cachedMigrations;
};

const latestDefining = (fn: string): string => {
    const pattern = new RegExp(`function\\s+public\\.${fn}\\s*\\(`, 'i');
    const latest = migrations()
        .filter((m) => pattern.test(m.sql))
        .at(-1);
    if (!latest) {
        throw new Error(`no migration defines public.${fn}()`);
    }
    return latest.sql;
};

const functionDefinition = (sql: string, fn: string): string => {
    const start = sql.search(new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${fn}\\s*\\(`, 'i'));
    expect(start).toBeGreaterThanOrEqual(0);
    const bodyOpen = sql.indexOf('$$', start);
    const bodyClose = sql.indexOf('$$', bodyOpen + 2);
    return sql.slice(start, bodyClose + 2);
};

describe('trial cancel-to-Free lifecycle and share-link resolution', () => {
    it('downgrades a cancelled trial at trial end with zero paid invoices, preserves 3 newest originals and their share links, and restores plan_lapse scores on resubscribe', async () => {
        const billing = new FakeBilling({ now: new Date(TRIAL_START_MS) });
        const store = new TrialBillingStore(billing);
        const { shareSigningKey, signViewerJwt, verifyViewerJwt } = await loadShareSession();
        const signingKey = await shareSigningKey((name) => (name === 'SHARE_JWT_SECRET' ? SHARE_SECRET : undefined));
        expect(signingKey).not.toBeNull();

        const trialSub: StripeSubscriptionLike = {
            id: 'sub_trial_1',
            status: 'trialing',
            customer: CUSTOMER_ID,
            trial_start: TRIAL_START_SEC,
            trial_end: TRIAL_END_SEC,
            current_period_end: TRIAL_END_SEC,
            cancel_at_period_end: false,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: TEACHER },
        };
        store.remote.set(trialSub.id, trialSub);

        const checkoutResult = await handleStripeEvent(
            {
                id: 'evt_trial_checkout',
                type: 'checkout.session.completed',
                created: TRIAL_START_SEC,
                data: {
                    object: {
                        id: 'cs_trial_1',
                        customer: CUSTOMER_ID,
                        subscription: trialSub.id,
                        client_reference_id: TEACHER,
                        amount_total: 0,
                        currency: 'usd',
                        created: TRIAL_START_SEC,
                    },
                },
            },
            store,
            PRICE_TIERS,
        );
        expect(checkoutResult.status).toBe(200);

        const createdResult = await handleStripeEvent(
            {
                id: 'evt_trial_created',
                type: 'customer.subscription.created',
                created: TRIAL_START_SEC,
                data: { object: trialSub },
            },
            store,
            PRICE_TIERS,
        );
        expect(createdResult.status).toBe(200);

        store.stripeInvoices.push({
            status: 'paid',
            amount_paid: 0,
            created: TRIAL_START_SEC,
            status_transitions: { paid_at: TRIAL_START_SEC },
        });

        expect(isEntitlingStatus('trialing')).toBe(true);
        expect(trialPeriodOf(trialSub)).toEqual({ startIso: TRIAL_START_ISO, endIso: TRIAL_END_ISO });
        expect(store.trials).toContainEqual({
            userId: TEACHER,
            subscriptionId: trialSub.id,
            trialStartIso: TRIAL_START_ISO,
            trialEndIso: TRIAL_END_ISO,
        });
        expect(store.purchaseNotices).toHaveLength(1);
        expect(store.purchaseNotices[0]).toMatchObject({
            userId: TEACHER,
            subscriptionId: trialSub.id,
            amountTotalMinor: 0,
            trialEnd: TRIAL_END_ISO,
        });
        expect(await billing.getEntitlements(TEACHER)).toEqual({
            user_id: TEACHER,
            tier: 'teacher',
            status: 'trialing',
            source: 'subscription',
            current_period_end: TRIAL_END_ISO,
            cancel_at_period_end: false,
            limits: TIER_LIMITS.teacher,
        });

        for (const scoreId of ORIGINALS) {
            await billing.insertScore(TEACHER, scoreId);
        }
        await billing.insertScore(TEACHER, SCORE_OWNER);
        billing.archiveScore(TEACHER, SCORE_OWNER);
        store.addStudentCopy(TEACHER, COPY_1);

        const links = ORIGINALS.map((scoreId, idx) => store.createGeneralViewerLink(TEACHER, scoreId, idx + 1));
        for (const link of links) {
            const resolved = store.resolveShareLink(link.token, billing.now.getTime());
            expect(resolved).toMatchObject({ state: 'live', role: 'viewer', link_id: link.id });
        }

        billing.now = new Date(MID_TRIAL_MS);
        expect(CANCELLABLE_STATUSES).toContain('trialing');

        const cancelToken = 'trial-cancel-token-1234567890';
        const { deps: cancelDeps, sentEmails } = await makeCancelHarness(store, cancelToken);

        const peekResp = await handleCancel(cancelPost({ action: 'peek', token: cancelToken }), cancelDeps);
        expect(peekResp.status).toBe(200);
        expect(await peekResp.json()).toMatchObject({
            plan: 'Teacher Annual',
            status: 'trialing',
            periodEnd: TRIAL_END_ISO,
            alreadyCancelling: false,
            refundEligible: false,
        });

        const confirmResp = await handleCancel(
            cancelPost({ action: 'cancel', token: cancelToken, requestRefund: true }),
            cancelDeps,
        );
        expect(confirmResp.status).toBe(200);
        expect(await confirmResp.json()).toMatchObject({
            cancelled: true,
            endsAt: TRIAL_END_ISO,
            refundRequested: false,
            refundRequestFailed: false,
        });
        expect(sentEmails).toEqual([]);

        const cancellingSub = store.remote.get(trialSub.id)!;
        expect(cancellingSub.cancel_at_period_end).toBe(true);

        const updatedEvent: StripeEventLike = {
            id: 'evt_trial_cancel_scheduled',
            type: 'customer.subscription.updated',
            created: MID_TRIAL_SEC,
            data: {
                object: cancellingSub,
                previous_attributes: { cancel_at_period_end: false },
            },
        };
        expect(scheduledCancellationOf(updatedEvent, cancellingSub)).not.toBeNull();
        const updatedResult = await handleStripeEvent(updatedEvent, store, PRICE_TIERS);
        expect(updatedResult.status).toBe(200);

        expect(store.cancellationNotices).toHaveLength(1);
        expect(store.cancellationNotices[0]).toMatchObject({
            userId: TEACHER,
            subscriptionId: trialSub.id,
            endsAt: TRIAL_END_ISO,
        });
        expect(await billing.getEntitlements(TEACHER)).toMatchObject({
            tier: 'teacher',
            status: 'trialing',
            cancel_at_period_end: true,
            limits: TIER_LIMITS.teacher,
        });
        expect(store.archivedCounts).toEqual([]);
        expect([...(billing.activeScores.get(TEACHER) ?? [])].sort()).toEqual([...ORIGINALS]);

        billing.now = new Date(TRIAL_END_MS);
        const deletedSub: StripeSubscriptionLike = {
            ...cancellingSub,
            status: 'canceled',
            ended_at: TRIAL_END_SEC,
        };
        store.remote.set(trialSub.id, deletedSub);
        const deletedEvent: StripeEventLike = {
            id: 'evt_trial_deleted',
            type: 'customer.subscription.deleted',
            created: TRIAL_END_SEC,
            data: { object: deletedSub },
        };
        const deletedResult = await handleStripeEvent(deletedEvent, store, PRICE_TIERS);
        expect(deletedResult.status).toBe(200);

        expect(
            store.eventTypes.filter(
                (entry) => entry.type === 'invoice.paid' || entry.type === 'invoice.payment_succeeded',
            ),
        ).toEqual([]);
        expect(store.stripeInvoices.every((inv) => (inv.amount_paid ?? 0) === 0)).toBe(true);
        expect(firstChargeAtOf(store.stripeInvoices)).toBeNull();
        expect(shouldArchiveOnStatus('canceled')).toBe(true);
        expect(store.rows.get(trialSub.id)).toEqual(
            subscriptionRowFrom(deletedSub, TEACHER, PRICE_TIERS, TRIAL_END_ISO),
        );
        expect(await billing.getEntitlements(TEACHER)).toEqual(freeEntitlements(TEACHER));
        expect(TIER_LIMITS.free.cloud_scores).toBe(3);

        expect(store.archivedCounts).toEqual([2]);
        expect([...(billing.activeScores.get(TEACHER) ?? [])].sort()).toEqual([SCORE_3, SCORE_4, SCORE_5]);
        expect(billing.archivedScores.get(TEACHER)).toEqual([
            { id: SCORE_OWNER, reason: 'owner' },
            { id: SCORE_2, reason: 'plan_lapse' },
            { id: SCORE_1, reason: 'plan_lapse' },
        ]);
        expect(store.studentCopies).toEqual([{ id: COPY_1, ownerId: TEACHER, copyKind: 'student', archivedAt: null }]);
        await expect(billing.insertScore(TEACHER, '00000000-0000-4000-8000-000000000008')).rejects.toMatchObject({
            code: 'P0001',
            message: 'limit_reached',
        });

        const assertLiveViewerLink = async (link: ShareLinkRow, nowSec: number) => {
            const resolved = store.resolveShareLink(link.token, nowSec * 1000);
            expect(resolved).toMatchObject({
                state: 'live',
                role: 'viewer',
                link_id: link.id,
                doc: { id: link.documentId },
            });
            if (resolved.state !== 'live') {
                throw new Error(`expected link ${link.id} to resolve live`);
            }
            const minted = await signViewerJwt(signingKey!, { doc: link.documentId, link: link.id, v: 1 }, nowSec);
            const verified = await verifyViewerJwt(signingKey!, minted.jwt, nowSec + 30, 0);
            expect(verified).toEqual({ doc: link.documentId, link: link.id, v: 1 });
            expect(
                parseShareSessionAnswer(200, {
                    state: 'live',
                    role: 'viewer',
                    session_jwt: minted.jwt,
                    exp: minted.exp,
                    doc: resolved.doc,
                    pdf_url: `https://sb.test/storage/v1/object/sign/scores/${resolved.pdf_path}?token=sig`,
                    link_expires_at: resolved.link_expires_at,
                }),
            ).toMatchObject({
                kind: 'viewer',
                jwt: minted.jwt,
                doc: { id: link.documentId },
            });
        };

        const keptLinks = links.filter((l) => [SCORE_3, SCORE_4, SCORE_5].includes(l.documentId));
        const archivedLinks = links.filter((l) => [SCORE_1, SCORE_2].includes(l.documentId));
        expect(keptLinks).toHaveLength(3);
        expect(archivedLinks).toHaveLength(2);

        for (const link of keptLinks) {
            await assertLiveViewerLink(link, TRIAL_END_SEC);
        }

        for (const link of archivedLinks) {
            const resolved = store.resolveShareLink(link.token, billing.now.getTime());
            expect(resolved).toEqual({
                state: 'unavailable',
                link_id: link.id,
            });
            expect(parseShareSessionAnswer(200, { state: resolved.state })).toEqual({
                kind: 'dead',
                state: 'unavailable',
                expiredAt: null,
            });
        }

        billing.now = new Date(RESUB_MS);
        const paidSub: StripeSubscriptionLike = {
            id: 'sub_paid_2',
            status: 'active',
            customer: CUSTOMER_ID,
            current_period_end: RESUB_END_SEC,
            cancel_at_period_end: false,
            items: { data: [{ price: { id: 'price_teacher_annual' } }] },
            metadata: { user_id: TEACHER },
        };
        store.remote.set(paidSub.id, paidSub);

        const resubCheckout = await handleStripeEvent(
            {
                id: 'evt_resub_checkout',
                type: 'checkout.session.completed',
                created: RESUB_SEC,
                data: {
                    object: {
                        id: 'cs_resub_1',
                        customer: CUSTOMER_ID,
                        subscription: paidSub.id,
                        client_reference_id: TEACHER,
                        amount_total: 12000,
                        currency: 'usd',
                        created: RESUB_SEC,
                    },
                },
            },
            store,
            PRICE_TIERS,
        );
        expect(resubCheckout.status).toBe(200);

        const resubCreated = await handleStripeEvent(
            {
                id: 'evt_resub_created',
                type: 'customer.subscription.created',
                created: RESUB_SEC,
                data: { object: paidSub },
            },
            store,
            PRICE_TIERS,
        );
        expect(resubCreated.status).toBe(200);

        expect(await billing.getEntitlements(TEACHER)).toEqual({
            user_id: TEACHER,
            tier: 'teacher',
            status: 'active',
            source: 'subscription',
            current_period_end: new Date(RESUB_END_MS).toISOString(),
            cancel_at_period_end: false,
            limits: TIER_LIMITS.teacher,
        });
        expect(store.restoredCounts).toContain(2);
        expect([...(billing.activeScores.get(TEACHER) ?? [])].sort()).toEqual([...ORIGINALS]);
        expect(billing.archivedScores.get(TEACHER)).toEqual([{ id: SCORE_OWNER, reason: 'owner' }]);
        expect(store.studentCopies).toEqual([{ id: COPY_1, ownerId: TEACHER, copyKind: 'student', archivedAt: null }]);

        for (const link of links) {
            await assertLiveViewerLink(link, RESUB_SEC);
        }
    });
});

describe('SQL contract invariants for archival and share v2 resolution', () => {
    it('apply_free_tier_archival keeps newest originals up to limit, excludes copies, and stamps plan_lapse', () => {
        const def = functionDefinition(latestDefining('apply_free_tier_archival'), 'apply_free_tier_archival');
        expect(def).toMatch(/d\.archived_at\s+is\s+null\s+and\s+d\.copy_kind\s+is\s+null/i);
        expect(def).toMatch(/order\s+by\s+d\.updated_at\s+desc,\s*d\.id/i);
        expect(def).toMatch(/limit\s+v_limit/i);
        expect(def).toMatch(/archived_reason\s*=\s*'plan_lapse'/i);
    });

    it('restore_user_plan_archived_scores unarchives only plan_lapse rows', () => {
        const def = functionDefinition(
            latestDefining('restore_user_plan_archived_scores'),
            'restore_user_plan_archived_scores',
        );
        expect(def).toMatch(/d\.archived_reason\s*=\s*'plan_lapse'/i);
        expect(def).toMatch(/set\s+archived_at\s*=\s*null/i);
    });

    it('share v2 link resolution requires archived_at is null and returns unavailable for archived scores', () => {
        const liveDocDef = functionDefinition(latestDefining('link_view_document_live'), 'link_view_document_live');
        expect(liveDocDef).toMatch(/d\.archived_at\s+is\s+null/i);
        expect(liveDocDef).toMatch(/from\s+public\.content_takedowns\s+ct/i);
        expect(liveDocDef).toMatch(/ct\.lifted_at\s+is\s+null/i);

        const stateDef = functionDefinition(latestDefining('share_link_state'), 'share_link_state');
        expect(stateDef).toMatch(
            /when\s+not\s+public\.link_view_document_live\s*\(\s*p_link\.document_id\s*\)\s+then\s+'unavailable'/i,
        );
        expect(stateDef).toMatch(/else\s+'live'/i);

        const peekDef = functionDefinition(latestDefining('peek_share_link'), 'peek_share_link');
        expect(peekDef).toMatch(/public\.share_link_state\s*\(\s*l\s*\)/i);

        const resolveDef = functionDefinition(latestDefining('share_session_resolve'), 'share_session_resolve');
        expect(resolveDef).toMatch(/v_state\s*:=\s*public\.share_link_state\s*\(\s*v_link\s*\)/i);
        expect(resolveDef).toMatch(
            /if\s+v_state\s*<>\s*'live'\s+then[\s\S]*jsonb_build_object\s*\(\s*'state',\s*v_state,\s*'link_id',\s*v_link\.id\s*\)/i,
        );
        expect(resolveDef).toMatch(/'state',\s*'live'/i);
    });
});
