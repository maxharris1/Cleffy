import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { useScoreAnalysis, type ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import { getDb } from '@/sync/db';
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

const hold = <T,>(kind: HeldCall) => {
    let resolve: (value: T) => void = () => undefined;
    const reply = new Promise<T>((done) => {
        resolve = done;
    });
    holds.push({ kind, reply });
    return async (value: T) => {
        await act(async () => {
            resolve(value);
            // Let the hook's follow-up cache and full-payload reads settle too.
            await new Promise((done) => setTimeout(done, 20));
        });
    };
};

const takeHold = (kind: HeldCall): Promise<unknown> | null => {
    const at = holds.findIndex((held) => held.kind === kind);
    return at < 0 ? null : (holds.splice(at, 1)[0]?.reply ?? null);
};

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
    ({ document_id: DOC, ...fields }) as ScoreAnalysisBroadcast;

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
    await waitFor(() => expect(result.current.state).toEqual(expected));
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
        await waitFor(() => expect(reads).toContainEqual({ kind: 'full', id: DOC }));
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
        await waitFor(() => expect(reads).toHaveLength(1));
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
        await waitFor(() => expect(reads).toHaveLength(1));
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
        await waitFor(() => expect(reads).toHaveLength(1));
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        act(() => result.current.applyBroadcast(broadcast({ status: 'processing', progress: 0.5 })));

        await release(refused('backlog_full'));
        expect(result.current.state).toEqual(processing(0.5));
    });

    it('keeps a newer ready event when a generate() refusal arrives before its score', async () => {
        const { result } = renderAnalysis();
        await waitFor(() => expect(reads).toHaveLength(1));
        const releaseInvoke = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        rows = { [DOC]: readyRow() };
        const releaseFull = hold<Row>('full');
        act(() => result.current.applyBroadcast(broadcast({ status: 'ready' })));
        await waitFor(() => expect(reads).toContainEqual({ kind: 'full', id: DOC }));

        await releaseInvoke(refused('service_unreachable'));
        expect(result.current.state).toEqual({ kind: 'pending' });
        await releaseFull(readyRow());
        expect(result.current.state.kind).toBe('ready');
    });

    it('keeps newer progress from a status read when a generate() refusal arrives late', async () => {
        const { result } = renderAnalysis();
        await waitFor(() => expect(reads).toHaveLength(1));
        const release = hold<FakeState['invoke']>('invoke');
        act(() => void result.current.generate());
        rows = { [DOC]: processingRow(4) };
        act(() => result.current.refresh());
        await waitFor(() => expect(result.current.state).toEqual(processing(4)));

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
        await waitFor(() => expect(reads).toHaveLength(1));
        fake.invoke = refused(code);
        await act(() => result.current.generate());
        expect(result.current.state).toEqual(expected);
    });
});
