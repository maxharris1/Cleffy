import type { checkRateLimit, clientKey } from '../_shared/rateLimit.ts';
import { isJsonObject, PAYLOAD_TOO_LARGE, type readCappedJson } from '../_shared/readCappedJson.ts';

const BODY_MAX_BYTES = 4 * 1024;
const MAX_TOKEN_LENGTH = 256;
const PREVIEW_LIMIT = { limit: 60, windowMs: 10 * 60_000 };

type GrantTier = 'teacher' | 'personal';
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

type FindGrantResult = { ok: true; grant: GrantRecord | null } | { ok: false };
type PreviewResponse =
    | { state: 'valid'; tier: GrantTier; days: number; email: string | null }
    | { state: Exclude<GrantState, 'valid'>; tier: null; days: null; email: null };

export interface AccessGrantAcceptDeps {
    json: (body: unknown, status?: number) => Response;
    options: () => Response;
    readJson: typeof readCappedJson;
    clientKey: typeof clientKey;
    checkRateLimit: typeof checkRateLimit;
    findGrant: (tokenHash: string) => Promise<FindGrantResult>;
    markOpened: (grantId: string) => Promise<void>;
    now?: () => number;
}

const grantTokenHash = async (token: string): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const resolveGrantState = (grant: GrantRecord, nowMs: number): Exclude<GrantState, 'invalid'> => {
    if (grant.revoked_at !== null) return 'revoked';
    if (grant.accepted_at !== null) return 'used';
    return Date.parse(grant.token_expires_at) <= nowMs ? 'expired' : 'valid';
};

export const handleAccessGrantAccept = async (req: Request, deps: AccessGrantAcceptDeps): Promise<Response> => {
    const { json } = deps;
    if (req.method === 'OPTIONS') return deps.options();
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const read = await deps.readJson(req, BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413 ? json(PAYLOAD_TOO_LARGE, 413) : json({ error: 'bad_request' }, 400);
    }
    if (!isJsonObject(read.value) || read.value['action'] !== 'preview') {
        return json({ error: 'bad_request' }, 400);
    }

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
    const token = read.value['token'];
    if (typeof token !== 'string' || !token.length || token.length > MAX_TOKEN_LENGTH) {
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
