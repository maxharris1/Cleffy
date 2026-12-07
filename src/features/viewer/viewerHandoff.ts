import type { ScoreUrlPrefetch } from '@/features/library/documentsService';
import { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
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
}

const HANDOFF_TTL_MS = 30_000;
const handoffs = new Map<string, StoredHandoff>();

const discardPrefetchedDownload = (download: PrefetchedScoreDownload | undefined): void => {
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
    const previous = handoffs.get(docId);
    if (previous && previous.payload.prefetchedDownload !== payload.prefetchedDownload) {
        discardPrefetchedDownload(previous.payload.prefetchedDownload);
    }
    handoffs.set(docId, { at: Date.now(), payload });
};

export const consumeViewerHandoff = (docId: string): ViewerHandoff | null => {
    const entry = handoffs.get(docId);
    if (!entry) {
        return null;
    }
    handoffs.delete(docId);
    if (Date.now() - entry.at > HANDOFF_TTL_MS) {
        discardPrefetchedDownload(entry.payload.prefetchedDownload);
        return null;
    }
    return entry.payload;
};

export const resetViewerHandoff = (): void => {
    for (const entry of handoffs.values()) {
        discardPrefetchedDownload(entry.payload.prefetchedDownload);
    }
    handoffs.clear();
};
