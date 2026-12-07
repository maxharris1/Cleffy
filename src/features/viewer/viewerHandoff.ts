import type { DocumentRow, MemberRole } from '@/types/database';

/**
 * Ephemeral in-memory handoff from Library / IMSLP / Upload into ViewerPage on
 * an SPA navigation. Lets the viewer start rendering or streaming at t = 0 ms
 * (with a decoded Page 1 cover preview, a freshly minted IMSLP signed URL, or
 * uploaded bytes already in RAM) instead of blocking on Dexie / PostgREST /
 * createSignedUrl round-trips.
 */
export interface ViewerHandoff {
    doc: DocumentRow;
    role?: MemberRole | null;
    signedUrl?: string;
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

export const stageViewerHandoff = (docId: string, payload: ViewerHandoff): void => {
    handoffs.set(docId, { at: Date.now(), payload });
};

export const consumeViewerHandoff = (docId: string): ViewerHandoff | null => {
    const entry = handoffs.get(docId);
    if (!entry) {
        return null;
    }
    handoffs.delete(docId);
    if (Date.now() - entry.at > HANDOFF_TTL_MS) {
        return null;
    }
    return entry.payload;
};

export const resetViewerHandoff = (): void => {
    handoffs.clear();
};
