import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import type * as ScoreAnalysisService from '@/features/playback/scoreAnalysisService';
import { usePlayback } from '@/features/playback/usePlayback';
import { useScoreAnalysis, type ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { useViewerStore } from '@/state/store';
import { getDb } from '@/sync/db';
import type { CachedScoreAnalysis } from '@/sync/db';
import type { ScoreAnalysisBroadcast } from '@/sync/wire';

interface FakeState {
    row: Record<string, unknown> | null;
    fail: boolean;
    invoke: { data: unknown; error: null | { message: string; context?: Response } };
}

const fake: FakeState = { row: null, fail: false, invoke: { data: { ok: true }, error: null } };
/** Every request the hook makes, so a disabled hook can be proven silent. */
const calls = { from: 0, invoke: 0 };

type ReadKind = 'status' | 'full';
type HeldCall = ReadKind | 'cache' | 'invoke';
type Row = FakeState['row'];

let rows: Record<string, Row> = {};
let reads: { kind: ReadKind; id: string }[] = [];
let cacheLookups = 0;
let holds: { kind: HeldCall; reply: Promise<unknown> }[] = [];
/** Service calls still running, not counting those parked on a held reply. */
let running = 0;
/** Extra time a full read takes after its reply, standing in for a slow cache write. */
let slowFullMs = 0;

const nextTask = () => new Promise((done) => setTimeout(done));

const settle = () =>
    act(async () => {
        do {
            await nextTask();
        } while (running > 0);
    });

const hold = <T,>(kind: HeldCall) => {
    let resolve: (value: T) => void = () => undefined;
    const reply = new Promise<T>((done) => {
        resolve = done;
    });
    holds.push({ kind, reply });
    return async (value: T) => {
        resolve(value);
        await settle();
    };
};

const takeHold = (kind: HeldCall): Promise<unknown> | null => {
    const at = holds.findIndex((held) => held.kind === kind);
    const reply = at < 0 ? undefined : holds.splice(at, 1)[0]?.reply;
    if (!reply) {
        return null;
    }
    running--;
    return reply.finally(() => running++);
};

vi.mock('@/features/playback/scoreAnalysisService', async (importOriginal) => {
    const actual = await importOriginal<typeof ScoreAnalysisService>();
    const tracked =
        <T,>(call: (docId: string) => Promise<T>) =>
        (docId: string) => {
            running++;
            return call(docId).finally(() => running--);
        };
    return {
        ...actual,
        fetchScoreAnalysisStatus: tracked(actual.fetchScoreAnalysisStatus),
        fetchScoreAnalysisFull: tracked(async (docId) => {
            const full = await actual.fetchScoreAnalysisFull(docId);
            await new Promise((done) => setTimeout(done, slowFullMs));
            return full;
        }),
        loadCachedScoreAnalysis: tracked(async (docId) => {
            cacheLookups++;
            await takeHold('cache');
            return actual.loadCachedScoreAnalysis(docId);
        }),
        requestScoreAnalysis: tracked(actual.requestScoreAnalysis),
    };
});

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    getSupabase: () => ({
        from: () => {
            calls.from++;
            return {
                select: (columns: string) => ({
                    eq: (_column: string, id: string) => ({
                        maybeSingle: async () => {
                            const kind = columns === '*' ? 'full' : 'status';
                            reads.push({ kind, id });
                            const held = takeHold(kind);
                            if (held) {
                                return { data: await held, error: null };
                            }
                            if (fake.fail) {
                                return { data: null, error: { message: 'offline' } };
                            }
                            return { data: id in rows ? rows[id] : fake.row, error: null };
                        },
                    }),
                }),
            };
        },
        functions: {
            invoke: async () => {
                calls.invoke++;
                return (await takeHold('invoke')) ?? fake.invoke;
            },
        },
    }),
}));

const DOC = 'doc-hook-test';
const OTHER = 'doc-hook-other';
const now = () => new Date().toISOString();

const readyRow = (): Row => ({
    document_id: DOC,
    status: 'ready',
    error: null,
    progress: null,
    engine_version: 'audiveris-test',
    bpm_default: 96,
    score: JSON.parse(JSON.stringify(tinyScore)) as unknown,
    created_by: null,
    created_at: now(),
    updated_at: now(),
});
const processingRow = (progress: number): Row => ({ status: 'processing', error: null, progress, updated_at: now() });

const refused = (code: string): FakeState['invoke'] => ({
    data: null,
    error: { message: '400', context: new Response(JSON.stringify({ ok: false, code }), { status: 400 }) },
});

const broadcast = (fields: Partial<ScoreAnalysisBroadcast>) =>
    ({ document_id: DOC, updated_at: now(), ...fields }) as ScoreAnalysisBroadcast;

const renderAnalysis = () =>
    renderHook(({ docId, enabled }) => useScoreAnalysis(docId, enabled), {
        initialProps: { docId: DOC, enabled: true },
    });
type Rendered = ReturnType<typeof renderAnalysis>;

const switchAwayAndBack = async ({ result, rerender }: Rendered, expected: ScoreAnalysisState) => {
    rerender({ docId: OTHER, enabled: true });
    await waitFor(() => expect(reads.filter((read) => read.id === OTHER)).toHaveLength(1));
    rerender({ docId: DOC, enabled: true });
    await waitFor(() => expect(reads.filter((read) => read.id === DOC && read.kind === 'status')).toHaveLength(2));
    await settle();
    expect(result.current.state).toEqual(expected);
};

beforeEach(async () => {
    fake.row = null;
    fake.fail = false;
    fake.invoke = { data: { ok: true }, error: null };
    calls.from = 0;
    calls.invoke = 0;
    rows = {};
    reads = [];
    holds = [];
    running = 0;
    slowFullMs = 0;
    cacheLookups = 0;
    await getDb().scoreCache.clear();
});

describe('useScoreAnalysis', () => {
    it('is unavailable when disabled (local docs)', () => {
        const { result } = renderHook(() => useScoreAnalysis(DOC, false));
        expect(result.current.state).toEqual({ kind: 'unavailable' });
    });

    it('stays silent when disabled: no status read, no OMR request, broadcasts ignored', async () => {
        // The play-along release flag passes enabled=false for cloud scores too,
        // so this is what keeps a switched-off feature from costing a request.
        const { result } = renderHook(() => useScoreAnalysis(DOC, false));
        await act(async () => {
            await result.current.generate();
            result.current.applyBroadcast({ document_id: DOC, status: 'ready' } as ScoreAnalysisBroadcast);
            result.current.applyBroadcast({
                document_id: DOC,
                status: 'processing',
                progress: 0.5,
            } as ScoreAnalysisBroadcast);
            result.current.refresh();
        });
        expect(result.current.state).toEqual({ kind: 'unavailable' });
        expect(calls).toEqual({ from: 0, invoke: 0 });
    });

    it('reports none when no analysis row exists', async () => {
        const { result } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state.kind).toBe('none'));
    });

    it('delivers validated ScoreData when the row is ready', async () => {
        fake.row = {
            document_id: DOC,
            status: 'ready',
            error: null,
            progress: null,
            engine_version: 'audiveris-test',
            bpm_default: 96,
            score: JSON.parse(JSON.stringify(tinyScore)) as unknown,
            created_by: null,
            created_at: now(),
            updated_at: now(),
        };
        const { result } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state.kind).toBe('ready'));
        const state = result.current.state;
        if (state.kind !== 'ready') {
            throw new Error('expected ready');
        }
        expect(state.score.measures).toHaveLength(9);
        expect(state.bpmDefault).toBe(96);
    });

    it('surfaces processing progress and stale jobs', async () => {
        fake.row = { status: 'processing', error: null, progress: 4, updated_at: now() };
        const { result, unmount } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state).toEqual({ kind: 'processing', progress: 4 }));
        unmount();

        fake.row = {
            status: 'processing',
            error: null,
            progress: 4,
            updated_at: new Date(Date.now() - 30 * 60_000).toISOString(),
        };
        const second = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(second.result.current.state).toEqual({ kind: 'failed', code: 'stale' }));
    });

    it('falls back to the Dexie cache when the network is down', async () => {
        await getDb().scoreCache.put({
            docId: DOC,
            status: 'ready',
            error: null,
            score: tinyScore,
            engineVersion: 'audiveris-test',
            bpmDefault: 90,
            bpmOverride: 60,
            fetchedAt: now(),
        });
        fake.fail = true;
        const { result } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state.kind).toBe('ready'));
        const state = result.current.state;
        if (state.kind !== 'ready') {
            throw new Error('expected ready');
        }
        expect(state.bpmOverride).toBe(60);
    });

    it.each([
        ['offline', true],
        ['online with a fresh cache', false],
    ])('marks 100 as the app default for a cached row with no bpmDefault field, %s', async (_name, offline) => {
        const row: Omit<CachedScoreAnalysis, 'bpmDefault'> = {
            docId: DOC,
            status: 'ready',
            error: null,
            score: { ...tinyScore, defaultBpm: null, tempos: [{ tick: 480, bpm: 80, src: 'metronome' }] },
            engineVersion: 'audiveris-test',
            fetchedAt: now(),
        };
        await getDb().scoreCache.put(row as CachedScoreAnalysis);
        fake.row = { status: 'ready', error: null, progress: null, updated_at: '2026-01-01T00:00:00.000Z' };
        fake.fail = offline;
        const { result } = renderHook(() => {
            const { state } = useScoreAnalysis(DOC, true);
            usePlayback(DOC, state);
            return state;
        });
        await waitFor(() => expect(result.current.kind).toBe('ready'));
        expect(useViewerStore.getState()).toMatchObject({ bpm: 100, bpmCue: 'default' });
    });

    it('generate() goes pending, and failure codes surface', async () => {
        fake.invoke = {
            data: null,
            error: {
                message: '400',
                context: new Response(JSON.stringify({ ok: false, code: 'too_large' }), { status: 400 }),
            },
        };
        const { result } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state.kind).toBe('none'));
        await result.current.generate();
        await waitFor(() => expect(result.current.state).toEqual({ kind: 'failed', code: 'too_large' }));
    });

    it('rehydrates backlog_full from a persisted failed analysis row', async () => {
        fake.row = {
            status: 'failed',
            error: 'backlog_full',
            progress: null,
            updated_at: now(),
        };
        const { result } = renderHook(() => useScoreAnalysis(DOC, true));
        await waitFor(() => expect(result.current.state).toEqual({ kind: 'failed', code: 'backlog_full' }));
    });
});

describe('reply ownership', () => {
    const processing = (progress: number): ScoreAnalysisState => ({ kind: 'processing', progress });

    it('drops a status reply from before the document was switched away and back', async () => {
        const releaseStatus = hold<Row>('status');
        const view = renderAnalysis();
        rows = { [DOC]: processingRow(4), [OTHER]: null };
        await switchAwayAndBack(view, processing(4));

        await releaseStatus({ status: 'failed', error: 'internal', progress: null, updated_at: now() });
        expect(view.result.current.state).toEqual(processing(4));
    });

    it('drops a full payload from before the document was switched away and back', async () => {
        rows = { [DOC]: readyRow(), [OTHER]: null };
        const releaseFull = hold<Row>('full');
        const view = renderAnalysis();
        await settle();
        expect(reads).toContainEqual({ kind: 'full', id: DOC });
        rows = { [DOC]: processingRow(4), [OTHER]: null };
        await switchAwayAndBack(view, processing(4));

        await releaseFull(readyRow());
        expect(view.result.current.state).toEqual(processing(4));
    });

    it('drops a ready status after disabling, without fetching the score', async () => {
        const releaseStatus = hold<Row>('status');
        const { result, rerender } = renderAnalysis();
        rerender({ docId: DOC, enabled: false });

        fake.row = readyRow();
        await releaseStatus(readyRow());
        expect(result.current.state).toEqual({ kind: 'unavailable' });
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
    });

    it('drops a ready status after unmounting, without fetching the score', async () => {
        const releaseStatus = hold<Row>('status');
        const { unmount } = renderAnalysis();
        unmount();

        fake.row = readyRow();
        await releaseStatus(readyRow());
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
    });

    it.each([
        ['disabling', ({ rerender }: Rendered) => rerender({ docId: DOC, enabled: false })],
        ['unmounting', ({ unmount }: Rendered) => unmount()],
    ])('starts no score read after %s during the cache lookup', async (_name, leave) => {
        fake.row = readyRow();
        const releaseCache = hold<void>('cache');
        const view = renderAnalysis();
        await settle();
        expect(cacheLookups).toBe(1);
        leave(view);

        await releaseCache();
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
    });

    it('reads no offline cache after unmounting while a failing status read is out', async () => {
        const releaseStatus = hold<Promise<Row>>('status');
        const { unmount } = renderAnalysis();
        unmount();

        await releaseStatus(Promise.reject(new Error('offline')));
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
        expect(cacheLookups).toBe(0);
    });

    it('drops a generate() reply from a previous visit and lets the new visit submit', async () => {
        const view = renderAnalysis();
        await settle();
        const releaseFirst = hold<FakeState['invoke']>('invoke');
        act(() => void view.result.current.generate());
        expect(view.result.current.state).toEqual({ kind: 'pending' });
        await switchAwayAndBack(view, { kind: 'none' });

        const releaseSecond = hold<FakeState['invoke']>('invoke');
        act(() => void view.result.current.generate());
        expect(calls.invoke).toBe(2);

        await releaseFirst(refused('too_large'));
        expect(view.result.current.state).toEqual({ kind: 'pending' });
        act(() => void view.result.current.generate());
        expect(calls.invoke).toBe(2);

        await releaseSecond(refused('page_count_unknown'));
        expect(view.result.current.state).toEqual({ kind: 'failed', code: 'page_count_unknown' });
    });

    it('submits once while a generate() is in flight, then allows a retry', async () => {
        const { result } = renderAnalysis();
        await settle();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => {
            void result.current.generate();
            void result.current.generate();
        });
        expect(calls.invoke).toBe(1);

        await release(refused('too_large'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'too_large' });
        await act(() => result.current.generate());
        expect(calls.invoke).toBe(2);
        expect(result.current.state).toEqual({ kind: 'pending' });
    });

    it.each<[string, ScoreAnalysisState]>([
        ['already_running', { kind: 'pending' }],
        ['backlog_full', { kind: 'failed', code: 'backlog_full' }],
    ])('maps an uncontested %s refusal as before', async (code, expected) => {
        const { result } = renderAnalysis();
        await settle();
        fake.invoke = refused(code);
        await act(() => result.current.generate());
        expect(result.current.state).toEqual(expected);
    });

    it.each(['backlog_full', 'service_unreachable'])(
        'keeps a score stamped after the click over a late %s refusal',
        async (code) => {
            fake.row = readyRow();
            const releaseCache = hold<void>('cache');
            const releaseFull = hold<Row>('full');
            const { result } = renderAnalysis();
            await settle();
            expect(result.current.state).toEqual({ kind: 'none' });
            expect(reads).toEqual([{ kind: 'status', id: DOC }]);
            expect(cacheLookups).toBe(1);

            const releaseInvoke = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            await releaseCache();
            expect(reads).toContainEqual({ kind: 'full', id: DOC });

            const updated_at = new Date(Date.now() + 1000).toISOString();
            fake.row = { ...readyRow(), bpm_default: 112, updated_at };
            await releaseFull(fake.row);
            act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at })));
            await settle();
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });

            await releaseInvoke(refused(code));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });
        },
    );

    const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    const failedRow = (error: string, updated_at = now()): Row => ({
        ...readyRow(),
        status: 'failed',
        score: null,
        error,
        updated_at,
    });

    describe('the first row of a visit', () => {
        it.each(['failed', 'ready'] as const)(
            'takes a delayed %s broadcast as the baseline, so a refusal still shows',
            async (status) => {
                const releaseStatus = hold<Row>('status');
                const releaseInvoke = hold<FakeState['invoke']>('invoke');
                const { result } = renderAnalysis();
                const updated_at = at(-2000);
                fake.row = status === 'failed' ? failedRow('internal', updated_at) : { ...readyRow(), updated_at };
                act(() => void result.current.generate());
                act(() => result.current.applyBroadcast(broadcast({ status, error: 'internal', updated_at })));
                await settle();
                await releaseStatus(fake.row);
                expect(result.current.state.kind).toBe(status);

                await releaseInvoke(refused('backlog_full'));
                expect(result.current.state).toEqual({ kind: 'failed', code: 'backlog_full' });
            },
        );

        it('lets live progress, or a finished row after the baseline, outrank a refusal', async () => {
            const releaseStatus = hold<Row>('status');
            const { result } = renderAnalysis();
            const releaseFirst = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            act(() => result.current.applyBroadcast(broadcast({ status: 'processing', progress: 3 })));
            await releaseFirst(refused('backlog_full'));
            expect(result.current.state).toEqual(processing(3));

            const releaseSecond = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            act(() =>
                result.current.applyBroadcast(
                    broadcast({ status: 'failed', error: 'omr_crash', updated_at: at(1000) }),
                ),
            );
            await releaseSecond(refused('backlog_full'));
            expect(result.current.state).toEqual({ kind: 'failed', code: 'omr_crash' });
            await releaseStatus(null);
        });
    });

    it.each<[string, Row, ScoreAnalysisState]>([
        ['service_unreachable', failedRow('service_unreachable'), { kind: 'failed', code: 'service_unreachable' }],
        ['queue_full', failedRow('queue_full'), { kind: 'failed', code: 'queue_full' }],
        ['page_count_unknown', failedRow('page_count_unknown'), { kind: 'failed', code: 'page_count_unknown' }],
        ['already_running', { ...readyRow(), status: 'pending', score: null }, { kind: 'pending' }],
    ])('shows what a later full row says when it outranks a %s refusal', async (code, row, expected) => {
        fake.row = readyRow();
        const releaseCache = hold<void>('cache');
        const releaseFull = hold<Row>('full');
        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        const { result } = renderAnalysis();
        await settle();
        act(() => void result.current.generate());
        await releaseCache();

        await releaseFull({ ...row, updated_at: at(1000) });
        expect(result.current.state).toEqual(expected);
        await releaseInvoke(refused(code));
        expect(result.current.state).toEqual(expected);
    });

    describe('a read overtaken by a newer event', () => {
        const unreachable: ScoreAnalysisState = { kind: 'failed', code: 'service_unreachable' };
        const failLater = ({ result }: Rendered) =>
            act(() =>
                result.current.applyBroadcast(
                    broadcast({ status: 'failed', error: 'service_unreachable', updated_at: at(1000) }),
                ),
            );

        it.each<[string, HeldCall, () => unknown]>([
            ['full row', 'full', readyRow],
            ['cached row', 'cache', () => undefined],
            ['ready status', 'status', readyRow],
            ['missing row', 'status', () => null],
            ['failed status read', 'status', () => Promise.reject(new Error('offline'))],
        ])('keeps the newer failure over an older %s', async (_name, kind, reply) => {
            fake.row = readyRow();
            if (kind === 'cache') {
                await getDb().scoreCache.put({
                    docId: DOC,
                    status: 'ready',
                    error: null,
                    score: tinyScore,
                    engineVersion: 'audiveris-test',
                    bpmDefault: 90,
                    fetchedAt: now(),
                });
            }
            const release = hold<unknown>(kind);
            const releaseInvoke = hold<FakeState['invoke']>('invoke');
            const view = renderAnalysis();
            await settle();
            act(() => void view.result.current.generate());
            failLater(view);

            await release(reply());
            expect(view.result.current.state).toEqual(unreachable);
            await releaseInvoke(refused('service_unreachable'));
            expect(view.result.current.state).toEqual(unreachable);
        });

        it('shows the newer score when the older one reaches the cache first', async () => {
            fake.row = readyRow();
            const releaseFull = hold<Row>('full');
            const { result } = renderAnalysis();
            await settle();
            const releaseInvoke = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());

            const old = fake.row;
            await new Promise((done) => setTimeout(done, 5));
            fake.row = { ...readyRow(), bpm_default: 112 };
            const updated_at = fake.row?.updated_at as string;
            const releaseCache = hold<void>('cache');
            act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at })));
            await settle();
            await releaseFull(old);
            await releaseCache();
            await releaseInvoke(refused('backlog_full'));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });
        });

        it('ignores an older broadcast that arrives late', async () => {
            const view = renderAnalysis();
            await settle();
            const releaseInvoke = hold<FakeState['invoke']>('invoke');
            act(() => void view.result.current.generate());
            failLater(view);
            act(() => view.result.current.applyBroadcast(broadcast({ status: 'pending' })));
            await releaseInvoke(refused('service_unreachable'));
            expect(view.result.current.state).toEqual(unreachable);
        });

        it('still believes a read that started after the event', async () => {
            const view = renderAnalysis();
            await settle();
            failLater(view);
            act(() => view.result.current.refresh());
            await settle();
            expect(view.result.current.state).toEqual({ kind: 'none' });
        });
    });
});
