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
    slotForPrice: () => 'teacherMonthly',
    stripeClient: () => ({ subscriptions: { retrieve: state.retrieve } }),
}));

afterEach(() => vi.unstubAllGlobals());

it('drains a moved reminder via the scheduling RPC and then personalizes the replacement', async () => {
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
        currency: 'usd',
        recurringAmountMinor: 2100,
    };
    const row = { id: 'a', claim_token: 'ct', kind: 'trial_ending_reminder', mode: 'test', payload, attempts: 1 };
    const trialEnd = '2027-01-10T15:00:00.000Z';
    state.retrieve.mockResolvedValue({
        status: 'trialing',
        trial_start: Date.parse('2026-12-19T15:00:00.000Z') / 1000,
        trial_end: Date.parse(trialEnd) / 1000,
        items: { data: [] },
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
        p_payload: { ...payload, trialEnd },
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
    expect(JSON.parse(resend.delivered[0]?.body ?? '{}').text).toMatch(/^Hi Ada,[\s\S]*Jan 10[\s\S]*\$21/);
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
