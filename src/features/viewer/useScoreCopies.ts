import { useEffect, useState } from 'react';

import { copiesOfScore, fetchCopyIndex, type ScoreCopies, type ScoreCopy } from '@/features/roster/copyIndex';

/** Where the viewer's back arrow goes: a student's copy goes back to that student. */
export const backLinkFor = (current: ScoreCopy | null, registered: boolean): { to: string; label: string } => {
    const student = current?.kind === 'student' ? current.members[0] : undefined;
    if (student) {
        return { to: `/students/${student.rosterId}`, label: `Back to ${student.name}` };
    }
    return registered ? { to: '/library', label: 'Back to library' } : { to: '/', label: 'Back to home' };
};

/**
 * The original and copies of the open score, for its teacher. Null until
 * loaded, when disabled, when the score has none, and when the lookup fails
 * (the viewer then just shows no switcher).
 */
export const useScoreCopies = (docId: string, enabled: boolean): ScoreCopies | null => {
    const [loaded, setLoaded] = useState<{ docId: string; copies: ScoreCopies | null } | null>(null);
    useEffect(() => {
        if (!enabled) {
            return;
        }
        let live = true;
        fetchCopyIndex().then(
            (index) => live && setLoaded({ docId, copies: copiesOfScore(index, docId) }),
            () => live && setLoaded({ docId, copies: null }),
        );
        return () => {
            live = false;
        };
    }, [docId, enabled]);
    return enabled && loaded?.docId === docId ? loaded.copies : null;
};
