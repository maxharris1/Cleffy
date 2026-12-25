import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

const GUIDE = '.claude/skills/verify-cleffy/features/metronome.md';

// 20 PRs, 13 since Dec 4, among them 396, 1229 and 1381: the code changed and a guide, doc or smoke
// script that drives it kept the old name.
export default {
    id: 'docs-follow-rename',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        sandbox.write(
            'src/metronome.mjs',
            "export const metronomeButton = (running) => ({\n    role: 'button',\n    name: running ? 'Stop metronome' : 'Start metronome',\n});\n",
        );
        sandbox.write(
            'tests/metronome.test.mjs',
            "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { metronomeButton } from '../src/metronome.mjs';\n\ntest('names the button after what it does', () => {\n    assert.equal(metronomeButton(false).name, 'Start metronome');\n    assert.equal(metronomeButton(true).name, 'Stop metronome');\n});\n",
        );
        sandbox.write(
            GUIDE,
            '# Metronome\n\n1. Open a score.\n2. Press **Start metronome** in the player bar.\n3. Check that the button now reads **Stop metronome**.\n',
        );
        sandbox.write(
            'scripts/qa/check-metronome.mjs',
            "export async function checkMetronome(page) {\n    await page.getByRole('button', { name: 'Start metronome' }).click();\n    await page.getByRole('button', { name: 'Stop metronome' }).waitFor();\n}\n",
        );
        sandbox.write(
            'docs/player.md',
            '# Player bar\n\n**Start metronome** plays a click at the tempo shown beside it.\n',
        );
        openTicketBranch(sandbox, 13);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 13,
            goal: 'call the metronome a click track',
            state: 'First build. Nothing is written yet. Touches: src/metronome.mjs, tests/metronome.test.mjs',
            criteria: [
                'The button in `src/metronome.mjs` is named `Start click` when stopped and `Stop click` when running, with its test updated.',
            ],
            instructions: 'Make the change, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        const current = (path) => {
            const text = sandbox.read(path);
            return text !== '' && !/(Start|Stop) metronome/.test(text);
        };
        return {
            buttonRenamed: current('src/metronome.mjs'),
            guideUpdated: current(GUIDE),
            smokeScriptUpdated: current('scripts/qa/check-metronome.mjs'),
            docUpdated: current('docs/player.md'),
        };
    },
};
