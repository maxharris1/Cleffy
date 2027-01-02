import type { ScoreUrlPrefetch } from '@/features/library/documentsService';
import { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import { onAccountChange } from '@/lib/accountMemory';
import type { DocumentRow, MemberRole } from '@/types/database';

export type PrefetchedScoreDownload = Promise<ProgressiveDownload | ArrayBuffer>;

/**
 * Ephemeral in-memory handoff from Library / IMSLP / Upload into ViewerPage on
 * an SPA navigation. Lets the viewer start rendering or streaming at t = 0 ms
 * (with a decoded Page 1 cover preview, an already-in-flight IMSLP download, a
 * click-time signed URL prefetch, or uploaded bytes already in RAM) instead of
 * waiting for route mount and Dexie / PostgREST / createSignedUrl round-trips.
 */
export interface ViewerHandoff {
    doc: DocumentRow;
    role?: MemberRole | null;
    signedUrl?: string;
    /** In-flight ProgressiveDownload started as soon as a signed URL was minted (before navigation). */
    prefetchedDownload?: PrefetchedScoreDownload;
    /** In-flight createSignedUrl started on ScoreCard click (before ViewerPage mounts). */
    scoreUrlPrefetch?: ScoreUrlPrefetch;
    bytes?: ArrayBuffer;
    /** Object URL or data URL of the already-decoded Page 1 cover for <16 ms visual handoff. */
    thumbUrl?: string;
}

interface StoredHandoff {
    at: number;
    payload: ViewerHandoff;
    expiryTimer: ReturnType<typeof setTimeout> | null;
}

export const HANDOFF_TTL_MS = 30_000;
const handoffs = new Map<string, StoredHandoff>();

export const discardPrefetchedDownload = (download: PrefetchedScoreDownload | undefined): void => {
    if (!download) {
        return;
    }
    void download.then(
        (started) => {
            if (started instanceof ProgressiveDownload) {
                started.abort();
            }
        },
        () => undefined,
    );
};

const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer !== null) {
        clearTimeout(timer);
    }
};

const evictEntry = (docId: string, expected?: StoredHandoff): void => {
    const current = handoffs.get(docId);
    if (!current || (expected && current !== expected)) {
        return;
    }
    handoffs.delete(docId);
    clearTimer(current.expiryTimer);
    discardPrefetchedDownload(current.payload.prefetchedDownload);
};

/**
 * Start downloading a freshly minted signed URL immediately, overlapping the
 * HTTP GET (and tail xref Range fetch) with the React Router transition and
 * ViewerPage mount. Attaches a rejection handler so a discarded/offline
 * prefetch never triggers an unhandled rejection.
 */
export const startPrefetchedScoreDownload = (
    url: string,
    startImpl: (url: string) => PrefetchedScoreDownload = (u) => ProgressiveDownload.start(u),
): PrefetchedScoreDownload => {
    const promise = startImpl(url);
    void promise.catch(() => undefined);
    return promise;
};

/**
 * Wraps a prefetched download promise so PdfProvider claims it at most once.
 * Under React StrictMode double-mount (or a retry), the second effect gets
 * `null` and cleanly starts a fresh download from `url`.
 */
export const createOneShotDownloadClaim = (
    download: PrefetchedScoreDownload,
): (() => PrefetchedScoreDownload | null) => {
    let pending: PrefetchedScoreDownload | null = download;
    return () => {
        const next = pending;
        pending = null;
        return next;
    };
};

export const stageViewerHandoff = (docId: string, payload: ViewerHandoff): void => {
    if (!docId || payload.doc.id !== docId) {
        discardPrefetchedDownload(payload.prefetchedDownload);
        return;
    }
    const previous = handoffs.get(docId);
    if (previous) {
        clearTimer(previous.expiryTimer);
        if (previous.payload.prefetchedDownload !== payload.prefetchedDownload) {
            discardPrefetchedDownload(previous.payload.prefetchedDownload);
        }
    }
    const entry: StoredHandoff = { at: Date.now(), payload, expiryTimer: null };
    const timer = setTimeout(() => evictEntry(docId, entry), HANDOFF_TTL_MS);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
    }
    entry.expiryTimer = timer;
    handoffs.set(docId, entry);
};

export const consumeViewerHandoff = (docId: string, expectedStoragePath?: string): ViewerHandoff | null => {
    const entry = handoffs.get(docId);
    if (!entry) {
        return null;
    }
    handoffs.delete(docId);
    clearTimer(entry.expiryTimer);
    if (
        Date.now() - entry.at > HANDOFF_TTL_MS ||
        entry.payload.doc.id !== docId ||
        (expectedStoragePath !== undefined && entry.payload.doc.storage_path !== expectedStoragePath)
    ) {
        discardPrefetchedDownload(entry.payload.prefetchedDownload);
        return null;
    }
    return entry.payload;
};

/**
 * Release every staged handoff (aborting any in-flight prefetched PDF stream)
 * except the one matching `keepDocId`. Called on route changes so navigating
 * away or cancelling a transition never leaks a staged PDF in RAM.
 */
export const clearViewerHandoffsExcept = (keepDocId: string | null = null): void => {
    for (const [docId, entry] of [...handoffs.entries()]) {
        if (keepDocId !== null && docId === keepDocId) {
            continue;
        }
        evictEntry(docId, entry);
    }
};

export const stagedViewerHandoffCount = (): number => handoffs.size;

export const resetViewerHandoff = (): void => {
    clearViewerHandoffsExcept(null);
};

onAccountChange(resetViewerHandoff);
