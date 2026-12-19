import { getSupabase, requireSupabaseConfig } from '@/lib/supabase';

export type CallIceRequest = { scoreId: string; studentId: string };
export type CallIceFailureReason = 'plan' | 'access' | 'disabled';
export type CallIceAnswer = { iceServers: RTCIceServer[]; ttlSeconds: number; relay: boolean };
export type CallIceResult = ({ ok: true } & CallIceAnswer) | { ok: false; reason: CallIceFailureReason };
export type FetchCallIceOptions = { timeoutMs?: number; signal?: AbortSignal };

export const STUN_ONLY_ICE_SERVERS: readonly RTCIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
export const STUN_FALLBACK_TTL_SEC = 14400;
export const CALL_ICE_TIMEOUT_MS = 5000;

const FAILURE_BY_STATUS: Partial<Record<number, CallIceFailureReason>> = {
    401: 'access',
    402: 'plan',
    403: 'access',
    404: 'disabled',
};

const stunFallback = (): CallIceResult => ({
    ok: true,
    iceServers: STUN_ONLY_ICE_SERVERS.map((server) => ({ ...server })),
    ttlSeconds: STUN_FALLBACK_TTL_SEC,
    relay: false,
});

const isUrl = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const parseIceServer = (entry: unknown): RTCIceServer | null => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const { urls, username, credential } = entry as Record<string, unknown>;
    const validUrls = isUrl(urls) || (Array.isArray(urls) && urls.length > 0 && urls.every(isUrl));
    if (!validUrls) return null;
    if (username !== undefined && typeof username !== 'string') return null;
    if (credential !== undefined && typeof credential !== 'string') return null;
    return {
        urls: Array.isArray(urls) ? [...(urls as string[])] : (urls as string),
        ...(username === undefined ? {} : { username }),
        ...(credential === undefined ? {} : { credential }),
    };
};

const parseIceAnswer = (body: unknown): CallIceAnswer | null => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const { iceServers, ttlSeconds, relay } = body as Record<string, unknown>;
    if (!Array.isArray(iceServers) || iceServers.length === 0) return null;
    if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return null;
    if (typeof relay !== 'boolean') return null;
    const servers = iceServers.map(parseIceServer);
    if (servers.some((server) => server === null)) return null;
    return { iceServers: servers as RTCIceServer[], ttlSeconds, relay };
};

/**
 * Resolves the ICE servers for a lesson call. A plan, access (including signed out)
 * or disabled refusal stops the call; any other failure (network, timeout, 5xx, malformed answer)
 * falls back to STUN only so a direct connection can still be tried. A caller's
 * own `signal` abort rejects instead, so teardown is never mistaken for a fallback.
 */
export const fetchCallIce = async (
    request: CallIceRequest,
    options: FetchCallIceOptions = {},
): Promise<CallIceResult> => {
    const { signal } = options;
    const { data } = await getSupabase().auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) return { ok: false, reason: 'access' };
    const { url, anonKey } = requireSupabaseConfig();
    signal?.throwIfAborted();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? CALL_ICE_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    try {
        const res = await fetch(`${url}/functions/v1/call-ice`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                apikey: anonKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ scoreId: request.scoreId, studentId: request.studentId }),
            signal: controller.signal,
        });
        const reason = FAILURE_BY_STATUS[res.status];
        if (reason) return { ok: false, reason };
        if (!res.ok) return stunFallback();
        const answer = parseIceAnswer(await res.json());
        return answer ? { ok: true, ...answer } : stunFallback();
    } catch (error) {
        if (signal?.aborted) throw error;
        return stunFallback();
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
    }
};
