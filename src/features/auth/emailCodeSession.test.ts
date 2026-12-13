// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { attest16Gate } from '@/features/auth/ageCheck';
import { requestEmailSignUpCode, verifyEmailSignUpCode } from '@/features/auth/session';
import { captureAttribution, readAttribution, resetAttributionForTests } from '@/lib/attribution';

const h = vi.hoisted(() => ({ signInWithOtp: vi.fn(), verifyOtp: vi.fn(), track: vi.fn() }));

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ auth: { signInWithOtp: h.signInWithOtp, verifyOtp: h.verifyOtp } }),
    isSupabaseConfigured: () => true,
}));

vi.mock('@/lib/webEvents', () => ({ track: h.track }));

const gate = attest16Gate(new Date('2026-12-13T20:00:00.000Z'));
const NOW = Date.parse('2026-12-13T20:00:00.000Z');

const freshUser = {
    id: 'new-user',
    created_at: new Date(NOW - 30_000).toISOString(),
    email_confirmed_at: new Date(NOW).toISOString(),
};

const olderUser = {
    id: 'old-user',
    created_at: new Date(NOW - 7 * 24 * 60 * 60_000).toISOString(),
    email_confirmed_at: new Date(NOW - 7 * 24 * 60 * 60_000).toISOString(),
};

beforeEach(() => {
    h.signInWithOtp.mockReset();
    h.verifyOtp.mockReset();
    h.track.mockReset();
    window.localStorage.clear();
    resetAttributionForTests();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
});

afterEach(() => {
    vi.useRealTimers();
});

const otpCall = () =>
    h.signInWithOtp.mock.calls[0]![0] as {
        email: string;
        options: {
            shouldCreateUser?: boolean;
            emailRedirectTo?: string;
            captchaToken?: string;
            data: Record<string, unknown>;
        };
    };

describe('requestEmailSignUpCode', () => {
    it('mails a code with the same age gate and attribution a password sign-up sends', async () => {
        captureAttribution({ pathname: '/try', search: '?utm_campaign=launch_v1&utm_content=hero_a' });
        h.signInWithOtp.mockResolvedValue({ data: { user: null, session: null }, error: null });

        await expect(requestEmailSignUpCode('Teacher@Example.com', null, gate)).resolves.toEqual({
            sessionReady: false,
        });

        expect(otpCall().email).toBe('Teacher@Example.com');
        expect(otpCall().options.shouldCreateUser).toBe(true);
        expect(otpCall().options.emailRedirectTo).toBe(`${window.location.origin}/auth/callback`);
        expect(otpCall().options).not.toHaveProperty('captchaToken');
        expect(otpCall().options.data).toEqual({ age_gate: gate, attribution: readAttribution() });
        expect(otpCall().options.data['attribution']).toEqual(
            expect.objectContaining({ utm_campaign: 'launch_v1', utm_content: 'hero_a', landing_path: '/try' }),
        );
        expect(h.track).not.toHaveBeenCalled();
    });

    it('sends a captcha token when the form has one, and omits attribution when there is none', async () => {
        h.signInWithOtp.mockResolvedValue({ data: { user: null, session: null }, error: null });
        await requestEmailSignUpCode('a@example.com', 'cf-token', gate);
        expect(otpCall().options.captchaToken).toBe('cf-token');
        expect(JSON.parse(JSON.stringify(otpCall().options.data))).toEqual({ age_gate: gate });
    });

    it('does not count a sign-up when the code cannot be sent', async () => {
        h.signInWithOtp.mockResolvedValue({ data: { user: null, session: null }, error: new Error('rate') });
        await expect(requestEmailSignUpCode('a@example.com', null, gate)).rejects.toThrow('rate');
        expect(h.track).not.toHaveBeenCalled();
    });

    it('counts a sign-up and skips the code step when GoTrue already returned a session', async () => {
        h.signInWithOtp.mockResolvedValue({
            data: { user: freshUser, session: { access_token: 'token' } },
            error: null,
        });
        await expect(requestEmailSignUpCode('a@example.com', null, gate)).resolves.toEqual({ sessionReady: true });
        expect(h.track).toHaveBeenCalledExactlyOnceWith('signup_completed');
    });
});

describe('verifyEmailSignUpCode', () => {
    it('checks the code as an email OTP and counts a brand-new account', async () => {
        h.verifyOtp.mockResolvedValue({ data: { user: freshUser, session: { access_token: 'token' } }, error: null });
        await verifyEmailSignUpCode('a@example.com', '123 456');
        expect(h.verifyOtp).toHaveBeenCalledExactlyOnceWith({ email: 'a@example.com', token: '123456', type: 'email' });
        expect(h.track).toHaveBeenCalledExactlyOnceWith('signup_completed');
    });

    it('signs an existing account in without counting another sign-up', async () => {
        h.verifyOtp.mockResolvedValue({ data: { user: olderUser, session: { access_token: 'token' } }, error: null });
        await verifyEmailSignUpCode('a@example.com', '123456');
        expect(h.track).not.toHaveBeenCalled();
    });

    it('reports a wrong or expired code and does not count a sign-up', async () => {
        const expired = Object.assign(new Error('Token has expired or is invalid'), { code: 'otp_expired' });
        h.verifyOtp.mockResolvedValue({ data: { user: null, session: null }, error: expired });
        await expect(verifyEmailSignUpCode('a@example.com', '000000')).rejects.toBe(expired);
        expect(h.track).not.toHaveBeenCalled();
    });

    it('does not call GoTrue for a code that is not 6 digits', async () => {
        await expect(verifyEmailSignUpCode('a@example.com', '123')).rejects.toThrow(/6-digit/);
        expect(h.verifyOtp).not.toHaveBeenCalled();
        expect(h.track).not.toHaveBeenCalled();
    });

    it('refuses a success that did not create a session', async () => {
        h.verifyOtp.mockResolvedValue({ data: { user: freshUser, session: null }, error: null });
        await expect(verifyEmailSignUpCode('a@example.com', '123456')).rejects.toThrow(/did not finish/);
        expect(h.track).not.toHaveBeenCalled();
    });
});
