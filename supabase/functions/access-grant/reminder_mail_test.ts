import { formatMailFrom } from '../_shared/billingMail.ts';
import {
    accessGrantInviteEmail,
    accessGrantReminderEmail,
    type AccessGrantReminderDeps,
    type AccessGrantReminderGrant,
    type BillingSendOptions,
    type Delivery,
    deliverAccessGrantReminder,
    drainBillingMail,
    type OutboxRow,
} from '../_shared/billingOutbox.ts';
import type { BillingEmail } from '../_shared/billingTerms.ts';
import { resendIdempotencyKey } from '../_shared/resendDelivery.ts';

const assert = (condition: unknown, message = 'assertion failed'): void => {
    if (!condition) {
        throw new Error(message);
    }
};

const assertEquals = (actual: unknown, expected: unknown, message?: string): void => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) {
        throw new Error(message ?? `expected ${b}, got ${a}`);
    }
};

const GRANT_ID = '11111111-2222-4333-8444-555555555555';
const USER_ID = '22222222-3333-4444-8555-666666666666';
const ROW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ENDS_AT = '2027-01-14T15:00:00.000Z';

const EXPECTED_TEACHER_INVITE_HTML =
    `<div style="background:#ebe8df;padding:28px;font-family:'Instrument Sans',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1917">` +
    '<div style="max-width:584px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #d9d4c6;overflow:hidden">' +
    '<div style="padding:28px 32px 32px;font-size:16px;line-height:1.55;color:#1c1917">' +
    `<p style="margin:0 0 16px;font-family:'Bodoni Moda',Georgia,serif;font-size:26px;font-weight:600;color:#1c1917">Cleffy</p>` +
    '<p style="margin:0 0 16px">Hi Ana,</p>' +
    '<p style="margin:0 0 16px">As promised, here&#39;s 6 months of Cleffy Teacher, free. You won&#39;t be asked for a card.</p>' +
    '<p style="margin:0 0 16px">Click below to set up your account. It takes about a minute.</p>' +
    '<p style="margin:0 0 16px"><a href="https://cleffy.io/gift#sample-token-abc123" style="display:inline-block;background:#4338ca;color:#fff;text-decoration:none;font-weight:600;border-radius:12px;padding:12px 22px;line-height:20px">Set up my account</a></p>' +
    '<p style="margin:0 0 16px">I&#39;d love to hear what works and what doesn&#39;t. Just reply to this email.</p>' +
    '<p style="margin:0 0 24px">Max</p>' +
    '<p style="margin:0;font-size:13px;color:#57534e;line-height:1.5;border-top:1px solid #e3dfd3;padding-top:14px">This link works once and only for ana@example.com. It stops working on Jan 14, 2027 if unused. Your free access lasts 6 months from when you set up your account, and we&#39;ll remind you before it ends. Nothing is charged unless you choose a paid plan.</p>' +
    '</div></div></div>';

const EXPECTED_PERSONAL_INVITE_HTML =
    `<div style="background:#ebe8df;padding:28px;font-family:'Instrument Sans',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c1917">` +
    '<div style="max-width:584px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid #d9d4c6;overflow:hidden">' +
    '<div style="padding:28px 32px 32px;font-size:16px;line-height:1.55;color:#1c1917">' +
    `<p style="margin:0 0 16px;font-family:'Bodoni Moda',Georgia,serif;font-size:26px;font-weight:600;color:#1c1917">Cleffy</p>` +
    '<p style="margin:0 0 16px">Hi,</p>' +
    '<p style="margin:0 0 16px">As promised, here&#39;s 45 days of Cleffy Personal, free. You won&#39;t be asked for a card.</p>' +
    '<p style="margin:0 0 16px">Click below to set up your account. It takes about a minute.</p>' +
    '<p style="margin:0 0 16px"><a href="https://cleffy.io/gift#tok&amp;&quot;&lt;x&gt;" style="display:inline-block;background:#4338ca;color:#fff;text-decoration:none;font-weight:600;border-radius:12px;padding:12px 22px;line-height:20px">Set up my account</a></p>' +
    '<p style="margin:0 0 16px">I&#39;d love to hear what works and what doesn&#39;t. Just reply to this email.</p>' +
    '<p style="margin:0 0 24px">Max</p>' +
    '<p style="margin:0;font-size:13px;color:#57534e;line-height:1.5;border-top:1px solid #e3dfd3;padding-top:14px">This link works once and only for ben@example.com. It stops working on Jan 14, 2027 if unused. Your free access lasts 45 days from when you set up your account, and we&#39;ll remind you before it ends. Nothing is charged unless you choose a paid plan.</p>' +
    '</div></div></div>';

Deno.test('accessGrantReminderEmail renders exact copy', () => {
    const teacher = accessGrantReminderEmail({
        firstName: 'Ana',
        tier: 'teacher',
        endsAt: ENDS_AT,
        accountUrl: 'https://app.test/account',
    });

    const expectedBody =
        "Your free Teacher time on Cleffy ends on Jan 14, 2027. If you'd like to keep Teacher, " +
        'you can add a card now and nothing is charged until Jan 14, 2027. ' +
        'If you do nothing, your account moves to Free and nothing is charged.';
    const expectedEscapedBody =
        'Your free Teacher time on Cleffy ends on Jan 14, 2027. If you&#39;d like to keep Teacher, ' +
        'you can add a card now and nothing is charged until Jan 14, 2027. ' +
        'If you do nothing, your account moves to Free and nothing is charged.';

    assertEquals(teacher.subject, 'Your free Cleffy Teacher access ends Jan 14, 2027');
    assert(teacher.html.includes('>Cleffy</p>'), 'HTML missing Cleffy wordmark');
    assert(teacher.html.includes('<p style="margin:0 0 16px">Hi Ana,</p>'), 'HTML missing personalized greeting');
    assert(teacher.html.includes(expectedEscapedBody), 'HTML missing escaped body sentence');
    assert(
        teacher.html.includes('<a href="https://app.test/account"') && teacher.html.includes('>Keep Teacher</a>'),
        'HTML missing Keep Teacher button linking to /account',
    );
    assert(teacher.html.includes('>Max</p>'), 'HTML missing Max sign-off');

    const expectedText = ['Cleffy', 'Hi Ana,', expectedBody, 'Keep Teacher: https://app.test/account', 'Max'].join(
        '\n\n',
    );
    assertEquals(teacher.text, expectedText);

    const noName = accessGrantReminderEmail({
        firstName: '   ',
        tier: 'teacher',
        endsAt: ENDS_AT,
        accountUrl: 'https://app.test/account',
    });
    assert(noName.html.includes('<p style="margin:0 0 16px">Hi,</p>'), 'HTML fallback greeting when no first name');
    assert(noName.text.includes('Hi,\n\nYour free Teacher time on Cleffy ends on Jan 14, 2027.'));

    const personal = accessGrantReminderEmail({
        firstName: null,
        tier: 'personal',
        endsAt: ENDS_AT,
        accountUrl: 'https://app.test/account?ref=a&b="x"',
    });
    assertEquals(personal.subject, 'Your free Cleffy Personal access ends Jan 14, 2027');
    assert(
        personal.html.includes('href="https://app.test/account?ref=a&amp;b=&quot;x&quot;"'),
        'HTML must escape special characters in accountUrl',
    );
    assert(personal.html.includes('>Keep Personal</a>'), 'Personal grant button should read Keep Personal');
    assert(personal.text.includes('Keep Personal: https://app.test/account?ref=a&b="x"'));
    assert(personal.text.includes('Your free Personal time on Cleffy ends on Jan 14, 2027.'));
});

Deno.test('deliverAccessGrantReminder sends as Max with Reply-To', async () => {
    const sent: Array<{ to: string; message: BillingEmail; options: BillingSendOptions }> = [];
    const logs: string[] = [];

    const makeGrant = (overrides?: Partial<AccessGrantReminderGrant>): AccessGrantReminderGrant => ({
        userId: USER_ID,
        tier: 'teacher',
        firstName: 'Ana',
        endsAt: ENDS_AT,
        revokedAt: null,
        endedProcessedAt: null,
        ...overrides,
    });

    const makeRow = (payload: Record<string, unknown>, id = ROW_ID): OutboxRow => ({
        id,
        kind: 'access_ending_reminder',
        mode: 'live',
        payload,
        attempts: 1,
        claimToken: 'claim-1',
        createdAt: '2026-12-31T15:00:00.000Z',
        linkExpiresAt: null,
    });

    const makeDeps = (overrides?: Partial<AccessGrantReminderDeps>): AccessGrantReminderDeps => ({
        checkRateLimit: () => Promise.resolve({ ok: true }),
        refundRateLimit: () => Promise.resolve(),
        mailBudget: {
            hour: { limit: 60, windowMs: 3_600_000 },
            day: { limit: 300, windowMs: 86_400_000 },
        },
        sendEmail: (to, message, options) => {
            sent.push({ to, message, options });
            return Promise.resolve({ outcome: 'sent', reason: 'sent' });
        },
        idempotencyKey: resendIdempotencyKey,
        readGrant: () => Promise.resolve(makeGrant()),
        hasLiveSubscription: () => Promise.resolve(false),
        recipientOfUser: () => Promise.resolve({ email: 'ana@example.com', firstName: 'Fallback' }),
        appUrl: 'https://app.test/',
        replyTo: 'max@cleffy.io',
        now: () => Date.parse('2026-12-31T15:00:00.000Z'),
        log: (msg) => logs.push(msg),
        ...overrides,
    });

    const delivery = await deliverAccessGrantReminder(makeDeps(), makeRow({ grantId: GRANT_ID, daysBefore: 14 }));
    assertEquals(delivery, { outcome: 'sent' });
    assertEquals(sent.length, 1);

    const call = sent[0]!;
    assertEquals(call.to, 'ana@example.com');
    assertEquals(call.options.fromName, 'Max');
    assertEquals(formatMailFrom('Cleffy <noreply@cleffy.io>', call.options.fromName), 'Max <noreply@cleffy.io>');
    assertEquals(call.options.replyTo, 'max@cleffy.io');
    assertEquals(call.options.tag, 'access_ending_reminder');
    assertEquals(call.options.idempotencyKey, `billing-outbox-${ROW_ID}`);
    assertEquals(call.message.subject, 'Your free Cleffy Teacher access ends Jan 14, 2027');
    assert(call.message.html.includes('<a href="https://app.test/account"'));
    assert(call.message.html.includes('>Keep Teacher</a>'));
    assert(call.message.html.includes('<p style="margin:0 0 16px">Hi Ana,</p>'));

    const fallbackDelivery = await deliverAccessGrantReminder(
        makeDeps({
            readGrant: () => Promise.resolve(makeGrant({ firstName: null })),
            recipientOfUser: () => Promise.resolve({ email: 'ana@example.com', firstName: 'Grace' }),
        }),
        makeRow({ grantId: GRANT_ID, daysBefore: 3 }, 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'),
    );
    assertEquals(fallbackDelivery, { outcome: 'sent' });
    assertEquals(sent.length, 2);
    assert(sent[1]!.message.html.includes('<p style="margin:0 0 16px">Hi Grace,</p>'));

    const missingGrant = await deliverAccessGrantReminder(
        makeDeps({ readGrant: () => Promise.resolve(null) }),
        makeRow({ grantId: GRANT_ID, daysBefore: 14 }),
    );
    assertEquals(missingGrant.outcome, 'done');
    assertEquals(sent.length, 2);
    assert(
        logs.some((line) => line.startsWith('ALERT ')),
        'missing grant must log ALERT',
    );

    logs.length = 0;
    const badPayload = await deliverAccessGrantReminder(makeDeps(), makeRow({ grantId: GRANT_ID, daysBefore: 7 }));
    assertEquals(badPayload, { outcome: 'done', reason: 'invalid_payload' });
    assertEquals(sent.length, 2);
    assert(
        logs.some((line) => line.startsWith('ALERT ')),
        'invalid payload must log ALERT',
    );

    logs.length = 0;
    const noEmail = await deliverAccessGrantReminder(
        makeDeps({ recipientOfUser: () => Promise.resolve({ email: null, firstName: 'Ana' }) }),
        makeRow({ grantId: GRANT_ID, daysBefore: 3 }),
    );
    assertEquals(noEmail, { outcome: 'done', reason: 'no_address' });
    assertEquals(sent.length, 2);
    assert(
        logs.some((line) => line.startsWith('ALERT ')),
        'missing recipient email must log ALERT',
    );
});

Deno.test('invite HTML unchanged by shell extraction', () => {
    const teacher = accessGrantInviteEmail({
        email: 'ana@example.com',
        firstName: 'Ana',
        tier: 'teacher',
        days: 180,
        link: 'https://cleffy.io/gift#sample-token-abc123',
        tokenExpiresAt: ENDS_AT,
    });
    assertEquals(teacher.html, EXPECTED_TEACHER_INVITE_HTML);

    const personal = accessGrantInviteEmail({
        email: 'ben@example.com',
        firstName: null,
        tier: 'personal',
        days: 45,
        link: 'https://cleffy.io/gift#tok&"<x>',
        tokenExpiresAt: ENDS_AT,
    });
    assertEquals(personal.html, EXPECTED_PERSONAL_INVITE_HTML);
});

Deno.test('drain skips stale access-ending reminders', async () => {
    const fixedNow = Date.parse('2027-01-01T12:00:00.000Z');
    const grants: Record<string, AccessGrantReminderGrant> = {
        'grant-subscribed': {
            userId: 'user-subscribed',
            tier: 'teacher',
            firstName: 'Sub',
            endsAt: ENDS_AT,
            revokedAt: null,
            endedProcessedAt: null,
        },
        'grant-revoked': {
            userId: 'user-revoked',
            tier: 'teacher',
            firstName: 'Rev',
            endsAt: ENDS_AT,
            revokedAt: '2026-12-20T10:00:00.000Z',
            endedProcessedAt: null,
        },
        'grant-ended': {
            userId: 'user-ended',
            tier: 'teacher',
            firstName: 'End',
            endsAt: '2026-12-31T12:00:00.000Z',
            revokedAt: null,
            endedProcessedAt: null,
        },
        'grant-control': {
            userId: 'user-control',
            tier: 'teacher',
            firstName: 'Ana',
            endsAt: ENDS_AT,
            revokedAt: null,
            endedProcessedAt: null,
        },
    };

    const rows: OutboxRow[] = [
        {
            id: 'row-subscribed',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-subscribed', daysBefore: 14 },
            attempts: 1,
            claimToken: 'claim-1',
            createdAt: '2026-12-31T15:00:00.000Z',
            linkExpiresAt: null,
        },
        {
            id: 'row-revoked',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-revoked', daysBefore: 14 },
            attempts: 1,
            claimToken: 'claim-2',
            createdAt: '2026-12-31T15:00:00.000Z',
            linkExpiresAt: null,
        },
        {
            id: 'row-ended',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-ended', daysBefore: 3 },
            attempts: 1,
            claimToken: 'claim-3',
            createdAt: '2026-12-31T15:00:00.000Z',
            linkExpiresAt: null,
        },
        {
            id: 'row-control',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-control', daysBefore: 14 },
            attempts: 1,
            claimToken: 'claim-4',
            createdAt: '2026-12-31T15:00:00.000Z',
            linkExpiresAt: null,
        },
    ];

    const sent: Array<{ to: string; message: BillingEmail; options: BillingSendOptions }> = [];
    const settled: Array<{ id: string; delivery: Delivery }> = [];
    const subscriptionLookups: string[] = [];
    const recipientLookups: string[] = [];
    const logs: string[] = [];

    const deps: AccessGrantReminderDeps = {
        checkRateLimit: () => Promise.resolve({ ok: true }),
        refundRateLimit: () => Promise.resolve(),
        mailBudget: {
            hour: { limit: 60, windowMs: 3_600_000 },
            day: { limit: 300, windowMs: 86_400_000 },
        },
        sendEmail: (to, message, options) => {
            sent.push({ to, message, options });
            return Promise.resolve({ outcome: 'sent', reason: 'sent' });
        },
        idempotencyKey: resendIdempotencyKey,
        readGrant: (grantId) => Promise.resolve(grants[grantId] ?? null),
        hasLiveSubscription: (userId) => {
            subscriptionLookups.push(userId);
            return Promise.resolve(userId === 'user-subscribed');
        },
        recipientOfUser: (userId) => {
            recipientLookups.push(userId);
            return Promise.resolve({ email: `${userId}@example.com`, firstName: null });
        },
        appUrl: 'https://cleffy.io',
        replyTo: 'max@cleffy.io',
        now: () => fixedNow,
        log: (msg) => logs.push(msg),
    };

    let claimedOnce = false;
    const summary = await drainBillingMail({
        retryDelayMs: () => 60_000,
        claim: () => {
            if (claimedOnce) return Promise.resolve([]);
            claimedOnce = true;
            return Promise.resolve(rows);
        },
        deliver: (row) => deliverAccessGrantReminder(deps, row),
        settle: (row, delivery) => {
            settled.push({ id: row.id, delivery });
            return Promise.resolve(true);
        },
        log: (msg) => logs.push(msg),
        logError: () => undefined,
    });

    assertEquals(summary, { claimed: 4, sent: 1, done: 3, retried: 0 });
    assertEquals(sent.length, 1);
    assertEquals(sent[0]!.to, 'user-control@example.com');
    assertEquals(settled, [
        { id: 'row-subscribed', delivery: { outcome: 'done', reason: 'subscribed' } },
        { id: 'row-revoked', delivery: { outcome: 'done', reason: 'grant_revoked' } },
        { id: 'row-ended', delivery: { outcome: 'done', reason: 'grant_ended' } },
        { id: 'row-control', delivery: { outcome: 'sent' } },
    ]);
    assertEquals(subscriptionLookups, ['user-subscribed', 'user-control']);
    assertEquals(recipientLookups, ['user-control']);
    assert(!logs.some((line) => line.startsWith('ALERT ')), 'skip outcomes must not log ALERT');

    const processedEnded = await deliverAccessGrantReminder(
        {
            ...deps,
            readGrant: () =>
                Promise.resolve({
                    userId: 'user-processed',
                    tier: 'teacher',
                    firstName: 'Done',
                    endsAt: ENDS_AT,
                    revokedAt: null,
                    endedProcessedAt: '2027-01-01T00:00:00.000Z',
                }),
        },
        { ...rows[3]!, id: 'row-ended-processed' },
    );
    assertEquals(processedEnded, { outcome: 'done', reason: 'grant_ended' });
    assertEquals(subscriptionLookups, ['user-subscribed', 'user-control']);
    assertEquals(sent.length, 1);

    const retrySettled: Array<{ id: string; delivery: Delivery }> = [];
    let retryClaimed = false;
    const retrySummary = await drainBillingMail({
        retryDelayMs: () => 60_000,
        claim: () => {
            if (retryClaimed) return Promise.resolve([]);
            retryClaimed = true;
            return Promise.resolve([{ ...rows[3]!, id: 'row-sub-error' }]);
        },
        deliver: (row) =>
            deliverAccessGrantReminder(
                {
                    ...deps,
                    hasLiveSubscription: () => Promise.reject(new Error('rpc timeout')),
                },
                row,
            ),
        settle: (row, delivery) => {
            retrySettled.push({ id: row.id, delivery });
            return Promise.resolve(true);
        },
        log: () => undefined,
        logError: () => undefined,
    });

    assertEquals(retrySummary, { claimed: 1, sent: 0, done: 0, retried: 1 });
    assertEquals(retrySettled, [{ id: 'row-sub-error', delivery: { outcome: 'retry', reason: 'rpc timeout' } }]);
    assertEquals(sent.length, 1);
});
