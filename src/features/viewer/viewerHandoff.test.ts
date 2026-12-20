import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import {
    clearViewerHandoffsExcept,
    consumeViewerHandoff,
    createOneShotDownloadClaim,
    HANDOFF_TTL_MS,
    resetViewerHandoff,
    stagedViewerHandoffCount,
    stageViewerHandoff,
    startPrefetchedScoreDownload,
} from '@/features/viewer/viewerHandoff';
import { clearAccountMemory } from '@/lib/accountMemory';
import type { DocumentRow } from '@/types/database';

const DOC: DocumentRow = {
    id: 'doc-1',
    owner_id: 'user-1',
    title: 'Nocturne Op. 9 No. 2',
    storage_path: 'imslp/ab/hash.pdf',
    page_count: null,
    content_rev: 0,
    thumb_rev: null,
    archived_at: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
};

const DOC_2: DocumentRow = {
    ...DOC,
    id: 'doc-2',
    title: 'Für Elise',
    storage_path: 'imslp/cd/other.pdf',
};

const makePendingDownload = async (): Promise<ProgressiveDownload> => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(100));
        },
    });
    const fetchMock: typeof fetch = async () =>
        new Response(body, { status: 200, headers: { 'Content-Length': '5000' } });
    const started = await ProgressiveDownload.start('https://storage.local/signed.pdf', fetchMock);
    if (!(started instanceof ProgressiveDownload)) {
        throw new Error('Expected ProgressiveDownload');
    }
    return started;
};

describe('viewerHandoff', () => {
    afterEach(() => {
        resetViewerHandoff();
        vi.useRealTimers();
    });

    it('stages and consumes a handoff once per document id', () => {
        stageViewerHandoff(DOC.id, {
            doc: DOC,
            role: 'owner',
            signedUrl: 'https://storage.local/signed.pdf',
        });

        const first = consumeViewerHandoff(DOC.id);
        expect(first?.doc.id).toBe(DOC.id);
        expect(first?.role).toBe('owner');
        expect(first?.signedUrl).toBe('https://storage.local/signed.pdf');

        // One-shot consumption prevents stale handoffs on later visits.
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
        expect(stagedViewerHandoffCount()).toBe(0);
    });

    it('actively evicts and aborts an unconsumed prefetched download after the 30-second TTL even if viewer never mounts', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
        const download = await makePendingDownload();
        const abortSpy = vi.spyOn(download, 'abort');
        stageViewerHandoff(DOC.id, { doc: DOC, role: 'owner', prefetchedDownload: Promise.resolve(download) });
        expect(stagedViewerHandoffCount()).toBe(1);

        // Viewer never mounts and consumeViewerHandoff is never called — timer must release it.
        await vi.advanceTimersByTimeAsync(HANDOFF_TTL_MS + 10);
        expect(stagedViewerHandoffCount()).toBe(0);
        expect(abortSpy).toHaveBeenCalledTimes(1);
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
    });

    it('aborts and releases staged downloads for other documents on clearViewerHandoffsExcept', async () => {
        const first = await makePendingDownload();
        const second = await makePendingDownload();
        const abortFirst = vi.spyOn(first, 'abort');
        const abortSecond = vi.spyOn(second, 'abort');

        stageViewerHandoff(DOC.id, { doc: DOC, prefetchedDownload: Promise.resolve(first) });
        stageViewerHandoff(DOC_2.id, { doc: DOC_2, prefetchedDownload: Promise.resolve(second) });
        expect(stagedViewerHandoffCount()).toBe(2);

        clearViewerHandoffsExcept(DOC_2.id);
        await Promise.resolve();
        expect(abortFirst).toHaveBeenCalledTimes(1);
        expect(abortSecond).not.toHaveBeenCalled();
        expect(stagedViewerHandoffCount()).toBe(1);

        clearViewerHandoffsExcept(null);
        await Promise.resolve();
        expect(abortSecond).toHaveBeenCalledTimes(1);
        expect(stagedViewerHandoffCount()).toBe(0);
    });

    it('rejects mismatched doc ids on stage and mismatched storage_path on consume, aborting their downloads', async () => {
        const mismatched = await makePendingDownload();
        const abortMismatched = vi.spyOn(mismatched, 'abort');
        stageViewerHandoff(DOC.id, { doc: DOC_2, prefetchedDownload: Promise.resolve(mismatched) });
        await Promise.resolve();
        expect(stagedViewerHandoffCount()).toBe(0);
        expect(abortMismatched).toHaveBeenCalledTimes(1);

        const staleFile = await makePendingDownload();
        const abortStale = vi.spyOn(staleFile, 'abort');
        stageViewerHandoff(DOC.id, { doc: DOC, prefetchedDownload: Promise.resolve(staleFile) });
        expect(consumeViewerHandoff(DOC.id, 'imslp/ab/different-file.pdf')).toBeNull();
        await Promise.resolve();
        expect(abortStale).toHaveBeenCalledTimes(1);
    });

    it('aborts any previous prefetched download when overwritten or reset', async () => {
        const first = await makePendingDownload();
        const second = await makePendingDownload();
        const abortFirst = vi.spyOn(first, 'abort');
        const abortSecond = vi.spyOn(second, 'abort');

        stageViewerHandoff(DOC.id, { doc: DOC, prefetchedDownload: Promise.resolve(first) });
        stageViewerHandoff(DOC.id, { doc: DOC, prefetchedDownload: Promise.resolve(second) });
        await Promise.resolve();
        expect(abortFirst).toHaveBeenCalledTimes(1);
        expect(abortSecond).not.toHaveBeenCalled();

        resetViewerHandoff();
        await Promise.resolve();
        expect(abortSecond).toHaveBeenCalledTimes(1);
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
    });

    it('claims a prefetched download at most once so StrictMode remounts fall back cleanly', () => {
        const promise = Promise.resolve(new ArrayBuffer(16));
        const claim = createOneShotDownloadClaim(promise);
        expect(claim()).toBe(promise);
        expect(claim()).toBeNull();
    });

    it('swallows unhandled rejection on startPrefetchedScoreDownload while preserving rejection for awaiters', async () => {
        const promise = startPrefetchedScoreDownload('https://storage.local/missing.pdf', () =>
            Promise.reject(new Error('network down')),
        );
        await expect(promise).rejects.toThrow('network down');
    });

    it('forgets unconsumed signed URLs and bytes on an account change', () => {
        stageViewerHandoff(DOC.id, { doc: DOC, bytes: new ArrayBuffer(10), signedUrl: 'https://storage.local/a' });
        clearAccountMemory();
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
    });
});
