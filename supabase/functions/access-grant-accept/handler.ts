import type * as PasswordPolicy from '../_shared/passwordPolicy.ts';
import type { checkRateLimit, clientKey } from '../_shared/rateLimit.ts';
import { isJsonObject, PAYLOAD_TOO_LARGE, type readCappedJson } from '../_shared/readCappedJson.ts';
import type { TurnstileVerdict } from '../_shared/turnstile.ts';

const BODY_MAX_BYTES = 4 * 1024;
const MAX_TOKEN_LENGTH = 256;
const PREVIEW_LIMIT = { limit: 60, windowMs: 10 * 60_000 };
const ACCEPT_LIMIT = { limit: 20, windowMs: 10 * 60_000 };
const CLOCK_SKEW_MS = 60_000;

export type GrantTier = 'teacher' | 'personal';
type GrantState = 'valid' | 'used' | 'expired' | 'revoked' | 'invalid';

export type GrantRecord = {
    id: string;
    email: string | null;
    tier: GrantTier;
    duration_days: number;
    token_expires_at: string;
    opened_at: string | null;
    accepted_at: string | null;
    revoked_at: string | null;
};

export type CallerAuth =
    | { kind: 'user'; userId: string; isAnonymous: boolean; userType: 'student' | null }
    | { kind: 'none' }
    | { kind: 'invalid' }
    | { kind: 'misconfigured' };

export type AcceptGrantErrorCode =
    'used' | 'expired' | 'revoked' | 'wrong_account' | 'invalid' | 'unauthorized' | 'unavailable';

export type AcceptGrantOutcome =
    | { ok: true; grant: { tier: GrantTier; starts_at: string; ends_at: string; accepted_at: string | null } }
    | { ok: false; reason: AcceptGrantErrorCode };

type FindGrantResult = { ok: true; grant: GrantRecord | null } | { ok: false };
type PreviewResponse =
    | { state: 'valid'; tier: GrantTier; days: number; email: string | null }
    | { state: Exclude<GrantState, 'valid'>; tier: null; days: null; email: null };
type AcceptResponse = { tier: GrantTier; starts_at: string; ends_at: string; waiting: boolean; email?: string };
type CreateUserResult =
    { ok: true; userId: string } | { ok: false; reason: 'email_exists' | 'weak_password' | 'failed' };

export interface AccessGrantAcceptDeps {
    json: (body: unknown, status?: number) => Response;
    options: () => Response;
    readJson: typeof readCappedJson;
    clientKey: typeof clientKey;
    checkRateLimit: typeof checkRateLimit;
    findGrant: (tokenHash: string) => Promise<FindGrantResult>;
    markOpened: (grantId: string) => Promise<void>;
    resolveCaller: (req: Request) => Promise<CallerAuth>;
    acceptGrant: (tokenHash: string, userId: string) => Promise<AcceptGrantOutcome>;
    wasEmailed: (grantId: string) => Promise<boolean | null>;
    emailTaken: (email: string) => Promise<boolean | null>;
    ageGateProblem: (gate: Record<string, unknown>) => Promise<string | null>;
    password: Pick<typeof PasswordPolicy, 'passwordProblem' | 'passwordProblemMessage'>;
    verifyCaptcha: (req: Request, body: Record<string, unknown>) => Promise<TurnstileVerdict>;
    createUser: (args: {
        email: string;
        password: string;
        ageGate: Record<string, unknown>;
    }) => Promise<CreateUserResult>;
    deleteUser: (userId: string) => Promise<void>;
    now?: () => number;
}

const ACCEPT_ERROR_STATUS: Record<AcceptGrantErrorCode, number> = {
    used: 410,
    expired: 410,
    revoked: 410,
    wrong_account: 409,
    invalid: 404,
    unauthorized: 401,
    unavailable: 503,
};

const DEFINITE_REFUSALS: ReadonlySet<AcceptGrantErrorCode> = new Set([
    'used',
    'expired',
    'revoked',
    'wrong_account',
    'invalid',
]);

const grantTokenHash = async (token: string): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const resolveGrantState = (grant: GrantRecord, nowMs: number): Exclude<GrantState, 'invalid'> => {
    if (grant.revoked_at !== null) return 'revoked';
    if (grant.accepted_at !== null) return 'used';
    return Date.parse(grant.token_expires_at) <= nowMs ? 'expired' : 'valid';
};

const acceptErrorFromCode = (code: unknown): AcceptGrantErrorCode | null => {
    switch (code) {
        case 'grant_already_used':
            return 'used';
        case 'grant_expired':
            return 'expired';
        case 'grant_revoked':
            return 'revoked';
        case 'grant_email_mismatch':
            return 'wrong_account';
        case 'grant_not_found':
            return 'invalid';
        case 'user_not_found':
            return 'unauthorized';
        default:
            return null;
    }
};

const parseErrorDetailCode = (details: string): unknown => {
    try {
        const parsed = JSON.parse(details) as { code?: unknown } | null;
        return parsed?.code;
    } catch {
        return null;
    }
};

export const mapAcceptRpcError = (
    error: { details?: string | null; message?: string | null } | null,
): AcceptGrantErrorCode => {
    const detailCode = error?.details ? acceptErrorFromCode(parseErrorDetailCode(error.details)) : null;
    return detailCode ?? acceptErrorFromCode(error?.message) ?? 'unavailable';
};

const isWaiting = (startsAt: string, acceptedAt: string | null, nowMs: number): boolean => {
    const startsMs = Date.parse(startsAt);
    if (Number.isNaN(startsMs)) return false;
    if (acceptedAt !== null) {
        const acceptedMs = Date.parse(acceptedAt);
        if (!Number.isNaN(acceptedMs)) {
            if (startsMs <= acceptedMs) return false;
            return startsMs > nowMs;
        }
    }
    return startsMs > nowMs + CLOCK_SKEW_MS;
};

const isValidToken = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_LENGTH;

const handlePreview = async (
    req: Request,
    body: Record<string, unknown>,
    deps: AccessGrantAcceptDeps,
): Promise<Response> => {
    const { json } = deps;
    const gate = await deps.checkRateLimit(
        `access-grant-preview:ip:${deps.clientKey(req)}`,
        PREVIEW_LIMIT.limit,
        PREVIEW_LIMIT.windowMs,
    );
    if (!gate.ok) {
        return json({ error: 'rate_limited', retry_after: gate.retryAfterSec }, 429);
    }

    const emptyPreview = (state: Exclude<GrantState, 'valid'>) =>
        json({ state, tier: null, days: null, email: null } satisfies PreviewResponse);
    const token = body['token'];
    if (!isValidToken(token)) {
        return emptyPreview('invalid');
    }
    const found = await deps.findGrant(await grantTokenHash(token));
    if (!found.ok) return json({ error: 'unavailable' }, 503);

    const { grant } = found;
    if (!grant) return emptyPreview('invalid');
    const state = resolveGrantState(grant, (deps.now ?? Date.now)());
    if (state !== 'valid') return emptyPreview(state);

    if (grant.opened_at === null) {
        await deps.markOpened(grant.id);
    }
    return json({ state, tier: grant.tier, days: grant.duration_days, email: grant.email } satisfies PreviewResponse);
};

const respondAccepted = (result: AcceptGrantOutcome, deps: AccessGrantAcceptDeps, email?: string): Response => {
    if (!result.ok) return deps.json({ error: result.reason }, ACCEPT_ERROR_STATUS[result.reason]);

    const { tier, starts_at, ends_at, accepted_at } = result.grant;
    const waiting = isWaiting(starts_at, accepted_at, (deps.now ?? Date.now)());
    return deps.json({ tier, starts_at, ends_at, waiting, ...(email && { email }) } satisfies AcceptResponse);
};

const handleSignedOutAccept = async (
    req: Request,
    body: Record<string, unknown>,
    tokenHash: string,
    deps: AccessGrantAcceptDeps,
): Promise<Response> => {
    const { json } = deps;
    const found = await deps.findGrant(tokenHash);
    if (!found.ok) return json({ error: 'unavailable' }, 503);
    const { grant } = found;
    if (!grant) return json({ error: 'invalid' }, 404);
    const state = resolveGrantState(grant, (deps.now ?? Date.now)());
    if (state !== 'valid') return json({ error: state }, ACCEPT_ERROR_STATUS[state]);

    if (grant.email === null) return json({ error: 'sign_in_required' }, 401);
    const sent = await deps.wasEmailed(grant.id);
    if (sent === null) return json({ error: 'unavailable' }, 503);
    if (!sent) return json({ error: 'sign_in_required' }, 401);

    const taken = await deps.emailTaken(grant.email);
    if (taken === null) return json({ error: 'unavailable' }, 503);
    if (taken) return json({ error: 'sign_in_required' }, 409);

    const ageGate = body['age_gate'];
    if (!isJsonObject(ageGate)) return json({ error: 'age_check_missing' }, 400);
    const problem = await deps.ageGateProblem(ageGate);
    if (problem === 'unknown') return json({ error: 'unavailable' }, 503);
    if (problem === 'below_consent_age') return json({ error: problem }, 403);
    if (problem !== null) return json({ error: 'age_check_missing' }, 400);

    const password = typeof body['password'] === 'string' ? body['password'] : '';
    const weak = deps.password.passwordProblem(password);
    if (weak) {
        return json({ error: 'weak_password', message: deps.password.passwordProblemMessage(weak) }, 400);
    }

    const verdict = await deps.verifyCaptcha(req, body);
    if (!verdict.ok) return json({ error: verdict.code }, verdict.status);

    const created = await deps.createUser({ email: grant.email, password, ageGate });
    if (!created.ok) {
        if (created.reason === 'email_exists') return json({ error: 'sign_in_required' }, 409);
        if (created.reason === 'weak_password') {
            return json({ error: 'weak_password', message: 'That password was refused. Choose a different one.' }, 400);
        }
        return json({ error: 'unavailable' }, 502);
    }

    const result = await deps.acceptGrant(tokenHash, created.userId);
    if (!result.ok && DEFINITE_REFUSALS.has(result.reason)) await deps.deleteUser(created.userId);
    return respondAccepted(result, deps, grant.email);
};

const handleAccept = async (
    req: Request,
    body: Record<string, unknown>,
    deps: AccessGrantAcceptDeps,
): Promise<Response> => {
    const { json } = deps;
    const caller = await deps.resolveCaller(req);
    if (caller.kind === 'misconfigured') return json({ error: 'unavailable' }, 503);
    if (caller.kind === 'invalid') return json({ error: 'unauthorized' }, 401);
    if (caller.kind === 'user' && caller.userType === 'student') return json({ error: 'not_eligible' }, 403);

    const signedIn = caller.kind === 'user' && !caller.isAnonymous ? caller : null;
    const key = signedIn ? `user:${signedIn.userId}` : `ip:${deps.clientKey(req)}`;
    const gate = await deps.checkRateLimit(`access-grant-accept:${key}`, ACCEPT_LIMIT.limit, ACCEPT_LIMIT.windowMs);
    if (!gate.ok) return json({ error: 'rate_limited', retry_after: gate.retryAfterSec }, 429);

    const token = body['token'];
    if (!isValidToken(token)) return json({ error: 'invalid' }, 404);
    const tokenHash = await grantTokenHash(token);
    if (!signedIn) return handleSignedOutAccept(req, body, tokenHash, deps);
    return respondAccepted(await deps.acceptGrant(tokenHash, signedIn.userId), deps);
};

export const handleAccessGrantAccept = async (req: Request, deps: AccessGrantAcceptDeps): Promise<Response> => {
    const { json } = deps;
    if (req.method === 'OPTIONS') return deps.options();
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const read = await deps.readJson(req, BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413 ? json(PAYLOAD_TOO_LARGE, 413) : json({ error: 'bad_request' }, 400);
    }
    if (!isJsonObject(read.value)) {
        return json({ error: 'bad_request' }, 400);
    }

    const action = read.value['action'];
    if (action === 'preview') return handlePreview(req, read.value, deps);
    if (action === 'accept') return handleAccept(req, read.value, deps);
    return json({ error: 'bad_request' }, 400);
};
