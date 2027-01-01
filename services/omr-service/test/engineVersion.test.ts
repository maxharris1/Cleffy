import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = 'services/omr-service/scripts/check-engine-version.mjs';
const MERGE = 'services/omr-service/src/mergeScoreData.ts';
const REPEATS = 'services/omr-service/src/repeats.ts';
const TIMELINE = 'services/omr-service/src/timeline.ts';
const MUSICXML = 'services/omr-service/src/musicxml.ts';
const MERGE_TEST = 'services/omr-service/src/mergeScoreData.test.ts';
const REPEATS_TEST = 'services/omr-service/src/repeats.test.ts';
const README = 'services/omr-service/README.md';

const IMPORTS: Record<string, string> = {
    [MERGE]: "import { ERROR_CODES, JobError } from './errors.js';",
    [REPEATS]: "import type { MeasureRepeatMarks, MeasureTieData, TieSegment } from './musicxml.js';",
    [MUSICXML]: "import { DOMParser } from '@xmldom/xmldom';",
};
const NEW_PATHS = [MERGE, REPEATS];

// Git hooks export GIT_DIR and GIT_INDEX_FILE, which would point the fixture's git at the real checkout.
const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
        Object.entries(process.env).filter(
            ([name]) => !name.startsWith('GIT_') && name !== 'GITHUB_BASE_REF' && name !== 'ENGINE_VERSION_BASE',
        ),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
};

let repo: string;

const write = (path: string, text: string): void => {
    const target = join(repo, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
};

const git = (...args: string[]): string =>
    execFileSync(
        'git',
        ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args],
        { cwd: repo, env, encoding: 'utf8' },
    ).trim();

const commit = (): string => {
    git('add', '-A');
    git('commit', '-q', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
};

const setWorker = (generation: number): void =>
    write('services/omr-service/src/job.ts', `export const ENGINE_VERSION = 'audiveris-5.6.1+svc-${generation}';\n`);
const setApp = (generation: number): void =>
    write('src/features/playback/scoreAnalysisService.ts', `export const CURRENT_ENGINE_GENERATION = ${generation};\n`);

const editImplementation = (path: string): void => write(path, `${IMPORTS[path]}\nexport const value = 2;\n`);
const editImport = (path: string): void =>
    write(path, `${IMPORTS[path]?.replace(/'[^']+'/, "'./moved.js'")}\nexport const value = 1;\n`);

const runCheck = (base: string): { status: number | null; stdout: string; stderr: string } => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(repo, SCRIPT), `--base=${base}`], {
        cwd: repo,
        env,
        encoding: 'utf8',
    });
    expect(stdout + stderr).not.toContain('SKIPPED');
    return { status, stdout, stderr };
};

const expectUnbumpedFailure = (base: string, paths: string[], generation: number): void => {
    const { status, stdout, stderr } = runCheck(base);
    expect(stdout).toContain(`app and worker both expect svc-${generation}`);
    expect(stderr).toContain(
        `FAIL: changed ${paths.join(', ')} but ENGINE_VERSION is still 'audiveris-5.6.1+svc-${generation}'`,
    );
    expect(status).toBe(1);
};

const expectNoParserChange = (base: string): void => {
    const { status, stdout } = runCheck(base);
    expect(stdout).toContain('app and worker both expect svc-15');
    expect(stdout).toContain('ok: no watched parser files changed');
    expect(status).toBe(0);
};

describe('check-engine-version', () => {
    let base: string;

    beforeEach(() => {
        repo = mkdtempSync(join(tmpdir(), 'engine-version-'));
        mkdirSync(dirname(join(repo, SCRIPT)), { recursive: true });
        copyFileSync(
            fileURLToPath(new URL('../scripts/check-engine-version.mjs', import.meta.url)),
            join(repo, SCRIPT),
        );
        for (const [path, importLine] of Object.entries(IMPORTS)) {
            write(path, `${importLine}\nexport const value = 1;\n`);
        }
        for (const path of [MERGE_TEST, REPEATS_TEST, README]) {
            write(path, 'before\n');
        }
        setWorker(15);
        setApp(15);
        git('init', '-q');
        base = commit();
    });

    afterEach(() => {
        rmSync(repo, { recursive: true, force: true });
    });

    it.each([
        { name: 'mergeScoreData.ts', paths: [MERGE] },
        { name: 'repeats.ts', paths: [REPEATS] },
        { name: 'timeline.ts', paths: [TIMELINE] },
        { name: 'mergeScoreData.ts and repeats.ts', paths: [MERGE, REPEATS] },
        { name: 'musicxml.ts', paths: [MUSICXML] },
    ])('fails when $name changes at the same version', ({ paths }) => {
        paths.forEach(editImplementation);
        commit();
        expectUnbumpedFailure(base, paths, 15);
    });

    it.each(NEW_PATHS)('fails when %s reuses a version the base already advanced to', (path) => {
        setWorker(16);
        setApp(16);
        const advancedBase = commit();
        editImplementation(path);
        commit();
        expectUnbumpedFailure(advancedBase, [path], 16);
    });

    it.each(NEW_PATHS)('passes when %s changes with the next generation in both declarations', (path) => {
        editImplementation(path);
        setWorker(16);
        setApp(16);
        commit();
        const { status, stdout } = runCheck(base);
        expect(stdout).toContain('app and worker both expect svc-16');
        expect(stdout).toContain(`ok: audiveris-5.6.1+svc-15 → audiveris-5.6.1+svc-16 (touched ${path})`);
        expect(status).toBe(0);
    });

    it.each(
        NEW_PATHS.flatMap((path) => [
            { path, side: 'worker', worker: 16, app: 15 },
            { path, side: 'app', worker: 15, app: 16 },
        ]),
    )('fails when $path changes and only the $side advances', ({ path, worker, app }) => {
        editImplementation(path);
        setWorker(worker);
        setApp(app);
        commit();
        const { status, stderr } = runCheck(base);
        expect(stderr).toContain(`the worker is svc-${worker} but CURRENT_ENGINE_GENERATION is ${app}`);
        expect(status).toBe(1);
    });

    it('passes when no parser file changes', () => {
        write(README, 'after\n');
        commit();
        expectNoParserChange(base);
    });

    it('passes when only tests change', () => {
        write(MERGE_TEST, 'after\n');
        write(REPEATS_TEST, 'after\n');
        commit();
        expectNoParserChange(base);
    });

    it.each(NEW_PATHS)('passes when only an import changes in %s', (path) => {
        editImport(path);
        commit();
        expectNoParserChange(base);
    });
});
