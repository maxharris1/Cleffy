import { getSupabase } from '@/lib/supabase';
import type { LessonPagePaper, LessonPageRow, LessonPageUpdate } from '@/types/database';

/** Reads rely on RLS (lesson_pages_select), like listNotes: the owner sees every page, the student only the shared ones about them. */
export const listLessonPages = async (documentId: string): Promise<LessonPageRow[]> => {
    const { data, error } = await getSupabase()
        .from('lesson_pages')
        .select('*')
        .eq('document_id', documentId)
        .order('noted_on', { ascending: false })
        .order('position', { ascending: true });
    if (error) {
        throw new Error(`Could not load lesson pages: ${error.message}`);
    }
    return data;
};

export interface NewLessonPage {
    documentId: string;
    studentUserId: string | null;
    paper: LessonPagePaper;
    studentCanDraw: boolean;
    shared: boolean;
    title: string | null;
    notedOn: string;
}

export const createLessonPage = async ({
    documentId,
    studentUserId,
    paper,
    studentCanDraw,
    shared,
    title,
    notedOn,
}: NewLessonPage): Promise<LessonPageRow> => {
    const supabase = getSupabase();
    const { data: sessionData } = await supabase.auth.getSession();
    const authorId = sessionData.session?.user.id;
    if (!authorId) {
        throw new Error('Not signed in');
    }

    const { data: last, error: lastError } = await supabase
        .from('lesson_pages')
        .select('position')
        .eq('document_id', documentId)
        .eq('noted_on', notedOn)
        .order('position', { ascending: false })
        .limit(1)
        .maybeSingle();
    if (lastError) {
        throw new Error(`Could not add that page: ${lastError.message}`);
    }

    const { data, error } = await supabase
        .from('lesson_pages')
        .insert({
            id: crypto.randomUUID(),
            document_id: documentId,
            student_user_id: studentUserId,
            author_id: authorId,
            noted_on: notedOn,
            position: (last?.position ?? 0) + 1,
            paper,
            student_can_draw: studentCanDraw,
            shared,
            title,
        })
        .select()
        .single();
    if (error) {
        throw new Error(`Could not add that page: ${error.message}`);
    }
    return data;
};

export type LessonPageEdit = Pick<LessonPageUpdate, 'paper' | 'student_can_draw' | 'shared' | 'title'>;

const EDITABLE_FIELDS = [
    'paper',
    'student_can_draw',
    'shared',
    'title',
] as const satisfies readonly (keyof LessonPageEdit)[];

/** Whitelists editable fields so extra keys on a widened caller object never reach the update. */
export const updateLessonPage = async (id: string, patch: LessonPageEdit): Promise<LessonPageRow> => {
    const edit = Object.fromEntries(
        EDITABLE_FIELDS.filter((field) => patch[field] !== undefined).map((field) => [field, patch[field]]),
    ) as LessonPageEdit;
    const { data, error } = await getSupabase().from('lesson_pages').update(edit).eq('id', id).select().single();
    if (error) {
        throw new Error(`Could not update that page: ${error.message}`);
    }
    return data;
};

export const deleteLessonPage = async (id: string): Promise<void> => {
    const { error } = await getSupabase().from('lesson_pages').delete().eq('id', id);
    if (error) {
        throw new Error(`Could not delete that page: ${error.message}`);
    }
};
