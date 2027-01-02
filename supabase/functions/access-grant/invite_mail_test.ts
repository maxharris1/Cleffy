import { formatMailFrom, sendBillingEmail } from '../_shared/billingMail.ts';
import {
    accessGrantInviteEmail,
    type AccessGrantInviteDeps,
    deliverAccessGrantInvite,
    drainBillingMail,
    formatGrantExpiryDate,
    formatGrantLength,
    type OutboxRow,
} from '../_shared/billingOutbox.ts';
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
const ROW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const INVITE_LINK = 'https://cleffy.io/gift#sample-token-abc123';
const EXPIRES_AT = '2027-01-14T15:00:00.000Z';

Deno.test('formatGrantLength and formatGrantExpiryDate match design reference', () => {
    assertEquals(formatGrantLength(30), '1 month');
    assertEquals(formatGrantLength(90), '3 months');
    assertEquals(formatGrantLength(180), '6 months');
    assertEquals(formatGrantLength(360), '12 months');
    assertEquals(formatGrantLength(1), '1 day');
    assertEquals(formatGrantLength(45), '45 days');
    assertEquals(formatGrantLength(365), '365 days');
    assertEquals(formatGrantExpiryDate(EXPIRES_AT), 'Jan 14, 2027');
});

Deno.test('formatMailFrom uses display name Max with the existing billing address', () => {
    assertEquals(formatMailFrom('Cleffy <noreply@cleffy.io>', 'Max'), 'Max <noreply@cleffy.io>');
    assertEquals(formatMailFrom('noreply@cleffy.io', 'Max'), 'Max <noreply@cleffy.io>');
    assertEquals(formatMailFrom('Cleffy Billing <billing@cleffy.io>', 'Max'), 'Max <billing@cleffy.io>');
    assertEquals(formatMailFrom('Cleffy <noreply@cleffy.io>'), 'Cleffy <noreply@cleffy.io>');
});

Deno.test('accessGrantInviteEmail renders exact copy, button link, and footnote for Teacher and Personal', () => {
    const teacher = accessGrantInviteEmail({
        email: 'ana@example.com',
        firstName: 'Ana',
        tier: 'teacher',
        days: 180,
        link: INVITE_LINK,
        tokenExpiresAt: EXPIRES_AT,
    });

    assertEquals(teacher.subject, 'Your free Cleffy Teacher access');
    assert(teacher.html.includes('>Cleffy</p>'), 'HTML missing Cleffy wordmark');
    assert(teacher.html.includes('Hi Ana,'), 'HTML missing personalized greeting');
    assert(
        teacher.html.includes(
            'As promised, here&#39;s 6 months of Cleffy Teacher, free. You won&#39;t be asked for a card.',
        ),
        'HTML missing lead paragraph',
    );
    assert(
        teacher.html.includes('Click below to set up your account. It takes about a minute.'),
        'HTML missing instruction paragraph',
    );
    assert(
        teacher.html.includes(`<a href="${INVITE_LINK}"`) && teacher.html.includes('>Set up my account</a>'),
        'HTML missing Set up my account CTA linking to invite link',
    );
    assert(
        teacher.html.includes('I&#39;d love to hear what works and what doesn&#39;t. Just reply to this email.'),
        'HTML missing reply paragraph',
    );
    assert(teacher.html.includes('>Max</p>'), 'HTML missing Max sign-off');
    assert(
        teacher.html.includes(
            'This link works once and only for ana@example.com. It stops working on Jan 14, 2027 if unused. ' +
                'Your free access lasts 6 months from when you set up your account, and we&#39;ll remind you before it ends. ' +
                'Nothing is charged unless you choose a paid plan.',
        ),
        'HTML missing exact footnote',
    );

    const expectedText = [
        'Cleffy',
        'Hi Ana,',
        "As promised, here's 6 months of Cleffy Teacher, free. You won't be asked for a card.",
        'Click below to set up your account. It takes about a minute.',
        `Set up my account: ${INVITE_LINK}`,
        "I'd love to hear what works and what doesn't. Just reply to this email.",
        'Max',
        'This link works once and only for ana@example.com. It stops working on Jan 14, 2027 if unused. ' +
            "Your free access lasts 6 months from when you set up your account, and we'll remind you before it ends. " +
            'Nothing is charged unless you choose a paid plan.',
    ].join('\n\n');
    assertEquals(teacher.text, expectedText);

    const personal = accessGrantInviteEmail({
        email: 'ben@example.com',
        firstName: null,
        tier: 'personal',
        days: 45,
        link: 'https://cleffy.io/gift#tok&"<x>',
        tokenExpiresAt: EXPIRES_AT,
    });
    assertEquals(personal.subject, 'Your free Cleffy Personal access');
    assert(personal.html.includes('<p style="margin:0 0 16px">Hi,</p>'), 'HTML fallback greeting when no first name');
    assert(personal.text.includes("Hi,\n\nAs promised, here's 45 days of Cleffy Personal, free."));
    assert(
        personal.html.includes('href="https://cleffy.io/gift#tok&amp;&quot;&lt;x&gt;"'),
        'HTML must escape special characters in href',
    );
});

Deno.test('worker delivers access_grant_invite with sender Max, reply-to, and scrubs raw link after send', async () => {
    const sentRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    const originalEnvGet = Deno.env.get;

    const envMap: Record<string, string> = {
        RESEND_API_KEY: 're_test_key',
        BILLING_EMAIL_FROM: 'Cleffy <noreply@cleffy.io>',
        ACCESS_GRANT_REPLY_TO: 'max@cleffy.io',
    };

    try {
        Deno.env.get = (key: string) => envMap[key];
        globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            sentRequests.push({
                url,
                headers: new Headers(init?.headers),
                body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
            });
            return Promise.resolve(new Response(JSON.stringify({ id: 'email_123' }), { status: 200 }));
        }) as typeof fetch;

        const row: OutboxRow = {
            id: ROW_ID,
            kind: 'access_grant_invite',
            mode: 'live',
            payload: {
                grantId: GRANT_ID,
                email: 'ana@example.com',
                firstName: 'Ana',
                tier: 'teacher',
                days: 180,
                link: INVITE_LINK,
                tokenExpiresAt: EXPIRES_AT,
            },
            attempts: 1,
            claimToken: 'claim-1',
            createdAt: '2026-12-16T12:00:00.000Z',
            linkExpiresAt: null,
        };

        const timeline: string[] = [];
        const scrubbedPayloads: Record<string, unknown>[] = [];
        let settledOutcome = '';

        const inviteDeps: AccessGrantInviteDeps = {
            checkRateLimit: () => Promise.resolve({ ok: true }),
            refundRateLimit: () => Promise.resolve(),
            mailBudget: {
                hour: { limit: 60, windowMs: 3_600_000 },
                day: { limit: 300, windowMs: 86_400_000 },
            },
            sendEmail: sendBillingEmail,
            idempotencyKey: resendIdempotencyKey,
            replyTo: Deno.env.get('ACCESS_GRANT_REPLY_TO')?.trim() || undefined,
            now: () => Date.parse('2026-12-16T12:00:00.000Z'),
            scrubPayload: (_row, payload) => {
                timeline.push('scrub');
                scrubbedPayloads.push(payload);
                row.payload = payload;
                return Promise.resolve(true);
            },
            log: () => undefined,
        };

        let claimedOnce = false;
        const summary = await drainBillingMail({
            retryDelayMs: () => 60_000,
            claim: () => {
                if (claimedOnce) return Promise.resolve([]);
                claimedOnce = true;
                return Promise.resolve([row]);
            },
            deliver: (r) => deliverAccessGrantInvite(inviteDeps, r),
            settle: (_r, delivery) => {
                timeline.push(`settle:${delivery.outcome}`);
                settledOutcome = delivery.outcome;
                return Promise.resolve(true);
            },
            log: () => undefined,
            logError: () => undefined,
        });

        assertEquals(summary, { claimed: 1, sent: 1, done: 0, retried: 0 });
        assertEquals(sentRequests.length, 1);
        const req = sentRequests[0]!;
        assertEquals(req.headers.get('Idempotency-Key'), `billing-outbox-${ROW_ID}`);
        assertEquals(req.body.from, 'Max <noreply@cleffy.io>');
        assertEquals(req.body.to, ['ana@example.com']);
        assertEquals(req.body.reply_to, 'max@cleffy.io');
        assertEquals(req.body.subject, 'Your free Cleffy Teacher access');
        assert(String(req.body.html).includes(`href="${INVITE_LINK}"`));
        assert(String(req.body.html).includes('Set up my account'));
        assert(String(req.body.html).includes('Hi Ana,'));
        assert(String(req.body.html).includes('ana@example.com'));
        assert(String(req.body.html).includes('Jan 14, 2027'));

        assertEquals(timeline, ['scrub', 'settle:sent']);
        assertEquals(settledOutcome, 'sent');
        assertEquals(scrubbedPayloads, [{ grantId: GRANT_ID, sent: true }]);
        assert(!JSON.stringify(row.payload).includes(INVITE_LINK), 'raw invite link must be scrubbed from payload');

        const replayDelivery = await deliverAccessGrantInvite(inviteDeps, row);
        assertEquals(replayDelivery, { outcome: 'sent' });
        assertEquals(sentRequests.length, 1);

        delete envMap.ACCESS_GRANT_REPLY_TO;
        const fallbackRow: OutboxRow = {
            ...row,
            id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            payload: {
                grantId: GRANT_ID,
                email: 'ana@example.com',
                firstName: null,
                tier: 'personal',
                days: 90,
                link: INVITE_LINK,
                tokenExpiresAt: EXPIRES_AT,
            },
        };
        const fallbackDelivery = await deliverAccessGrantInvite(
            { ...inviteDeps, replyTo: Deno.env.get('ACCESS_GRANT_REPLY_TO')?.trim() || undefined },
            fallbackRow,
        );
        assertEquals(fallbackDelivery, { outcome: 'sent' });
        assertEquals(sentRequests[1]?.body.reply_to, 'support@cleffy.io');
        assertEquals(sentRequests[1]?.body.from, 'Max <noreply@cleffy.io>');

        const expiredRow: OutboxRow = {
            ...row,
            id: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            payload: {
                grantId: GRANT_ID,
                email: 'ana@example.com',
                firstName: 'Ana',
                tier: 'teacher',
                days: 90,
                link: INVITE_LINK,
                tokenExpiresAt: '2026-12-16T12:00:00.000Z',
            },
        };
        const expiredDelivery = await deliverAccessGrantInvite(inviteDeps, expiredRow);
        assertEquals(expiredDelivery, { outcome: 'done', reason: 'link_expired' });
        assertEquals(sentRequests.length, 2);
    } finally {
        globalThis.fetch = originalFetch;
        Deno.env.get = originalEnvGet;
    }
});
