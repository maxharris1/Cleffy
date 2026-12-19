import { afterEach, describe, expect, it, vi } from 'vitest';

import { CheckoutError, createCheckoutSession } from '@/features/billing/billingApi';

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: async () => ({ data: { session: { access_token: 'tok-abc' } } }),
        },
    }),
    requireSupabaseConfig: () => ({ url: 'https://project.test', anonKey: 'anon-key' }),
}));

const jsonResponse = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('createCheckoutSession', () => {
    afterEach(() => vi.restoreAllMocks());

    it('sends trial and trialEndsOn in consent and returns the checkout URL', async () => {
        const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockResolvedValue(jsonResponse({ url: 'https://checkout.stripe.com/trial' }, 200));

        const consent = {
            accepted: true as const,
            country: 'US',
            text: 'I agree that my Teacher plan starts free today and renews at $19 a month + tax from Jan 2 until I cancel.',
            trial: true as const,
            trialEndsOn: '2027-01-02',
        };

        await expect(createCheckoutSession('price_teacher_monthly', consent)).resolves.toBe(
            'https://checkout.stripe.com/trial',
        );

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [url, init] = fetchSpy.mock.calls[0] ?? [];
        expect(url).toBe('https://project.test/functions/v1/stripe-checkout');
        expect(JSON.parse(String(init?.body))).toEqual({
            priceId: 'price_teacher_monthly',
            consent,
        });
    });

    it('rejects with CheckoutError carrying code trial_unavailable on 409', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            jsonResponse({ error: 'This account is not eligible for a free trial.', code: 'trial_unavailable' }, 409),
        );

        const rejected = createCheckoutSession('price_teacher_monthly', {
            accepted: true,
            country: 'US',
            text: 'consent',
            trial: true,
            trialEndsOn: '2027-01-02',
        });

        await expect(rejected).rejects.toBeInstanceOf(CheckoutError);
        await expect(rejected).rejects.toMatchObject({
            name: 'CheckoutError',
            message: 'This account is not eligible for a free trial.',
            code: 'trial_unavailable',
        });
    });

    it('sets code to null when the error payload has no code or is not JSON', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ error: 'Billing is not configured' }, 500));

        await expect(
            createCheckoutSession('price_teacher_monthly', { accepted: true, country: 'US', text: 'consent' }),
        ).rejects.toMatchObject({
            name: 'CheckoutError',
            message: 'Billing is not configured',
            code: null,
        });

        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));

        await expect(
            createCheckoutSession('price_teacher_monthly', { accepted: true, country: 'US', text: 'consent' }),
        ).rejects.toMatchObject({
            name: 'CheckoutError',
            message: 'Request failed (502)',
            code: null,
        });
    });

    it('preserves message precedence over error on error payloads', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            jsonResponse({ message: 'Prefer message', error: 'Fallback error', code: 'consent_outdated' }, 409),
        );

        await expect(
            createCheckoutSession('price_teacher_monthly', { accepted: true, country: 'US', text: 'consent' }),
        ).rejects.toMatchObject({
            name: 'CheckoutError',
            message: 'Prefer message',
            code: 'consent_outdated',
        });
    });
});
