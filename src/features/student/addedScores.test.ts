import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchMyAddedScores } from '@/features/student/addedScores';

const rpc = vi.fn();

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ rpc: (...args: unknown[]) => rpc(...args) }),
}));

beforeEach(() => {
    rpc.mockReset();
});

describe('fetchMyAddedScores', () => {
    it('returns a map from copy id to added time', async () => {
        rpc.mockResolvedValue({
            data: [
                { copy_id: 'copy-1', added_at: '2026-12-18T10:00:00+00:00' },
                { copy_id: 'copy-2', added_at: '2026-12-17T09:30:00+00:00' },
            ],
            error: null,
        });

        const added = await fetchMyAddedScores();

        expect(rpc).toHaveBeenCalledWith('student_added_scores');
        expect([...added]).toEqual([
            ['copy-1', '2026-12-18T10:00:00+00:00'],
            ['copy-2', '2026-12-17T09:30:00+00:00'],
        ]);
    });

    it('an empty answer is an empty map', async () => {
        rpc.mockResolvedValue({ data: [], error: null });

        expect((await fetchMyAddedScores()).size).toBe(0);
    });

    it("rejects with the RPC's error message", async () => {
        rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });

        await expect(fetchMyAddedScores()).rejects.toThrow('Could not load your pieces: permission denied');
    });
});
