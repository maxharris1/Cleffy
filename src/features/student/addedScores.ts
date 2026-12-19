import { getSupabase } from '@/lib/supabase';

/** The caller's copies of the scores they added, from copy id to when they added it. */
export const fetchMyAddedScores = async (): Promise<Map<string, string>> => {
    const { data, error } = await getSupabase().rpc('student_added_scores');
    if (error) {
        throw new Error(`Could not load your pieces: ${error.message}`);
    }
    return new Map(data.map((row) => [row.copy_id, row.added_at]));
};
