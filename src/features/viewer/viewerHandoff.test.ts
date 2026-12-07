import { afterEach, describe, expect, it, vi } from 'vitest';

import { consumeViewerHandoff, resetViewerHandoff, stageViewerHandoff } from '@/features/viewer/viewerHandoff';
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
    });

    it('expires staged handoffs after the 30-second TTL', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
        stageViewerHandoff(DOC.id, { doc: DOC, role: 'owner' });

        vi.advanceTimersByTime(31_000);
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
    });

    it('clears all staged handoffs on reset', () => {
        stageViewerHandoff(DOC.id, { doc: DOC });
        resetViewerHandoff();
        expect(consumeViewerHandoff(DOC.id)).toBeNull();
    });
});
