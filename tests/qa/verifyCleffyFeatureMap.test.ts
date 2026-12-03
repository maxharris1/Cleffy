// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALL_CONTRACT_AREAS } from './featureContracts';

const subdirectories = (dir: string): string[] =>
    readdirSync(resolve(process.cwd(), dir), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${dir}/${entry.name}`);

const areasOnDisk = [
    ...subdirectories('src'),
    ...subdirectories('src/features'),
    ...subdirectories('supabase/functions').filter((area) => area !== 'supabase/functions/_shared'),
].sort();

describe('QA feature contracts', () => {
    it('covers every code area on disk with no stale entries', () => {
        expect(ALL_CONTRACT_AREAS).toEqual(areasOnDisk);
    });
});

describe('QA scratch scenario copies', () => {
    const scratchTemplate = 'scripts/qa/scratch/<scenario>.mjs';

    it('keeps scripts/qa/scratch/ git-ignored', () => {
        const ignored = spawnSync('git', ['check-ignore', '-q', scratchTemplate.replace('<scenario>', 'probe')]);
        expect(ignored.status).toBe(0);
    });

    it('runs a copy of scripts/qa/drive-example.mjs inside scripts/qa/scratch/ with installed packages', () => {
        const copy = scratchTemplate.replace('<scenario>', `feature-contract-test-${process.pid}`);
        const evidence = mkdtempSync(join(tmpdir(), 'verify-cleffy-copy-'));
        try {
            const shell = spawnSync('bash', [
                '-c',
                `mkdir -p "$(dirname "$1")" && cp scripts/qa/drive-example.mjs "$1"`,
                '_',
                copy,
            ]);
            expect(shell.status).toBe(0);
            const run = spawnSync('node', [copy], {
                encoding: 'utf8',
                timeout: 60_000,
                env: { ...process.env, CLEFFY_QA_APP_URL: 'http://127.0.0.1:9', CLEFFY_QA_EVIDENCE_DIR: evidence },
            });
            const output = `${run.stdout}${run.stderr}`;
            expect(output).not.toContain('ERR_MODULE_NOT_FOUND');
            expect(output).toContain('[drive-example]');
            expect(readdirSync(evidence)).toContain('result.json');
        } finally {
            rmSync(copy, { force: true });
            rmSync(evidence, { recursive: true, force: true });
        }
    }, 90_000);
});
