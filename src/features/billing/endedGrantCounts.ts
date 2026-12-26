import { getSupabase } from '@/lib/supabase';

export type EndedGrantCounts = { activeScores: number; archivedScores: number; students: number };

const exactCount = async (request: PromiseLike<{ count: number | null; error: { message: string } | null }>) => {
    const { count, error } = await request;
    if (error) throw new Error(error.message);
    return count ?? 0;
};

export const countEndedGrantLeftovers = async (userId: string): Promise<EndedGrantCounts> => {
    const supabase = getSupabase();
    const ownScores = () =>
        supabase
            .from('documents')
            .select('id', { count: 'exact', head: true })
            .eq('owner_id', userId)
            .is('copy_kind', null);
    const [activeScores, archivedScores, students] = await Promise.all([
        exactCount(ownScores().is('archived_at', null)),
        exactCount(ownScores().not('archived_at', 'is', null)),
        exactCount(
            supabase
                .from('managed_students')
                .select('id', { count: 'exact', head: true })
                .eq('teacher_id', userId)
                .is('archived_at', null),
        ),
    ]);
    return { activeScores, archivedScores, students };
};
