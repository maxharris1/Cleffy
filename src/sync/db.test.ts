import Dexie from 'dexie';
import { describe, expect, it } from 'vitest';

import type { LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import { pickDuplicateSnapshots, ScribblerDb } from '@/sync/db';

describe('ScribblerDb v3 (scoreCache)', () => {
    it('upgrades v2 data and round-trips a cached analysis', async () => {
        const name = `test-db-${crypto.randomUUID()}`;

        // Seed a v2-era database (no scoreCache table)…
        const v2 = new ScribblerDb(name);
        await v2.open();
        await v2.pdfCache.put({ docId: 'doc-1', bytes: new Blob(['x']), title: 'Sonata', cachedAt: '2026-01-01' });
        v2.close();

        // …then reopen: v3 adds scoreCache without disturbing existing rows.
        const db = new ScribblerDb(name);
        await db.open();
        expect((await db.pdfCache.get('doc-1'))?.title).toBe('Sonata');

        await db.scoreCache.put({
            docId: 'doc-1',
            status: 'ready',
            error: null,
            score: null,
            engineVersion: 'audiveris-test',
            bpmDefault: 90,
            bpmOverride: 72,
            fetchedAt: '2026-01-02',
        });
        const cached = await db.scoreCache.get('doc-1');
        expect(cached?.status).toBe('ready');
        expect(cached?.bpmOverride).toBe(72);

        await db.delete();
    });
});

describe('ScribblerDb v6 (thumbnails)', () => {
    it('adds the thumbnails store without disturbing the cached PDFs', async () => {
        const name = `test-db-${crypto.randomUUID()}`;

        const seed = new ScribblerDb(name);
        await seed.open();
        await seed.pdfCache.put({ docId: 'doc-1', bytes: new Blob(['x']), title: 'Sonata', cachedAt: '2026-01-01' });
        seed.close();

        const db = new ScribblerDb(name);
        await db.open();
        // v6 restates every store, so nothing that already existed is dropped.
        expect((await db.pdfCache.get('doc-1'))?.title).toBe('Sonata');

        await db.thumbnails.put({
            docId: 'doc-1',
            contentRev: 2,
            maxSide: 512,
            blob: new Blob(['png'], { type: 'image/png' }),
            width: 181,
            height: 256,
            createdAt: '2026-01-02',
        });
        // Metadata only: fake-indexeddb's structured clone hands back a Blob
        // stripped of jsdom's read methods, so the bytes are not asserted here.
        const thumb = await db.thumbnails.get('doc-1');
        expect(thumb?.contentRev).toBe(2);
        expect(thumb?.width).toBe(181);
        expect(thumb?.height).toBe(256);

        await db.delete();
    });
});

describe('ScribblerDb v8/v9 (one day snapshot per score and day)', () => {
    const snap = (id: string, overrides: Partial<LocalAnnotationSnapshot> = {}): LocalAnnotationSnapshot => ({
        id,
        docId: 'doc-1',
        capturedOn: '2026-10-01',
        label: null,
        payload: [],
        createdAt: '2026-10-01T09:00:00Z',
        createdBy: null,
        pending: 0,
        ...overrides,
    });

    it('dedupes existing day snapshots before building the unique index', async () => {
        const name = `test-db-${crypto.randomUUID()}`;

        // A v7 database as shipped, holding the duplicates the old non-unique
        // index allowed: two devices' rows for the same day.
        const v7 = new Dexie(name);
        v7.version(7).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            annotationSnapshots: 'id, docId, [docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        await v7.open();
        await v7
            .table('annotationSnapshots')
            .bulkPut([
                snap('local-pending', { pending: 1, createdAt: '2026-10-01T08:00:00Z' }),
                snap('server-later', { createdAt: '2026-10-01T09:30:00Z' }),
                snap('server-first', { createdAt: '2026-10-01T09:00:00Z' }),
                snap('other-day', { capturedOn: '2026-10-02', pending: 1 }),
            ]);
        await v7.table('pdfCache').put({ docId: 'doc-1', bytes: new ArrayBuffer(1), title: 'Sonata', cachedAt: 'x' });
        v7.close();

        const db = new ScribblerDb(name);
        await db.open();

        const rows = await db.annotationSnapshots.orderBy('id').toArray();
        // Server-acked beats pending; then the earliest capture.
        expect(rows.map((r) => r.id)).toEqual(['other-day', 'server-first']);
        expect((await db.pdfCache.get('doc-1'))?.title).toBe('Sonata');

        // The index is unique now: a second row for a day is refused.
        await expect(db.annotationSnapshots.add(snap('dupe'))).rejects.toMatchObject({ name: 'ConstraintError' });

        await db.delete();
    });

    it('pickDuplicateSnapshots keeps one row per score-day', () => {
        const losers = pickDuplicateSnapshots([snap('a', { pending: 1 }), snap('b'), snap('c', { docId: 'doc-2' })]);
        expect(losers.map((r) => r.id)).toEqual(['a']);
    });
});

describe('ScribblerDb v10 -> v11 upgrade (ops [docId+annotationId] and annotationSnapshots pending)', () => {
    it('upgrades a real v10 database with annotations, ops, and snapshots intact and enables the new indexes', async () => {
        const name = `test-db-v10-v11-${crypto.randomUUID()}`;

        // Open a real Dexie v10 database with the exact pre-#523 schema.
        const v10 = new Dexie(name);
        v10.version(10).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId',
            syncState: 'docId',
            pdfCache: 'docId',
            pdfMeta: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        await v10.open();

        await v10.table('annotations').bulkPut([
            {
                id: 'ann-1',
                docId: 'doc-1',
                page: 0,
                kind: 'stroke',
                color: '#111111',
                payload: { pts: [0.1, 0.2, 0.5], w: 0.005 },
                createdBy: 'u-1',
                createdAt: '2026-12-01T10:00:00Z',
                updatedAt: '2026-12-01T10:00:00Z',
                deletedAt: null,
                seq: 4,
                pending: 0,
            },
            {
                id: 'ann-2',
                docId: 'doc-1',
                page: 1,
                kind: 'stroke',
                color: '#cc0000',
                payload: { pts: [0.3, 0.4, 0.5], w: 0.005 },
                createdBy: null,
                createdAt: '2026-12-02T10:00:00Z',
                updatedAt: '2026-12-02T10:00:00Z',
                deletedAt: null,
                seq: 0,
                pending: 1,
            },
        ]);
        await v10.table('ops').bulkAdd([
            {
                docId: 'doc-1',
                annotationId: 'ann-2',
                type: 'create',
                payload: { id: 'ann-2' },
                createdAt: '2026-12-02T10:00:00Z',
            },
            {
                docId: 'doc-1',
                annotationId: 'ann-2',
                type: 'update',
                payload: { color: '#00cc00' },
                createdAt: '2026-12-02T10:01:00Z',
            },
        ]);
        await v10.table('annotationSnapshots').bulkPut([
            {
                id: 'snap-synced',
                docId: 'doc-1',
                capturedOn: '2026-12-01',
                label: null,
                payload: [],
                createdAt: '2026-12-01T10:00:00Z',
                createdBy: 'u-1',
                pending: 0,
            },
            {
                id: 'snap-pending',
                docId: 'doc-1',
                capturedOn: '2026-12-02',
                label: null,
                payload: [],
                createdAt: '2026-12-02T10:00:00Z',
                createdBy: 'u-1',
                pending: 1,
            },
        ]);
        await v10.table('syncState').put({ docId: 'doc-1', watermarkSeq: 4, checkedSeq: 4 });
        v10.close();

        // Reopen with current ScribblerDb: all annotations, ops, snapshots, and syncState survive intact.
        const db = new ScribblerDb(name);
        await db.open();
        expect(db.verno).toBe(12);

        const anns = await db.annotations.where('docId').equals('doc-1').sortBy('id');
        expect(anns.map((a) => ({ id: a.id, color: a.color, pending: a.pending }))).toEqual([
            { id: 'ann-1', color: '#111111', pending: 0 },
            { id: 'ann-2', color: '#cc0000', pending: 1 },
        ]);
        expect((await db.syncState.get('doc-1'))?.watermarkSeq).toBe(4);

        // New v11 indexes work immediately on migrated data.
        const queuedForAnn2 = await db.ops.where('[docId+annotationId]').equals(['doc-1', 'ann-2']).count();
        expect(queuedForAnn2).toBe(2);
        const pendingSnaps = await db.annotationSnapshots.where('pending').equals(1).toArray();
        expect(pendingSnaps.map((s) => s.id)).toEqual(['snap-pending']);

        db.close();

        // Documented rollback constraint: IndexedDB refuses a direct versioned
        // downgrade to v10 (IDB version 100) with VersionError; Dexie 4 only
        // tolerates it via versionless fallback (at idbdb.version 110).
        const downgradeError = await new Promise<DOMException | null>((resolve) => {
            const req = indexedDB.open(name, 100);
            req.onerror = () => resolve(req.error);
            req.onsuccess = () => {
                req.result.close();
                resolve(null);
            };
        });
        expect(downgradeError?.name).toBe('VersionError');

        await Dexie.delete(name);
    });
});

describe('ScribblerDb v11 -> v12 upgrade (annotations lessonPageId)', () => {
    it('keeps every v11 row and loads lesson page strokes by page id', async () => {
        const name = `test-db-v11-v12-${crypto.randomUUID()}`;
        const pageId = '6f1c2a3e-1111-4a5b-8c9d-000000000001';
        const otherPageId = '6f1c2a3e-1111-4a5b-8c9d-000000000002';

        const v11 = new Dexie(name);
        v11.version(11).stores({
            annotations: 'id, docId, [docId+page], [docId+seq]',
            ops: '++opId, docId, [docId+annotationId]',
            syncState: 'docId',
            pdfCache: 'docId',
            pdfMeta: 'docId',
            annotationSnapshots: 'id, docId, &[docId+capturedOn], capturedOn, pending',
            scoreCache: 'docId',
            fingeringRegions: 'id, docId, createdAt',
            entitlements: 'userId',
            thumbnails: 'docId',
            libraryList: 'userId',
            rosterCache: 'userId',
            assignmentsCache: 'userId',
        });
        await v11.open();

        const row = (id: string, extra: Record<string, unknown>) => ({
            id,
            docId: 'doc-1',
            page: 0,
            kind: 'stroke',
            color: '#111111',
            payload: { pts: [0.1, 0.2, 0.5], w: 0.005 },
            createdBy: 'u-1',
            createdAt: '2026-12-01T10:00:00Z',
            updatedAt: '2026-12-01T10:00:00Z',
            deletedAt: null,
            seq: 0,
            pending: 0,
            ...extra,
        });
        const seeded = [
            row('score-synced', { seq: 4 }),
            row('score-pending', { page: 2, pending: 1 }),
            row('page-a', { seq: 5, lessonPageId: pageId }),
            row('page-b', { seq: 6, lessonPageId: otherPageId }),
        ];
        await v11.table('annotations').bulkPut(seeded);
        const op = {
            docId: 'doc-1',
            annotationId: 'score-pending',
            type: 'create',
            payload: { id: 'score-pending' },
            createdAt: '2026-12-02T10:00:00Z',
        };
        await v11.table('ops').add(op);
        await v11.table('syncState').put({ docId: 'doc-1', watermarkSeq: 6, checkedSeq: 6 });
        v11.close();

        const db = new ScribblerDb(name);
        await db.open();
        expect(db.verno).toBe(12);

        expect(await db.annotations.orderBy('id').toArray()).toEqual(
            [...seeded].sort((a, b) => a.id.localeCompare(b.id)),
        );
        expect(await db.ops.toArray()).toEqual([{ ...op, opId: 1 }]);
        expect(await db.syncState.get('doc-1')).toEqual({ docId: 'doc-1', watermarkSeq: 6, checkedSeq: 6 });

        const onPage = await db.annotations.where('lessonPageId').equals(pageId).toArray();
        expect(onPage.map((a) => a.id)).toEqual(['page-a']);
        const onPage2 = await db.annotations.where('[docId+page]').equals(['doc-1', 2]).toArray();
        expect(onPage2.map((a) => a.id)).toEqual(['score-pending']);

        db.close();

        const downgradeError = await new Promise<DOMException | null>((resolve) => {
            const req = indexedDB.open(name, 110);
            req.onerror = () => resolve(req.error);
            req.onsuccess = () => {
                req.result.close();
                resolve(null);
            };
        });
        expect(downgradeError?.name).toBe('VersionError');

        await Dexie.delete(name);
    });
});
