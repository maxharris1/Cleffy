import { forgetDeletedInk, refreshSnapshot } from '@/features/viewer/history/snapshotService';
import type { LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import { sameContent, type AnnotationStore, type RestoreHooks, type RestorePlan } from '@/sync/annotationStore';
import { getDb } from '@/sync/db';
import { isCloudDocId } from '@/sync/docIds';
import { isScrubbedPayload } from '@/sync/scrubbedMark';
import type { Annotation } from '@/types/models';

/** How long a restore waits for this device to catch up, and then for its own changes to upload. */
export const RESTORE_WAIT_MS = 15_000;

/**
 * The server forgets an erased mark after 90 days (compact_annotation_tombstones).
 * Without asking it, only a younger erase is taken to be there still, with a
 * month to spare for the changes to upload.
 */
const REMEMBERED_ERASE_MS = 60 * 24 * 60 * 60_000;

type Refusal = 'no-access' | 'archived' | 'seat-read-only' | 'signed-out' | 'stopped' | 'busy' | 'offline' | 'unsynced';

export type RestoreResult =
    | {
          kind: 'restored';
          /** Whether the server is known to have it, or why it does not yet. */
          upload: 'done' | 'offline' | 'syncing';
          total: number;
          /** Marks of that day that can never come back: not known to be this account's, and forgotten by the server. */
          gone: number;
          /** Marks of that day that are not as they were then, for any other reason. */
          failed: number;
          /** Marks that are not of that day and are still there. */
          extra: number;
      }
    /** Nothing was changed. */
    | { kind: 'refused'; why: Refusal }
    /** The score or dialog was closed, or the account changed, first. Nothing was changed. */
    | { kind: 'cancelled' };

const running = new WeakSet<AnnotationStore>();

/**
 * Put a score's marks back to a day's starting point. For a synced score the
 * device first catches up with the server, then decides mark by mark.
 *
 * Where the server cannot be reached, the restore still goes ahead if this
 * device knows enough about every mark to queue changes the server can judge
 * later, and otherwise changes nothing at all.
 */
export const restoreDay = async (
    store: AnnotationStore,
    snapshot: LocalAnnotationSnapshot,
    closed: AbortSignal = new AbortController().signal,
): Promise<RestoreResult> => {
    if (running.has(store)) {
        return { kind: 'refused', why: 'busy' };
    }
    running.add(store);
    try {
        if (!isCloudDocId(store.docId)) {
            await store.restoreFromSnapshot(snapshot.payload);
            return { kind: 'restored', upload: 'done', total: snapshot.payload.length, gone: 0, failed: 0, extra: 0 };
        }
        return await restoreSynced(store, snapshot, closed);
    } finally {
        running.delete(store);
    }
};

const restoreSynced = async (
    store: AnnotationStore,
    snapshot: LocalAnnotationSnapshot,
    closed: AbortSignal,
): Promise<RestoreResult> => {
    const sync = store.restoreSync;
    const author = store.authorId;
    if (!sync || !author) {
        return { kind: 'refused', why: 'stopped' };
    }
    const offline = navigator.onLine === false;
    const read = offline ? null : await within((signal) => readServer(sync, snapshot, signal), closed);
    if (closed.aborted || store.authorId !== author) {
        return { kind: 'cancelled' };
    }
    if (read?.reading.kind === 'refused') {
        return { kind: 'refused', why: read.reading.reason };
    }
    if (read?.reading.kind === 'stopped' || store.restoreSync !== sync) {
        return { kind: 'refused', why: 'stopped' };
    }

    const ready = read?.reading.kind === 'ready' ? read.reading : null;
    const day = (read?.snapshot ?? snapshot).payload.filter((a) => !a.deletedAt && !a.lessonPageId);
    const skip = new Set<string>();
    const recreate = new Set<string>();
    const gone = new Set<string>();
    for (const mark of day) {
        const here = store.stored(mark.id);
        if (here && !here.deletedAt) {
            continue;
        }
        if (ready?.held.has(mark.id)) {
            // Another account's unsent change of it, or one this device could not save.
            skip.add(mark.id);
        } else if (here?.deletedAt && isScrubbedPayload(here.kind, here.payload)) {
            gone.add(mark.id);
        } else if (!ready) {
            if (!here?.deletedAt || Date.now() - Date.parse(here.deletedAt) > REMEMBERED_ERASE_MS) {
                return { kind: 'refused', why: offline ? 'offline' : 'unsynced' };
            }
        } else if (!ready.onServer.has(mark.id)) {
            // The server only takes a new mark under the name of whoever sends
            // it. Someone else's would come back as this account's, and so
            // would a deleted student's, out of reach of that deletion.
            const drawnBy = mark.createdBy ?? here?.createdBy ?? null;
            (drawnBy === ready.userId ? recreate : gone).add(mark.id);
        } else if (!here) {
            skip.add(mark.id);
        }
    }

    await forgetDeletedInk(
        getDb(),
        store.docId,
        [...gone].flatMap((id) => store.stored(id) ?? []),
    );

    const wanted = new Set(day.map((mark) => mark.id));
    const others = store.liveAnnotations().flatMap(({ id }) => (wanted.has(id) ? [] : [id]));
    const plan: RestorePlan = { skip: new Set([...skip, ...gone]), recreate };
    await store.restoreFromSnapshot(day, plan);

    const confirmed = ready
        ? await within((signal) => sync.confirm([...recreate], signal), new AbortController().signal)
        : null;
    const isLive = (id: string) => store.stored(id)?.deletedAt === null;
    return {
        kind: 'restored',
        upload: confirmed ? 'done' : ready ? 'syncing' : offline ? 'offline' : 'syncing',
        total: day.length,
        gone: gone.size,
        failed: day.filter((mark) => !gone.has(mark.id) && !isAsThen(store.stored(mark.id), mark)).length,
        extra: others.filter(isLive).length,
    };
};

const isAsThen = (now: Annotation | undefined, then: Annotation): boolean =>
    !!now && !now.deletedAt && now.page === then.page && now.kind === then.kind && sameContent(now, then);

/** The day as the server keeps it, and how the score stands there; null when it cannot say. */
const readServer = async (sync: RestoreHooks, snapshot: LocalAnnotationSnapshot, signal: AbortSignal) => {
    try {
        const current = await refreshSnapshot(getDb(), snapshot);
        const ids = current.payload.filter((a) => !a.deletedAt && !a.lessonPageId).map((a) => a.id);
        return { snapshot: current, reading: await sync.read(ids, signal) };
    } catch (err) {
        console.warn('Could not check the score before restoring a day', err);
        return null;
    }
};

/** What `work` answers, or null after RESTORE_WAIT_MS or once `closed`; `work` is told to stop either way. */
const within = async <T>(work: (signal: AbortSignal) => Promise<T>, closed: AbortSignal): Promise<T | null> => {
    const controller = new AbortController();
    let giveUp: () => void = () => undefined;
    const gaveUp = new Promise<null>((resolve) => {
        giveUp = () => resolve(null);
    });
    const timer = setTimeout(giveUp, RESTORE_WAIT_MS);
    closed.addEventListener('abort', giveUp);
    if (closed.aborted) {
        giveUp();
    }
    try {
        return await Promise.race([work(controller.signal), gaveUp]);
    } finally {
        clearTimeout(timer);
        closed.removeEventListener('abort', giveUp);
        controller.abort();
    }
};

const REFUSED: Record<Refusal, string> = {
    'no-access': 'You can no longer edit this score, so nothing was restored.',
    archived: 'This score is archived and read-only, so nothing was restored.',
    'seat-read-only': 'Your Academy seat is read-only, so nothing was restored.',
    'signed-out': 'Your sign-in has ended, so nothing was restored. Sign in again, then try once more.',
    stopped: 'This score is still connecting, so nothing was restored. Try again in a moment.',
    busy: 'The last restore is still finishing. Try again in a moment.',
    offline:
        'You’re offline, and some of this day’s marks can only be restored online. Nothing was changed. Reconnect and try again.',
    unsynced:
        'This score could not finish syncing, and some of this day’s marks can’t be restored until it does. Nothing was changed. Check your connection and try again.',
};

const marks = (n: number): string => (n === 1 ? '1 mark' : `${n} marks`);

/**
 * What to tell the user: a toast when the day is back, or a problem that
 * stays in the dialog. Null when they closed it first.
 */
export const describeRestore = (
    result: RestoreResult,
    day: string,
): { title: string; description: string } | { problem: string } | null => {
    if (result.kind === 'cancelled') {
        return null;
    }
    if (result.kind === 'refused') {
        return { problem: REFUSED[result.why] };
    }
    const { gone, failed, extra, total, upload } = result;
    if (gone + failed + extra > 0) {
        const back = total - gone - failed;
        return {
            problem: [
                total > 0 &&
                    (back === 0 ? 'None of this day’s marks were restored.' : `${back} of ${marks(total)} restored.`),
                gone > 0 && `${marks(gone)} ${gone === 1 ? 'was' : 'were'} erased for good and can’t come back.`,
                failed > 0 && `${marks(failed)} could not be restored.`,
                extra > 0 && `${marks(extra)} added since could not be removed.`,
                upload === 'offline' && 'The changes sync when you’re back online.',
                upload === 'syncing' && 'The changes are still syncing.',
                'Undo brings back what was there.',
            ]
                .filter(Boolean)
                .join(' '),
        };
    }
    const to = `To the starting point of ${day}.`;
    if (upload === 'done') {
        return { title: 'Marks restored', description: `${to} Undo brings back what was there.` };
    }
    return {
        title: 'Marks restored on this device',
        description: `${to} ${
            upload === 'offline' ? 'They sync when you’re back online' : 'They are still syncing'
        }, and any mark deleted elsewhere goes again. Undo brings back what was there.`,
    };
};
