import { compareRosterStudents } from '@/features/roster/rosterOrder';
import { getDb, type CachedRoster } from '@/sync/db';
import type { ManagedStudentRow } from '@/types/database';

type AssignmentRevs = Array<[string, string]>;

export type RosterCacheBasis = { cachedAt: string; revs: AssignmentRevs | undefined } | null;

export const readRosterCacheBasis = async (userId: string): Promise<RosterCacheBasis> =>
    getDb()
        .rosterCache.get(userId)
        .then((cached) => (cached ? { cachedAt: cached.cachedAt, revs: cached.assignmentRevs } : null))
        .catch(() => null);

const countOf = (counts: Array<[string, number]>, studentUserId: string) =>
    counts.find(([id]) => id === studentUserId)?.[1] ?? 0;

const revOf = (revs: AssignmentRevs | undefined, studentUserId: string) =>
    revs?.find(([id]) => id === studentUserId)?.[1];

/** True when no write has renewed the student's revision since `basis` was read. */
const sameStudentRev = (cached: CachedRoster, basis: RosterCacheBasis, studentUserId: string) =>
    revOf(cached.assignmentRevs, studentUserId) === revOf(basis?.revs, studentUserId);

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
            const assignmentRevs: AssignmentRevs = [
                ...(cached.assignmentRevs ?? []).filter(([id]) => id !== studentUserId),
                [studentUserId, crypto.randomUUID()],
            ];
            await db.rosterCache.put({ ...cached, assignmentCounts, assignmentRevs });
        })
        .catch(() => undefined);
};

export const persistAssignmentCount = async (
    userId: string,
    studentUserId: string,
    count: number,
    basis: RosterCacheBasis,
): Promise<void> =>
    writeAssignmentCount(
        userId,
        studentUserId,
        count,
        (cached) =>
            countOf(cached.assignmentCounts, studentUserId) !== count &&
            cached.cachedAt === basis?.cachedAt &&
            sameStudentRev(cached, basis, studentUserId),
    );

/**
 * Applies a count change made against `basis` unless the student's count changed since, renewing
 * the student's revision even when the snapshot already holds `to`, so older reads cannot undo it.
 * A change that left the count alone (`from` equals `to`) writes only to correct a stale count.
 * When neither snapshot has a revision for the student (saved before revisions), it applies over
 * the unchanged basis snapshot, and over any other only when its count is `from` or `to`.
 */
export const persistAssignmentChange = async (
    userId: string,
    studentUserId: string,
    change: { basis: RosterCacheBasis; from: number; to: number },
): Promise<void> =>
    writeAssignmentCount(userId, studentUserId, change.to, (cached) => {
        const count = countOf(cached.assignmentCounts, studentUserId);
        if (
            (change.from === change.to && count === change.to) ||
            !sameStudentRev(cached, change.basis, studentUserId)
        ) {
            return false;
        }
        return (
            revOf(cached.assignmentRevs, studentUserId) !== undefined ||
            cached.cachedAt === change.basis?.cachedAt ||
            count === change.from ||
            count === change.to
        );
    });

const revisedRevs = (prior: CachedRoster | undefined, assignmentCounts: Array<[string, number]>): AssignmentRevs => {
    const priorCounts = prior?.assignmentCounts ?? [];
    const priorRevs = prior?.assignmentRevs ?? [];
    const ids = new Set([...priorCounts, ...assignmentCounts, ...priorRevs].map(([id]) => id));
    const assignmentRevs: AssignmentRevs = [];
    for (const id of ids) {
        const rev =
            countOf(priorCounts, id) === countOf(assignmentCounts, id) ? revOf(priorRevs, id) : crypto.randomUUID();
        if (rev) {
            assignmentRevs.push([id, rev]);
        }
    }
    return assignmentRevs;
};

/**
 * `counts`, except that a student whose revision changed since `basis` keeps its cached count:
 * counts read against `basis` are older than the acknowledged change that renewed the revision.
 */
const withChangesSince = (
    cached: CachedRoster | undefined,
    basis: RosterCacheBasis,
    counts: Array<[string, number]>,
): Array<[string, number]> => {
    if (!cached) {
        return counts;
    }
    const changed = new Set(
        [...cached.assignmentCounts, ...(cached.assignmentRevs ?? [])]
            .map(([id]) => id)
            .filter((id) => !sameStudentRev(cached, basis, id)),
    );
    return [...counts.filter(([id]) => !changed.has(id)), ...cached.assignmentCounts.filter(([id]) => changed.has(id))];
};

/** Writes counts read against `basis` into the existing snapshot; does nothing when there is none. */
export const persistAssignmentCounts = async (
    userId: string,
    counts: Array<[string, number]>,
    basis: RosterCacheBasis,
): Promise<void> => {
    const db = getDb();
    await db
        .transaction('rw', db.rosterCache, async () => {
            const prior = await db.rosterCache.get(userId);
            if (!prior) {
                return;
            }
            const assignmentCounts = withChangesSince(prior, basis, counts);
            await db.rosterCache.put({
                ...prior,
                assignmentCounts,
                assignmentRevs: revisedRevs(prior, assignmentCounts),
            });
        })
        .catch(() => undefined);
};

/** Best-effort snapshot for the next mount's instant paint; a refused write costs nothing. */
export const persistRosterSnapshot = async (
    userId: string,
    students: ManagedStudentRow[],
    counts: Array<[string, number]>,
    basis: RosterCacheBasis,
): Promise<void> => {
    const db = getDb();
    await db
        .transaction('rw', db.rosterCache, async () => {
            const prior = await db.rosterCache.get(userId);
            const assignmentCounts = withChangesSince(prior, basis, counts);
            await db.rosterCache.put({
                userId,
                students,
                assignmentCounts,
                assignmentRevs: revisedRevs(prior, assignmentCounts),
                cachedAt: new Date().toISOString(),
            });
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
