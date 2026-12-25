import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts/test-changed.mjs');

describe('npm run test:changed', () => {
    let root: string;
    let repo: string;
    let calls: string;

    const write = (file: string, content: string) => {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), content);
    };
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: repo });

    /** Runs the script against a stub npx and returns the arguments Vitest would get. */
    const run = (base = 'base') => {
        const result = spawnSync(process.execPath, [SCRIPT], {
            cwd: repo,
            encoding: 'utf8',
            env: {
                ...process.env,
                PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH}`,
                TEST_CHANGED_BASE: base,
            },
        });
        const args = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : null;
        return { ...result, args };
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'test-changed-'));
        repo = join(root, 'repo');
        calls = join(root, 'calls');
        mkdirSync(join(root, 'bin'));
        writeFileSync(join(root, 'bin/npx'), `#!/bin/sh\nprintf '%s\\n' "$@" >'${calls}'\nexit 7\n`);
        chmodSync(join(root, 'bin/npx'), 0o755);
        write('src/a.ts', 'export const a = 1;\n');
        write('src/gone.ts', 'export {};\n');
        write('scripts/boot.sh', 'true\n');
        write('tests/deep/boot.test.ts', "read('scripts/boot.sh');\n");
        write('tests/gone.test.ts', "read('src/gone.ts');\n");
        write('tests/other.test.ts', 'export {};\n');
        git('init', '-q');
        git('add', '.');
        git('commit', '-qm', 'base');
        git('tag', 'base');
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('passes committed, uncommitted and untracked changes, and the tests that name them', () => {
        write('src/a.ts', 'export const a = 2;\n');
        git('commit', '-qam', 'change');
        write('scripts/boot.sh', 'false\n');
        write('src/new file.ts', 'export {};\n');

        const { args, status } = run();

        expect(args?.slice(0, 4)).toEqual(['vitest', 'related', '--run', '--passWithNoTests']);
        expect(args?.slice(4).sort()).toEqual([
            'scripts/boot.sh',
            'src/a.ts',
            'src/new file.ts',
            'tests/deep/boot.test.ts',
        ]);
        expect(status).toBe(7);
    });

    it('runs the tests that name a deleted file, without passing the file itself', () => {
        rmSync(join(repo, 'src/gone.ts'));

        expect(run().args?.slice(4)).toEqual(['tests/gone.test.ts']);
    });

    it('runs nothing when nothing changed', () => {
        const { args, status } = run();

        expect(args).toBeNull();
        expect(status).toBe(0);
    });

    it('fails when the base cannot be found', () => {
        const { args, status } = run('no-such-base');

        expect(args).toBeNull();
        expect(status).toBe(1);
    });
});
