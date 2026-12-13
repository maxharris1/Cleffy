import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

/**
 * Cross-isolate rate limiting shared by all Edge Functions (extracted from
 * imslp.ts, matching the deployed split, so non-IMSLP functions can use it
 * without pulling MediaWiki helpers).
 */

export type RateLimitGate = { ok: true } | { ok: false; retryAfterSec: number; unavailable?: true };

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

const memoryRateLimit = (key: string, limit: number, windowMs: number): RateLimitGate => {
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
        rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
        return { ok: true };
    }
    if (bucket.count >= limit) {
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
    }
    bucket.count += 1;
    return { ok: true };
};

/** Service-role client for shared rate-limit RPCs (cached). */
let cachedService: SupabaseClient | null | undefined;

export const serviceClient = (): SupabaseClient | null => {
    if (cachedService !== undefined) {
        return cachedService;
    }
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) {
        cachedService = null;
        return null;
    }
    cachedService = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    return cachedService;
};

/**
 * Cross-isolate sliding window via Postgres. RPC failure fails closed (429)
 * so Free-plan quotas are not silently bypassed by per-isolate memory, and
 * marks the denial `unavailable` so a caller can tell an outage from a full
 * bucket.
 */
export const rpcRateLimiter = (admin: Pick<SupabaseClient, 'rpc'>) => ({
    checkRateLimit: async (key: string, limit: number, windowMs: number): Promise<RateLimitGate> => {
        try {
            const { data, error } = await admin.rpc('check_edge_rate_limit', {
                p_key: key,
                p_limit: limit,
                p_window_ms: windowMs,
            });
            if (!error && data && typeof data === 'object') {
                const record = data as { ok?: boolean; retryAfterSec?: number };
                if (record.ok === true) {
                    return { ok: true };
                }
                if (record.ok === false) {
                    return {
                        ok: false,
                        retryAfterSec: typeof record.retryAfterSec === 'number' ? record.retryAfterSec : 1,
                    };
                }
            }
        } catch {
            // fall through to fail-closed
        }
        return { ok: false, retryAfterSec: 5, unavailable: true };
    },
    /** True only when the refund RPC answered without an error, so it is known to have committed. */
    refundRateLimit: async (key: string): Promise<boolean> => {
        try {
            const { error } = await admin.rpc('refund_edge_rate_limit', { p_key: key });
            if (!error) {
                return true;
            }
            console.error(`refund_edge_rate_limit failed: ${error.message}`);
        } catch (err) {
            console.error('refund_edge_rate_limit failed', err);
        }
        return false;
    },
    /**
     * Takes both budget charges for an admin alert and records them on its row in one transaction.
     * `unavailable` when the RPC did not answer, which says nothing about whether it committed.
     */
    reserveAdminAlert: async (
        alert: { id: string; claimToken: string },
        hour: BudgetWindow,
        day: BudgetWindow,
    ): Promise<AdminAlertReservation> => {
        try {
            const { data, error } = await admin.rpc('reserve_admin_activity_alert', {
                p_id: alert.id,
                p_claim: alert.claimToken,
                p_hour_key: hour.key,
                p_hour_limit: hour.limit,
                p_hour_window_ms: hour.windowMs,
                p_day_key: day.key,
                p_day_limit: day.limit,
                p_day_window_ms: day.windowMs,
            });
            if (!error && ADMIN_ALERT_RESERVATIONS.includes(data)) return data;
        } catch {
            // an unanswered call may have committed; the row records it if so
        }
        return 'unavailable';
    },
    /** False when the lease was lost or the RPC did not answer. */
    recordAdminAlertRefusal: async (alert: { id: string; claimToken: string }): Promise<boolean> => {
        const { data, error } = await admin.rpc('record_admin_activity_alert_refusal', {
            p_id: alert.id,
            p_claim: alert.claimToken,
        });
        if (error) throw new Error(`record_admin_activity_alert_refusal failed: ${error.message}`);
        return data === true;
    },
    recordAdminAlertDelivery: async (
        alert: { id: string; claimToken: string },
        delivery: { replayed: boolean; hourKey: string; dayKey: string },
    ): Promise<boolean> => {
        const { data, error } = await admin.rpc('record_admin_activity_alert_delivery', {
            p_id: alert.id,
            p_claim: alert.claimToken,
            p_replayed: delivery.replayed,
            p_hour_key: delivery.hourKey,
            p_day_key: delivery.dayKey,
        });
        if (error) throw new Error(`record_admin_activity_alert_delivery failed: ${error.message}`);
        return data === true;
    },
});

type BudgetWindow = { key: string; limit: number; windowMs: number };

const ADMIN_ALERT_RESERVATIONS: readonly unknown[] = [
    'reserved',
    'already_reserved',
    'hour_full',
    'day_full',
    'hour_pending',
    'day_pending',
    'lease_lost',
];

export type AdminAlertReservation =
    | 'reserved'
    | 'already_reserved'
    | 'hour_full'
    | 'day_full'
    | 'hour_pending'
    | 'day_pending'
    | 'lease_lost'
    | 'unavailable';

export const checkRateLimit = async (key: string, limit: number, windowMs: number): Promise<RateLimitGate> => {
    const admin = serviceClient();
    return admin
        ? await rpcRateLimiter(admin).checkRateLimit(key, limit, windowMs)
        : memoryRateLimit(key, limit, windowMs);
};

/**
 * Hand back one use of a checkRateLimit bucket, for a limit that counts only
 * what actually happened (guest-email-start reserves a send, and refunds it
 * when no mail went out). Best effort: a refund that fails leaves the bucket
 * as checkRateLimit left it, which is the stricter side.
 */
export const refundRateLimit = async (key: string): Promise<void> => {
    const admin = serviceClient();
    if (admin) {
        await rpcRateLimiter(admin).refundRateLimit(key);
        return;
    }
    const bucket = rateBuckets.get(key);
    if (bucket && bucket.count > 0 && Date.now() < bucket.resetAt) {
        bucket.count -= 1;
    }
};

/**
 * The rate-limit bucket key for a request — which must be something the CALLER
 * cannot choose, or every limit built on it is decorative.
 *
 * cf-connecting-ip first: the edge proxy OVERWRITES it on every hop, so a header
 * the client sets is discarded. x-forwarded-for is APPENDED to instead, which
 * means its FIRST entry is whatever the client sent (`X-Forwarded-For: 10.0.0.$RANDOM`
 * would hand an attacker a fresh bucket per request against the open student-login
 * endpoint) and only its LAST entry is the address a proxy actually observed.
 */
export const clientKey = (req: Request): string => {
    const connecting = req.headers.get('cf-connecting-ip')?.trim();
    if (connecting) {
        return connecting;
    }
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
        const hops = forwarded.split(',');
        return hops[hops.length - 1]?.trim() || 'unknown';
    }
    return 'unknown';
};

/**
 * Key material for loginThrottle.ts's HMAC'd keys. LOGIN_THROTTLE_SECRET when
 * set (a dedicated secret is the cleaner option, and rotating it only resets
 * the counters); otherwise the service-role key, which every function that
 * touches the limiter already holds and never leaves the server. Function
 * secrets are project-wide, so student-login, student-claim and
 * student-provision always derive the same keys. Null only on a misconfigured
 * deploy, which those functions treat as one.
 */
export const loginThrottleSecret = (): string | null =>
    Deno.env.get('LOGIN_THROTTLE_SECRET') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || null;
