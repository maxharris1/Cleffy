export interface JobRequest {
    documentId: string;
    pdfSignedUrl: string;
    pageCount: number | null;
}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const folderPdfRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/original\.pdf$/i;
const SIGNED_SCORES_PATH = '/storage/v1/object/sign/scores/';

/**
 * SSRF guard: the PDF URL must share SUPABASE_URL's origin and be a signed
 * scores object in the job's documentId folder or exactly at `readThroughPath`,
 * the path the edge checked with can_read_through_copy. Fails closed.
 */
export const validateJobRequest = (raw: unknown, supabaseUrl: string | undefined): JobRequest | null => {
    if (typeof raw !== 'object' || raw === null) {
        return null;
    }
    const body = raw as Record<string, unknown>;
    const documentId = typeof body.documentId === 'string' ? body.documentId : '';
    const pdfSignedUrl = typeof body.pdfSignedUrl === 'string' ? body.pdfSignedUrl : '';
    const readThroughPath = typeof body.readThroughPath === 'string' ? body.readThroughPath : null;
    const pageCount =
        typeof body.pageCount === 'number' && Number.isFinite(body.pageCount) ? Math.floor(body.pageCount) : null;
    if (!uuidRe.test(documentId)) {
        return null;
    }
    if (!supabaseUrl) {
        return null;
    }
    let allowedOrigin: string;
    try {
        allowedOrigin = new URL(supabaseUrl).origin;
    } catch {
        return null;
    }
    let url: URL;
    try {
        url = new URL(pdfSignedUrl);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
    }
    if (url.origin !== allowedOrigin) {
        return null;
    }
    const inOwnFolder = url.pathname.startsWith(`${SIGNED_SCORES_PATH}${documentId}/`);
    const atReadThroughPath =
        readThroughPath !== null &&
        folderPdfRe.test(readThroughPath) &&
        url.pathname === `${SIGNED_SCORES_PATH}${readThroughPath}`;
    if (!inOwnFolder && !atReadThroughPath) {
        return null;
    }
    return { documentId, pdfSignedUrl, pageCount };
};
