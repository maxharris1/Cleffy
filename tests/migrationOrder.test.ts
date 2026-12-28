import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve('scripts/check-migration-order.mjs');
const DIR = 'supabase/migrations';

const fixtures: string[] = [];

afterEach(() => {
    for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const isolatedEnv = (home: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
    };
    for (const key of Object.keys(env))
        if (key.startsWith('GIT_DIR') || key.startsWith('GIT_WORK_TREE') || key === 'GIT_INDEX_FILE') delete env[key];
    return env;
};

const makeRepo = () => {
    const dir = mkdtempSync(join(tmpdir(), 'migration-order-'));
    fixtures.push(dir);
    const env = isolatedEnv(dir);
    const git = (...args: string[]) =>
        execFileSync(
            'git',
            [
                '-c',
                'user.name=fixture',
                '-c',
                'user.email=fixture@example.invalid',
                '-c',
                'commit.gpgsign=false',
                ...args,
            ],
            { cwd: dir, env, encoding: 'utf8' },
        ).trim();
    const write = (path: string, body = `-- synthetic ${path}\n`) => {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), body);
    };
    const commit = (paths: string[], message: string) => {
        for (const path of paths) write(path);
        git('add', '--', ...paths);
        git('commit', '-q', '-m', message);
        return git('rev-parse', 'HEAD');
    };
    const check = (...args: string[]) => {
        const run = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, env, encoding: 'utf8' });
        return { status: run.status, out: run.stdout + run.stderr };
    };
    const snapshot = () => {
        const files = git('ls-files', '--others', '--cached', '--', DIR).split('\n').filter(Boolean).sort();
        return {
            status: git('status', '--porcelain'),
            files: files.map((path) => [path, readFileSync(join(dir, path), 'utf8')]),
        };
    };
    git('init', '-q', '--initial-branch=dev');
    return { dir, git, write, commit, check, snapshot };
};

const mig = (version: string, name = 'change') => `${DIR}/${version}_${name}.sql`;

const devThenFeature = (base: string[], feature: string[]) => {
    const repo = makeRepo();
    repo.commit(base, 'dev');
    repo.git('switch', '-q', '-c', 'feature');
    if (feature.length > 0) repo.commit(feature, 'feature');
    return repo;
};

describe('check-migration-order on synthetic histories', () => {
    it('rejects a new version equal to the newest base migration', () => {
        const repo = devThenFeature(
            [mig('20260101000000'), mig('20260201000000', 'newest')],
            [mig('20260201000000', 'mine')],
        );
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).toContain(`stale ${mig('20260201000000', 'mine')}`);
        expect(out).not.toContain(`stale ${mig('20260201000000', 'newest')}`);
    });

    it('rejects a new version earlier than the newest base migration', () => {
        const repo = devThenFeature([mig('20260101000000'), mig('20260301000000')], [mig('20260201000000', 'mine')]);
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).toContain(`stale ${mig('20260201000000', 'mine')}`);
    });

    it('flags two new files that share a version', () => {
        const repo = devThenFeature([mig('20260101000000')], [mig('20260201000000', 'a'), mig('20260201000000', 'b')]);
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).not.toContain('stale');
        expect(out).toContain(
            `duplicate version 20260201000000: ${mig('20260201000000', 'a')}, ${mig('20260201000000', 'b')}`,
        );
    });

    it('accepts strictly later unique additions', () => {
        const repo = devThenFeature([mig('20260101000000')], [mig('20260201000000', 'a'), mig('20260202000000', 'b')]);
        const devSha = repo.git('rev-parse', 'dev');
        const featureSha = repo.git('rev-parse', 'feature');
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(0);
        expect(out.split('\n').slice(0, 2)).toEqual([`base dev ${devSha}`, `candidate HEAD ${featureSha}`]);
        expect(out).toContain('ok: 2 new migration(s)');
    });
});

describe('check-migration-order when only the base moves', () => {
    it('re-evaluation finds the newly stale version and passes once it is reordered', () => {
        const repo = devThenFeature([mig('100')], [mig('200', 'mine')]);
        const featureSha = repo.git('rev-parse', 'feature');
        expect(repo.check('--base', 'dev').status).toBe(0);

        repo.git('switch', '-q', 'dev');
        repo.commit([mig('300', 'landed')], 'dev advances');
        repo.git('switch', '-q', 'feature');
        expect(repo.git('rev-parse', 'HEAD')).toBe(featureSha);
        const stale = repo.check('--base', 'dev');
        expect(stale.status).toBe(1);
        expect(stale.out).toContain(
            `stale ${mig('200', 'mine')}: version 200 is not after the newest base version 300`,
        );

        repo.git('merge', '-q', '--no-edit', 'dev');
        const merged = repo.check('--base', 'dev');
        expect(merged.status).toBe(1);
        expect(merged.out).toContain(`stale ${mig('200', 'mine')}`);

        repo.git('mv', mig('200', 'mine'), mig('400', 'mine'));
        repo.git('commit', '-q', '-m', 'reorder');
        const fixed = repo.check('--base', 'dev');
        expect(fixed.status).toBe(0);
        expect(fixed.out).toContain('ok: 1 new migration(s) after 300');
    });

    it('missing base history reports unknown', () => {
        const repo = devThenFeature([mig('100')], [mig('200')]);
        const { status, out } = repo.check('--base', 'origin/dev');
        expect(status).toBe(2);
        expect(out).toContain('unknown: base origin/dev does not resolve');
    });

    it('a base without migrations reports unknown', () => {
        const repo = devThenFeature(['README.md'], [mig('200')]);
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(2);
        expect(out).toContain(`unknown: base dev has no ${DIR}/*.sql`);
    });

    it('never mutates migration files on pass, fail or unknown', () => {
        const repo = devThenFeature([mig('100'), mig('300')], [mig('200'), mig('400')]);
        repo.write(mig('050', 'untracked'));
        const before = repo.snapshot();
        expect(repo.check('--base', 'dev').status).toBe(1);
        expect(repo.check('--base', 'dev', '--candidate', 'dev').status).toBe(0);
        expect(repo.check('--base', 'origin/dev').status).toBe(2);
        expect(repo.snapshot()).toEqual(before);
    });
});

describe('check-migration-order on the pre-review path', () => {
    it('passes a docs-only change after dev gains newer migrations', () => {
        const repo = devThenFeature([mig('100')], ['docs/note.md']);
        repo.git('switch', '-q', 'dev');
        repo.commit([mig('300')], 'dev advances');
        repo.git('switch', '-q', 'feature');
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(0);
        expect(out).toContain('ok: 0 new migration(s) after 300');
    });

    it('passes an untouched historical migration', () => {
        const repo = devThenFeature([mig('100', 'historical'), mig('300')], ['src/app.ts']);
        const { status } = repo.check('--base', 'dev');
        expect(status).toBe(0);
    });

    it('ignores untracked migration files', () => {
        const repo = devThenFeature([mig('300')], [mig('400')]);
        repo.write(mig('00000000000001', 'untracked'));
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(0);
        expect(out).not.toContain('untracked');
    });

    it('reads the default origin/dev base from the local ref without a remote lookup', () => {
        const repo = devThenFeature([mig('100')], [mig('200')]);
        repo.git('remote', 'add', 'origin', `file://${join(repo.dir, 'missing-remote')}`);
        repo.git('update-ref', 'refs/remotes/origin/dev', 'dev');
        const { status, out } = repo.check();
        expect(status).toBe(0);
        expect(out.split('\n')[0]).toBe(`base origin/dev ${repo.git('rev-parse', 'dev')}`);
    });

    it('is wired as the migrations:order npm script', () => {
        const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
        expect(pkg.scripts['migrations:order']).toBe('node scripts/check-migration-order.mjs');
    });

    it('CI fast-checks runs migrations:order against the pull request base', () => {
        const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
        const job = /^ {4}fast-checks:\n([\s\S]*?)(?=^ {4}[a-z0-9-]+:\s*$)/m.exec(ci)?.[1] ?? '';
        expect(job, 'Keep the migrations:order step in the fast-checks job.').not.toBe('');
        expect(job).toContain('fetch-depth: 0');
        expect(
            job,
            'Run npm run migrations:order in CI so a new migration that is stale or shares a version with the base fails before merge. Compare against origin/${{ github.base_ref }} on pull requests.',
        ).toMatch(/npm run migrations:order -- --base/);
        expect(job).toContain('github.base_ref');
    });
});

describe('check-migration-order on paths Git would quote', () => {
    it('rejects a stale migration with a non-ASCII name', () => {
        const repo = devThenFeature([mig('20260109120000', 'peak')], [mig('20260108110000', 'café')]);
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).toContain(`stale ${mig('20260108110000', 'café')}`);
    });

    it('flags a duplicate pair with non-ASCII names', () => {
        const repo = devThenFeature(
            [mig('20260109120000', 'peak')],
            [mig('20260110120000', 'résumé'), mig('20260110120000', 'mine')],
        );
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).toContain(
            `duplicate version 20260110120000: ${mig('20260110120000', 'mine')}, ${mig('20260110120000', 'résumé')}`,
        );
    });

    it('finds the newly stale version when only dev gains a non-ASCII migration', () => {
        const repo = devThenFeature([mig('20260109120000', 'peak')], [mig('20260110120000', 'mine')]);
        expect(repo.check('--base', 'dev').status).toBe(0);
        repo.git('switch', '-q', 'dev');
        repo.commit([mig('20260111120000', 'résumé')], 'dev advances');
        repo.git('switch', '-q', 'feature');
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(1);
        expect(out).toContain(
            `stale ${mig('20260110120000', 'mine')}: version 20260110120000 is not after the newest base version 20260111120000`,
        );
    });

    it('accepts a strictly later non-ASCII migration', () => {
        const repo = devThenFeature([mig('20260109120000', 'peak')], [mig('20260110120000', 'café')]);
        const { status, out } = repo.check('--base', 'dev');
        expect(status).toBe(0);
        expect(out).toContain('ok: 1 new migration(s) after 20260109120000');
    });
});

describe('check-migration-order when a tree cannot be read', () => {
    const partialClone = () => {
        const source = devThenFeature([mig('20260109120000', 'peak')], [mig('20260107120000', 'normal')]);
        source.git('config', 'uploadpack.allowFilter', 'true');
        const repo = makeRepo();
        repo.git('remote', 'add', 'origin', `file://${source.dir}`);
        repo.git('fetch', '-q', 'origin', 'dev:refs/remotes/origin/dev');
        repo.git('fetch', '-q', '--filter=tree:0', 'origin', 'feature:refs/remotes/origin/stale');
        return repo;
    };

    it('reports unknown when the candidate tree is missing', () => {
        const repo = partialClone();
        const { status, out } = repo.check('--candidate', 'origin/stale');
        expect(status).toBe(2);
        expect(out).toContain('unknown: cannot read');
        expect(out).not.toContain('ok:');
    });

    it('finds the stale migration once the candidate tree is fetched', () => {
        const repo = partialClone();
        repo.git('fetch', '-q', '--refetch', '--no-filter', 'origin', 'feature:refs/remotes/origin/stale');
        const { status, out } = repo.check('--candidate', 'origin/stale');
        expect(status).toBe(1);
        expect(out).toContain(`stale ${mig('20260107120000', 'normal')}`);
    });
});
