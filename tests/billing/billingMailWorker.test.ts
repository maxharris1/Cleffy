import { afterEach, expect, it, vi } from 'vitest';

import { FakeResend } from './fakeResend';

const state = vi.hoisted(() => ({
    getUserById: vi.fn(),
    rpc: vi.fn(),
    from: vi.fn(),
    retrieve: vi.fn(),
}));
vi.mock('../../supabase/functions/_shared/rateLimit', () => ({
    serviceClient: () => ({ auth: { admin: { getUserById: state.getUserById } }, rpc: state.rpc, from: state.from }),
    checkRateLimit: async () => ({ ok: true }),
    refundRateLimit: vi.fn(),
}));
vi.mock('../../supabase/functions/_shared/errorReporting', () => ({ logError: vi.fn() }));
vi.mock('../../supabase/functions/_shared/stripe', () => ({
    slotForPrice: (id: string) => (id === 'p2' ? 'academyAnnual' : 'teacherMonthly'),
    stripeClient: () => ({ subscriptions: { retrieve: state.retrieve } }),
}));

afterEach(() => {
    vi.unstubAllGlobals();
    state.getUserById.mockReset();
    state.rpc.mockReset();
    state.from.mockReset();
    state.retrieve.mockReset();
});

const academyPrice = { id: 'p2', currency: 'usd', unit_amount: 48000 };

it.each([
    { currency: 'usd', price: null, plan: 'Teacher', amount: '$21 + tax', interval: 'month' },
    { currency: 'usd', price: academyPrice, plan: 'Academy', amount: '$480 + tax', interval: 'year' },
    {
        currency: 'eur',
        price: { ...academyPrice, currency_options: { eur: { unit_amount: 52000 } } },
        plan: 'Academy',
        amount: '€520 (VAT included)',
        interval: 'year',
    },
    { currency: 'eur', price: academyPrice, plan: 'Academy', amount: '€550 (VAT included)', interval: 'year' },
])('schedules and delivers a moved reminder for $plan at $amount', async (example) => {
    const { currency, price, plan, amount, interval } = example;
    const resend = new FakeResend();
    vi.stubGlobal('Deno', { env: { get: (name: string) => (name === 'RESEND_API_KEY' ? 're_test_key' : undefined) } });
    vi.stubGlobal('fetch', resend.fetch);
    const path = '../../supabase/functions/_shared/billingMailWorker';
    const { drainBillingMailNow } = await import(path);
    const payload = {
        subscriptionId: 'sub_A',
        userId: 'u1',
        trialEnd: '2027-01-02T15:00:00.000Z',
        priceId: 'p1',
        currency,
        recurringAmountMinor: 2100,
    };
    const row = { id: 'a', claim_token: 'ct', kind: 'trial_ending_reminder', mode: 'test', payload, attempts: 1 };
    const trialEnd = '2027-01-10T15:00:00.000Z';
    state.retrieve.mockResolvedValue({
        status: 'trialing',
        trial_start: Date.parse('2026-12-19T15:00:00.000Z') / 1000,
        trial_end: Date.parse(trialEnd) / 1000,
        currency,
        items: { data: price ? [{ price }] : [] },
    });

    let pending = row;
    state.rpc.mockImplementation(async (name, params) => {
        if (name === 'claim_billing_mail') {
            return { data: [pending] };
        }
        if (name === 'schedule_billing_mail') {
            pending = { ...row, id: 'b', payload: params.p_payload };
            return { data: pending.id };
        }
        return { data: true };
    });

    expect(await drainBillingMailNow()).toEqual({ claimed: 1, sent: 0, done: 1, retried: 0 });
    expect(state.rpc).toHaveBeenCalledWith('schedule_billing_mail', {
        p_kind: row.kind,
        p_dedupe_key: 'sub_A:' + trialEnd,
        p_mode: 'test',
        p_payload: { ...payload, trialEnd, firstChargeOn: null },
        p_send_at: '2027-01-07T15:00:00.000Z',
    });

    state.from.mockReturnValue({
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        maybeSingle: async () => ({ data: { id: 'b' } }),
    });
    state.getUserById.mockResolvedValue({
        data: { user: { email: 'ada@example.com', user_metadata: { full_name: '  Ada   Lovelace ' } } },
    });
    expect(await drainBillingMailNow()).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
    expect(state.getUserById).toHaveBeenCalledExactlyOnceWith('u1');
    expect(resend.delivered).toMatchObject([{ to: ['ada@example.com'], key: 'billing-outbox-b' }]);
    const { text } = JSON.parse(resend.delivered[0]?.body ?? '{}');
    expect(text).toMatch(/^Hi Ada,/);
    expect(text).toContain(`Your free ${plan} trial ends on Sunday, Jan 10`);
    expect(text).toContain(`charge ${amount}, then the same each ${interval}`);
    expect(state.retrieve).toHaveBeenCalledWith('sub_A', {
        expand: expect.arrayContaining([
            'default_payment_method',
            'customer.invoice_settings.default_payment_method',
            'items.data.price.currency_options',
        ]),
    });
});

it('drains access_grant_invite as Max with ACCESS_GRANT_REPLY_TO and scrubs the link from payload', async () => {
    const resend = new FakeResend();
    const env: Record<string, string> = {
        RESEND_API_KEY: 're_test_key',
        ACCESS_GRANT_REPLY_TO: 'max@cleffy.io',
    };
    vi.stubGlobal('Deno', { env: { get: (name: string) => env[name] } });
    vi.stubGlobal('fetch', resend.fetch);
    const path = '../../supabase/functions/_shared/billingMailWorker';
    const { drainBillingMailNow } = await import(path);

    const row = {
        id: 'row-grant-1',
        claim_token: 'ct-grant',
        kind: 'access_grant_invite',
        mode: 'live',
        payload: {
            grantId: '11111111-2222-4333-8444-555555555555',
            email: 'ana@example.com',
            firstName: 'Ana',
            tier: 'teacher',
            days: 180,
            link: 'https://cleffy.io/gift#secret-token',
            tokenExpiresAt: '2027-01-14T15:00:00.000Z',
        },
        attempts: 1,
    };

    let claimed = false;
    state.rpc.mockReset();
    state.rpc.mockImplementation(async (name) => {
        if (name === 'claim_billing_mail') {
            if (claimed) return { data: [] };
            claimed = true;
            return { data: [row] };
        }
        return { data: true };
    });

    const update = vi.fn().mockReturnThis();
    state.from.mockReturnValue({
        update,
        eq: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        maybeSingle: async () => ({ data: { id: row.id } }),
    });

    expect(await drainBillingMailNow()).toEqual({ claimed: 1, sent: 1, done: 0, retried: 0 });
    expect(resend.delivered).toHaveLength(1);
    const sent = JSON.parse(resend.delivered[0]?.body ?? '{}') as Record<string, unknown>;
    expect(sent.from).toBe('Max <noreply@cleffy.io>');
    expect(sent.reply_to).toBe('max@cleffy.io');
    expect(sent.subject).toBe('Your free Cleffy Teacher access');
    expect(String(sent.html)).toContain('Hi Ana,');
    expect(String(sent.html)).toContain('href="https://cleffy.io/gift#secret-token"');
    expect(String(sent.html)).toContain('Set up my account');
    expect(String(sent.html)).toContain('ana@example.com');
    expect(String(sent.html)).toContain('Jan 14, 2027');
    expect(update).toHaveBeenCalledWith({
        payload: { grantId: '11111111-2222-4333-8444-555555555555', sent: true },
    });
});

it('drains access_ending_reminder: skips stale grants and wires live reminder through resolve_entitlements', async () => {
    const resend = new FakeResend();
    const env: Record<string, string> = {
        RESEND_API_KEY: 're_test_key',
        ACCESS_GRANT_REPLY_TO: 'max@cleffy.io',
        APP_URL: 'https://preview.cleffy.io/',
    };
    vi.stubGlobal('Deno', { env: { get: (name: string) => env[name] } });
    vi.stubGlobal('fetch', resend.fetch);
    const path = '../../supabase/functions/_shared/billingMailWorker';
    const { drainBillingMailNow } = await import(path);

    const grants: Record<string, Record<string, unknown>> = {
        'grant-sub': {
            user_id: 'u-sub',
            tier: 'teacher',
            first_name: 'Sam',
            ends_at: '2099-01-14T15:00:00.000Z',
            revoked_at: null,
            ended_processed_at: null,
        },
        'grant-rev': {
            user_id: 'u-rev',
            tier: 'teacher',
            first_name: 'Rev',
            ends_at: '2099-01-14T15:00:00.000Z',
            revoked_at: '2026-12-16T00:00:00.000Z',
            ended_processed_at: null,
        },
        'grant-end': {
            user_id: 'u-end',
            tier: 'teacher',
            first_name: 'End',
            ends_at: '2020-01-14T15:00:00.000Z',
            revoked_at: null,
            ended_processed_at: null,
        },
        'grant-live': {
            user_id: 'u-live',
            tier: 'teacher',
            first_name: null,
            ends_at: '2099-01-14T15:00:00.000Z',
            revoked_at: null,
            ended_processed_at: null,
        },
    };

    const rows = [
        {
            id: 'rem-sub',
            claim_token: 'ct-1',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-sub', daysBefore: 14 },
            attempts: 1,
        },
        {
            id: 'rem-rev',
            claim_token: 'ct-2',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-rev', daysBefore: 14 },
            attempts: 1,
        },
        {
            id: 'rem-end',
            claim_token: 'ct-3',
            kind: 'access_ending_reminder',
            mode: 'live',
            payload: { grantId: 'grant-end', daysBefore: 3 },
            attempts: 1,
        },
        {
            id: 'rem-live',
            claim_token: 'ct-4',
            kind: 'access_ending_reminder',
            mode: 'test',
            payload: { grantId: 'grant-live', daysBefore: 14 },
            attempts: 1,
        },
    ];

    let claimed = false;
    const settled: Array<{ id: string; outcome: string; error: string | null }> = [];
    const resolvedUsers: string[] = [];
    state.rpc.mockReset();
    state.rpc.mockImplementation(async (name, params) => {
        if (name === 'claim_billing_mail') {
            if (claimed) return { data: [] };
            claimed = true;
            return { data: rows };
        }
        if (name === 'resolve_entitlements') {
            resolvedUsers.push(params.p_user);
            return { data: { source: params.p_user === 'u-sub' ? 'subscription' : 'grant' }, error: null };
        }
        if (name === 'settle_billing_mail') {
            settled.push({ id: params.p_id, outcome: params.p_outcome, error: params.p_error });
            return { data: true };
        }
        return { data: true };
    });

    state.from.mockReset();
    state.from.mockImplementation((table: string) => {
        expect(table).toBe('access_grants');
        let id = '';
        return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn((_col: string, value: string) => {
                id = value;
                return {
                    maybeSingle: async () => ({ data: grants[id] ?? null, error: null }),
                };
            }),
        };
    });

    state.getUserById.mockReset();
    state.getUserById.mockResolvedValue({
        data: { user: { email: 'ana@example.com', user_metadata: { display_name: 'Ana Silva' } } },
        error: null,
    });

    expect(await drainBillingMailNow()).toEqual({ claimed: 4, sent: 1, done: 3, retried: 0 });
    expect(resolvedUsers).toEqual(['u-sub', 'u-live']);
    expect(state.getUserById).toHaveBeenCalledExactlyOnceWith('u-live');
    expect(settled).toEqual([
        { id: 'rem-sub', outcome: 'done', error: 'subscribed' },
        { id: 'rem-rev', outcome: 'done', error: 'grant_revoked' },
        { id: 'rem-end', outcome: 'done', error: 'grant_ended' },
        { id: 'rem-live', outcome: 'sent', error: null },
    ]);
    expect(resend.delivered).toHaveLength(1);
    const sent = JSON.parse(resend.delivered[0]?.body ?? '{}') as Record<string, unknown>;
    expect(sent.from).toBe('Max <noreply@cleffy.io>');
    expect(sent.reply_to).toBe('max@cleffy.io');
    expect(sent.to).toEqual(['ana@example.com']);
    expect(sent.subject).toBe('Your free Cleffy Teacher access ends Jan 14, 2099');
    expect(String(sent.html)).toContain('Hi Ana,');
    expect(String(sent.html)).toContain('href="https://preview.cleffy.io/account"');
    expect(String(sent.html)).toContain('Keep Teacher');
});

it('retries access_ending_reminder when resolve_entitlements fails and sends nothing', async () => {
    const resend = new FakeResend();
    vi.stubGlobal('Deno', { env: { get: (name: string) => (name === 'RESEND_API_KEY' ? 're_test_key' : undefined) } });
    vi.stubGlobal('fetch', resend.fetch);
    const path = '../../supabase/functions/_shared/billingMailWorker';
    const { drainBillingMailNow } = await import(path);

    let claimed = false;
    const settled: Array<{ id: string; outcome: string; error: string | null }> = [];
    state.rpc.mockReset();
    state.rpc.mockImplementation(async (name, params) => {
        if (name === 'claim_billing_mail') {
            if (claimed) return { data: [] };
            claimed = true;
            return {
                data: [
                    {
                        id: 'rem-err',
                        claim_token: 'ct-err',
                        kind: 'access_ending_reminder',
                        mode: 'live',
                        payload: { grantId: 'grant-live', daysBefore: 14 },
                        attempts: 1,
                    },
                ],
            };
        }
        if (name === 'resolve_entitlements') {
            return { data: null, error: { message: 'db timeout' } };
        }
        if (name === 'settle_billing_mail') {
            settled.push({ id: params.p_id, outcome: params.p_outcome, error: params.p_error });
            return { data: true };
        }
        return { data: true };
    });

    state.from.mockReset();
    state.from.mockReturnValue({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnValue({
            maybeSingle: async () => ({
                data: {
                    user_id: 'u-live',
                    tier: 'teacher',
                    first_name: 'Ana',
                    ends_at: '2099-01-14T15:00:00.000Z',
                    revoked_at: null,
                    ended_processed_at: null,
                },
                error: null,
            }),
        }),
    });

    expect(await drainBillingMailNow()).toEqual({ claimed: 1, sent: 0, done: 0, retried: 1 });
    expect(resend.delivered).toHaveLength(0);
    expect(settled).toEqual([
        { id: 'rem-err', outcome: 'retry', error: 'could not resolve entitlements for u-live: db timeout' },
    ]);
});
