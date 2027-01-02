import { onAccountChange } from '@/lib/accountMemory';
import { originalPath } from '@/lib/sharedOriginalPath';
import { trialCacheFits, trialTiming } from '@/lib/scoreTrial';
import { getCachedPdf, readCachedPdfBytes } from '@/sync/pdfCache';
import type { DocumentRow } from '@/types/database';

let generation = 0;
onAccountChange(() => {
    generation++;
});

/** Called only after the normal import has succeeded and Storage has
 * authorized the new read. A cache failure always falls back to its URL. */
export const recentImport = async (account: string, doc: DocumentRow, list: readonly DocumentRow[]) => {
    const started = generation;
    const hash = originalPath.exec(doc.storage_path)?.[1];
    if (!account || doc.owner_id !== account || !hash) return null;
    const prior = list.find(
        (d) => d.id !== doc.id && d.owner_id === account && d.storage_path === doc.storage_path && !d.archived_at,
    );
    if (!prior) return null;
    const row = await getCachedPdf(prior.id);
    if (
        !row ||
        row.userId !== account ||
        row.storagePath !== doc.storage_path ||
        row.archivedAt ||
        (row.contentRev ?? 0) !== (prior.content_rev ?? 0)
    )
        return null;
    const size = row.bytes instanceof ArrayBuffer ? row.bytes.byteLength : row.bytes.size;
    if (!size || size > 8 * 1024 * 1024 || started !== generation || !trialCacheFits(size)) return null;
    const bytes = await readCachedPdfBytes(row.bytes);
    if (started !== generation) return null;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') !== hash) return null;
    return started === generation ? bytes : null;
};

export const reuseOrDownload = async <T>(
    lookup: () => Promise<ArrayBuffer | null>,
    download: () => Promise<T>,
): Promise<ArrayBuffer | T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const bytes = await Promise.race([
            lookup(),
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 65);
            }),
        ]);
        if (bytes) {
            trialTiming('verified-copy');
            return bytes;
        }
    } catch {
        // Unavailable database, Web Crypto or storage.
    } finally {
        clearTimeout(timer);
    }
    return download();
};
