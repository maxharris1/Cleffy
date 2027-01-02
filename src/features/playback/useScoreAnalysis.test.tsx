import { act, render, renderHook, waitFor } from '@testing-library/react';
import { startTransition, useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import type * as ScoreAnalysisService from '@/features/playback/scoreAnalysisService';
import { TransportBar } from '@/features/playback/TransportBar';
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

const processing = (progress: number | null): ScoreAnalysisState => ({ kind: 'processing', progress });

describe('a same-version refresh keeps the page count', () => {
    const version = '2026-01-01T12:00:00.000123Z';
    const newer = '2026-01-01T12:00:00.000124Z';
    const older = '2026-01-01T12:00:00.000122Z';
    const row = (progress: number | null, updated_at = version) => ({
        status: 'processing' as const,
        updated_at,
        error: null,
        progress,
    });

    beforeEach(() => {
        vi.useFakeTimers({ now: Date.parse(version), toFake: ['Date', 'setInterval', 'clearInterval'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    const startFullRead = async () => {
        fake.row = readyRow();
        const releaseFull = hold<Row>('full');
        const view = renderAnalysis();
        await settle();
        expect(reads).toContainEqual({ kind: 'full', id: DOC });
        return { result: view.result, releaseFull };
    };

    const startProcessing = async () => {
        fake.row = row(8);
        const view = renderAnalysis();
        await settle();
        expect(view.result.current.state).toEqual(processing(8));
        return view;
    };

    const transportText = (state: ScoreAnalysisState, pageCount: number | null = 21) => {
        const bar = render(
            <TransportBar
                state={state}
                role="owner"
                pageCount={pageCount}
                onGenerate={vi.fn()}
                getEngine={() => null}
                warning={null}
                onDismissWarning={vi.fn()}
            />,
        );
        const text = bar.getByRole('status').textContent;
        bar.unmount();
        return text;
    };

    describe.each([version, '2026-01-01T12:00:00.000123+00:00', '2026-01-01T14:00:00.000123+02:00'])(
        'full row at %s',
        (timestamp) => {
            describe.each(['ordered', 'batched'])('%s deliveries', (delivery) => {
                it.each([
                    ['broadcast', 'full'],
                    ['status', 'full'],
                    ['full', 'broadcast'],
                    ['full', 'status'],
                ] as const)('keeps 8 / 21 pages after %s then %s', async (first, second) => {
                    const { result, releaseFull } = await startFullRead();
                    const deliver = {
                        full: () => releaseFull(row(null, timestamp)),
                        broadcast: () => result.current.applyBroadcast(broadcast(row(8))),
                        status: async () => {
                            fake.row = row(8);
                            result.current.refresh();
                            await settle();
                        },
                    };
                    if (delivery === 'batched') {
                        await act(async () => {
                            await deliver[first]();
                            await deliver[second]();
                        });
                    } else {
                        await act(deliver[first]);
                        expect(result.current.state).toEqual(processing(first === 'full' ? null : 8));
                        await act(deliver[second]);
                    }
                    expect(transportText(result.current.state)).toBe('Analyzing score… 8 / 21 pages');
                    expect(result.current.state).toEqual(processing(8));
                    act(() => result.current.applyBroadcast(broadcast({ status: 'processing', updated_at: version })));
                    expect(result.current.state).toEqual(processing(8));
                    expect(transportText(result.current.state)).toBe('Analyzing score… 8 / 21 pages');
                });
            });
        },
    );

    it('keeps the count through a null status and omits the total when unknown', async () => {
        const { result } = await startProcessing();
        fake.row = row(null);
        result.current.refresh();
        await settle();
        expect(result.current.state).toEqual(processing(8));
        expect(transportText(result.current.state, null)).toBe('Analyzing score… 8 pages');
    });

    it.each([0, 12])('replaces 8 with an explicit %i at the same version', async (count) => {
        const { result } = await startProcessing();
        act(() => result.current.applyBroadcast(broadcast(row(count))));
        expect(result.current.state).toEqual(processing(count));
        act(() => result.current.applyBroadcast(broadcast(row(null))));
        expect(result.current.state).toEqual(processing(count));
        expect(transportText(result.current.state)).toBe(count ? 'Analyzing score… 12 / 21 pages' : 'Analyzing score…');
    });

    it('starts unknown when the full row is one microsecond newer', async () => {
        const { result, releaseFull } = await startFullRead();
        act(() => result.current.applyBroadcast(broadcast(row(8))));
        await releaseFull(row(null, newer));
        expect(result.current.state).toEqual(processing(null));
        act(() => result.current.applyBroadcast(broadcast(row(8))));
        expect(result.current.state).toEqual(processing(null));
        fake.row = row(8);
        result.current.refresh();
        await settle();
        expect(result.current.state).toEqual(processing(null));
    });

    it('ignores older and foreign broadcasts and an overtaken status read', async () => {
        const releaseStatus = hold<Row>('status');
        const { result } = renderAnalysis();
        act(() => result.current.applyBroadcast(broadcast(row(8))));
        await releaseStatus(row(3, older));
        expect(result.current.state).toEqual(processing(8));
        for (const event of [row(3, older), row(null, older), { ...row(5, newer), document_id: OTHER }, row(null)]) {
            act(() => result.current.applyBroadcast(broadcast(event)));
            expect(result.current.state).toEqual(processing(8));
        }
    });

    it('does not let an older poll clear or replace live progress', async () => {
        const { result } = await startProcessing();
        for (const count of [null, 3]) {
            fake.row = row(count, older);
            result.current.refresh();
            await settle();
            expect(result.current.state).toEqual(processing(8));
        }
    });

    it('isolates the count across documents and on return', async () => {
        const { result, rerender } = await startProcessing();
        fake.row = row(null);
        rerender({ docId: OTHER, enabled: true });
        await settle();
        expect(result.current.state).toEqual(processing(null));

        act(() => result.current.applyBroadcast(broadcast({ ...row(5), document_id: OTHER })));
        expect(result.current.state).toEqual(processing(5));
        rerender({ docId: DOC, enabled: true });
        await settle();
        expect(result.current.state).toEqual(processing(null));
    });

    it('starts with no count on reopening the same document', async () => {
        const view = await startProcessing();
        view.unmount();
        fake.row = row(null);
        const { result } = renderAnalysis();
        await settle();
        expect(result.current.state).toEqual(processing(null));
    });

    it.each(['pending', 'failed', 'ready', 'generate'])('forgets progress after %s', async (transition) => {
        const { result } = await startProcessing();
        if (transition === 'generate') {
            await act(() => result.current.generate());
            expect(result.current.state.kind).toBe('pending');
        } else {
            fake.row = { ...readyRow(), status: transition, updated_at: version };
            result.current.refresh();
            await settle();
            expect(result.current.state.kind).toBe(transition);
        }
        act(() => result.current.applyBroadcast(broadcast(row(null))));
        expect(result.current.state).toEqual(processing(null));
    });

    it('still expires a stale processing row with a known count', async () => {
        const { result } = await startProcessing();
        vi.setSystemTime(Date.parse(version) + 30 * 60_000);
        fake.row = row(null);
        result.current.refresh();
        await settle();
        expect(result.current.state).toEqual({ kind: 'failed', code: 'stale' });
    });

    it('submits once, keeps the count through a late refusal and advances on the next poll', async () => {
        const { result, releaseFull } = await startFullRead();
        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        act(() => result.current.applyBroadcast(broadcast(row(8))));
        await releaseFull(row(null));
        expect(result.current.state).toEqual(processing(8));
        await act(() => result.current.generate());
        expect(calls.invoke).toBe(1);
        await releaseInvoke(refused('backlog_full'));
        expect(result.current.state).toEqual(processing(8));
        fake.row = row(12, newer);
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(result.current.state).toEqual(processing(12));
    });
});

describe('reply ownership', () => {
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

    it('keeps newer progress when a generate() refusal arrives late', async () => {
        const { result } = renderAnalysis();
        await settle();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        act(() => result.current.applyBroadcast(broadcast({ status: 'processing', progress: 0.5 })));

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(processing(0.5));
    });

    it('keeps a newer ready event when a generate() refusal arrives before its score', async () => {
        const { result } = renderAnalysis();
        await settle();
        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        rows = { [DOC]: readyRow() };
        const releaseFull = hold<Row>('full');
        act(() => result.current.applyBroadcast(broadcast({ status: 'ready' })));
        await settle();
        expect(reads).toContainEqual({ kind: 'full', id: DOC });

        await releaseInvoke(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'pending' });
        await releaseFull(readyRow());
        expect(result.current.state.kind).toBe('ready');
    });

    it('keeps newer progress from a status read when a generate() refusal arrives late', async () => {
        const { result } = renderAnalysis();
        await settle();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        rows = { [DOC]: processingRow(4) };
        act(() => result.current.refresh());
        await settle();
        expect(result.current.state).toEqual(processing(4));

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual(processing(4));
    });

    it('still shows a refusal when a status read from before the click returned in between', async () => {
        const releaseStatus = hold<Row>('status');
        const { result } = renderAnalysis();
        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await releaseStatus({ status: 'failed', error: 'internal', progress: null, updated_at: now() });

        await releaseInvoke(refused('too_large'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'too_large' });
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

    it('waits for a slow full read before reading the settled state', async () => {
        rows = { [DOC]: readyRow() };
        slowFullMs = 60;
        const releaseFull = hold<Row>('full');
        const { result } = renderAnalysis();
        await settle();
        await releaseFull(readyRow());
        expect(result.current.state.kind).toBe('ready');
    });

    it.each(['backlog_full', 'service_unreachable'])(
        'keeps a score read after a click made during the cache lookup over a late %s',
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

    it('shows backlog_full when a full read after a click made during the cache lookup finds the same row', async () => {
        const row = readyRow();
        fake.row = row;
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
        await releaseFull(row);
        act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at: String(row?.updated_at) })));
        await settle();
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

        await releaseInvoke(refused('backlog_full'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'backlog_full' });
    });

    it('shows backlog_full when the cache lookup the click was made during finds the same score', async () => {
        const row = readyRow();
        const updatedAt = String(row?.updated_at);
        fake.row = row;
        await getDb().scoreCache.put({
            docId: DOC,
            status: 'ready',
            error: null,
            score: tinyScore,
            engineVersion: 'audiveris-test',
            bpmDefault: 96,
            fetchedAt: updatedAt,
            serverUpdatedAt: updatedAt,
        });
        const releaseCache = hold<void>('cache');
        const { result } = renderAnalysis();
        await settle();
        expect(result.current.state).toEqual({ kind: 'none' });
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
        expect(cacheLookups).toBe(1);

        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await releaseCache();
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

        await releaseInvoke(refused('backlog_full'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'backlog_full' });
    });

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

describe('what counts as newer than a Generate request', () => {
    const backlogFull: ScoreAnalysisState = { kind: 'failed', code: 'backlog_full' };
    const laterThan = (row: Row, ms = 1000) => new Date(Date.parse(String(row?.updated_at)) + ms).toISOString();
    const yesterday = laterThan(readyRow(), -24 * 60 * 60_000);

    beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
    afterEach(() => void vi.useRealTimers());

    const poll = async () => {
        act(() => void vi.advanceTimersByTime(30_000));
        await settle();
    };
    const cacheScore = (over: Partial<CachedScoreAnalysis> = {}) =>
        getDb().scoreCache.put({
            docId: DOC,
            status: 'ready',
            error: null,
            score: tinyScore,
            engineVersion: 'audiveris-test',
            bpmDefault: 96,
            fetchedAt: yesterday,
            ...over,
        });
    const firstNote = tinyScore.notes[0];
    const generateFrom = async (row: Row) => {
        fake.row = row;
        const { result } = renderAnalysis();
        await settle();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        expect(result.current.state).toEqual({ kind: 'pending' });
        return { result, release };
    };

    it('shows backlog_full after a poll re-read the same ready row', async () => {
        const { result, release } = await generateFrom(readyRow());
        await poll();
        expect(result.current.state.kind).toBe('ready');

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it('keeps the ready score when the poll read a later row', async () => {
        const row = readyRow();
        const { result, release } = await generateFrom(row);
        fake.row = { ...row, updated_at: laterThan(row) };
        await poll();

        await release(refused('backlog_full'));
        expect(result.current.state.kind).toBe('ready');
    });

    it('shows backlog_full after a late copy of the broadcast already on screen', async () => {
        const row = readyRow();
        const { result, release } = await generateFrom(row);
        act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at: String(row?.updated_at) })));
        await settle();

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it('shows a refusal after a poll re-read a failure first heard by broadcast', async () => {
        fake.row = processingRow(4);
        const { result } = renderAnalysis();
        await settle();
        const failedAt = laterThan(fake.row);
        act(() =>
            result.current.applyBroadcast(broadcast({ status: 'failed', error: 'internal', updated_at: failedAt })),
        );
        fake.row = { status: 'failed', error: 'internal', progress: null, updated_at: failedAt };
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'service_unreachable' });
    });

    it('shows backlog_full when the click came before the first read, which a poll then repeated', async () => {
        fake.row = readyRow();
        const releaseStatus = hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await releaseStatus(fake.row);
        act(() => result.current.refresh());
        await settle();

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it('shows backlog_full when the score came from the offline cache and the poll read its row', async () => {
        await cacheScore();
        fake.fail = true;
        const { result, release } = await generateFrom(readyRow());
        fake.fail = false;
        await poll();
        expect(result.current.state.kind).toBe('ready');

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it.each(['offline', 'online'])('shows backlog_full when a failed poll repeats the score read %s', async (first) => {
        await cacheScore({ serverUpdatedAt: yesterday });
        fake.fail = first === 'offline';
        const { result, release } = await generateFrom(readyRow());
        fake.fail = true;
        await poll();
        expect(result.current.state.kind).toBe('ready');

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it.each<[string, Partial<CachedScoreAnalysis>]>([
        ['engine and tempo', { engineVersion: 'audiveris+svc-18', bpmDefault: 80 }],
        ['engine', { engineVersion: 'audiveris+svc-18' }],
        ['tempo', { bpmDefault: 80 }],
        ['notes', { score: { ...tinyScore, notes: firstNote ? [firstNote] : [] } }],
    ])('keeps a score with different %s than the offline copy on screen', async (_name, old) => {
        await cacheScore(old);
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        fake.fail = false;
        fake.row = { ...readyRow(), updated_at: laterThan(readyRow(), 10_000) };
        await poll();
        const newer = { kind: 'ready', score: tinyScore, engineVersion: 'audiveris-test', bpmDefault: 96 };
        expect(result.current.state).toMatchObject(newer);

        await release({ data: null, error: { message: 'network error' } });
        expect(result.current.state).toMatchObject(newer);
    });

    it('keeps a changed score that another tab had already cached', async () => {
        await cacheScore({ bpmDefault: 80 });
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        fake.fail = false;
        fake.row = readyRow();
        await cacheScore({ fetchedAt: laterThan(fake.row) });
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });
    });

    it.each<[string, Partial<CachedScoreAnalysis>, Partial<CachedScoreAnalysis>]>([
        ['tempo', { bpmDefault: 80 }, {}],
        [
            'server time and engine',
            { serverUpdatedAt: yesterday, engineVersion: 'audiveris+svc-18' },
            { serverUpdatedAt: now(), engineVersion: 'audiveris+svc-19' },
        ],
        ['server time only', { serverUpdatedAt: yesterday }, { serverUpdatedAt: now() }],
    ])('keeps a cached score with a newer %s that a failed poll put on screen', async (_name, old, newer) => {
        await cacheScore({ bpmDefault: 96, ...old });
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        await cacheScore({ fetchedAt: now(), ...newer });
        await poll();
        const shown = { kind: 'ready', bpmDefault: 96, engineVersion: newer.engineVersion ?? 'audiveris-test' };
        expect(result.current.state).toMatchObject(shown);

        await release({ data: null, error: { message: 'network error' } });
        expect(result.current.state).toMatchObject(shown);
    });

    it('keeps a newer cached score from a failed poll after the old one was read online', async () => {
        const row = { ...readyRow(), bpm_default: 80 };
        const { result, release } = await generateFrom(row);
        fake.fail = true;
        await cacheScore({ fetchedAt: now(), serverUpdatedAt: laterThan(row) });
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });
    });

    it.each<[string, string, string | undefined, Partial<ScoreAnalysisState>]>([
        ['shows backlog_full', 'no server time', undefined, backlogFull],
        ['shows backlog_full', 'an older server time', yesterday, backlogFull],
        [
            'keeps the score',
            'a newer server time',
            laterThan(readyRow(), 60 * 60_000),
            { kind: 'ready', bpmDefault: 96 },
        ],
    ])(
        '%s on a retry when a failure overtook a failed poll that found %s',
        async (_name, _version, serverUpdatedAt, expected) => {
            await cacheScore({ bpmDefault: 80 });
            fake.fail = true;
            const { result, release } = await generateFrom(null);
            const releaseStatus = hold<Promise<Row>>('status');
            await poll();
            await cacheScore({ fetchedAt: now(), serverUpdatedAt });
            await release(refused('service_unreachable'));
            act(() => result.current.applyBroadcast(broadcast({ status: 'failed', error: 'internal' })));

            const releaseRetry = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            await releaseStatus(Promise.reject(new Error('offline')));
            expect(result.current.state.kind).toBe(expected.kind === 'ready' ? 'ready' : 'pending');

            await releaseRetry(refused('backlog_full'));
            expect(result.current.state).toMatchObject(expected);
        },
    );

    it('shows backlog_full when the first row of a visit overtook a failed poll that found a changed score', async () => {
        await cacheScore({ bpmDefault: 80 });
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        const releaseStatus = hold<Promise<Row>>('status');
        await poll();
        await cacheScore({ fetchedAt: now() });
        act(() => result.current.applyBroadcast(broadcast({ status: 'failed', error: 'internal' })));
        await releaseStatus(Promise.reject(new Error('offline')));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'internal' });

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    it.each(['failed', 'successful'])(
        'shows backlog_full when a %s poll finds the same score cached again',
        async (outcome) => {
            await cacheScore();
            fake.fail = true;
            const { result, release } = await generateFrom(readyRow());
            await cacheScore({ fetchedAt: laterThan(readyRow()) });
            fake.fail = outcome === 'failed';
            await poll();
            expect(result.current.state.kind).toBe('ready');

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        },
    );

    it('shows backlog_full when a failed poll only sees a changed practice tempo override', async () => {
        await cacheScore({ bpmOverride: 60 });
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        await cacheScore({ bpmOverride: 72 });
        await poll();
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmOverride: 72 });

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
    });

    describe('a second click after a failed poll put the score on screen', () => {
        const row = readyRow();
        const clickAgain = async () => {
            await cacheScore({ bpmDefault: 80, serverUpdatedAt: yesterday });
            fake.fail = true;
            const { result, release } = await generateFrom(row);
            await cacheScore({ fetchedAt: laterThan(row), serverUpdatedAt: String(row?.updated_at) });
            await poll();
            await release(refused('service_unreachable'));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

            const releaseSecond = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            expect(result.current.state).toEqual({ kind: 'pending' });
            return { result, releaseSecond };
        };

        it.each(['failed', 'successful'])('shows backlog_full when a %s poll repeats that score', async (outcome) => {
            const { result, releaseSecond } = await clickAgain();
            fake.fail = outcome === 'failed';
            await poll();
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

            await releaseSecond(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        });

        it('keeps a later row a poll found after the second click', async () => {
            const { result, releaseSecond } = await clickAgain();
            fake.fail = false;
            fake.row = { ...row, bpm_default: 112, updated_at: laterThan(row) };
            await poll();

            await releaseSecond(refused('backlog_full'));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });
        });
    });

    it.each<[string, boolean, string, 'ready' | 'failed']>([
        ['keeps a score cached after the click', true, 'failed', 'ready'],
        ['keeps a score cached after the click', true, 'successful', 'ready'],
        ['shows a refusal over a score cached before the click', false, 'failed', 'failed'],
        ['shows a refusal over a score cached before the click', false, 'successful', 'failed'],
    ])('%s (%s) when a %s poll is the first read to return', async (_name, isNew, outcome, expected) => {
        const row = readyRow();
        fake.row = { ...row, updated_at: isNew ? row?.updated_at : laterThan(row, -48 * 60 * 60_000) };
        if (!isNew) {
            await cacheScore();
        }
        hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        if (isNew) {
            await cacheScore({ fetchedAt: laterThan(readyRow()) });
        }
        fake.fail = outcome === 'failed';
        await poll();
        expect(result.current.state.kind).toBe('ready');

        await release(refused('service_unreachable'));
        expect(result.current.state.kind).toBe(expected);
    });

    it.each<[string, Partial<CachedScoreAnalysis>, Partial<ScoreAnalysisState>]>([
        ['shows backlog_full over an unchanged full read', {}, backlogFull],
        ['keeps a changed full read', { bpmDefault: 80 }, { kind: 'ready', bpmDefault: 96 }],
    ])('%s when the first poll misses a stale pre-click cache', async (_name, oldCache, expected) => {
        await cacheScore(oldCache);
        fake.row = readyRow();
        hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await poll();
        expect(reads).toContainEqual({ kind: 'full', id: DOC });
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

        await release(refused('backlog_full'));
        expect(result.current.state).toMatchObject(expected);
    });

    it.each(['before the first read', 'after a none read'] as const)(
        'shows backlog_full when a failed poll %s falls back to a pre-click stamped cache',
        async (phase) => {
            await cacheScore({ serverUpdatedAt: yesterday });
            if (phase === 'before the first read') {
                hold<Row>('status');
            }
            const { result } = renderAnalysis();
            if (phase === 'after a none read') {
                await settle();
                expect(result.current.state).toEqual({ kind: 'none' });
            }
            const release = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            fake.fail = true;
            await poll();
            expect(result.current.state.kind).toBe('ready');

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        },
    );

    it('keeps a later ready row even if an unchanged failed refresh runs before the refusal lands', async () => {
        const row = readyRow();
        const { result, release } = await generateFrom(row);
        fake.row = { ...row, bpm_default: 112, updated_at: laterThan(row) };
        await poll();
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });

        fake.fail = true;
        act(() => result.current.refresh());
        await settle();
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });

        await release(refused('backlog_full'));
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });
    });

    it.each<[string, string, number, Partial<ScoreAnalysisState>]>([
        ['keeps a later cached score over', 'backlog_full', 1000, { kind: 'ready', bpmDefault: 112 }],
        ['keeps a later cached score over', 'service_unreachable', 1000, { kind: 'ready', bpmDefault: 112 }],
        ['replaces the same version from the cache with', 'backlog_full', 0, backlogFull],
    ])('%s a late %s when the click came during the status read', async (_name, code, laterMs, expected) => {
        const row = readyRow();
        const releaseStatus = hold<Row>('status');
        const releaseCache = hold<void>('cache');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        await releaseStatus(row);
        expect(cacheLookups).toBe(1);

        const serverUpdatedAt = laterThan(row, laterMs);
        await cacheScore({ bpmDefault: 112, fetchedAt: serverUpdatedAt, serverUpdatedAt });
        await releaseCache();
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 112 });
        expect(reads).toEqual([{ kind: 'status', id: DOC }]);

        await release(refused(code));
        expect(result.current.state).toMatchObject(expected);
    });

    describe('when the score row is later than the status read before it', () => {
        const statusRow = readyRow();
        const scoreRow: Row = { ...statusRow, updated_at: laterThan(statusRow) };
        const repeats: [string, () => Promise<void>][] = [
            [
                'failed poll',
                async () => {
                    fake.fail = true;
                    await poll();
                },
            ],
            ['poll', poll],
        ];
        const openHoldingScore = async () => {
            fake.row = statusRow;
            const releaseFull = hold<Row>('full');
            const { result } = renderAnalysis();
            await settle();
            fake.row = scoreRow;
            return { result, releaseFull };
        };
        const clickGenerate = (result: Rendered['result']) => {
            const release = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            expect(result.current.state).toEqual({ kind: 'pending' });
            return release;
        };

        it.each(repeats)('shows backlog_full when a %s repeats the score on screen', async (_name, repeat) => {
            const { result, releaseFull } = await openHoldingScore();
            await releaseFull(scoreRow);
            expect(result.current.state.kind).toBe('ready');
            const release = clickGenerate(result);
            await repeat();
            expect(result.current.state.kind).toBe('ready');

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        });

        it('shows backlog_full when a late broadcast repeats the score on screen', async () => {
            const { result, releaseFull } = await openHoldingScore();
            await releaseFull(scoreRow);
            const release = clickGenerate(result);
            const updated_at = String(scoreRow?.updated_at);
            act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at })));
            await settle();

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        });

        it.each(repeats)(
            'shows backlog_full when a %s repeats a score opened from the cache',
            async (_name, repeat) => {
                await cacheScore({ fetchedAt: laterThan(scoreRow), serverUpdatedAt: String(scoreRow?.updated_at) });
                fake.row = statusRow;
                const { result } = renderAnalysis();
                await settle();
                expect(reads).toEqual([{ kind: 'status', id: DOC }]);
                fake.row = scoreRow;
                const release = clickGenerate(result);
                await repeat();

                await release(refused('backlog_full'));
                expect(result.current.state).toEqual(backlogFull);
            },
        );

        it('shows backlog_full when a poll repeats a failure the full read had found', async () => {
            const { result, releaseFull } = await openHoldingScore();
            const failedRow: Row = { ...scoreRow, status: 'failed', error: 'internal', score: null };
            await releaseFull(failedRow);
            expect(result.current.state).toEqual({ kind: 'failed', code: 'internal' });
            const release = clickGenerate(result);
            fake.row = failedRow;
            await poll();

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        });

        it('shows backlog_full when the score was requested before the click and then repeated', async () => {
            const { result, releaseFull } = await openHoldingScore();
            const release = clickGenerate(result);
            await releaseFull(scoreRow);
            fake.fail = true;
            act(() => result.current.refresh());
            await settle();
            expect(result.current.state.kind).toBe('ready');

            await release(refused('backlog_full'));
            expect(result.current.state).toEqual(backlogFull);
        });

        it.each<[string, Partial<CachedScoreAnalysis>]>([
            ['tempo', { bpmDefault: 80 }],
            ['server time only', {}],
        ])('keeps a score with a newer %s that a failed poll put on screen', async (_name, newer) => {
            const { result, releaseFull } = await openHoldingScore();
            await releaseFull(scoreRow);
            const release = clickGenerate(result);
            await cacheScore({ fetchedAt: now(), serverUpdatedAt: laterThan(scoreRow, 1), ...newer });
            fake.fail = true;
            await poll();

            await release(refused('backlog_full'));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96, ...newer });
        });

        it('keeps a later score that a poll after the click found behind an unchanged status', async () => {
            const { result, release } = await generateFrom(statusRow);
            await getDb().scoreCache.clear();
            const releaseFull = hold<Row>('full');
            await poll();
            await releaseFull({ ...scoreRow, bpm_default: 80 });

            await release(refused('backlog_full'));
            expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 80 });
        });

        it('keeps a later score requested after the click, even when its broadcast follows', async () => {
            const releaseStatus = hold<Row>('status');
            const { result } = renderAnalysis();
            const release = clickGenerate(result);
            fake.row = scoreRow;
            await releaseStatus(statusRow);
            const updated_at = String(scoreRow?.updated_at);
            act(() => result.current.applyBroadcast(broadcast({ status: 'ready', updated_at })));
            await settle();

            await release(refused('backlog_full'));
            expect(result.current.state.kind).toBe('ready');
        });
    });

    it('keeps the first score of a visit when a poll found it before the first read returned', async () => {
        hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        fake.row = readyRow();
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state.kind).toBe('ready');
    });

    it.each<[string, (row: Row) => Row]>([
        ['the same row', (row) => row],
        ['an older row', (row) => ({ ...row, updated_at: laterThan(row, -1000) })],
        ['no row', () => null],
    ])('keeps the first score a poll found when the first read then returns %s', async (_name, firstRead) => {
        const row = readyRow();
        const releaseStatus = hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        fake.row = row;
        await poll();
        await releaseStatus(firstRead(row));
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });

        await release(refused('backlog_full'));
        expect(result.current.state).toMatchObject({ kind: 'ready', bpmDefault: 96 });
    });

    it.each<[string, number, ScoreAnalysisState]>([
        ['keeps a failure newer than', 1000, { kind: 'failed', code: 'internal' }],
        ['shows backlog_full over a failure no newer than', 0, backlogFull],
    ])('%s the offline copy on screen', async (_name, ms, expected) => {
        const row = readyRow();
        await cacheScore({ serverUpdatedAt: String(row?.updated_at) });
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        fake.fail = false;
        fake.row = { status: 'failed', error: 'internal', progress: null, updated_at: laterThan(row, ms) };
        await poll();

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(expected);
    });

    it('keeps progress a poll found, and keeps polling, when the first read has not returned', async () => {
        hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        fake.row = processingRow(4);
        await poll();
        expect(result.current.state).toEqual({ kind: 'processing', progress: 4 });

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'processing', progress: 4 });
        fake.row = { ...processingRow(5), updated_at: laterThan(fake.row) };
        await poll();
        expect(result.current.state).toEqual({ kind: 'processing', progress: 5 });
    });

    it('keeps progress a poll found, and keeps polling, after the score was opened from the offline cache', async () => {
        await cacheScore();
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        fake.fail = false;
        fake.row = processingRow(4);
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'processing', progress: 4 });
        fake.row = { ...processingRow(5), updated_at: laterThan(fake.row) };
        await poll();
        expect(result.current.state).toEqual({ kind: 'processing', progress: 5 });
    });

    it.each(['poll', 'broadcast'])(
        'keeps progress, and keeps polling, when a %s after the click repeats a row from a read sent before it',
        async (source) => {
            const row = processingRow(4);
            fake.row = row;
            const releaseStatus = hold<Row>('status');
            const { result } = renderAnalysis();
            const release = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            await releaseStatus(row);
            if (source === 'poll') {
                await poll();
            } else {
                const updated_at = String(row?.updated_at);
                act(() => result.current.applyBroadcast(broadcast({ status: 'processing', progress: 4, updated_at })));
            }

            await release(refused('service_unreachable'));
            expect(result.current.state).toEqual({ kind: 'processing', progress: 4 });
            fake.row = { ...processingRow(5), updated_at: laterThan(fake.row) };
            await poll();
            expect(result.current.state).toEqual({ kind: 'processing', progress: 5 });
        },
    );

    it('shows a refusal when a poll after a Retry repeats the stale job already on screen', async () => {
        const row = processingRow(4);
        const { result, release } = await generateFrom({ ...row, updated_at: laterThan(row, -30 * 60_000) });
        await poll();
        expect(result.current.state).toEqual({ kind: 'failed', code: 'stale' });

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'service_unreachable' });
    });

    it.each(['pending', 'processing'])(
        'shows a refusal when the first row a poll found is a stale %s job',
        async (status) => {
            hold<Row>('status');
            const { result } = renderAnalysis();
            const release = hold<FakeState['invoke']>('invoke');
            act(() => void result.current.generate());
            const row = processingRow(4);
            fake.row = { ...row, status, updated_at: laterThan(row, -30 * 60_000) };
            await poll();
            expect(result.current.state).toEqual({ kind: 'failed', code: 'stale' });

            await release(refused('service_unreachable'));
            expect(result.current.state).toEqual({ kind: 'failed', code: 'service_unreachable' });
        },
    );

    it.each<[string, string, string, ScoreAnalysisState]>([
        ['keeps a failure', '.123101', '.123999', { kind: 'failed', code: 'internal' }],
        ['keeps a failure', '', '.000001', { kind: 'failed', code: 'internal' }],
        ['shows a refusal over a failure', '.123999', '.123101', backlogFull],
        ['shows a refusal over a failure', '.1231', '.123100', backlogFull],
    ])('%s when the row goes from "%s" to "%s" within one second', async (_name, before, after, expected) => {
        const second = now().slice(0, 19);
        const failedRow = { status: 'failed', error: 'stale', progress: null, updated_at: `${second}${before}+00:00` };
        const { result, release } = await generateFrom(failedRow);
        const updated_at = `${second}${after}+00:00`;
        act(() => result.current.applyBroadcast(broadcast({ status: 'failed', error: 'internal', updated_at })));

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(expected);
    });

    it.each<[string, string, string, Partial<ScoreAnalysisState>]>([
        ['keeps a score', 'poll', '.123457', { kind: 'ready', bpmDefault: 112 }],
        ['keeps a score', 'failed poll', '.123457', { kind: 'ready', bpmDefault: 112 }],
        ['shows backlog_full over a score', 'poll', '.123456', backlogFull],
        ['shows backlog_full over a score', 'failed poll', '.123456', backlogFull],
    ])('%s a %s finds stamped "%s" after ".123456" in the same second', async (_name, source, after, expected) => {
        const second = new Date(Date.now() - 1000).toISOString().slice(0, 19);
        const row = { ...readyRow(), updated_at: `${second}.123456+00:00` };
        const { result, release } = await generateFrom(row);
        const updated_at = `${second}${after}+00:00`;
        if (source === 'poll') {
            fake.row = { ...row, bpm_default: 112, updated_at };
        } else {
            await cacheScore({ bpmDefault: 112, serverUpdatedAt: updated_at });
            fake.fail = true;
        }
        await poll();
        expect(result.current.state.kind).toBe('ready');

        await release(refused('backlog_full'));
        expect(result.current.state).toMatchObject(expected);
    });
});

describe('a reply landing between the commit and its passive effects', () => {
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    afterEach(() => {
        actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    });

    it.each<[string, { docId: string; enabled: boolean }, ScoreAnalysisState]>([
        ['disabling', { docId: DOC, enabled: false }, { kind: 'unavailable' }],
        ['switching document', { docId: OTHER, enabled: true }, { kind: 'none' }],
    ])('is dropped after %s', async (_name, target, expected) => {
        let releaseOld: (row: Row) => void = () => undefined;
        holds.push({ kind: 'status', reply: new Promise<Row>((done) => (releaseOld = done)) });
        let shown: ScoreAnalysisState | null = null;
        let passiveEffectsRan = false;
        let change: (next: typeof target) => void = () => undefined;

        const Probe = () => {
            const [props, setProps] = useState({ docId: DOC, enabled: true });
            const { state } = useScoreAnalysis(props.docId, props.enabled);
            useLayoutEffect(() => {
                shown = state;
                change = setProps;
            }, [state]);
            useLayoutEffect(() => {
                if (props !== target) {
                    return;
                }
                releaseOld({ status: 'failed', error: 'old reply', progress: null, updated_at: now() });
                // Outlast React's 5 ms slice, so it yields before running passive effects.
                const until = performance.now() + 20;
                while (performance.now() < until);
            }, [props]);
            useEffect(() => {
                passiveEffectsRan = props === target;
            }, [props]);
            return null;
        };
        render(<Probe />);
        const neverSettles = new Promise<Row>(() => undefined);
        holds.push({ kind: 'status', reply: neverSettles });

        // act() would flush passive effects together with the commit.
        actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
        startTransition(() => change(target));
        await waitFor(() => expect(passiveEffectsRan).toBe(true));
        await nextTask();
        expect(shown).toEqual(expected);
    });
});
