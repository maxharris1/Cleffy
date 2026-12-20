import { useCallback, useEffect, useState } from 'react';

import { createLessonPage, listLessonPages } from '@/features/notes/lessonPagesService';
import { listNoteRecipients, type NoteRecipient } from '@/features/notes/notesService';
import type { LessonPageRow } from '@/types/database';

type Loaded =
    | { documentId: string; status: 'error'; message: string }
    | { documentId: string; status: 'ready'; rows: LessonPageRow[]; refetchedFor: string | null };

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

type LoadResult =
    { status: 'ready'; loaded: Loaded; recipients: NoteRecipient[] } | { status: 'error'; loaded: Loaded };

const loadPages = async (documentId: string, refetchedFor: string | null): Promise<LoadResult> => {
    try {
        const [rows, recipients] = await Promise.all([listLessonPages(documentId), listNoteRecipients(documentId)]);
        return { status: 'ready', loaded: { documentId, status: 'ready', rows, refetchedFor }, recipients };
    } catch (err) {
        return {
            status: 'error',
            loaded: {
                documentId,
                status: 'error',
                message: err instanceof Error ? err.message : 'Could not load this lesson page.',
            },
        };
    }
};

/** The open page, the pages of its day and who the copy is shared with. Loading never creates a page. */
export const useLessonPage = (documentId: string, lessonPageId: string): LessonPageState => {
    const [result, setLoaded] = useState<Loaded | null>(null);
    const loaded = result?.documentId === documentId ? result : null;
    const [recipients, setRecipients] = useState<NoteRecipient[]>([]);
    // A page created elsewhere (Notes → New page) after this load: ask once more before calling it gone.
    const refetchFor =
        loaded?.status === 'ready' &&
        loaded.refetchedFor !== lessonPageId &&
        !loaded.rows.some((row) => row.id === lessonPageId)
            ? lessonPageId
            : null;

    useEffect(() => {
        let mounted = true;
        void loadPages(documentId, null).then((next) => {
            if (mounted) {
                if (next.status === 'ready') {
                    setRecipients(next.recipients);
                }
                setLoaded(next.loaded);
            }
        });
        return () => {
            mounted = false;
        };
    }, [documentId]);

    useEffect(() => {
        if (!refetchFor) {
            return;
        }
        let mounted = true;
        void loadPages(documentId, refetchFor).then((next) => {
            if (mounted) {
                if (next.status === 'ready') {
                    setRecipients(next.recipients);
                }
                setLoaded(next.loaded);
            }
        });
        return () => {
            mounted = false;
        };
    }, [documentId, refetchFor]);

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

    if (!loaded || refetchFor) {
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
