import {
    ADMIN_ALERTS_LEASE,
    type AdminAlertConfig,
    type AdminAlertRow,
    drainAdminAlerts,
} from '../_shared/adminAlerts.ts';
import { defaultMailFrom } from '../_shared/billingMail.ts';
import { jsonResponse } from '../_shared/cors.ts';
import { logError } from '../_shared/errorReporting.ts';
import { mailLimit } from '../_shared/mailBudget.ts';
import { rpcRateLimiter, serviceClient } from '../_shared/rateLimit.ts';
import { resendIdempotencyKey, sendViaResend } from '../_shared/resendDelivery.ts';
import { secretsEqual } from '../_shared/secretCompare.ts';

/**
 * Sends the admin activity alerts outbox. The pg_cron poke posts here with the
 * Vault secret `admin_alerts_secret` in `x-admin-alerts-secret`, which must
 * equal ADMIN_ALERTS_SECRET. The sender is ADMIN_ALERTS_FROM, else the billing sender.
 * `supabase functions deploy admin-alerts --no-verify-jwt`
 */

interface ConfigRecord {
    enabled: boolean;
    recipient_email: string | null;
    excluded_emails: string[];
    excluded_user_ids: string[];
    hourly_cap: number;
}

interface AlertRecord {
    id: string;
    event_type: AdminAlertRow['eventType'];
    occurred_at: string;
    attempts: number;
    claim_token: string;
    status: AdminAlertRow['status'];
}

const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');

const isConfigRecord = (value: unknown): value is ConfigRecord => {
    if (typeof value !== 'object' || value === null) return false;
    const row = value as Record<string, unknown>;
    return (
        typeof row.enabled === 'boolean' &&
        (row.recipient_email === null || typeof row.recipient_email === 'string') &&
        isStringArray(row.excluded_emails) &&
        isStringArray(row.excluded_user_ids) &&
        Number.isInteger(row.hourly_cap)
    );
};

const env = (name: string): string | undefined => Deno.env.get(name);

const CONFIG_COLUMNS = 'enabled,recipient_email,excluded_emails,excluded_user_ids,hourly_cap';

const readConfigRows = async (): Promise<ConfigRecord[] | null> => {
    const fail = (err: unknown): null => {
        logError('admin-alerts', err, { code: 'admin_alerts_config_failed' });
        return null;
    };
    const key = env('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    let res: Response;
    let rows: unknown;
    try {
        res = await fetch(`${env('SUPABASE_URL')}/rest/v1/admin_alert_config?select=${CONFIG_COLUMNS}`, {
            headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
        });
        rows = res.status === 200 ? await res.json() : undefined;
    } catch (err) {
        return fail(err);
    }
    if (res.status !== 200) return fail(new Error(`admin_alert_config read answered ${res.status}`));
    if (!Array.isArray(rows) || rows.length > 1 || !rows.every(isConfigRecord)) {
        return fail(new Error('admin_alert_config answered without a valid result'));
    }
    return rows;
};

Deno.serve(async (req) => {
    if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }
    const expected = env('ADMIN_ALERTS_SECRET');
    if (!expected) {
        return jsonResponse({ error: 'Server misconfigured' }, 500);
    }
    if (!(await secretsEqual(req.headers.get('x-admin-alerts-secret'), expected))) {
        return jsonResponse({ error: 'Forbidden' }, 403);
    }
    const admin = serviceClient();
    if (!admin) {
        return jsonResponse({ error: 'Server misconfigured' }, 500);
    }

    // Only a 200 with well-formed rows counts: treating a failed read as "disabled" would drop every pending alert.
    // The read bypasses supabase-js, which rewrites a 404 with an array body to a 200 with no rows.
    const rows = await readConfigRows();
    if (!rows) {
        return jsonResponse({ error: 'Config unavailable' }, 503);
    }
    const [record] = rows;
    const config: AdminAlertConfig | null = record
        ? {
              enabled: record.enabled,
              recipientEmail: record.recipient_email,
              excludedEmails: record.excluded_emails,
              excludedUserIds: record.excluded_user_ids,
              hourlyCap: record.hourly_cap,
          }
        : null;

    const limiter = rpcRateLimiter(admin);
    return jsonResponse(
        await drainAdminAlerts({
            config,
            mailBudget: {
                hour: mailLimit('adminActivityAlert', 'hour', env),
                day: mailLimit('adminActivityAlert', 'day', env),
            },
            reserveBudget: limiter.reserveAdminAlert,
            recordRefusal: limiter.recordAdminAlertRefusal,
            recordDelivery: limiter.recordAdminAlertDelivery,
            claim: async (limit) => {
                const { data, error } = await admin.rpc('claim_admin_activity_alerts', {
                    p_limit: limit,
                    p_lease: ADMIN_ALERTS_LEASE,
                });
                if (error) throw new Error(`could not claim admin alerts: ${error.message}`);
                return ((data as AlertRecord[] | null) ?? []).map((record) => ({
                    id: record.id,
                    eventType: record.event_type,
                    occurredAt: record.occurred_at,
                    attempts: record.attempts,
                    claimToken: record.claim_token,
                    status: record.status,
                }));
            },
            settle: async (row, delivery, retryAfterMs) => {
                const retry = delivery.outcome === 'retry';
                const { data, error } = await admin.rpc('settle_admin_activity_alert', {
                    p_id: row.id,
                    p_claim: row.claimToken,
                    p_outcome: retry && delivery.refused ? 'refused' : delivery.outcome,
                    p_error: delivery.outcome === 'sent' ? null : delivery.reason,
                    p_retry_after: retry ? `${Math.ceil(retryAfterMs / 1000)} seconds` : null,
                });
                if (error) throw new Error(`could not settle admin alert ${row.id}: ${error.message}`);
                return data === true;
            },
            sendEmail: async (to, email, { idempotencyKey }) => {
                const result = await sendViaResend({
                    apiKey: env('RESEND_API_KEY'),
                    idempotencyKey,
                    email: { from: env('ADMIN_ALERTS_FROM') ?? defaultMailFrom(), to: [to], ...email },
                });
                return { outcome: result.outcome, reason: result.reason, retryAfterMs: result.retryAfterMs };
            },
            idempotencyKey: resendIdempotencyKey,
            log: (message) => console.log(message),
            logError: (code, err) => logError('admin-alerts', err, { code }),
        }),
    );
});
