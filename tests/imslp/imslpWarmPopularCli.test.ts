import { describe, expect, it } from 'vitest';

// @ts-expect-error plain ESM script tested directly under Vitest
import { parseArgs, runWarmPopularCli } from '../../scripts/imslp-warm-popular.mjs';

const TARGET = {
    url: 'https://supabase.test',
    headers: { 'Content-Type': 'application/json' },
    label: 'https://supabase.test',
};

const makeJsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('imslp-warm-popular CLI', () => {
    it('forces each title in the finite candidate set at most once without infinite looping', async () => {
        const allCandidates = ['Work 1', 'Work 2', 'Work 3', 'Work 4', 'Work 5', 'Work 6'];
        const seenRequests: Array<Record<string, unknown>> = [];
        const forcedCounts = new Map<string, number>();

        const fetchImpl = async (_url: string, init: RequestInit) => {
            const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
            seenRequests.push(payload);

            if (payload.dryRun) {
                return makeJsonResponse({
                    ok: true,
                    mode: 'warm-popular',
                    selected: allCandidates.slice(0, Number(payload.limit)),
                    candidates: allCandidates,
                    totalCandidates: allCandidates.length,
                    totalStaleBefore: allCandidates.length,
                    remainingStale: allCandidates.length,
                });
            }

            const batchTitles = (payload.titles as string[]) ?? [];
            for (const title of batchTitles) {
                forcedCounts.set(title, (forcedCounts.get(title) ?? 0) + 1);
            }
            // Simulate force:true always reporting non-zero remainingStale on the server;
            // the CLI must still terminate after forcing each title once.
            return makeJsonResponse({
                ok: true,
                mode: 'warm-popular',
                warmed: batchTitles.map((title) => ({
                    title,
                    canonicalTitle: title,
                    editions: 1,
                    licenseSource: 'live',
                })),
                missing: [],
                failed: [],
                deferred: [],
                remainingStale: allCandidates.length,
                requests: batchTitles.length * 3,
            });
        };

        const args = parseArgs(['--force', '--batch', '4']);
        const result = await runWarmPopularCli(args, {
            target: TARGET,
            fetchImpl,
            log: () => {},
            warn: () => {},
        });

        expect(result.exitCode).toBe(0);
        expect(result.totalWarmed).toBe(6);
        expect(result.batches).toBe(2);
        // 1 discovery dry-run + 2 warm batches (4 + 2)
        expect(seenRequests).toHaveLength(3);
        expect(seenRequests[0]?.dryRun).toBe(true);
        expect(seenRequests[1]?.titles).toEqual(['Work 1', 'Work 2', 'Work 3', 'Work 4']);
        expect(seenRequests[2]?.titles).toEqual(['Work 5', 'Work 6']);
        for (const title of allCandidates) {
            expect(forcedCounts.get(title)).toBe(1);
        }
    });

    it('consumes more than --batch explicit --title flags across multiple batches (including past fresh titles)', async () => {
        const titles = ['Title 1', 'Title 2', 'Title 3', 'Title 4', 'Title 5'];
        const sentBatches: string[][] = [];

        const fetchImpl = async (_url: string, init: RequestInit) => {
            const payload = JSON.parse(String(init.body)) as { titles?: string[] };
            const batchTitles = payload.titles ?? [];
            sentBatches.push(batchTitles);

            // Simulate Title 1..4 already fresh (0 warmed in batch 1) while Title 5 still needs warming.
            const warmed = batchTitles
                .filter((t) => t === 'Title 5')
                .map((title) => ({ title, canonicalTitle: title, editions: 2, licenseSource: 'live' }));

            return makeJsonResponse({
                ok: true,
                mode: 'warm-popular',
                warmed,
                missing: [],
                failed: [],
                deferred: [],
                remainingStale: 0,
                requests: warmed.length * 3,
            });
        };

        const args = parseArgs(titles.flatMap((t) => ['--title', t]));
        const result = await runWarmPopularCli(args, {
            target: TARGET,
            fetchImpl,
            log: () => {},
            warn: () => {},
        });

        expect(result.exitCode).toBe(0);
        expect(result.batches).toBe(2);
        expect(result.totalWarmed).toBe(1);
        expect(sentBatches).toEqual([['Title 1', 'Title 2', 'Title 3', 'Title 4'], ['Title 5']]);
    });

    it('exits non-zero when any batch fails completely even if an earlier batch succeeded', async () => {
        let call = 0;
        const fetchImpl = async (_url: string, init: RequestInit) => {
            call += 1;
            const payload = JSON.parse(String(init.body)) as { titles?: string[] };
            const batchTitles = payload.titles ?? [];
            if (call === 1) {
                return makeJsonResponse({
                    ok: true,
                    mode: 'warm-popular',
                    warmed: batchTitles.map((title) => ({
                        title,
                        canonicalTitle: title,
                        editions: 1,
                        licenseSource: 'live',
                    })),
                    missing: [],
                    failed: [],
                    deferred: [],
                    remainingStale: 2,
                    requests: 3,
                });
            }
            return makeJsonResponse({
                ok: true,
                mode: 'warm-popular',
                warmed: [],
                missing: [],
                failed: batchTitles.map((title) => ({ workId: title, title, error: 'IMSLP 503' })),
                deferred: [],
                remainingStale: 2,
                requests: 1,
            });
        };

        const args = parseArgs(['--batch', '2', '--title', 'Good 1', '--title', 'Good 2', '--title', 'Bad 3']);
        const result = await runWarmPopularCli(args, {
            target: TARGET,
            fetchImpl,
            log: () => {},
            warn: () => {},
        });

        expect(result.totalWarmed).toBe(2);
        expect(result.totalFailed).toBe(1);
        expect(result.exitCode).toBe(1);
    });

    it('exits non-zero when auto mode hits a top-level batch error', async () => {
        const fetchImpl = async () =>
            makeJsonResponse({
                ok: true,
                mode: 'warm-popular',
                warmed: [],
                missing: [],
                failed: [{ workId: '', title: '', error: 'Could not read imslp_work_editions_cache' }],
                deferred: [],
                failedCount: 1,
                remainingStale: 0,
                requests: 0,
                error: 'Could not read imslp_work_editions_cache',
            });

        const args = parseArgs(['--batch', '4']);
        const result = await runWarmPopularCli(args, {
            target: TARGET,
            fetchImpl,
            log: () => {},
            warn: () => {},
        });

        expect(result.exitCode).toBe(1);
        expect(result.batches).toBe(1);
    });
});
