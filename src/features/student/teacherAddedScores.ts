import { getSupabase } from '@/lib/supabase';

/** Mirrors documents_enforce_student_add_cap's limit. */
export const STUDENT_ADD_LIMIT = 20;

/** Filters on the cap trigger's three conditions, so the map's size is the count the server enforces. */
export const fetchAddedOriginals = async (studentUserId: string): Promise<Map<string, string>> => {
    const { data, error } = await getSupabase()
        .from('documents')
        .select('id, created_at')
        .eq('added_by_student', studentUserId)
        .is('copy_kind', null)
        .is('archived_at', null);
    if (error) {
        throw new Error(`Could not load the scores this student added: ${error.message}`);
    }
    return new Map((data ?? []).map((row) => [row.id, row.created_at]));
};
