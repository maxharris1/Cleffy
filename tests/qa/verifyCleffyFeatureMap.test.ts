// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ALL_CONTRACT_AREAS, FUNCTION_CONTRACTS } from './featureContracts';
import { featureMapRows, functionRows, readRepoFile as read, SKILL_DIR } from './featureMapRows';

const subdirectories = (dir: string): string[] =>
    readdirSync(resolve(process.cwd(), dir), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${dir}/${entry.name}`);

const areasOnDisk = [
    ...subdirectories('src'),
    ...subdirectories('src/features'),
    ...subdirectories('supabase/functions').filter((area) => area !== 'supabase/functions/_shared'),
].sort();

const rows = featureMapRows();

describe('verify-cleffy feature map', () => {
    it('maps every current code area to a journey, a smoke check, and a typed QA entry', () => {
        expect(rows.map(({ area }) => area).sort()).toEqual(areasOnDisk);
        expect(ALL_CONTRACT_AREAS).toEqual(areasOnDisk);
        expect(rows.filter(({ journey, smokeCheck }) => !journey || !smokeCheck)).toEqual([]);
    });

    it.each(functionRows())('$name documents the probes and signed-out copy tested in CI', ({ name, smokeCheck }) => {
        const contract = FUNCTION_CONTRACTS.find((fn) => fn.name === name);
        const probes = [...smokeCheck.matchAll(/`([A-Z]+)` on the function answers (2xx|`(\d{3})`)/g)].map(
            ([, method, statusClass, status]) => ({ method, status: status ? Number(status) : statusClass }),
        );
        expect(probes).toHaveLength([...smokeCheck.matchAll(/`(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)`/g)].length);
        expect(probes).toEqual(contract?.probes);

        const signedOutRoutes = [...smokeCheck.matchAll(/`(\/[^`]*)` shows (.*?)(?:, and |;|$)/g)].flatMap(
            ([, route, shown = '']) => {
                const texts = [...shown.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
                return texts.length ? [{ route, texts }] : [];
            },
        );
        expect(signedOutRoutes).toEqual(contract?.signedOutRoutes ?? []);
    });
});

describe('verify-cleffy scenario copies', () => {
    const scratchTemplate = 'scripts/qa/scratch/<scenario>.mjs';
    const copyCommands = [
        ...read(`${SKILL_DIR}/SKILL.md`).matchAll(/^cp scripts\/qa\/drive-example\.mjs (\S+)$/gm),
    ].map(([, destination = '']) => destination);

    it('documents one copy command, into a folder git ignores', () => {
        expect(copyCommands).toEqual([scratchTemplate]);
        const ignored = spawnSync('git', ['check-ignore', '-q', scratchTemplate.replace('<scenario>', 'probe')]);
        expect(ignored.status).toBe(0);
    });

    it('runs a copy made the documented way with the repo installed packages', () => {
        const copy = scratchTemplate.replace('<scenario>', `feature-map-test-${process.pid}`);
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
