import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LessonPageRow } from '@/types/database';

type Row = Record<string, unknown>;

const AUTHOR = 'teacher-1';
const DOC = 'doc-1';

let rows: Row[];
let inserted: Row[];
let updates: Row[];
let strokes: Row[];

const query = (table: string) => {
    const filters: [string, unknown][] = [];
    const tests: ((row: Row) => boolean)[] = [];
    const orders: [string, boolean][] = [];
    // supabase/config.toml max_rows: PostgREST caps every response at 1,000 rows.
    let limit = 1000;
    let offset = 0;
    let patch: Row | null = null;
    let remove = false;

    const run = () => {
        let result = (table === 'annotations' ? strokes : rows).filter(
            (row) => filters.every(([column, value]) => row[column] === value) && tests.every((test) => test(row)),
        );
        if (patch) {
            updates.push(patch);
            result = result.map((row) => Object.assign(row, patch));
        }
        if (remove) {
            rows = rows.filter((row) => !result.includes(row));
        }
        // Postgres can return tied rows in a different order on the next page.
        result = (offset ? [...result].reverse() : [...result]).sort((a, b) => {
            for (const [column, ascending] of orders) {
                const left = a[column] as string | number;
                const right = b[column] as string | number;
                if (left !== right) {
                    return (left < right ? -1 : 1) * (ascending ? 1 : -1);
                }
            }
            return 0;
        });
        return result.slice(offset, offset + limit);
    };

    const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            return builder;
        },
        is: (column: string, value: null) => {
            tests.push((row) => row[column] === value);
            return builder;
        },
        not: (column: string, operator: 'is', value: null) => {
            expect(operator).toBe('is');
            tests.push((row) => row[column] !== value);
            return builder;
        },
        order: (column: string, { ascending = true }: { ascending?: boolean } = {}) => {
            orders.push([column, ascending]);
            return builder;
        },
        limit: (count: number) => {
            limit = Math.min(limit, count);
            return builder;
        },
        range: (from: number, to: number) => {
            offset = from;
            limit = Math.min(limit, to - from + 1);
            return builder;
        },
        insert: (row: Row) => {
            inserted.push(row);
            rows.push(row);
            filters.push(['id', row.id]);
            return builder;
        },
        update: (next: Row) => {
            patch = next;
            return builder;
        },
        delete: () => {
            remove = true;
            return builder;
        },
        maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
        single: () => Promise.resolve({ data: run()[0], error: null }),
        then: (resolve: (value: { data: Row[]; error: null }) => void) => resolve({ data: run(), error: null }),
    };
    return builder;
};

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: AUTHOR } } } }) },
        from: (table: string) => {
            expect(['lesson_pages', 'annotations']).toContain(table);
            return query(table);
        },
    }),
}));

const { createLessonPage, deleteLessonPage, listLessonPages, listPageInk, updateLessonPage } =
    await import('./lessonPagesService');

const page = (id: string, notedOn: string, position: number, documentId = DOC): Row => ({
    id,
    document_id: documentId,
    noted_on: notedOn,
    position,
});

beforeEach(() => {
    rows = [];
    inserted = [];
    updates = [];
    strokes = [];
});

describe('listLessonPages', () => {
    it('returns the newest lesson day first, then each day in position order', async () => {
        rows = [
            page('dec1-2', '2026-12-01', 2),
            page('dec8-1', '2026-12-08', 1),
            page('dec1-1', '2026-12-01', 1),
            page('other-doc', '2026-12-09', 1, 'doc-2'),
            page('dec8-3', '2026-12-08', 3),
            page('dec8-2', '2026-12-08', 2),
        ];

        const pages = await listLessonPages(DOC);

        expect(pages.map((p) => p.id)).toEqual(['dec8-1', 'dec8-2', 'dec8-3', 'dec1-1', 'dec1-2']);
    });

    it('returns all 1200 pages once in order when tied positions straddle a page boundary', async () => {
        const expected = Array.from({ length: 1200 }, (_, n) =>
            page(`page-${String(n).padStart(4, '0')}`, '2026-12-08', n >= 990 && n < 1010 ? 991 : n + 1),
        );
        rows = [...expected, page('other-doc', '2026-12-08', 1, 'doc-2')].reverse();

        const pages = await listLessonPages(DOC);

        expect(pages.map((p) => p.id)).toEqual(expected.map((row) => row.id));
    });
});

describe('createLessonPage', () => {
    const newPage = {
        documentId: DOC,
        studentUserId: 'student-1',
        paper: 'staff' as const,
        studentCanDraw: true,
        shared: true,
        title: 'Scales',
        notedOn: '2026-12-08',
    };

    it('sends a client id and one more than the highest position on that day', async () => {
        rows = [page('a', '2026-12-08', 1), page('b', '2026-12-08', 3), page('c', '2026-12-09', 7)];

        const created = await createLessonPage(newPage);

        expect(inserted).toHaveLength(1);
        expect(inserted[0]).toEqual({
            id: expect.stringMatching(/^[0-9a-f-]{36}$/),
            document_id: DOC,
            student_user_id: 'student-1',
            author_id: AUTHOR,
            noted_on: '2026-12-08',
            position: 4,
            paper: 'staff',
            student_can_draw: true,
            shared: true,
            title: 'Scales',
        });
        expect(created.id).toBe(inserted[0]?.id);
    });

    it('starts a new day at position 1', async () => {
        rows = [page('a', '2026-12-01', 5)];

        await createLessonPage(newPage);

        expect(inserted[0]?.position).toBe(1);
    });

    it('gives each page its own id', async () => {
        await createLessonPage(newPage);
        await createLessonPage(newPage);

        expect(inserted[0]?.id).not.toBe(inserted[1]?.id);
        expect(inserted.map((row) => row.position)).toEqual([1, 2]);
    });
});

describe('updateLessonPage', () => {
    it('sends only paper, student_can_draw, shared and title', async () => {
        rows = [page('a', '2026-12-08', 1)];
        const widened = {
            paper: 'blank',
            student_can_draw: false,
            shared: false,
            title: null,
            position: 9,
            noted_on: '2026-01-01',
            document_id: 'doc-2',
            student_user_id: 'someone-else',
            author_id: 'someone-else',
        } as Parameters<typeof updateLessonPage>[1];

        const updated: LessonPageRow = await updateLessonPage('a', widened);

        expect(updates).toEqual([{ paper: 'blank', student_can_draw: false, shared: false, title: null }]);
        expect(updated.position).toBe(1);
    });

    it('leaves out settings the caller did not pass', async () => {
        rows = [page('a', '2026-12-08', 1)];

        await updateLessonPage('a', { title: 'Etude' });

        expect(updates).toEqual([{ title: 'Etude' }]);
    });
});

describe('deleteLessonPage', () => {
    it('removes only that page', async () => {
        rows = [page('a', '2026-12-08', 1), page('b', '2026-12-08', 2)];

        await deleteLessonPage('a');

        expect(rows.map((row) => row.id)).toEqual(['b']);
    });
});

describe('listPageInk', () => {
    const stroke = (pageId: string | null, by: string | null, at: string, over: Row = {}): Row => ({
        document_id: DOC,
        lesson_page_id: pageId,
        created_by: by,
        created_at: at,
        deleted_at: null,
        ...over,
    });

    it('folds live page strokes into who drew and on which local days', async () => {
        strokes = [
            stroke('p1', AUTHOR, new Date(2026, 11, 3, 9).toISOString()),
            stroke('p1', 'student-1', new Date(2026, 11, 3, 18).toISOString()),
            stroke('p1', AUTHOR, new Date(2026, 11, 12, 20).toISOString()),
            stroke('p1', null, new Date(2026, 11, 12, 21).toISOString()),
            stroke('p1', 'erased', new Date(2026, 11, 14).toISOString(), { deleted_at: '2026-12-14T00:00:00Z' }),
            stroke(null, AUTHOR, new Date(2026, 11, 15).toISOString()),
            stroke('p2', AUTHOR, new Date(2026, 11, 15).toISOString(), { document_id: 'doc-2' }),
        ];

        const ink = await listPageInk(DOC);

        expect([...ink.keys()]).toEqual(['p1']);
        expect(ink.get('p1')).toEqual({
            authors: new Set([AUTHOR, 'student-1']),
            days: new Set(['2026-12-03', '2026-12-12']),
        });
    });

    it('reads every stroke past the 1,000-row response cap', async () => {
        strokes = [
            ...Array.from({ length: 1000 }, (_, index) =>
                stroke('p1', AUTHOR, new Date(2026, 7, 19, 9, 0, index).toISOString(), { id: `t${index}` }),
            ),
            stroke('p1', 'student-1', new Date(2026, 7, 26, 18).toISOString(), { id: 'u1' }),
        ];

        const ink = await listPageInk(DOC);

        expect(ink.get('p1')).toEqual({
            authors: new Set([AUTHOR, 'student-1']),
            days: new Set(['2026-08-19', '2026-08-26']),
        });
    });
});
