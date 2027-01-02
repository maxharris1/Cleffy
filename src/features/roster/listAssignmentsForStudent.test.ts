import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nextDueOf } from '@/features/roster/nextDue';
import {
    documentThumbRevs,
    listAssignmentsForStudent,
    listAssignmentsForStudents,
    readAssignmentsByStudent,
    type RosterAssignment,
} from '@/features/roster/rosterService';
import type { AssignmentRow } from '@/types/database';

const MAX_ROWS = 1000;

const assignment = (n: number, studentUserId: string): AssignmentRow => ({
    id: `a-${String(n).padStart(5, '0')}`,
    document_id: `doc-${n}`,
    student_user_id: studentUserId,
    assigned_by: 'teacher-1',
    note: null,
    due_at: null,
    access: 'edit',
    created_at: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
    updated_at: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
});

const table: AssignmentRow[] = [];
let documentsFail = false;

const transport = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const params = url.searchParams;
    if (url.pathname.endsWith('/documents')) {
        if (documentsFail) {
            return Response.json({ message: 'documents offline' }, { status: 500 });
        }
        const ids = (params.get('id') ?? '').replace(/^in\.\(|\)$/g, '').split(',');
        return Response.json(
            ids.slice(0, MAX_ROWS).map((id) => ({
                id: id.replace(/"/g, ''),
                title: `Title of ${id}`,
                copy_of: `original-of-${id.replace(/"/g, '')}`,
                content_rev: 9,
                thumb_rev: 9,
            })),
        );
    }
    const student = params.get('student_user_id')?.replace(/^eq\./, '');
    const rows = table
        .filter((row) => student === undefined || row.student_user_id === student)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const offset = Number(params.get('offset') ?? 0);
    const limit = Math.min(Number(params.get('limit') ?? MAX_ROWS), MAX_ROWS);
    return Response.json(rows.slice(offset, offset + limit));
});

const client = createClient('http://postgrest.test', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: transport },
});

vi.mock('@/lib/supabase', () => ({ getSupabase: () => client }));

describe('listAssignmentsForStudent', () => {
    it('finds the student’s one assignment beneath a thousand newer ones to other students', async () => {
        table.length = 0;
        table.push(assignment(0, 'leo'));
        for (let n = 1; n <= MAX_ROWS; n++) {
            table.push(assignment(n, `other-${n % 7}`));
        }

        const rows = await listAssignmentsForStudent('leo');

        expect(rows.map(({ assignment: row }) => row.id)).toEqual(['a-00000']);
        expect(rows[0]?.documentTitle).toBe('Title of doc-0');
        expect(rows[0]?.copyOf).toBe('original-of-doc-0');
    });

    it('reads every page when the student alone has more assignments than one response holds', async () => {
        table.length = 0;
        for (let n = 0; n < MAX_ROWS + 5; n++) {
            table.push(assignment(n, 'leo'));
        }

        const rows = await listAssignmentsForStudent('leo');

        expect(rows).toHaveLength(MAX_ROWS + 5);
        expect(new Set(rows.map(({ assignment: row }) => row.id)).size).toBe(MAX_ROWS + 5);
    });

    it('gives every assignment its score’s title and preview revisions when they outnumber one response', async () => {
        table.length = 0;
        for (let n = 0; n < MAX_ROWS + 5; n++) {
            table.push(assignment(n, 'leo'));
        }

        const rows = await listAssignmentsForStudent('leo');
        const thumbs = await documentThumbRevs(rows.map(({ assignment: row }) => row.document_id));

        expect({
            assignments: rows.length,
            knownTitles: rows.filter(
                ({ assignment: row, documentTitle }) => documentTitle === `Title of ${row.document_id}`,
            ).length,
            knownThumbs: rows.filter(({ assignment: row }) => thumbs.get(row.document_id)?.thumbRev === 9).length,
            unknownTitles: rows.filter(({ documentTitle }) => documentTitle === 'Untitled score').length,
        }).toEqual({
            assignments: MAX_ROWS + 5,
            knownTitles: MAX_ROWS + 5,
            knownThumbs: MAX_ROWS + 5,
            unknownTitles: 0,
        });
    });
});

describe('listAssignmentsForStudents', () => {
    it('gives the roster the same next due as the student page beneath a thousand newer assignments', async () => {
        table.length = 0;
        table.push({ ...assignment(0, 'leo'), due_at: '2099-06-15T12:00:00Z' });
        for (let n = 1; n <= MAX_ROWS; n++) {
            table.push(assignment(n, `other-${n % 7}`));
        }

        const roster = (await listAssignmentsForStudents()).get('leo') ?? [];
        const detail = await listAssignmentsForStudent('leo');

        expect({ count: roster.length, due: nextDueOf(roster) }).toEqual({
            count: detail.length,
            due: nextDueOf(detail),
        });
        expect(nextDueOf(roster)).toBe('2099-06-15T12:00:00Z');
        const batchedReads = transport.mock.calls.filter(([input]) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            return url.pathname.endsWith('/assignments') && !url.searchParams.has('student_user_id');
        });
        expect(batchedReads).toHaveLength(2);
    });
});

describe('readAssignmentsByStudent', () => {
    const requestsTo = (path: string) =>
        transport.mock.calls.filter(([input]) =>
            new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(path),
        );

    beforeEach(() => {
        table.length = 0;
        for (let n = 0; n < MAX_ROWS + 205; n++) {
            const due = n % 3 === 0 ? new Date(Date.UTC(2099, 0, 1 + ((n * 37) % 300))).toISOString() : null;
            table.push({ ...assignment(n, `student-${n % 7}`), due_at: due });
        }
        transport.mockClear();
    });

    afterEach(() => {
        documentsFail = false;
        transport.mockClear();
    });

    it('gives the counts and due dates listAssignmentsForStudents gives, past one response', async () => {
        const summarise = (grouped: Map<string, Pick<RosterAssignment, 'assignment'>[]>) =>
            [...grouped].map(([id, rows]) => ({
                id,
                count: rows.length,
                due: nextDueOf(rows),
                rows: rows.map(({ assignment: row }) => row),
            }));

        const summary = summarise(await readAssignmentsByStudent());

        expect(summary).toEqual(summarise(await listAssignmentsForStudents()));
        expect(summary.reduce((total, { count }) => total + count, 0)).toBe(MAX_ROWS + 205);
        expect(summary.filter(({ due }) => due !== null)).toHaveLength(7);
    });

    it('asks for the assignment pages and no score titles', async () => {
        await readAssignmentsByStudent();

        expect(requestsTo('/assignments')).toHaveLength(2);
        expect(requestsTo('/documents')).toHaveLength(0);
    });

    it('still resolves when score titles cannot be read', async () => {
        documentsFail = true;

        await expect(listAssignmentsForStudents()).rejects.toThrow('documents offline');
        expect((await readAssignmentsByStudent()).size).toBe(7);
    });
});
