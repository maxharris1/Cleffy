import { afterEach, expect, it, vi } from 'vitest';

import { fetchCallIce } from '@/features/call/callIceApi';

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: { getSession: async () => ({ data: { session: { access_token: 'token' } } }) },
    }),
    requireSupabaseConfig: () => ({ url: 'https://project.test', anonKey: 'anon-key' }),
}));

afterEach(() => {
    vi.restoreAllMocks();
});

it('sends only the roster id', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }));
    const request = { rosterId: 'roster-1', scoreId: 'score-1', studentId: 'student-1' };

    await fetchCallIce(request);

    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({ rosterId: 'roster-1' });
});
