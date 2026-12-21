import { describe, expect, it } from 'vitest';

import {
    pageChips,
    pageHeader,
    settingsLine,
    studentPageLine,
    teacherWriting,
    watchingLine,
} from '@/features/viewer/lessonPage/lessonPageLabels';
import type { PresencePeer } from '@/sync/wire';
import type { LessonPageRow } from '@/types/database';

const row = (fields: Partial<LessonPageRow> = {}): LessonPageRow => ({
    id: crypto.randomUUID(),
    document_id: 'doc-1',
    student_user_id: 'ana',
    author_id: 'teacher-1',
    noted_on: '2026-12-15',
    position: 1,
    paper: 'staff',
    student_can_draw: false,
    shared: true,
    title: null,
    last_written_at: null,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    ...fields,
});

const ana = { studentUserId: 'ana', displayName: 'Ana' };
const ben = { studentUserId: 'ben', displayName: 'Ben' };
const peer = (userId: string, name: string): PresencePeer => ({
    userId,
    name,
    color: '#16a34a',
    page: 0,
    isAnonymous: false,
});

describe('pageHeader', () => {
    it('reads the page in the middle of a past day of another year', () => {
        const day = [row({ position: 1 }), row({ position: 2 }), row({ position: 3 })].map((page) => ({
            ...page,
            noted_on: '2025-03-04',
        }));
        expect(pageHeader(day[1]!, [day[2]!, day[0]!, day[1]!], '2026-12-15')).toBe(
            'Lesson page · Tue Mar 4, 2025 · page 2 of 3',
        );
    });

    it('drops the year on an earlier day this year', () => {
        const page = row({ noted_on: '2026-12-08' });
        expect(pageHeader(page, [page], '2026-12-15')).toBe('Lesson page · Tue Dec 8 · page 1 of 1');
    });
});

describe('studentPageLine', () => {
    it('dates the page and adds the writing status only when present', () => {
        const today = '2026-12-15';
        expect(studentPageLine(row(), today, true)).toBe('Today · Tue, Dec 15 · your teacher is writing');
        expect(studentPageLine(row(), today, false)).toBe('Today · Tue, Dec 15');
        expect(studentPageLine(row({ noted_on: '2026-12-10' }), today, false)).toBe('Thu, Dec 10');
        expect(studentPageLine(row({ noted_on: '2025-03-04' }), today, false)).toBe('Tue, Mar 4, 2025');
    });

    it('ignores the student and peers viewing another page', () => {
        const page = row();
        const self = { ...peer('ana', 'Ana'), lessonPageId: page.id };
        const teacher = { ...peer('teacher-1', 'Teacher'), lessonPageId: row().id };
        expect(teacherWriting([self, teacher], page, 'ana')).toBe(false);
        expect(teacherWriting([{ ...teacher, lessonPageId: page.id }], page, 'ana')).toBe(true);
    });
});

describe('settingsLine', () => {
    it('formats title, comma date, and matching student copy suffix', () => {
        expect(settingsLine(row(), [ana])).toBe("Lesson page · Tue, Dec 15 · Ana's copy");
        expect(settingsLine(row({ title: 'Scales' }), [ana], '2026-12-15')).toBe("Scales · Tue, Dec 15 · Ana's copy");
        expect(settingsLine(row({ noted_on: '2025-03-04' }), [ana], '2026-12-15')).toBe(
            "Lesson page · Tue, Mar 4, 2025 · Ana's copy",
        );
    });

    it('drops the copy suffix for solo copies, unassigned pages, and removed students', () => {
        expect(settingsLine(row({ student_user_id: null }), [])).toBe('Lesson page · Tue, Dec 15');
        expect(settingsLine(row({ student_user_id: null }), [ana, ben])).toBe('Lesson page · Tue, Dec 15');
        expect(settingsLine(row({ student_user_id: 'ben' }), [ana])).toBe('Lesson page · Tue, Dec 15');
    });
});

describe('pageChips', () => {
    it('returns the single Only you chip when shared is false on a shared copy', () => {
        expect(pageChips(row({ student_can_draw: false, shared: false }), [ana])).toEqual([
            { text: 'Only you', tone: 'neutral' },
        ]);
        expect(pageChips(row({ student_can_draw: true, shared: false }), [ana, ben])).toEqual([
            { text: 'Only you', tone: 'neutral' },
        ]);
    });

    it('returns no chips on a solo copy even when shared is false', () => {
        expect(pageChips(row({ student_user_id: null, shared: false }), [])).toEqual([]);
    });

    it('uses neutral and ok tones for default shared pages', () => {
        expect(pageChips(row({ student_can_draw: false, shared: true }), [ana])).toEqual([
            { text: 'Only you draw', tone: 'neutral' },
            { text: 'Visible to Ana', tone: 'ok' },
        ]);
    });

    it('uses accent tone for shared drawing on single-student and multi-student copies', () => {
        expect(pageChips(row({ student_can_draw: true, shared: true }), [ana])).toEqual([
            { text: 'Ana can draw', tone: 'accent' },
            { text: 'Visible to Ana', tone: 'ok' },
        ]);
        expect(pageChips(row({ student_user_id: null, student_can_draw: true }), [ana, ben])).toEqual([
            { text: 'Your students can draw', tone: 'accent' },
            { text: 'Visible to your students', tone: 'ok' },
        ]);
    });
});

describe('pageChips for a student no longer on the roster', () => {
    it('never names another student', () => {
        expect(pageChips(row({ student_user_id: 'ben', student_can_draw: true }), [ana])).toEqual([
            { text: 'The student can draw', tone: 'accent' },
            { text: 'Visible to the student', tone: 'ok' },
        ]);
    });
});

describe('watchingLine', () => {
    it('says nobody is watching when no student is present', () => {
        expect(watchingLine([ana], [peer('teacher-1', 'You')])).toBeNull();
    });

    it('reads your students when several are present', () => {
        expect(watchingLine([ana, ben], [peer('ana', 'Ana'), peer('ben', 'Ben')])).toBe('Your students are watching');
    });
});
