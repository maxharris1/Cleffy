import {
    ADMIN_ALERTS_BATCH,
    type AdminAlertCandidate,
    type AdminAlertConfig,
    type AdminAlertDelivery,
    type AdminAlertDrainDeps,
    type AdminAlertEmail,
    type AdminAlertRow,
    type AdminAlertSendResult,
    drainAdminAlerts,
    formatEasternTime,
    renderAdminAlertEmail,
    shouldAlertEvent,
} from './adminAlerts.ts';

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

const row = (id: string, eventType: AdminAlertRow['eventType'], attempts = 1): AdminAlertRow => ({
    id,
    eventType,
    occurredAt: '2026-01-15T18:05:09Z',
    attempts,
    claimToken: `token-${id}`,
});

const harness = (
    config: AdminAlertConfig | null,
    batches: AdminAlertRow[][],
    send: (to: string) => Promise<AdminAlertSendResult> = () => Promise.resolve({ outcome: 'sent', reason: 'ok' }),
) => {
    const sent: Sent[] = [];
    const settled: Settled[] = [];
    const errors: string[] = [];
    const deps: AdminAlertDrainDeps = {
        config,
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
        log: () => {},
        logError: (code) => {
            errors.push(code);
        },
    };
    return { deps, sent, settled, errors };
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
    const { deps, sent } = harness(ON, [full, [row('last', 'demo_visit')]]);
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
