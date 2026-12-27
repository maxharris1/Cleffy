import { expect, it } from 'vitest';

import { listNoteRecipients, listNotes } from '@/features/notes/notesService';
import { datedRows, serveRows } from '@/features/student/pagedStudentReads.fixture';

it('lists all 1200 notes on a score once in order when tied timestamps straddle a page boundary', async () => {
    const notes = datedRows(1200).map((row) => ({ ...row, noted_on: '2026-01-01', document_id: 'score' }));
    notes[0]!.noted_on = '2026-01-02';
    notes[0]!.created_at = notes.at(-1)!.created_at;
    serveRows({ practice_notes: [...notes, { ...notes[0]!, id: 'other', document_id: 'other' }].reverse() });

    const listed = await listNotes('score');

    expect(listed.map((note) => note.id)).toEqual(notes.map((note) => note.id));
});

it('names all 1199 active students of 1200 assigned, looking up at most 100 per request', async () => {
    const students = datedRows(1200).map(({ id, created_at }, n) => ({
        id: `roster-${id}`,
        student_user_id: `student-${id}`,
        display_name: `Student ${id}`,
        archived_at: n === 0 ? created_at : null,
    }));
    const batches = serveRows({
        assignments: [
            ...students.map(({ student_user_id }) => ({
                id: `assignment-${student_user_id}`,
                document_id: 'score',
                student_user_id,
            })),
            { id: 'other', document_id: 'other', student_user_id: 'student-elsewhere' },
        ].reverse(),
        managed_students: [
            ...students,
            { id: 'elsewhere', student_user_id: 'student-elsewhere', display_name: 'Elsewhere', archived_at: null },
        ],
    });

    const recipients = await listNoteRecipients('score');

    expect(recipients).toHaveLength(1199);
    expect(new Map(recipients.map((r) => [r.studentUserId, r.displayName]))).toEqual(
        new Map(students.slice(1).map((s) => [s.student_user_id, s.display_name])),
    );
    expect(batches.map((ids) => ids.length)).toEqual(Array(12).fill(100));
});
