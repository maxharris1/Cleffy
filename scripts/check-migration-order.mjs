#!/usr/bin/env node
/**
 * Check that the migrations a candidate adds sort after every migration on the base.
 * `db push` and tests/sql/migrations_ordered_replay.sql apply migrations in version
 * order, so a migration that was valid on its branch goes stale once dev gains a newer one.
 *
 *   npm run migrations:order -- [--base origin/dev] [--candidate HEAD]
 *
 * Reads committed trees only: never the working tree, never the network.
 * Exit 0 ok, 1 stale or duplicate, 2 unknown (the base or a migrations tree cannot be read).
 */
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const DIR = 'supabase/migrations';

const { values } = parseArgs({
    options: {
        base: { type: 'string', default: 'origin/dev' },
        candidate: { type: 'string', default: 'HEAD' },
    },
});

const git = (...args) => {
    const run = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
    return run.status === 0 ? run.stdout : null;
};

const resolveCommit = (rev) => git('rev-parse', '--verify', '--quiet', `${rev}^{commit}`)?.trim() ?? null;

const unknown = (reason) => {
    console.log(`unknown: ${reason}`);
    process.exit(2);
};

const migrations = (label, sha) => {
    const listing = git('ls-tree', '-z', '--name-only', sha, '--', `${DIR}/`);
    if (listing === null) unknown(`cannot read the ${DIR} tree of ${label} ${sha}; fetch it in full and re-run`);
    return listing
        .split('\0')
        .filter((path) => path.endsWith('.sql'))
        .map((path) => ({ path, version: BigInt(path.slice(DIR.length + 1).split('_')[0]) }));
};

const baseSha = resolveCommit(values.base);
if (!baseSha)
    unknown(`base ${values.base} does not resolve to a commit; update it locally (git fetch origin dev) and re-run`);
const candidateSha = resolveCommit(values.candidate);
if (!candidateSha) unknown(`candidate ${values.candidate} does not resolve to a commit`);
console.log(`base ${values.base} ${baseSha}`);
console.log(`candidate ${values.candidate} ${candidateSha}`);

const base = migrations(`base ${values.base}`, baseSha);
if (base.length === 0) unknown(`base ${values.base} has no ${DIR}/*.sql`);
const newestBase = base.reduce((max, { version }) => (version > max ? version : max), 0n);
const basePaths = new Set(base.map(({ path }) => path));
const added = migrations(`candidate ${values.candidate}`, candidateSha).filter(({ path }) => !basePaths.has(path));

const problems = [];
for (const { path, version } of added) {
    if (version <= newestBase) {
        problems.push(`stale ${path}: version ${version} is not after the newest base version ${newestBase}`);
    }
}
const byVersion = Map.groupBy(added, ({ version }) => version);
for (const [version, group] of byVersion) {
    if (group.length > 1) problems.push(`duplicate version ${version}: ${group.map(({ path }) => path).join(', ')}`);
}

for (const problem of problems) console.log(problem);
if (problems.length > 0) {
    console.log(`fail: rename each listed migration to a unique version after ${newestBase}`);
    process.exit(1);
}
console.log(`ok: ${added.length} new migration(s) after ${newestBase}`);
