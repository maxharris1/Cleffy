import { afterEach, describe, expect, it, vi } from 'vitest';

import { acceptGift, previewGift } from '@/features/billing/giftApi';

const getSessionMock = vi.fn<() => Promise<{ data: { session: { access_token: string } | null } }>>();

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: getSessionMock,
        },
    }),
    requireSupabaseConfig: () => ({ url: 'https://project.test', anonKey: 'anon-key' }),
}));

const jsonResponse = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('giftApi', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        getSessionMock.mockReset();
    });

    describe('previewGift', () => {
        it('maps a valid preview and sends the anon bearer without touching auth session', async () => {
            getSessionMock.mockResolvedValue({ data: { session: { access_token: 'tok-abc' } } });
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValue(
                    jsonResponse({ state: 'valid', tier: 'teacher', days: 180, email: 'teacher@example.com' }, 200),
                );

            await expect(previewGift('raw-token-123')).resolves.toEqual({
                kind: 'valid',
                tier: 'teacher',
                days: 180,
                email: 'teacher@example.com',
            });

            expect(getSessionMock).not.toHaveBeenCalled();
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            const [url, init] = fetchSpy.mock.calls[0] ?? [];
            expect(url).toBe('https://project.test/functions/v1/access-grant-accept');
            expect(init?.method).toBe('POST');
            expect(init?.credentials).toBe('omit');
            expect(init?.referrerPolicy).toBe('no-referrer');
            expect(init?.headers).toEqual({
                'Content-Type': 'application/json',
                apikey: 'anon-key',
                Authorization: 'Bearer anon-key',
            });
            expect(JSON.parse(String(init?.body))).toEqual({ action: 'preview', token: 'raw-token-123' });
        });

        it('maps an unbound valid personal grant with null email', async () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(
                jsonResponse({ state: 'valid', tier: 'personal', days: 45, email: null }, 200),
            );

            await expect(previewGift('personal-token')).resolves.toEqual({
                kind: 'valid',
                tier: 'personal',
                days: 45,
                email: null,
            });
        });

        it.each(['invalid', 'expired', 'used', 'revoked'] as const)('maps %s preview state to dead', async (state) => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(
                jsonResponse({ state, tier: null, days: null, email: null }, 200),
            );

            await expect(previewGift('token')).resolves.toEqual({ kind: 'dead', state });
        });

        it('maps 429 responses to rate_limited with retryAfterSec', async () => {
            vi.spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(jsonResponse({ error: 'rate_limited', retry_after: 30 }, 429))
                .mockResolvedValueOnce(jsonResponse({ error: 'rate_limited' }, 429));

            await expect(previewGift('token')).resolves.toEqual({ kind: 'rate_limited', retryAfterSec: 30 });
            await expect(previewGift('token')).resolves.toEqual({ kind: 'rate_limited', retryAfterSec: null });
        });

        it('maps malformed 200 payloads, 503 and thrown fetch to failed', async () => {
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(jsonResponse({ state: 'unknown', tier: null, days: null, email: null }, 200))
                .mockResolvedValueOnce(jsonResponse({ state: 'valid', tier: 'pro', days: 90, email: null }, 200))
                .mockResolvedValueOnce(jsonResponse({ state: 'valid', tier: 'teacher', days: 0, email: null }, 200))
                .mockResolvedValueOnce(jsonResponse({ state: 'valid', tier: 'teacher', days: 30, email: 123 }, 200))
                .mockResolvedValueOnce(new Response('not-json', { status: 200 }))
                .mockResolvedValueOnce(jsonResponse({ error: 'unavailable' }, 503))
                .mockRejectedValueOnce(new TypeError('Failed to fetch'));

            for (let i = 0; i < 7; i++) {
                await expect(previewGift('token')).resolves.toEqual({ kind: 'failed' });
            }
            expect(fetchSpy).toHaveBeenCalledTimes(7);
        });
    });

    describe('acceptGift', () => {
        it('maps 200 responses including waiting and sends the session bearer', async () => {
            getSessionMock.mockResolvedValue({ data: { session: { access_token: 'tok-abc' } } });
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(
                    jsonResponse(
                        {
                            tier: 'teacher',
                            starts_at: '2027-01-15T12:00:00.000Z',
                            ends_at: '2027-07-14T12:00:00.000Z',
                            waiting: true,
                        },
                        200,
                    ),
                )
                .mockResolvedValueOnce(
                    jsonResponse(
                        {
                            tier: 'personal',
                            starts_at: '2026-12-16T12:00:00.000Z',
                            ends_at: '2027-01-30T12:00:00.000Z',
                            waiting: false,
                        },
                        200,
                    ),
                );

            await expect(acceptGift('gift-tok')).resolves.toEqual({
                kind: 'ok',
                tier: 'teacher',
                startsAt: '2027-01-15T12:00:00.000Z',
                endsAt: '2027-07-14T12:00:00.000Z',
                waiting: true,
            });
            await expect(acceptGift('gift-tok-2')).resolves.toEqual({
                kind: 'ok',
                tier: 'personal',
                startsAt: '2026-12-16T12:00:00.000Z',
                endsAt: '2027-01-30T12:00:00.000Z',
                waiting: false,
            });

            const [url, init] = fetchSpy.mock.calls[0] ?? [];
            expect(url).toBe('https://project.test/functions/v1/access-grant-accept');
            expect(init?.credentials).toBe('omit');
            expect(init?.referrerPolicy).toBe('no-referrer');
            expect(init?.headers).toEqual({
                'Content-Type': 'application/json',
                apikey: 'anon-key',
                Authorization: 'Bearer tok-abc',
            });
            expect(JSON.parse(String(init?.body))).toEqual({ action: 'accept', token: 'gift-tok' });
        });

        it('falls back to the anon key when signed out and maps 401 to signup_required and 409 to sign_in_required', async () => {
            getSessionMock.mockResolvedValue({ data: { session: null } });
            const fetchSpy = vi
                .spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(jsonResponse({ error: 'sign_in_required' }, 401))
                .mockResolvedValueOnce(jsonResponse({ error: 'sign_in_required' }, 409));

            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'signup_required' });
            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'sign_in_required' });

            const [, init] = fetchSpy.mock.calls[0] ?? [];
            expect(init?.headers).toEqual({
                'Content-Type': 'application/json',
                apikey: 'anon-key',
                Authorization: 'Bearer anon-key',
            });
        });

        it.each([
            [410, { error: 'used' }, { kind: 'dead', state: 'used' }],
            [410, { error: 'expired' }, { kind: 'dead', state: 'expired' }],
            [410, { error: 'revoked' }, { kind: 'dead', state: 'revoked' }],
            [404, { error: 'invalid' }, { kind: 'dead', state: 'invalid' }],
            [409, { error: 'wrong_account' }, { kind: 'wrong_account' }],
            [403, { error: 'not_eligible' }, { kind: 'not_eligible' }],
            [401, { error: 'sign_in_required' }, { kind: 'signup_required' }],
            [409, { error: 'sign_in_required' }, { kind: 'sign_in_required' }],
            [
                400,
                { error: 'weak_password', message: 'Password must be at least 8 characters.' },
                { kind: 'refused', message: 'Password must be at least 8 characters.' },
            ],
            [
                403,
                { error: 'below_consent_age' },
                { kind: 'refused', message: 'Sorry, you can’t make an account here. Nothing was saved.' },
            ],
            [
                400,
                { error: 'age_check_missing' },
                { kind: 'refused', message: 'Could not create your account. Try again in a moment.' },
            ],
            [
                400,
                { error: 'captcha_failed' },
                { kind: 'refused', message: 'That “I’m human” check didn’t go through. Try it again.' },
            ],
            [
                400,
                { error: 'captcha_missing' },
                { kind: 'refused', message: 'That “I’m human” check didn’t go through. Try it again.' },
            ],
            [
                503,
                { error: 'captcha_unavailable' },
                { kind: 'refused', message: 'That “I’m human” check didn’t go through. Try it again.' },
            ],
            [429, { error: 'rate_limited', retry_after: 45 }, { kind: 'rate_limited', retryAfterSec: 45 }],
        ] as const)('maps HTTP %i %o to %o', async (status, body, expected) => {
            getSessionMock.mockResolvedValue({ data: { session: { access_token: 'tok-abc' } } });
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body, status));

            await expect(acceptGift('gift-tok')).resolves.toEqual(expected);
        });

        it('creates the bound account with the anon bearer, the password, the age gate and the captcha token', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
                jsonResponse(
                    {
                        tier: 'teacher',
                        starts_at: '2026-12-16T12:00:00.000Z',
                        ends_at: '2027-06-14T12:00:00.000Z',
                        waiting: false,
                        email: 'qa-gift-invite@cleffy.test',
                    },
                    200,
                ),
            );
            const ageGate = { method: 'attest_16', at: '2026-12-16T12:00:00.000Z', v: 1 } as const;

            await expect(
                acceptGift('gift-tok', { password: 'Gift2026pass', ageGate, captchaToken: 'cf-token' }),
            ).resolves.toEqual({
                kind: 'ok',
                tier: 'teacher',
                startsAt: '2026-12-16T12:00:00.000Z',
                endsAt: '2027-06-14T12:00:00.000Z',
                waiting: false,
                email: 'qa-gift-invite@cleffy.test',
            });
            await acceptGift('gift-tok', { password: 'Gift2026pass', ageGate, captchaToken: null });

            expect(getSessionMock).not.toHaveBeenCalled();
            const [, init] = fetchSpy.mock.calls[0] ?? [];
            expect(init?.headers).toEqual({
                'Content-Type': 'application/json',
                apikey: 'anon-key',
                Authorization: 'Bearer anon-key',
            });
            expect(JSON.parse(String(init?.body))).toEqual({
                action: 'accept',
                token: 'gift-tok',
                password: 'Gift2026pass',
                age_gate: ageGate,
                captchaToken: 'cf-token',
            });
            const [, withoutCaptcha] = fetchSpy.mock.calls[1] ?? [];
            expect(JSON.parse(String(withoutCaptcha?.body))).not.toHaveProperty('captchaToken');
        });

        it.each([
            [503, { error: 'unavailable' }, 'unavailable'],
            [502, { error: 'weak_password' }, 'unavailable'],
            [500, {}, 'unavailable'],
            [400, { error: 'unavailable' }, 'unavailable'],
            [401, { error: 'unauthorized' }, 'malformed'],
            [404, { error: 'not_found' }, 'malformed'],
            [200, { tier: 'teacher', starts_at: '2026-12-16T12:00:00Z' }, 'malformed'],
            [200, { error: 'weak_password' }, 'malformed'],
            [200, { tier: 'teacher', starts_at: 'bad', ends_at: 'bad', waiting: false }, 'malformed'],
            [201, { error: 'below_consent_age' }, 'malformed'],
        ] as const)('treats HTTP %i %o as unknown (%s)', async (status, body, cause) => {
            getSessionMock.mockResolvedValue({ data: { session: null } });
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body, status));

            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'unknown', cause });
        });

        it('distinguishes unreadable JSON from a lost connection or session lookup failure', async () => {
            getSessionMock.mockResolvedValue({ data: { session: null } });
            vi.spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(new Response('not-json'))
                .mockRejectedValueOnce(new TypeError('Network error'));

            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'unknown', cause: 'malformed' });
            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'unknown', cause: 'network' });
            getSessionMock.mockRejectedValueOnce(new Error('Offline'));
            await expect(acceptGift('gift-tok')).resolves.toEqual({ kind: 'unknown', cause: 'network' });
        });
    });
});
