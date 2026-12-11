import { createClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
    buildCopyIndex,
    copyLabel,
    copiesOfScore,
    copyMenuDetail,
    fetchCopyIndex,
    groupCopyNames,
    withoutCopy,
    type CopyMember,
    type ScoreCopy,
} from '@/features/roster/copyIndex';
import type { CopyKind } from '@/types/database';

const roster = [
    { id: 'r-ana', student_user_id: 'u-ana', display_name: 'Ana Ruiz' },
    { id: 'r-chloe', student_user_id: 'u-chloe', display_name: 'Chloe Martin' },
    { id: 'r-dev', student_user_id: 'u-dev', display_name: 'Dev Patel' },
    { id: 'r-leo', student_user_id: 'u-leo', display_name: 'Leo' },
];

const assigned = (documentId: string, ...students: string[]) =>
    students.map((student) => ({ document_id: documentId, student_user_id: student }));

const copyRow = (id: string, kind: CopyKind | null, copyOf: string | null = `orig-${id}`) => ({
    id,
    copy_of: copyOf,
    copy_kind: kind,
});

const member = (name: string): CopyMember => {
    const row = roster.find((student) => student.display_name.startsWith(name));
    if (!row) {
        throw new Error(`no roster row for ${name}`);
    }
    return { studentUserId: row.student_user_id, rosterId: row.id, name: row.display_name };
};

const copy = (kind: CopyKind, ...names: string[]): ScoreCopy => ({
    id: 'c',
    originalId: 'o',
    kind,
    members: names.map(member),
});

describe('buildCopyIndex', () => {
    it('indexes a student copy by original, by student and by copy', () => {
        const index = buildCopyIndex(assigned('c1', 'u-leo'), [copyRow('c1', 'student', 'o1')], roster);

        const expected: ScoreCopy = { id: 'c1', originalId: 'o1', kind: 'student', members: [member('Leo')] };
        expect(index.byCopy.get('c1')).toEqual(expected);
        expect(index.byOriginal.get('o1')).toEqual([expected]);
        expect(index.byStudent.get('r-leo')).toEqual([expected]);
    });

    it('gives a group copy every member in roster order, once each', () => {
        const index = buildCopyIndex(
            assigned('g1', 'u-leo', 'u-ana', 'u-chloe', 'u-ana'),
            [copyRow('g1', 'group')],
            roster,
        );

        expect(index.byCopy.get('g1')?.members.map(({ rosterId }) => rosterId)).toEqual(['r-ana', 'r-chloe', 'r-leo']);
        expect(index.byStudent.get('r-chloe')?.map(({ id }) => id)).toEqual(['g1']);
        expect(index.byStudent.get('r-leo')?.map(({ id }) => id)).toEqual(['g1']);
    });

    it('adds no member for a student who is not on the roster', () => {
        const index = buildCopyIndex(assigned('g1', 'u-gone', 'u-dev'), [copyRow('g1', 'group')], roster);

        expect(index.byCopy.get('g1')?.members).toEqual([member('Dev')]);
        expect(index.byStudent.has('u-gone')).toBe(false);
    });

    it('leaves out documents that are not copies', () => {
        const index = buildCopyIndex(
            [...assigned('plain', 'u-leo'), ...assigned('unread', 'u-leo')],
            [copyRow('plain', null)],
            roster,
        );

        expect(index.byCopy.size).toBe(0);
        expect(index.byOriginal.size).toBe(0);
        expect(index.byStudent.size).toBe(0);
    });

    it('keeps a copy whose original was deleted, but not under any original', () => {
        const index = buildCopyIndex(assigned('c1', 'u-leo'), [copyRow('c1', 'student', null)], roster);

        expect(index.byOriginal.size).toBe(0);
        expect(index.byCopy.get('c1')?.originalId).toBeNull();
        expect(index.byStudent.get('r-leo')?.map(({ id }) => id)).toEqual(['c1']);
    });

    it('lists every copy of one original', () => {
        const index = buildCopyIndex(
            [...assigned('c1', 'u-leo'), ...assigned('c2', 'u-ana', 'u-dev')],
            [copyRow('c1', 'student', 'o1'), copyRow('c2', 'group', 'o1')],
            roster,
        );

        expect(index.byOriginal.get('o1')?.map(({ id }) => id)).toEqual(['c1', 'c2']);
    });
});

describe('withoutCopy', () => {
    const index = buildCopyIndex(
        [...assigned('c1', 'u-leo'), ...assigned('c2', 'u-leo', 'u-ana')],
        [copyRow('c1', 'student', 'o1'), copyRow('c2', 'group', 'o1')],
        roster,
    );

    it('drops the copy from every lookup and keeps its siblings', () => {
        const pruned = withoutCopy(index, 'c1');

        expect(pruned.byCopy.has('c1')).toBe(false);
        expect(pruned.byOriginal.get('o1')?.map(({ id }) => id)).toEqual(['c2']);
        expect(pruned.byStudent.get('r-leo')?.map(({ id }) => id)).toEqual(['c2']);
        expect(pruned.byStudent.get('r-ana')?.map(({ id }) => id)).toEqual(['c2']);
        expect(index.byCopy.has('c1')).toBe(true);
    });

    it('removes a key left with no copies', () => {
        const pruned = withoutCopy(withoutCopy(index, 'c1'), 'c2');

        expect(pruned.byOriginal.has('o1')).toBe(false);
        expect(pruned.byStudent.has('r-leo')).toBe(false);
    });

    it('returns the same index for a score that is not a copy', () => {
        expect(withoutCopy(index, 'o1')).toBe(index);
    });
});

describe('copyLabel', () => {
    it('names a student copy after its student', () => {
        expect(copyLabel(copy('student', 'Leo'))).toBe('Leo’s copy');
    });

    it('joins a group copy’s first names', () => {
        expect(copyLabel(copy('group', 'Leo', 'Chloe'))).toBe('Leo + Chloe');
    });
});

describe('copyMenuDetail', () => {
    it('calls a student copy an own copy', () => {
        expect(copyMenuDetail(copy('student', 'Leo'))).toBe('Own copy');
        expect(copyMenuDetail(copy('student', 'Leo'), 'r-leo')).toBe('Own copy');
    });

    it('lists who shares a group copy', () => {
        expect(copyMenuDetail(copy('group', 'Ana'))).toBe('Shared by Ana');
        expect(copyMenuDetail(copy('group', 'Ana', 'Dev'))).toBe('Shared by Ana and Dev');
        expect(copyMenuDetail(copy('group', 'Ana', 'Chloe', 'Dev'))).toBe('Shared by Ana, Chloe and Dev');
    });

    it('names the other members for one student', () => {
        expect(copyMenuDetail(copy('group', 'Leo', 'Chloe'), 'r-leo')).toBe('Shared with Chloe');
        expect(copyMenuDetail(copy('group', 'Ana', 'Chloe', 'Leo'), 'r-chloe')).toBe('Shared with Ana and Leo');
    });

    it('calls a group copy with no one else in it an own copy', () => {
        expect(copyMenuDetail(copy('group', 'Leo'), 'r-leo')).toBe('Own copy');
    });
});

describe('groupCopyNames', () => {
    const group = (id: string, ...names: string[]): ScoreCopy => ({
        id,
        originalId: 'o',
        kind: 'group',
        members: names.map((name) => ({ studentUserId: `u-${name}`, rosterId: `r-${name}`, name })),
    });
    const named = (...copies: ScoreCopy[]) => Object.fromEntries(groupCopyNames(copies));

    it('adds last initials and full-name details when two groups share first names', () => {
        expect(named(group('g1', 'Ana Ruiz', 'Dev Patel'), group('g2', 'Ana Quinn', 'Dev Ross'))).toEqual({
            g1: { label: 'Ana R. + Dev P.', detail: 'Shared by Ana Ruiz and Dev Patel' },
            g2: { label: 'Ana Q. + Dev R.', detail: 'Shared by Ana Quinn and Dev Ross' },
        });
    });

    it('keeps first names for groups that do not collide', () => {
        expect(named(group('g1', 'Ana Ruiz', 'Dev Patel'))).toEqual({
            g1: { label: 'Ana + Dev', detail: 'Shared by Ana and Dev' },
        });
        expect(
            named(
                group('g1', 'Ana Ruiz', 'Dev Patel'),
                group('g2', 'Chloe Martin', 'Dev Ross'),
                copy('student', 'Leo'),
            ),
        ).toEqual({
            g1: { label: 'Ana + Dev', detail: 'Shared by Ana and Dev' },
            g2: { label: 'Chloe + Dev', detail: 'Shared by Chloe and Dev' },
        });
    });

    it('only lengthens the groups that collide', () => {
        expect(
            named(
                group('g1', 'Ana Ruiz', 'Dev Patel'),
                group('g2', 'Ana Quinn', 'Dev Ross'),
                group('g3', 'Leo Park', 'Dev Ross'),
            ),
        ).toMatchObject({
            g1: { label: 'Ana R. + Dev P.' },
            g2: { label: 'Ana Q. + Dev R.' },
            g3: { label: 'Leo + Dev' },
        });
    });

    it('falls back to full names when last initials still collide', () => {
        expect(named(group('g1', 'Ana Ruiz', 'Dev Patel'), group('g2', 'Ana Reed', 'Dev Patel'))).toEqual({
            g1: { label: 'Ana Ruiz + Dev Patel', detail: 'Shared by Ana Ruiz and Dev Patel' },
            g2: { label: 'Ana Reed + Dev Patel', detail: 'Shared by Ana Reed and Dev Patel' },
        });
    });

    it('leaves a one-word name as written', () => {
        expect(named(group('g1', 'Leo', 'Dev Patel'), group('g2', 'Leo', 'Dev Ross'))).toMatchObject({
            g1: { label: 'Leo + Dev P.' },
            g2: { label: 'Leo + Dev R.' },
        });
    });

    it('gives two copies of the same group full names', () => {
        expect(named(group('g1', 'Ana Ruiz', 'Dev Patel'), group('g2', 'Ana Ruiz', 'Dev Patel'))).toEqual({
            g1: { label: 'Ana Ruiz + Dev Patel', detail: 'Shared by Ana Ruiz and Dev Patel' },
            g2: { label: 'Ana Ruiz + Dev Patel', detail: 'Shared by Ana Ruiz and Dev Patel' },
        });
    });
});

describe('copiesOfScore', () => {
    const index = buildCopyIndex(
        [...assigned('g1', 'u-ana', 'u-dev'), ...assigned('c1', 'u-leo'), ...assigned('orphan', 'u-ana')],
        [copyRow('g1', 'group', 'o1'), copyRow('c1', 'student', 'o1'), copyRow('orphan', 'student', null)],
        roster,
    );
    const ids = (found: ReturnType<typeof copiesOfScore>) => found?.copies.map(({ id }) => id);

    it('lists an original’s student copies before its group copies', () => {
        const found = copiesOfScore(index, 'o1');

        expect(found?.originalId).toBe('o1');
        expect(found?.current).toBeNull();
        expect(ids(found)).toEqual(['c1', 'g1']);
    });

    it('finds the original and siblings of a student copy', () => {
        const found = copiesOfScore(index, 'c1');

        expect(found?.originalId).toBe('o1');
        expect(found?.current?.id).toBe('c1');
        expect(ids(found)).toEqual(['c1', 'g1']);
    });

    it('is null for a score with no copies', () => {
        expect(copiesOfScore(index, 'lonely')).toBeNull();
    });

    it('lists only itself for a copy whose original is gone', () => {
        const found = copiesOfScore(index, 'orphan');

        expect(found).toEqual({
            originalId: null,
            current: index.byCopy.get('orphan'),
            copies: [index.byCopy.get('orphan')],
        });
    });
});

const transport = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/assignments')) {
        return Response.json([...assigned('g1', 'u-leo', 'u-chloe'), ...assigned('c1', 'u-ana')]);
    }
    if (url.pathname.endsWith('/managed_students')) {
        return Response.json(roster.map((row) => ({ ...row, archived_at: null })));
    }
    if (url.pathname.endsWith('/documents')) {
        const ids = (url.searchParams.get('id') ?? '').replace(/^in\.\(|\)$/g, '').split(',');
        const rows = [copyRow('g1', 'group', 'o1'), copyRow('c1', 'student', 'o1')];
        return Response.json(rows.filter((row) => ids.includes(row.id)));
    }
    return new Response('not found', { status: 404 });
});

const client = createClient('http://postgrest.test', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: transport },
});

vi.mock('@/lib/supabase', () => ({ getSupabase: () => client }));

describe('fetchCopyIndex', () => {
    it('labels every copy the teacher assigned from the live rows', async () => {
        const index = await fetchCopyIndex();

        expect(index.byOriginal.get('o1')?.map(copyLabel)).toEqual(['Chloe + Leo', 'Ana’s copy']);
        expect(index.byStudent.get('r-leo')?.map((found) => copyMenuDetail(found, 'r-leo'))).toEqual([
            'Shared with Chloe',
        ]);
    });
});
