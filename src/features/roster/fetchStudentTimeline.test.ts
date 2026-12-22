import { expect, it } from 'vitest';

import { fetchStudentTimeline } from '@/features/roster/rosterService';
import { datedRows, serveRows } from '@/features/student/pagedStudentReads.fixture';

it('returns all 1300 practice notes once in order across a page boundary with tied timestamps', async () => {
    const notes = datedRows(1300).map((row) => ({
        ...row,
        noted_on: '2026-01-01',
        student_user_id: 'student',
        document_id: 'score',
    }));
    notes[0]!.noted_on = '2026-01-02';
    notes[0]!.created_at = notes.at(-1)!.created_at;
    serveRows({
        practice_notes: [...notes, { ...notes[0]!, id: 'other', student_user_id: 'other' }].reverse(),
        documents: [{ id: 'score', title: 'Sonata' }],
    });

    const timeline = await fetchStudentTimeline('student');
    const ids = timeline.map(({ note }) => note.id);
    expect(new Set(ids).size).toBe(1300);
    expect(ids).toEqual(notes.map((note) => note.id));
    expect(timeline.at(-1)?.documentTitle).toBe('Sonata');
});
