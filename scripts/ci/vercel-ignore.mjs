#!/usr/bin/env node
// Vercel's ignoreCommand: exit 0 skips the build, exit 1 builds. Every error
// builds. See vercelIgnoreRules.mjs.
import { execFileSync } from 'node:child_process';

import { baseToCompare, canSkipFile } from './vercelIgnoreRules.mjs';

const REPO = 'https://github.com/maxharris1/cleffy.git';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });

function verdict() {
    const head = git('rev-parse', 'HEAD').trim();
    const base = baseToCompare(process.env, head);
    if (!base) return { skip: false, reason: 'production, a redeploy, or nothing to compare with' };
    // Vercel clones 10 commits deep and may leave no remote, so fetch by URL.
    git('fetch', '--quiet', '--depth=1', process.env.VERCEL_IGNORE_REPO || REPO, base);
    // Two trees, not history. --no-renames lists both sides of a move.
    const files = git('diff', '--name-only', '--no-renames', '-z', 'FETCH_HEAD', head).split('\0').filter(Boolean);
    const needed = files.filter((file) => !canSkipFile(file));
    return needed.length > 0
        ? { skip: false, reason: `${needed.length} changed file(s) can affect the site, e.g. ${needed[0]}` }
        : { skip: true, reason: `none of ${files.length} changed file(s) can affect the site` };
}

let result;
try {
    result = verdict();
} catch (error) {
    result = { skip: false, reason: `could not compare: ${error instanceof Error ? error.message : String(error)}` };
}
console.log(`${result.skip ? 'Skipping build' : 'Building'}: ${result.reason}`);
process.exit(result.skip ? 0 : 1);
