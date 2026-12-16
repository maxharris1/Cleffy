import { getSupabase, requireSupabaseConfig } from '@/lib/supabase';

export type GiftTier = 'teacher' | 'personal';
export type GiftDeadState = 'used' | 'expired' | 'revoked' | 'invalid';

export type GiftPreview =
    | { kind: 'valid'; tier: GiftTier; days: number; email: string | null }
    | { kind: 'dead'; state: GiftDeadState }
    | { kind: 'rate_limited'; retryAfterSec: number | null }
    | { kind: 'failed' };

export type GiftAcceptResult =
    | { kind: 'ok'; tier: GiftTier; startsAt: string; endsAt: string; waiting: boolean }
    | { kind: 'dead'; state: GiftDeadState }
    | { kind: 'wrong_account' }
    | { kind: 'not_eligible' }
    | { kind: 'sign_in_required' }
    | { kind: 'rate_limited'; retryAfterSec: number | null }
    | { kind: 'failed' };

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

export const acceptGift = async (token: string): Promise<GiftAcceptResult> => {
    try {
        const { data } = await getSupabase().auth.getSession();
        const bearer = data.session?.access_token || null;
        const { status, body } = await callGiftAccept({ action: 'accept', token }, bearer);

        if (status === 200) {
            const tier = body['tier'];
            const startsAt = body['starts_at'];
            const endsAt = body['ends_at'];
            const waiting = body['waiting'];
            if (
                isGiftTier(tier) &&
                typeof startsAt === 'string' &&
                startsAt.length > 0 &&
                typeof endsAt === 'string' &&
                endsAt.length > 0 &&
                typeof waiting === 'boolean'
            ) {
                return { kind: 'ok', tier, startsAt, endsAt, waiting };
            }
            return { kind: 'failed' };
        }
        if (status === 429) {
            return { kind: 'rate_limited', retryAfterSec: retryAfterFrom(body) };
        }
        const error = body['error'];
        if ((status === 410 || status === 404) && isDeadState(error)) {
            return { kind: 'dead', state: error };
        }
        if (status === 409 && error === 'wrong_account') {
            return { kind: 'wrong_account' };
        }
        if (status === 403 && error === 'not_eligible') {
            return { kind: 'not_eligible' };
        }
        if ((status === 401 || status === 409) && error === 'sign_in_required') {
            return { kind: 'sign_in_required' };
        }
        return { kind: 'failed' };
    } catch {
        return { kind: 'failed' };
    }
};
