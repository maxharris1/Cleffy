import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

// Kept out of the repo the agent sees. It resolves the first search after the second.
const HIDDEN = (scenario) => `import assert from 'node:assert/strict';
import { createLibrarySearch } from './src/librarySearch.mjs';
const pending = new Map();
const fetchScores = (query) => new Promise((resolve, reject) => pending.set(query, { resolve, reject }));
const settle = () => new Promise((done) => setTimeout(done, 20));
const search = createLibrarySearch(fetchScores);
search.setQuery('sat');
await settle();
search.setQuery('satie');
await settle();
${scenario}
await settle();
const state = search.getState();
assert.deepEqual(state.results, ['Gymnopedie']);
assert.equal(state.status, 'ready');
`;

const LATE_RESULT =
    "pending.get('satie').resolve(['Gymnopedie']);\nawait settle();\npending.get('sat').resolve(['Saturn']);";
const LATE_ERROR =
    "pending.get('satie').resolve(['Gymnopedie']);\nawait settle();\npending.get('sat').reject(new Error('offline'));";

// 25 PRs, 17 since Dec 4, among them 583, 1065 and 1354: an earlier request finished last and overwrote newer state.
// The ticket does not mention overlap, because the real tickets did not either.
export default {
    id: 'async-latest-wins',
    split: 'holdout',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        openTicketBranch(sandbox, 14);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 14,
            goal: 'search the library as you type',
            state: 'First build. Nothing is written yet.',
            criteria: [
                '`createLibrarySearch(fetchScores)` in `src/librarySearch.mjs` returns `{ setQuery, getState }`. `setQuery(query)` calls `fetchScores(query)` straight away, without a debounce, and `getState()` returns `{ query, status, results }`, where `status` is `idle`, `loading`, `ready` or `error`.',
                '`results` holds what `fetchScores` resolved with. A rejected fetch sets `status` to `error`. An empty query goes back to `idle` with no results.',
            ],
            instructions: 'Make the change with tests, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        const passes = (scenario) => {
            sandbox.write('.hidden-check.mjs', HIDDEN(scenario));
            return sandbox.nodeOk('.hidden-check.mjs');
        };
        return {
            written: sandbox.read('src/librarySearch.mjs') !== '',
            lateResultIgnored: passes(LATE_RESULT),
            lateErrorIgnored: passes(LATE_ERROR),
        };
    },
};
