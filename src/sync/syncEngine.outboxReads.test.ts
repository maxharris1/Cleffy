// @vitest-environment jsdom
import type { DBCore, DBCoreCursor, DBCoreTable, WhereClause } from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as SupabaseModule from '@/lib/supabase';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb, type PendingOp } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import { clearCloudAnnotationData } from '@/sync/signOutSync';
import { SyncEngine, type AnnotationPatchRow, type AnnotationsApi, type SyncRejection } from '@/sync/syncEngine';
import type { AnnotationInsert, AnnotationRow } from '@/types/database';
import type { Annotation } from '@/types/models';

vi.mock('@/lib/supabase', async (importOriginal) => ({
    ...(await importOriginal<typeof SupabaseModule>()),
    isSupabaseConfigured: () => false,
    getSupabase: () => {
        throw new Error('Supabase is not configured in this test');
    },
}));

const DOC = 'c0ffee00-0000-4000-8000-0000000000a1';
const USER = 'user-reads-1';

const mark = (id: string): Annotation => ({
    id,
    docId: DOC,
    page: 0,
    kind: 'stroke',
    color: '#111111',
    payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
});

const down = { message: 'network down', kind: 'retry' as const };

/** The server: stamps seq per write, refuses the marks it is told to, and can lose a request or its answer. */
class Server implements AnnotationsApi {
    rows = new Map<string, AnnotationRow>();
    seq = 0;
    offline = false;
    refused = new Set<string>();
    writes = 0;
    /** What happens to the nth write request: never arrives, or lands with its answer lost. */
    faults = new Map<number, 'lost' | 'unanswered'>();
    /** Runs once a write request has landed, before it is answered. */
    onWrite: ((n: number) => void | Promise<void>) | null = null;

    put(row: AnnotationRow): AnnotationRow {
        const stamped = { ...row, seq: ++this.seq };
        this.rows.set(row.id, stamped);
        return stamped;
    }

    /** A collaborator's change. */
    change(id: string, patch: Partial<AnnotationRow>): AnnotationRow {
        return this.put({ ...this.rows.get(id)!, ...patch });
    }

    private async write<T extends object>(apply: () => T): Promise<T | { error: typeof down }> {
        const n = ++this.writes;
        const fault = this.faults.get(n);
        if (this.offline || fault === 'lost') {
            return { error: down };
        }
        const result = apply();
        await this.onWrite?.(n);
        return fault === 'unanswered' ? { error: down } : result;
    }

    insertIgnoreDuplicates(row: AnnotationInsert) {
        return this.insertMany([row]);
    }

    insertMany(rows: AnnotationInsert[]) {
        return this.write(() => {
            if (rows.some((row) => this.refused.has(row.id))) {
                return { error: { message: 'refused', kind: 'reject' as const } };
            }
            for (const row of rows) {
                if (!this.rows.has(row.id)) {
                    this.put({ updated_at: '', deleted_at: null, ...row } as AnnotationRow);
                }
            }
            return { error: null };
        });
    }

    update(id: string, docId: string, patch: Partial<AnnotationPatchRow>) {
        return this.updateMany([{ ...patch, id, document_id: docId }]);
    }

    updateMany(patches: AnnotationPatchRow[]) {
        return this.write(() => {
            const hit = patches.filter(({ id }) => this.rows.has(id) && !this.refused.has(id));
            hit.forEach((patch) => this.change(patch.id, patch as Partial<AnnotationRow>));
            return { error: null, updatedIds: hit.map(({ id }) => id) };
        });
    }

    private read<T>(data: T) {
        return Promise.resolve(this.offline ? { data: null, error: down } : { data, error: null });
    }

    fetchOne(id: string) {
        return this.read(this.rows.get(id) ?? null);
    }

    fetchMany(_docId: string, ids: string[]) {
        return this.read(ids.flatMap((id) => this.rows.get(id) ?? []));
    }

    fetchSince(_docId: string, after: number, limit: number) {
        const rows = [...this.rows.values()].filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq);
        return this.read(rows.slice(0, limit));
    }

    async fetchDocumentArchived() {
        return { archived: false, error: null };
    }
}

/** Queued ops whose contents were read back from IndexedDB, by query or by cursor. */
const countOpsRead = (db: ScribblerDb): { rows: number } => {
    const read = { rows: 0 };
    const counted = (table: DBCoreTable): DBCoreTable => ({
        ...table,
        query: (req) =>
            table.query(req).then((res) => {
                read.rows += req.values ? res.result.length : 0;
                return res;
            }),
        openCursor: (req) =>
            table.openCursor(req).then((cursor) =>
                cursor && req.values
                    ? (Object.create(cursor, {
                          start: {
                              value: (onNext: () => void) =>
                                  cursor.start(() => {
                                      read.rows += 1;
                                      onNext();
                                  }),
                          },
                      }) as DBCoreCursor)
                    : cursor,
            ),
    });
    db.use({
        stack: 'dbcore',
        name: 'count-ops-read',
        create: (core: DBCore) => ({
            ...core,
            table: (name) => (name === 'ops' ? counted(core.table(name)) : core.table(name)),
        }),
    });
    return read;
};

const engines: SyncEngine[] = [];

const openTab = async (db: ScribblerDb, api: Server) => {
    const store = new AnnotationStore(db, DOC);
    store.setAuthor(USER);
    await store.load();
    const rejections: SyncRejection[] = [];
    const engine = new SyncEngine({
        db,
        store,
        api,
        docId: DOC,
        getUserId: () => USER,
        onRejected: (rejection) => rejections.push(rejection),
    });
    engines.push(engine);
    return { store, engine, rejections };
};

const open = async () => {
    const db = new ScribblerDb(`reads-${crypto.randomUUID()}`);
    const read = countOpsRead(db);
    const api = new Server();
    return { db, api, read, ...(await openTab(db, api)) };
};

/** Flush until nothing is queued: each pass that meets a fault stops there. */
const drain = async (engine: SyncEngine, db: ScribblerDb): Promise<void> => {
    for (let i = 0; i < 12 && (await db.ops.count()) > 0; i++) {
        await engine.flush();
    }
    expect(await db.ops.count()).toBe(0);
};

/** How the marks stand, on the server, on screen and in the mirror. Seqs and instants differ between runs. */
const outcome = async (db: ScribblerDb, api: Server, store: AnnotationStore) => ({
    server: [...api.rows.values()].map((r) => `${r.id} ${r.color} ${r.deleted_at ? 'erased' : 'live'}`).sort(),
    screen: [...store.getPage(0).values()].map((a) => `${a.id} ${a.color}`).sort(),
    mirror: (await db.annotations.toArray())
        .map((a) => `${a.id} ${a.color} ${a.deletedAt ? 'erased' : 'live'} ${a.pending}`)
        .sort(),
    queued: await db.ops.count(),
});

afterEach(() => {
    engines.splice(0).forEach((engine) => engine.stop());
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetInkRecoveryForTests();
});

describe('SyncEngine reads of the outbox', () => {
    it('reads a mark’s own ops, not the whole outbox, to reconcile it', async () => {
        const { db, api, read, store, engine } = await open();
        const ids = Array.from({ length: 30 }, (_, i) => `m${i}`);
        await store.createMany(ids.map(mark));
        await engine.flush();
        for (const id of ids) {
            await store.delete(id);
            await store.undoLast();
        }
        api.writes = 0;
        read.rows = 0;

        await engine.flush();

        // The drain's own read of the 60 ops, and each mark's 2 once more.
        expect(read.rows).toBe(120);
        expect(api.writes).toBe(0);
        expect((await outcome(db, api, store)).screen).toHaveLength(30);
        expect(await db.ops.count()).toBe(0);
    });

    it('reads no queued op to apply a live row, and still holds back the one that has some', async () => {
        const { db, api, read, store, engine } = await open();
        await store.createMany(['a', 'b'].map(mark));
        await engine.flush();
        await engine.pullSince();
        api.offline = true;
        await store.createMany(Array.from({ length: 50 }, (_, i) => mark(`new${i}`)));
        await store.update('a', { color: '#222222' });
        read.rows = 0;

        await engine.applyServerRow(api.change('a', { color: '#aa0000' }));
        await engine.applyServerRow(api.change('b', { color: '#bb0000' }));

        expect(read.rows).toBe(0);
        expect(store.get('a')?.color).toBe('#222222');
        expect(store.get('b')?.color).toBe('#bb0000');
        api.offline = false;
        await drain(engine, db);
        expect(api.rows.get('a')?.color).toBe('#222222');
    });

    it('holds back every mark with ops queued from a pull of several', async () => {
        const { api, store, engine } = await open();
        await store.createMany(['a', 'b', 'c'].map(mark));
        await engine.flush();
        await engine.pullSince();
        await store.update('a', { color: '#222222' });
        await store.delete('b');
        ['a', 'b', 'c'].forEach((id) => api.change(id, { color: '#aa0000' }));

        await engine.pullSince();

        expect(store.get('a')?.color).toBe('#222222');
        expect(store.get('b')?.deletedAt).toBeTruthy();
        expect(store.get('c')?.color).toBe('#aa0000');
    });

    it('lands a mark created, edited and erased among others as the user left it', async () => {
        const { db, api, store, engine } = await open();
        await store.createMany(['old1', 'old2'].map(mark));
        await engine.flush();
        await store.create(mark('m'));
        await store.update('old1', { color: '#222222' });
        await store.update('m', { color: '#333333' });
        await store.create(mark('n'));
        await store.delete('old2');
        await store.delete('m');

        await drain(engine, db);

        expect((await outcome(db, api, store)).server).toEqual([
            'm #333333 erased',
            'n #111111 live',
            'old1 #222222 live',
            'old2 #111111 erased',
        ]);
        expect([...store.getPage(0).keys()].sort()).toEqual(['n', 'old1']);
    });

    it('rolls back only the mark refused mid-queue', async () => {
        const { db, api, store, engine, rejections } = await open();
        await store.createMany(['a', 'b', 'c'].map(mark));
        await engine.flush();
        for (const id of ['a', 'b', 'c']) {
            await store.delete(id);
            await store.undoLast();
            await store.update(id, { color: '#222222' });
        }
        api.refused.add('b');

        await drain(engine, db);

        expect([...new Set(rejections.map((r) => r.annotationId))]).toEqual(['b']);
        expect((await outcome(db, api, store)).screen).toEqual(['a #222222', 'b #111111', 'c #222222']);
    });

    it('sends what is left after a connection dropped mid-drain', async () => {
        const { db, api, store, engine } = await open();
        await store.createMany(['a', 'b'].map(mark));
        await engine.flush();
        await store.create(mark('c'));
        await store.update('a', { color: '#222222' });
        await store.create(mark('d'));
        await store.delete('b');
        api.writes = 0;
        api.faults = new Map([
            [2, 'unanswered'],
            [4, 'lost'],
        ]);

        await drain(engine, db);

        expect((await outcome(db, api, store)).server).toEqual([
            'a #222222 live',
            'b #111111 erased',
            'c #111111 live',
            'd #111111 live',
        ]);
    });

    it('sends each change once with two tabs draining', async () => {
        const { db, api, store, engine } = await open();
        const other = await openTab(db, api);
        await store.createMany(['a', 'b', 'c'].map(mark));
        await other.store.createMany(['x', 'y', 'z'].map(mark));
        await Promise.all([engine.flush(), other.engine.flush()]);
        await store.delete('a');
        await store.undoLast();
        await store.update('b', { color: '#222222' });
        await other.store.delete('x');
        const before = api.seq;

        await Promise.all([engine.flush(), other.engine.flush()]);

        // The recolour and the erase; the erase undone sends nothing.
        expect(api.seq - before).toBe(2);
        expect(await db.ops.count()).toBe(0);
        expect(api.rows.get('a')?.deleted_at).toBeNull();
        expect(api.rows.get('b')?.color).toBe('#222222');
        expect(api.rows.get('x')?.deleted_at).toBeTruthy();
    });

    it('writes nothing back once signed out mid-drain', async () => {
        const { db, api, store, engine } = await open();
        await store.createMany(['a', 'b'].map(mark));
        await engine.flush();
        await store.delete('a');
        await store.undoLast();
        await store.update('a', { color: '#222222' });
        await store.update('b', { color: '#222222' });
        api.onWrite = async () => {
            engine.stop();
            await clearCloudAnnotationData(db);
        };

        await engine.flush();
        await engine.applyServerRow(api.change('b', { color: '#aa0000' }));

        expect(await db.ops.count()).toBe(0);
        expect(await db.annotations.count()).toBe(0);
    });

    it('ends as whole-outbox reads do, over random histories', async () => {
        const run = async (seed: number, wholeOutbox: boolean) => {
            let state = seed;
            const random = () => {
                state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
                return state / 0x7fffffff;
            };
            const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
            const { db, api, store, engine } = await open();
            if (wholeOutbox) {
                // How a mark's ops were found before: every op on the score, filtered.
                const where = db.ops.where.bind(db.ops) as (index: string) => WhereClause<PendingOp, number>;
                vi.spyOn(db.ops, 'where').mockImplementation(((index: string) =>
                    index === '[docId+annotationId]'
                        ? {
                              equals: ([docId, id]: [string, string]) =>
                                  where('docId')
                                      .equals(docId)
                                      .filter((op) => op.annotationId === id),
                          }
                        : where(index)) as never);
            }
            const old = Array.from({ length: 6 }, (_, i) => `old${i}`);
            await store.createMany(old.map(mark));
            await engine.sync();
            const ids = [...old];
            const colour = () => `#${Math.floor(random() * 0xffffff).toString(16)}`;
            // An erase is told by its instant: one edit a second, in both runs.
            vi.useFakeTimers({ toFake: ['Date'] });
            for (let i = 0; i < 25; i++) {
                vi.setSystemTime(Date.UTC(2026, 1, 1, 12, 0, i));
                const roll = random();
                if (roll < 0.35) {
                    ids.push(`new${i}`);
                    await store.create(mark(`new${i}`));
                } else if (roll < 0.55) {
                    await store.update(pick(ids), { color: colour() });
                } else if (roll < 0.75) {
                    await store.delete(pick(ids));
                } else if (roll < 0.9) {
                    await store.undoLast();
                } else {
                    await store.redoLast();
                }
            }
            // A collaborator, before the device is back and while it uploads.
            const meddle = () => {
                const change = random() < 0.5 ? { color: colour() } : { deleted_at: '2026-03-03T03:03:03.000Z' };
                return api.change(pick(old), change);
            };
            meddle();
            const live = 1 + Math.floor(random() * 4);
            api.writes = 0;
            api.faults.set(1 + Math.floor(random() * 5), random() < 0.5 ? 'lost' : 'unanswered');
            api.onWrite = (n) => (n === live ? engine.applyServerRow(meddle()) : undefined);
            if (random() < 0.3) {
                api.refused.add(pick(ids));
            }
            await drain(engine, db);
            await engine.pullSince();
            engine.stop();
            return outcome(db, api, store);
        };
        for (let seed = 1; seed <= 25; seed++) {
            expect(await run(seed, false), `seed ${seed}`).toEqual(await run(seed, true));
        }
    }, 60_000);
});
