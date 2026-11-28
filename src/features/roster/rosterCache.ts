import { compareRosterStudents } from '@/features/roster/rosterOrder';
import { getDb } from '@/sync/db';
import type { ManagedStudentRow } from '@/types/database';

export type RosterCacheBasis = string | null;

export const readRosterCacheBasis = async (userId: string): Promise<RosterCacheBasis> =>
    getDb()
        .rosterCache.get(userId)
        .then((cached) => cached?.cachedAt ?? null)
        .catch(() => null);

/**
 * Skips the write when the roster has saved a snapshot since `basis`, which the
 * caller must read before the server read that produced `count`.
 */
export const persistAssignmentCount = async (
    userId: string,
    studentUserId: string,
    count: number,
    basis: RosterCacheBasis,
): Promise<void> => {
    const db = getDb();
    await db
        .transaction('rw', db.rosterCache, async () => {
            const cached = await db.rosterCache.get(userId);
            if (!cached || cached.cachedAt !== basis) {
                return;
            }
            const assignmentCounts: Array<[string, number]> = [
                ...cached.assignmentCounts.filter(([id]) => id !== studentUserId),
                [studentUserId, count],
            ];
            await db.rosterCache.put({ ...cached, assignmentCounts });
        })
        .catch(() => undefined);
};

/**
 * Rewrites one student in the roster snapshot after an archive or a reset (the
 * new row) or a delete (null), so the roster's first paint does not show them
 * as they were.
 */
export const persistRosterStudent = async (
    userId: string,
    studentId: string,
    row: ManagedStudentRow | null,
): Promise<void> => {
    const db = getDb();
    await db
        .transaction('rw', db.rosterCache, async () => {
            const cached = await db.rosterCache.get(userId);
            if (!cached) {
                return;
            }
            const students = row
                ? cached.students
                      .map((student) => (student.id === studentId ? row : student))
                      .sort(compareRosterStudents)
                : cached.students.filter((student) => student.id !== studentId);
            await db.rosterCache.put({ ...cached, students });
        })
        .catch(() => undefined);
};
