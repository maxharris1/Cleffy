import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

type Result =
    | { kind: 'limited'; retryAfterSec: number }
    | { kind: 'pending' | 'unavailable' }
    | { kind: 'ready'; snapshot: unknown };

/** Undefined only when PostgREST did not dispatch the routine. A network
 * error may follow a committed reservation. Never retry it in this request. */
export const importPreflight = async (
    admin: Pick<SupabaseClient, 'rpc'>,
    user: string,
    limit: number,
    fileId: string,
    document: string,
): Promise<Result | undefined> => {
    try {
        const { data, error } = await admin.rpc('imslp_import_preflight', {
            p_user: user,
            p_limit: limit,
            p_file_id: fileId,
            p_document: document,
        });
        if (error?.code === 'PGRST202') return undefined;
        if (error) return { kind: 'unavailable' };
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
