#!/usr/bin/env node
/**
 * Runs the tests a change can affect: `npm run test:changed`.
 *
 * Two ways to be affected: a test imports the changed file, directly or not
 * (Vitest follows those), or a test names the file, as the script, migration
 * and doc tests do when they read or run one. The second kind is invisible to
 * Vitest, whose own `--changed` finds nothing for a shell script.
 *
 * Changes are taken against the merge base with origin/dev, uncommitted and
 * untracked files included. Extra arguments go to Vitest.
 *
 * A test that scans whole folders names no file, so this does not replace the
 * full `npm run test` before a change is finished.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.TEST_CHANGED_BASE ?? 'origin/dev';
const TEST_FILE = /\.test\.tsx?$/;

const git = (args, okStatuses = [0]) => {
    const { status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (!okStatuses.includes(status)) {
        console.error(stderr.trim());
        process.exit(1);
    }
    return stdout.split('\0').filter(Boolean);
};

const [mergeBase] = git(['merge-base', BASE, 'HEAD']).map((line) => line.trim());
const changed = [
    ...new Set([
        ...git(['diff', '-z', '--name-only', '--no-renames', mergeBase]),
        ...git(['ls-files', '-z', '--others', '--exclude-standard']),
    ]),
];

/** Tests that contain the file's name. git grep exits 1 when there are none. */
const testsNaming = (names) =>
    names.length === 0
        ? []
        : git(
              [
                  'grep',
                  '-z',
                  '-l',
                  '--untracked',
                  '-F',
                  ...names.flatMap((name) => ['-e', name]),
                  '--',
                  ':(glob)src/**/*.test.ts',
                  ':(glob)src/**/*.test.tsx',
                  ':(glob)tests/**/*.test.ts',
                  ':(glob)tests/**/*.test.tsx',
              ],
              [0, 1],
          );

const named = testsNaming(changed.filter((file) => !TEST_FILE.test(file)).map((file) => path.basename(file)));
const files = [...new Set([...changed, ...named])].filter((file) => existsSync(file));

if (files.length === 0) {
    console.log(`No changes against ${BASE}.`);
    process.exit(0);
}

console.log(`${changed.length} changed file(s) against ${BASE}; ${named.length} test file(s) name one of them.`);
const { status } = spawnSync(
    'npx',
    ['vitest', 'related', '--run', '--passWithNoTests', ...process.argv.slice(2), ...files],
    {
        stdio: 'inherit',
    },
);
process.exit(status ?? 1);
