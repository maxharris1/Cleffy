import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LessonPageRow } from '@/types/database';

type Row = Record<string, unknown>;

const AUTHOR = 'teacher-1';
const DOC = 'doc-1';

let rows: Row[];
let inserted: Row[];
let updates: Row[];

const query = () => {
    const filters: [string, unknown][] = [];
    const orders: [string, boolean][] = [];
    let limit = Infinity;
    let patch: Row | null = null;
    let remove = false;

    const run = () => {
        let result = rows.filter((row) => filters.every(([column, value]) => row[column] === value));
        if (patch) {
            updates.push(patch);
            result = result.map((row) => Object.assign(row, patch));
        }
        if (remove) {
            rows = rows.filter((row) => !result.includes(row));
        }
        result = [...result].sort((a, b) => {
            for (const [column, ascending] of orders) {
                const left = a[column] as string | number;
                const right = b[column] as string | number;
                if (left !== right) {
                    return (left < right ? -1 : 1) * (ascending ? 1 : -1);
                }
            }
            return 0;
        });
        return result.slice(0, limit);
    };

    const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            return builder;
        },
        order: (column: string, { ascending }: { ascending: boolean }) => {
            orders.push([column, ascending]);
            return builder;
        },
        limit: (count: number) => {
            limit = count;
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
            expect(table).toBe('lesson_pages');
            return query();
        },
    }),
}));

const { createLessonPage, deleteLessonPage, listLessonPages, updateLessonPage } = await import('./lessonPagesService');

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
