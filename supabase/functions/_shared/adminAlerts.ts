import type { MailWindow } from './mailBudget.ts';
import type { AdminAlertReservation } from './rateLimit.ts';

export type AdminAlertEventType = 'demo_visit' | 'new_teacher';
export type AdminAlertStatus = 'pending' | 'sent' | 'suppressed' | 'dropped';

export type AdminAlertDelivery =
    | { outcome: 'sent' }
    | { outcome: 'dropped'; reason: string }
    | { outcome: 'suppressed'; reason: string }
    | { outcome: 'retry'; reason: string; afterMs?: number; uncertain?: true; refused?: true };

export interface AdminAlertConfig {
    enabled: boolean;
    recipientEmail: string | null;
    excludedEmails: readonly string[];
    excludedUserIds: readonly string[];
    hourlyCap: number;
}

interface CandidateActor {
    userId?: string | null;
    email?: string | null;
    isAnonymous?: boolean | null;
    userType?: string | null;
}

export type AdminAlertCandidate =
    | ({ eventType: 'demo_visit' } & CandidateActor)
    | ({
          eventType: 'new_teacher';
          transition: 'signup' | 'guest_upgrade';
          previousIsAnonymous?: boolean | null;
      } & CandidateActor);

export interface AdminAlertRow {
    id: string;
    eventType: AdminAlertEventType;
    occurredAt: string;
    attempts: number;
    claimToken: string;
    status?: AdminAlertStatus;
}

export interface AdminAlertEmail {
    subject: string;
    text: string;
}

export interface AdminAlertSendResult {
    outcome: 'sent' | 'rejected' | 'unknown';
    reason: string;
    retryAfterMs?: number;
    /**
     * On `sent`: the provider answered with its earlier acceptance of this idempotency key, so nothing new
     * was delivered. Left out when the provider cannot say, and then the send is counted as a new delivery.
     */
    replayed?: true;
}

export interface AdminAlertDrainDeps {
    config: AdminAlertConfig | null;
    /** `mailLimit('adminActivityAlert', …)` from mailBudget.ts. */
    mailBudget: { hour: MailWindow; day: MailWindow };
    /** `rpcRateLimiter(admin).reserveAdminAlert` from rateLimit.ts. */
    reserveBudget: (
        row: AdminAlertRow,
        hour: { key: string; limit: number; windowMs: number },
        day: { key: string; limit: number; windowMs: number },
    ) => Promise<AdminAlertReservation>;
    claim: (limit: number) => Promise<AdminAlertRow[]>;
    /**
     * False when the lease was taken over meanwhile. A `refused` retry also records, in the same
     * transaction, that nothing was delivered for this lease's reservation
     * (settle_admin_activity_alert outcome 'refused').
     */
    settle: (row: AdminAlertRow, delivery: AdminAlertDelivery, retryAfterMs: number) => Promise<boolean>;
    /**
     * `rpcRateLimiter(admin).recordAdminAlertRefusal` from rateLimit.ts: records, in its own transaction
     * before the retry is settled, that nothing was delivered for this lease's reservation, so the
     * refusal still counts when that settle never commits.
     */
    recordRefusal: (row: AdminAlertRow) => Promise<boolean>;
    /**
     * `rpcRateLimiter(admin).recordAdminAlertDelivery` from rateLimit.ts: records, in its own transaction
     * before the row is settled, that the provider accepted the send, so a replay after a lost sent
     * settle is never charged again. When `replayed`, it also hands back the charges this row took again
     * in windows its earlier charge no longer counted in.
     */
    recordDelivery: (row: AdminAlertRow, replayed: boolean, keys: { hour: string; day: string }) => Promise<boolean>;
    sendEmail: (
        to: string,
        email: AdminAlertEmail,
        options: { idempotencyKey: string },
    ) => Promise<AdminAlertSendResult>;
    idempotencyKey: (outbox: string, rowId: string) => string;
    log: (message: string) => void;
    logError: (code: string, err: unknown) => void;
}

export interface AdminAlertDrainSummary {
    claimed: number;
    sent: number;
    suppressed: number;
    dropped: number;
    retried: number;
}

export const ADMIN_ALERTS_OUTBOX_KEY = 'admin-alerts';
export const ADMIN_ALERTS_LEASE = '2 minutes';
export const ADMIN_ALERTS_BATCH = 20;
export const ADMIN_ALERTS_MAX_ROUNDS = 5;

export const ADMIN_ALERT_BUDGET_KEYS = {
    hour: 'admin-activity-alert:global',
    day: 'admin-activity-alert:global-day',
} as const;

export const retryDelayMs = (attempts: number): number =>
    Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * 60 * 60_000);

export const isAlertConfigured = (
    config: AdminAlertConfig | null,
): config is AdminAlertConfig & { recipientEmail: string } =>
    config?.enabled === true && Boolean(config.recipientEmail?.trim());

const normalize = (value: string | null | undefined): string => value?.trim().toLowerCase() ?? '';

const listed = (value: string | null | undefined, list: readonly string[]): boolean => {
    const needle = normalize(value);
    return needle !== '' && list.some((entry) => normalize(entry) === needle);
};

export const shouldAlertEvent = (candidate: AdminAlertCandidate, config: AdminAlertConfig | null): boolean => {
    if (!isAlertConfigured(config)) return false;
    if (normalize(candidate.userType) === 'student') return false;
    if (candidate.isAnonymous === true) return false;
    if (
        candidate.eventType === 'new_teacher' &&
        candidate.transition === 'guest_upgrade' &&
        (candidate.previousIsAnonymous !== true || candidate.isAnonymous !== false)
    ) {
        return false;
    }
    return !listed(candidate.userId, config.excludedUserIds) && !listed(candidate.email, config.excludedEmails);
};

const EASTERN = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
});

/** Assembled from parts: ICU versions differ on the space before AM/PM (some emit U+202F). */
export const formatEasternTime = (occurredAtIso: string): string => {
    const ms = Date.parse(occurredAtIso);
    if (!Number.isFinite(ms))
        throw new RangeError(`formatEasternTime: invalid timestamp ${JSON.stringify(occurredAtIso)}`);
    const part = Object.fromEntries(EASTERN.formatToParts(ms).map((p) => [p.type, p.value]));
    return `${part.month} ${part.day}, ${part.year}, ${part.hour}:${part.minute}:${part.second} ${part.dayPeriod} ET`;
};

const EVENT_LABEL: Record<AdminAlertEventType, string> = {
    demo_visit: 'Demo try',
    new_teacher: 'New teacher account',
};

export const renderAdminAlertEmail = (eventType: AdminAlertEventType, occurredAtIso: string): AdminAlertEmail => {
    const label = EVENT_LABEL[eventType];
    return { subject: label, text: `${label}\nTime: ${formatEasternTime(occurredAtIso)}` };
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const clampCap = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);

const effectiveHourlyCap = (config: AdminAlertConfig, mailBudget: AdminAlertDrainDeps['mailBudget']): number =>
    Math.min(clampCap(config.hourlyCap), clampCap(mailBudget.hour.limit));

const deliver = async (row: AdminAlertRow, deps: AdminAlertDrainDeps): Promise<AdminAlertDelivery | null> => {
    const config = deps.config;
    if (!isAlertConfigured(config)) return { outcome: 'dropped', reason: 'alerts_disabled' };
    let email: AdminAlertEmail;
    let idempotencyKey: string;
    try {
        email = renderAdminAlertEmail(row.eventType, row.occurredAt);
        idempotencyKey = deps.idempotencyKey(ADMIN_ALERTS_OUTBOX_KEY, row.id);
    } catch (err) {
        return { outcome: 'retry', reason: message(err) };
    }
    let reservation: AdminAlertReservation;
    try {
        reservation = await deps.reserveBudget(
            row,
            {
                key: ADMIN_ALERT_BUDGET_KEYS.hour,
                limit: effectiveHourlyCap(config, deps.mailBudget),
                windowMs: deps.mailBudget.hour.windowMs,
            },
            {
                key: ADMIN_ALERT_BUDGET_KEYS.day,
                limit: clampCap(deps.mailBudget.day.limit),
                windowMs: deps.mailBudget.day.windowMs,
            },
        );
    } catch {
        reservation = 'unavailable';
    }
    // An already reserved row may have been delivered by an earlier attempt, so it is never capped. Unless its
    // delivery was recorded, its row cannot tell that from a refusal whose record was lost, so it is still charged
    // again, uncapped, in each window its earlier charge no longer counts in. Only the provider can tell them
    // apart: a `replayed` send hands that charge back
    // (20261212130000_reserve_admin_alert_recharge_unconfirmed.sql).
    switch (reservation) {
        case 'lease_lost':
            return null;
        case 'unavailable':
            return { outcome: 'retry', reason: 'rate_limit_unavailable' };
        case 'hour_full':
            return { outcome: 'suppressed', reason: 'hourly_cap_exceeded' };
        case 'day_full':
            return { outcome: 'suppressed', reason: 'daily_budget_exceeded' };
    }
    let result: AdminAlertSendResult;
    try {
        result = await deps.sendEmail(config.recipientEmail.trim(), email, { idempotencyKey });
    } catch (err) {
        return { outcome: 'retry', reason: message(err), uncertain: true };
    }
    if (result.outcome === 'sent') {
        try {
            await deps.recordDelivery(row, result.replayed === true, ADMIN_ALERT_BUDGET_KEYS);
        } catch (err) {
            deps.logError('admin_alerts_delivery_record_failed', err);
        }
        return { outcome: 'sent' };
    }
    if (result.outcome === 'rejected') {
        // An already reserved row may have been delivered by an earlier attempt, so only a refusal
        // of the send this lease reserved for says nothing was delivered.
        if (reservation === 'reserved') {
            try {
                await deps.recordRefusal(row);
            } catch (err) {
                deps.logError('admin_alerts_refusal_record_failed', err);
            }
        }
        return {
            outcome: 'retry',
            reason: result.reason,
            afterMs: Math.max(60_000, result.retryAfterMs ?? retryDelayMs(row.attempts)),
            ...(reservation === 'reserved' ? { refused: true as const } : {}),
        };
    }
    return { outcome: 'retry', reason: result.reason, uncertain: true };
};

const drainRounds = async (deps: AdminAlertDrainDeps, summary: AdminAlertDrainSummary): Promise<void> => {
    for (let round = 0; round < ADMIN_ALERTS_MAX_ROUNDS; round += 1) {
        let rows: AdminAlertRow[];
        try {
            rows = await deps.claim(ADMIN_ALERTS_BATCH);
        } catch (err) {
            deps.logError('admin_alerts_claim_failed', err);
            return;
        }
        summary.claimed += rows.length;
        for (const row of rows) {
            if (row.status !== undefined && row.status !== 'pending') continue;
            const delivery = await deliver(row, deps);
            if (delivery === null) {
                deps.log(`admin alert ${row.eventType} ${row.id}: lease taken over before it was sent`);
                continue;
            }
            let retryAfterMs = 0;
            if (delivery.outcome === 'retry') {
                summary.retried += 1;
                retryAfterMs = delivery.afterMs ?? retryDelayMs(row.attempts);
                deps.log(
                    `admin alert ${row.eventType} ${row.id}: attempt ${row.attempts} ${delivery.uncertain ? 'outcome unknown' : 'not sent'} (${delivery.reason})`,
                );
            } else {
                summary[delivery.outcome] += 1;
            }
            try {
                if (!(await deps.settle(row, delivery, retryAfterMs))) {
                    deps.log(`admin alert ${row.eventType} ${row.id}: lease taken over before it was settled`);
                }
            } catch (err) {
                deps.logError('admin_alerts_settle_failed', err);
            }
        }
        if (rows.length < ADMIN_ALERTS_BATCH) break;
    }
};

/** Sends what is due. Never throws: a row it could not settle is retaken when its lease runs out. */
export const drainAdminAlerts = async (deps: AdminAlertDrainDeps): Promise<AdminAlertDrainSummary> => {
    const summary: AdminAlertDrainSummary = { claimed: 0, sent: 0, suppressed: 0, dropped: 0, retried: 0 };
    await drainRounds(deps, summary);
    if (summary.suppressed > 0 && deps.config !== null) {
        deps.log(
            JSON.stringify({
                event: 'admin_alerts_suppressed',
                suppressed: summary.suppressed,
                sent: summary.sent,
                effectiveHourlyCap: effectiveHourlyCap(deps.config, deps.mailBudget),
            }),
        );
    }
    return summary;
};
