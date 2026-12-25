// Runs the tests that the work since a base ref (default origin/dev) can
// affect, committed or not: `npm run test:changed [-- <base>]`. CI and the
// factory's pre-ready step still run the whole suite. See testChangedRules.mjs.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import { selectTests } from './testChangedRules.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);

const base = process.argv[2] ?? 'origin/dev';
const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { encoding: 'utf8' }).trim();
const changed = [
    ...git('diff', '--name-only', '--no-renames', '-z', mergeBase),
    ...git('ls-files', '--others', '--exclude-standard', '-z'),
];
const tests = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '*.test.ts', '*.test.tsx')
    .filter((path) => existsSync(path))
    .map((path) => ({ path, text: readFileSync(path, 'utf8') }));

const selected = selectTests(changed, tests);
if (selected.length === 0) {
    console.log(`test:changed: nothing differs from ${base}`);
    process.exit(0);
}
console.log(
    selected === 'all'
        ? 'test:changed: a shared config or setup file changed, running the whole suite'
        : `test:changed: ${changed.length} changed files since ${base}`,
);
const args = selected === 'all' ? ['run'] : ['related', '--run', '--passWithNoTests', ...selected];
const { status } = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', ...args], { stdio: 'inherit' });
process.exit(status ?? 1);
