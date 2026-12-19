import { useMemo } from 'react';

import { useViewerBackend } from '@/features/viewer/ViewerBackendContext';
import { AnnotationStore } from '@/sync/annotationStore';
import type { LessonPageRow } from '@/types/database';

/** One store per page, so marks never cross from one page to the next. */
export const useLessonPageStore = (page: LessonPageRow, authorId: string | null): AnnotationStore => {
    const { db } = useViewerBackend();
    return useMemo(() => {
        const store = new AnnotationStore(db, page.document_id, page.id);
        store.setAuthor(authorId);
        return store;
    }, [db, page.document_id, page.id, authorId]);
};
