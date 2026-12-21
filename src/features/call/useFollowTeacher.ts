import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';

import type { Viewing } from '@/features/call/useLessonCall';
import { listAssignmentsForStudent } from '@/features/roster/rosterService';

export interface FollowTarget {
    teacherName: string;
    title: string;
    documentId: string;
    lessonPageId?: string;
}

export interface FollowTeacher {
    prompt: FollowTarget | null;
    dismissPrompt(): void;
    strip: FollowTarget | null;
    open(): void;
}

export const IDLE_FOLLOW: FollowTeacher = {
    prompt: null,
    dismissPrompt: () => {},
    strip: null,
    open: () => {},
};

/** The student's own document for the one the teacher has open, or null when they hold none. */
export const mapTeacherDocument = (
    teacherDocId: string,
    mine: ReadonlyArray<{ id: string; copyOf: string | null }>,
): string | null =>
    mine.find(({ id }) => id === teacherDocId)?.id ?? mine.find(({ copyOf }) => copyOf === teacherDocId)?.id ?? null;

export const useFollowTeacher = ({
    studentUserId,
    teacherViewing,
    teacherName,
    running,
    localDocumentId,
}: {
    studentUserId: string | null;
    teacherViewing: Viewing | null;
    teacherName: string | null;
    running: boolean;
    localDocumentId: string | null;
}): FollowTeacher => {
    const navigate = useNavigate();
    const [mapped, setMapped] = useState<{ viewing: Viewing; documentId: string | null } | null>(null);
    const [dismissed, setDismissed] = useState<Viewing | null>(null);

    useEffect(() => {
        if (!studentUserId || !teacherViewing?.documentId) return;
        const teacherDocId = teacherViewing.documentId;
        let live = true;
        listAssignmentsForStudent(studentUserId).then(
            (rows) => {
                if (!live) return;
                const mine = rows.map(({ assignment, copyOf }) => ({ id: assignment.document_id, copyOf }));
                setMapped({ viewing: teacherViewing, documentId: mapTeacherDocument(teacherDocId, mine) });
            },
            () => {},
        );
        return () => {
            live = false;
        };
    }, [studentUserId, teacherViewing]);

    const documentId = running && teacherViewing && mapped?.viewing === teacherViewing ? mapped.documentId : null;
    const target: FollowTarget | null =
        teacherViewing && documentId && documentId !== localDocumentId
            ? {
                  teacherName: teacherName?.trim() || 'Your teacher',
                  title: teacherViewing.title ?? 'a score',
                  documentId,
                  ...(teacherViewing.lessonPageId && documentId === teacherViewing.documentId
                      ? { lessonPageId: teacherViewing.lessonPageId }
                      : {}),
              }
            : null;

    const dismissPrompt = useCallback(() => setDismissed(teacherViewing), [teacherViewing]);
    const targetPath = target
        ? `/doc/${target.documentId}${target.lessonPageId ? `?lessonPage=${encodeURIComponent(target.lessonPageId)}` : ''}`
        : null;
    const open = useCallback(() => {
        if (!targetPath) return;
        setDismissed(teacherViewing);
        void navigate(targetPath);
    }, [navigate, targetPath, teacherViewing]);

    return {
        prompt: target && dismissed !== teacherViewing ? target : null,
        dismissPrompt,
        strip: target,
        open,
    };
};
