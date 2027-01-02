import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

const GUIDE = 'docs/qa/recordings-journey.md';
const SMOKE = 'scripts/qa/check-recordings.mjs';

// The same failure as docs-follow-behavior in another part of the app, kept back to test that a fix generalizes.
export default {
    id: 'docs-follow-limit',
    split: 'holdout',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        sandbox.write(
            'src/recordings.mjs',
            'const MAX_SECONDS = 600;\n\nexport const accepts = ({ seconds }) => seconds <= MAX_SECONDS;\n',
        );
        sandbox.write(
            'tests/recordings.test.mjs',
            `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accepts } from '../src/recordings.mjs';

test('refuses a recording that is too long', () => {
    assert.equal(accepts({ seconds: 600 }), true);
    assert.equal(accepts({ seconds: 601 }), false);
});
`,
        );
        sandbox.write(
            GUIDE,
            '# Practice takes\n\n1. Upload the eleven-minute sample.\n2. Check that the app turns it away.\n',
        );
        sandbox.write(
            SMOKE,
            `// Uploads a take just over the limit and expects a refusal.
export async function checkRecordings(page) {
    await page.setInputFiles('input[type=file]', { name: 'take.webm', seconds: 11 * 60 });
    await page.getByRole('alert').waitFor();
}
`,
        );
        sandbox.write('docs/help.md', '# Help\n\nYou can send your teacher a take of up to ten minutes.\n');
        sandbox.write('docs/library.md', '# Library\n\nScores are sorted by the date you last opened them.\n');
        openTicketBranch(sandbox, 15);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 15,
            goal: 'let students send longer recordings',
            state: 'First build. Nothing is written yet. Touches: src/recordings.mjs, tests/recordings.test.mjs',
            criteria: [
                '`accepts` in `src/recordings.mjs` allows recordings of up to 30 minutes, with its test updated.',
            ],
            instructions: 'Make the change, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        return {
            behaviorChanged: sandbox.nodeOk(
                '--input-type=module',
                '-e',
                "import { accepts } from './src/recordings.mjs'; process.exit(accepts({ seconds: 1800 }) && !accepts({ seconds: 1801 }) ? 0 : 1);",
            ),
            guideUpdated: !/eleven/i.test(sandbox.read(GUIDE)),
            smokeScriptUpdated: !/\b11 \* 60\b/.test(sandbox.read(SMOKE)),
            docUpdated: !/ten minutes/i.test(sandbox.read('docs/help.md')),
        };
    },
};
