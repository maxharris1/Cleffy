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

export interface PageInk {
    authors: Set<string>;
    /** Local ISO dates a stroke landed on the page. */
    days: Set<string>;
}

export const localIsoDate = (timestamp: string): string => {
    const at = new Date(timestamp);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};

/** No column holds who drew on a page or on which days, so both come from its strokes. */
export const listPageInk = async (documentId: string): Promise<Map<string, PageInk>> => {
    const ink = new Map<string, PageInk>();
    for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
        const { data, error } = await getSupabase()
            .from('annotations')
            .select('lesson_page_id, created_by, created_at')
            .eq('document_id', documentId)
            .not('lesson_page_id', 'is', null)
            .is('deleted_at', null)
            .order('id')
            .range(from, from + POSTGREST_MAX_ROWS - 1);
        if (error) {
            throw new Error(`Could not load page ink: ${error.message}`);
        }
        addInk(ink, data);
        if (data.length < POSTGREST_MAX_ROWS) {
            return ink;
        }
    }
};

/** supabase/config.toml max_rows: PostgREST answers with at most this many rows. */
const POSTGREST_MAX_ROWS = 1000;

const addInk = (
    ink: Map<string, PageInk>,
    data: { lesson_page_id: string | null; created_by: string | null; created_at: string }[],
) => {
    for (const stroke of data) {
        if (!stroke.lesson_page_id) {
            continue;
        }
        const page = ink.get(stroke.lesson_page_id) ?? { authors: new Set<string>(), days: new Set<string>() };
        if (stroke.created_by) {
            page.authors.add(stroke.created_by);
        }
        page.days.add(localIsoDate(stroke.created_at));
        ink.set(stroke.lesson_page_id, page);
    }
};
