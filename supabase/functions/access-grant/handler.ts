import type { AccessGrantInviteMail, AccessGrantTier } from '../_shared/billingOutbox.ts';
import { isPlausibleGuestEmail, normalizeGuestEmail } from '../_shared/guestEmail.ts';
import { CONTROL_BODY_MAX_BYTES, PAYLOAD_TOO_LARGE, type readCappedJsonObject } from '../_shared/readCappedJson.ts';

export type GrantState = 'link_sent' | 'opened' | 'waiting' | 'active' | 'ended' | 'expired' | 'revoked';

export interface GrantStateRow {
    revoked_at: string | null;
    accepted_at: string | null;
    opened_at: string | null;
    starts_at: string | null;
    ends_at: string | null;
    token_expires_at: string;
}

export interface GrantRow extends GrantStateRow {
    id: string;
    tier: AccessGrantTier;
    duration_days: number;
    note: string | null;
    created_at: string;
}

export interface CreateGrantInput {
    tokenHash: string;
    tier: AccessGrantTier;
    days: number;
    grantedBy: string;
    email: string | null;
    note: string | null;
    firstName: string | null;
}

export type RevokeGrantResult =
    | { ok: true; status: 'revoked' | 'already_revoked'; revokedAt: string }
    | { ok: true; status: 'not_found' }
    | { ok: false; message: string };

export interface AccessGrantDeps {
    secret: () => string | null;
    appUrl: () => string;
    now: () => number;
    randomToken: () => Uint8Array;
    secretsEqual: (received: string | null | undefined, expected: string | null | undefined) => Promise<boolean>;
    clientKey: (req: Request) => string;
    checkRateLimit: (
        key: string,
        limit: number,
        windowMs: number,
    ) => Promise<{ ok: true } | { ok: false; retryAfterSec: number }>;
    readJson: typeof readCappedJsonObject;
    createGrant: (
        input: CreateGrantInput,
    ) => Promise<{ ok: true; grantId: string; tokenExpiresAt: string } | { ok: false; message: string }>;
    listGrantsByEmail: (email: string) => Promise<{ ok: true; grants: GrantRow[] } | { ok: false; message: string }>;
    revokeGrant: (grantId: string) => Promise<RevokeGrantResult>;
    enqueueInviteMail: (grantId: string, payload: AccessGrantInviteMail) => Promise<void>;
    drainInBackground: () => void;
    logError: (code: string, err: unknown) => void;
}

export const BODY_MAX_BYTES = CONTROL_BODY_MAX_BYTES;
export const ACCESS_GRANT_RATE_LIMIT = { limit: 60, windowMs: 60_000 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

const json = (body: unknown, status = 200, extraHeaders?: Record<string, string>): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            ...extraHeaders,
        },
    });

export const base64url = (bytes: Uint8Array): string => {
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const sha256Hex = async (value: string): Promise<string> => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

export const deriveGrantState = (row: GrantStateRow, nowMs: number): GrantState => {
    if (row.revoked_at !== null) {
        return 'revoked';
    }
    if (row.accepted_at !== null) {
        const startsMs = row.starts_at !== null ? Date.parse(row.starts_at) : Number.NaN;
        const endsMs = row.ends_at !== null ? Date.parse(row.ends_at) : Number.NaN;
        if (Number.isFinite(startsMs) && startsMs > nowMs) {
            return 'waiting';
        }
        if (Number.isFinite(endsMs) && nowMs < endsMs) {
            return 'active';
        }
        return 'ended';
    }
    const expiresMs = Date.parse(row.token_expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
        return 'expired';
    }
    if (row.opened_at !== null) {
        return 'opened';
    }
    return 'link_sent';
};

const parseRoute = (pathname: string): 'base' | 'create' | 'revoke' | 'unknown' => {
    const trimmed = pathname.replace(/\/+$/, '');
    if (trimmed === '' || trimmed === '/access-grant' || trimmed.endsWith('/access-grant')) {
        return 'base';
    }
    if (trimmed === '/create' || trimmed.endsWith('/access-grant/create')) {
        return 'create';
    }
    if (trimmed === '/revoke' || trimmed.endsWith('/access-grant/revoke')) {
        return 'revoke';
    }
    return 'unknown';
};

const handleList = async (url: URL, deps: AccessGrantDeps): Promise<Response> => {
    const email = normalizeGuestEmail(url.searchParams.get('email') ?? '');
    if (!email || email.length > 254) {
        return json({ error: 'Missing email query parameter' }, 400);
    }

    const result = await deps.listGrantsByEmail(email);
    if (!result.ok) {
        deps.logError('access_grant_list_failed', new Error(result.message));
        return json({ error: 'Failed to list grants' }, 500);
    }

    const nowMs = deps.now();
    const grants = result.grants.map((row) => ({
        grant_id: row.id,
        tier: row.tier,
        days: row.duration_days,
        note: row.note,
        created_at: row.created_at,
        state: deriveGrantState(row, nowMs),
        starts_at: row.starts_at,
        ends_at: row.ends_at,
    }));

    return json({ grants }, 200);
};

const handleRevoke = async (body: Record<string, unknown>, deps: AccessGrantDeps): Promise<Response> => {
    const grantId = typeof body['grant_id'] === 'string' ? body['grant_id'].trim() : '';
    if (!UUID.test(grantId)) {
        return json({ error: 'Invalid grant_id' }, 400);
    }

    const result = await deps.revokeGrant(grantId);
    if (!result.ok) {
        deps.logError('access_grant_revoke_failed', new Error(result.message));
        return json({ error: 'Failed to revoke grant' }, 500);
    }
    if (result.status === 'not_found') {
        return json({ error: 'Grant not found' }, 404);
    }
    return json({ grant_id: grantId, revoked_at: result.revokedAt }, 200);
};

const handleCreate = async (body: Record<string, unknown>, deps: AccessGrantDeps): Promise<Response> => {
    let email: string | null = null;
    if (body['email'] !== undefined && body['email'] !== null) {
        if (typeof body['email'] !== 'string') {
            return json({ error: 'Invalid email' }, 400);
        }
        const normalized = normalizeGuestEmail(body['email']);
        if (normalized !== '') {
            if (!isPlausibleGuestEmail(normalized)) {
                return json({ error: 'Invalid email' }, 400);
            }
            email = normalized;
        }
    }

    let sendEmail = false;
    if (body['send_email'] !== undefined) {
        if (typeof body['send_email'] !== 'boolean') {
            return json({ error: 'Invalid send_email' }, 400);
        }
        sendEmail = body['send_email'];
    }
    if (sendEmail && !email) {
        return json({ error: 'email is required when send_email is true' }, 400);
    }

    const rawTier = body['tier'] ?? 'teacher';
    if (rawTier !== 'teacher' && rawTier !== 'personal') {
        return json({ error: 'Invalid tier' }, 400);
    }

    const days = body['days'];
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 730) {
        return json({ error: 'days must be an integer between 1 and 730' }, 400);
    }

    let note: string | null = null;
    if (body['note'] !== undefined && body['note'] !== null) {
        if (typeof body['note'] !== 'string') {
            return json({ error: 'Invalid note' }, 400);
        }
        const trimmed = body['note'].trim();
        if (trimmed.length > 500) {
            return json({ error: 'note must be at most 500 characters' }, 400);
        }
        note = trimmed || null;
    }

    let firstName: string | null = null;
    if (body['first_name'] !== undefined && body['first_name'] !== null) {
        if (typeof body['first_name'] !== 'string') {
            return json({ error: 'Invalid first_name' }, 400);
        }
        const trimmed = body['first_name'].trim();
        if (trimmed.length > 80) {
            return json({ error: 'first_name must be at most 80 characters' }, 400);
        }
        firstName = trimmed || null;
    }

    if (typeof body['granted_by'] !== 'string') {
        return json({ error: 'granted_by is required' }, 400);
    }
    const grantedBy = body['granted_by'].trim();
    if (!grantedBy || grantedBy.length > 200) {
        return json({ error: 'granted_by is required' }, 400);
    }

    const rawToken = deps.randomToken();
    if (rawToken.byteLength < 16) {
        deps.logError('access_grant_weak_token', new Error('token entropy must be at least 128 bits'));
        return json({ error: 'Failed to create grant' }, 500);
    }
    const token = base64url(rawToken);
    const tokenHash = await sha256Hex(token);

    const created = await deps.createGrant({
        tokenHash,
        tier: rawTier,
        days,
        grantedBy,
        email,
        note,
        firstName,
    });
    if (!created.ok) {
        deps.logError('access_grant_create_failed', new Error(created.message));
        return json({ error: 'Failed to create grant' }, 500);
    }

    const appUrl = deps.appUrl().trim().replace(/\/+$/, '');
    const link = `${appUrl}/gift#${token}`;

    if (sendEmail && email) {
        try {
            await deps.enqueueInviteMail(created.grantId, {
                grantId: created.grantId,
                email,
                firstName,
                tier: rawTier,
                days,
                link,
                tokenExpiresAt: created.tokenExpiresAt,
            });
        } catch (err) {
            deps.logError('access_grant_invite_enqueue_failed', err);
            return json({ error: 'Failed to queue invite email', grant_id: created.grantId }, 500);
        }
        deps.drainInBackground();
    }

    return json(
        {
            grant_id: created.grantId,
            link,
            token_expires_at: created.tokenExpiresAt,
        },
        201,
    );
};

export const handleAccessGrant = async (req: Request, deps: AccessGrantDeps): Promise<Response> => {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405);
    }

    const expectedSecret = deps.secret()?.trim() || '';
    if (!expectedSecret) {
        return json({ error: 'Service unavailable' }, 503);
    }

    const gate = await deps.checkRateLimit(
        `access-grant:ip:${deps.clientKey(req)}`,
        ACCESS_GRANT_RATE_LIMIT.limit,
        ACCESS_GRANT_RATE_LIMIT.windowMs,
    );
    if (!gate.ok) {
        return json({ error: 'Too many requests', retry_after: gate.retryAfterSec }, 429, {
            'Retry-After': String(gate.retryAfterSec),
        });
    }

    if (!(await deps.secretsEqual(req.headers.get('x-access-grant-secret'), expectedSecret))) {
        return json({ error: 'Unauthorized' }, 401);
    }

    const url = new URL(req.url);
    const route = parseRoute(url.pathname);

    if (req.method === 'GET') {
        if (route !== 'base') {
            return json({ error: 'Not found' }, 404);
        }
        return handleList(url, deps);
    }

    if (route === 'unknown') {
        return json({ error: 'Not found' }, 404);
    }

    const read = await deps.readJson(req, BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413 ? json(PAYLOAD_TOO_LARGE, 413) : json({ error: 'Invalid JSON body' }, 400);
    }
    const body = read.value;
    const rawAction = body['action'];

    if (route === 'revoke') {
        if (rawAction !== undefined && rawAction !== 'revoke') {
            return json({ error: 'Invalid action' }, 400);
        }
        return handleRevoke(body, deps);
    }
    if (route === 'create') {
        if (rawAction !== undefined && rawAction !== 'create') {
            return json({ error: 'Invalid action' }, 400);
        }
        return handleCreate(body, deps);
    }
    if (rawAction === 'revoke') {
        return handleRevoke(body, deps);
    }
    if (rawAction === undefined || rawAction === 'create') {
        return handleCreate(body, deps);
    }
    return json({ error: 'Invalid action' }, 400);
};
