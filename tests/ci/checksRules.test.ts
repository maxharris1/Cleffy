import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { checksProblems, type NeededJob } from '../../scripts/ci/checksRules.mjs';

const plan = (outputs: Record<string, string> = {}): NeededJob => ({
    result: 'success',
    outputs: { run_db: 'false', run_stack: 'false', run_deno: 'false', ...outputs },
});

const needs = (over: Record<string, NeededJob> = {}): Record<string, NeededJob> => ({
    plan: plan(),
    'fast-checks': { result: 'success' },
    test: { result: 'success' },
    'db-proofs': { result: 'skipped' },
    'ui-chrome-tests': { result: 'success' },
    'stack-tests': { result: 'skipped' },
    'omr-service': { result: 'success' },
    'supabase-drift': { result: 'success' },
    'edge-functions-deno': { result: 'skipped' },
    ...over,
});

describe('checks', () => {
    it('passes when every job ran or plan did not schedule it', () => {
        expect(checksProblems(needs(), { forkPr: false })).toEqual([]);
    });

    it.each(['plan', 'fast-checks', 'test', 'ui-chrome-tests', 'omr-service', 'supabase-drift'])(
        'fails when %s is skipped',
        (name) => {
            expect(checksProblems(needs({ [name]: { result: 'skipped' } }), { forkPr: false })).toEqual([
                `${name} was skipped (expected success)`,
            ]);
        },
    );

    it('passes a fork PR with supabase-drift skipped', () => {
        expect(checksProblems(needs({ 'supabase-drift': { result: 'skipped' } }), { forkPr: true })).toEqual([]);
    });

    it.each([
        ['db-proofs', 'run_db'],
        ['stack-tests', 'run_stack'],
        ['edge-functions-deno', 'run_deno'],
    ])('fails when %s is skipped although plan set %s', (name, output) => {
        expect(checksProblems(needs({ plan: plan({ [output]: 'true' }) }), { forkPr: false })).toEqual([
            `${name} was skipped (expected success)`,
        ]);
    });

    it.each(['failure', 'cancelled'])('fails when a job was %s', (result) => {
        expect(checksProblems(needs({ 'stack-tests': { result } }), { forkPr: false })).toEqual([
            `stack-tests was ${result}`,
        ]);
    });

    it('fails when a required job is missing from needs', () => {
        const { test: _test, ...rest } = needs();
        expect(checksProblems(rest, { forkPr: false })).toEqual(['test was missing (expected success)']);
    });

    it('exits 1 and prints an annotation from the job script', () => {
        const run = spawnSync(process.execPath, ['scripts/ci/checks.mjs'], {
            env: { ...process.env, NEEDS: JSON.stringify(needs({ test: { result: 'skipped' } })), FORK_PR: 'false' },
            encoding: 'utf8',
        });
        expect(run.status).toBe(1);
        expect(run.stdout).toContain('::error::test was skipped (expected success)');
    });

    it('exits 0 from the job script when every job passed', () => {
        const run = spawnSync(process.execPath, ['scripts/ci/checks.mjs'], {
            env: { ...process.env, NEEDS: JSON.stringify(needs()), FORK_PR: 'false' },
            encoding: 'utf8',
        });
        expect(run.status).toBe(0);
    });
});
