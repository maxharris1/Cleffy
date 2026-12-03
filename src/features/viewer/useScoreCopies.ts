import { useEffect, useMemo, useState } from 'react';

import {
    copiesOfScore,
    type CopyIndex,
    type CopyMember,
    fetchCopyIndex,
    fetchCopyStudent,
    type ScoreCopies,
} from '@/features/roster/copyIndex';

/**
 * Where the viewer's back arrow goes. A student's copy goes back to that
 * student, or to the roster until it is known whose copy it is.
 */
export const backLinkFor = (
    student: CopyMember | null,
    studentCopy: boolean,
    registered: boolean,
): { to: string; label: string } => {
    if (student) {
        return { to: `/students/${student.rosterId}`, label: `Back to ${student.name}` };
    }
    if (studentCopy) {
        return { to: '/students', label: 'Back to students' };
    }
    return registered ? { to: '/library', label: 'Back to library' } : { to: '/', label: 'Back to home' };
};

/**
 * The original and copies of the open score, for its teacher. Null until
 * loaded, when disabled, when the score has none, and when the lookup fails
 * (the viewer then just shows no switcher). Each open asks again, and the
 * last answer stands meanwhile, so a switch between copies keeps its family.
 */
export const useScoreCopies = (docId: string, enabled: boolean): ScoreCopies | null => {
    const [index, setIndex] = useState<CopyIndex | null>(null);
    useEffect(() => {
        if (!enabled) {
            return;
        }
        let live = true;
        fetchCopyIndex().then(
            (next) => live && setIndex(next),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [docId, enabled]);
    return useMemo(() => (enabled && index ? copiesOfScore(index, docId) : null), [enabled, index, docId]);
};

/**
 * The student whose copy is open: from the score's copies when known, else
 * read from the copy's own assignment, so Back never waits on the whole roster.
 */
export const useCopyStudent = (docId: string, studentCopy: boolean, copies: ScoreCopies | null): CopyMember | null => {
    const known = copies?.current?.kind === 'student' ? (copies.current.members[0] ?? null) : null;
    const [read, setRead] = useState<{ docId: string; student: CopyMember | null } | null>(null);
    const lookUp = studentCopy && !known;
    useEffect(() => {
        if (!lookUp) {
            return;
        }
        let live = true;
        fetchCopyStudent(docId).then(
            (student) => live && setRead({ docId, student }),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [docId, lookUp]);
    return known ?? (studentCopy && read?.docId === docId ? read.student : null);
};
