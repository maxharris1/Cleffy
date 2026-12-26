import { isCloudDocId } from '@/features/library/documentsService';
import { localDateString, type LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import { getSupabase } from '@/lib/supabase';
import { getDb, type ScribblerDb } from '@/sync/db';
import { isScrubbedPayload } from '@/sync/scrubbedMark';
import type { AnnotationSnapshotRow } from '@/types/database';
import type { Annotation } from '@/types/models';

/**
 * Bumped at sign-out. Every server round-trip below captures it first and
 * writes nothing to Dexie once it has moved on: a response that lands after
 * signOut() cleared this account's snapshots must not put one back for the
 * next account on the device to find (or push under its own JWT).
 */
let writeEpoch = 0;

/** Stop every snapshot upload/pull in flight from writing locally (sign-out). */
export const stopSnapshotWrites = (): void => {
    writeEpoch += 1;
};

/**
 * Capture today's starting-point snapshot if one does not already exist.
 * `preEdit` must be the live annotation set *before* the triggering edit.
 * `live`: checked in the transaction before the add (an ink Retry's account
 * epoch, inkRecovery) — false writes nothing.
 */
export const ensureDayStartingSnapshot = async (
    db: ScribblerDb,
    docId: string,
    preEdit: Annotation[],
    createdBy: string | null = null,
    live: () => boolean = () => true,
): Promise<LocalAnnotationSnapshot | null> => {
    const capturedOn = localDateString();

    // Fast path: 99%+ of edits already have today's starting point. A read-only
    // index key count avoids opening an exclusive rw transaction on every pen-up
    // and erase while staying strictly consistent with clears and rollbacks.
    const existingReadOnly = await db.annotationSnapshots
        .where('[docId+capturedOn]')
        .equals([docId, capturedOn])
        .count();
    if (existingReadOnly > 0) {
        return null;
    }

    const createdAt = new Date().toISOString();

    // Check-and-add in one rw transaction: two edits in the same tick (a
    // create applies to memory before this yields) would otherwise both see
    // "no snapshot yet", and the second add would trip the unique
    // [docId+capturedOn] index and fail the edit that called us.
    let snapshot: LocalAnnotationSnapshot | null;
    try {
        snapshot = await db.transaction('rw', db.annotationSnapshots, async () => {
            const existing = await db.annotationSnapshots
                .where('[docId+capturedOn]')
                .equals([docId, capturedOn])
                .count();
            if (existing > 0) {
                return null;
            }
            if (!live()) {
                return null;
            }
            // Copied only when it is kept: the marks are replaced, never
            // mutated, so `preEdit` still holds the pre-edit versions here.
            const row: LocalAnnotationSnapshot = {
                id: crypto.randomUUID(),
                docId,
                capturedOn,
                label: null,
                payload: preEdit.map((a) => ({ ...a })),
                createdAt,
                createdBy,
                pending: isCloudDocId(docId) ? 1 : 0,
            };
            await db.annotationSnapshots.add(row);
            return row;
        });
    } catch (err) {
        // The day already has its starting point (another tab won the race).
        // The edit must still go through.
        if (isConstraintError(err)) {
            return null;
        }
        throw err;
    }
    if (!snapshot) {
        return null;
    }

    if (isCloudDocId(docId)) {
        // Not awaited — the edit that triggered the capture must not wait on
        // the network. A failed upload leaves the row pending, and
        // retryPendingSnapshots picks it up on reconnect, on the next open,
        // when history is listed and before sign-out.
        void pushSnapshotRemote(db, snapshot).catch((err: unknown) => {
            console.warn('Snapshot sync failed; will retry', err);
        });
    }

    return snapshot;
};

export const listSnapshots = async (docId: string): Promise<LocalAnnotationSnapshot[]> => {
    const db = getDb();
    if (isCloudDocId(docId)) {
        // Upload first so the pull below reconciles this device's own
        // starting point against the server's choice for the day.
        await retryPendingSnapshots(db, docId).catch(() => undefined);
        await pullSnapshotsRemote(db, docId).catch(() => undefined);
    }
    const rows = await db.annotationSnapshots.where('docId').equals(docId).toArray();
    return rows.sort((a, b) => b.capturedOn.localeCompare(a.capturedOn));
};

export const getSnapshot = async (docId: string, snapshotId: string): Promise<LocalAnnotationSnapshot | null> => {
    const row = await getDb().annotationSnapshots.get(snapshotId);
    if (!row || row.docId !== docId) {
        return null;
    }
    return row;
};

/** PostgREST statuses that will not change on retry (RLS, invalid input). */
const isPermanentRejection = (status: number): boolean =>
    status >= 400 && status < 500 && ![401, 404, 408, 425, 429].includes(status);

const toLocal = (row: AnnotationSnapshotRow): LocalAnnotationSnapshot => ({
    id: row.id,
    docId: row.document_id,
    capturedOn: row.captured_on,
    label: row.label,
    payload: row.payload as Annotation[],
    createdAt: row.created_at,
    createdBy: row.created_by,
    pending: 0,
});

/**
 * Replace whatever this device holds for `row`'s day with the server's row.
 * The server keeps one snapshot per (document, day); when another device got
 * there first, its row is the day's starting point everywhere.
 */
const adoptServerSnapshot = async (db: ScribblerDb, row: LocalAnnotationSnapshot, epoch: number): Promise<void> => {
    await db.transaction('rw', db.annotationSnapshots, async () => {
        // Checked inside the transaction: sign-out's clear is an rw
        // transaction on this table too, so it either ran first (and the
        // epoch had already moved) or runs after and removes this write.
        if (epoch !== writeEpoch) {
            return;
        }
        await db.annotationSnapshots
            .where('[docId+capturedOn]')
            .equals([row.docId, row.capturedOn])
            .filter((local) => local.id !== row.id)
            .delete();
        await db.annotationSnapshots.put(row);
    });
};

/** Marks looked up per request: their ids go in the URL. */
const LOOKUP_SIZE = 100;

/** The server's own answer that this account cannot read the score; asking again will not help. */
class ScoreUnreadableError extends Error {}

/**
 * `payload` without other people's marks the server no longer holds: a
 * deleted student's, emptied or already forgotten. "Delete student" cleans
 * the days the server has, so a day this device saved before it heard of the
 * deletion must not carry their ink back. Throws when the server cannot say,
 * and a ScoreUnreadableError when this account has lost the score.
 */
const withoutDeletedInk = async (docId: string, payload: Annotation[]): Promise<Annotation[]> => {
    // No author: drawn on this device and not uploaded yet.
    if (!payload.some((mark) => mark.createdBy)) {
        return payload;
    }
    const supabase = getSupabase();
    const { data: auth } = await supabase.auth.getSession();
    const userId = auth.session?.user.id;
    if (!userId) {
        throw new Error('not signed in');
    }
    const theirs = payload.filter((mark) => mark.createdBy && mark.createdBy !== userId).map((mark) => mark.id);
    const dropped = new Set(theirs);
    let answered = 0;
    for (let i = 0; i < theirs.length; i += LOOKUP_SIZE) {
        const { data, error } = await supabase
            .from('annotations')
            .select('id, kind, payload')
            .eq('document_id', docId)
            .in('id', theirs.slice(i, i + LOOKUP_SIZE))
            .limit(LOOKUP_SIZE);
        if (error) {
            throw new Error(error.message);
        }
        answered += data.length;
        for (const row of data) {
            if (!isScrubbedPayload(row.kind, row.payload)) {
                dropped.delete(row.id);
            }
        }
    }
    if (answered < theirs.length) {
        // An account without access reads no rows either, so a missing one
        // means a forgotten mark only if the score can still be read. Asked
        // last, to catch access lost between the lookups.
        const { data: floor, error } = await supabase.rpc('annotation_resync_floor', { p_document: docId });
        if (error) {
            throw new Error(error.message);
        }
        if (typeof floor !== 'number') {
            throw new ScoreUnreadableError('the score can no longer be read');
        }
    }
    return dropped.size === 0 ? payload : payload.filter((mark) => !dropped.has(mark.id));
};

/** Take these marks, emptied by "Delete student", out of every day this device keeps of the score. */
export const forgetDeletedInk = async (
    db: ScribblerDb,
    docId: string,
    marks: readonly Pick<Annotation, 'id' | 'kind' | 'payload'>[],
): Promise<void> => {
    const gone = new Set(marks.filter((mark) => isScrubbedPayload(mark.kind, mark.payload)).map((mark) => mark.id));
    if (gone.size === 0) {
        return;
    }
    await db.annotationSnapshots
        .where('docId')
        .equals(docId)
        .filter((day) => day.payload.some((mark) => gone.has(mark.id)))
        .modify((day) => {
            day.payload = day.payload.filter((mark) => !gone.has(mark.id));
        });
};

/**
 * Bring the days this device keeps of the score in line with the server's.
 * For a device away so long that the server has forgotten erased marks: it
 * is never told of a deleted student's, so nothing else cleans its copies.
 */
export const refreshKeptDays = async (db: ScribblerDb, docId: string): Promise<void> => {
    const epoch = writeEpoch;
    const kept = (await db.annotationSnapshots.where('docId').equals(docId).toArray()).filter((day) => !day.pending);
    for (let i = 0; i < kept.length; i += SNAPSHOT_PULL_LIMIT) {
        const days = kept.slice(i, i + SNAPSHOT_PULL_LIMIT);
        const { data, error } = await getSupabase()
            .from('annotation_snapshots')
            .select('*')
            .eq('document_id', docId)
            .in(
                'captured_on',
                days.map((day) => day.capturedOn),
            )
            .limit(SNAPSHOT_PULL_LIMIT);
        if (error) {
            throw new Error(error.message);
        }
        for (const row of data) {
            await adoptServerSnapshot(db, toLocal(row), epoch);
        }
        const known = new Set(data.map((row) => row.captured_on));
        for (const day of days.filter((d) => !known.has(d.capturedOn))) {
            // Never accepted by the server, so never cleaned there.
            const payload = await withoutDeletedInk(docId, day.payload);
            if (epoch === writeEpoch && payload !== day.payload) {
                await db.annotationSnapshots.update(day.id, { payload });
            }
        }
    }
};

/**
 * Upload one local snapshot. Throws on a failure worth retrying (the row
 * stays pending); resolves once the day's row on the server is known and
 * mirrored locally.
 */
export const pushSnapshotRemote = async (db: ScribblerDb, snapshot: LocalAnnotationSnapshot): Promise<void> => {
    const epoch = writeEpoch;
    const supabase = getSupabase();
    let payload: Annotation[];
    try {
        payload = await withoutDeletedInk(snapshot.docId, snapshot.payload);
    } catch (err) {
        if (!(err instanceof ScoreUnreadableError)) {
            throw err;
        }
        // The upload would be refused for good, as below.
        if (epoch === writeEpoch) {
            await db.annotationSnapshots.update(snapshot.id, { pending: 0 });
        }
        return;
    }
    if (epoch !== writeEpoch) {
        return;
    }
    const { data, error, status } = await supabase
        .from('annotation_snapshots')
        .upsert(
            {
                id: snapshot.id,
                document_id: snapshot.docId,
                captured_on: snapshot.capturedOn,
                label: snapshot.label,
                payload,
                created_by: snapshot.createdBy,
            },
            { onConflict: 'document_id,captured_on', ignoreDuplicates: true },
        )
        .select('id');
    if (epoch !== writeEpoch) {
        return;
    }
    if (error) {
        if (isPermanentRejection(status)) {
            // RLS refused (no longer an editor) or the payload is invalid —
            // retrying cannot help. The snapshot stays on this device as
            // history; it just stops asking to be uploaded.
            console.warn(`Snapshot ${snapshot.id} refused by the server: ${error.message}`);
            await db.annotationSnapshots.update(snapshot.id, { pending: 0 });
            return;
        }
        throw new Error(error.message);
    }
    if (data && data.length > 0) {
        await db.annotationSnapshots.update(snapshot.id, { pending: 0, payload });
        return;
    }

    // Nothing inserted: the day already has a row on the server — ours, from
    // an upload whose response was lost, or another device's. Mirror it.
    const existing = await supabase
        .from('annotation_snapshots')
        .select('*')
        .eq('document_id', snapshot.docId)
        .eq('captured_on', snapshot.capturedOn)
        .maybeSingle();
    if (epoch !== writeEpoch) {
        return;
    }
    if (existing.error) {
        throw new Error(existing.error.message);
    }
    if (!existing.data) {
        // Conflict reported but the row is not visible to us: leave pending.
        throw new Error('day snapshot conflict without a visible server row');
    }
    await adoptServerSnapshot(db, toLocal(existing.data), epoch);
};

/**
 * The day's starting point as the server has it now, mirrored here. Deleting
 * a student takes their marks out of every stored snapshot, so a copy this
 * device kept may still hold them. Throws when the server cannot be asked.
 */
export const refreshSnapshot = async (
    db: ScribblerDb,
    snapshot: LocalAnnotationSnapshot,
): Promise<LocalAnnotationSnapshot> => {
    const epoch = writeEpoch;
    if (snapshot.pending) {
        await pushSnapshotRemote(db, snapshot);
    }
    const { data, error } = await getSupabase()
        .from('annotation_snapshots')
        .select('*')
        .eq('document_id', snapshot.docId)
        .eq('captured_on', snapshot.capturedOn)
        .maybeSingle();
    if (error) {
        throw new Error(error.message);
    }
    if (!data) {
        // Refused for good when it was uploaded, or the score is no longer
        // this account's, which the restore finds out for itself.
        return snapshot;
    }
    const current = toLocal(data);
    await adoptServerSnapshot(db, current, epoch);
    return current;
};

let retryInFlight: Promise<void> | null = null;

/**
 * Upload every snapshot still waiting (optionally only one document's).
 * Single-flight: overlapping triggers (reconnect + open + history) share one
 * pass instead of racing duplicate uploads of the same row.
 */
export const retryPendingSnapshots = (db: ScribblerDb = getDb(), docId?: string): Promise<void> => {
    if (retryInFlight) {
        return retryInFlight;
    }
    const epoch = writeEpoch;
    retryInFlight = (async () => {
        try {
            const pending = (await db.annotationSnapshots.where('pending').equals(1).toArray()).filter(
                (row) => isCloudDocId(row.docId) && (!docId || row.docId === docId),
            );
            for (const snapshot of pending) {
                if (epoch !== writeEpoch) {
                    return;
                }
                try {
                    await pushSnapshotRemote(db, snapshot);
                } catch (err) {
                    console.warn('Snapshot retry failed; will try again', err);
                }
            }
        } finally {
            retryInFlight = null;
        }
    })();
    return retryInFlight;
};

let retryInstalled = false;

/**
 * Retry pending snapshot uploads now and whenever the browser comes back
 * online. Idempotent; the viewer calls it when a cloud document opens with a
 * signed-in user, which is the earliest point an upload can succeed.
 */
export const installSnapshotRetry = (db: ScribblerDb = getDb()): void => {
    void retryPendingSnapshots(db).catch(() => undefined);
    if (retryInstalled || typeof window === 'undefined') {
        return;
    }
    retryInstalled = true;
    window.addEventListener('online', () => {
        void retryPendingSnapshots(db).catch(() => undefined);
    });
};

/** Pending day snapshots for cloud documents (sign-out counts these). */
export const countPendingSnapshots = async (db: ScribblerDb = getDb()): Promise<number> =>
    db.annotationSnapshots
        .where('pending')
        .equals(1)
        .filter((row) => isCloudDocId(row.docId))
        .count();

/** Cap remote snapshot pull — lesson history UI is recent-first. */
export const SNAPSHOT_PULL_LIMIT = 30;

const pullSnapshotsRemote = async (db: ScribblerDb, docId: string): Promise<void> => {
    const epoch = writeEpoch;
    const { data, error } = await getSupabase()
        .from('annotation_snapshots')
        .select('*')
        .eq('document_id', docId)
        .order('captured_on', { ascending: false })
        .limit(SNAPSHOT_PULL_LIMIT);
    if (error) {
        throw new Error(error.message);
    }
    for (const row of data ?? []) {
        // Per row, replacing any local snapshot for the same day: a blind
        // bulkPut would now trip the unique index (and used to keep both).
        await adoptServerSnapshot(db, toLocal(row), epoch);
    }
};

const isConstraintError = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') {
        return false;
    }
    const e = err as { name?: string; inner?: { name?: string } };
    return e.name === 'ConstraintError' || e.inner?.name === 'ConstraintError';
};
