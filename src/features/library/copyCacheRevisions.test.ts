import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as DbModule from '@/sync/db';
import { ScribblerDb } from '@/sync/db';
import type { DocumentRow } from '@/types/database';

let db: ScribblerDb;
vi.mock('@/sync/db', async (importOriginal) => ({
    ...(await importOriginal<typeof DbModule>()),
    getDb: () => db,
}));
vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({ from: () => rowLookupFails }),
    isSupabaseConfigured: () => true,
}));

const rowLookupFails = {
    select: () => rowLookupFails,
    eq: () => rowLookupFails,
    maybeSingle: () => Promise.resolve({ data: null, error: { message: 'Failed to fetch' } }),
};

import { cacheDocumentBytes } from '@/features/library/documentsService';
import { getCachedPdf, readCachedPdfBytes } from '@/sync/pdfCache';

const COPY = 'c0ffee00-0000-4000-8000-0000000000d1';
const heldImslpRow: DocumentRow = {
    id: COPY,
    owner_id: 'student-1',
    title: 'Sonata',
    storage_path: `00000000-0000-0000-0000-000000000000/${'c'.repeat(64)}.pdf`,
    page_count: 3,
    content_rev: 0,
    thumb_rev: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    archived_at: null,
    copy_kind: 'student',
};
const privateRow: DocumentRow = { ...heldImslpRow, storage_path: `${COPY}/original.pdf`, content_rev: 1 };
const stamp = { userId: 'student-1', role: 'owner' } as const;
const encode = (value: string) => new TextEncoder().encode(value).buffer as ArrayBuffer;

const revisionsWritten: (number | undefined)[] = [];

const cachedCopy = async () => {
    const cached = await getCachedPdf(COPY);
    return (
        cached && { bytes: new TextDecoder().decode(await readCachedPdfBytes(cached.bytes)), rev: cached.contentRev }
    );
};

beforeEach(() => {
    db = new ScribblerDb(`copy-cache-${crypto.randomUUID()}`);
    revisionsWritten.length = 0;
    db.pdfMeta.hook('creating', (_key, meta) => {
        revisionsWritten.push(meta.contentRev);
    });
    db.pdfMeta.hook('updating', (changes: Partial<DbModule.CachedPdfMeta>, _key, meta) => {
        revisionsWritten.push('contentRev' in changes ? changes.contentRev : meta.contentRev);
    });
});

describe('an assigned copy cached by two opens of different revisions', () => {
    it('keeps the newer revision when downloads from two opens finish together', async () => {
        await Promise.all([
            cacheDocumentBytes(privateRow, encode('private'), stamp),
            cacheDocumentBytes(heldImslpRow, encode('imslp'), stamp),
        ]);

        expect({ cache: await cachedCopy(), revisionsWritten }).toEqual({
            cache: { bytes: 'private', rev: 1 },
            revisionsWritten: [1],
        });
    });

    it.each([
        ['older first', [heldImslpRow, privateRow]],
        ['newer first', [privateRow, heldImslpRow]],
    ] as const)('keeps the newer revision when the downloads finish one after the other (%s)', async (_, rows) => {
        for (const row of rows) {
            await cacheDocumentBytes(row, encode(row === privateRow ? 'private' : 'imslp'), stamp);
        }

        expect(await cachedCopy()).toEqual({ bytes: 'private', rev: 1 });
    });
});
