import Dexie, { type DexieOptions, type Table } from 'dexie';

import type { RecognizedRegion } from '@/features/fingering/model';
import type { LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import type {
    AssignmentRow,
    CopyKind,
    DocumentRow,
    Entitlements,
    LibraryTagRow,
    ManagedStudentRow,
    ScoreAnalysisStatus,
} from '@/types/database';
import type { Annotation } from '@/types/models';
import type { ScoreData } from '@/types/scoreData';

/** Server-mirror row: an Annotation plus a dirty flag for the op queue. */
export interface LocalAnnotation extends Annotation {
    /** 1 while a local op for this annotation has not been acked by the server. */
    pending: 0 | 1;
}

export type PendingOpType = 'create' | 'update' | 'delete' | 'restore';

/** Outbox entry, drained FIFO by the sync engine (M3+). */
export interface PendingOp {
    opId?: number;
    docId: string;
    type: PendingOpType;
    annotationId: string;
    /** Full row snapshot at enqueue time (server payload source). */
    annotation: Annotation;
    queuedAt: string;
    /**
     * Restores only: the tombstone (deleted_at) this restore undoes. A server
     * row deleted at any OTHER instant was erased again by someone after it,
     * and that newer delete wins (see SyncEngine.reconcile). Absent on ops
     * queued before this field existed — those restore as they always did.
     * Plain field, not indexed — no Dexie version bump needed.
     */
    baseDeletedAt?: string | null;
    /**
     * Account that made the change. Dexie is per browser, not per account, and
     * a session can end without sign-out clearing the outbox (an expired
     * refresh token, a share-link guest signing in to their own account): the
     * background drain uploads only ops stamped with the signed-in account.
     * Absent on ops queued before this field existed, and on local scores.
     * Plain field, not indexed — no Dexie version bump needed.
     */
    userId?: string;
    /**
     * The local-edit write that queued it (inkRecovery.writeOps): a write a
     * sign-out cut off is not done, so its rows, should its transaction
     * commit all the same, are nobody's and are swept (cutOffWrites). Absent
     * on ops queued otherwise, or before this field existed. Plain field,
     * not indexed — no Dexie version bump needed.
     */
    inkWrite?: string;
}

export interface SyncState {
    docId: string;
    /** Highest server seq applied locally (pull watermark). */
    watermarkSeq: number;
    /**
     * The watermark as of the last pull that checked it against the server's
     * tombstone-compaction floor (SyncEngine.pullOnce). Broadcasts and pulls
     * that could not check move watermarkSeq but not this, so a device back
     * after a compaction is still caught. Absent in rows written before it
     * existed: watermarkSeq stands in.
     */
    checkedSeq?: number;
}

/** Bytes as read back from Dexie: ArrayBuffer now, Blob in rows written before. */
export type CachedPdfBytes = Blob | ArrayBuffer;

/** Offline copy of a document's PDF bytes (M5). */
export interface CachedPdf {
    docId: string;
    /**
     * Written as an ArrayBuffer — WebKit cannot store a Blob in a private
     * browsing origin (see sync/pdfCache.ts). Blob stays in the union for
     * rows written by earlier builds; read via `readCachedPdfBytes`.
     */
    bytes: CachedPdfBytes;
    title: string;
    cachedAt: string;
    /** Last-known membership role — lets the viewer open offline with the right mode. */
    myRole?: 'owner' | 'editor' | 'viewer';
    /**
     * documents.content_rev these bytes correspond to. A smaller value than
     * the fetched row means the file was replaced (smart-import cleanup) —
     * re-download. Plain field, not indexed — no Dexie version bump needed.
     */
    contentRev?: number;
    /**
     * documents.storage_path the bytes were read from. A copy moves off its
     * original's PDF when that PDF is replaced, so bytes read from another
     * path are not the copy's, whatever their revision.
     */
    storagePath?: string;
    /** Last-known archive state — archived scores are read-only (billing, M6). */
    archivedAt?: string | null;
    copyKind?: CopyKind | null;
    /**
     * Account that cached these bytes. Warm-open and offline load refuse a
     * row whose userId is missing (legacy) or does not match the session —
     * pdfCache is keyed by document, not by user, so a shared device would
     * otherwise paint another account's score. Plain field, not indexed —
     * no Dexie version bump needed.
     */
    userId?: string;
}

/**
 * Everything about a cached PDF except its bytes, in a table of its own
 * (pdfMeta), written in the same transaction as each pdfCache row.
 *
 * IndexedDB cannot read part of a value: any get on pdfCache structured-clones
 * the whole file onto the main thread, 200 ms for a 23 MB scan with the CPU
 * slowed 4x, as for a mid-range tablet. Most readers want only the role, the
 * revision or whose copy it is, and metadata-only changes (a rename, a role or
 * archive change) used to rewrite the whole file as well. Where the two tables
 * disagree, pdfMeta wins: metadata changes are written there alone. See
 * sync/pdfCache.ts.
 */
export interface CachedPdfMeta extends Omit<CachedPdf, 'bytes'> {
    /** Byte length of the cached file, for the storage summary. */
    size: number;
}

/** Cached play-along analysis: offline replays and fast viewer opens (M-playback). */
export interface CachedScoreAnalysis {
    docId: string;
    status: ScoreAnalysisStatus;
    error: string | null;
    score: ScoreData | null;
    engineVersion: string | null;
    bpmDefault: number | null;
    /** Practice tempo the user chose for this score (survives reloads). */
    bpmOverride?: number;
    fetchedAt: string;
}

/** First-page render for the library row (local-only, never synced). */
export interface CachedThumbnail {
    docId: string;
    /** documents.content_rev the render came from — mismatch regenerates. */
    contentRev: number;
    /**
     * THUMB_MAX_SIDE this render was sized for. Rows written before the shelf
     * existed carry no value at all, so every reader must treat a missing one
     * as 0 (too small) rather than trusting the type — `undefined < 512` is
     * false, which would pin those 256px renders forever.
     */
    maxSide: number;
    blob: Blob; // image/png
    width: number;
    height: number;
    createdAt: string;
}

/**
 * Cached note-reading for one selected region (local-only, never synced).
 * Recognition is the expensive step — cache the POST-REVIEW region (user
 * corrections included) keyed by everything that could change the reading:
 * the rect, the PDF revision, and the annotations composited into the crop.
 */
export interface FingeringRegionCache {
    /** SHA-256 over docId | page | quantized rect | contentRev | annotationsHash. */
    id: string;
    docId: string;
    page: number;
    region: RecognizedRegion;
    createdAt: string;
}

/**
 * Last-known entitlements, so an offline start still knows the tier (M6).
 * Enforcement is always server-side; this only keeps the UI honest offline.
 */
export interface CachedEntitlements {
    userId: string;
    entitlements: Entitlements;
    cachedAt: string;
}

/** Last library bootstrap payload for an instant grid on remount. */
export interface CachedLibraryList {
    userId: string;
    documents: DocumentRow[];
    hasMore: boolean;
    favoriteIds: string[];
    tags: LibraryTagRow[];
    /** document_id → tag ids */
    documentTags: Array<[string, string[]]>;
    cachedAt: string;
    /**
     * libraryMutationEpoch() at put time. A later write with a smaller value
     * is dropped so a detached bootstrap or a stale persist cannot clobber
     * a newer snapshot. Rows written before this field existed read as 0.
     */
    writtenAtEpoch?: number;
}

/** Last roster snapshot for Library ↔ Students navigations. */
export interface CachedRoster {
    userId: string;
    students: ManagedStudentRow[];
    /** student_user_id → assignment count (titles filled on network refresh). */
    assignmentCounts: Array<[string, number]>;
    /** student_user_id → opaque revision, renewed whenever that student's count changes. */
    assignmentRevs?: Array<[string, string]>;
    cachedAt: string;
}

/** Last student assignment list for an instant /assignments paint. */
export interface CachedAssignments {
    userId: string;
    scores: Array<{
        assignment: AssignmentRow;
        document: DocumentRow;
    }>;
    cachedAt: string;
}

export class ScribblerDb extends Dexie {
    annotations!: Table<LocalAnnotation, string>;
    ops!: Table<PendingOp, number>;
    syncState!: Table<SyncState, string>;
    pdfCache!: Table<CachedPdf, string>;
    pdfMeta!: Table<CachedPdfMeta, string>;
    annotationSnapshots!: Table<LocalAnnotationSnapshot, string>;
    scoreCache!: Table<CachedScoreAnalysis, string>;
    fingeringRegions!: Table<FingeringRegionCache, string>;
    entitlements!: Table<CachedEntitlements, string>;
    thumbnails!: Table<CachedThumbnail, string>;
    libraryList!: Table<CachedLibraryList, string>;
    rosterCache!: Table<CachedRoster, string>;
    assignmentsCache!: Table<CachedAssignments, string>;

    /** `options` carries Dexie's IndexedDB factory: the link viewer's database lives in memory. */
    constructor(name = 'scribbler', options?: Pick<DexieOptions, 'indexedDB' | 'IDBKeyRange'>) {
        super(name, options);
        this.version(1).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
        });
        this.version(2).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
        });
        this.version(3).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
        });
        this.version(4).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
        });
        // v5 unions the two schema lines that shipped separately: main's v3
        // created `entitlements`, while dev's v3 and v4 created `scoreCache`
        // and `fingeringRegions`. Dexie only replays versions ABOVE the one a
        // browser already sits on, so neither side would ever gain the other's
        // stores without a new version declaring the full set.
        this.version(5).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
        });
        // Every store is restated, same as v5 — Dexie treats each version's
        // `stores()` as the complete schema for that version, so an omitted
        // table would be DROPPED on upgrade rather than carried forward.
        this.version(6).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
        });
        // Instant paint caches for library / roster / student assignments.
        this.version(7).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        // v8 + v9 make the day snapshot unique per [docId+capturedOn], as the
        // server's unique (document_id, captured_on) already is. Two devices
        // (or a local capture racing a pull) could each keep their own row for
        // the same day, so history listed the day twice and the local copy
        // that lost the server race was never reconciled.
        //
        // Two versions because IndexedDB refuses to build a unique index over
        // rows that violate it — that would abort the upgrade and leave the
        // database unopenable. v8 keeps the schema and removes the duplicates;
        // v9 then builds the unique index over rows that satisfy it. Dexie
        // runs each version's upgrade before applying the next version's
        // schema, inside the one versionchange transaction.
        this.version(8)
            .stores({
                annotations: 'id, docId, [docId+page], [docId+seq]',
                ops: '++opId, docId',
                syncState: 'docId',
                pdfCache: 'docId',
                annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
                scoreCache: 'docId',
                fingeringRegions: 'id, docId, createdAt',
                entitlements: 'userId',
                thumbnails: 'docId',
                libraryList: 'userId',
                rosterCache: 'userId',
                assignmentsCache: 'userId',
            })
            .upgrade(async (tx) => {
                const rows = (await tx.table('annotationSnapshots').toArray()) as LocalAnnotationSnapshot[];
                const losers = pickDuplicateSnapshots(rows).map((row) => row.id);
                if (losers.length > 0) {
                    await tx.table('annotationSnapshots').bulkDelete(losers);
                }
            });
        this.version(9).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        // v10 adds pdfMeta (see CachedPdfMeta). No upgrade step: copying it
        // out of every cached PDF would read every file inside the version
        // change; a row cached before v10 is read whole once, on first use,
        // and its metadata written then (pdfCache.ts).
        this.version(10).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            pdfMeta: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        // v11 adds two hot-path indexes:
        // - ops `[docId+annotationId]` avoids full per-doc outbox scans on every ack
        // - annotationSnapshots `pending` avoids full-table deserialization scans on
        //   every viewer open, reconnect, and 30s background drain wake.
        //
        // Rollback story: IndexedDB schema versions are strictly monotonic — once a
        // browser upgrades to v11 (IDB version 110), opening at IDB version 100
        // fails with `VersionError`. Because v11 only adds two non-unique indexes
        // and mutates zero records, Dexie 4 can still open the existing v11 store
        // read/write in versionless fallback mode if rolled back to v10, but older
        // builds cannot alter schema or run migrations (and any direct versioned
        // open throws `VersionError`). To remove or change these indexes cleanly,
        // ship a forward v12 migration rather than reverting v11; in an emergency,
        // clearing site storage resets the local cache.
        this.version(11).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId, [docId+annotationId]',
            syncState: 'docId',
            pdfCache: 'docId',
            pdfMeta: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn, pending',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        // Score rows omit `lessonPageId`, so IndexedDB leaves them out of its
        // index. v12 rewrites no record; undo it with a forward v13 (see v11).
        this.version(12).stores({
            annotations: 'id, docId, [docId+page], [docId+seq], lessonPageId',
            ops: '++opId, docId, [docId+annotationId]',
            syncState: 'docId',
            pdfCache: 'docId',
            pdfMeta: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn, pending',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
    }
}

/**
 * The rows to delete so each [docId+capturedOn] keeps one snapshot.
 *
 * The keeper is the one most likely to be the server's: a row the server
 * acknowledged (pending 0) beats one still waiting to upload, then the
 * earliest capture wins (the server keeps the first insert of the day). A
 * wrong guess is corrected on the next history pull, which replaces the local
 * row for a day with the server's.
 */
export const pickDuplicateSnapshots = (rows: LocalAnnotationSnapshot[]): LocalAnnotationSnapshot[] => {
    const groups = new Map<string, LocalAnnotationSnapshot[]>();
    for (const row of rows) {
        const key = `${row.docId}\u0000${row.capturedOn}`;
        const group = groups.get(key);
        if (group) {
            group.push(row);
        } else {
            groups.set(key, [row]);
        }
    }
    const losers: LocalAnnotationSnapshot[] = [];
    for (const group of groups.values()) {
        if (group.length < 2) {
            continue;
        }
        const ranked = [...group].sort(
            (a, b) => a.pending - b.pending || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        );
        losers.push(...ranked.slice(1));
    }
    return losers;
};

/**
 * The crash screen's "clear and reload" (app/ErrorBoundary.tsx): empty the
 * snapshots a page paints before the server answers — library, roster and
 * assignment lists, entitlements, thumbnails, play-along analyses — which the
 * next load reads again from the server. A malformed one would otherwise crash
 * every reload before the fresh copy could replace it.
 *
 * Never the work: the outbox (ops), the annotation mirror (it holds unsynced
 * versions), watermarks, day snapshots, fingering regions, and the cached PDFs
 * (an offline score, and for old queued changes the only record of whose they
 * are — opOwnerFor) all stay. Best effort per table.
 */
export const clearDisplayCaches = async (db: ScribblerDb): Promise<void> => {
    await Promise.all(
        [db.libraryList, db.rosterCache, db.assignmentsCache, db.entitlements, db.thumbnails, db.scoreCache].map(
            (table) => table.clear().catch(() => undefined),
        ),
    );
};

let instance: ScribblerDb | null = null;

/** App-wide database singleton (tests construct their own named instances). */
export const getDb = (): ScribblerDb => {
    if (!instance) {
        instance = new ScribblerDb();
    }
    return instance;
};
