import { exportNotice, loadExportMarks } from '@/features/export/exportAnnotations';
import type { ExportRequest, ExportResponse } from '@/features/export/exportWorker';
import { safeFileBase, shareOrDownloadFile, type ShareOutcome } from '@/features/export/shareFile';
import { annotationNeedsMusicFont, MUSIC_FONT_URL } from '@/features/viewer/ink/musicFont';

export interface ExportAnnotatedPdfOptions {
    /** The signed-in account: only the marks its viewer draws are baked in (see loadExportAnnotations). */
    userId: string | null;
    /** When set, export only this 0-based page (single-page annotated PDF). */
    pageIndex?: number;
    /** Told what the user must know about the marks baked in: missing ones, two versions (exportNotice). */
    onNotice?: (notice: string) => void;
    /** The ink this tab kept of a score lost to this device (loadExportMarks). */
    lostAccess?: boolean;
}

export const fetchMusicFont = async (): Promise<ArrayBuffer | undefined> => {
    try {
        const response = await fetch(MUSIC_FONT_URL);
        return response.ok ? await response.arrayBuffer() : undefined;
    } catch {
        return undefined;
    }
};

export const runExportWorker = (request: ExportRequest): Promise<Uint8Array> => {
    const worker = new Worker(new URL('./exportWorker.ts', import.meta.url), { type: 'module' });
    const bytes = request.bytes.slice(0);
    const musicFont = request.musicFont?.slice(0);
    const message: ExportRequest = { ...request, bytes, musicFont };
    const transfer: Transferable[] = musicFont ? [bytes, musicFont] : [bytes];
    return new Promise<Uint8Array>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<ExportResponse>) => {
            if (event.data.ok) {
                resolve(event.data.bytes);
            } else {
                reject(new Error(event.data.error));
            }
        };
        worker.onerror = () => reject(new Error('Export failed'));
        worker.postMessage(message, transfer);
    }).finally(() => worker.terminate());
};

/**
 * Build the score with annotations baked in (plan §export), as the file the
 * teacher will receive. Runs pdf-lib in a worker. Nothing is shared or saved
 * here: the PDF flows are metered, and the allowance is claimed only once this
 * has produced a file, so an export that fails to build never spends it.
 */
export const buildAnnotatedPdf = async (
    docId: string,
    sourceBytes: ArrayBuffer,
    title: string,
    options: ExportAnnotatedPdfOptions,
): Promise<File> => {
    const marks = await loadExportMarks(docId, options.userId, options.pageIndex, {
        lostAccess: options.lostAccess ?? false,
    });
    const { annotations } = marks;
    const notice = exportNotice(marks);
    if (notice) {
        options.onNotice?.(notice);
    }
    const musicFont = annotations.some(annotationNeedsMusicFont) ? await fetchMusicFont() : undefined;
    const outBytes = await runExportWorker({
        bytes: sourceBytes,
        annotations,
        pageIndex: options.pageIndex,
        musicFont,
    });

    const blob = new Blob([outBytes as BlobPart], { type: 'application/pdf' });
    const pageSuffix = options.pageIndex !== undefined ? ` p${options.pageIndex + 1}` : ' (annotated)';
    const fileName = `${safeFileBase(title)}${pageSuffix}.pdf`;
    return new File([blob], fileName, { type: 'application/pdf' });
};

/**
 * Hand a built PDF over: the share sheet on capable devices (AirDrop/Files on
 * iPad), else a plain download. Says whether it got there, so a dismissed share
 * sheet can be retried without being treated as delivered.
 */
export const deliverPdf = (file: File): Promise<ShareOutcome> => shareOrDownloadFile(file, file.name);
