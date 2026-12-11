// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SupabaseModule from '@/lib/supabase';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import {
    SyncEngine,
    type AnnotationPatchRow,
    type AnnotationsApi,
    type ApiError,
    type PatchResult,
    type SyncRejection,
} from '@/sync/syncEngine';
import type { AnnotationInsert, AnnotationRow, AnnotationUpdate } from '@/types/database';
import type { Annotation } from '@/types/models';

vi.mock('@/lib/supabase', async (importOriginal) => ({
    ...(await importOriginal<typeof SupabaseModule>()),
    isSupabaseConfigured: () => false,
    getSupabase: () => {
        throw new Error('Supabase is not configured in this test');
    },
}));

const DOC = 'c0ffee00-0000-4000-8000-000000000099';
const USER = 'user-batch-1';

const makeStroke = (id: string, color = '#111111', page = 0): Annotation => ({
    id,
    docId: DOC,
    page,
    kind: 'stroke',
    color,
    payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
});

class ControlledBatchApi implements AnnotationsApi {
    rows = new Map<string, AnnotationRow>();
    nextSeq = 1;
    insertCalls = 0;
    updateCalls = 0;
    insertRowAttempts: string[][] = [];
    updateBatchAttempts: string[][] = [];
    /** Optional hook to mutate behavior per insertMany call. */
    onInsertMany: ((rows: AnnotationInsert[]) => Promise<{ error: ApiError | null } | null>) | null = null;
    /** Optional hook to mutate behavior per updateMany call (e.g. out-of-order / partial updatedIds). */
    onUpdateMany: ((patches: AnnotationPatchRow[]) => Promise<PatchResult | null>) | null = null;
    invisibleToUpdate = new Set<string>();
    refreshAuth = vi.fn(async () => true);

    async insertIgnoreDuplicates(row: AnnotationInsert) {
        this.insertCalls += 1;
        if (!this.rows.has(row.id)) {
            this.rows.set(row.id, {
                ...row,
                created_at: row.created_at ?? new Date().toISOString(),
                deleted_at: row.deleted_at ?? null,
                updated_at: new Date().toISOString(),
                seq: this.nextSeq++,
            } as AnnotationRow);
        }
        return { error: null };
    }

    async insertMany(rows: AnnotationInsert[]) {
        this.insertRowAttempts.push(rows.map((r) => r.id));
        if (this.onInsertMany) {
            const custom = await this.onInsertMany(rows);
            if (custom !== null) {
                return custom;
            }
        }
        for (const row of rows) {
            const res = await this.insertIgnoreDuplicates(row);
            if (res.error) {
                return res;
            }
        }
        return { error: null };
    }

    private applyPatch(id: string, patch: AnnotationUpdate): boolean {
        const existing = this.rows.get(id);
        if (!existing || this.invisibleToUpdate.has(id)) {
            return false;
        }
        const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
        this.rows.set(id, { ...existing, ...defined, updated_at: new Date().toISOString(), seq: this.nextSeq++ });
        return true;
    }

    async update(id: string, _docId: string, patch: AnnotationUpdate): Promise<PatchResult> {
        this.updateCalls += 1;
        const hit = this.applyPatch(id, patch);
        return { error: null, updatedIds: hit ? [id] : [] };
    }

    async updateMany(patches: AnnotationPatchRow[]): Promise<PatchResult> {
        this.updateBatchAttempts.push(patches.map((p) => p.id));
        if (this.onUpdateMany) {
            const custom = await this.onUpdateMany(patches);
            if (custom !== null) {
                return custom;
            }
        }
        const updated: string[] = [];
        for (const { id, document_id: _doc, ...patch } of patches) {
            this.updateCalls += 1;
            if (this.applyPatch(id, patch)) {
                updated.push(id);
            }
        }
        return { error: null, updatedIds: updated };
    }

    async fetchDocumentArchived() {
        return { archived: false, error: null };
    }
    async fetchSignInEnded() {
        return { ended: false, error: null };
    }
    async fetchSeatReadOnly() {
        return { readOnly: false, error: null };
    }
    async fetchOne(id: string) {
        return { data: this.rows.get(id) ?? null, error: null };
    }
    async fetchMany(docId: string, ids: string[]) {
        return {
            data: ids.map((id) => this.rows.get(id)).filter((r): r is AnnotationRow => !!r && r.document_id === docId),
            error: null,
        };
    }
    async fetchSince(docId: string, afterSeq: number, limit: number) {
        return {
            data: [...this.rows.values()]
                .filter((r) => r.document_id === docId && r.seq > afterSeq)
                .sort((a, b) => a.seq - b.seq)
                .slice(0, limit),
            error: null,
        };
    }
}

describe('SyncEngine batched ackOps resilience (#523 review coverage)', () => {
    let db: ScribblerDb;
    let store: AnnotationStore;
    let api: ControlledBatchApi;
    let engine: SyncEngine;
    let rejections: SyncRejection[];

    beforeEach(async () => {
        db = new ScribblerDb(`test-batch-ack-${crypto.randomUUID()}`);
        store = new AnnotationStore(db, DOC);
        store.setAuthor(USER);
        await store.load();
        api = new ControlledBatchApi();
        rejections = [];
        engine = new SyncEngine({
            db,
            store,
            api,
            docId: DOC,
            getUserId: () => USER,
            onRejected: (r) => rejections.push(r),
        });
    });

    afterEach(async () => {
        engine.stop();
        vi.restoreAllMocks();
        resetInkRecoveryForTests();
        await db.delete();
    });

    it('handles partial and out-of-order updatedIds acks in a multi-op update batch', async () => {
        // Seed 4 annotations synced to the server.
        for (const id of ['a1', 'a2', 'a3', 'a4']) {
            await store.create(makeStroke(id, '#111111'));
        }
        await engine.flush();
        expect(api.rows.size).toBe(4);

        // Queue updates to all 4; server accepts a4 and a2 (out of order) while a1 and a3 miss (e.g. RLS).
        await store.update('a1', { color: '#ff0000' });
        await store.update('a2', { color: '#00ff00' });
        await store.update('a3', { color: '#0000ff' });
        await store.update('a4', { color: '#ffff00' });

        api.invisibleToUpdate.add('a1');
        api.invisibleToUpdate.add('a3');
        api.onUpdateMany = async (patches) => {
            const updated: string[] = [];
            // Apply in reverse order so updatedIds returns out of order: ['a4', 'a2'].
            for (const { id, document_id: _doc, ...patch } of [...patches].reverse()) {
                if (!api.invisibleToUpdate.has(id)) {
                    const existing = api.rows.get(id)!;
                    api.rows.set(id, { ...existing, ...patch, seq: api.nextSeq++ });
                    updated.push(id);
                }
            }
            return { error: null, updatedIds: updated };
        };

        await engine.flush();

        // a2 and a4 were acked and marked synced with their new colors; a1 and a3 were rejected and repaired from server.
        expect(api.rows.get('a2')?.color).toBe('#00ff00');
        expect(api.rows.get('a4')?.color).toBe('#ffff00');
        expect(rejections.map((r) => r.annotationId).sort()).toEqual(['a1', 'a3']);
        expect((await db.annotations.get('a2'))?.pending).toBe(0);
        expect((await db.annotations.get('a4'))?.pending).toBe(0);
        expect((await db.annotations.get('a1'))?.color).toBe('#111111');
        expect((await db.annotations.get('a3'))?.color).toBe('#111111');
        expect(await db.ops.count()).toBe(0);
    });

    it('keeps an annotation pending when a follow-up op queues while its earlier batch is in flight', async () => {
        await store.create(makeStroke('a1', '#111111'));
        await store.create(makeStroke('a2', '#222222'));

        let releaseInsert!: () => void;
        const insertGate = new Promise<void>((resolve) => {
            releaseInsert = resolve;
        });

        let intercepted = false;
        api.onInsertMany = async (_rows) => {
            if (!intercepted) {
                intercepted = true;
                await insertGate;
            }
            return null;
        };

        const flushPromise = engine.flush();
        // Wait until the create batch is in flight, then queue a new edit for a1.
        await vi.waitFor(() => {
            expect(api.insertRowAttempts.length).toBe(1);
        });
        await store.update('a1', { color: '#abcdef' });
        releaseInsert();
        await flushPromise;

        // First flush acked the creates via ackOps + [docId+annotationId]; then drained the follow-up update for a1.
        expect(await db.ops.count()).toBe(0);
        expect(api.rows.get('a1')?.color).toBe('#abcdef');
        expect(api.rows.get('a2')?.color).toBe('#222222');
        expect((await db.annotations.get('a1'))?.pending).toBe(0);
        expect((await db.annotations.get('a2'))?.pending).toBe(0);
    });

    it('recovers cleanly from a dropped connection mid-batch with no lost or duplicated ops', async () => {
        const ids = ['s1', 's2', 's3', 's4', 's5'];
        for (const id of ids) {
            await store.create(makeStroke(id, '#111111'));
        }

        // First attempt: server persists the first 2 rows, then the TCP connection drops mid-batch!
        let droppedOnce = false;
        api.onInsertMany = async (rows) => {
            if (!droppedOnce) {
                droppedOnce = true;
                // Partial server commit before connection drops (simulating lost HTTP response / mid-flight drop).
                await api.insertIgnoreDuplicates(rows[0]!);
                await api.insertIgnoreDuplicates(rows[1]!);
                return { error: { message: 'connection reset mid-batch', kind: 'retry' } };
            }
            return null;
        };

        await engine.flush();

        // None of the 5 ops were dropped from the outbox because the batch failed; all 5 remain pending locally.
        expect(await db.ops.count()).toBe(5);
        for (const id of ids) {
            expect((await db.annotations.get(id))?.pending).toBe(1);
        }

        // Connection returns: retry drains the exact 5 ops via idempotent insertIgnoreDuplicates.
        await engine.flush();

        expect(await db.ops.count()).toBe(0);
        expect(api.rows.size).toBe(5);
        expect([...api.rows.keys()].sort()).toEqual(ids);
        for (const id of ids) {
            const local = await db.annotations.get(id);
            expect(local?.pending).toBe(0);
            expect(local?.createdBy).toBe(USER);
        }
    });

    it('retries a failed update batch without losing or duplicating patches', async () => {
        const ids = ['u1', 'u2', 'u3'];
        for (const id of ids) {
            await store.create(makeStroke(id, '#000000'));
        }
        await engine.flush();

        await store.update('u1', { color: '#111111' });
        await store.update('u2', { color: '#222222' });
        await store.update('u3', { color: '#333333' });

        // Drop connection on first updateMany batch, succeed on retry.
        let failOnce = true;
        api.onUpdateMany = async () => {
            if (failOnce) {
                failOnce = false;
                return { error: { message: 'socket closed', kind: 'retry' } };
            }
            return null;
        };

        await engine.flush();
        expect(await db.ops.count()).toBe(3);

        await engine.flush();
        expect(await db.ops.count()).toBe(0);
        expect(api.rows.get('u1')?.color).toBe('#111111');
        expect(api.rows.get('u2')?.color).toBe('#222222');
        expect(api.rows.get('u3')?.color).toBe('#333333');
        expect(api.updateBatchAttempts.length).toBe(2);
    });
});
