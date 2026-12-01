import { describe, expect, it } from 'vitest';

import type { ScoreCopy } from '@/features/roster/copyIndex';
import { backLinkFor } from '@/features/viewer/useScoreCopies';

const studentCopy: ScoreCopy = {
    id: 'c1',
    originalId: 'o1',
    kind: 'student',
    members: [{ studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' }],
};
const groupCopy: ScoreCopy = {
    ...studentCopy,
    kind: 'group',
    members: [...studentCopy.members, { studentUserId: 'u-ana', rosterId: 'r-ana', name: 'Ana Ruiz' }],
};

describe('backLinkFor', () => {
    it('goes back to the student’s page from their copy', () => {
        expect(backLinkFor(studentCopy, true)).toEqual({ to: '/students/r-leo', label: 'Back to Leo Park' });
    });

    it('goes back to the library from the original or a group copy', () => {
        expect(backLinkFor(null, true)).toEqual({ to: '/library', label: 'Back to library' });
        expect(backLinkFor(groupCopy, true)).toEqual({ to: '/library', label: 'Back to library' });
    });

    it('goes home for a guest', () => {
        expect(backLinkFor(null, false)).toEqual({ to: '/', label: 'Back to home' });
    });
});
