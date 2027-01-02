// @vitest-environment jsdom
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

const DOC = 'c0ffee00-0000-4000-8000-0000000000b1';
const USER = 'user-order-1';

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
    /** The ids each write request that arrived carried, and whether it created them. */
    requests: Array<{ create: boolean; ids: string[] }> = [];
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
            this.requests.push({ create: true, ids: rows.map(({ id }) => id) });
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
            this.requests.push({ create: false, ids: patches.map(({ id }) => id) });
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
    const db = new ScribblerDb(`order-${crypto.randomUUID()}`);
    const api = new Server();
    return { db, api, ...(await openTab(db, api)) };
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

/** Batches as they were before: the leading run of one family, in strict queue order. */
const inQueueOrder = (engine: SyncEngine): void => {
    (engine as unknown as { takeBatch: (ops: PendingOp[], limit: number) => PendingOp[] }).takeBatch = (ops, limit) => {
        const end = ops.findIndex((op) => (op.type === 'create') !== (ops[0]!.type === 'create'));
        return ops.slice(0, Math.min(limit, end < 0 ? ops.length : end));
    };
};

describe('SyncEngine upload order', () => {
    it('sends strokes drawn between erases together, ahead of the erases', async () => {
        const { db, api, store, engine } = await open();
        const old = Array.from({ length: 5 }, (_, i) => `old${i}`);
        await store.createMany(old.map(mark));
        await engine.flush();
        api.requests = [];
        for (const id of old) {
            await store.create(mark(`${id}-a`));
            await store.create(mark(`${id}-b`));
            await store.delete(id);
        }

        await engine.flush();

        expect(api.requests).toEqual([
            { create: true, ids: old.flatMap((id) => [`${id}-a`, `${id}-b`]) },
            { create: false, ids: old },
        ]);
        expect(await db.ops.count()).toBe(0);
        expect([...store.getPage(0).keys()]).toHaveLength(10);
    });

    it('never sends an erase ahead of ink queued before it', async () => {
        const { api, store, engine } = await open();
        await store.createMany(['s1', 's2', 's3'].map(mark));
        await engine.flush();
        api.requests = [];
        // Handwriting turned into text: the text, then its strokes' erase.
        await store.delete('s1');
        await store.create(mark('text'));
        await store.delete('s2');
        await store.delete('s3');

        await engine.flush();

        expect(api.requests.map(({ ids }) => ids)).toEqual([['s1'], ['text'], ['s2', 's3']]);
    });

    it('keeps strokes behind an edit or an undone erase queued before them', async () => {
        const { api, store, engine } = await open();
        await store.createMany(['a', 'b'].map(mark));
        await engine.flush();
        api.requests = [];
        await store.create(mark('c'));
        await store.update('a', { color: '#222222' });
        await store.create(mark('d'));
        await store.delete('b');
        await store.undoLast();
        await store.update('b', { color: '#333333' });
        await store.create(mark('e'));

        await engine.flush();

        const order = [...api.rows.values()].sort((x, y) => x.seq - y.seq).map(({ id }) => id);
        expect(order).toEqual(['c', 'a', 'd', 'b', 'e']);
    });

    it('does not send a mark’s re-creation ahead of its erase', async () => {
        const { api, store, engine } = await open();
        await store.create(mark('m'));
        await engine.flush();
        api.requests = [];
        // As restoring a day does to a mark whose page or kind changed.
        await store.create(mark('a'));
        await store.delete('m');
        await store.create(mark('m'));
        await store.create(mark('b'));

        await engine.flush();

        expect(api.requests).toEqual([
            { create: true, ids: ['a'] },
            { create: false, ids: ['m'] },
            { create: true, ids: ['m', 'b'] },
        ]);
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

    it('rolls back only the marks refused mid-queue, a stroke and an erase', async () => {
        const { db, api, store, engine, rejections } = await open();
        await store.createMany(['old1', 'old2'].map(mark));
        await engine.flush();
        await store.create(mark('a'));
        await store.delete('old1');
        await store.create(mark('b'));
        await store.delete('old2');
        await store.create(mark('c'));
        api.refused = new Set(['b', 'old1']);

        await drain(engine, db);

        expect(rejections.map((r) => r.annotationId)).toEqual(['b', 'old1']);
        const { server, screen } = await outcome(db, api, store);
        expect(screen).toEqual(['a #111111', 'c #111111', 'old1 #111111']);
        expect(server).toEqual(['a #111111 live', 'c #111111 live', 'old1 #111111 live', 'old2 #111111 erased']);
    });

    it.each(['lost', 'unanswered'] as const)(
        'sends what is left after a connection dropped mid-drain (%s)',
        async (fault) => {
            const { db, api, store, engine } = await open();
            await store.createMany(['a', 'b'].map(mark));
            await engine.flush();
            await store.create(mark('c'));
            await store.delete('a');
            await store.create(mark('d'));
            await store.delete('b');
            api.writes = 0;
            api.faults = new Map([
                [1, fault],
                [3, fault],
            ]);

            await engine.flush();
            await engine.flush();
            // Cut off between the two requests: the new ink is up, the erases wait.
            expect([...api.rows.keys()].sort()).toEqual(['a', 'b', 'c', 'd']);
            expect(await db.ops.count()).toBe(2);
            await drain(engine, db);

            expect((await outcome(db, api, store)).server).toEqual([
                'a #111111 erased',
                'b #111111 erased',
                'c #111111 live',
                'd #111111 live',
            ]);
        },
    );

    it('sends each change once with two tabs draining', async () => {
        const { db, api, store, engine } = await open();
        const other = await openTab(db, api);
        await store.createMany(['a', 'b'].map(mark));
        await other.store.createMany(['x', 'y'].map(mark));
        await engine.flush();
        api.requests = [];
        for (const [tab, old] of [
            [store, 'a'],
            [other.store, 'x'],
            [store, 'b'],
            [other.store, 'y'],
        ] as const) {
            await tab.create(mark(`${old}2`));
            await tab.delete(old);
        }

        await Promise.all([engine.flush(), other.engine.flush()]);

        expect(api.requests.flatMap(({ ids }) => ids).sort()).toEqual(['a', 'a2', 'b', 'b2', 'x', 'x2', 'y', 'y2']);
        expect(await db.ops.count()).toBe(0);
        expect([...api.rows.values()].filter((row) => !row.deleted_at).map(({ id }) => id)).toEqual([
            'a2',
            'x2',
            'b2',
            'y2',
        ]);
    });

    it('writes nothing back once signed out mid-drain, and sends nothing more', async () => {
        const { db, api, store, engine } = await open();
        await store.create(mark('old'));
        await engine.flush();
        await store.create(mark('a'));
        await store.delete('old');
        await store.create(mark('b'));
        api.requests = [];
        api.onWrite = async () => {
            engine.stop();
            await clearCloudAnnotationData(db);
        };

        await engine.flush();

        expect(api.requests).toEqual([{ create: true, ids: ['a', 'b'] }]);
        expect(await db.ops.count()).toBe(0);
        expect(await db.annotations.count()).toBe(0);
    });

    it('ends as strict queue order does, over random histories', async () => {
        const run = async (seed: number, strict: boolean) => {
            let state = seed;
            const random = () => {
                state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
                return state / 0x7fffffff;
            };
            const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
            const { db, api, store, engine } = await open();
            if (strict) {
                inQueueOrder(engine);
            }
            const old = Array.from({ length: 8 }, (_, i) => `old${i}`);
            await store.createMany(old.map(mark));
            await engine.sync();
            const ids = [...old];
            const colour = () => `#${Math.floor(random() * 0xffffff).toString(16)}`;
            // An erase is told by its instant: one edit a second, in both runs.
            vi.useFakeTimers({ toFake: ['Date'] });
            for (let i = 0; i < 30; i++) {
                vi.setSystemTime(Date.UTC(2026, 1, 1, 12, 0, i));
                const roll = random();
                if (roll < 0.4) {
                    ids.push(`new${i}`);
                    await store.create(mark(`new${i}`));
                } else if (roll < 0.5) {
                    await store.update(pick(ids), { color: colour() });
                } else if (roll < 0.8) {
                    await store.delete(pick(ids));
                } else if (roll < 0.84) {
                    const id = pick(ids);
                    await store.delete(id);
                    await store.create(mark(id));
                } else if (roll < 0.94) {
                    await store.undoLast();
                } else {
                    await store.redoLast();
                }
            }
            // A collaborator changed two of the marks meanwhile.
            for (let i = 0; i < 2; i++) {
                api.change(
                    pick(old),
                    random() < 0.5 ? { color: colour() } : { deleted_at: '2026-03-03T03:03:03.000Z' },
                );
            }
            if (random() < 0.4) {
                api.refused = new Set([pick(ids), pick(ids)]);
            }
            const faulty = random() < 0.5;
            api.writes = 0;
            api.requests = [];
            if (faulty) {
                api.faults.set(1 + Math.floor(random() * 4), random() < 0.5 ? 'lost' : 'unanswered');
            }
            await drain(engine, db);
            const { length: requests } = api.requests;
            const local = await outcome(db, api, store);
            await engine.pullSince();
            engine.stop();
            const live = [...api.rows.values()].filter((row) => !row.deleted_at).sort((a, b) => a.seq - b.seq);
            return {
                requests: api.refused.size > 0 || faulty ? 0 : requests,
                result: {
                    local,
                    pulled: await outcome(db, api, store),
                    // A resend after a lost answer renumbers what it repeats, either way.
                    drawnOrder: faulty ? [] : live.map(({ id }) => id),
                },
            };
        };
        let saved = 0;
        for (let seed = 1; seed <= 25; seed++) {
            const now = await run(seed, false);
            const before = await run(seed, true);
            expect(now.result, `seed ${seed}`).toEqual(before.result);
            expect(now.requests, `seed ${seed}`).toBeLessThanOrEqual(before.requests);
            saved += before.requests - now.requests;
        }
        expect(saved).toBeGreaterThan(0);
    }, 60_000);
});
