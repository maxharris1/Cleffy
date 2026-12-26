import {
    ADMIN_ALERT_BUDGET_KEYS,
    ADMIN_ALERTS_BATCH,
    type AdminAlertCandidate,
    type AdminAlertConfig,
    type AdminAlertDelivery,
    type AdminAlertDrainDeps,
    type AdminAlertEmail,
    type AdminAlertRow,
    type AdminAlertSendResult,
    type AdminAlertStatus,
    drainAdminAlerts,
    formatEasternTime,
    renderAdminAlertEmail,
    shouldAlertEvent,
} from './adminAlerts.ts';
import type { AdminAlertReservationResult } from './adminAlertReservation.ts';
import { mailLimit, type MailWindow } from './mailBudget.ts';
import { rpcRateLimiter } from './rateLimit.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) throw new Error(message);
};
const assertEquals = (actual: unknown, expected: unknown): void => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`expected ${e}, got ${a}`);
};

const RECIPIENT = 'alerts@example.test';
const ON: AdminAlertConfig = {
    enabled: true,
    recipientEmail: `  ${RECIPIENT} `,
    excludedEmails: [' Owner@Example.TEST ', ''],
    excludedUserIds: ['AAAAAAAA-0000-4000-8000-000000000001', '  '],
    hourlyCap: 20,
};
const OFF: AdminAlertConfig = { ...ON, enabled: false };
const EXCLUDED_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const TEACHER_ID = 'bbbbbbbb-0000-4000-8000-000000000002';

const signup: AdminAlertCandidate = {
    eventType: 'new_teacher',
    transition: 'signup',
    userId: TEACHER_ID,
    email: 'teacher@example.test',
    isAnonymous: false,
    userType: 'teacher',
};
const upgrade: AdminAlertCandidate = { ...signup, transition: 'guest_upgrade', previousIsAnonymous: true };
const signedOutDemo: AdminAlertCandidate = { eventType: 'demo_visit' };
const signedInDemo: AdminAlertCandidate = {
    eventType: 'demo_visit',
    userId: TEACHER_ID,
    email: 'teacher@example.test',
    isAnonymous: false,
    userType: 'teacher',
};

interface Sent {
    to: string;
    email: AdminAlertEmail;
    idempotencyKey: string;
}
interface Settled {
    rowId: string;
    delivery: AdminAlertDelivery;
    retryAfterMs: number;
}

const START = '2026-01-15T18:05:09.000Z';

const row = (id: string, eventType: AdminAlertRow['eventType'], attempts = 1): AdminAlertRow => ({
    id,
    eventType,
    occurredAt: '2026-01-15T18:05:09Z',
    attempts,
    claimToken: `token-${id}`,
});

/**
 * reserve_admin_activity_alert as the SQL runs it: fixed hour/day windows on a clock, and the
 * reservation recorded on the alert row in the same transaction. `recordUnsent` is what a 'refused'
 * settle_admin_activity_alert and record_admin_activity_alert_refusal write to the row. A delivered
 * row is never charged again; an unconfirmed one skips both caps and is charged once per new window.
 */
const fakeLimiterRpc = (clock: { now: number }) => {
    const buckets = new Map<string, { count: number; resetAt: number }>();
    const reserved = new Map<
        string,
        {
            hourUntil: number;
            dayUntil: number;
            unsent: boolean;
            hourRechargeClaim: string | null;
            dayRechargeClaim: string | null;
        }
    >();
    /** The alert row as the RPC locks it; rows it does not know are pending under the caller's claim. */
    const alerts: {
        lookup: (id: string) => { status: AdminAlertStatus; claimToken: string; claimedUntil?: number } | undefined;
    } = {
        lookup: () => undefined,
    };
    const delivered = new Set<string>();
    const faults = { outage: false, lostResponse: 0, refusalRecord: false, deliveryRecord: false };
    const used = (key: string): number => {
        const bucket = buckets.get(key);
        return bucket && bucket.resetAt > clock.now ? bucket.count : 0;
    };
    type ClaimArgs = { p_id: string; p_claim: string };
    type ReserveArgs = ClaimArgs & {
        p_hour_key: string;
        p_hour_limit: number;
        p_hour_window_ms: number;
        p_day_key: string;
        p_day_limit: number;
        p_day_window_ms: number;
    };
    type DeliveryArgs = ClaimArgs & { p_replayed?: boolean; p_hour_key?: string; p_day_key?: string };
    const leaseLost = (args: ClaimArgs): boolean => {
        const alert = alerts.lookup(args.p_id);
        return alert !== undefined && (alert.status !== 'pending' || alert.claimToken !== args.p_claim);
    };
    const provisional = (kind: 'hour' | 'day', key: string, excludeId: string): number => {
        const bucket = buckets.get(key);
        if (!bucket || bucket.resetAt <= clock.now) return 0;
        let count = 0;
        for (const [id, entry] of reserved) {
            if (id === excludeId || delivered.has(id)) continue;
            const rechargeClaim = kind === 'hour' ? entry.hourRechargeClaim : entry.dayRechargeClaim;
            const until = kind === 'hour' ? entry.hourUntil : entry.dayUntil;
            if (rechargeClaim === null || until !== bucket.resetAt) continue;
            const alert = alerts.lookup(id);
            if (
                alert !== undefined &&
                alert.status === 'pending' &&
                (alert.claimedUntil ?? 0) > clock.now &&
                alert.claimToken === rechargeClaim
            ) {
                count += 1;
            }
        }
        return count;
    };
    const reserve = (args: ReserveArgs): AdminAlertReservationResult => {
        if (leaseLost(args)) return 'lease_lost';
        const held = reserved.get(args.p_id);
        if (held && delivered.has(args.p_id)) return 'already_reserved';
        const unconfirmed = held !== undefined && !held.unsent;
        if (!unconfirmed && args.p_hour_limit < 1) return 'hour_full';
        if (!unconfirmed && args.p_day_limit < 1) return 'day_full';
        const counted = (key: string, until: number | undefined): boolean =>
            held !== undefined && buckets.get(key)!.resetAt > clock.now && buckets.get(key)!.resetAt === until;
        const chargeHour = !counted(args.p_hour_key, held?.hourUntil);
        const chargeDay = !counted(args.p_day_key, held?.dayUntil);
        const hourRefusal =
            !unconfirmed && chargeHour && used(args.p_hour_key) >= args.p_hour_limit
                ? used(args.p_hour_key) - provisional('hour', args.p_hour_key, args.p_id) < args.p_hour_limit
                    ? 'hour_pending'
                    : 'hour_full'
                : null;
        const dayRefusal =
            !unconfirmed && chargeDay && used(args.p_day_key) >= args.p_day_limit
                ? used(args.p_day_key) - provisional('day', args.p_day_key, args.p_id) < args.p_day_limit
                    ? 'day_pending'
                    : 'day_full'
                : null;
        if (hourRefusal === 'hour_full') return hourRefusal;
        if (dayRefusal === 'day_full') return dayRefusal;
        if (hourRefusal !== null) return hourRefusal;
        if (dayRefusal !== null) return dayRefusal;
        const charge = (key: string, windowMs: number): number => {
            const bucket = buckets.get(key);
            const next =
                bucket && bucket.resetAt > clock.now
                    ? { ...bucket, count: bucket.count + 1 }
                    : { count: 1, resetAt: clock.now + windowMs };
            buckets.set(key, next);
            return next.resetAt;
        };
        reserved.set(args.p_id, {
            hourUntil: chargeHour ? charge(args.p_hour_key, args.p_hour_window_ms) : held!.hourUntil,
            dayUntil: chargeDay ? charge(args.p_day_key, args.p_day_window_ms) : held!.dayUntil,
            unsent: false,
            hourRechargeClaim: chargeHour ? (unconfirmed ? args.p_claim : null) : held!.hourRechargeClaim,
            dayRechargeClaim: chargeDay ? (unconfirmed ? args.p_claim : null) : held!.dayRechargeClaim,
        });
        return unconfirmed ? 'already_reserved' : 'reserved';
    };
    const recordUnsent = (id: string): void => {
        const held = reserved.get(id);
        if (held) held.unsent = true;
    };
    const recordDelivery = (args: DeliveryArgs): boolean => {
        const held = reserved.get(args.p_id);
        if (leaseLost(args) || !held) return false;
        const refund = (key: string | undefined, until: number, rechargeClaim: string | null) => {
            if (args.p_replayed !== true || rechargeClaim !== args.p_claim || !key) return;
            const bucket = buckets.get(key);
            if (bucket && bucket.resetAt === until && bucket.resetAt > clock.now) {
                bucket.count = Math.max(bucket.count - 1, 0);
            }
        };
        refund(args.p_hour_key, held.hourUntil, held.hourRechargeClaim);
        refund(args.p_day_key, held.dayUntil, held.dayRechargeClaim);
        delivered.add(args.p_id);
        held.hourRechargeClaim = null;
        held.dayRechargeClaim = null;
        return true;
    };
    const rpc = (fn: string, args: ReserveArgs & DeliveryArgs) => {
        if (fn === 'record_admin_activity_alert_delivery') {
            if (faults.deliveryRecord) return Promise.resolve({ data: null, error: { message: 'statement timeout' } });
            return Promise.resolve({ data: recordDelivery(args), error: null });
        }
        if (fn === 'record_admin_activity_alert_refusal') {
            if (faults.refusalRecord) return Promise.resolve({ data: null, error: { message: 'statement timeout' } });
            const recorded = !leaseLost(args) && reserved.has(args.p_id);
            if (recorded) recordUnsent(args.p_id);
            return Promise.resolve({ data: recorded, error: null });
        }
        if (fn !== 'reserve_admin_activity_alert') throw new Error(`unexpected rpc ${fn}`);
        if (faults.outage) return Promise.resolve({ data: null, error: { message: 'statement timeout' } });
        const data = reserve(args);
        if (faults.lostResponse > 0) {
            faults.lostResponse -= 1;
            return Promise.reject(new Error('connection reset'));
        }
        return Promise.resolve({ data, error: null });
    };
    const counts = { get: (key: string): number => used(key) };
    return {
        counts,
        faults,
        alerts,
        delivered,
        recordUnsent,
        rpc: rpc as unknown as Parameters<typeof rpcRateLimiter>[0]['rpc'],
    };
};

const harness = (
    config: AdminAlertConfig | null,
    batches: AdminAlertRow[][],
    send: (to: string) => Promise<AdminAlertSendResult> = () => Promise.resolve({ outcome: 'sent', reason: 'ok' }),
) => {
    const sent: Sent[] = [];
    const settled: Settled[] = [];
    const errors: string[] = [];
    const logs: string[] = [];
    const clock = { now: Date.parse(START) };
    const { counts, faults, alerts, delivered, recordUnsent, rpc } = fakeLimiterRpc(clock);
    const writes: (['delivery', string, string, boolean] | ['settle', string])[] = [];
    const limiter = rpcRateLimiter({ rpc });
    type Window = { key: string; limit: number; windowMs: number };
    const limiterCalls: { rowId: string; hour: Window; day: Window }[] = [];
    const deps: AdminAlertDrainDeps = {
        config,
        mailBudget: { hour: mailLimit('adminActivityAlert', 'hour'), day: mailLimit('adminActivityAlert', 'day') },
        reserveBudget: (r, hour, day) => {
            limiterCalls.push({ rowId: r.id, hour, day });
            return limiter.reserveAdminAlert(r, hour, day);
        },
        claim: () => Promise.resolve(batches.shift() ?? []),
        recordRefusal: (r) => limiter.recordAdminAlertRefusal(r),
        recordDelivery: async (r, delivery) => {
            const recorded = await limiter.recordAdminAlertDelivery(r, delivery);
            writes.push(['delivery', r.id, r.claimToken, recorded]);
            return recorded;
        },
        settle: (r, delivery, retryAfterMs) => {
            writes.push(['settle', r.id]);
            settled.push({ rowId: r.id, delivery, retryAfterMs });
            return Promise.resolve(true);
        },
        sendEmail: (to, email, { idempotencyKey }) => {
            sent.push({ to, email, idempotencyKey });
            return send(to);
        },
        idempotencyKey: (outbox, rowId) => `${outbox}-${rowId}`,
        log: (line) => {
            logs.push(line);
        },
        logError: (code) => {
            errors.push(code);
        },
    };
    return {
        deps,
        sent,
        settled,
        errors,
        logs,
        counts,
        faults,
        alerts,
        delivered,
        writes,
        recordUnsent,
        limiterCalls,
        clock,
    };
};

Deno.test('flag ON with a recipient: a demo visit, an email sign-up and a guest upgrade each alert', () => {
    assert(shouldAlertEvent(signedOutDemo, ON), 'signed-out demo visit');
    assert(shouldAlertEvent(signedInDemo, ON), 'signed-in teacher demo visit');
    assert(shouldAlertEvent(signup, ON), 'email sign-up');
    assert(shouldAlertEvent(upgrade, ON), 'guest upgraded to registered');
});

Deno.test('a guest upgrade alerts only on a confirmed is_anonymous true-to-false transition', () => {
    const { previousIsAnonymous: _previous, ...noPrevious } = upgrade;
    const { isAnonymous: _current, ...noCurrent } = upgrade;
    assert(shouldAlertEvent(upgrade, ON), 'true to false');
    assert(!shouldAlertEvent({ ...upgrade, isAnonymous: true }, ON), 'still anonymous');
    assert(!shouldAlertEvent({ ...upgrade, isAnonymous: null }, ON), 'unknown current state');
    assert(!shouldAlertEvent(noCurrent, ON), 'omitted current state');
    assert(!shouldAlertEvent({ ...upgrade, previousIsAnonymous: false }, ON), 'was not a guest');
    assert(!shouldAlertEvent({ ...upgrade, previousIsAnonymous: null }, ON), 'unknown prior state');
    assert(!shouldAlertEvent(noPrevious, ON), 'omitted prior state');
    assert(!shouldAlertEvent({ ...upgrade, previousIsAnonymous: null, isAnonymous: null }, ON), 'both unknown');
    assert(shouldAlertEvent(signedOutDemo, ON), 'signed-out demo stays eligible');
});

Deno.test('flag OFF, a missing config or a blank recipient never alert', () => {
    for (const candidate of [signedOutDemo, signedInDemo, signup, upgrade]) {
        assert(!shouldAlertEvent(candidate, OFF), 'flag off');
        assert(!shouldAlertEvent(candidate, null), 'null config');
        assert(!shouldAlertEvent(candidate, { ...ON, recipientEmail: '   ' }), 'blank recipient');
        assert(!shouldAlertEvent(candidate, { ...ON, recipientEmail: null }), 'null recipient');
    }
});

Deno.test('students, anonymous guests and excluded users never alert', () => {
    assert(!shouldAlertEvent({ ...signup, userType: ' Student ' }, ON), 'student sign-up');
    assert(!shouldAlertEvent({ ...signup, isAnonymous: true }, ON), 'anonymous guest sign-up');
    assert(!shouldAlertEvent({ ...upgrade, previousIsAnonymous: false }, ON), 'upgrade that was not a guest');
    assert(!shouldAlertEvent({ ...upgrade, previousIsAnonymous: null }, ON), 'upgrade with unknown prior state');
    assert(!shouldAlertEvent({ ...signup, email: 'owner@example.test' }, ON), 'excluded email');
    assert(!shouldAlertEvent({ ...signup, userId: EXCLUDED_ID }, ON), 'excluded user id');
    assert(!shouldAlertEvent({ ...signedInDemo, email: ' OWNER@example.test' }, ON), 'demo by excluded email');
    assert(!shouldAlertEvent({ ...signedInDemo, userId: EXCLUDED_ID }, ON), 'demo by excluded id');
    assert(!shouldAlertEvent({ ...signedInDemo, userType: 'student' }, ON), 'demo by a student');
    assert(!shouldAlertEvent({ ...signedInDemo, isAnonymous: true }, ON), 'demo by an anonymous guest');
    assert(shouldAlertEvent({ ...signup, email: '' }, ON), 'blank exclusion entries never match an empty email');
});

Deno.test('drain with the flag ON sends exactly one email per row to the trimmed recipient', async () => {
    const { deps, sent, settled } = harness(ON, [[row('r1', 'demo_visit'), row('r2', 'new_teacher')]]);
    const summary = await drainAdminAlerts(deps);
    assertEquals(
        sent.map((s) => [s.to, s.email.subject, s.idempotencyKey]),
        [
            [RECIPIENT, 'Demo try', 'admin-alerts-r1'],
            [RECIPIENT, 'New teacher account', 'admin-alerts-r2'],
        ],
    );
    assertEquals(
        settled.map((s) => [s.rowId, s.delivery.outcome, s.retryAfterMs]),
        [
            ['r1', 'sent', 0],
            ['r2', 'sent', 0],
        ],
    );
    assertEquals(summary, { claimed: 2, sent: 2, suppressed: 0, dropped: 0, retried: 0 });
});

Deno.test('a sent alert records its delivery before it is settled', async () => {
    const h = harness(ON, [[row('a', 'demo_visit')]]);
    await drainAdminAlerts(h.deps);
    assertEquals(h.writes, [
        ['delivery', 'a', 'token-a', true],
        ['settle', 'a'],
    ]);
    assert(h.delivered.has('a'));
});

Deno.test('an already reserved alert records delivery only once the provider confirms it', async () => {
    const alert = row('a', 'demo_visit');
    const replies: AdminAlertSendResult[] = [
        { outcome: 'unknown', reason: 'timeout' },
        { outcome: 'sent', reason: 'ok' },
    ];
    const h = harness(ON, [[alert], [{ ...alert, claimToken: 'next' }]], () => Promise.resolve(replies.shift()!));
    await drainAdminAlerts(h.deps);
    assert(!h.delivered.has('a'));
    await drainAdminAlerts(h.deps);
    assertEquals(h.writes, [
        ['settle', 'a'],
        ['delivery', 'a', 'next', true],
        ['settle', 'a'],
    ]);
    assert(h.delivered.has('a'));
});

Deno.test('a lease taken over during the send prevents recording delivery without a write error', async () => {
    const h = harness(ON, [[row('a', 'demo_visit')]], () => {
        h.alerts.lookup = () => ({ status: 'pending', claimToken: 'replacement' });
        return Promise.resolve({ outcome: 'sent', reason: 'ok' });
    });
    h.deps.settle = () => Promise.resolve(false);
    await drainAdminAlerts(h.deps);
    assertEquals(h.writes, [['delivery', 'a', 'token-a', false]]);
    assert(!h.delivered.has('a'));
    assertEquals(h.errors, []);
    assert(h.logs.some((line) => line.includes('lease taken over before it was settled')));
});

Deno.test('a delivery it cannot record is logged, and the alert is still settled sent', async () => {
    const h = harness(ON, [[row('a', 'demo_visit')]]);
    h.faults.deliveryRecord = true;
    const summary = await drainAdminAlerts(h.deps);
    assertEquals(h.errors, ['admin_alerts_delivery_record_failed']);
    assertEquals(h.settled, [{ rowId: 'a', delivery: { outcome: 'sent' }, retryAfterMs: 0 }]);
    assertEquals(summary, { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assert(!h.delivered.has('a'));
});

Deno.test('drain with the flag OFF or no recipient sends nothing and drops queued rows', async () => {
    for (const config of [OFF, null, { ...ON, recipientEmail: '' }]) {
        const { deps, sent, settled } = harness(config, [[row('r1', 'demo_visit')]]);
        const summary = await drainAdminAlerts(deps);
        assertEquals(sent.length, 0);
        assertEquals(settled, [
            { rowId: 'r1', delivery: { outcome: 'dropped', reason: 'alerts_disabled' }, retryAfterMs: 0 },
        ]);
        assertEquals(summary, { claimed: 1, sent: 0, suppressed: 0, dropped: 1, retried: 0 });
    }
});

Deno.test('drain retries rejected, unknown and thrown sends with backoff', async () => {
    const results: (() => Promise<AdminAlertSendResult>)[] = [
        () => Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: 5_000 }),
        () => Promise.resolve({ outcome: 'rejected', reason: 'http_500' }),
        () => Promise.resolve({ outcome: 'unknown', reason: 'timeout' }),
        () => Promise.reject(new Error('network down')),
    ];
    const { deps, settled } = harness(
        ON,
        [[row('a', 'demo_visit', 1), row('b', 'demo_visit', 3), row('c', 'demo_visit', 2), row('d', 'demo_visit', 1)]],
        () => results.shift()!(),
    );
    const summary = await drainAdminAlerts(deps);
    assertEquals(
        settled.map((s) => [s.rowId, s.delivery, s.retryAfterMs]),
        [
            ['a', { outcome: 'retry', reason: 'http_429', afterMs: 60_000, refused: true }, 60_000],
            ['b', { outcome: 'retry', reason: 'http_500', afterMs: 240_000, refused: true }, 240_000],
            ['c', { outcome: 'retry', reason: 'timeout', uncertain: true }, 120_000],
            ['d', { outcome: 'retry', reason: 'network down', uncertain: true }, 60_000],
        ],
    );
    assertEquals(summary.retried, 4);
});

Deno.test('drain settles a row it cannot render as a retry and carries on with the batch', async () => {
    const bad = { ...row('bad', 'demo_visit'), occurredAt: 'not a date' };
    const { deps, sent, settled } = harness(ON, [[bad, row('ok', 'new_teacher')]]);
    await drainAdminAlerts(deps);
    assertEquals(
        sent.map((s) => s.idempotencyKey),
        ['admin-alerts-ok'],
    );
    assertEquals(
        settled.map((s) => [s.rowId, s.delivery.outcome]),
        [
            ['bad', 'retry'],
            ['ok', 'sent'],
        ],
    );
});

Deno.test('drain claims again only after a full batch, and survives claim and settle failures', async () => {
    const full = Array.from({ length: ADMIN_ALERTS_BATCH }, (_, i) => row(`f${i}`, 'demo_visit'));
    const { deps, sent } = harness({ ...ON, hourlyCap: 50 }, [full, [row('last', 'demo_visit')]]);
    deps.mailBudget = { hour: { limit: 50, windowMs: 3_600_000 }, day: { limit: 100, windowMs: 86_400_000 } };
    const summary = await drainAdminAlerts(deps);
    assertEquals(sent.length, ADMIN_ALERTS_BATCH + 1);
    assertEquals(summary.claimed, ADMIN_ALERTS_BATCH + 1);

    const failing = harness(ON, []);
    failing.deps.claim = () => Promise.reject(new Error('db down'));
    assertEquals(await drainAdminAlerts(failing.deps), { claimed: 0, sent: 0, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(failing.errors, ['admin_alerts_claim_failed']);

    const settleFails = harness(ON, [[row('r1', 'demo_visit')]]);
    settleFails.deps.settle = () => Promise.reject(new Error('db down'));
    assertEquals((await drainAdminAlerts(settleFails.deps)).sent, 1);
    assertEquals(settleFails.errors, ['admin_alerts_settle_failed']);
});

Deno.test('ET formatting: fixed EST and EDT instants', () => {
    assertEquals(formatEasternTime('2026-01-15T18:05:09Z'), 'Jan 15, 2026, 1:05:09 PM ET');
    assertEquals(formatEasternTime('2026-07-15T18:05:09Z'), 'Jul 15, 2026, 2:05:09 PM ET');
    assertEquals(formatEasternTime('2026-07-15T04:00:00Z'), 'Jul 15, 2026, 12:00:00 AM ET');
});

Deno.test('rendered email is exactly the event type and the ET time, nothing else', () => {
    assertEquals(renderAdminAlertEmail('demo_visit', '2026-01-15T18:05:09Z'), {
        subject: 'Demo try',
        text: 'Demo try\nTime: Jan 15, 2026, 1:05:09 PM ET',
    });
    assertEquals(renderAdminAlertEmail('demo_visit', '2026-07-15T18:05:09Z'), {
        subject: 'Demo try',
        text: 'Demo try\nTime: Jul 15, 2026, 2:05:09 PM ET',
    });
    assertEquals(renderAdminAlertEmail('new_teacher', '2026-01-15T18:05:09Z'), {
        subject: 'New teacher account',
        text: 'New teacher account\nTime: Jan 15, 2026, 1:05:09 PM ET',
    });
    assertEquals(renderAdminAlertEmail('new_teacher', '2026-07-15T18:05:09Z'), {
        subject: 'New teacher account',
        text: 'New teacher account\nTime: Jul 15, 2026, 2:05:09 PM ET',
    });
});

Deno.test('drained email carries no email, name, user id, IP or UTM data', async () => {
    const { deps, sent } = harness(ON, [[row(TEACHER_ID, 'new_teacher')]]);
    await drainAdminAlerts(deps);
    const email = sent[0]!.email;
    assertEquals(Object.keys(email).sort(), ['subject', 'text']);
    for (const field of [email.subject, email.text]) {
        assert(!/[^\x20-\x7e\n]/.test(field), `non-ASCII in ${JSON.stringify(field)}`);
        assert(!field.includes('@'), 'email address');
        assert(!field.includes(TEACHER_ID), 'user or row id');
        assert(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(field), 'IP address');
        assert(!/utm|teacher@|name/i.test(field), 'UTM or name');
    }
});

Deno.test('an invalid timestamp throws RangeError', () => {
    for (const bad of ['', 'not a date', '2026-13-45T99:00:00Z']) {
        let thrown: unknown;
        try {
            formatEasternTime(bad);
        } catch (err) {
            thrown = err;
        }
        assert(thrown instanceof RangeError, `expected RangeError for ${JSON.stringify(bad)}`);
    }
});

const burst = (n: number): AdminAlertRow[] => Array.from({ length: n }, (_, i) => row(`b${i}`, 'demo_visit'));
const window = (limit: number, windowMs: number): MailWindow => ({ limit, windowMs });

Deno.test(
    'a burst sends at most the configured hourly cap and suppresses the rest with one structured log',
    async () => {
        const { deps, sent, settled, logs } = harness({ ...ON, hourlyCap: 3 }, [burst(10)]);
        const summary = await drainAdminAlerts(deps);
        assertEquals(sent.length, 3);
        assertEquals(summary, { claimed: 10, sent: 3, suppressed: 7, dropped: 0, retried: 0 });
        assertEquals(
            settled.slice(3).map((s) => [s.delivery, s.retryAfterMs]),
            Array(7).fill([{ outcome: 'suppressed', reason: 'hourly_cap_exceeded' }, 0]),
        );
        assertEquals(logs, [
            JSON.stringify({ event: 'admin_alerts_suppressed', suppressed: 7, sent: 3, effectiveHourlyCap: 3 }),
        ]);
        assert(!logs[0]!.includes('@') && !logs[0]!.includes('b0'), 'suppression log carries no PII or row ids');
    },
);

Deno.test('a burst never sends past the adminActivityAlert mail budget, whatever the configured cap', async () => {
    const { deps, sent, limiterCalls } = harness({ ...ON, hourlyCap: 100 }, [burst(10)]);
    await drainAdminAlerts(deps);
    assertEquals(sent.length, mailLimit('adminActivityAlert', 'hour').limit);
    assertEquals(sent.length, 6);
    assertEquals(limiterCalls[0], {
        rowId: 'b0',
        hour: { key: ADMIN_ALERT_BUDGET_KEYS.hour, limit: 6, windowMs: 3_600_000 },
        day: { key: ADMIN_ALERT_BUDGET_KEYS.day, limit: 30, windowMs: 86_400_000 },
    });
});

Deno.test('a smaller MAIL_BUDGET_PER_HOUR narrows the alert share and leaves AUTH_MAIL_RESERVE whole', async () => {
    const env = (name: string) => (name === 'MAIL_BUDGET_PER_HOUR' ? '50' : undefined);
    const { deps, sent } = harness({ ...ON, hourlyCap: 20 }, [burst(5)]);
    deps.mailBudget = {
        hour: mailLimit('adminActivityAlert', 'hour', env),
        day: mailLimit('adminActivityAlert', 'day', env),
    };
    const summary = await drainAdminAlerts(deps);
    assertEquals(deps.mailBudget.hour.limit, 1);
    assertEquals(sent.length, 1);
    assertEquals(summary.suppressed, 4);
});

Deno.test('a zero cap suppresses everything and charges nothing', async () => {
    for (const [config, budget] of [
        [{ ...ON, hourlyCap: 0 }, null],
        [ON, { hour: window(0, 3_600_000), day: window(30, 86_400_000) }],
        [ON, { hour: window(6, 3_600_000), day: window(0, 86_400_000) }],
    ] as const) {
        const { deps, sent, settled, counts } = harness(config, [burst(2)]);
        if (budget) deps.mailBudget = budget;
        await drainAdminAlerts(deps);
        assertEquals(sent.length, 0);
        assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 0);
        assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 0);
        assertEquals(
            settled.map((s) => s.delivery.outcome),
            ['suppressed', 'suppressed'],
        );
    }
});

Deno.test('a spent daily budget suppresses without taking an hourly charge', async () => {
    const { deps, sent, settled, counts } = harness(ON, [burst(3)]);
    deps.mailBudget = { hour: window(6, 3_600_000), day: window(2, 86_400_000) };
    await drainAdminAlerts(deps);
    assertEquals(sent.length, 2);
    assertEquals(settled[2]!.delivery, { outcome: 'suppressed', reason: 'daily_budget_exceeded' });
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 2);
});

Deno.test('a row takes one hour and one day charge however many attempts it needs', async () => {
    const outcomes: (() => Promise<AdminAlertSendResult>)[] = [
        () => Promise.resolve({ outcome: 'rejected', reason: 'http_422' }),
        () => Promise.resolve({ outcome: 'unknown', reason: 'timeout' }),
        () => Promise.reject(new Error('network down')),
        () => Promise.resolve({ outcome: 'sent', reason: 'ok' }),
    ];
    const { deps, counts, settled } = harness(
        ON,
        outcomes.map((_, i) => [row('r1', 'demo_visit', i + 1)]),
        () => outcomes.shift()!(),
    );
    for (let i = 0; i < 4; i += 1) await drainAdminAlerts(deps);
    assertEquals(
        settled.map((s) => s.delivery.outcome),
        ['retry', 'retry', 'retry', 'sent'],
    );
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

Deno.test('re-processing a settled row sends nothing', async () => {
    const settledRows = (['sent', 'suppressed', 'dropped'] as const).map((status) => ({
        ...row(`s-${status}`, 'demo_visit'),
        status,
    }));
    const { deps, sent, settled, limiterCalls } = harness(ON, [settledRows]);
    const summary = await drainAdminAlerts(deps);
    assertEquals(sent.length, 0);
    assertEquals(settled.length, 0);
    assertEquals(limiterCalls.length, 0);
    assertEquals(summary, { claimed: 3, sent: 0, suppressed: 0, dropped: 0, retried: 0 });
});

Deno.test('draining a stateful outbox twice sends each row once', async () => {
    const outbox = new Map(burst(8).map((r) => [r.id, { ...r, status: 'pending' as const }]));
    const { deps, sent } = harness({ ...ON, hourlyCap: 3 }, []);
    deps.claim = () => Promise.resolve([...outbox.values()].map((r) => ({ ...r })));
    deps.settle = (r, delivery) => {
        if (delivery.outcome !== 'retry') outbox.set(r.id, { ...r, status: delivery.outcome } as never);
        return Promise.resolve(true);
    };
    const first = await drainAdminAlerts(deps);
    const second = await drainAdminAlerts(deps);
    assertEquals(first, { claimed: 8, sent: 3, suppressed: 5, dropped: 0, retried: 0 });
    assertEquals(second, { claimed: 8, sent: 0, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(sent.length, 3);
});

Deno.test('a limiter outage settles the row as a retry instead of suppressing it', async () => {
    const batches = [[row('r1', 'demo_visit')]];
    const { deps, sent, settled, logs, counts, faults } = harness(ON, batches);
    faults.outage = true;
    assertEquals(await drainAdminAlerts(deps), { claimed: 1, sent: 0, suppressed: 0, dropped: 0, retried: 1 });
    assertEquals(sent.length, 0);
    assertEquals(settled, [
        { rowId: 'r1', delivery: { outcome: 'retry', reason: 'rate_limit_unavailable' }, retryAfterMs: 60_000 },
    ]);
    assert(!logs.some((line) => line.includes('admin_alerts_suppressed')), 'suppression logged during an outage');
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 0);

    faults.outage = false;
    batches.push([row('r1', 'demo_visit', 2)]);
    assertEquals((await drainAdminAlerts(deps)).sent, 1);
    assertEquals(settled[1]!.delivery, { outcome: 'sent' });
});

Deno.test('re-claiming a row delivered before its settle failed counts it sent, and the cap still holds', async () => {
    const outbox = new Map<string, AdminAlertRow>([['r1', { ...row('r1', 'demo_visit', 0), status: 'pending' }]]);
    const { deps, sent, errors, logs, counts } = harness({ ...ON, hourlyCap: 1 }, []);
    const settled: Settled[] = [];
    let settleFailures = 1;
    deps.claim = () =>
        Promise.resolve(
            [...outbox.values()]
                .filter((r) => r.status === 'pending')
                .map((r) => {
                    outbox.set(r.id, { ...r, attempts: r.attempts + 1 });
                    return { ...r, attempts: r.attempts + 1 };
                }),
        );
    deps.settle = (r, delivery, retryAfterMs) => {
        settled.push({ rowId: r.id, delivery, retryAfterMs });
        if (settleFailures-- > 0) return Promise.reject(new Error('connection reset'));
        if (delivery.outcome !== 'retry') outbox.set(r.id, { ...r, status: delivery.outcome });
        return Promise.resolve(true);
    };

    assertEquals(await drainAdminAlerts(deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(errors, ['admin_alerts_settle_failed']);
    assertEquals(outbox.get('r1')!.status, 'pending');

    assertEquals(await drainAdminAlerts(deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(settled[1], { rowId: 'r1', delivery: { outcome: 'sent' }, retryAfterMs: 0 });
    assertEquals(outbox.get('r1')!.status, 'sent');
    assertEquals(
        sent.map((s) => s.idempotencyKey),
        ['admin-alerts-r1', 'admin-alerts-r1'],
    );
    assert(!logs.some((line) => line.includes('admin_alerts_suppressed')), 'recovery logged as suppressed');
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);

    outbox.set('r2', { ...row('r2', 'demo_visit', 0), status: 'pending' });
    assertEquals(await drainAdminAlerts(deps), { claimed: 1, sent: 0, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(settled[2]!.delivery, { outcome: 'suppressed', reason: 'hourly_cap_exceeded' });
    assertEquals(sent.length, 2);
});

/** admin_activity_alerts as claim_admin_activity_alerts and settle_admin_activity_alert run it, on the harness clock. */
const statefulOutbox = (h: ReturnType<typeof harness>) => {
    type Stored = AdminAlertRow & { status: AdminAlertStatus; claimedUntil: number; dueAt: number };
    const rows = new Map<string, Stored>();
    const settled: Settled[] = [];
    const failSettles = new Set<string>();
    const add = (id: string) =>
        rows.set(id, {
            ...row(id, 'demo_visit', 0),
            status: 'pending',
            claimedUntil: 0,
            dueAt: h.clock.now,
        });
    h.alerts.lookup = (id) => rows.get(id);
    h.deps.claim = () => {
        const due = [...rows.values()].filter(
            (r) => r.status === 'pending' && r.dueAt <= h.clock.now && r.claimedUntil <= h.clock.now,
        );
        return Promise.resolve(
            due.map((r) => {
                const claimed = {
                    ...r,
                    attempts: r.attempts + 1,
                    claimToken: crypto.randomUUID(),
                    claimedUntil: h.clock.now + 2 * 60_000,
                };
                rows.set(r.id, claimed);
                const { claimedUntil: _lease, dueAt: _due, ...returned } = claimed;
                return returned;
            }),
        );
    };
    h.deps.settle = (r, delivery, retryAfterMs) => {
        settled.push({ rowId: r.id, delivery, retryAfterMs });
        if (failSettles.delete(r.id)) return Promise.reject(new Error('connection reset'));
        const stored = rows.get(r.id)!;
        if (stored.claimToken !== r.claimToken || stored.status !== 'pending') return Promise.resolve(false);
        if (delivery.outcome === 'retry' && delivery.refused) h.recordUnsent(r.id);
        rows.set(
            r.id,
            delivery.outcome === 'retry'
                ? {
                      ...stored,
                      claimedUntil: 0,
                      dueAt: h.clock.now + (retryAfterMs || 60_000),
                  }
                : { ...stored, claimedUntil: 0, status: delivery.outcome },
        );
        return Promise.resolve(true);
    };
    return { rows, settled, failSettles, add };
};

Deno.test('a reservation whose response is lost keeps its charges, and the row is not charged again', async () => {
    const h = harness(ON, []);
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    h.faults.lostResponse = 1;
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    assertEquals(h.sent.length, 0);

    h.clock.now += 60_000;
    outbox.add('b');
    await drainAdminAlerts(h.deps);
    h.clock.now += 5 * 60_000;
    await drainAdminAlerts(h.deps);

    assertEquals(
        h.sent.map((s) => s.idempotencyKey),
        ['admin-alerts-a'],
    );
    assertEquals(outbox.rows.get('a')!.status, 'sent');
    assertEquals(outbox.rows.get('b')!.status, 'suppressed');
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

Deno.test('a row delivered a day after its reservation still recovers as sent after a settle failure', async () => {
    const day = 86_400_000;
    let rejectFirst = true;
    const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
        if (!rejectFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
        rejectFirst = false;
        return Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: day - 60_000 });
    });
    const outbox = statefulOutbox(h);
    const start = h.clock.now;
    outbox.add('a');

    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

    h.clock.now = start + day - 60_000;
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(h.errors, ['admin_alerts_settle_failed']);

    h.clock.now = start + day + 60_000;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(outbox.settled.at(-1)!.delivery, { outcome: 'sent' });
    assertEquals(outbox.rows.get('a')!.status, 'sent');
    assert(!h.logs.some((line) => line.includes('admin_alerts_suppressed')), 'recovery logged as suppressed');
    assertEquals(h.limiterCalls.length, 3);
});

/** Holds the next reservation call until `release` is called, as a worker stalled before the RPC. */
const stallNextReservation = (h: ReturnType<typeof harness>) => {
    const reserve = h.deps.reserveBudget;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    let stalled = false;
    h.deps.reserveBudget = async (r, hour, day) => {
        if (!stalled) {
            stalled = true;
            await held;
        }
        return reserve(r, hour, day);
    };
    return () => release();
};

Deno.test('a worker whose lease was reclaimed cannot send past the caps', async () => {
    const h = harness(ON, []);
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('b');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

    h.clock.now += 60_000;
    outbox.add('a');
    const release = stallNextReservation(h);
    const stale = drainAdminAlerts(h.deps);
    await Promise.resolve();

    h.clock.now += 2 * 60_000;
    const replacement = await drainAdminAlerts(h.deps);
    release();
    const staleSummary = await stale;

    assertEquals(
        h.sent.map((s) => s.idempotencyKey),
        ['admin-alerts-b'],
    );
    assertEquals(replacement, { claimed: 1, sent: 0, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(staleSummary, { claimed: 1, sent: 0, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(outbox.rows.get('a')!.status, 'suppressed');
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

Deno.test('overlapping workers on one row take its charges once', async () => {
    const h = harness(ON, []);
    h.deps.mailBudget = { hour: window(2, 3_600_000), day: window(2, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    h.faults.lostResponse = 1;
    const release = stallNextReservation(h);
    const stale = drainAdminAlerts(h.deps);
    await Promise.resolve();
    release();
    assertEquals((await stale).retried, 1);
    outbox.rows.set('a', { ...outbox.rows.get('a')!, dueAt: h.clock.now });

    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

for (const replay of [
    { outcome: 'unknown', reason: 'timeout' },
    { outcome: 'rejected', reason: 'http_429', retryAfterMs: 60_000 },
] as const) {
    Deno.test(
        `a delivered row whose recovery send is ${replay.outcome} still recovers as sent with the caps full`,
        async () => {
            const replies: AdminAlertSendResult[] = [{ outcome: 'sent', reason: 'ok' }, replay];
            const h = harness({ ...ON, hourlyCap: 1 }, [], () =>
                Promise.resolve(replies.shift() ?? { outcome: 'sent', reason: 'ok' }),
            );
            h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
            const outbox = statefulOutbox(h);
            outbox.add('a');
            outbox.failSettles.add('a');
            assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

            h.clock.now += 2 * 60_000;
            assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
            assertEquals(outbox.rows.get('a')!.status, 'pending');

            h.clock.now += 2 * 60_000;
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 1,
                sent: 1,
                suppressed: 0,
                dropped: 0,
                retried: 0,
            });
            assertEquals(outbox.rows.get('a')!.status, 'sent');
            assert(!h.logs.some((line) => line.includes('admin_alerts_suppressed')), 'recovery logged as suppressed');
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
        },
    );
}

Deno.test('a limiter outage while recovering a delivered row keeps it recoverable as sent', async () => {
    const h = harness({ ...ON, hourlyCap: 1 }, []);
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(outbox.rows.get('a')!.status, 'pending');

    h.clock.now += 2 * 60_000;
    h.faults.outage = true;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 0, suppressed: 0, dropped: 0, retried: 1 });
    h.faults.outage = false;

    h.clock.now += 2 * 60_000;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(outbox.rows.get('a')!.status, 'sent');
    assertEquals(outbox.settled.at(-1)!.delivery, { outcome: 'sent' });
    assert(!h.logs.some((line) => line.includes('admin_alerts_suppressed')), 'recovery logged as suppressed');
    assertEquals(
        h.sent.map((s) => s.idempotencyKey),
        ['admin-alerts-a', 'admin-alerts-a'],
    );
});

for (const span of [
    { name: 'hour', hour: window(1, 3_600_000), day: window(10, 86_400_000), waitMs: 3_600_001 },
    { name: 'day', hour: window(1, 3_600_000), day: window(1, 86_400_000), waitMs: 86_400_001 },
]) {
    Deno.test(`a refused alert first delivered in a later ${span.name} counts against that ${span.name}`, async () => {
        let refuseFirst = true;
        const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
            if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
            refuseFirst = false;
            return Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: span.waitMs - 1 });
        });
        h.deps.mailBudget = { hour: span.hour, day: span.day };
        const outbox = statefulOutbox(h);
        outbox.add('a');
        assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

        h.clock.now += span.waitMs;
        outbox.add('b');
        assertEquals(await drainAdminAlerts(h.deps), { claimed: 2, sent: 1, suppressed: 1, dropped: 0, retried: 0 });

        assertEquals(
            h.sent.map((s) => s.idempotencyKey),
            ['admin-alerts-a', 'admin-alerts-a'],
        );
        assertEquals(outbox.rows.get('a')!.status, 'sent');
        assertEquals(outbox.rows.get('b')!.status, 'suppressed');
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
    });
}

Deno.test('a refused alert retried in the window it was charged in is not charged again', async () => {
    let refuseFirst = true;
    const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
        if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
        refuseFirst = false;
        return Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: 60_000 });
    });
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

    h.clock.now += 60_000;
    outbox.add('b');
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 2, sent: 1, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(outbox.rows.get('a')!.status, 'sent');
    assertEquals(outbox.rows.get('b')!.status, 'suppressed');
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

Deno.test('a refused alert past its hour but within its day takes only a new hour charge', async () => {
    let refuseFirst = true;
    const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
        if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
        refuseFirst = false;
        return Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: 3_600_000 });
    });
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

    h.clock.now += 3_600_001;
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

for (const span of [
    { name: 'hour', hour: window(1, 3_600_000), day: window(10, 86_400_000), waitMs: 3_600_001 },
    { name: 'day', hour: window(1, 3_600_000), day: window(1, 86_400_000), waitMs: 86_400_001 },
]) {
    Deno.test(
        `a refused alert counts against a later ${span.name} even when the limiter is down until its retry settles`,
        async () => {
            let refuseFirst = true;
            const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
                if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
                refuseFirst = false;
                h.faults.outage = true;
                return Promise.resolve({ outcome: 'rejected', reason: 'http_429', retryAfterMs: 3_600_000 });
            });
            h.deps.mailBudget = { hour: span.hour, day: span.day };
            const outbox = statefulOutbox(h);
            outbox.add('a');
            assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
            h.faults.outage = false;

            h.clock.now += span.waitMs;
            outbox.add('b');
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 2,
                sent: 1,
                suppressed: 1,
                dropped: 0,
                retried: 0,
            });
            assertEquals(outbox.rows.get('a')!.status, 'sent');
            assertEquals(outbox.rows.get('b')!.status, 'suppressed');
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
        },
    );
}

for (const span of [
    { name: 'hour', hour: window(1, 3_600_000), day: window(10, 86_400_000), waitMs: 3_600_001 },
    { name: 'day', hour: window(1, 3_600_000), day: window(1, 86_400_000), waitMs: 86_400_001 },
]) {
    Deno.test(
        `a refused alert whose retry settle never commits still counts against a later ${span.name}`,
        async () => {
            let refuseFirst = true;
            const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
                if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
                refuseFirst = false;
                return Promise.resolve({ outcome: 'rejected', reason: 'http_429' });
            });
            h.deps.mailBudget = { hour: span.hour, day: span.day };
            const outbox = statefulOutbox(h);
            outbox.add('a');
            outbox.failSettles.add('a');
            assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
            assertEquals(h.errors, ['admin_alerts_settle_failed']);

            h.clock.now += span.waitMs;
            outbox.add('b');
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 2,
                sent: 1,
                suppressed: 1,
                dropped: 0,
                retried: 0,
            });
            assertEquals(outbox.rows.get('a')!.status, 'sent');
            assertEquals(outbox.rows.get('b')!.status, 'suppressed');
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
        },
    );
}

Deno.test('a refused alert whose retry settle never commits cannot push a new hour past its cap', async () => {
    const h = harness({ ...ON, hourlyCap: 2 }, [], () => {
        const refuse = h.sent.length === 2;
        return Promise.resolve(
            refuse ? { outcome: 'rejected', reason: 'http_429' } : { outcome: 'sent', reason: 'ok' },
        );
    });
    h.deps.mailBudget = { hour: window(2, 3_600_000), day: window(10, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('w');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

    h.clock.now += 3_600_000 - 60_000;
    outbox.add('a');
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

    h.clock.now += 2 * 60_000 + 1;
    outbox.add('b');
    outbox.add('c');
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 3, sent: 2, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
});

// The provider dedupes by idempotency key, so the reclaimed attempt replays A rather than mailing it again.
for (const order of ['reclaimed after the new hour fills', 'reclaimed before the new hour fills']) {
    Deno.test(
        `a delivered alert whose sent settle never commits is ${order}: sent, uncharged, never capped`,
        async () => {
            const h = harness({ ...ON, hourlyCap: 2 }, []);
            h.deps.mailBudget = { hour: window(2, 3_600_000), day: window(10, 86_400_000) };
            const outbox = statefulOutbox(h);
            outbox.add('w');
            assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

            h.clock.now += 59 * 60_000;
            outbox.add('a');
            outbox.failSettles.add('a');
            assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

            h.clock.now += 60_000 + 1_000;
            if (order === 'reclaimed after the new hour fills') {
                outbox.add('b');
                outbox.add('c');
                assertEquals((await drainAdminAlerts(h.deps)).sent, 2);
                h.clock.now += 60_000;
                assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
            } else {
                h.clock.now += 60_000;
                assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
                outbox.add('b');
                outbox.add('c');
                assertEquals((await drainAdminAlerts(h.deps)).sent, 2);
            }
            assertEquals(
                ['w', 'a', 'b', 'c'].map((id) => outbox.rows.get(id)!.status),
                ['sent', 'sent', 'sent', 'sent'],
            );
            assertEquals(new Set(h.sent.map((s) => s.idempotencyKey)).size, 4);
            assertEquals(h.sent.length, 5);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
            assert(!h.logs.some((line) => line.includes('admin_alerts_suppressed')), 'nothing was suppressed');
        },
    );
}

Deno.test('a refusal it cannot record is logged, and the retry settle still records it', async () => {
    let refuseFirst = true;
    const h = harness({ ...ON, hourlyCap: 1 }, [], () => {
        if (!refuseFirst) return Promise.resolve({ outcome: 'sent', reason: 'ok' });
        refuseFirst = false;
        return Promise.resolve({ outcome: 'rejected', reason: 'http_429' });
    });
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(10, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    h.faults.refusalRecord = true;
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    assertEquals(h.errors, ['admin_alerts_refusal_record_failed']);
    h.faults.refusalRecord = false;

    h.clock.now += 3_600_001;
    outbox.add('b');
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 2, sent: 1, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
});

// Resend answers a replayed idempotency key as an ordinary send.
const replayed: AdminAlertSendResult = { outcome: 'sent', reason: 'sent' };

const refusedThroughDoubleWriteOutage = async (replies: AdminAlertSendResult[], waitMs: number) => {
    const h = harness({ ...ON, hourlyCap: 1 }, [], () => Promise.resolve(replies.shift() ?? replayed));
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(10, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    outbox.failSettles.add('a');
    h.faults.refusalRecord = true;
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    assertEquals(h.errors, ['admin_alerts_refusal_record_failed', 'admin_alerts_settle_failed']);
    h.faults.refusalRecord = false;
    h.clock.now += waitMs;
    return { h, outbox };
};

for (const waitMs of [3_600_001, 86_400_001]) {
    Deno.test(
        `a refused alert whose refusal record and retry settle both fail counts its first delivery ${waitMs} ms later`,
        async () => {
            const { h, outbox } = await refusedThroughDoubleWriteOutage(
                [{ outcome: 'rejected', reason: 'http_429' }, { outcome: 'unknown', reason: 'timeout' }, replayed],
                waitMs,
            );
            assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

            h.clock.now += 120_001;
            assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
            outbox.add('b');
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 1,
                sent: 0,
                suppressed: 1,
                dropped: 0,
                retried: 0,
            });

            assertEquals(outbox.rows.get('a')!.status, 'sent');
            assertEquals(outbox.rows.get('b')!.status, 'suppressed');
            assertEquals(outbox.settled.at(-1)!.delivery, { outcome: 'suppressed', reason: 'hourly_cap_exceeded' });
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
            assertEquals(
                h.sent.map((s) => s.idempotencyKey),
                ['admin-alerts-a', 'admin-alerts-a', 'admin-alerts-a'],
            );
        },
    );
}

Deno.test('an unconfirmed alert retried again in the hour it was recharged in keeps that charge', async () => {
    const { h, outbox } = await refusedThroughDoubleWriteOutage(
        [
            { outcome: 'rejected', reason: 'http_429' },
            { outcome: 'unknown', reason: 'timeout' },
            { outcome: 'unknown', reason: 'timeout' },
            replayed,
        ],
        3_600_001,
    );
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);

    h.clock.now += 120_001;
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);

    h.clock.now += 240_001;
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);

    outbox.add('b');
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 0, suppressed: 1, dropped: 0, retried: 0 });
    assertEquals(outbox.rows.get('b')!.status, 'suppressed');
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.sent.length, 4);
});

const replayDuringFreshDrain = async (
    reclaimReply: AdminAlertSendResult,
    opts: {
        budget?: { hour: MailWindow; day: MailWindow };
        beforeAOffsetMs?: number;
        failReclaimSettle?: boolean;
    } = {},
) => {
    let nestedDrained = false;
    const h = harness({ ...ON, hourlyCap: opts.budget?.hour.limit ?? 2 }, [], async () => {
        if (h.sent.length === 3 && h.sent[2]!.idempotencyKey === 'admin-alerts-a') {
            outbox.add('b');
            outbox.add('c');
            nestedDrained = true;
            await drainAdminAlerts(h.deps);
            return reclaimReply;
        }
        return { outcome: 'sent', reason: 'ok' };
    });
    h.deps.mailBudget = opts.budget ?? { hour: window(2, 3_600_000), day: window(10, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('w');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

    h.clock.now += opts.beforeAOffsetMs ?? 59 * 60_000;
    outbox.add('a');
    h.faults.deliveryRecord = true;
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

    h.faults.deliveryRecord = false;
    h.clock.now += 121_000;
    if (opts.failReclaimSettle) outbox.failSettles.add('a');
    await drainAdminAlerts(h.deps);
    assert(nestedDrained, 'nested drain ran inside reclaim');
    return { h, outbox };
};

Deno.test('a replayed delivered alert whose delivery record and settle both fail displaces no fresh one', async () => {
    const { h, outbox } = await replayDuringFreshDrain({ outcome: 'sent', reason: 'ok', replayed: true });
    assertEquals(
        outbox.settled.find((s) => s.rowId === 'c'),
        {
            rowId: 'c',
            delivery: { outcome: 'retry', reason: 'hourly_cap_pending', afterMs: 60_000 },
            retryAfterMs: 60_000,
        },
    );
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);

    h.clock.now += 60_000;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(
        ['w', 'a', 'b', 'c'].map((id) => outbox.rows.get(id)!.status),
        ['sent', 'sent', 'sent', 'sent'],
    );
    assert(
        !outbox.settled.some((s) => s.delivery.outcome === 'suppressed' && s.delivery.reason === 'hourly_cap_exceeded'),
        'neither fresh alert was suppressed',
    );
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
});

Deno.test('a daily budget held only by a live unconfirmed recharge defers until the replay refunds it', async () => {
    const { h, outbox } = await replayDuringFreshDrain(
        { outcome: 'sent', reason: 'ok', replayed: true },
        {
            budget: { hour: window(10, 3_600_000), day: window(2, 86_400_000) },
            beforeAOffsetMs: 24 * 60 * 60_000 - 60_000,
        },
    );
    assertEquals(
        outbox.settled.find((s) => s.rowId === 'c'),
        {
            rowId: 'c',
            delivery: { outcome: 'retry', reason: 'daily_budget_pending', afterMs: 60_000 },
            retryAfterMs: 60_000,
        },
    );
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);

    h.clock.now += 60_000;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 1, suppressed: 0, dropped: 0, retried: 0 });
    assertEquals(
        ['w', 'a', 'b', 'c'].map((id) => outbox.rows.get(id)!.status),
        ['sent', 'sent', 'sent', 'sent'],
    );
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 2);
});

for (const leaseEnd of ['retry settle', 'lease expiry'] as const) {
    Deno.test(`a deferred alert is suppressed once the recharged lease ends unconfirmed (${leaseEnd})`, async () => {
        const { h, outbox } = await replayDuringFreshDrain(
            { outcome: 'unknown', reason: 'timeout' },
            { failReclaimSettle: leaseEnd === 'lease expiry' },
        );
        assertEquals(
            outbox.settled.find((s) => s.rowId === 'c'),
            {
                rowId: 'c',
                delivery: { outcome: 'retry', reason: 'hourly_cap_pending', afterMs: 60_000 },
                retryAfterMs: 60_000,
            },
        );
        assertEquals(outbox.rows.get('c')!.status, 'pending');
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);

        if (leaseEnd === 'retry settle') {
            h.clock.now += 60_000;
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 1,
                sent: 0,
                suppressed: 1,
                dropped: 0,
                retried: 0,
            });
        } else {
            h.clock.now += 60_000;
            const release = stallNextReservation(h);
            const pendingC = drainAdminAlerts(h.deps);
            await Promise.resolve();
            h.clock.now += 60_001;
            release();
            assertEquals(await pendingC, { claimed: 1, sent: 0, suppressed: 1, dropped: 0, retried: 0 });
            assertEquals(outbox.rows.get('a')!.attempts, 2);
        }
        assertEquals(outbox.rows.get('c')!.status, 'suppressed');
        assertEquals(outbox.settled.at(-1)!.delivery, { outcome: 'suppressed', reason: 'hourly_cap_exceeded' });
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
        assert(!h.sent.some((s) => s.idempotencyKey === 'admin-alerts-c'), 'deferred alert was never sent');
    });
}

for (const waitMs of [3_600_001, 86_400_001]) {
    Deno.test(
        `a refused alert replayed under a later lease keeps its recharge and suppresses fresh alerts ${waitMs} ms later`,
        async () => {
            const { h, outbox } = await refusedThroughDoubleWriteOutage(
                [
                    { outcome: 'rejected', reason: 'http_429' },
                    { outcome: 'unknown', reason: 'timeout' },
                    { outcome: 'sent', reason: 'sent', replayed: true },
                ],
                waitMs,
            );
            assertEquals((await drainAdminAlerts(h.deps)).retried, 1);

            h.clock.now += 120_001;
            const sendEmail = h.deps.sendEmail;
            let checkedDuringLease3 = false;
            h.deps.sendEmail = async (to, email, opts) => {
                if (!checkedDuringLease3 && opts.idempotencyKey === 'admin-alerts-a') {
                    checkedDuringLease3 = true;
                    outbox.add('b');
                    assertEquals(await drainAdminAlerts(h.deps), {
                        claimed: 1,
                        sent: 0,
                        suppressed: 1,
                        dropped: 0,
                        retried: 0,
                    });
                }
                return sendEmail(to, email, opts);
            };
            assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
            assert(checkedDuringLease3, 'checked fresh alert while later lease was live');

            outbox.add('c');
            assertEquals(await drainAdminAlerts(h.deps), {
                claimed: 1,
                sent: 0,
                suppressed: 1,
                dropped: 0,
                retried: 0,
            });

            assertEquals(outbox.rows.get('a')!.status, 'sent');
            assertEquals(outbox.rows.get('b')!.status, 'suppressed');
            assertEquals(outbox.rows.get('c')!.status, 'suppressed');
            assertEquals(outbox.settled.find((s) => s.rowId === 'b')!.delivery, {
                outcome: 'suppressed',
                reason: 'hourly_cap_exceeded',
            });
            assert(
                !outbox.settled.some(
                    (s) => s.delivery.outcome === 'retry' && s.delivery.reason === 'hourly_cap_pending',
                ),
                'non-recharging lease did not defer fresh alerts',
            );
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
            assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
            assertEquals(
                h.sent.map((s) => s.idempotencyKey),
                ['admin-alerts-a', 'admin-alerts-a', 'admin-alerts-a'],
            );
        },
    );
}

Deno.test(
    'disabling drops only claimed rows: a row waiting out a retry sends if re-enabled before it is due',
    async () => {
        const h = harness(ON, []);
        const outbox = statefulOutbox(h);
        outbox.add('r1');
        h.faults.outage = true;
        assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
        h.faults.outage = false;

        h.deps.config = OFF;
        assertEquals((await drainAdminAlerts(h.deps)).claimed, 0);
        assertEquals(outbox.rows.get('r1')!.status, 'pending');

        h.clock.now += 5 * 60_000;
        h.deps.config = ON;
        assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    },
);

Deno.test('a disabled drain that runs once a retry is due drops it, so re-enabling sends nothing', async () => {
    const h = harness(ON, []);
    const outbox = statefulOutbox(h);
    outbox.add('r1');
    h.faults.outage = true;
    await drainAdminAlerts(h.deps);
    h.faults.outage = false;

    h.deps.config = OFF;
    h.clock.now += 5 * 60_000;
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 0, suppressed: 0, dropped: 1, retried: 0 });
    assertEquals(outbox.rows.get('r1')!.status, 'dropped');

    h.deps.config = ON;
    assertEquals((await drainAdminAlerts(h.deps)).claimed, 0);
    assertEquals(h.sent.length, 0);
});
