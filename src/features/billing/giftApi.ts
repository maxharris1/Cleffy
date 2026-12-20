import type { Attest16Gate } from '@/features/auth/ageCheck';
import { CAPTCHA_FAILED } from '@/features/auth/authErrors';
import { getSupabase, requireSupabaseConfig } from '@/lib/supabase';

export type GiftTier = 'teacher' | 'personal';
export type GiftDeadState = 'used' | 'expired' | 'revoked' | 'invalid';

export type GiftPreview =
    | { kind: 'valid'; tier: GiftTier; days: number; email: string | null }
    | { kind: 'dead'; state: GiftDeadState }
    | { kind: 'rate_limited'; retryAfterSec: number | null }
    | { kind: 'failed' };

export type GiftAcceptResult =
    | { kind: 'ok'; tier: GiftTier; startsAt: string; endsAt: string; waiting: boolean; email?: string }
    | { kind: 'dead'; state: GiftDeadState }
    | { kind: 'wrong_account' }
    | { kind: 'not_eligible' }
    | { kind: 'sign_in_required' }
    | { kind: 'signup_required' }
    | { kind: 'refused'; message: string }
    | { kind: 'rate_limited'; retryAfterSec: number | null }
    | { kind: 'unknown'; cause: 'network' | 'unavailable' | 'malformed' };

export interface GiftCreate {
    password: string;
    ageGate: Attest16Gate;
    captchaToken: string | null;
}

export const BELOW_CONSENT_AGE = 'Sorry, you can’t make an account here. Nothing was saved.';
export const GIFT_CREATE_UNCERTAIN = 'We couldn’t confirm sign-up. Your account may already exist.';
export const GIFT_CREATE_ERROR = 'Could not create your account. Try again in a moment.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isGiftTier = (value: unknown): value is GiftTier => value === 'teacher' || value === 'personal';

const isDeadState = (value: unknown): value is GiftDeadState =>
    value === 'used' || value === 'expired' || value === 'revoked' || value === 'invalid';

const retryAfterFrom = (body: Record<string, unknown>): number | null => {
    const value = body['retry_after'];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
};

const callGiftAccept = async (
    payload: Record<string, unknown>,
    bearer: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> => {
    const { url, anonKey } = requireSupabaseConfig();
    const res = await fetch(`${url}/functions/v1/access-grant-accept`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            apikey: anonKey,
            Authorization: `Bearer ${bearer ?? anonKey}`,
        },
        body: JSON.stringify(payload),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
    });
    const raw: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isRecord(raw) ? raw : {} };
};

export const previewGift = async (token: string): Promise<GiftPreview> => {
    try {
        const { status, body } = await callGiftAccept({ action: 'preview', token }, null);
        if (status === 429) {
            return { kind: 'rate_limited', retryAfterSec: retryAfterFrom(body) };
        }
        if (status !== 200) {
            return { kind: 'failed' };
        }
        const state = body['state'];
        if (state === 'valid') {
            const tier = body['tier'];
            const days = body['days'];
            const email = body['email'];
            if (
                isGiftTier(tier) &&
                typeof days === 'number' &&
                Number.isInteger(days) &&
                days > 0 &&
                (email === null || typeof email === 'string')
            ) {
                return { kind: 'valid', tier, days, email };
            }
            return { kind: 'failed' };
        }
        if (isDeadState(state)) {
            return { kind: 'dead', state };
        }
        return { kind: 'failed' };
    } catch {
        return { kind: 'failed' };
    }
};

export const acceptGift = async (token: string, create?: GiftCreate): Promise<GiftAcceptResult> => {
    try {
        let bearer: string | null = null;
        let payload: Record<string, unknown> = { action: 'accept', token };
        if (create) {
            payload = {
                ...payload,
                password: create.password,
                age_gate: create.ageGate,
                ...(create.captchaToken ? { captchaToken: create.captchaToken } : {}),
            };
        } else {
            const { data } = await getSupabase().auth.getSession();
            bearer = data.session?.access_token || null;
        }
        const { status, body } = await callGiftAccept(payload, bearer);

        const error = body['error'];
        if (status === 503 && error === 'captcha_unavailable') {
            return { kind: 'refused', message: CAPTCHA_FAILED };
        }
        if (status >= 500 || error === 'unavailable') {
            return { kind: 'unknown', cause: 'unavailable' };
        }
        if (status === 200) {
            const tier = body['tier'];
            const startsAt = body['starts_at'];
            const endsAt = body['ends_at'];
            const waiting = body['waiting'];
            const email = body['email'];
            if (
                error === undefined &&
                isGiftTier(tier) &&
                typeof startsAt === 'string' &&
                typeof endsAt === 'string' &&
                Date.parse(endsAt) > Date.parse(startsAt) &&
                typeof waiting === 'boolean'
            ) {
                return {
                    kind: 'ok',
                    tier,
                    startsAt,
                    endsAt,
                    waiting,
                    ...(typeof email === 'string' && email.length > 0 ? { email } : {}),
                };
            }
            return { kind: 'unknown', cause: 'malformed' };
        }
        if (status === 429) {
            return { kind: 'rate_limited', retryAfterSec: retryAfterFrom(body) };
        }
        if ((status === 410 || status === 404) && isDeadState(error)) {
            return { kind: 'dead', state: error };
        }
        if (status === 409 && error === 'wrong_account') {
            return { kind: 'wrong_account' };
        }
        if (status === 403 && error === 'not_eligible') {
            return { kind: 'not_eligible' };
        }
        if (error === 'sign_in_required') {
            if (status === 401) {
                return { kind: 'signup_required' };
            }
            if (status === 409) {
                return { kind: 'sign_in_required' };
            }
        }
        if (status === 400 && error === 'weak_password') {
            const message = body['message'];
            return {
                kind: 'refused',
                message: typeof message === 'string' && message.length > 0 ? message : GIFT_CREATE_ERROR,
            };
        }
        if (status === 403 && error === 'below_consent_age') {
            return { kind: 'refused', message: BELOW_CONSENT_AGE };
        }
        if (status === 400 && error === 'age_check_missing') {
            return { kind: 'refused', message: GIFT_CREATE_ERROR };
        }
        if ((status === 400 || status === 403) && typeof error === 'string' && error.startsWith('captcha_')) {
            return { kind: 'refused', message: CAPTCHA_FAILED };
        }
        return { kind: 'unknown', cause: 'malformed' };
    } catch {
        return { kind: 'unknown', cause: 'network' };
    }
};
