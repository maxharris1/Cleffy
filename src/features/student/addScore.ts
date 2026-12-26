import { parsePostgrestLimitError } from '@/features/billing/limitErrors';
import { prepareUploadFile } from '@/features/import/prepareUpload';
import { countPdfPages } from '@/features/library/documentsService';
import { type UploadProgress, uploadPdfToStorage } from '@/lib/storageUpload';
import { getSupabase } from '@/lib/supabase';

export interface PreparedStudentScore {
    file: File;
    pages: number;
    bytes: number;
    title: string;
}

export interface AddedScore {
    originalId: string;
    copyId: string;
}

export type AddScoreRefusalKind = 'plan_full' | 'student_limit';

const REFUSAL_MESSAGES: Record<AddScoreRefusalKind, string> = {
    plan_full: "Your teacher's plan has no room for another score. Ask your teacher to make room, then try again.",
    student_limit: 'You have added 20 scores, the most you can add. Ask your teacher to remove one to make room.',
};

export class AddScoreRefusal extends Error {
    readonly kind: AddScoreRefusalKind;

    constructor(kind: AddScoreRefusalKind) {
        super(REFUSAL_MESSAGES[kind]);
        this.name = 'AddScoreRefusal';
        this.kind = kind;
    }
}

/** Validates and normalizes a picked file into the PDF to add. Makes no network call. */
export const prepareStudentScore = async (picked: File): Promise<PreparedStudentScore> => {
    const { file } = await prepareUploadFile(picked);
    const pages = await countPdfPages(await file.arrayBuffer());
    if (pages === null || pages < 1) {
        throw new Error('We could not read that PDF. Try another file.');
    }
    return { file, pages, bytes: file.size, title: file.name.replace(/\.pdf$/i, '') };
};

export const addMyScore = async (
    { file, title, pages }: Pick<PreparedStudentScore, 'file' | 'title' | 'pages'>,
    onProgress?: (progress: UploadProgress) => void,
): Promise<AddedScore> => {
    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('student_add_score', { p_title: title });
    if (error) {
        if (error.message === 'student_add_limit_reached') {
            throw new AddScoreRefusal('student_limit');
        }
        if (parsePostgrestLimitError(error)) {
            throw new AddScoreRefusal('plan_full');
        }
        throw new Error(error.message);
    }
    const created = data?.[0];
    if (!created) {
        throw new Error('Could not add the score.');
    }

    try {
        await uploadPdfToStorage(created.storage_path, file, onProgress);
    } catch (err) {
        await supabase.rpc('student_cancel_added_score', { p_original: created.original_id });
        throw new Error(err instanceof Error ? err.message : String(err), { cause: err });
    }

    const { error: finishError } = await supabase.rpc('student_finish_added_score', {
        p_original: created.original_id,
        p_pages: pages,
    });
    // Once the object exists the server refuses cancel, so a failed finish leaves the score added.
    if (finishError) {
        console.warn('Could not finish the added score', finishError.message);
    }

    return { originalId: created.original_id, copyId: created.copy_id };
};
