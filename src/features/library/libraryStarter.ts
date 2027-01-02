import { DEMO_PDF_URL } from '@/features/demo/demoScore';
import { countPdfPages } from '@/features/library/documentsService';
import { noteLibraryMutation, noteLibraryMutationCommitted } from '@/features/library/libraryCache';
import { getThumbnail } from '@/features/library/thumbnailService';
import { uploadPdfToStorage } from '@/lib/storageUpload';
import { getSupabase } from '@/lib/supabase';
import { putCachedPdf } from '@/sync/pdfCache';
import type { DocumentRow } from '@/types/database';

/**
 * Bytes uploaded into an empty library. The same file the marketing demo
 * serves: Für Elise, Albert Ernest Wier edition, IMSLP #05929, public domain.
 * tests/marketing/marketingSurfaceGuards.test.ts locks the file's sha256.
 */
export const LIBRARY_STARTER_PDF_URL = DEMO_PDF_URL;

const settled = new Set<string>();
const pending = new Map<string, Promise<DocumentRow | null>>();

/** Tests only: forget which accounts already decided in this page session. */
export const resetLibraryStarterForTests = (): void => {
    settled.clear();
    pending.clear();
};

const isMissingRpc = (error: { code?: string; message?: string } | null): boolean =>
    error?.code === 'PGRST202' || error?.code === '42883';

const starterDocument = (value: unknown): DocumentRow | null => {
    if (!value || typeof value !== 'object') {
        return null;
    }
    const row = value as Partial<DocumentRow>;
    if (typeof row.id !== 'string' || typeof row.owner_id !== 'string' || typeof row.storage_path !== 'string') {
        return null;
    }
    if (typeof row.title !== 'string' || typeof row.content_rev !== 'number') {
        return null;
    }
    return value as DocumentRow;
};

const removeStarterRow = async (id: string): Promise<void> => {
    const { error } = await getSupabase().from('documents').delete().eq('id', id);
    if (error) {
        console.warn('Could not remove a starter score whose upload failed', error.message);
    }
};

interface StarterRun {
    /** False when the database does not have the function yet (migration not applied). */
    settle: boolean;
    document: DocumentRow | null;
}

const runLibraryStarter = async (): Promise<StarterRun> => {
    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('claim_library_starter');
    if (error) {
        if (isMissingRpc(error)) {
            return { settle: false, document: null };
        }
        throw new Error(`Could not prepare the starter score: ${error.message}`);
    }
    if (!data || data.action !== 'seed') {
        return { settle: true, document: null };
    }
    const claimed = starterDocument(data.document);
    if (!claimed) {
        throw new Error('Could not prepare the starter score: the server response had no score.');
    }

    noteLibraryMutation();
    let document = claimed;
    try {
        const response = await fetch(LIBRARY_STARTER_PDF_URL);
        if (!response.ok) {
            throw new Error(`Could not read the starter score (HTTP ${response.status}).`);
        }
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength < 5) {
            throw new Error('Could not read the starter score: the file was empty.');
        }
        await uploadPdfToStorage(claimed.storage_path, new Blob([bytes], { type: 'application/pdf' }));
        const pageCount = await countPdfPages(bytes);
        if (pageCount !== null && pageCount > 0) {
            const { error: pageError } = await supabase.rpc('set_document_page_count', {
                doc: claimed.id,
                pages: pageCount,
            });
            if (pageError) {
                console.warn('Could not persist the starter score page count', pageError.message);
            } else {
                document = { ...claimed, page_count: pageCount };
            }
        }
        await putCachedPdf({
            docId: document.id,
            bytes,
            title: document.title,
            cachedAt: new Date().toISOString(),
            myRole: 'owner',
            userId: document.owner_id,
            contentRev: document.content_rev,
            storagePath: document.storage_path,
        });
        void getThumbnail(document.id, 0).catch(() => undefined);
    } catch (err) {
        // The row exists and the bytes do not. Drop it so the library never
        // lists a score that cannot be opened, and leave the grant unset.
        await removeStarterRow(claimed.id);
        noteLibraryMutationCommitted();
        throw err;
    }

    // The PDF is in storage. A finish that fails must not delete the row:
    // the next visit sees it and tries the grant again.
    try {
        const { data: finished, error: finishError } = await supabase.rpc('finish_library_starter', {
            p_document_id: document.id,
        });
        if (finishError) {
            throw new Error(`Could not keep the starter score: ${finishError.message}`);
        }
        if (finished !== true) {
            throw new Error('The starter score was removed before it could be saved.');
        }
        return { settle: true, document };
    } finally {
        noteLibraryMutationCommitted();
    }
};

/**
 * Decide and, when the account should receive it, upload the starter.
 * One run per account at a time. A finished decision is remembered for this
 * page session; a missing migration is not, so the next visit can try again.
 */
export const ensureLibraryStarter = (userId: string): Promise<DocumentRow | null> => {
    if (settled.has(userId)) {
        return Promise.resolve(null);
    }
    const existing = pending.get(userId);
    if (existing) {
        return existing;
    }
    const run = runLibraryStarter()
        .then((result) => {
            if (result.settle) {
                settled.add(userId);
            }
            return result.document;
        })
        .finally(() => {
            pending.delete(userId);
        });
    pending.set(userId, run);
    return run;
};

/**
 * Fold the starter into a library that just loaded.
 * An empty library waits for the upload. A library that already has scores
 * records "skipped" without holding up the paint, so clearing it later does
 * not grow a Für Elise.
 */
export const applyLibraryStarter = async (
    userId: string,
    documents: DocumentRow[],
    hasMore: boolean,
): Promise<DocumentRow[]> => {
    if (hasMore || documents.length > 0) {
        if (documents.length > 0) {
            void ensureLibraryStarter(userId).catch((err: unknown) => {
                console.warn('Could not record the library starter decision', err);
            });
        }
        return documents;
    }
    try {
        const starter = await ensureLibraryStarter(userId);
        if (!starter) {
            return documents;
        }
        return [starter, ...documents.filter((doc) => doc.id !== starter.id)];
    } catch (err: unknown) {
        console.warn('Could not add the starter score', err);
        return documents;
    }
};
