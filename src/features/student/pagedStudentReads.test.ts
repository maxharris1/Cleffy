// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';

import { datedRows, serveRows } from '@/features/student/pagedStudentReads.fixture';
import { fetchMyAssignments } from '@/features/student/studentApi';
import { fetchAddedOriginals, useAddedByFirstName } from '@/features/student/teacherAddedScores';

const assignedScores = (count: number) => {
    const assignments = datedRows(count).map((row) => ({ ...row, document_id: `doc-${row.id}` }));
    const documents = assignments.map(({ document_id }) => ({ id: document_id }));
    const batches = serveRows({ assignments: [...assignments].reverse(), documents });
    return { assignments, batches };
};

it('loads 250 assigned scores newest first with at most 100 document ids per request', async () => {
    const { assignments, batches } = assignedScores(250);
    const cards = await fetchMyAssignments();

    expect(batches.map((ids) => ids.length)).toEqual([100, 100, 50]);
    expect(cards.map(({ document }) => document.id)).toEqual(assignments.map((row) => row.document_id));
});

it('looks up shared ids once and omits only assignments with missing documents', async () => {
    const assignments = datedRows(3).map((row, i) => ({ ...row, document_id: i === 1 ? 'gone' : 'shared' }));
    const batches = serveRows({ assignments, documents: [{ id: 'shared' }] });

    const cards = await fetchMyAssignments();

    expect(batches).toEqual([['shared', 'gone']]);
    expect(cards.map((card) => card.assignment)).toEqual([assignments[0], assignments[2]]);
});

it('returns all 1500 assignments once in order across a page boundary with tied timestamps', async () => {
    const { assignments } = assignedScores(1500);
    const cards = await fetchMyAssignments();
    const ids = cards.map(({ assignment }) => assignment.id);

    expect(new Set(ids).size).toBe(1500);
    expect(ids).toEqual(assignments.map((row) => row.id));
});

const originals = datedRows(1200).map((row) => ({
    ...row,
    owner_id: 'teacher',
    added_by_student: 'student',
    archived_at: null,
    copy_kind: null,
}));

it('counts all 1200 active originals added by this student across pages', async () => {
    const original = originals[0]!;
    serveRows({
        documents: [
            ...originals,
            { ...original, id: 'copy', copy_kind: 'student' },
            { ...original, id: 'archived', archived_at: original.created_at },
            { ...original, id: 'other', added_by_student: 'someone-else' },
        ],
    });

    const added = await fetchAddedOriginals('student');
    expect(added.size).toBe(1200);
    expect(added).toEqual(new Map(originals.map((row) => [row.id, row.created_at])));
});

it('finds the student name for a score on the second page of 1200 originals', async () => {
    serveRows({
        documents: originals,
        managed_students: [{ id: 'roster', student_user_id: 'student', display_name: 'Ana Reyes' }],
    });
    const score = originals[1100]!;
    const { result } = renderHook(() => useAddedByFirstName('teacher', score.id, score.created_at));

    await waitFor(() => expect(result.current).toBe('Ana'));
});
