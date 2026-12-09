import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { copyMenuDetail, fetchCopyIndex } from '@/features/roster/copyIndex';

const MAX_ROWS = 1000;

const rosterRow = (n: number, name: string) => ({
    id: `r-${n}`,
    student_user_id: `u-${n}`,
    display_name: name,
    archived_at: null,
});

const roster = Array.from({ length: MAX_ROWS + 1 }, (_, n) =>
    n === 0 ? rosterRow(n, 'Leo') : n === MAX_ROWS ? rosterRow(n, 'Chloe') : rosterRow(n, `Student ${n}`),
);

const page = <T>(rows: T[], url: URL): T[] => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Math.min(Number(url.searchParams.get('limit') ?? MAX_ROWS), MAX_ROWS);
    return rows.slice(offset, offset + limit);
};

const transport = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/assignments')) {
        return Response.json(
            page(
                [
                    { document_id: 'g1', student_user_id: 'u-0' },
                    { document_id: 'g1', student_user_id: `u-${MAX_ROWS}` },
                ],
                url,
            ),
        );
    }
    if (url.pathname.endsWith('/managed_students')) {
        return Response.json(page(roster, url));
    }
    if (url.pathname.endsWith('/documents')) {
        return Response.json([{ id: 'g1', copy_of: 'o1', copy_kind: 'group' }]);
    }
    return new Response('not found', { status: 404 });
});

const client = createClient('http://postgrest.test', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: transport },
});

vi.mock('@/lib/supabase', () => ({ getSupabase: () => client }));

describe('fetchCopyIndex on a roster past the response row cap', () => {
    it('names a group-copy partner who sits beyond the first page of the roster', async () => {
        const index = await fetchCopyIndex();

        expect(index.byStudent.has(`r-${MAX_ROWS}`)).toBe(true);
        expect(index.byStudent.get('r-0')?.map((copy) => copyMenuDetail(copy, 'r-0'))).toEqual(['Shared with Chloe']);
    });
});
