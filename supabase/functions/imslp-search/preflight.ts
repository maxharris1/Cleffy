import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export interface LocalSearchRow {
    page_title?: string;
    page_id?: number;
    categories?: string[];
    touched?: string | null;
}

type Result =
    | { kind: 'legacy' }
    | { kind: 'denied'; retryAfterSec: number }
    | { kind: 'admitted'; snapshot?: { missing: string[]; hits: LocalSearchRow[] } };

export const searchPreflight = async (
    admin: Pick<SupabaseClient, 'rpc'>,
    client: string,
    categories: string[],
    tokens: string[],
    aliases: string[],
    limit: number,
): Promise<Result> => {
    const unavailable = { kind: 'denied', retryAfterSec: 5 } as const;
    try {
        const { data, error } = await admin.rpc('imslp_search_preflight', {
            p_client: client,
            p_categories: categories,
            p_tokens: tokens,
            p_alias_titles: aliases,
            p_limit: limit,
        });
        // Only a missing routine proves that PostgREST did not execute this write.
        if (error?.code === 'PGRST202') return { kind: 'legacy' };
        if (error) return unavailable;
        if (data?.rate?.ok === false) {
            const retry = data.rate.retryAfterSec;
            return { kind: 'denied', retryAfterSec: typeof retry === 'number' ? retry : 1 };
        }
        if (data?.rate?.ok !== true) return unavailable;
        const snapshot = data.snapshot;
        if (!Array.isArray(snapshot?.missing) || !Array.isArray(snapshot?.hits)) return { kind: 'admitted' };
        return { kind: 'admitted', snapshot };
    } catch {
        // A lost reply can follow a committed reservation. Match checkRateLimit's
        // fail-closed behavior without charging the caller again.
        return unavailable;
    }
};
