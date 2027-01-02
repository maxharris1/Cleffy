import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AnnotationSnapshotRow } from '@/types/database';
import type { Annotation } from '@/types/models';

/**
 * A tiny stand-in for the annotation_snapshots table behind PostgREST:
 * unique (document_id, captured_on), insert-or-ignore, and switchable
 * failure modes for the network and RLS.
 */
const server = vi.hoisted(() => ({
    rows: [] as AnnotationSnapshotRow[],
    /** Next upserts fail this way: 'network' (status 0) or 'forbidden' (403). */
    upsertFailure: null as null | 'network' | 'forbidden',
    upserts: 0,
    /** Every read, as the columns asked for and the ids that came back. */
    reads: [] as Array<{ columns: string; ids: string[] }>,
    /** Reads get no answer. */
    unreachable: false,
    /** When set, upserts wait for it — a response still on the wire. */
    gate: null as null | Promise<void>,
}));

vi.mock('@/lib/supabase', () => {
    const table = () => {
        let columns = '*';
        const filters: Array<[string, unknown]> = [];
        const matching = () =>
            server.rows.filter((row) =>
                filters.every(([col, val]) => (row as unknown as Record<string, unknown>)[col] === val),
            );
        const answer = () => {
            if (server.unreachable) {
                return null;
            }
            const rows = matching();
            server.reads.push({ columns, ids: rows.map((row) => row.id) });
            // Only the columns asked for come back, as from PostgREST.
            return columns === '*'
                ? rows
                : rows.map((row) =>
                      Object.fromEntries(Object.entries(row).filter(([key]) => columns.split(', ').includes(key))),
                  );
        };
        const lost = { data: null, error: { message: 'Failed to fetch' }, status: 0 };
        const query = {
            eq(col: string, val: unknown) {
                filters.push([col, val]);
                return query;
            },
            order() {
                return query;
            },
            limit() {
                const rows = answer();
                return Promise.resolve(rows ? { data: rows, error: null, status: 200 } : lost);
            },
            maybeSingle() {
                const rows = answer();
                return Promise.resolve(rows ? { data: rows[0] ?? null, error: null, status: 200 } : lost);
            },
        };
        return {
            select: (asked: string) => {
                columns = asked;
                return query;
            },
            upsert: (row: Omit<AnnotationSnapshotRow, 'created_at'>) => ({
                select: async () => {
                    if (server.gate) {
                        await server.gate;
                    }
                    server.upserts += 1;
                    if (server.upsertFailure === 'network') {
                        return Promise.resolve({ data: null, error: { message: 'Failed to fetch' }, status: 0 });
                    }
                    if (server.upsertFailure === 'forbidden') {
                        return Promise.resolve({ data: null, error: { message: 'rls' }, status: 403 });
                    }
                    const taken = server.rows.some(
                        (r) => r.document_id === row.document_id && r.captured_on === row.captured_on,
                    );
                    if (taken) {
                        return Promise.resolve({ data: [], error: null, status: 201 });
                    }
                    server.rows.push({ ...row, created_at: '2026-10-07T00:00:00Z' });
                    return Promise.resolve({ data: [{ id: row.id }], error: null, status: 201 });
                },
            }),
        };
    };
    return { getSupabase: () => ({ from: () => table() }) };
});

import {
    countPendingSnapshots,
    ensureDayStartingSnapshot,
    getSnapshot,
    listSnapshotDays,
    retryPendingSnapshots,
    stopSnapshotWrites,
} from '@/features/viewer/history/snapshotService';
import { localDateString } from '@/features/viewer/history/snapshotTypes';
import { getDb } from '@/sync/db';

const DOC = 'c0ffee00-0000-4000-8000-0000000000aa';
const today = localDateString();

/** Let the fire-and-forget upload inside ensureDayStartingSnapshot finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(async () => {
    server.rows = [];
    server.upsertFailure = null;
    server.upserts = 0;
    server.gate = null;
    server.reads = [];
    server.unreachable = false;
    await getDb().annotationSnapshots.clear();
});

describe('day snapshot upload', () => {
    it('an upload still in flight at sign-out does not write the snapshot back after the clear', async () => {
        server.upsertFailure = 'network';
        await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        server.upsertFailure = null;
        // Another device already has the day: the response would make this
        // device adopt (put) the server row.
        server.rows.push({
            id: 'theirs-0000-4000-8000-000000000001',
            document_id: DOC,
            captured_on: today,
            label: null,
            payload: [],
            created_by: null,
            created_at: '2026-10-07T00:00:00Z',
        });
        let release: () => void = () => undefined;
        server.gate = new Promise((resolve) => (release = resolve));

        const inFlight = retryPendingSnapshots(getDb());
        await settle();
        // signOut(): stop snapshot writes, then clear this account's rows.
        stopSnapshotWrites();
        await getDb().annotationSnapshots.clear();
        release();
        await inFlight;

        expect(await getDb().annotationSnapshots.count()).toBe(0);

        // A later account's uploads still work.
        server.gate = null;
        server.rows = [];
        const next = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        expect((await getDb().annotationSnapshots.get(next!.id))?.pending).toBe(0);
    });

    it('uploads the day snapshot and marks it synced', async () => {
        const snap = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        expect(server.rows.map((r) => r.id)).toEqual([snap!.id]);
        expect((await getDb().annotationSnapshots.get(snap!.id))?.pending).toBe(0);
    });

    it('keeps a failed upload pending and retries it later', async () => {
        server.upsertFailure = 'network';
        const snap = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        expect((await getDb().annotationSnapshots.get(snap!.id))?.pending).toBe(1);
        expect(await countPendingSnapshots()).toBe(1);

        server.upsertFailure = null;
        await retryPendingSnapshots(getDb());

        expect(server.rows.map((r) => r.id)).toEqual([snap!.id]);
        expect((await getDb().annotationSnapshots.get(snap!.id))?.pending).toBe(0);
        expect(await countPendingSnapshots()).toBe(0);
    });

    it("adopts another device's row when the server already has the day", async () => {
        server.upsertFailure = 'network';
        const mine = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        server.upsertFailure = null;
        server.rows.push({
            id: 'theirs-0000-4000-8000-000000000000',
            document_id: DOC,
            captured_on: today,
            label: null,
            payload: [],
            created_at: '2026-10-07T06:00:00Z',
            created_by: null,
        });

        await retryPendingSnapshots(getDb());

        const local = await getDb().annotationSnapshots.where('docId').equals(DOC).toArray();
        expect(local.map((r) => r.id)).toEqual(['theirs-0000-4000-8000-000000000000']);
        expect(local[0]?.pending).toBe(0);
        expect(await getDb().annotationSnapshots.get(mine!.id)).toBeUndefined();
    });

    it('treats a retried upload of our own row (lost response) as done', async () => {
        const snap = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        // Pretend the response was lost: still pending locally, already on the server.
        await getDb().annotationSnapshots.update(snap!.id, { pending: 1 });

        await retryPendingSnapshots(getDb());

        expect(server.rows).toHaveLength(1);
        expect((await getDb().annotationSnapshots.get(snap!.id))?.pending).toBe(0);
    });

    it('stops asking to upload when the server refuses for good (403)', async () => {
        server.upsertFailure = 'forbidden';
        const snap = await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        expect((await getDb().annotationSnapshots.get(snap!.id))?.pending).toBe(0);
        // Kept locally as history.
        expect(await getDb().annotationSnapshots.get(snap!.id)).toBeDefined();
    });

    it('two edits in the same tick capture one snapshot, and neither fails', async () => {
        server.upsertFailure = 'network';
        const results = await Promise.all([
            ensureDayStartingSnapshot(getDb(), DOC, []),
            ensureDayStartingSnapshot(getDb(), DOC, []),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await getDb().annotationSnapshots.where('docId').equals(DOC).count()).toBe(1);
    });

    it("once the day's snapshot exists, later edits neither read it back nor copy the marks", async () => {
        const marks = Array.from({ length: 3 }, (_, i) => ({ id: `m${i}` }) as unknown as Annotation);
        const first = await ensureDayStartingSnapshot(getDb(), 'local-abcdef', marks);
        expect(first?.payload).toHaveLength(3);

        // Every later edit of the day runs this check. Reading the row back
        // deserialized every mark on the score on each pen-up.
        const reads = vi.fn();
        const onRead = <T>(row: T): T => {
            reads(row);
            return row;
        };
        getDb().annotationSnapshots.hook('reading', onRead);
        const map = vi.spyOn(marks, 'map');
        try {
            expect(await ensureDayStartingSnapshot(getDb(), 'local-abcdef', marks)).toBeNull();
            expect(reads).not.toHaveBeenCalled();
            expect(map).not.toHaveBeenCalled();
        } finally {
            getDb().annotationSnapshots.hook('reading').unsubscribe(onRead);
        }
    });

    it('listing history uploads pending rows first and reconciles with the server', async () => {
        server.upsertFailure = 'network';
        await ensureDayStartingSnapshot(getDb(), DOC, []);
        await settle();
        server.upsertFailure = null;
        server.rows.push({
            id: 'older-day-0000-4000-8000-000000000000',
            document_id: DOC,
            captured_on: '2026-01-01',
            label: null,
            payload: [],
            created_at: '2026-01-01T06:00:00Z',
            created_by: null,
        });

        const { days: list } = await listSnapshotDays(DOC);

        expect(list.map((r) => r.capturedOn)).toEqual([today, '2026-01-01']);
        expect(await countPendingSnapshots()).toBe(0);
    });

    it('never uploads snapshots of local (device-only) scores', async () => {
        await ensureDayStartingSnapshot(getDb(), 'local-abcdef', []);
        await settle();
        await retryPendingSnapshots(getDb());
        expect(server.upserts).toBe(0);
    });
});

describe('lesson history, a day at a time', () => {
    const mark = (id: string, deletedAt: string | null = null) => ({ id, deletedAt }) as unknown as Annotation;
    const serverDay = (id: string, capturedOn: string, marks: Annotation[]): AnnotationSnapshotRow => ({
        id,
        document_id: DOC,
        captured_on: capturedOn,
        label: null,
        payload: marks,
        created_at: `${capturedOn}T06:00:00Z`,
        created_by: null,
    });

    beforeEach(() => {
        server.rows = [
            serverDay('day-1', '2026-01-01', [mark('a')]),
            serverDay('day-2', '2026-01-02', [mark('a'), mark('b'), mark('gone', '2026-01-01T09:00:00Z')]),
        ];
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('lists the days without downloading any marks', async () => {
        expect(await listSnapshotDays(DOC)).toEqual({
            days: [
                { id: 'day-2', capturedOn: '2026-01-02', markCount: null },
                { id: 'day-1', capturedOn: '2026-01-01', markCount: null },
            ],
            complete: true,
        });
        expect(server.reads.map((read) => read.columns)).toEqual(['id, captured_on']);
        expect(await getDb().annotationSnapshots.count()).toBe(0);
    });

    it('downloads only the day that is opened, keeps it, and then knows its mark count', async () => {
        const day = await getSnapshot(DOC, 'day-2');

        expect(day?.payload).toHaveLength(3);
        expect(server.reads).toEqual([{ columns: '*', ids: ['day-2'] }]);
        const { days } = await listSnapshotDays(DOC);
        expect(days.map((d) => d.markCount)).toEqual([2, null]);
    });

    it('opens the server copy over a saved one, so a deleted student’s marks do not come back', async () => {
        await getSnapshot(DOC, 'day-2');
        server.rows[1]!.payload = [mark('b')];

        expect((await getSnapshot(DOC, 'day-2'))?.payload.map((a) => a.id)).toEqual(['b']);
        expect((await getDb().annotationSnapshots.get('day-2'))?.payload).toHaveLength(1);
    });

    it('without the server, lists and opens the days saved here and says the list is short', async () => {
        await getSnapshot(DOC, 'day-1');
        server.unreachable = true;

        expect(await listSnapshotDays(DOC)).toEqual({
            days: [{ id: 'day-1', capturedOn: '2026-01-01', markCount: 1 }],
            complete: false,
        });
        expect((await getSnapshot(DOC, 'day-1'))?.payload).toHaveLength(1);
        await expect(getSnapshot(DOC, 'day-2')).rejects.toThrow('Could not load this day');
    });

    it('offline, asks the server nothing', async () => {
        await getSnapshot(DOC, 'day-1');
        server.reads = [];
        vi.stubGlobal('navigator', { onLine: false });

        expect((await listSnapshotDays(DOC)).complete).toBe(false);
        expect((await getSnapshot(DOC, 'day-1'))?.id).toBe('day-1');
        expect(server.reads).toEqual([]);
    });

    it('lists the server’s row for a day this device holds a different one for', async () => {
        await getDb().annotationSnapshots.add({
            id: 'mine',
            docId: DOC,
            capturedOn: '2026-01-02',
            label: null,
            payload: [mark('x')],
            createdAt: '2026-01-02T05:00:00Z',
            createdBy: null,
            pending: 0,
        });

        expect((await listSnapshotDays(DOC)).days[0]).toEqual({
            id: 'day-2',
            capturedOn: '2026-01-02',
            markCount: null,
        });
        await getSnapshot(DOC, 'day-2');
        expect((await getDb().annotationSnapshots.toArray()).map((row) => row.id)).toEqual(['day-2']);
    });

    it('a day still downloading at sign-out is neither kept nor shown', async () => {
        const opening = getSnapshot(DOC, 'day-1');
        stopSnapshotWrites();

        expect(await opening).toBeNull();
        expect(await getDb().annotationSnapshots.count()).toBe(0);
    });

    it('still opens the day when this device cannot save it', async () => {
        const put = vi.spyOn(getDb().annotationSnapshots, 'put').mockRejectedValue(new Error('QuotaExceededError'));
        expect((await getSnapshot(DOC, 'day-1'))?.id).toBe('day-1');
        put.mockRestore();
    });

    it('keeps a device-only score’s history complete, with counts', async () => {
        await ensureDayStartingSnapshot(getDb(), 'local-abcdef', [mark('a')]);
        const { days, complete } = await listSnapshotDays('local-abcdef');
        expect(complete).toBe(true);
        expect(days.map((d) => d.markCount)).toEqual([1]);
        expect(server.reads).toEqual([]);
    });
});
