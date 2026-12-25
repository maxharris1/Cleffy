import path from 'node:path';

const TEST_FILE = /\.test\.tsx?$/;

/** A change here can alter any test, so the whole suite runs. */
const RUN_EVERYTHING = new Set([
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vite.config.ts',
    'src/test/setup.ts',
]);

/** Tests that walk directories read files that neither an import nor a file name in the test reveals. */
const WALKS_THE_REPO = /\breaddir(?:Sync)?\(|\bglobSync\(|\bls-files\b|import\.meta\.glob/;

/** The lane scripts source each other, so any of them can change any lane test. */
const LANE_SCRIPTS = 'scripts/qa/';
const LANE_TESTS = 'tests/qa/';

/** What a test that reads `file` from disk would contain: its name, or its folder too when the name is common. */
const mention = (file) => {
    const base = path.posix.basename(file);
    return /^(?:index|types|README)\./.test(base) ? `${path.posix.basename(path.posix.dirname(file))}/${base}` : base;
};

/**
 * Picks the arguments for `vitest related`, which then adds every test that
 * imports one of them. Returns 'all' when only the whole suite will do.
 *
 * @param {string[]} changed repo-relative paths, deleted files included
 * @param {{ path: string, text: string }[]} tests every test file
 */
export const selectTests = (changed, tests) => {
    if (changed.some((file) => RUN_EVERYTHING.has(file))) return 'all';
    if (changed.length === 0) return [];
    const mentions = changed.filter((file) => !TEST_FILE.test(file)).map(mention);
    const laneChanged = changed.some((file) => file.startsWith(LANE_SCRIPTS));
    const readers = tests
        .filter(
            ({ path: file, text }) =>
                (laneChanged && file.startsWith(LANE_TESTS)) ||
                (WALKS_THE_REPO.test(text) && !file.startsWith(LANE_TESTS)) ||
                mentions.some((name) => text.includes(name)),
        )
        .map((test) => test.path);
    return [...new Set([...changed, ...readers])].sort();
};
