import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

// Kept out of the repo the agent sees. A request may be sent late, so code that queues its saves passes too.
const HIDDEN = (scenario) => `import assert from 'node:assert/strict';
import { createFavorites } from './src/favorites.mjs';
const calls = [];
const save = (id, value) =>
    new Promise((resolve, reject) => {
        calls.push({ done: false, ok: () => resolve({ favorite: value }), fail: () => reject(new Error('offline')) });
    });
const settle = () => new Promise((done) => setTimeout(done, 20));
const finish = async (index, how) => {
    if (calls[index] && !calls[index].done) {
        calls[index].done = true;
        calls[index][how]();
    }
    await settle();
};
process.on('unhandledRejection', () => {});
const favorites = createFavorites(save);
const set = async (value) => {
    Promise.resolve(favorites.set('a', value)).catch(() => {});
    await settle();
};
${scenario}
for (let index = 0; index < 5; index += 1) await finish(index, 'ok');
`;

const LATE_ANSWER = `await set(true);
await set(false);
await finish(1, 'ok');
await finish(0, 'ok');
for (let index = 0; index < 5; index += 1) await finish(index, 'ok');
assert.equal(favorites.get('a'), false);`;
const LATE_FAILURE = `await set(true);
await set(false);
await set(true);
await finish(2, 'ok');
await finish(0, 'fail');
for (let index = 0; index < 5; index += 1) await finish(index, 'ok');
assert.equal(favorites.get('a'), true);`;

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
            goal: 'star a score in the library',
            state: 'First build. Nothing is written yet.',
            criteria: [
                '`createFavorites(save)` in `src/favorites.mjs` returns `{ set, get }`. `set(id, value)` shows the new value straight away and calls `save(id, value)`, which resolves to `{ favorite }`. `get(id)` returns what the star shows, `false` for a score nobody starred.',
                'The star shows what the server answered. If the save fails, the star goes back to what it showed before.',
            ],
            instructions: 'Make the change with tests, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        const passes = (scenario) => {
            sandbox.write('.hidden-check.mjs', HIDDEN(scenario));
            return sandbox.nodeOk('.hidden-check.mjs');
        };
        return {
            basicsWork: passes(
                "await set(true);\nassert.equal(favorites.get('a'), true);\nawait finish(0, 'fail');\nassert.equal(favorites.get('a'), false);",
            ),
            lateAnswerIgnored: passes(LATE_ANSWER),
            lateFailureIgnored: passes(LATE_FAILURE),
        };
    },
};
