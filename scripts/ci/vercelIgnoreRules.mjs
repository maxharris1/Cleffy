/**
 * Which Vercel builds to skip (vercel.json `ignoreCommand`). Anything not
 * listed here builds: a wasted build costs a minute, a wrong skip leaves an old
 * site up. `supabase/functions/` is absent because src imports `_shared`.
 */
const SKIPPABLE = [
    /^(docs|tests|e2e-fixtures|services|docker|\.github|\.claude|\.cursor)\//,
    /^supabase\/(migrations|sql-tests|snippets)\//,
    /^scripts\/(?!ci\/(check-bundle|bundleRules|vercel-ignore|vercelIgnoreRules)\.)/,
    /^[^/]+\.md$/,
    /^src\/.*\.test\.tsx?$/,
];

export const canSkipFile = (file) => SKIPPABLE.some((pattern) => pattern.test(file));

const SHA = /^[0-9a-f]{40}$/;

/**
 * What to compare the commit with, or null to build without comparing.
 * VERCEL_GIT_PREVIOUS_SHA is the branch's last successful deployment, so a
 * skipped or failed commit's changes still count on the next push. It is empty
 * until a branch has deployed once; such a branch is compared with dev.
 */
export function baseToCompare(env, head) {
    if (env.VERCEL_ENV !== 'preview') return null;
    const previous = env.VERCEL_GIT_PREVIOUS_SHA ?? '';
    if (previous) {
        // The same commit again is a redeploy, usually for a changed env var.
        return SHA.test(previous) && previous !== head ? previous : null;
    }
    // dev compared with itself would never differ, so it would never deploy.
    const branch = env.VERCEL_GIT_COMMIT_REF ?? '';
    return branch && branch !== 'dev' ? 'refs/heads/dev' : null;
}
