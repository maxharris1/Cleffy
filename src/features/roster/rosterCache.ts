import { compareRosterStudents } from '@/features/roster/rosterOrder';
import { getDb, type CachedRoster } from '@/sync/db';
import type { ManagedStudentRow } from '@/types/database';

export type RosterCacheBasis = string | null;

export const readRosterCacheBasis = async (userId: string): Promise<RosterCacheBasis> =>
    getDb()
        .rosterCache.get(userId)
        .then((cached) => cached?.cachedAt ?? null)
        .catch(() => null);

const writeAssignmentCount = async (
    userId: string,
    studentUserId: string,
    count: number,
    shouldWrite: (cached: CachedRoster) => boolean,
): Promise<void> => {
    const db = getDb();
    await db
        .transaction('rw', db.rosterCache, async () => {
            const cached = await db.rosterCache.get(userId);
            if (!cached || !shouldWrite(cached)) {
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

export const persistAssignmentCount = async (
    userId: string,
    studentUserId: string,
    count: number,
    basis: RosterCacheBasis,
): Promise<void> => writeAssignmentCount(userId, studentUserId, count, (cached) => cached.cachedAt === basis);

export const persistAssignmentChange = async (
    userId: string,
    studentUserId: string,
    change: { basis: RosterCacheBasis; from: number; to: number },
): Promise<void> =>
    writeAssignmentCount(
        userId,
        studentUserId,
        change.to,
        (cached) =>
            cached.cachedAt === change.basis ||
            (cached.assignmentCounts.find(([id]) => id === studentUserId)?.[1] ?? 0) === change.from,
    );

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
