import type { Entitlements } from './entitlements.ts';
import type { readCappedJson } from './readCappedJson.ts';
import type { RateLimitGate } from './rateLimit.ts';

/** call-ice (#940): short-lived ICE servers for a signed-in caller's lesson call. */

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type IceAnswer = { iceServers: IceServer[]; ttlSeconds: number; relay: boolean };
export type CallIceRequest = { rosterId: string };
export type RosterAccess = { teacherId: string; studentUserId: string; archived: boolean; revoked: boolean };
export type RosterAccessResult = { ok: true; row: RosterAccess | null } | { ok: false };

export const CALL_ICE_TTL_SEC = 14400;
export const CALL_ICE_RATE = { limit: 20, windowMs: 600_000 };
export const CALL_ICE_BODY_MAX_BYTES = 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CallIceDeps<C extends { userId: string } = { userId: string }> {
    enabled: () => boolean;
    json: (body: unknown, status?: number) => Response;
    options: () => Response;
    readJson: typeof readCappedJson;
    authenticate: (req: Request) => Promise<{ ok: true; caller: C } | { ok: false; response: Response }>;
    checkRateLimit: (key: string, limit: number, windowMs: number) => Promise<RateLimitGate>;
    /** ok: false signals a read failure (503); ok: true with row: null means no roster row (403). */
    rosterAccess: (caller: C, rosterId: string) => Promise<RosterAccessResult>;
    /** null: the read failed. */
    ownerEntitlements: (ownerId: string) => Promise<Entitlements | null>;
    iceServers: (req: CallIceRequest) => Promise<IceAnswer>;
}

const parseCallIceRequest = (raw: unknown): CallIceRequest | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length !== 1 || keys[0] !== 'rosterId') {
        return null;
    }
    return typeof obj.rosterId === 'string' && UUID.test(obj.rosterId) ? { rosterId: obj.rosterId } : null;
};

export const callIceEnabled = (env: (name: string) => string | undefined): boolean =>
    env('LESSON_CALL_ENABLED') === '1';

/** An Academy seat resolves to tier 'academy', so it counts the same as Teacher. */
export const callsAllowed = (ent: Pick<Entitlements, 'tier'>): boolean =>
    ent.tier === 'teacher' || ent.tier === 'academy';

export const handleCallIce = async <C extends { userId: string }>(
    req: Request,
    deps: CallIceDeps<C>,
): Promise<Response> => {
    const { json } = deps;
    if (!deps.enabled()) {
        return json({ error: 'disabled' }, 404);
    }
    if (req.method === 'OPTIONS') {
        return deps.options();
    }
    if (req.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405);
    }

    const auth = await deps.authenticate(req);
    if (!auth.ok) {
        return auth.response;
    }

    const gate = await deps.checkRateLimit(
        `call-ice:${auth.caller.userId}`,
        CALL_ICE_RATE.limit,
        CALL_ICE_RATE.windowMs,
    );
    if (!gate.ok) {
        const res = json({ error: 'rate_limited' }, 429);
        res.headers.set('Retry-After', String(gate.retryAfterSec));
        return res;
    }

    const read = await deps.readJson(req, CALL_ICE_BODY_MAX_BYTES);
    if (!read.ok) {
        return read.status === 413
            ? json({ error: 'Request body too large', code: 'payload_too_large' }, 413)
            : json({ error: 'bad_request' }, 400);
    }
    const parsed = parseCallIceRequest(read.value);
    if (!parsed) {
        return json({ error: 'bad_request' }, 400);
    }

    const access = await deps.rosterAccess(auth.caller, parsed.rosterId);
    if (!access.ok) {
        return json({ error: 'unavailable' }, 503);
    }
    const { row } = access;
    if (!row || row.archived) {
        return json({ error: 'forbidden' }, 403);
    }
    const allowed = auth.caller.userId === row.teacherId || (auth.caller.userId === row.studentUserId && !row.revoked);
    if (!allowed) {
        return json({ error: 'forbidden' }, 403);
    }

    const ent = await deps.ownerEntitlements(row.teacherId);
    if (!ent) {
        return json({ error: 'unavailable' }, 503);
    }
    if (!callsAllowed(ent)) {
        return json({ error: 'plan' }, 402);
    }

    return json(await deps.iceServers(parsed));
};

export const CLOUDFLARE_TIMEOUT_MS = 5000;

export const STUN_FALLBACK: IceAnswer = {
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    ttlSeconds: CALL_ICE_TTL_SEC,
    relay: false,
};

type IceSourceCode =
    'call_ice_turn_unconfigured' | 'call_ice_turn_http' | 'call_ice_turn_failed' | 'call_ice_turn_malformed';

export interface IceSourceDeps {
    env: (name: string) => string | undefined;
    fetch: typeof fetch;
    log: (err: Error, ctx: { code: IceSourceCode; status?: number; reason?: 'timeout' | 'network' }) => void;
    timeoutMs?: number;
}

const isUrls = (urls: unknown): boolean =>
    typeof urls === 'string' ||
    (Array.isArray(urls) && urls.length > 0 && urls.every((url) => typeof url === 'string'));

const isIceServer = (entry: unknown): entry is IceServer => {
    if (!entry || typeof entry !== 'object') return false;
    const { urls, username, credential } = entry as Record<string, unknown>;
    return (
        isUrls(urls) &&
        (username === undefined || typeof username === 'string') &&
        (credential === undefined || typeof credential === 'string')
    );
};

const relayServers = (body: unknown): IceServer[] | null => {
    const raw = body && typeof body === 'object' ? (body as Record<string, unknown>).iceServers : undefined;
    const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    if (!list.length || !list.every(isIceServer)) return null;
    return list.some((s) => s.username !== undefined && s.credential !== undefined) ? list : null;
};

/** Never throws: handleCallIce awaits it without a catch, so every failure becomes the STUN fallback. */
export const iceServersFor = async (deps: IceSourceDeps): Promise<IceAnswer> => {
    const fallback = (code: IceSourceCode, extra: { status?: number; reason?: 'timeout' | 'network' } = {}) => {
        deps.log(new Error(code), { code, ...extra });
        return structuredClone(STUN_FALLBACK);
    };
    const keyId = deps.env('CLOUDFLARE_TURN_KEY_ID')?.trim();
    const token = deps.env('CLOUDFLARE_TURN_API_TOKEN')?.trim();
    if (!keyId || !token) return fallback('call_ice_turn_unconfigured');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS);
    let text: string;
    try {
        const res = await deps.fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ ttl: CALL_ICE_TTL_SEC }),
                signal: controller.signal,
            },
        );
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return fallback('call_ice_turn_http', { status: res.status });
        }
        text = await res.text();
    } catch {
        return fallback('call_ice_turn_failed', { reason: controller.signal.aborted ? 'timeout' : 'network' });
    } finally {
        clearTimeout(timer);
    }

    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        body = null;
    }
    const iceServers = relayServers(body);
    if (!iceServers) return fallback('call_ice_turn_malformed');
    return { iceServers, ttlSeconds: CALL_ICE_TTL_SEC, relay: true };
};
