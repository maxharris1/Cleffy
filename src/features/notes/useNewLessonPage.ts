import { useRef, useState } from 'react';

import { createLessonPage } from '@/features/notes/lessonPagesService';
import { todayIsoDate, type NoteRecipient } from '@/features/notes/notesService';
import type { LessonPagePaper, LessonPageRow } from '@/types/database';

export type PageAudience = 'you' | 'both';

interface NewLessonPageOptions {
    documentId: string;
    recipients: NoteRecipient[];
    onCreated: (page: LessonPageRow) => void;
}

/**
 * The New page form. Held by the panel rather than the dialog, so the choices
 * survive the dialog remounting when the panel moves between docked and sheet.
 */
export const useNewLessonPage = ({ documentId, recipients, onCreated }: NewLessonPageOptions) => {
    const teacher = recipients.length > 0;
    const [chosenStudentId, setStudentUserId] = useState<string | null>(null);
    // A page is readable only by the one student it names (lesson_pages_select), so a group copy picks one.
    const studentUserId = chosenStudentId ?? recipients[0]?.studentUserId ?? null;
    const [paper, setPaper] = useState<LessonPagePaper>('blank');
    const [draw, setDraw] = useState<PageAudience>('you');
    const [see, setSee] = useState<PageAudience>('both');
    const [name, setName] = useState('');
    const [notedOn, setNotedOn] = useState(todayIsoDate);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Bumped whenever the dialog closes or reopens, so a request from an earlier opening settles unseen.
    const opening = useRef(0);

    const abandon = () => {
        opening.current += 1;
    };

    const reset = () => {
        abandon();
        setStudentUserId(null);
        setPaper('blank');
        setDraw('you');
        setSee('both');
        setName('');
        setNotedOn(todayIsoDate());
        setSaving(false);
        setError(null);
    };

    /** A private page never lets the student draw (lesson_pages_private_no_drawing). */
    const chooseSee = (value: PageAudience) => {
        setSee(value);
        if (value === 'you') {
            setDraw('you');
        }
    };

    const create = async () => {
        const current = opening.current;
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
            if (current === opening.current) {
                onCreated(page);
            }
        } catch (err) {
            if (current !== opening.current) {
                return;
            }
            setError(err instanceof Error ? err.message : 'Could not add that page.');
            setSaving(false);
        }
    };

    return {
        teacher,
        studentUserId,
        setStudentUserId,
        reset,
        abandon,
        paper,
        setPaper,
        draw,
        setDraw,
        see,
        chooseSee,
        name,
        setName,
        notedOn,
        saving,
        error,
        create,
    };
};

export type NewLessonPageForm = ReturnType<typeof useNewLessonPage>;
