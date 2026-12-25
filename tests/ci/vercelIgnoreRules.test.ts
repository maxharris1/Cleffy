import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { baseToCompare, canSkipFile } from '../../scripts/ci/vercelIgnoreRules.mjs';

const HEAD = 'a'.repeat(40);
const PREVIOUS = 'b'.repeat(40);
const preview = { VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'topic', VERCEL_GIT_PREVIOUS_SHA: PREVIOUS };

describe('canSkipFile', () => {
    it.each([
        'docs/performance/README.md',
        'DEPLOY.md',
        'tests/ci/checksRules.test.ts',
        '.github/workflows/ci.yml',
        '.claude/skills/verify-cleffy/SKILL.md',
        'supabase/migrations/20270107120000_x.sql',
        'supabase/sql-tests/sharing_access_control.sql',
        'docker/nginx.conf',
        'services/omr-service/src/index.ts',
        'scripts/qa/doctor.sh',
        'src/sync/syncEngine.test.ts',
    ])('skips %s', (file) => expect(canSkipFile(file)).toBe(true));

    it.each([
        'src/app/App.tsx',
        'src/content.md',
        'public/favicon.svg',
        'index.html',
        'package.json',
        'package-lock.json',
        'vite.config.ts',
        'vercel.json',
        'tsconfig.json',
        '.env.production',
        'supabase/functions/_shared/billingTerms.ts',
        'supabase/config.toml',
        'scripts/ci/check-bundle.mjs',
        'scripts/ci/bundleRules.mjs',
        'scripts/ci/vercel-ignore.mjs',
        'scripts/ci/vercelIgnoreRules.mjs',
        'a-new-folder/file.ts',
    ])('builds for %s', (file) => expect(canSkipFile(file)).toBe(false));
});

describe('baseToCompare', () => {
    it('uses the last successful deployment', () => expect(baseToCompare(preview, HEAD)).toBe(PREVIOUS));

    it('compares a branch that has never deployed with dev', () =>
        expect(baseToCompare({ ...preview, VERCEL_GIT_PREVIOUS_SHA: '' }, HEAD)).toBe('refs/heads/dev'));

    it.each([
        ['production', { ...preview, VERCEL_ENV: 'production' }],
        ['an unknown environment', { ...preview, VERCEL_ENV: undefined }],
        ['a redeploy of the same commit', { ...preview, VERCEL_GIT_PREVIOUS_SHA: HEAD }],
        ['a malformed previous sha', { ...preview, VERCEL_GIT_PREVIOUS_SHA: '--upload-pack=x' }],
        ['dev with no deployment yet', { VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'dev' }],
        ['an unnamed branch with no deployment yet', { VERCEL_ENV: 'preview' }],
    ])('always builds %s', (_name, env) => expect(baseToCompare(env, HEAD)).toBeNull());
});

describe('vercel-ignore.mjs', () => {
    const script = path.resolve('scripts/ci/vercel-ignore.mjs');
    let repo = '';
    const git = (...args: string[]): string =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
            cwd: repo,
            encoding: 'utf8',
        }).trim();
    const commit = (file: string, text: string): string => {
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        writeFileSync(path.join(repo, file), text);
        git('add', '-A');
        git('commit', '-qm', file);
        return git('rev-parse', 'HEAD');
    };
    const run = (previous: string, remote = repo) =>
        spawnSync(process.execPath, [script], {
            cwd: repo,
            encoding: 'utf8',
            env: { ...process.env, ...preview, VERCEL_GIT_PREVIOUS_SHA: previous, VERCEL_IGNORE_REPO: remote },
        });

    afterAll(() => rmSync(repo, { recursive: true, force: true }));

    it('is what vercel.json runs', () => {
        const config = JSON.parse(readFileSync('vercel.json', 'utf8')) as { ignoreCommand?: string };
        expect(config.ignoreCommand).toBe('node scripts/ci/vercel-ignore.mjs');
    });

    // One test, because each step builds on the last and the suite is shuffled.
    it('skips a docs commit, and builds on a failed comparison or a site file moved into docs', () => {
        repo = mkdtempSync(path.join(tmpdir(), 'vercel-ignore-'));
        git('init', '-q', '-b', 'dev');
        const site = commit('src/app.ts', 'one line that git would match as a rename\n'.repeat(5));
        git('switch', '-qc', 'topic');
        const docs = commit('docs/a.md', 'docs');

        expect(run(site).status, 'against the last deployment').toBe(0);
        expect(run('').status, 'against dev').toBe(0);

        const failed = run(site, path.join(repo, 'missing'));
        expect(failed.status).toBe(1);
        expect(failed.stdout).toContain('could not compare');

        git('mv', 'src/app.ts', 'docs/app.ts');
        git('commit', '-qm', 'move');
        const moved = run(docs);
        expect(moved.status).toBe(1);
        expect(moved.stdout).toContain('src/app.ts');
    }, 60_000);
});
