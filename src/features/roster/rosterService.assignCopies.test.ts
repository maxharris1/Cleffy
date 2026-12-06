import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assignCopies } from '@/features/roster/rosterService';

const rpc = vi.fn();

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ rpc: (...args: unknown[]) => rpc(...args) }),
}));

beforeEach(() => {
    rpc.mockReset();
});

describe('assignCopies', () => {
    it('makes a copy each, clean, and returns the copy ids', async () => {
        rpc.mockResolvedValue({ data: ['copy-a', 'copy-b'], error: null });

        const ids = await assignCopies('doc-1', ['chloe', 'leo'], {
            kind: 'student',
            access: 'edit',
            includeMarks: false,
        });

        expect(ids).toEqual(['copy-a', 'copy-b']);
        expect(rpc).toHaveBeenCalledWith('assign_copies', {
            p_document: 'doc-1',
            p_students: ['chloe', 'leo'],
            p_kind: 'student',
            p_access: 'edit',
            p_note: null,
            p_due_at: null,
            p_include_marks: false,
        });
    });

    it('passes one shared copy with the teacher’s marks, note and due date', async () => {
        rpc.mockResolvedValue({ data: ['copy-g'], error: null });

        await assignCopies('doc-1', ['chloe', 'leo', 'ana'], {
            kind: 'group',
            access: 'view',
            includeMarks: true,
            note: 'Bars 1-8',
            dueAt: '2026-12-07T00:00:00Z',
        });

        expect(rpc).toHaveBeenCalledWith('assign_copies', {
            p_document: 'doc-1',
            p_students: ['chloe', 'leo', 'ana'],
            p_kind: 'group',
            p_access: 'view',
            p_note: 'Bars 1-8',
            p_due_at: '2026-12-07T00:00:00Z',
            p_include_marks: true,
        });
    });

    it('returns no ids when every student already holds a copy', async () => {
        rpc.mockResolvedValue({ data: null, error: null });

        await expect(
            assignCopies('doc-1', ['chloe'], { kind: 'student', access: 'edit', includeMarks: false }),
        ).resolves.toEqual([]);
    });

    it('names the failure the server gave', async () => {
        rpc.mockResolvedValue({ data: null, error: { message: 'not on your roster' } });

        await expect(
            assignCopies('doc-1', ['stranger'], { kind: 'student', access: 'edit', includeMarks: false }),
        ).rejects.toThrow('That student is not on your active roster — restore them first.');
    });
});
