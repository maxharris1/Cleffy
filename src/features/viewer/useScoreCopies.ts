import { useEffect, useMemo, useState } from 'react';

import {
    copiesOfScore,
    type CopyIndex,
    type CopyMember,
    fetchCopyIndex,
    fetchCopyStudent,
    type ScoreCopies,
} from '@/features/roster/copyIndex';

export const backLinkFor = (
    student: CopyMember | null | undefined,
    studentCopy: boolean,
    registered: boolean,
): { to: string | null; label: string } => {
    if (student) {
        return { to: `/students/${student.rosterId}`, label: `Back to ${student.name}` };
    }
    if (studentCopy) {
        return student === undefined
            ? { to: null, label: 'Back to student (waiting for student details)' }
            : { to: '/students', label: 'Back to students' };
    }
    return registered ? { to: '/library', label: 'Back to library' } : { to: '/', label: 'Back to home' };
};

interface CopyRequest {
    docId: string;
}

const useCopyRequest = (docId: string | null): CopyRequest | null =>
    useMemo(() => (docId === null ? null : { docId }), [docId]);

interface CopyFamily {
    copies: ScoreCopies | null;
    pending: boolean;
}

export const useScoreCopies = (docId: string, enabled: boolean): CopyFamily => {
    const request = useCopyRequest(enabled ? docId : null);
    const [read, setRead] = useState<{ request: CopyRequest | null; index: CopyIndex | null }>({
        request: null,
        index: null,
    });
    useEffect(() => {
        if (!request) {
            return;
        }
        let live = true;
        fetchCopyIndex().then(
            (index) => live && setRead({ request, index }),
            () => live && setRead((previous) => ({ request, index: previous.index })),
        );
        return () => {
            live = false;
        };
    }, [request]);

    const copies = useMemo(
        () => (enabled && read.index ? copiesOfScore(read.index, docId) : null),
        [docId, enabled, read.index],
    );
    return { copies, pending: request !== null && read.request !== request };
};

/** A member as soon as either lookup finds one, undefined while waiting, null once both settle without one. */
export const useCopyStudent = (
    docId: string,
    studentCopy: boolean,
    { copies, pending }: CopyFamily,
): CopyMember | null | undefined => {
    const known = copies?.current?.kind === 'student' ? copies.current.members[0] : undefined;
    const request = useCopyRequest(studentCopy && !known ? docId : null);
    const [read, setRead] = useState<{ request: CopyRequest; student: CopyMember | null } | null>(null);
    useEffect(() => {
        if (!request) {
            return;
        }
        let live = true;
        const settle = (student: CopyMember | null) => live && setRead({ request, student });
        fetchCopyStudent(request.docId).then(settle, () => settle(null));
        return () => {
            live = false;
        };
    }, [request]);

    if (known || !request) {
        return known ?? null;
    }
    if (read?.request !== request) {
        return undefined;
    }
    return read.student ?? (pending ? undefined : null);
};
