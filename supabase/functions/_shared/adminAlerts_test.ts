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
    adminAlertReservationKey,
    drainAdminAlerts,
    formatEasternTime,
    renderAdminAlertEmail,
    shouldAlertEvent,
} from './adminAlerts.ts';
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

const NEXT_ATTEMPT_AT = '2026-01-15T18:05:09.000Z';

const row = (id: string, eventType: AdminAlertRow['eventType'], attempts = 1): AdminAlertRow => ({
    id,
    eventType,
    occurredAt: '2026-01-15T18:05:09Z',
    nextAttemptAt: NEXT_ATTEMPT_AT,
    attempts,
    claimToken: `token-${id}`,
});

const markerOf = (id: string): string => adminAlertReservationKey(row(id, 'demo_visit'));

/** check_edge_rate_limit and refund_edge_rate_limit as the SQL runs them: fixed windows on a clock. */
const fakeLimiterRpc = (clock: { now: number }) => {
    const buckets = new Map<string, { count: number; resetAt: number }>();
    const outage = new Set<string>();
    /** Keys whose next call commits and then loses its response. */
    const lostResponse = new Set<string>();
    const rpc = (fn: string, args: { p_key: string; p_limit?: number; p_window_ms?: number }) => {
        const key = args.p_key;
        if (outage.has(key)) return Promise.resolve({ data: null, error: { message: 'statement timeout' } });
        const bucket = buckets.get(key);
        let data: unknown = null;
        if (fn === 'refund_edge_rate_limit') {
            if (bucket && bucket.count > 0 && bucket.resetAt > clock.now) bucket.count -= 1;
        } else if (!bucket || bucket.resetAt <= clock.now) {
            buckets.set(key, { count: 1, resetAt: clock.now + args.p_window_ms! });
            data = { ok: true };
        } else if (bucket.count >= args.p_limit!) {
            data = { ok: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - clock.now) / 1000)) };
        } else {
            bucket.count += 1;
            data = { ok: true };
        }
        if (lostResponse.delete(key)) return Promise.reject(new Error('connection reset'));
        return Promise.resolve({ data, error: null });
    };
    const counts = {
        get: (key: string): number | undefined => {
            const bucket = buckets.get(key);
            if (!bucket) return undefined;
            return bucket.resetAt > clock.now ? bucket.count : 0;
        },
    };
    return {
        counts,
        outage,
        lostResponse,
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
    const clock = { now: Date.parse(NEXT_ATTEMPT_AT) };
    const { counts, outage, lostResponse, rpc } = fakeLimiterRpc(clock);
    const limiter = rpcRateLimiter({ rpc });
    const limiterCalls: { key: string; limit: number; windowMs: number }[] = [];
    const deps: AdminAlertDrainDeps = {
        config,
        mailBudget: { hour: mailLimit('adminActivityAlert', 'hour'), day: mailLimit('adminActivityAlert', 'day') },
        checkRateLimit: (key, limit, windowMs) => {
            limiterCalls.push({ key, limit, windowMs });
            return limiter.checkRateLimit(key, limit, windowMs);
        },
        refundRateLimit: limiter.refundRateLimit,
        claim: () => Promise.resolve(batches.shift() ?? []),
        settle: (r, delivery, retryAfterMs) => {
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
    return { deps, sent, settled, errors, logs, counts, outage, lostResponse, limiterCalls, clock };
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
            ['a', { outcome: 'retry', reason: 'http_429', afterMs: 60_000 }, 60_000],
            ['b', { outcome: 'retry', reason: 'http_500', afterMs: 240_000 }, 240_000],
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
    assertEquals(limiterCalls[0], { key: ADMIN_ALERT_BUDGET_KEYS.hour, limit: 6, windowMs: 3_600_000 });
    assertEquals(limiterCalls[1], { key: ADMIN_ALERT_BUDGET_KEYS.day, limit: 30, windowMs: 86_400_000 });
    assertEquals(limiterCalls[2], { key: markerOf('b0'), limit: 1, windowMs: 86_400_000 });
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

Deno.test('a zero cap suppresses everything without touching the limiter', async () => {
    for (const [config, budget] of [
        [{ ...ON, hourlyCap: 0 }, null],
        [ON, { hour: window(0, 3_600_000), day: window(30, 86_400_000) }],
        [ON, { hour: window(6, 3_600_000), day: window(0, 86_400_000) }],
    ] as const) {
        const { deps, sent, settled, limiterCalls } = harness(config, [burst(2)]);
        if (budget) deps.mailBudget = budget;
        await drainAdminAlerts(deps);
        assertEquals(sent.length, 0);
        assertEquals(limiterCalls.length, 0);
        assertEquals(
            settled.map((s) => s.delivery.outcome),
            ['suppressed', 'suppressed'],
        );
    }
});

Deno.test('a spent daily budget suppresses and hands the hourly reservation back', async () => {
    const { deps, sent, settled, counts, clock } = harness(ON, [burst(3)]);
    deps.mailBudget = { hour: window(6, 3_600_000), day: window(2, 86_400_000) };
    await drainAdminAlerts(deps);
    assertEquals(sent.length, 2);
    assertEquals(settled[2]!.delivery, { outcome: 'suppressed', reason: 'daily_budget_exceeded' });
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 2);
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 2);
    clock.now += 1;
    assertEquals(counts.get(markerOf('b2')), 0);
});

Deno.test('a rejected send refunds its hour and day charges; an unknown or thrown send keeps them', async () => {
    const cases: [() => Promise<AdminAlertSendResult>, number][] = [
        [() => Promise.resolve({ outcome: 'rejected', reason: 'http_422' }), 0],
        [() => Promise.resolve({ outcome: 'unknown', reason: 'timeout' }), 1],
        [() => Promise.reject(new Error('network down')), 1],
        [() => Promise.resolve({ outcome: 'sent', reason: 'ok' }), 1],
    ];
    for (const [send, kept] of cases) {
        const { deps, counts } = harness(ON, [[row('r1', 'demo_visit')]], send);
        await drainAdminAlerts(deps);
        assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), kept);
        assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.day), kept);
        assertEquals(counts.get(markerOf('r1')), 1);
    }
});

Deno.test('a limiter failure leaves the row unsettled and refunds what it had counted', async () => {
    const { deps, sent, settled, counts } = harness(ON, [[row('r1', 'demo_visit')]]);
    const check = deps.checkRateLimit;
    deps.checkRateLimit = (key, limit, windowMs) =>
        key === ADMIN_ALERT_BUDGET_KEYS.day ? Promise.reject(new Error('rpc down')) : check(key, limit, windowMs);
    assertEquals((await drainAdminAlerts(deps)).retried, 1);
    assertEquals(sent.length, 0);
    assertEquals(settled.length, 0);
    assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 0);
    assertEquals(counts.get(markerOf('r1')) ?? 0, 0);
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

Deno.test(
    'a limiter outage leaves the row unsettled instead of suppressing it, and refunds only what it knows it counted',
    async () => {
        for (const down of [ADMIN_ALERT_BUDGET_KEYS.hour, ADMIN_ALERT_BUDGET_KEYS.day, markerOf('r1')]) {
            const batches = [[row('r1', 'demo_visit')]];
            const { deps, sent, settled, logs, counts, outage } = harness(ON, batches);
            outage.add(down);
            const summary = await drainAdminAlerts(deps);
            assertEquals(sent.length, 0);
            assertEquals(settled, []);
            assert(
                logs.some((line) => line.includes('rate_limit_unavailable')),
                `no retry logged with ${down} down`,
            );
            assertEquals(summary, { claimed: 1, sent: 0, suppressed: 0, dropped: 0, retried: 1 });
            assert(
                !logs.some((line) => line.includes('admin_alerts_suppressed')),
                `suppression logged with ${down} down`,
            );
            // The marker call may have committed, so the hour/day charges it would attest to stay put.
            const markerDown = down === markerOf('r1');
            assertEquals(counts.get(ADMIN_ALERT_BUDGET_KEYS.hour) ?? 0, markerDown ? 1 : 0);
            assertEquals(counts.get(markerOf('r1')) ?? 0, 0);

            outage.clear();
            batches.push([row('r1', 'demo_visit', 2)]);
            assertEquals((await drainAdminAlerts(deps)).sent, 1);
            assertEquals(settled[0]!.delivery, { outcome: 'sent' });
        }
    },
);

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
    type Stored = AdminAlertRow & { status: AdminAlertStatus; claimedUntil: number };
    const rows = new Map<string, Stored>();
    const settled: Settled[] = [];
    const failSettles = new Set<string>();
    const add = (id: string) =>
        rows.set(id, {
            ...row(id, 'demo_visit', 0),
            nextAttemptAt: new Date(h.clock.now).toISOString(),
            status: 'pending',
            claimedUntil: 0,
        });
    h.deps.claim = () => {
        const due = [...rows.values()].filter(
            (r) =>
                r.status === 'pending' && Date.parse(r.nextAttemptAt) <= h.clock.now && r.claimedUntil <= h.clock.now,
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
                const { claimedUntil: _lease, ...returned } = claimed;
                return returned;
            }),
        );
    };
    h.deps.settle = (r, delivery, retryAfterMs) => {
        settled.push({ rowId: r.id, delivery, retryAfterMs });
        if (failSettles.delete(r.id)) return Promise.reject(new Error('connection reset'));
        const stored = rows.get(r.id)!;
        if (stored.claimToken !== r.claimToken || stored.status !== 'pending') return Promise.resolve(false);
        rows.set(
            r.id,
            delivery.outcome === 'retry'
                ? {
                      ...stored,
                      claimedUntil: 0,
                      nextAttemptAt: new Date(h.clock.now + (retryAfterMs || 60_000)).toISOString(),
                  }
                : { ...stored, claimedUntil: 0, status: delivery.outcome },
        );
        return Promise.resolve(true);
    };
    return { rows, settled, failSettles, add };
};

Deno.test('an interrupted limiter call never lets a row send without its hour and day charges', async () => {
    for (const interrupted of ['hour', 'day', 'marker'] as const) {
        const h = harness(ON, []);
        h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
        const outbox = statefulOutbox(h);
        outbox.add('a');
        const firstMarker = adminAlertReservationKey(outbox.rows.get('a')!);
        h.lostResponse.add(interrupted === 'marker' ? firstMarker : ADMIN_ALERT_BUDGET_KEYS[interrupted]);

        assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
        assertEquals(outbox.rows.get('a')!.status, 'pending');

        h.clock.now += 60_000;
        outbox.add('b');
        await drainAdminAlerts(h.deps);
        h.clock.now += 5 * 60_000;
        await drainAdminAlerts(h.deps);

        const delivered = new Set(h.sent.map((s) => s.idempotencyKey));
        assert(delivered.size <= 1, `${interrupted}: ${delivered.size} alerts delivered against caps of 1`);
    }
});

Deno.test(
    'a row delivered just before its marker window ends still recovers as sent after a settle failure',
    async () => {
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
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    },
);

Deno.test('a marker lookup whose response is lost leaves no evidence of a reservation', async () => {
    const h = harness(ON, []);
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('b');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);

    h.clock.now += 60_000;
    outbox.add('a');
    h.lostResponse.add(adminAlertReservationKey(outbox.rows.get('a')!));
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).retried, 1);
    outbox.failSettles.clear();

    h.clock.now += 2 * 60_000;
    await drainAdminAlerts(h.deps);
    assertEquals(
        h.sent.map((s) => s.idempotencyKey),
        ['admin-alerts-b'],
    );
    assertEquals(outbox.rows.get('a')!.status, 'suppressed');
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), 1);
    assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), 1);
});

Deno.test('a limiter outage while recovering a delivered row keeps it recoverable as sent', async () => {
    const h = harness({ ...ON, hourlyCap: 1 }, []);
    h.deps.mailBudget = { hour: window(1, 3_600_000), day: window(1, 86_400_000) };
    const outbox = statefulOutbox(h);
    outbox.add('a');
    outbox.failSettles.add('a');
    assertEquals((await drainAdminAlerts(h.deps)).sent, 1);
    assertEquals(outbox.rows.get('a')!.status, 'pending');

    h.clock.now += 2 * 60_000;
    h.outage.add(ADMIN_ALERT_BUDGET_KEYS.hour);
    assertEquals(await drainAdminAlerts(h.deps), { claimed: 1, sent: 0, suppressed: 0, dropped: 0, retried: 1 });
    h.outage.clear();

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

Deno.test('a rejected send hands its hour and day charges back only once its retry settle commits', async () => {
    for (const settleCommits of [true, false]) {
        const h = harness(ON, [], () => Promise.resolve({ outcome: 'rejected', reason: 'http_422' }));
        const outbox = statefulOutbox(h);
        outbox.add('r1');
        if (!settleCommits) outbox.failSettles.add('r1');
        await drainAdminAlerts(h.deps);
        const kept = settleCommits ? 0 : 1;
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.hour), kept);
        assertEquals(h.counts.get(ADMIN_ALERT_BUDGET_KEYS.day), kept);
    }
});
