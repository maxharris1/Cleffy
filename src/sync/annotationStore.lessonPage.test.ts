import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import type { Annotation } from '@/types/models';

const DOC = 'c0ffee00-0000-4000-8000-0000000000e1';
const stroke = (id: string, lessonPageId?: string, page = 0): Annotation => ({
    id,
    docId: DOC,
    ...(lessonPageId && { lessonPageId }),
    page,
    kind: 'stroke',
    color: '#111111',
    payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
});

let db: ScribblerDb;
const open = async (lessonPageId?: string) => {
    const store = new AnnotationStore(db, DOC, lessonPageId);
    store.setAuthor('teacher');
    await store.load();
    return store;
};

beforeEach(async () => {
    db = new ScribblerDb(`lesson-${crypto.randomUUID()}`);
    await db.annotations.bulkPut([
        { ...stroke('score'), pending: 0 },
        { ...stroke('a1', 'A'), pending: 0 },
        { ...stroke('a2', 'A', 3), pending: 0 },
        { ...stroke('b', 'B'), pending: 0 },
        { ...stroke('other', 'A'), docId: 'another-copy', pending: 0 },
    ]);
});

afterEach(async () => {
    vi.restoreAllMocks();
    resetInkRecoveryForTests();
    await db.delete();
});

describe('AnnotationStore lesson pages', () => {
    it('excludes lesson page strokes from the score', async () => {
        const score = await open();
        expect([...score.getPage(0).keys()]).toEqual(['score']);
        expect(score.liveAnnotations()).toEqual([stroke('score')]);
        expect(score.annotatedPages()).toEqual([0]);
        expect(score.get('a1')).toBeUndefined();
    });

    it('loads only the requested copy and lesson page, all at page zero', async () => {
        const a = await open('A');
        const b = await open('B');
        expect([...a.getPage(0).keys()].sort()).toEqual(['a1', 'a2']);
        expect(a.get('a2')?.page).toBe(0);
        expect(a.annotatedPages()).toEqual([0]);
        expect(b.liveAnnotations()).toEqual([stroke('b', 'B')]);
        expect(await a.delete('score')).toBe(false);
    });

    it('mirrors remote page ink without drawing it on the score or losing newer versions', async () => {
        const score = await open();
        const a = await open('A');
        const remote = { ...stroke('new', 'A'), seq: 5 };
        await score.applyRemoteBatch([remote], new Set());
        expect(score.get('new')).toBeUndefined();
        await score.applyRemoteBatch([{ ...remote, seq: 4 }], new Set());
        expect(await db.annotations.get('new')).toEqual({ ...remote, pending: 0 });
        await score.reloadFromMirror(['new']);
        expect(score.get('new')).toBeUndefined();
        await a.reloadFromMirror(['new', 'score', 'b']);
        expect(a.get('new')).toEqual(remote);
        await a.adoptServerRow({ ...stroke('b', 'B'), seq: 6 });
        expect([...a.getPage(0).keys()].sort()).toEqual(['a1', 'a2', 'new']);
    });

    it('holds back a pending page edit while applying other rows from a mixed pull', async () => {
        const score = await open();
        const a = await open('A');
        await a.update('a1', { color: '#aa0000' });
        const held = await score.applyRemoteBatch(
            [
                { ...stroke('a1', 'A'), seq: 4 },
                { ...stroke('b', 'B'), seq: 5 },
                { ...stroke('score'), seq: 6 },
            ],
            new Set(),
        );
        expect(held).toEqual(new Set(['a1']));
        expect(await db.annotations.get('a1')).toMatchObject({ color: '#aa0000', pending: 1 });
        expect(await db.annotations.get('b')).toMatchObject({ seq: 5, pending: 0 });
        expect(score.liveAnnotations()).toEqual([{ ...stroke('score'), seq: 6 }]);
    });

    it('stamps single and bulk creates in memory, the mirror and the outbox without taking a score snapshot', async () => {
        const a = await open('A');
        await a.create(stroke('pen', undefined, 5));
        await a.createMany([stroke('mark', 'B', 2)]);
        for (const id of ['pen', 'mark']) {
            expect(a.get(id)).toEqual(stroke(id, 'A'));
            expect(await db.annotations.get(id)).toEqual({ ...stroke(id, 'A'), pending: 1 });
        }
        expect((await db.ops.toArray()).map((op) => op.annotation)).toEqual([stroke('pen', 'A'), stroke('mark', 'A')]);
        await a.update('a2', { color: '#aa0000' });
        expect(await db.annotations.get('a2')).toMatchObject({ lessonPageId: 'A', page: 0 });
        expect(await db.annotationSnapshots.count()).toBe(0);

        const score = await open();
        await score.create(stroke('score2', 'B', 4));
        expect(score.get('score2')).toStrictEqual(stroke('score2', undefined, 4));
        expect((await db.annotationSnapshots.toArray())[0]?.payload).toEqual([stroke('score')]);
    });

    it('keeps score history and lesson pages separate during preview and restore', async () => {
        const a = await open('A');
        a.setHistoryOverlay([stroke('score')]);
        expect(a.isHistoryMode).toBe(false);
        await a.restoreFromSnapshot([stroke('score')]);
        expect(await db.ops.count()).toBe(0);

        const score = await open();
        const snapshot = [stroke('score'), stroke('a1', 'A')];
        score.setHistoryOverlay(snapshot);
        expect([...score.getPage(0).keys()]).toEqual(['score']);
        await score.restoreFromSnapshot(snapshot);
        expect(await db.ops.count()).toBe(0);
    });

    it('shows held edits only in their own store after reopening', async () => {
        const a = await open('A');
        const score = await open();
        vi.spyOn(db.ops, 'bulkAdd').mockRejectedValue(new Error('quota'));
        await expect(a.create(stroke('page-held'))).rejects.toThrow('quota');
        await expect(score.create(stroke('score-held'))).rejects.toThrow('quota');
        const reopened = await open('A');
        expect(reopened.unsavedAnnotations()).toEqual([stroke('page-held', 'A')]);
        expect(reopened.get('score-held')).toBeUndefined();
        expect((await open()).get('page-held')).toBeUndefined();
    });

    it('keeps queued page strokes out of the score when the author resolves after load', async () => {
        await (await open('A')).create(stroke('queued-page', 'A'));
        await (await open()).create(stroke('queued-score'));
        const score = new AnnotationStore(db, DOC);
        await score.load();
        score.setAuthor('teacher');
        await vi.waitFor(() => expect(score.get('queued-score')).toBeDefined());
        expect(score.get('queued-page')).toBeUndefined();
    });
});
