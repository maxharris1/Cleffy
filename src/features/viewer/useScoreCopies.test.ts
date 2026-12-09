import { describe, expect, it } from 'vitest';

import type { CopyMember } from '@/features/roster/copyIndex';
import { backLinkFor } from '@/features/viewer/useScoreCopies';

const leo: CopyMember = { studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' };

describe('backLinkFor', () => {
    it('goes back to the student’s page from their copy', () => {
        expect(backLinkFor(leo, true, true)).toEqual({ to: '/students/r-leo', label: 'Back to Leo Park' });
    });

    it('holds Back from a student’s copy until it knows whose it is', () => {
        expect(backLinkFor(undefined, true, true)).toEqual({
            to: null,
            label: 'Back to student (waiting for student details)',
        });
    });

    it('goes back to the library from the original or a group copy', () => {
        expect(backLinkFor(null, false, true)).toEqual({ to: '/library', label: 'Back to library' });
    });

    it('goes home for a guest', () => {
        expect(backLinkFor(null, false, false)).toEqual({ to: '/', label: 'Back to home' });
    });
});
