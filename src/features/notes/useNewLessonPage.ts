import { useState } from 'react';

import { createLessonPage } from '@/features/notes/lessonPagesService';
import { todayIsoDate } from '@/features/notes/notesService';
import type { LessonPagePaper, LessonPageRow } from '@/types/database';

/** `you`: only the teacher. `both`: the teacher and the copy's student. */
export type PageAudience = 'you' | 'both';

interface NewLessonPageOptions {
    documentId: string;
    /** The copy's student; null on a solo copy, whose pages are always private and drawn only by the owner. */
    studentUserId: string | null;
    teacher: boolean;
    onCreated: (page: LessonPageRow) => void;
}

export const useNewLessonPage = ({ documentId, studentUserId, teacher, onCreated }: NewLessonPageOptions) => {
    const [paper, setPaper] = useState<LessonPagePaper>('blank');
    const [draw, setDraw] = useState<PageAudience>('you');
    const [see, setSee] = useState<PageAudience>('both');
    const [name, setName] = useState('');
    const [notedOn] = useState(todayIsoDate);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    /** A private page never lets the student draw (lesson_pages_private_no_drawing). */
    const chooseSee = (value: PageAudience) => {
        setSee(value);
        if (value === 'you') {
            setDraw('you');
        }
    };

    const create = async () => {
        setSaving(true);
        setError(null);
        try {
            const page = await createLessonPage({
                documentId,
                studentUserId,
                paper,
                studentCanDraw: teacher && draw === 'both',
                shared: teacher && see === 'both',
                title: teacher ? null : name.trim() || null,
                notedOn,
            });
            onCreated(page);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not add that page.');
            setSaving(false);
        }
    };

    return { paper, setPaper, draw, setDraw, see, chooseSee, name, setName, notedOn, saving, error, create };
};
