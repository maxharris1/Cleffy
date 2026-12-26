// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeRestore, restoreDay, RESTORE_WAIT_MS } from '@/features/viewer/history/restoreDay';
import { retryPendingSnapshots } from '@/features/viewer/history/snapshotService';
import { localDateString, type LocalAnnotationSnapshot } from '@/features/viewer/history/snapshotTypes';
import { AnnotationStore } from '@/sync/annotationStore';
import type * as DbModule from '@/sync/db';
import { ScribblerDb } from '@/sync/db';
import { resetInkRecoveryForTests } from '@/sync/inkRecovery';
import { SyncEngine, type AnnotationPatchRow, type AnnotationsApi } from '@/sync/syncEngine';
import type { AnnotationInsert, AnnotationRow, MemberRole } from '@/types/database';
import type { Annotation } from '@/types/models';

/** What the server keeps of each day (annotation_snapshots); a day it has never seen is absent. */
const cloud = vi.hoisted(() => ({
    db: null as unknown,
    days: new Map<string, unknown>(),
    /** The server's annotations, as a plain read of the table sees them. */
    marks: (): unknown[] => [],
    down: false,
}));

vi.mock('@/sync/db', async (importOriginal) => ({
    ...(await importOriginal<typeof DbModule>()),
    getDb: () => cloud.db,
}));
vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    getSupabase: () => ({
        auth: { getSession: () => Promise.resolve({ data: { session: { user: { id: 'user-me' } } } }) },
        from: (table: string) => {
            const tests: ((row: Record<string, unknown>) => boolean)[] = [];
            const read = () => {
                const rows = (table === 'annotations' ? cloud.marks() : [...cloud.days.values()]) as Record<
                    string,
                    unknown
                >[];
                return cloud.down
                    ? { data: null, error: { message: 'network down' }, status: 0 }
                    : { data: rows.filter((row) => tests.every((test) => test(row))), error: null, status: 200 };
            };
            const query = {
                select: () => query,
                eq: (column: string, value: unknown) => {
                    tests.push((row) => row[column] === value);
                    return query;
                },
                in: (column: string, values: unknown[]) => {
                    tests.push((row) => values.includes(row[column]));
                    return query;
                },
                then: (done: (answer: unknown) => unknown) => Promise.resolve(read()).then(done),
                maybeSingle: () => {
                    const { data, ...rest } = read();
                    return Promise.resolve({ ...rest, data: data?.[0] ?? null });
                },
                upsert: (row: { id: string; captured_on: string }) => ({
                    select: () => {
                        const { error, status } = read();
                        const taken = cloud.days.has(row.captured_on);
                        if (!error && !taken) {
                            cloud.days.set(row.captured_on, row);
                        }
                        return Promise.resolve({ data: error ? null : taken ? [] : [{ id: row.id }], error, status });
                    },
                }),
            };
            return query;
        },
    }),
}));

const DOC = 'c0ffee00-0000-4000-8000-0000000000b1';
const ME = 'user-me';
const OTHER = 'user-other';
const DAY = '2026-01-05';

const mark = (id: string, over: Partial<Annotation> = {}): Annotation => ({
    id,
    docId: DOC,
    page: 0,
    kind: 'stroke',
    color: '#111111',
    payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
    createdBy: ME,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
    ...over,
});

const dayOf = (...payload: Annotation[]): LocalAnnotationSnapshot => ({
    id: 'snap',
    docId: DOC,
    capturedOn: DAY,
    label: null,
    payload,
    createdAt: '2026-01-05T08:00:00.000Z',
    createdBy: ME,
    pending: 0,
});

const down = { message: 'network down', kind: 'retry' as const };
const refused = { message: 'row-level security', kind: 'reject' as const };

/**
 * The server as its SQL has it: an insert is `on conflict (id) do nothing` and
 * only under the caller's own name, a patch cannot carry page or kind and says
 * which rows it reached, every write that lands stamps a new seq, jsonb
 * reorders payload keys, and a score the caller cannot see reads as empty.
 */
class Server implements AnnotationsApi {
    rows = new Map<string, AnnotationRow>();
    seq = 0;
    floor = 0;
    role: MemberRole | null = 'owner';
    archived = false;
    seatReadOnly = false;
    offline = false;
    /** Requests of these kinds never answer until the gate opens. */
    gate: Promise<void> | null = null;
    /** The next write lands, but its answer is lost. */
    loseAnswer = false;
    writes: string[] = [];

    private put(row: AnnotationRow) {
        const { pts, w, ...rest } = row.payload as unknown as Record<string, unknown>;
        const payload = { ...(w === undefined ? {} : { w }), ...(pts === undefined ? {} : { pts }), ...rest };
        this.rows.set(row.id, { ...row, payload: payload as unknown as AnnotationRow['payload'], seq: ++this.seq });
    }

    change(id: string, patch: Partial<AnnotationRow>) {
        this.put({ ...this.rows.get(id)!, ...patch });
    }

    erase(id: string, at = new Date().toISOString()) {
        this.change(id, { deleted_at: at });
    }

    /** compact_annotation_tombstones, 90 days on. */
    compact(id: string) {
        this.floor = Math.max(this.floor, this.rows.get(id)!.seq);
        this.rows.delete(id);
    }

    /** scrub_student_markings; the auth user's deletion then clears created_by. */
    deleteStudent(author: string) {
        for (const [on, day] of cloud.days as Map<string, { payload: Annotation[] }>) {
            cloud.days.set(on, { ...day, payload: day.payload.filter((m) => m.createdBy !== author) });
        }
        for (const row of [...this.rows.values()].filter((r) => r.created_by === author)) {
            this.change(row.id, {
                deleted_at: row.deleted_at ?? new Date().toISOString(),
                payload: { pts: [0, 0, 0], w: 0.001 },
                created_by: null,
            });
        }
    }

    private get canWrite() {
        return !this.archived && !this.seatReadOnly;
    }

    private async answer<T>(result: T): Promise<T | { data: null; error: typeof down; updatedIds: null }> {
        const lost = { data: null, error: down, updatedIds: null };
        if (this.gate) {
            await this.gate;
        }
        return this.offline ? lost : result;
    }

    private landed<T>(result: T): T | { error: typeof down; updatedIds: null } {
        if (this.loseAnswer) {
            this.loseAnswer = false;
            return { error: down, updatedIds: null };
        }
        return result;
    }

    insertIgnoreDuplicates(row: AnnotationInsert) {
        return this.insertMany([row]);
    }

    async insertMany(rows: AnnotationInsert[]) {
        if (this.offline) {
            return { error: down };
        }
        if (
            !this.canWrite ||
            (this.role !== 'owner' && this.role !== 'editor') ||
            rows.some((r) => r.created_by !== ME)
        ) {
            return { error: refused };
        }
        for (const row of rows) {
            this.writes.push(`insert ${row.id}`);
            if (!this.rows.has(row.id)) {
                this.put({ updated_at: '', deleted_at: null, ...row } as AnnotationRow);
            }
        }
        return this.landed({ error: null });
    }

    update(id: string, docId: string, patch: Partial<AnnotationPatchRow>) {
        return this.updateMany([{ ...patch, id, document_id: docId }]);
    }

    async updateMany(patches: AnnotationPatchRow[]) {
        if (this.offline) {
            return { error: down, updatedIds: null };
        }
        if (!this.canWrite) {
            return { error: refused, updatedIds: null };
        }
        const editor = this.role === 'owner' || this.role === 'editor';
        const hit = editor ? patches.filter(({ id }) => this.rows.has(id)) : [];
        for (const patch of hit) {
            this.writes.push(`patch ${patch.id}`);
            this.change(patch.id, patch as Partial<AnnotationRow>);
        }
        return this.landed({ error: null, updatedIds: hit.map(({ id }) => id) });
    }

    private get visible() {
        return this.role === null ? [] : [...this.rows.values()];
    }

    async fetchOne(id: string) {
        return this.answer({ data: this.visible.find((row) => row.id === id) ?? null, error: null });
    }

    async fetchMany(_docId: string, ids: string[]) {
        return this.answer({ data: this.visible.filter((row) => ids.includes(row.id)), error: null });
    }

    async fetchSince(_docId: string, after: number, limit: number) {
        const rows = this.visible.filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq);
        return this.answer({ data: rows.slice(0, limit), error: null });
    }

    async fetchDocumentArchived() {
        return this.offline ? { archived: false, error: down } : { archived: this.archived, error: null };
    }

    async fetchSeatReadOnly() {
        return this.offline ? { readOnly: false, error: down } : { readOnly: this.seatReadOnly, error: null };
    }

    async fetchRole() {
        return this.offline ? { role: null, error: down } : { role: this.role, error: null };
    }

    async fetchResyncFloor() {
        return this.offline
            ? { floor: null, error: down }
            : { floor: this.role === null ? null : this.floor, error: null };
    }
}

const engines: SyncEngine[] = [];
/** Lets a stalled server answer again; run after each test too, so a failed one holds no outbox lock for the next. */
let unstall = () => undefined as void;
const stall = (api: Server) => {
    api.gate = new Promise((resolve) => {
        unstall = () => {
            api.gate = null;
            resolve();
        };
    });
};
const dbs = new Set<ScribblerDb>();

const openTab = async (api: Server, db = new ScribblerDb(`restore-${crypto.randomUUID()}`)) => {
    cloud.marks = () => (api.role === null ? [] : [...api.rows.values()]);
    dbs.add(db);
    cloud.db = db;
    const store = new AnnotationStore(db, DOC);
    store.setAuthor(ME);
    await store.load();
    const rejected: string[] = [];
    const engine = new SyncEngine({
        db,
        store,
        api,
        docId: DOC,
        getUserId: () => ME,
        onRejected: (r) => rejected.push(r.annotationId),
    });
    engines.push(engine);
    engine.start();
    return { db, store, engine, rejected };
};
type Tab = Awaited<ReturnType<typeof openTab>>;

const upload = async ({ db, engine }: Tab) => {
    await vi.waitFor(async () => {
        await engine.flush();
        expect(await db.ops.count()).toBe(0);
    });
};
const sync = async (tab: Tab) => {
    await tab.engine.pullSince();
    await upload(tab);
    await tab.engine.pullSince();
};

const look = (a: { id: string; page: number; color: string }) =>
    `${a.id} p${a.page}${a.color === '#111111' ? '' : ` ${a.color}`}`;
const shown = (store: AnnotationStore) => store.liveAnnotations().map(look).sort();
const onServer = (api: Server) =>
    [...api.rows.values()]
        .filter((r) => !r.deleted_at)
        .map(look)
        .sort();

/** Every place the marks can be seen, once everything has synced. */
const everywhere = async (api: Server, tab: Tab) => {
    await sync(tab);
    const here = shown(tab.store);
    const reloaded = shown((await openTab(api, tab.db)).store);
    const other = await openTab(api);
    await other.engine.pullSince();
    cloud.db = tab.db;
    return { here, reloaded, other: shown(other.store), server: onServer(api) };
};
const all = (marks: string[]) => ({ here: marks, reloaded: marks, other: marks, server: marks });

/** What the dialog says. */
const said = (result: Awaited<ReturnType<typeof restoreDay>>) => {
    const told = describeRestore(result, 'Mon');
    return told && ('problem' in told ? told.problem : `${told.title} | ${told.description}`);
};
const DONE = 'Marks restored | To the starting point of Mon. Undo brings back what was there.';

const setOnline = (value: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);

/** A synced score with these marks, some drawn by another member. */
const start = async (...marks: Annotation[]) => {
    const api = new Server();
    for (const { id, page, kind, color, payload, createdBy, createdAt } of marks) {
        api.rows.set(id, {
            id,
            document_id: DOC,
            page,
            kind,
            color,
            payload,
            created_by: createdBy,
            created_at: createdAt,
            updated_at: '',
            deleted_at: null,
            lesson_page_id: null,
            seq: ++api.seq,
        } as AnnotationRow);
    }
    const tab = await openTab(api);
    await sync(tab);
    return { api, tab };
};

beforeEach(() => {
    cloud.days.clear();
    cloud.down = false;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
    unstall();
    engines.splice(0).forEach((e) => e.stop());
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetInkRecoveryForTests();
    await Promise.all([...dbs].map((db) => db.delete()));
    dbs.clear();
});

describe('restoring a day puts its marks back everywhere', () => {
    it('a mark erased since', async () => {
        const { api, tab } = await start(mark('m'));
        await tab.store.delete('m');
        await sync(tab);
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
    });

    it('on a device that has not pulled the erase yet', async () => {
        const { api, tab } = await start(mark('m'));
        api.erase('m');
        engines.forEach((e) => e.stop());
        const fresh = await openTab(api);
        expect(said(await restoreDay(fresh.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, fresh)).toEqual(all(['m p0']));
        expect(tab.rejected).toEqual([]);
    });

    it('with the erase forgotten by the server and still on this device', async () => {
        const { api, tab } = await start(mark('m'));
        await tab.store.delete('m');
        await sync(tab);
        api.compact('m');
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
        expect(api.rows.get('m')).toMatchObject({ created_by: ME, created_at: '2026-01-01T00:00:00.000Z' });
        expect(tab.rejected).toEqual([]);
    });

    it('with the erase forgotten by the server, on a device that never had the mark', async () => {
        const { api } = await start(mark('m'));
        api.erase('m');
        api.compact('m');
        const fresh = await openTab(api);
        expect(said(await restoreDay(fresh.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, fresh)).toEqual(all(['m p0']));
    });

    it.each(['online', 'offline'])('leaves a mark whose page differs where it is, and says so (%s)', async (net) => {
        const { api, tab } = await start(mark('m'));
        if (net === 'offline') {
            api.offline = true;
            setOnline(false);
        }
        const told = said(await restoreDay(tab.store, dayOf(mark('m', { page: 1 }))));
        expect(told).toContain('1 mark could not be restored.');
        api.offline = false;
        setOnline(true);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
    });

    it('over a mark recoloured on another device, and one added there', async () => {
        const { api, tab } = await start(mark('m'));
        api.change('m', { color: '#cc0000' });
        api.rows.set('new', { ...api.rows.get('m')!, id: 'new', seq: ++api.seq });
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
    });

    it('over a mark moved on another device', async () => {
        const { api, tab } = await start(mark('m'));
        api.change('m', { payload: { pts: [0.7, 0.7, 0.5], w: 0.005 } });
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        await sync(tab);
        expect(api.rows.get('m')!.payload).toEqual(mark('m').payload);
    });

    it('sends nothing for a mark that is already as it was', async () => {
        const { api, tab } = await start(mark('m'));
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        expect(api.writes).toEqual([]);
    });

    it('and undo brings back what was there', async () => {
        const { api, tab } = await start(
            mark('erased'),
            mark('forgotten'),
            mark('later'),
            mark('red', { color: '#cc0000' }),
        );
        await tab.store.delete('erased');
        await tab.store.delete('forgotten');
        await sync(tab);
        api.compact('forgotten');
        const before = shown(tab.store);
        const day = dayOf(mark('erased'), mark('forgotten'), mark('red'));
        expect(said(await restoreDay(tab.store, day))).toBe(DONE);
        expect(shown(tab.store)).toEqual(['erased p0', 'forgotten p0', 'red p0']);
        await tab.store.undoLast();
        expect(await everywhere(api, tab)).toEqual(all(before));
    });
});

describe('restoring a day brings nothing back it must not', () => {
    it.each([
        [
            'access was lost',
            (api: Server) => (api.role = null),
            'You can no longer edit this score, so nothing was restored.',
        ],
        [
            'the role is view-only',
            (api: Server) => (api.role = 'viewer'),
            'You can no longer edit this score, so nothing was restored.',
        ],
        [
            'the score is archived',
            (api: Server) => (api.archived = true),
            'This score is archived and read-only, so nothing was restored.',
        ],
        [
            'the seat is read-only',
            (api: Server) => (api.seatReadOnly = true),
            'Your Academy seat is read-only, so nothing was restored.',
        ],
    ])('when %s', async (_why, change, message) => {
        const { api, tab } = await start(mark('m'), mark('kept'));
        await tab.store.delete('m');
        await sync(tab);
        api.compact('m');
        const writes = api.writes.length;
        change(api);
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(message);
        expect(shown(tab.store)).toEqual(['kept p0']);
        expect(await tab.db.ops.count()).toBe(0);
        expect(api.writes).toHaveLength(writes);
    });

    it('someone else’s forgotten mark, which could only return under this account’s name', async () => {
        const { api, tab } = await start(mark('mine'), mark('theirs', { createdBy: OTHER }));
        await tab.store.delete('mine');
        await tab.store.delete('theirs');
        await sync(tab);
        api.compact('mine');
        api.compact('theirs');
        const day = dayOf(mark('mine'), mark('theirs', { createdBy: OTHER }));
        expect(said(await restoreDay(tab.store, day))).toBe(
            '1 of 2 marks restored. 1 mark was erased for good and can’t come back. Undo brings back what was there.',
        );
        expect(await everywhere(api, tab)).toEqual(all(['mine p0']));
    });

    it('keeps the author of a restored mark', async () => {
        const { api, tab } = await start(mark('theirs', { createdBy: OTHER }));
        await tab.store.delete('theirs');
        await sync(tab);
        expect(said(await restoreDay(tab.store, dayOf(mark('theirs', { createdBy: OTHER }))))).toBe(DONE);
        expect(api.rows.get('theirs')).toMatchObject({ deleted_at: null, created_by: OTHER });
        expect(tab.store.get('theirs')?.createdBy).toBe(OTHER);
    });

    it.each(['still held empty by the server', 'forgotten by the server'])(
        'a deleted student’s marks, %s',
        async (state) => {
            const { api, tab } = await start(mark('s', { createdBy: OTHER }));
            const day = dayOf(mark('s', { createdBy: OTHER }));
            await tab.store.delete('s');
            await sync(tab);
            api.deleteStudent(OTHER);
            if (state === 'forgotten by the server') {
                api.compact('s');
            }
            const told = said(await restoreDay(tab.store, day));
            expect(told).toContain('1 mark was erased for good');
            expect(await everywhere(api, tab)).toEqual(all([]));
        },
    );

    it('a deleted student’s marks this device’s copy of the day still holds', async () => {
        const { api, tab } = await start(mark('mine'), mark('s', { createdBy: OTHER }));
        await tab.store.delete('mine');
        await sync(tab);
        api.deleteStudent(OTHER);
        cloud.days.set(DAY, {
            id: 'snap',
            document_id: DOC,
            captured_on: DAY,
            label: null,
            payload: [mark('mine')],
            created_at: '2026-01-05T08:00:00.000Z',
            created_by: ME,
        });
        const day = dayOf(mark('mine'), mark('s', { createdBy: OTHER }));
        expect(said(await restoreDay(tab.store, day))).toBe(DONE);
        expect(await everywhere(api, tab)).toEqual(all(['mine p0']));
        expect((await tab.db.annotationSnapshots.get('snap'))?.payload.map((a) => a.id)).toEqual(['mine']);
    });

    it('a deleted student’s mark restored offline before this device heard of it', async () => {
        const { api, tab } = await start(mark('s', { createdBy: OTHER }));
        await tab.store.delete('s');
        await sync(tab);
        api.deleteStudent(OTHER);
        api.offline = true;
        setOnline(false);
        await restoreDay(tab.store, dayOf(mark('s', { createdBy: OTHER })));
        api.offline = false;
        setOnline(true);
        expect(await everywhere(api, tab)).toEqual(all([]));
        expect(api.rows.get('s')!.payload).toEqual({ pts: [0, 0, 0], w: 0.001 });
    });
});

/**
 * A student is deleted while this device cannot hear of it, and a day it had
 * saved with their ink is restored. Once it reconnects, their ink may be
 * nowhere: not on the server, not in anything this device keeps.
 */
describe('a deleted student’s ink, restored before this device can check', () => {
    const INK = 0.424242;
    const inked = (over: Partial<Annotation> = {}) =>
        mark('s', { createdBy: OTHER, payload: { pts: [INK, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 }, ...over });
    const holdsInk = (value: unknown) => JSON.stringify(value).includes(String(INK));
    /** Everything this device keeps that still holds the ink. */
    const inkOn = async ({ db, store }: Tab) => ({
        screen: holdsInk(store.liveAnnotations()),
        mirror: holdsInk(await db.annotations.toArray()),
        outbox: holdsInk(await db.ops.toArray()),
        days: holdsInk(await db.annotationSnapshots.toArray()),
    });
    const inkOnServer = (api: Server) => ({
        marks: holdsInk([...api.rows.values()]),
        days: holdsInk([...cloud.days.values()]),
    });

    const outages = {
        offline: (api: Server) => {
            api.offline = true;
            cloud.down = true;
            setOnline(false);
        },
        'snapshot refresh failing': () => {
            cloud.down = true;
        },
        'sync failing': (api: Server) => {
            api.offline = true;
        },
    };
    type Outage = keyof typeof outages;
    const SCREEN_AFTER = { offline: 'sync when you’re back online', other: 'still syncing' };

    /** The marks and the saved day as this device last knew them; the student goes during the outage. */
    const cases: {
        name: string;
        prepare: (api: Server, tab: Tab) => Promise<void>;
        saved?: Annotation;
        compacted?: boolean;
        neverHad?: boolean;
        says: 'restored' | 'gone' | 'refused';
        shows: boolean;
    }[] = [
        { name: '(a) still live here', prepare: async () => undefined, says: 'restored', shows: true },
        {
            name: '(a) still live here, and changed since that day',
            prepare: async () => undefined,
            saved: inked({ color: '#cc0000' }),
            says: 'restored',
            shows: true,
        },
        {
            name: '(b) erased here before',
            prepare: async (_api, tab) => {
                await tab.store.delete('s');
                await sync(tab);
            },
            says: 'restored',
            shows: true,
        },
        {
            name: '(c) emptied here already',
            prepare: async (api, tab) => {
                api.deleteStudent(OTHER);
                await sync(tab);
                // A copy saved by a build that did not clean it.
                await tab.db.annotationSnapshots.put(dayOf(inked(), mark('mine')));
            },
            says: 'gone',
            shows: false,
        },
        { name: '(d) never here', prepare: async () => undefined, neverHad: true, says: 'refused', shows: false },
        {
            name: '(d) never here, forgotten by the server',
            prepare: async () => undefined,
            neverHad: true,
            compacted: true,
            says: 'refused',
            shows: false,
        },
        {
            name: '(e) erased here before, forgotten by the server',
            prepare: async (_api, tab) => {
                await tab.store.delete('s');
                await sync(tab);
            },
            compacted: true,
            says: 'restored',
            shows: true,
        },
    ];

    it.each(cases.flatMap((c) => (Object.keys(outages) as Outage[]).map((outage) => ({ ...c, outage }))))(
        '$name, $outage',
        async ({ prepare, saved = inked(), compacted, neverHad, says, shows, outage }) => {
            const { api, tab: first } = await start(inked(), mark('mine'));
            await first.db.annotationSnapshots.put(dayOf(saved, mark('mine')));
            await prepare(api, first);
            const serverDay = { ...dayOf(mark('mine')), document_id: DOC, captured_on: DAY };
            let tab = first;
            outages[outage](api);
            if (neverHad) {
                // Opened, but its first sync did not get through.
                first.engine.stop();
                const { offline } = api;
                api.offline = true;
                tab = await openTab(api);
                await tab.engine.pullSince();
                api.offline = offline;
                await tab.db.annotationSnapshots.put(dayOf(saved, mark('mine')));
            }
            api.deleteStudent(OTHER);
            cloud.days.set(DAY, {
                id: 'snap',
                document_id: DOC,
                captured_on: DAY,
                label: null,
                payload: serverDay.payload,
                created_at: serverDay.createdAt,
                created_by: ME,
            });
            if (compacted) {
                api.compact('s');
            }

            const day = (await tab.db.annotationSnapshots.get('snap'))!;
            const told = said(await restoreDay(tab.store, day));
            if (outage === 'sync failing') {
                // The day itself was read afresh, without the student.
                expect(told).toMatch(neverHad ? /Nothing was changed/ : /Marks restored on this device/);
                expect((await inkOn(tab)).screen).toBe(false);
            } else {
                expect(told).toMatch(
                    {
                        restored: /^Marks restored on this device .*any mark deleted elsewhere/,
                        gone: /1 of 2 marks restored\. 1 mark was erased for good/,
                        refused: /Nothing was changed/,
                    }[says],
                );
                expect((await inkOn(tab)).screen).toBe(shows);
                if (says === 'restored') {
                    expect(told).toContain(outage === 'offline' ? SCREEN_AFTER.offline : SCREEN_AFTER.other);
                }
            }

            api.offline = false;
            cloud.down = false;
            setOnline(true);
            await retryPendingSnapshots(tab.db);
            await sync(tab);
            await vi.waitFor(async () =>
                expect(await inkOn(tab)).toEqual({ screen: false, mirror: false, outbox: false, days: false }),
            );
            expect(inkOnServer(api)).toEqual({ marks: false, days: false });
            expect(shown(tab.store)).toEqual(['mine p0']);

            // Nor does Undo or Redo bring it back.
            await tab.store.undoLast();
            await sync(tab);
            await tab.store.redoLast();
            await sync(tab);
            expect(inkOnServer(api)).toEqual({ marks: false, days: false });
            expect((await inkOn(tab)).screen).toBe(false);
        },
    );

    it('a day saved while they still showed goes up without them', async () => {
        const { api, tab } = await start(inked(), mark('mine'));
        outages.offline(api);
        api.deleteStudent(OTHER);
        await tab.store.create(mark('new'));
        const today = localDateString();
        expect(holdsInk(await tab.db.annotationSnapshots.toArray())).toBe(true);
        api.offline = false;
        cloud.down = false;
        setOnline(true);
        await retryPendingSnapshots(tab.db);
        expect((cloud.days.get(today) as { payload: Annotation[] }).payload.map((a) => a.id)).toEqual(['mine']);
        expect(holdsInk(await tab.db.annotationSnapshots.toArray())).toBe(false);
    });
});

describe('restoring a day without the server', () => {
    const erased = async () => {
        const { api, tab } = await start(mark('m'));
        await tab.store.delete('m');
        await sync(tab);
        return { api, tab };
    };
    const OFFLINE_REFUSAL =
        'You’re offline, and some of this day’s marks can only be restored online. Nothing was changed. Reconnect and try again.';
    const UNSYNCED_REFUSAL =
        'This score could not finish syncing, and some of this day’s marks can’t be restored until it does. Nothing was changed. Check your connection and try again.';

    it('still works offline for ordinary marks, and says they have yet to sync', async () => {
        const { api, tab } = await erased();
        api.offline = true;
        cloud.down = true;
        setOnline(false);
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(
            'Marks restored on this device | To the starting point of Mon. They sync when you’re back online, and any mark deleted elsewhere goes again. Undo brings back what was there.',
        );
        expect(shown(tab.store)).toEqual(['m p0']);
        api.offline = false;
        setOnline(true);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
    });

    it('offline, a mark someone erases again meanwhile stays erased', async () => {
        const { api, tab } = await erased();
        api.offline = true;
        setOnline(false);
        await restoreDay(tab.store, dayOf(mark('m')));
        api.erase('m', '2027-01-01T00:00:00.000Z');
        api.offline = false;
        setOnline(true);
        expect(await everywhere(api, tab)).toEqual(all([]));
    });

    it.each([
        ['a mark this device has never had', dayOf(mark('m'), mark('unknown'))],
        ['an erase the server may have forgotten', dayOf(mark('m'), mark('old'))],
    ])('changes nothing offline when the day holds %s', async (_why, day) => {
        const { api, tab } = await start(mark('m'), mark('old'), mark('later'));
        api.erase('old', new Date(Date.now() - 61 * 24 * 60 * 60_000).toISOString());
        await tab.store.delete('m');
        await sync(tab);
        api.offline = true;
        setOnline(false);
        expect(said(await restoreDay(tab.store, day))).toBe(OFFLINE_REFUSAL);
        expect(shown(tab.store)).toEqual(['later p0']);
        expect(await tab.db.ops.count()).toBe(0);
    });

    it('a failed sync changes nothing it cannot be sure of', async () => {
        const { api, tab } = await erased();
        api.offline = true;
        expect(said(await restoreDay(tab.store, dayOf(mark('m'), mark('unknown'))))).toBe(UNSYNCED_REFUSAL);
        expect(shown(tab.store)).toEqual([]);
        expect(await tab.db.ops.count()).toBe(0);
    });

    it('a stalled sync is given up on in time, and finishing late changes nothing', async () => {
        const { api, tab } = await erased();
        stall(api);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
        const restoring = restoreDay(tab.store, dayOf(mark('m'), mark('unknown')));
        await vi.advanceTimersByTimeAsync(RESTORE_WAIT_MS + 100);
        expect(said(await restoring)).toBe(UNSYNCED_REFUSAL);
        vi.useRealTimers();
        unstall();
        expect(await everywhere(api, tab)).toEqual(all([]));
        // The dialog can try again.
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
    });

    it.each(['the score is closed', 'the account signs out', 'the dialog is closed'])(
        'does nothing once %s during the wait',
        async (event) => {
            const { api, tab } = await erased();
            stall(api);
            const closed = new AbortController();
            const restoring = restoreDay(tab.store, dayOf(mark('m')), closed.signal);
            await new Promise((resolve) => setTimeout(resolve, 20));
            if (event === 'the score is closed') {
                tab.engine.stop();
            } else if (event === 'the account signs out') {
                tab.store.setAuthor(null);
            } else {
                closed.abort();
            }
            unstall();
            const result = await restoring;
            expect(result.kind).toBe(event === 'the score is closed' ? 'refused' : 'cancelled');
            expect(await tab.db.ops.count()).toBe(0);
            expect(onServer(api)).toEqual([]);
        },
    );
});

describe('restoring a day more than once', () => {
    const forgotten = async () => {
        const { api, tab } = await start(mark('m'));
        await tab.store.delete('m');
        await sync(tab);
        api.compact('m');
        return { api, tab };
    };

    it('pressed twice, the second waits its turn', async () => {
        const { api, tab } = await forgotten();
        const first = restoreDay(tab.store, dayOf(mark('m')));
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(
            'The last restore is still finishing. Try again in a moment.',
        );
        expect(said(await first)).toBe(DONE);
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(DONE);
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
        expect(api.rows.size).toBe(1);
    });

    it('in two tabs at once', async () => {
        const { api, tab } = await forgotten();
        const second = await openTab(api, tab.db);
        await second.engine.pullSince();
        await Promise.all([tab, second].map((t) => restoreDay(t.store, dayOf(mark('m')))));
        expect(await everywhere(api, tab)).toEqual(all(['m p0']));
        expect(shown(second.store)).toEqual(['m p0']);
        expect(api.rows.size).toBe(1);
    });

    it('a retry after a lost answer does not undo someone else’s later erase', async () => {
        const { api, tab } = await forgotten();
        api.loseAnswer = true;
        const result = await restoreDay(tab.store, dayOf(mark('m')));
        expect(result).toMatchObject({ kind: 'restored', upload: 'syncing' });
        expect(api.rows.has('m')).toBe(true);
        api.erase('m');
        expect(await everywhere(api, tab)).toEqual(all([]));
    });
});

describe('what a restore says', () => {
    it.each([
        [
            { gone: 0, failed: 2, extra: 0, total: 2 },
            'None of this day’s marks were restored. 2 marks could not be restored. Undo brings back what was there.',
        ],
        [
            { gone: 0, failed: 0, extra: 1, total: 0 },
            '1 mark added since could not be removed. Undo brings back what was there.',
        ],
        [
            { gone: 2, failed: 1, extra: 0, total: 9 },
            '6 of 9 marks restored. 2 marks were erased for good and can’t come back. 1 mark could not be restored. Undo brings back what was there.',
        ],
    ])('%o', (counts, message) => {
        expect(said({ kind: 'restored', upload: 'done', ...counts })).toBe(message);
    });

    it('a change refused after the check is not called restored', async () => {
        const { api, tab } = await start(mark('m'));
        await tab.store.delete('m');
        await sync(tab);
        vi.spyOn(api, 'fetchRole').mockResolvedValue({ role: 'editor', error: null });
        api.role = 'viewer';
        expect(said(await restoreDay(tab.store, dayOf(mark('m'))))).toBe(
            'None of this day’s marks were restored. 1 mark could not be restored. Undo brings back what was there.',
        );
        expect(tab.rejected).toEqual(['m']);
    });
});
