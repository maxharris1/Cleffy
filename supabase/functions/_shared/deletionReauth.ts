/**
 * NO imports, like passwordPolicy.ts and accountDeletion.ts: Deno loads it with
 * the `.ts` extension and vitest without.
 */

export type ReauthMethod = { kind: 'none' } | { kind: 'password' } | { kind: 'fresh_oauth' };

export const REAUTH_MAX_AGE_SEC = 300;

export type FreshOAuthProvider = 'google' | 'azure';

const FRESH_OAUTH_PROVIDERS: readonly string[] = ['google', 'azure'] satisfies readonly FreshOAuthProvider[];

export const signsInOnlyWithGoogleOrAzure = (
    identityProviders: readonly string[],
): identityProviders is readonly FreshOAuthProvider[] =>
    identityProviders.length > 0 && identityProviders.every((provider) => FRESH_OAUTH_PROVIDERS.includes(provider));

export interface PasswordChallenge {
    userId: string | null;
    error: { status?: number } | null;
}

export interface DeletionReauthPorts {
    verifyPassword: (email: string, password: string) => Promise<PasswordChallenge>;
}

export type DeletionReauthResult =
    | { ok: true }
    | { ok: false; status: 400; code: 'password_required'; error: 'Enter your password to confirm' }
    | { ok: false; status: 403; code: 'reauthentication_failed'; error: 'That password is not correct.' }
    | {
          ok: false;
          status: 403;
          code: 'reauthentication_required';
          error: 'Sign in again to confirm it is you, then delete within 5 minutes.';
      }
    | { ok: false; status: 429; code: 'rate_limited'; error: 'Too many attempts. Wait a few minutes and try again.' }
    | {
          ok: false;
          status: 503;
          code: 'reauthentication_unavailable';
          error: 'We could not check your password just now, so nothing has been deleted. Please try again.';
          cause: NonNullable<PasswordChallenge['error']>;
      };

export const reauthMethodFor = (caller: {
    isAnonymous: boolean;
    userType: 'student' | null;
    identityProviders: readonly string[];
}): ReauthMethod => {
    if (caller.isAnonymous) return { kind: 'none' };
    if (caller.userType === 'student') return { kind: 'none' };
    if (signsInOnlyWithGoogleOrAzure(caller.identityProviders)) return { kind: 'fresh_oauth' };
    return { kind: 'password' };
};

const accessTokenPayload = (token: string): { amr?: unknown; iat?: unknown } | undefined => {
    const parts = token.split('.');
    const segment = parts.length === 3 ? parts[1] : undefined;
    if (segment === undefined || !/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
    try {
        const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
        return payload;
    } catch {
        return undefined;
    }
};

export const amrFromAccessToken = (token: string): unknown => accessTokenPayload(token)?.amr;

export const issuedAtFromAccessToken = (token: string): number | undefined => {
    const iat = accessTokenPayload(token)?.iat;
    return typeof iat === 'number' ? iat : undefined;
};

export const freshOAuthSignIn = (amr: unknown, nowSec: number): boolean =>
    Array.isArray(amr) &&
    amr.some((entry: unknown) => {
        if (typeof entry !== 'object' || entry === null) return false;
        const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
        if (method !== 'oauth' || typeof timestamp !== 'number' || !Number.isInteger(timestamp)) return false;
        const age = nowSec - timestamp;
        return age >= 0 && age <= REAUTH_MAX_AGE_SEC;
    });

export const checkDeletionReauth = async (
    caller: { userId: string; email: string | null; method: ReauthMethod; amr: unknown; nowSec: number },
    body: { password?: unknown },
    ports: DeletionReauthPorts,
): Promise<DeletionReauthResult> => {
    if (caller.method.kind === 'none') return { ok: true };
    if (caller.method.kind === 'fresh_oauth') {
        if (freshOAuthSignIn(caller.amr, caller.nowSec)) return { ok: true };
        return {
            ok: false,
            status: 403,
            code: 'reauthentication_required',
            error: 'Sign in again to confirm it is you, then delete within 5 minutes.',
        };
    }

    const password = typeof body.password === 'string' ? body.password : '';
    if (!caller.email || password.length === 0) {
        return { ok: false, status: 400, code: 'password_required', error: 'Enter your password to confirm' };
    }

    const challenge = await ports.verifyPassword(caller.email, password);
    if (challenge.error?.status === 429) {
        return {
            ok: false,
            status: 429,
            code: 'rate_limited',
            error: 'Too many attempts. Wait a few minutes and try again.',
        };
    }
    if (challenge.error && (!challenge.error.status || challenge.error.status >= 500)) {
        return {
            ok: false,
            status: 503,
            code: 'reauthentication_unavailable',
            error: 'We could not check your password just now, so nothing has been deleted. Please try again.',
            cause: challenge.error,
        };
    }
    if (challenge.error !== null || challenge.userId !== caller.userId) {
        return { ok: false, status: 403, code: 'reauthentication_failed', error: 'That password is not correct.' };
    }
    return { ok: true };
};
