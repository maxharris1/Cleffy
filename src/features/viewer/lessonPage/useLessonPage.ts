import { useCallback, useEffect, useState } from 'react';

import { createLessonPage, listLessonPages } from '@/features/notes/lessonPagesService';
import { listNoteRecipients, type NoteRecipient } from '@/features/notes/notesService';
import type { LessonPageRow } from '@/types/database';

type Loaded =
    | { documentId: string; status: 'error'; message: string }
    | { documentId: string; status: 'ready'; rows: LessonPageRow[] };

export type LessonPageState =
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | {
          status: 'ready';
          page: LessonPageRow;
          dayPages: LessonPageRow[];
          recipients: NoteRecipient[];
          addPage: () => Promise<LessonPageRow>;
      };

/** The open page, the pages of its day and who the copy is shared with. Loading never creates a page. */
export const useLessonPage = (documentId: string, lessonPageId: string): LessonPageState => {
    const [result, setLoaded] = useState<Loaded | null>(null);
    const loaded = result?.documentId === documentId ? result : null;
    const [recipients, setRecipients] = useState<NoteRecipient[]>([]);

    useEffect(() => {
        let mounted = true;
        void (async () => {
            try {
                const [rows, people] = await Promise.all([listLessonPages(documentId), listNoteRecipients(documentId)]);
                if (mounted) {
                    setRecipients(people);
                    setLoaded({ documentId, status: 'ready', rows });
                }
            } catch (err) {
                if (mounted) {
                    setLoaded({
                        documentId,
                        status: 'error',
                        message: err instanceof Error ? err.message : 'Could not load this lesson page.',
                    });
                }
            }
        })();
        return () => {
            mounted = false;
        };
    }, [documentId]);

    const page = loaded?.status === 'ready' ? loaded.rows.find((row) => row.id === lessonPageId) : undefined;

    const addPage = useCallback(async () => {
        if (!page) {
            throw new Error('No lesson page is open.');
        }
        const added = await createLessonPage({
            documentId: page.document_id,
            studentUserId: page.student_user_id,
            paper: page.paper,
            studentCanDraw: page.student_can_draw,
            shared: page.shared,
            title: null,
            notedOn: page.noted_on,
        });
        setLoaded((current) =>
            current?.status === 'ready' && current.documentId === added.document_id
                ? { ...current, rows: [...current.rows, added] }
                : current,
        );
        return added;
    }, [page]);

    if (!loaded) {
        return { status: 'loading' };
    }
    if (loaded.status === 'error') {
        return { status: 'error', message: loaded.message };
    }
    if (!page) {
        return { status: 'error', message: 'This lesson page is no longer here.' };
    }
    return {
        status: 'ready',
        page,
        dayPages: loaded.rows.filter((row) => row.noted_on === page.noted_on),
        recipients,
        addPage,
    };
};
