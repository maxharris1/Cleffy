/**
 * The email one-time code on /register.
 *
 * Length and lifetime are the local auth config
 * (`supabase/config.toml` `[auth.email]` `otp_length` and `otp_expiry`).
 * The hosted project does not read that file; the form assumes the dashboard
 * matches it. A different hosted length would reject a real code.
 */

export const EMAIL_CODE_LENGTH = 6;

/** One hour, in milliseconds. Matches `otp_expiry = 3600`. */
export const EMAIL_CODE_LIFETIME_MS = 3_600_000;

const CLOCK_SKEW_MS = 5_000;

/** How long after the account appears we still treat an unconfirmed row as "just created". */
const FRESH_CREATE_MS = 60_000;

/** Digits only, so a code pasted as "123 456" is the six digits GoTrue mailed. */
export const normalizeEmailCode = (raw: string): string => raw.replace(/\D/g, '');

export const emailCodeProblem = (raw: string): string | null => {
    if (normalizeEmailCode(raw).length !== EMAIL_CODE_LENGTH) {
        return `Enter the ${EMAIL_CODE_LENGTH}-digit code from your email.`;
    }
    return null;
};

/**
 * Whether this auth user was created by the email-code request, rather than
 * an existing account signing in with a code.
 *
 * GoTrue's send answer hides which of those happened. The user on the
 * verified session does not: a new account's `created_at` falls inside the
 * code's lifetime, and `email_confirmed_at` is either the moment the code was
 * accepted or (when the project auto-confirms) the moment the account was
 * created. An older account's confirmation is already in the past, and an
 * account older than the code can live is not this sign-up.
 */
export const isNewEmailCodeSignUp = (
    user: { created_at?: string | null; email_confirmed_at?: string | null },
    nowMs: number,
): boolean => {
    const created = Date.parse(user.created_at ?? '');
    if (!Number.isFinite(created) || created > nowMs + CLOCK_SKEW_MS) {
        return false;
    }
    if (nowMs - created > EMAIL_CODE_LIFETIME_MS) {
        return false;
    }
    const confirmed = Date.parse(user.email_confirmed_at ?? '');
    if (!Number.isFinite(confirmed)) {
        return nowMs - created <= FRESH_CREATE_MS;
    }
    if (confirmed > nowMs + CLOCK_SKEW_MS) {
        return false;
    }
    const confirmedJustNow = nowMs - confirmed <= FRESH_CREATE_MS;
    const confirmedWhenCreated = Math.abs(confirmed - created) <= CLOCK_SKEW_MS;
    return confirmedJustNow || confirmedWhenCreated;
};
