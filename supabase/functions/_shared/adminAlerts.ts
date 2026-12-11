import type { MailWindow } from './mailBudget.ts';
import type { RateLimitGate } from './rateLimit.ts';

export type AdminAlertEventType = 'demo_visit' | 'new_teacher';
export type AdminAlertStatus = 'pending' | 'sent' | 'suppressed' | 'dropped';

export type AdminAlertDelivery =
    | { outcome: 'sent' }
    | { outcome: 'dropped'; reason: string }
    | { outcome: 'suppressed'; reason: string }
    | { outcome: 'retry'; reason: string; afterMs?: number; uncertain?: true };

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
    /** Changes whenever the row is settled as a retry, so it names one reservation epoch. */
    nextAttemptAt: string;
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
}

export interface AdminAlertDrainDeps {
    config: AdminAlertConfig | null;
    /** `mailLimit('adminActivityAlert', …)` from mailBudget.ts. */
    mailBudget: { hour: MailWindow; day: MailWindow };
    checkRateLimit: (key: string, limit: number, windowMs: number) => Promise<RateLimitGate>;
    /** True only when the refund is known to have committed. */
    refundRateLimit: (key: string) => Promise<boolean>;
    claim: (limit: number) => Promise<AdminAlertRow[]>;
    /** False when the lease was taken over meanwhile. */
    settle: (row: AdminAlertRow, delivery: AdminAlertDelivery, retryAfterMs: number) => Promise<boolean>;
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

/**
 * Taken only after the hour and day charges, so it exists only once they did, and never handed
 * back. Looked up with a 1 ms window, so a lookup that goes unanswered leaves nothing that outlives
 * it. Keyed by the reservation epoch, which only a committed retry settle moves: a row the limiter
 * could not answer for is left unsettled, so its next claim still finds the marker of the attempt
 * that may have delivered.
 */
export const adminAlertReservationKey = (row: Pick<AdminAlertRow, 'id' | 'nextAttemptAt'>): string =>
    `admin-activity-alert:row:${row.id}:${row.nextAttemptAt}`;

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

const BUDGET_WINDOWS = ['hour', 'day'] as const;

const SUPPRESSED_REASON = { hour: 'hourly_cap_exceeded', day: 'daily_budget_exceeded' } as const;

const MARKER_LOOKUP_WINDOW_MS = 1;

/** A row the limiter could not answer for is left for its lease to run out, keeping its epoch. */
type Attempt =
    | { settle: true; delivery: AdminAlertDelivery; refundOnceSettled?: readonly string[] }
    | { settle: false; reason: string };

const refundAll = (deps: AdminAlertDrainDeps, keys: readonly string[]) =>
    Promise.all(keys.map((key) => deps.refundRateLimit(key).catch(() => false)));

const deliver = async (row: AdminAlertRow, deps: AdminAlertDrainDeps): Promise<Attempt> => {
    const settle = (delivery: AdminAlertDelivery): Attempt => ({ settle: true, delivery });
    const config = deps.config;
    if (!isAlertConfigured(config)) return settle({ outcome: 'dropped', reason: 'alerts_disabled' });
    let email: AdminAlertEmail;
    let idempotencyKey: string;
    try {
        email = renderAdminAlertEmail(row.eventType, row.occurredAt);
        idempotencyKey = deps.idempotencyKey(ADMIN_ALERTS_OUTBOX_KEY, row.id);
    } catch (err) {
        return settle({ outcome: 'retry', reason: message(err) });
    }
    const limits = {
        hour: effectiveHourlyCap(config, deps.mailBudget),
        day: clampCap(deps.mailBudget.day.limit),
    };
    for (const window of BUDGET_WINDOWS) {
        if (limits[window] <= 0) return settle({ outcome: 'suppressed', reason: SUPPRESSED_REASON[window] });
    }
    type Gate = 'reserved' | 'full' | 'unavailable';
    const check = async (key: string, limit: number, windowMs: number): Promise<Gate> => {
        try {
            const gate = await deps.checkRateLimit(key, limit, windowMs);
            if (gate.ok) return 'reserved';
            return gate.unavailable ? 'unavailable' : 'full';
        } catch {
            return 'unavailable';
        }
    };
    const unavailable: Attempt = { settle: false, reason: 'rate_limit_unavailable' };
    const marker = adminAlertReservationKey(row);
    const globalKeys = BUDGET_WINDOWS.map((window) => ADMIN_ALERT_BUDGET_KEYS[window]);
    const counted: string[] = [];
    let fullWindow: (typeof BUDGET_WINDOWS)[number] | null = null;
    for (const window of BUDGET_WINDOWS) {
        const key = ADMIN_ALERT_BUDGET_KEYS[window];
        const gate = await check(key, limits[window], deps.mailBudget[window].windowMs);
        if (gate === 'unavailable') {
            await refundAll(deps, counted);
            return unavailable;
        }
        if (gate === 'full') {
            fullWindow = window;
            break;
        }
        counted.push(key);
    }
    let freshCharges = false;
    if (fullWindow !== null) {
        await refundAll(deps, counted);
        // The budget may be full of this row's own charge, taken by an attempt in this epoch that sent it.
        const earlier = await check(marker, 1, MARKER_LOOKUP_WINDOW_MS);
        if (earlier === 'unavailable') return unavailable;
        if (earlier === 'reserved') return settle({ outcome: 'suppressed', reason: SUPPRESSED_REASON[fullWindow] });
    } else {
        // An unanswered marker call may still have committed, so the charges it attests to stay.
        const gate = await check(marker, 1, deps.mailBudget.day.windowMs);
        if (gate === 'unavailable') return unavailable;
        if (gate === 'full') await refundAll(deps, counted);
        freshCharges = gate === 'reserved';
    }
    let result: AdminAlertSendResult;
    try {
        result = await deps.sendEmail(config.recipientEmail.trim(), email, { idempotencyKey });
    } catch (err) {
        return settle({ outcome: 'retry', reason: message(err), uncertain: true });
    }
    if (result.outcome === 'sent') return settle({ outcome: 'sent' });
    if (result.outcome === 'rejected') {
        return {
            settle: true,
            delivery: {
                outcome: 'retry',
                reason: result.reason,
                afterMs: Math.max(60_000, result.retryAfterMs ?? retryDelayMs(row.attempts)),
            },
            // The marker keeps attesting to these charges until a committed retry settle retires its epoch.
            refundOnceSettled: freshCharges ? globalKeys : undefined,
        };
    }
    return settle({ outcome: 'retry', reason: result.reason, uncertain: true });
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
            const attempt = await deliver(row, deps);
            if (!attempt.settle) {
                summary.retried += 1;
                deps.log(
                    `admin alert ${row.eventType} ${row.id}: attempt ${row.attempts} not sent (${attempt.reason}), left for its lease to run out`,
                );
                continue;
            }
            const { delivery } = attempt;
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
                if (await deps.settle(row, delivery, retryAfterMs)) {
                    if (attempt.refundOnceSettled) await refundAll(deps, attempt.refundOnceSettled);
                } else {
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
