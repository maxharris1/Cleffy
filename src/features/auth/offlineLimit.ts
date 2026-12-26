import type { Session } from '@supabase/supabase-js';

import type { AuthStorageIo } from '@/features/auth/authStorage';

/**
 * How long a stored sign-in opens the app without the auth server confirming
 * it. Past this, an app opened out of the server's reach starts signed out.
 *
 * Only the screen is withheld. The session, the cached scores and the queued
 * changes all stay on the device, so the account is back as soon as the server
 * answers its refresh, and its ink then uploads.
 */
export const OFFLINE_SESSION_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;

/** What this device has counted since the server last confirmed the stored account. */
const RECORD_KEY = 'cleffy:sign-in-confirmed';

/** `seen` is written at most this often: the auth client reads its session on every request. */
const COUNT_EVERY_MS = 60_000;

interface ConfirmedRecord {
    userId: string;
    /** Time counted since the confirmation. */
    ageMs: number;
    /** The device clock when `ageMs` was last brought up to date. */
    seen: number;
}

type LocalIo = Pick<AuthStorageIo, 'getLocal' | 'setLocal' | 'removeLocal'>;

const readRecord = (io: LocalIo, userId: string): ConfirmedRecord | null => {
    try {
        const record = JSON.parse(io.getLocal(RECORD_KEY) ?? 'null') as Partial<ConfirmedRecord> | null;
        return record?.userId === userId && Number.isFinite(record.ageMs) && Number.isFinite(record.seen)
            ? (record as ConfirmedRecord)
            : null;
    } catch {
        return null;
    }
};

const writeRecord = (io: LocalIo, record: ConfirmedRecord): void => io.setLocal(RECORD_KEY, JSON.stringify(record));

/** The auth server has just answered a sign-in or a refresh for this account. */
export const noteSignInConfirmed = (io: LocalIo, userId: string): void =>
    writeRecord(io, { userId, ageMs: 0, seen: Date.now() });

export const forgetSignInConfirmed = (io: LocalIo): void => io.removeLocal(RECORD_KEY);

/**
 * Whether the account has gone unconfirmed for longer than the limit.
 *
 * Time is added up between looks rather than taken as now minus then, so
 * setting the clock back loses only the time since the last look and the count
 * goes on from there. A clock set forward counts in full, right or wrong: the
 * next confirmation clears it.
 *
 * With no record (stored before this rule, or the record was lost) the count
 * starts from the access token's expiry, which the server set at its last
 * confirmation, at most a token's lifetime after it.
 */
export const offlineLimitPassed = (io: LocalIo, { user, expires_at }: Session): boolean => {
    const now = Date.now();
    const record = readRecord(io, user.id);
    const ageMs = record
        ? record.ageMs + Math.max(0, now - record.seen)
        : Math.max(0, now - (expires_at ? expires_at * 1000 : now));
    if (!record || now < record.seen || now - record.seen >= COUNT_EVERY_MS) {
        writeRecord(io, { userId: user.id, ageMs, seen: now });
    }
    return ageMs > OFFLINE_SESSION_LIMIT_MS;
};
