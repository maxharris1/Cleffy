/**
 * Streaming a copy that still reads its original's PDF, over real pdf.js, the
 * real ProgressiveDownload and the real offline cache. The server here keeps
 * the order the real one enforces (scores_keep_copied_pdf): a copy is moved
 * onto its own file before its original's PDF is overwritten. A response's
 * file is fixed when its headers go out, however late its body arrives.
 */
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    cacheDocumentBytes,
    cacheStreamedDocument,
    loadDocumentFile,
    loadDocumentOffline,
    loadDocumentSource,
} from '@/features/library/documentsService';
import { PDF_RANGE_CHUNK, ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import { getSupabase } from '@/lib/supabase';
import { getDb } from '@/sync/db';
import { getCachedPdfMeta } from '@/sync/pdfCache';
import type { DocumentRow } from '@/types/database';

vi.mock('@/lib/supabase', () => ({ getSupabase: vi.fn(), isSupabaseConfigured: () => true }));

const PAGES = 40;
const ORIGINAL_WIDTH = 600;
const REPLACEMENT_WIDTH = 900;

/** A scan-like PDF (page dictionaries spread through the file, xref at the end) with pages `width` points wide. */
const makePdf = (width: number): Uint8Array => {
    let file = '%PDF-1.7\n';
    const offsets: number[] = [];
    const object = (n: number, body: string) => {
        offsets[n] = file.length;
        file += `${n} 0 obj\n${body}\nendobj\n`;
    };
    const kids = Array.from({ length: PAGES }, (_, p) => `${3 + 2 * p} 0 R`).join(' ');
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    object(2, `<< /Type /Pages /Count ${PAGES} /Kids [${kids}] >>`);
    for (let p = 0; p < PAGES; p++) {
        const content = `0 0 m 100 100 l S\n%${'x'.repeat(10_000)}\n`;
        object(
            3 + 2 * p,
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 800] /Contents ${4 + 2 * p} 0 R >>`,
        );
        object(4 + 2 * p, `<< /Length ${content.length} >>\nstream\n${content}endstream`);
    }
    const xref = file.length;
    const count = 3 + 2 * PAGES;
    file += `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let n = 1; n < count; n++) {
        file += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
    }
    file += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(file);
};

const ORIGINAL = makePdf(ORIGINAL_WIDTH);
const REPLACEMENT = makePdf(REPLACEMENT_WIDTH);

const COPY_ID = 'copy-a';
const SHARED = 'original-doc/original.pdf';
const OWN = `${COPY_ID}/original.pdf`;
const STAMP = { userId: 'student-1', role: 'editor' } as const;

const heldCopy = {
    id: COPY_ID,
    owner_id: 'teacher-1',
    title: 'Nocturne',
    storage_path: SHARED,
    page_count: PAGES,
    content_rev: 0,
    archived_at: null,
    copy_kind: 'student',
} as unknown as DocumentRow;

const makeServer = () => {
    const files = new Map([[SHARED, ORIGINAL]]);
    let endStream: Array<(how: 'finish' | 'drop') => void> = [];
    const server = {
        row: { storage_path: SHARED, content_rev: 0 } as { storage_path: string; content_rev: number } | null,
        rowError: null as { message: string } | null,
        online: true,
        rowReads: 0,
        ranges: 0,
        gets: [] as string[],
        onSign: () => undefined as void,
        /** Before the response's file is chosen. */
        onGet: () => undefined as void,
        /** After the response's file is fixed, before the app has it. */
        onHeaders: () => undefined as void,
        replaceOriginal: () => {
            files.set(OWN, files.get(SHARED)!);
            server.row = { storage_path: OWN, content_rev: 1 };
            files.set(SHARED, REPLACEMENT);
        },
        /** End every open whole-file response. */
        end: (how: 'finish' | 'drop') => {
            const ending = endStream;
            endStream = [];
            ending.forEach((end) => end(how));
        },
    };
    const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => {
            server.rowReads += 1;
            return server.online && !server.rowError
                ? { data: server.row && { ...server.row }, error: null }
                : { data: null, error: server.rowError ?? { message: 'Failed to fetch' } };
        },
    };
    vi.mocked(getSupabase).mockReturnValue({
        from: () => query,
        storage: {
            from: () => ({
                createSignedUrl: async (path: string) => {
                    server.onSign();
                    return { data: { signedUrl: `https://storage.test/${path}` }, error: null };
                },
                download: async (path: string) => {
                    const file = files.get(path);
                    return server.online && file
                        ? { data: new Blob([file.slice()]), error: null }
                        : { data: null, error: { message: 'Failed to fetch' } };
                },
            }),
        },
    } as never);
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            if (!server.online) {
                throw new TypeError('Failed to fetch');
            }
            const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('Range') ?? '');
            server.onGet();
            const file = files.get(url.replace('https://storage.test/', ''))!;
            if (range) {
                server.ranges += 1;
                return new Response(file.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 });
            }
            server.gets.push(url.replace('https://storage.test/', ''));
            let timer: ReturnType<typeof setInterval>;
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    // A slow link, next to Range requests answered at once.
                    let sent = 0;
                    timer = setInterval(() => {
                        controller.enqueue(file.slice(sent, sent + 1000));
                        sent += 1000;
                    }, 5);
                    endStream.push((how) => {
                        clearInterval(timer);
                        if (how === 'drop') {
                            controller.error(new TypeError('network error'));
                            return;
                        }
                        controller.enqueue(file.slice(sent));
                        controller.close();
                    });
                },
                cancel: () => clearInterval(timer),
            });
            server.onHeaders();
            return new Response(body, { status: 200, headers: { 'Content-Length': String(file.length) } });
        }),
    );
    return server;
};

let closing: Array<() => unknown> = [];
let server: ReturnType<typeof makeServer>;

const claim = async (source: Awaited<ReturnType<typeof loadDocumentSource>>): Promise<ProgressiveDownload> => {
    const download = await source.claimDownload!();
    if (!(download instanceof ProgressiveDownload)) {
        throw new Error('expected a streamed download');
    }
    closing.push(() => download.abort());
    return download;
};

/** What PdfProvider does with a streamed source. */
const openStream = async (source: Awaited<ReturnType<typeof loadDocumentSource>>) => {
    const download = await claim(source);
    class Transport extends pdfjs.PDFDataRangeTransport {
        constructor() {
            super(download.length, null);
            download.attach({
                onProgressive: (chunk) => this.onDataProgressiveRead(chunk),
                onRange: (begin, chunk) => this.onDataRange(begin, chunk),
            });
        }
        override requestDataRange(begin: number, end: number): void {
            download.requestRange(begin, end);
        }
    }
    const task = pdfjs.getDocument({ range: new Transport(), rangeChunkSize: PDF_RANGE_CHUNK, verbosity: 0 });
    task.promise.catch(() => undefined);
    closing.push(() => task.destroy());
    return { download, opening: task.promise };
};

const widthOfPage = async (doc: pdfjs.PDFDocumentProxy, page: number) =>
    (await doc.getPage(page)).getViewport({ scale: 1 }).width;

const isOriginal = (bytes: ArrayBuffer | undefined) => !!bytes && Buffer.from(bytes).equals(Buffer.from(ORIGINAL));

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(async () => {
    server = makeServer();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await getDb().pdfCache.clear();
    await getDb().pdfMeta.clear();
});

afterEach(async () => {
    await Promise.all(closing.map((close) => close()));
    closing = [];
    server.end('drop');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('streaming a copy that still reads its original’s PDF', () => {
    it('draws page 1 and the last page before the download ends, then opens offline from the cache', async () => {

        const source = await loadDocumentSource(heldCopy, STAMP);
        const { download, opening } = await openStream(source);
        const doc = await opening;
        const operators = await (await doc.getPage(1)).getOperatorList();

        expect(operators.fnArray.length).toBeGreaterThan(0);
        expect(await widthOfPage(doc, PAGES)).toBe(ORIGINAL_WIDTH);
        expect(download.received).toBeLessThan(ORIGINAL.length / 2);
        expect(await getCachedPdfMeta(COPY_ID)).toBeNull();

        server.end('finish');
        expect(await cacheDocumentBytes(source.doc, await download.complete, STAMP)).toBe(source.doc);
        server.online = false;
        const offline = await loadDocumentOffline(COPY_ID, STAMP.userId);
        expect(isOriginal(offline?.bytes)).toBe(true);
        expect(offline?.cachedRole).toBe('editor');
    });

    it('reads the row once for responses that arrive together, not once each', async () => {
        const source = await loadDocumentSource(heldCopy, STAMP);
        const download = await claim(source);
        const onRange = vi.fn();
        download.attach({ onProgressive: () => undefined, onRange });
        await settle();
        const before = server.rowReads;

        for (let i = 0; i < 20; i++) {
            download.requestRange(100_000 + i * 5000, 100_512 + i * 5000);
        }
        await vi.waitFor(() => expect(onRange).toHaveBeenCalledTimes(20));

        expect(server.rowReads - before).toBeLessThanOrEqual(2);
    });

    it.each(['before signing', 'between signing and the download'] as const)(
        'opens the copy’s own PDF when the original is replaced %s',
        async (when) => {
                let replaced = false;
            server[when === 'before signing' ? 'onSign' : 'onGet'] = () => {
                if (!replaced) {
                    replaced = true;
                    server.replaceOriginal();
                }
            };

            const source = await loadDocumentSource(heldCopy, STAMP);

            expect(source.url).toBeUndefined();
            expect(isOriginal(source.bytes)).toBe(true);
            expect(source.doc.storage_path).toBe(OWN);
            expect(await getCachedPdfMeta(COPY_ID)).toMatchObject({ contentRev: 1, storagePath: OWN });
        },
    );

    it('checks the row after the response, not only before it', async () => {
        server.onHeaders = () => server.replaceOriginal();

        const source = await loadDocumentSource(heldCopy, STAMP);

        expect(isOriginal(source.bytes)).toBe(true);
        expect(source.doc.storage_path).toBe(OWN);
    });

    it('never gives pdf.js a byte of a replacement that lands while it streams', async () => {
        const source = await loadDocumentSource(heldCopy, STAMP);
        server.replaceOriginal();
        const { download, opening } = await openStream(source);
        const requestRange = vi.spyOn(download, 'requestRange');
        await vi.waitFor(() => expect(requestRange).toHaveBeenCalled());
        await settle();
        let opened = false;
        void opening.then(() => (opened = true));
        await settle();
        // Every Range response is now the replacement: withheld, so pdf.js waits for the stream.
        expect(server.ranges).toBeGreaterThan(0);
        expect(opened).toBe(false);

        server.end('finish');
        const doc = await opening;
        const widths = await Promise.all(Array.from({ length: PAGES }, (_, i) => widthOfPage(doc, i + 1)));
        expect(new Set(widths)).toEqual(new Set([ORIGINAL_WIDTH]));
        expect(isOriginal(await download.complete)).toBe(true);
    });

    it.each(['while it streams', 'just after it ends'] as const)(
        'hands back the moved row, and keeps nothing under the old one, when the original is replaced %s',
        async (when) => {
                const source = await loadDocumentSource(heldCopy, STAMP);
            const { download } = await openStream(source);
            if (when === 'while it streams') {
                server.replaceOriginal();
            }
            server.end('finish');
            const bytes = await download.complete;
            if (when === 'just after it ends') {
                server.replaceOriginal();
            }

            const current = await cacheDocumentBytes(source.doc, bytes, STAMP);

            expect(current).toMatchObject({ id: COPY_ID, storage_path: OWN, content_rev: 1 });
            expect(await getCachedPdfMeta(COPY_ID)).toBeNull();
        },
    );

    it('keeps the copy’s own PDF offline when its viewer closed and the original was replaced mid-stream', async () => {
        const source = await loadDocumentSource(heldCopy, STAMP);
        const { download } = await openStream(source);
        download.release();
        cacheStreamedDocument(source.doc, download, STAMP);
        server.replaceOriginal();
        server.end('finish');

        await vi.waitFor(async () =>
            expect(await getCachedPdfMeta(COPY_ID)).toMatchObject({ contentRev: 1, storagePath: OWN }),
        );
        server.online = false;
        expect(isOriginal((await loadDocumentOffline(COPY_ID, STAMP.userId))?.bytes)).toBe(true);
    });

    it('refuses to open when the row cannot be read once the download has started', async () => {
        server.onGet = () => {
            server.rowError = { message: 'Failed to fetch' };
        };

        await expect(loadDocumentSource(heldCopy, STAMP)).rejects.toThrow(/copy/);
        expect(await getCachedPdfMeta(COPY_ID)).toBeNull();
    });

    it.each([
        ['cannot be read', { message: 'Failed to fetch' }],
        ['is no longer this account’s to see', null],
    ])('reads no further and keeps nothing when the row %s mid-stream', async (_, error) => {
        const source = await loadDocumentSource(heldCopy, STAMP);
        server.row = null;
        server.rowError = error;
        const { download } = await openStream(source);
        const onRange = vi.fn();
        download.attach({ onProgressive: () => undefined, onRange });
        download.requestRange(200_000, 200_512);
        await settle();
        expect(onRange.mock.calls.map(([begin]) => begin as number)).not.toContain(200_000);

        server.end('finish');
        expect(await cacheDocumentBytes(source.doc, await download.complete, STAMP)).toBeNull();
        expect(await getCachedPdfMeta(COPY_ID)).toBeNull();
    });

    it.each([false, true])(
        'downloads the right file whole after the connection drops mid-stream (original replaced meanwhile: %s)',
        async (replaced) => {
                const source = await loadDocumentSource(heldCopy, STAMP);
            const { download } = await openStream(source);
            if (replaced) {
                server.replaceOriginal();
            }
            server.end('drop');
            await expect(download.complete).rejects.toThrow('network error');
            expect(await getCachedPdfMeta(COPY_ID)).toBeNull();

            const whole = await loadDocumentFile(source.doc, STAMP);

            expect(isOriginal(whole.bytes)).toBe(true);
            expect(whole.doc.storage_path).toBe(replaced ? OWN : SHARED);
        },
    );

    it('vouches for a second download too, when the viewer mounts again', async () => {
        const source = await loadDocumentSource(heldCopy, STAMP);
        const first = await claim(source);
        const second = await claim(source);
        expect(second).not.toBe(first);

        server.replaceOriginal();
        await expect(claim(source)).rejects.toThrow(/copy/);
        expect(server.gets).toEqual([SHARED, SHARED, SHARED]);
    });
});
