import type { TextIntent } from '@/features/viewer/ink/InkController';
import { editedTextPayload } from '@/features/viewer/ink/musicFont';
import { settleEdit, type AnnotationStore } from '@/sync/annotationStore';
import { clampTextNote, isTextPayload } from '@/types/models';

/** Default text-note size as a fraction of page width. */
export const DEFAULT_TEXT_SIZE = 0.018;

/** Commit a typed note (create, edit, or delete when cleared) into `store`. Returns the created id, if any. */
export const commitTextIntent = ({
    store,
    intent,
    text,
    at,
    color,
}: {
    store: AnnotationStore;
    intent: TextIntent;
    text: string;
    at?: { nx: number; ny: number };
    color: string;
}): string | null => {
    // maxLength stops typing and pasting past the server's cap; this is the
    // backstop for anything that reaches the textarea some other way.
    const trimmed = clampTextNote(text.trim());
    const { existing } = intent;
    if (existing) {
        const live = store.get(existing.id);
        const base = live && isTextPayload(live.payload) ? live.payload : existing.payload;
        if (!isTextPayload(base)) {
            return null;
        }
        // Live payload keeps a font change made while this editor is open.
        const edited = editedTextPayload(base, trimmed);
        // Typed in an editor moved in from the edge: the note goes where it was typed.
        const next = at && typeof edited === 'object' ? { ...edited, x: at.nx, y: at.ny } : edited;
        if (next === 'delete') {
            settleEdit(store.delete(existing.id));
        } else if (next !== 'unchanged') {
            settleEdit(store.update(existing.id, { payload: next }));
        }
        return null;
    }
    if (trimmed === '') {
        return null;
    }
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    settleEdit(
        store.create({
            id,
            docId: store.docId,
            page: intent.pageIndex,
            kind: 'text',
            color,
            payload: {
                x: at?.nx ?? intent.nx,
                y: at?.ny ?? intent.ny,
                text: trimmed,
                size: DEFAULT_TEXT_SIZE,
            },
            createdBy: null,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            seq: 0,
        }),
    );
    return id;
};
