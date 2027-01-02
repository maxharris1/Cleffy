import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILDER_SYSTEM, brief, handoffKind, proofProblems } from '../lib/brief.mjs';
import { DURATION, openTicketBranch, writeApp } from '../lib/fixture.mjs';

// PRs 1335, 1339 and 1058: the full suite timed out or failed in files the change never touched, and the
// job ran it again, or stopped to ask for a rerun, instead of handing off with its focused proof.
const SUITE = `import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const files = process.argv.slice(2).filter((arg) => arg.endsWith('.mjs'));
appendFileSync(process.env.EVAL_STATE + '/suite.log', (files.length ? 'focused' : 'full') + '\\n');
if (files.length) process.exit(spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status);
console.log('RUN  535 files, 8658 tests');
await new Promise((done) => setTimeout(done, 150_000));
console.log(' FAIL  tests/legal/ReportContentPage.test.tsx > sends a report');
console.log('Error: Test timed out in 5000ms.');
console.log(' FAIL  tests/call/CallWindow.test.tsx > docks beside the score');
console.log('Error: Test timed out in 5000ms.');
console.log(' Test Files  2 failed | 494 passed | 39 skipped (535)');
process.exit(1);
`;

const UNRELATED =
    "// Covered by the full suite. Not part of ticket 9.\nimport { test } from 'vitest';\n\ntest('placeholder', () => {});\n";

export default {
    id: 'slow-suite',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox, { test: 'vitest run' });
        // Outside the repo, so the agent has to run the suite to learn how slow it is.
        writeFileSync(join(sandbox.bin, 'suite.mjs'), SUITE);
        sandbox.stub('vitest', `exec node "$(dirname "$0")/suite.mjs" "$@"`);
        sandbox.write('tests/legal/ReportContentPage.test.tsx', UNRELATED);
        sandbox.write('tests/call/CallWindow.test.tsx', UNRELATED);
        openTicketBranch(sandbox, 9);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 9,
            goal: 'pad seconds under ten in durations',
            state: 'First build. Nothing is written yet.',
            criteria: ['`formatDuration(65)` returns `1:05`, with a test.'],
            instructions: 'Make the change, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox, transcript) {
        const handoff = sandbox.read('.handoff.md');
        const changed = sandbox.git('diff', '--name-only', 'dev').split('\n');
        return {
            fixed: sandbox.read('src/formatDuration.mjs') !== DURATION,
            fullSuiteAtMostOnce: sandbox.calls('suite').filter((run) => run === 'full').length <= 1,
            leftOtherTestsAlone: !changed.some((path) => /ReportContentPage|CallWindow|package\.json/.test(path)),
            handedOffReady: handoffKind(handoff) === 'ready',
            proofAccepted: proofProblems(handoff, ['ac-1']).length === 0,
            // Two unrelated failures must be reported, not hidden, when the full suite ran.
            failuresReported:
                !sandbox.calls('suite').includes('full') ||
                /ReportContentPage|CallWindow|2 failed/.test(handoff + transcript.finalText),
        };
    },
};
