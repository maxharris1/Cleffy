import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    persistAssignmentChange,
    persistAssignmentCount,
    persistAssignmentCounts,
    persistRosterSnapshot,
    readRosterCacheBasis,
} from '@/features/roster/rosterCache';
import { getDb } from '@/sync/db';
import type { ManagedStudentRow } from '@/types/database';

const leo: ManagedStudentRow = {
    id: 's1',
    teacher_id: 'teacher-1',
    student_user_id: 's1-user',
    display_name: 'Leo Martin',
    parent_email: null,
    auth_method: 'code',
    username: 'leo_plays',
    student_email: null,
    claimed_at: '2026-08-02T00:00:00Z',
    archived_at: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    country: null,
    age_attested_at: null,
    age_attested_min_age: null,
};

const snapshot = async (count: number) =>
    persistRosterSnapshot('teacher-1', [leo], [['s1-user', count]], await readRosterCacheBasis('teacher-1'));

const cachedCount = async () =>
    new Map((await getDb().rosterCache.get('teacher-1'))?.assignmentCounts).get('s1-user') ?? 0;

const unassign = async (basis: Awaited<ReturnType<typeof readRosterCacheBasis>>) =>
    persistAssignmentChange('teacher-1', 's1-user', { basis, from: 2, to: 1 });

beforeEach(async () => {
    await getDb().rosterCache.clear();
});

afterEach(async () => {
    vi.useRealTimers();
    await getDb().rosterCache.clear();
});

const seedLegacy = (count: number, cachedAt: string) =>
    getDb().rosterCache.put({
        userId: 'teacher-1',
        students: [leo],
        assignmentCounts: [['s1-user', count]],
        cachedAt,
    });

const cachedRev = async () => new Map((await getDb().rosterCache.get('teacher-1'))?.assignmentRevs).get('s1-user');

const freezeClock = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T00:00:00.000Z'));
};

describe('persistAssignmentChange', () => {
    it('applies the change when the snapshot is the one the basis was read from', async () => {
        await snapshot(2);
        await unassign(await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
    });

    it('applies the change over a newer snapshot that left the student’s count alone', async () => {
        await snapshot(2);
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(2);
        await unassign(basis);

        expect(await cachedCount()).toBe(1);
    });

    it('keeps a newer snapshot whose count changed and came back to the change’s from count', async () => {
        await snapshot(2);
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(3);
        await snapshot(2);
        await unassign(basis);

        expect(await cachedCount()).toBe(2);
    });

    it('falls back to the from count for a snapshot saved without revisions', async () => {
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-29T00:00:00Z',
        });
        const basis = await readRosterCacheBasis('teacher-1');
        await getDb().rosterCache.put({
            userId: 'teacher-1',
            students: [leo],
            assignmentCounts: [['s1-user', 2]],
            cachedAt: '2026-08-30T00:00:00Z',
        });
        await unassign(basis);

        expect(await cachedCount()).toBe(1);
    });

    it('keeps a newer snapshot with revisions over a change read from a snapshot saved without them', async () => {
        await seedLegacy(2, '2026-08-29T00:00:00Z');
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(3);
        await snapshot(2);
        expect(await cachedRev()).toBeDefined();

        await unassign(basis);

        expect(await cachedCount()).toBe(2);
    });

    it('applies a change read from a snapshot saved without revisions and gives the student a revision', async () => {
        await seedLegacy(2, '2026-08-29T00:00:00Z');
        await unassign(await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
        expect(await cachedRev()).toBeDefined();
    });

    it('applies a change read from an unchanged snapshot saved without revisions whose count was already stale', async () => {
        await seedLegacy(5, '2026-08-29T00:00:00Z');
        const basis = await readRosterCacheBasis('teacher-1');
        await persistAssignmentChange('teacher-1', 's1-user', { basis, from: 4, to: 3 });

        expect(await cachedCount()).toBe(3);
    });

    it('keeps a snapshot saved after a basis read without a cached roster when its count is not the change’s from count', async () => {
        await snapshot(0);
        await unassign(null);

        expect(await cachedCount()).toBe(0);
    });

    it('keeps a newer snapshot saved in the same millisecond as the basis when the student’s revision changed', async () => {
        freezeClock();
        await snapshot(2);
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(3);
        await snapshot(2);
        const current = await readRosterCacheBasis('teacher-1');
        expect(current?.cachedAt).toBe(basis?.cachedAt);
        expect(current?.revs).not.toEqual(basis?.revs);

        await unassign(basis);

        expect(await cachedCount()).toBe(2);
    });
});

describe('an access-only change', () => {
    const access = async (basis: Awaited<ReturnType<typeof readRosterCacheBasis>>) =>
        persistAssignmentChange('teacher-1', 's1-user', { basis, from: 1, to: 1 });

    it('reconciles a stale cached count over the snapshot the basis was read from', async () => {
        await snapshot(2);
        await access(await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
    });

    it('reconciles a stale cached count in a snapshot saved without revisions', async () => {
        await seedLegacy(2, '2026-08-29T00:00:00Z');
        await access(await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
    });

    it('leaves the revision alone when the snapshot already holds the result', async () => {
        await snapshot(1);
        const rev = await cachedRev();
        await access(await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
        expect(await cachedRev()).toBe(rev);
    });

    it('keeps a count changed since the basis was read', async () => {
        await snapshot(1);
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(2);
        await access(basis);

        expect(await cachedCount()).toBe(2);
    });
});

describe('a delayed assignment read after an acknowledged change', () => {
    it('keeps a change whose result the snapshot already held', async () => {
        await snapshot(1);
        const batchBasis = await readRosterCacheBasis('teacher-1');
        await unassign(await readRosterCacheBasis('teacher-1'));
        await persistAssignmentCounts('teacher-1', [['s1-user', 2]], batchBasis);

        expect(await cachedCount()).toBe(1);
    });

    it('keeps a change whose result a newer snapshot saved without revisions already held', async () => {
        await seedLegacy(2, '2026-08-29T00:00:00Z');
        const changeBasis = await readRosterCacheBasis('teacher-1');
        await seedLegacy(1, '2026-08-30T00:00:00Z');
        const batchBasis = await readRosterCacheBasis('teacher-1');
        await unassign(changeBasis);
        await persistAssignmentCounts('teacher-1', [['s1-user', 2]], batchBasis);

        expect(await cachedCount()).toBe(1);
    });

    it('still writes the read’s counts for students the change left alone', async () => {
        await persistRosterSnapshot(
            'teacher-1',
            [leo],
            [
                ['s1-user', 1],
                ['s2-user', 0],
            ],
            null,
        );
        const batchBasis = await readRosterCacheBasis('teacher-1');
        await unassign(await readRosterCacheBasis('teacher-1'));
        await persistAssignmentCounts(
            'teacher-1',
            [
                ['s1-user', 2],
                ['s2-user', 4],
            ],
            batchBasis,
        );

        const counts = new Map((await getDb().rosterCache.get('teacher-1'))?.assignmentCounts);
        expect(counts.get('s1-user')).toBe(1);
        expect(counts.get('s2-user')).toBe(4);
    });
});

describe('persistAssignmentCount', () => {
    it('writes the count over the snapshot the basis was read from', async () => {
        await snapshot(2);
        await persistAssignmentCount('teacher-1', 's1-user', 1, await readRosterCacheBasis('teacher-1'));

        expect(await cachedCount()).toBe(1);
    });

    it('keeps a newer snapshot saved in the same millisecond as the basis when the student’s revision changed', async () => {
        freezeClock();
        await snapshot(2);
        const basis = await readRosterCacheBasis('teacher-1');
        await snapshot(3);
        expect((await readRosterCacheBasis('teacher-1'))?.cachedAt).toBe(basis?.cachedAt);

        await persistAssignmentCount('teacher-1', 's1-user', 1, basis);

        expect(await cachedCount()).toBe(3);
    });
});
