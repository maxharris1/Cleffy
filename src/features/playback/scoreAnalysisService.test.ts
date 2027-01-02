import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import {
    CURRENT_ENGINE_GENERATION,
    analysisIsStale,
    compareServerTimes,
    fetchScoreAnalysisFull,
    fetchScoreAnalysisStatus,
    isProcessingStale,
    loadCachedScoreAnalysis,
    requestScoreAnalysis,
    saveBpmOverride,
} from '@/features/playback/scoreAnalysisService';
import { getDb } from '@/sync/db';
import type { CachedScoreAnalysis } from '@/sync/db';

interface FakeSupabase {
    row: Record<string, unknown> | null;
    selectGate: Promise<void> | null;
    selectError: { message: string } | null;
    lastSelect: string | null;
    invokeResult: { data: unknown; error: null | { message: string; context?: Response } };
    lastInvoke: { name: string; body: unknown } | null;
}

const fake: FakeSupabase = {
    row: null,
    selectGate: null,
    selectError: null,
    lastSelect: null,
    invokeResult: { data: { ok: true }, error: null },
    lastInvoke: null,
};

vi.mock('@/lib/supabase', () => ({
    isSupabaseConfigured: () => true,
    getSupabase: () => ({
        from: () => ({
            select: (columns: string) => {
                fake.lastSelect = columns;
                return {
                    eq: () => ({
                        maybeSingle: async () => {
                            const response = { data: fake.row, error: fake.selectError };
                            await fake.selectGate;
                            return response;
                        },
                    }),
                };
            },
        }),
        functions: {
            invoke: async (name: string, options: { body: unknown }) => {
                fake.lastInvoke = { name, body: options.body };
                return fake.invokeResult;
            },
        },
    }),
}));

const DOC = 'doc-analysis-test';

const readyRow = {
    document_id: DOC,
    status: 'ready',
    error: null,
    progress: null,
    engine_version: 'audiveris-test',
    bpm_default: 96,
    score: JSON.parse(JSON.stringify(tinyScore)) as unknown,
    created_by: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
};

beforeEach(async () => {
    fake.row = null;
    fake.selectGate = null;
    fake.selectError = null;
    fake.lastSelect = null;
    fake.invokeResult = { data: { ok: true }, error: null };
    fake.lastInvoke = null;
    await getDb().scoreCache.clear();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('fetchScoreAnalysisStatus', () => {
    it('selects lifecycle columns only (never the jsonb) and maps the row', async () => {
        fake.row = { status: 'processing', error: null, progress: 3, updated_at: '2026-08-02T10:00:00Z' };
        const status = await fetchScoreAnalysisStatus(DOC);
        expect(fake.lastSelect).toBe('status, error, progress, updated_at');
        expect(status).toEqual({ status: 'processing', error: null, progress: 3, updatedAt: '2026-08-02T10:00:00Z' });
    });

    it('returns null when no analysis exists', async () => {
        expect(await fetchScoreAnalysisStatus(DOC)).toBeNull();
    });
});

describe('fetchScoreAnalysisFull', () => {
    it('validates the score, caches it, and preserves a bpm override', async () => {
        await getDb().scoreCache.put({
            docId: DOC,
            status: 'processing',
            error: null,
            score: null,
            engineVersion: null,
            bpmDefault: null,
            bpmOverride: 72,
            fetchedAt: '2026-07-01T00:00:00Z',
        });
        fake.row = readyRow;
        const cached = await fetchScoreAnalysisFull(DOC);
        expect(cached?.status).toBe('ready');
        expect(cached?.score).toEqual(tinyScore);
        expect(cached?.bpmOverride).toBe(72);
        expect((await getDb().scoreCache.get(DOC))?.status).toBe('ready');
    });

    it('nulls out a malformed score payload instead of crashing', async () => {
        fake.row = { ...readyRow, score: { garbage: true } };
        const cached = await fetchScoreAnalysisFull(DOC);
        expect(cached?.status).toBe('ready');
        expect(cached?.score).toBeNull();
    });
});

describe('compareServerTimes', () => {
    it.each([
        ['2026-08-01T10:00:00Z', '2026-08-01T10:00:00+00:00', 0],
        ['2026-08-01T12:00:00+02:00', '2026-08-01T10:00:00Z', 0],
        ['2026-08-01T04:30:00-05:30', '2026-08-01T10:00:00Z', 0],
        ['2026-08-01T04:30:01-05:30', '2026-08-01T10:00:00Z', 1],
        ['2026-08-01T23:30:00-01:00', '2026-08-02T00:00:00Z', 1],
        ['2026-08-01 10:00:00+00:00', '2026-08-01T10:00:00Z', 0],
        ['2026-08-01T10:00:00Z', '2026-08-01T10:00:00.000Z', 0],
        ['2026-08-01T10:00:00.5Z', '2026-08-01T10:00:00.500000000Z', 0],
        ['2026-08-01T10:00:00Z', '2026-08-01T10:00:00.000000001Z', -1],
        ['2026-08-01T10:00:00.123Z', '2026-08-01T10:00:00.123001Z', -1],
        ['2026-08-01T10:00:00.1234567Z', '2026-08-01T10:00:00.1234568Z', -1],
        ['2026-08-01T10:00:00.9Z', '2026-08-01T10:00:01Z', -1],
    ])('orders %s against %s as %i', (a, b, expected) => {
        expect(compareServerTimes(a, b)).toBe(expected);
        expect(compareServerTimes(b, a)).toBe(expected === 0 ? 0 : -expected);
    });

    it.each([
        '',
        'garbage',
        '2026-08-01',
        '2026-08-01T10:00:00',
        '2026-08-01T10:00:00.1234567890Z',
        '2026-02-30T10:00:00Z',
        '2026-08-01T25:00:00Z',
        '2026-08-01T10:00:00+24:00',
        '2026-08-01T10:00:00+02:60',
    ])('returns null when either side is %j', (bad) => {
        expect(compareServerTimes(bad, '2026-08-01T10:00:00Z')).toBeNull();
        expect(compareServerTimes('2026-08-01T10:00:00Z', bad)).toBeNull();
    });
});

describe('score cache versioning', () => {
    const storedRow: CachedScoreAnalysis = {
        docId: DOC,
        status: 'ready',
        error: null,
        score: null,
        engineVersion: 'stored-engine',
        bpmDefault: 60,
        bpmOverride: 72,
        fetchedAt: '2026-08-02T00:00:01Z',
    };

    it('stores the server updated_at with the row', async () => {
        fake.row = readyRow;
        const cached = await fetchScoreAnalysisFull(DOC);
        expect(cached?.serverUpdatedAt).toBe(readyRow.updated_at);
        expect(await loadCachedScoreAnalysis(DOC)).toEqual(cached);
    });

    it.each(['2026-08-02T00:00:00.000002+00:00', '2026-08-02T02:00:00.000002+02:00'])(
        'keeps and returns a stored row from %s when an older read lands',
        async (serverUpdatedAt) => {
            const newer = { ...storedRow, serverUpdatedAt };
            await getDb().scoreCache.put(newer);
            fake.row = { ...readyRow, updated_at: '2026-08-02T00:00:00.000001Z' };
            expect(await fetchScoreAnalysisFull(DOC)).toEqual(newer);
            expect(await loadCachedScoreAnalysis(DOC)).toEqual(newer);
        },
    );

    it('keeps the newest result when full reads finish out of order', async () => {
        let releaseOldRead = (): void => undefined;
        fake.selectGate = new Promise((resolve) => {
            releaseOldRead = resolve;
        });
        fake.row = { ...readyRow, engine_version: 'old', updated_at: '2026-08-02T00:00:00.000001+00:00' };
        const oldRead = fetchScoreAnalysisFull(DOC);

        fake.selectGate = null;
        fake.row = { ...readyRow, engine_version: 'new', updated_at: '2026-08-02T00:00:00.000002+00:00' };
        await fetchScoreAnalysisFull(DOC);
        releaseOldRead();

        expect((await oldRead)?.engineVersion).toBe('new');
        expect((await loadCachedScoreAnalysis(DOC))?.engineVersion).toBe('new');
    });

    it.each([
        ['an older version', '2026-08-02T00:00:00.000001+00:00'],
        ['the same version', '2026-08-02T00:00:00.000002+00:00'],
        ['an unreadable version', 'garbage'],
    ])('replaces a stored row with %s and keeps its bpm override', async (_label, serverUpdatedAt) => {
        await getDb().scoreCache.put({ ...storedRow, serverUpdatedAt });
        fake.row = { ...readyRow, updated_at: '2026-08-02T00:00:00.000002Z' };
        await fetchScoreAnalysisFull(DOC);
        expect(await loadCachedScoreAnalysis(DOC)).toMatchObject({
            engineVersion: readyRow.engine_version,
            serverUpdatedAt: '2026-08-02T00:00:00.000002Z',
            bpmOverride: 72,
        });
    });

    it('reads a legacy row as is, then replaces it on the next full read', async () => {
        await getDb().scoreCache.put(storedRow);
        expect(await loadCachedScoreAnalysis(DOC)).toEqual(storedRow);
        fake.row = readyRow;
        await fetchScoreAnalysisFull(DOC);
        expect(await loadCachedScoreAnalysis(DOC)).toMatchObject({
            engineVersion: readyRow.engine_version,
            serverUpdatedAt: readyRow.updated_at,
        });
    });

    it.each(['read first', 'override first'])('keeps both concurrent writes, %s', async (order) => {
        await getDb().scoreCache.put(storedRow);
        fake.row = readyRow;
        const writes = [() => fetchScoreAnalysisFull(DOC), () => saveBpmOverride(DOC, 84)];
        if (order === 'override first') {
            writes.reverse();
        }
        await Promise.all(writes.map((write) => write()));
        expect(await loadCachedScoreAnalysis(DOC)).toMatchObject({
            engineVersion: readyRow.engine_version,
            bpmOverride: 84,
        });
    });
});

describe('engine generation', () => {
    it('offers a re-run for anything older than the current engine', () => {
        expect(CURRENT_ENGINE_GENERATION).toBe(38);
        expect(analysisIsStale(`audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`)).toBe(false);
        expect(analysisIsStale(`audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION - 1}`)).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-37')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-36')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-35')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-34')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-33')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-32')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-31')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-30')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-29')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-28')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-27')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-26')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-25')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-24')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-23')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-22')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-21')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-20')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-19')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-18')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-17')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-15')).toBe(true);
        expect(analysisIsStale('audiveris-5.6.1+svc-13')).toBe(true);
        expect(analysisIsStale(null)).toBe(true);
    });

    it.each([
        ['audiveris-5.6.1+svc-15', true],
        ['audiveris-5.6.1+svc-16', true],
        ['audiveris-5.6.1+svc-17', true],
        ['audiveris-5.6.1+svc-18', true],
        ['audiveris-5.6.1+svc-19', true],
        ['audiveris-5.6.1+svc-20', true],
        ['audiveris-5.6.1+svc-21', true],
        ['audiveris-5.6.1+svc-22', true],
        ['audiveris-5.6.1+svc-23', true],
        ['audiveris-5.6.1+svc-24', true],
        ['audiveris-5.6.1+svc-25', true],
        ['audiveris-5.6.1+svc-26', true],
        ['audiveris-5.6.1+svc-27', true],
        ['audiveris-5.6.1+svc-28', true],
        ['audiveris-5.6.1+svc-29', true],
        ['audiveris-5.6.1+svc-30', true],
        ['audiveris-5.6.1+svc-31', true],
        ['audiveris-5.6.1+svc-32', true],
        ['audiveris-5.6.1+svc-33', true],
        ['audiveris-5.6.1+svc-34', true],
        ['audiveris-5.6.1+svc-35', true],
        ['audiveris-5.6.1+svc-36', true],
        ['audiveris-5.6.1+svc-37', true],
        [`audiveris-5.6.1+svc-${CURRENT_ENGINE_GENERATION}`, false],
    ])('reads a score from %s with stale=%s', async (engineVersion, stale) => {
        fake.row = { ...readyRow, engine_version: engineVersion };
        const cached = await fetchScoreAnalysisFull(DOC);
        expect(cached?.score).toEqual(tinyScore);
        expect(cached?.engineVersion).toBe(engineVersion);
        expect(analysisIsStale(cached?.engineVersion ?? null)).toBe(stale);
    });
});

describe('requestScoreAnalysis', () => {
    it('posts the document id and reports success', async () => {
        expect(await requestScoreAnalysis(DOC)).toEqual({ ok: true });
        expect(fake.lastInvoke).toEqual({ name: 'score-analyze', body: { documentId: DOC } });
    });

    it('extracts the machine code from a non-2xx function response', async () => {
        fake.invokeResult = {
            data: null,
            error: {
                message: 'Edge returned 409',
                context: new Response(JSON.stringify({ ok: false, code: 'already_running' }), { status: 409 }),
            },
        };
        expect(await requestScoreAnalysis(DOC)).toEqual({ ok: false, code: 'already_running' });
    });

    it('falls back to service_unreachable without a parseable body', async () => {
        fake.invokeResult = { data: null, error: { message: 'network down' } };
        expect(await requestScoreAnalysis(DOC)).toEqual({ ok: false, code: 'service_unreachable' });
    });
});

describe('helpers', () => {
    it('isProcessingStale flags rows older than 20 minutes', () => {
        expect(isProcessingStale(new Date(Date.now() - 21 * 60_000).toISOString())).toBe(true);
        expect(isProcessingStale(new Date(Date.now() - 60_000).toISOString())).toBe(false);
    });

    it('saveBpmOverride persists onto an existing cache row', async () => {
        fake.row = readyRow;
        await fetchScoreAnalysisFull(DOC);
        await saveBpmOverride(DOC, 84);
        expect((await getDb().scoreCache.get(DOC))?.bpmOverride).toBe(84);
    });
});
