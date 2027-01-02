import { createClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

interface AssignedRow {
    document_id: string;
    student_user_id: string;
    documents: { copy_of: string | null; copy_kind: CopyKind | null } | null;
}

const MAX_ROWS = 1000;

/** What the fake PostgREST answers the assignments read with: rows, or a refusal. */
const server: { assignments: AssignedRow[]; refusal: string | null } = { assignments: [], refusal: null };
const requests: URL[] = [];

const transport = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url);
    if (url.pathname.endsWith('/assignments')) {
        if (server.refusal !== null) {
            return Response.json({ message: server.refusal }, { status: 400 });
        }
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? MAX_ROWS), MAX_ROWS);
        return Response.json(server.assignments.slice(offset, offset + limit));
    }
    if (url.pathname.endsWith('/managed_students')) {
        return Response.json(roster.map((row) => ({ ...row, archived_at: null })));
    }
    return new Response('not found', { status: 404 });
};

const client = createClient('http://postgrest.test', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: transport },
});

vi.mock('@/lib/supabase', () => ({ getSupabase: () => client }));

describe('fetchCopyIndex', () => {
    const given = (documents: AssignedRow['documents'], documentId: string, ...students: string[]): AssignedRow[] =>
        assigned(documentId, ...students).map((row) => ({ ...row, documents }));

    const requestsTo = (table: string) => requests.filter(({ pathname }) => pathname.endsWith(`/${table}`));

    beforeEach(() => {
        requests.length = 0;
        server.refusal = null;
        server.assignments = [
            ...given({ copy_of: 'o1', copy_kind: 'group' }, 'g1', 'u-leo', 'u-chloe'),
            ...given({ copy_of: 'o1', copy_kind: 'student' }, 'c1', 'u-ana'),
        ];
    });

    it('labels every copy the teacher assigned from the live rows', async () => {
        const index = await fetchCopyIndex();

        expect(index.byOriginal.get('o1')?.map(copyLabel)).toEqual(['Chloe + Leo', 'Ana’s copy']);
        expect(index.byStudent.get('r-leo')?.map((found) => copyMenuDetail(found, 'r-leo'))).toEqual([
            'Shared with Chloe',
        ]);
    });

    it('reads the copy columns with the assignments, not in a second documents request', async () => {
        await fetchCopyIndex();

        expect(requestsTo('documents')).toEqual([]);
        expect(requestsTo('assignments').map(({ searchParams }) => searchParams.get('select'))).toEqual([
            'document_id,student_user_id,documents(copy_of,copy_kind)',
        ]);
        expect(requests).toHaveLength(2);
    });

    it('makes one copy of a group copy that several members were given', async () => {
        const index = await fetchCopyIndex();

        expect([...index.byCopy.keys()]).toEqual(['g1', 'c1']);
        expect(index.byOriginal.get('o1')?.map(({ id }) => id)).toEqual(['g1', 'c1']);
        expect(index.byCopy.get('g1')?.members).toEqual([member('Chloe'), member('Leo')]);
    });

    it('skips an assignment whose document cannot be read', async () => {
        server.assignments = [...given(null, 'hidden', 'u-dev'), ...server.assignments];

        const index = await fetchCopyIndex();

        expect([...index.byCopy.keys()]).toEqual(['g1', 'c1']);
        expect(index.byStudent.has('r-dev')).toBe(false);
    });

    it('pages past 1,000 assignments, newest first with id as the tie-break', async () => {
        server.assignments = Array.from({ length: MAX_ROWS + 1 }, (_, n) =>
            given({ copy_of: `o${n}`, copy_kind: 'student' }, `c${n}`, 'u-leo'),
        ).flat();

        const index = await fetchCopyIndex();

        expect(index.byCopy.size).toBe(MAX_ROWS + 1);
        expect(index.byOriginal.get(`o${MAX_ROWS}`)?.map(copyLabel)).toEqual(['Leo’s copy']);
        const pages = requestsTo('assignments').map(({ searchParams }) => searchParams);
        expect(pages.map((params) => params.get('offset'))).toEqual(['0', String(MAX_ROWS)]);
        expect(pages.map((params) => params.get('order'))).toEqual([
            'created_at.desc,id.asc',
            'created_at.desc,id.asc',
        ]);
    });

    it('says score copies could not be loaded when the read is refused', async () => {
        server.refusal = 'permission denied';

        await expect(fetchCopyIndex()).rejects.toThrow('Could not load score copies: permission denied');
    });
});
