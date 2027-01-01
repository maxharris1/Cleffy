import { act, render, renderHook, waitFor } from '@testing-library/react';
import { startTransition, useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

type HeldCall = 'status' | 'full' | 'invoke';
type Row = FakeState['row'];

let rows: Record<string, Row> = {};
let reads: { kind: HeldCall; id: string }[] = [];
let holds: { kind: HeldCall; reply: Promise<unknown> }[] = [];
/** Service calls still running, not counting those parked on a held reply. */
let running = 0;
/** Extra time a full read takes after its reply, standing in for a slow cache write. */
let slowFullMs = 0;

const nextTask = () => new Promise((done) => setTimeout(done));

/** Wait until every service call that is not held has finished and been applied. */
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
        loadCachedScoreAnalysis: tracked(actual.loadCachedScoreAnalysis),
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
});

describe('what counts as newer than a Generate request', () => {
    const backlogFull: ScoreAnalysisState = { kind: 'failed', code: 'backlog_full' };
    const laterThan = (row: Row, ms = 1000) => new Date(Date.parse(String(row?.updated_at)) + ms).toISOString();

    beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
    afterEach(() => void vi.useRealTimers());

    const poll = async () => {
        act(() => void vi.advanceTimersByTime(30_000));
        await settle();
    };
    /** Yesterday's copy of what `readyRow()` holds, unless told otherwise. */
    const cacheScore = (over: Partial<CachedScoreAnalysis> = {}) =>
        getDb().scoreCache.put({
            docId: DOC,
            status: 'ready',
            error: null,
            score: tinyScore,
            engineVersion: 'audiveris-test',
            bpmDefault: 96,
            fetchedAt: laterThan(readyRow(), -24 * 60 * 60_000),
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

    it.each<[string, Partial<CachedScoreAnalysis>]>([
        ['engine and tempo', { engineVersion: 'audiveris+svc-18', bpmDefault: 80 }],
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

    const yesterday = laterThan(readyRow(), -24 * 60 * 60_000);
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
        /** Opens on `statusRow`, with the full read held until the returned release. */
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
            // Drop the first copy, so the poll reads the full row again.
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

    it('shows backlog_full on a second click when a poll re-reads the score a failed poll had shown', async () => {
        const row = readyRow();
        await cacheScore({ bpmDefault: 80, serverUpdatedAt: yesterday });
        fake.fail = true;
        const { result, release } = await generateFrom(row);
        await cacheScore({ fetchedAt: laterThan(row), serverUpdatedAt: String(row?.updated_at) });
        await poll();
        await release(refused('service_unreachable'));
        expect(result.current.state.kind).toBe('ready');

        const releaseSecond = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        fake.fail = false;
        await poll();
        await releaseSecond(refused('backlog_full'));
        expect(result.current.state).toEqual(backlogFull);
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
        fake.row = processingRow(5);
        await poll();
        expect(result.current.state).toEqual({ kind: 'processing', progress: 5 });
    });

    it('keeps progress a poll found after the score was opened from the offline cache', async () => {
        await cacheScore();
        fake.fail = true;
        const { result, release } = await generateFrom(null);
        fake.fail = false;
        fake.row = processingRow(4);
        await poll();

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'processing', progress: 4 });
    });

    it.each(['poll', 'broadcast'])(
        'keeps progress when a %s after the click repeats a row from a read sent before it',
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
        },
    );

    it('shows a refusal when the first row a poll found is a stale job', async () => {
        hold<Row>('status');
        const { result } = renderAnalysis();
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        const row = processingRow(4);
        fake.row = { ...row, updated_at: laterThan(row, -30 * 60_000) };
        await poll();
        expect(result.current.state).toEqual({ kind: 'failed', code: 'stale' });

        await release(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'failed', code: 'service_unreachable' });
    });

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
        // The new document's own read stays open, so only the old reply can change the state.
        holds.push({ kind: 'status', reply: new Promise(() => undefined) });

        // act() would flush passive effects together with the commit.
        actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
        startTransition(() => change(target));
        await waitFor(() => expect(passiveEffectsRan).toBe(true));
        await nextTask();
        expect(shown).toEqual(expected);
    });
});
