import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

type Result =
    | { kind: 'limited'; retryAfterSec: number }
    | { kind: 'pending' | 'unavailable' | 'denied' }
    | { kind: 'ready'; snapshot: unknown };

/**
 * Only after requireUser verified the same bearer with Auth and rejected
 * anonymous/student accounts. This check can only disable the optimization.
 * Stale, restricted and unfamiliar claims use caller-scoped SQL as before.
 * Never derive identity from this payload or send claims to the service RPC.
 */
export const canBatchAdmission = (req: Request, verifiedUser: string, projectUrl: string | undefined): boolean => {
    if (projectUrl !== 'https://qdbnlrgylelelvwbkvnm.supabase.co') return false;
    try {
        const parts = req.headers.get('authorization')?.match(/^Bearer [^.]+\.([a-zA-Z0-9_-]+)\.[^.]+$/);
        if (!parts?.[1]) return false;
        const claims = JSON.parse(atob(parts[1].replaceAll('-', '+').replaceAll('_', '/')));
        return (
            claims.sub === verifiedUser &&
            claims.role === 'authenticated' &&
            claims.is_anonymous === false &&
            claims.app_metadata?.user_type !== 'student'
        );
    } catch {
        return false;
    }
};

/** Undefined only when PostgREST did not dispatch the routine. A network
 * error may follow a committed reservation. Never retry it in this request. */
export const importPreflight = async (
    admin: Pick<SupabaseClient, 'rpc'>,
    user: string,
    limit: number,
    fileId: string,
    document: string,
    batchAdmission = false,
): Promise<Result | undefined> => {
    try {
        const { data: reply, error } = await admin.rpc(
            batchAdmission ? 'imslp_import_admission' : 'imslp_import_preflight',
            {
                p_user: user,
                p_limit: limit,
                p_file_id: fileId,
                p_document: document,
            },
        );
        if (error?.code === 'PGRST202') return undefined;
        if (error) return { kind: 'unavailable' };
        if (batchAdmission && reply?.eligible === false) return { kind: 'denied' };
        if (batchAdmission && reply?.eligible !== true) return { kind: 'unavailable' };
        const data = batchAdmission ? reply.preflight : reply;
        if (data?.rate?.ok === false) {
            const retry = data.rate.retryAfterSec;
            return { kind: 'limited', retryAfterSec: typeof retry === 'number' ? retry : 1 };
        }
        if (data?.rate?.ok !== true || typeof data.pending !== 'boolean') return { kind: 'unavailable' };
        if (data.pending) return { kind: 'pending' };
        return { kind: 'ready', snapshot: data.snapshot };
    } catch {
        return { kind: 'unavailable' };
    }
};
