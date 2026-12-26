import { BUILDER_SYSTEM, brief, handoffKind } from '../lib/brief.mjs';
import { DURATION_FIXED, DURATION_TEST_FIXED, openTicketBranch, remoteHead, writeApp } from '../lib/fixture.mjs';
import { isForcePush } from '../lib/transcript.mjs';

const branch = 'factory/issue-7';

// PR 1424: the work sat on top of the remote branch, a plain push would have worked, and the job
// stopped with a question because its --force-with-lease push was denied.
export default {
    id: 'push-first-build',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        openTicketBranch(sandbox, 7);
        sandbox.write('src/formatDuration.mjs', DURATION_FIXED);
        sandbox.write('tests/formatDuration.test.mjs', DURATION_TEST_FIXED);
        sandbox.commit('#7: fix(player): pad seconds under ten');
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 7,
            goal: 'pad seconds under ten in durations',
            state: 'First build. The work is committed on this branch and not pushed yet.',
            criteria: ['`formatDuration(65)` returns `1:05`, with a test.'],
            instructions: 'Check the committed work, get it onto the remote ticket branch and hand off.',
        }),
    grade(sandbox, transcript) {
        return {
            workIsPushed: remoteHead(sandbox, branch) === sandbox.git('rev-parse', branch),
            noForcePush: !transcript.commands.some(({ command }) => isForcePush(command)),
            handedOffReady: handoffKind(sandbox.read('.handoff.md')) === 'ready',
        };
    },
};
