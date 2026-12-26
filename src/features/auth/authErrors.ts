import { PASSWORD_HINT } from '../../../supabase/functions/_shared/passwordPolicy';

/** Friendly copy for common Supabase Auth failures. */

const INVALID_CREDENTIALS = 'Email or password is incorrect.';
const USER_EXISTS = 'An account with this email already exists. Try signing in.';
const RATE_LIMITED = 'Too many attempts. Try again later.';
const LINK_EXPIRED = 'This link has expired. Request a new one.';
// The server's refusal of a password the form let through — which should only
// happen when the hosted policy and passwordPolicy.ts have drifted apart, or
// the password is in a breach corpus (see weakPasswordMessage).
const WEAK_PASSWORD = `That password is too weak. ${PASSWORD_HINT}`;
const PWNED_PASSWORD = 'That password has appeared in a data breach. Choose a different one.';
const SAME_PASSWORD = 'Choose a password different from your current one.';
/**
 * GoTrue refusing the Turnstile token rather than the credential beside it.
 *
 * It answers `captcha_failed` for a token that is absent, expired, forged or
 * already redeemed — a token is single-use, and GoTrue redeems it BEFORE it
 * looks at the password, so this is also what a retry with the same token gets.
 * Without an entry here it fell through to each form's fallback ("Could not
 * sign in.", "Could not send the reset link."), which points at the wrong
 * thing: nothing the user typed is wrong, and the fix is a fresh challenge.
 * Every form that renders a widget remounts it on a failed submit, so the
 * challenge they are being asked to redo is already waiting.
 */
export const CAPTCHA_FAILED = 'That “I’m human” check didn’t go through. Try it again.';
/**
 * The error a brand-new account hits, and the reason it needed its own copy.
 *
 * Production turned sign-up confirmation on (`mailer_autoconfirm = false`) with
 * `mailer_allow_unverified_email_sign_ins` off, so somebody who signs up and
 * then logs in before opening the email gets `email_not_confirmed`. Before
 * that flip this path did not exist at all; now it is the single most likely
 * failure a new user meets, and with no entry here it fell through to
 * LoginPage's "Could not sign in." — indistinguishable from a wrong password,
 * with nothing to tell them the email was the thing they had missed.
 *
 * Points at the confirmation email, not at the password, and names the resend
 * because the link expires after an hour (`mailer_otp_exp = 3600`).
 */
const EMAIL_NOT_CONFIRMED =
    'Confirm your email address first — open the link in the email we sent you, then log in. Links expire after an hour; you can send a new one below.';

/**
 * The before_user_created hook's two refusals
 * (supabase/migrations/20261021120000_consent_age.sql), passed through as the
 * hook words them. The first means this page skipped the age screen (an old
 * cached build); the second that the server's consent-age table is stricter
 * than the one this build checked against.
 */
const AGE_CHECK_MISSING = 'Sign-up needs the age check first. Reload the page and try again.';
const BELOW_CONSENT_AGE = 'Sorry, you can’t create a Cleffy account.';
/**
 * GoTrue reports the Google provider off, or signInWithOAuth did not return
 * an authorize URL. Shown on the page the person is already on: opening that
 * URL is how a disabled provider turns into a raw JSON error page.
 */
export const GOOGLE_SIGN_IN_UNAVAILABLE = 'Google sign-in isn’t available yet. Use your email and password.';
/** The settings request never answered. Distinct from "the provider is off". */
export const GOOGLE_SIGN_IN_UNREACHABLE = 'Could not reach Google sign-in. Check your connection and try again.';
/** The person closed Google's account picker, or GoTrue reported access_denied with no other reason. */
export const GOOGLE_SIGN_IN_CANCELLED = 'Google sign-in was cancelled.';

/** Closed map of Auth API `error.code` → product copy. */
const BY_CODE: Readonly<Record<string, string>> = {
    invalid_credentials: INVALID_CREDENTIALS,
    email_not_confirmed: EMAIL_NOT_CONFIRMED,
    user_already_exists: USER_EXISTS,
    over_email_send_rate_limit: RATE_LIMITED,
    over_request_rate_limit: RATE_LIMITED,
    otp_expired: LINK_EXPIRED,
    same_password: SAME_PASSWORD,
    captcha_failed: CAPTCHA_FAILED,
};

/**
 * Legacy / URL `error_description` strings that lack a machine code.
 * Kept small and ordered; prefer adding to BY_CODE when Auth exposes a code.
 */
const BY_MESSAGE: readonly { pattern: RegExp; message: string }[] = [
    { pattern: /invalid login credentials/i, message: INVALID_CREDENTIALS },
    { pattern: /user already registered|already been registered/i, message: USER_EXISTS },
    { pattern: /email rate limit|rate limit|too many requests/i, message: RATE_LIMITED },
    {
        pattern: /email link is invalid or has expired|token has expired|one-time token not found/i,
        message: LINK_EXPIRED,
    },
    // GoTrue phrases the captcha refusal 'captcha protection: request
    // disallowed (…)', and sends `captcha_failed` with it — BY_CODE answers it
    // normally, and this is the codeless shape.
    { pattern: /captcha protection|captcha verification/i, message: CAPTCHA_FAILED },
    // GoTrue does send `email_not_confirmed` with this one, so BY_CODE above is
    // what normally answers it. The pattern is here for the codeless shape the
    // same refusal takes when it arrives as a redirect `error_description`
    // rather than as a thrown AuthApiError — the form of error authUrlError.ts
    // reads out of the address bar, which carries only a sentence.
    { pattern: /email not confirmed/i, message: EMAIL_NOT_CONFIRMED },
    { pattern: /needs the age check first/i, message: AGE_CHECK_MISSING },
    { pattern: /can[’']t create a Cleffy account/i, message: BELOW_CONSENT_AGE },
    // These sit last. An expired email link is also `error=access_denied`, but
    // its description matches the link-expired pattern above, and that code
    // wins when error_code is otp_expired. A bare access_denied (the person
    // closed Google) has nothing more specific to say.
    {
        pattern: /provider is not enabled|unsupported provider|missing oauth secret|missing oauth client id/i,
        message: GOOGLE_SIGN_IN_UNAVAILABLE,
    },
    { pattern: /cancell?ed|access_denied/i, message: GOOGLE_SIGN_IN_CANCELLED },
];

const readAuthFields = (err: unknown): { code: string; message: string } => {
    if (typeof err === 'string') {
        return { code: '', message: err };
    }
    if (err instanceof Error) {
        const withCode = err as Error & { code?: unknown };
        const code = typeof withCode.code === 'string' ? withCode.code : '';
        return { code, message: err.message };
    }
    if (err && typeof err === 'object') {
        const record = err as { code?: unknown; message?: unknown; error_code?: unknown };
        const code =
            typeof record.code === 'string'
                ? record.code
                : typeof record.error_code === 'string'
                  ? record.error_code
                  : '';
        const message = typeof record.message === 'string' ? record.message : '';
        return { code, message };
    }
    return { code: '', message: '' };
};

/**
 * AuthWeakPasswordError carries WHY in `reasons` ('length', 'characters',
 * 'pwned'). A breached password meets every rule the hint states, so repeating
 * the hint at it would be a refusal nobody can act on.
 */
const weakPasswordMessage = (err: unknown): string | null => {
    const reasons = err && typeof err === 'object' ? (err as { reasons?: unknown }).reasons : undefined;
    return Array.isArray(reasons) && reasons.includes('pwned') ? PWNED_PASSWORD : null;
};

const CODE_REJECTED = 'That code is wrong or has expired. Request a new one.';

/**
 * Copy for the email-code step.
 *
 * GoTrue reports a wrong code and an expired one as the same `otp_expired`
 * ("Token has expired or is invalid"), which `mapAuthError` words as a dead
 * link. On this step the thing in the email is a code, so the sentence says so.
 * Everything else (rate limit, captcha, age gate) keeps the shared wording.
 */
export const mapEmailCodeError = (err: unknown): string => {
    const { code, message } = readAuthFields(err);
    if (
        code === 'otp_expired' ||
        /token has expired|one-time token not found|email link is invalid or has expired/i.test(message)
    ) {
        return CODE_REJECTED;
    }
    return mapAuthError(err, 'Could not check that code.');
};

/**
 * Map a thrown Auth error or auth-redirect `error_description` string to
 * user-facing text. Unknown errors use `fallback` (no raw vendor passthrough).
 */
export const mapAuthError = (err: unknown, fallback = 'Something went wrong.'): string => {
    const { code, message } = readAuthFields(err);
    if (code === 'weak_password') {
        return weakPasswordMessage(err) ?? WEAK_PASSWORD;
    }
    if (code && BY_CODE[code]) {
        return BY_CODE[code];
    }
    for (const { pattern, message: mapped } of BY_MESSAGE) {
        if (pattern.test(message)) {
            return mapped;
        }
    }
    return fallback;
};

/**
 * Whether a failed sign-in was "this account exists, with this password, but
 * the address has not been confirmed" — which is the one sign-in failure the
 * login page may offer a resend against.
 *
 * Safe to act on visibly: GoTrue checks the password BEFORE the confirmation
 * flag, so `email_not_confirmed` reaches nobody who does not already hold the
 * credential. A wrong password on an unconfirmed account is the usual
 * `invalid_credentials`, and this stays false.
 */
export const isEmailNotConfirmed = (err: unknown): boolean => {
    const { code, message } = readAuthFields(err);
    return code === 'email_not_confirmed' || (!code && /email not confirmed/i.test(message));
};

const RESET_RATE_LIMITED = 'Too many requests right now. Wait a few minutes, then try again.';
const RESET_INVALID_EMAIL = 'Enter a valid email address.';
const RESET_UNREACHABLE = 'Could not reach Cleffy. Check your connection and try again.';

/**
 * What the forgot-password form may say about a failed reset request — or
 * null, meaning "show the same neutral confirmation as a success".
 *
 * GoTrue's /recover validates the address, looks the account up, and answers
 * an unknown address with a plain 200 straight away; everything after the
 * lookup runs only for addresses that HAVE an account. Any error raised there
 * must therefore look like that 200, or the form becomes a way to test which
 * addresses have accounts. That covers every over_email_send_rate_limit (the
 * per-address resend limit and the project-wide email-send cap alike — an
 * attacker can use the cap up, and then only real accounts would hear "wait"),
 * email_address_invalid / email_address_not_authorized (raised when the mail
 * is sent), a bare 429 without a code we can place, and any failure to send.
 * What may still be said is what is decided before the lookup, alike for
 * every address:
 *  * over_request_rate_limit — the per-IP limiter in front of /recover —
 *    so the person knows to wait;
 *  * validation_failed — a malformed address, from the request validation;
 *  * captcha_failed — GoTrue verifies the token at the top of the request,
 *    before it has looked at anything about the address. Saying it is also the
 *    only way these forms can be honest once Turnstile is on: a captcha
 *    refusal sends NO mail, so swallowing it would show "check your email" to
 *    someone who will never get one, and the fix (solve the challenge again)
 *    is one nobody can guess from a neutral success screen;
 *  * no answer at all: offline, or the service down (502/503). Not a 504:
 *    a gateway timeout can be a slow mail send, which only accounts reach.
 * The success screen's "try again" covers what a real user needs otherwise.
 */
const mailRequestProblem = (err: unknown): string | null => {
    const { code, message } = readAuthFields(err);
    const record = err && typeof err === 'object' ? (err as { name?: unknown; status?: unknown }) : {};
    if (code === 'over_request_rate_limit') {
        return RESET_RATE_LIMITED;
    }
    if (code === 'captcha_failed' || (!code && /captcha protection|captcha verification/i.test(message))) {
        return CAPTCHA_FAILED;
    }
    if (code === 'validation_failed' || (!code && /unable to validate email/i.test(message))) {
        return RESET_INVALID_EMAIL;
    }
    if (record.name === 'AuthRetryableFetchError' && record.status !== 504) {
        return RESET_UNREACHABLE;
    }
    return null;
};

export const passwordResetProblem = (err: unknown): string | null => mailRequestProblem(err);

/**
 * The same rule for the sign-up confirmation resend, and for the same reason.
 *
 * GoTrue's /resend does not answer every address alike: an address with no
 * pending confirmation, or one already confirmed, is refused where an address
 * with a pending one is accepted. So a resend button that reported its failures
 * would answer "does this address have an unconfirmed account?" — the same
 * question the forgot-password form is careful not to answer, asked about a
 * narrower and more interesting set of addresses.
 *
 * On the sign-up screen the caller already knows the address (it was typed into
 * the form a moment ago), so there is nothing to learn there. Holding the line
 * anyway costs nothing, and means the button can be put anywhere — the login
 * page's `email_not_confirmed` notice included — without the question being
 * re-opened at each new site.
 */
export const confirmationResendProblem = (err: unknown): string | null => mailRequestProblem(err);
