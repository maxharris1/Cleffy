import type { readCappedJson } from './readCappedJson.ts';
import type { RateLimitGate } from './rateLimit.ts';

/** call-ice (#940): short-lived ICE servers for a signed-in caller's lesson call. */

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type IceAnswer = { iceServers: IceServer[]; ttlSeconds: number; relay: boolean };
export type CallIceRequest = { scoreId: string; studentId: string };

export const CALL_ICE_TTL_SEC = 14400;
export const CALL_ICE_RATE = { limit: 20, windowMs: 600_000 };
export const CALL_ICE_BODY_MAX_BYTES = 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CallIceDeps {
    enabled: () => boolean;
    json: (body: unknown, status?: number) => Response;
    options: () => Response;
    readJson: typeof readCappedJson;
    authenticate: (
        req: Request,
    ) => Promise<{ ok: true; caller: { userId: string } } | { ok: false; response: Response }>;
    checkRateLimit: (key: string, limit: number, windowMs: number) => Promise<RateLimitGate>;
    iceServers: (req: CallIceRequest) => Promise<IceAnswer>;
}

export const callIceEnabled = (env: (name: string) => string | undefined): boolean =>
    env('LESSON_CALL_ENABLED') === '1';

export const handleCallIce = async (req: Request, deps: CallIceDeps): Promise<Response> => {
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
    const body = read.value && typeof read.value === 'object' ? (read.value as Record<string, unknown>) : {};
    const { scoreId, studentId } = body;
    if (typeof scoreId !== 'string' || !UUID.test(scoreId) || typeof studentId !== 'string' || !UUID.test(studentId)) {
        return json({ error: 'bad_request' }, 400);
    }

    return json(await deps.iceServers({ scoreId, studentId }));
};
