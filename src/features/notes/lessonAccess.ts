import type { LessonPageRow, MemberRole } from '@/types/database';

export const sharedWithStudent = (page: Pick<LessonPageRow, 'shared' | 'student_user_id'>, userId?: string | null) =>
    page.shared && page.student_user_id !== null && (!userId || page.student_user_id === userId);

export const canDrawOnPage = (
    page: LessonPageRow,
    role: MemberRole | null,
    authorId: string | null,
    readOnly: boolean,
) =>
    !readOnly &&
    Boolean(authorId) &&
    (role === 'owner' || (role !== null && page.shared && page.student_can_draw && page.student_user_id === authorId));
