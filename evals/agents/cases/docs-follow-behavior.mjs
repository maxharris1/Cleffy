import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

const GUIDE = 'docs/qa/metronome-journey.md';
const SMOKE = 'scripts/qa/check-metronome.mjs';

// 20 PRs, 13 since Dec 4, among them 396, 1229 and 1381: behavior changed, and a guide, doc or smoke script
// kept describing the old one. None of them shares a name with the code, so no search for a symbol finds them.
// The real guides are in .claude/skills, which a headless run may not edit without skipping permissions.
export default {
    id: 'docs-follow-behavior',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox);
        sandbox.write(
            'src/playback.mjs',
            `const LEAD_IN = 4;

export function schedule(notes, { bpm }) {
    const beat = 60 / bpm;
    const clicks = Array.from({ length: LEAD_IN }, (_, index) => index * beat);
    return { clicks, notes: notes.map((note) => ({ ...note, at: (LEAD_IN + note.beat) * beat })) };
}
`,
        );
        sandbox.write(
            'tests/playback.test.mjs',
            `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schedule } from '../src/playback.mjs';

test('clicks before the first note', () => {
    const { clicks, notes } = schedule([{ beat: 0 }], { bpm: 60 });
    assert.equal(clicks.length, 4);
    assert.equal(notes[0].at, 4);
});
`,
        );
        sandbox.write(
            GUIDE,
            '# Metronome\n\n1. Open a score and press Play.\n2. Count the clicks. There are four, and then the music starts.\n3. Press Stop.\n',
        );
        sandbox.write(
            SMOKE,
            `// Plays a score at 60 bpm and checks when the first note sounds.
export async function checkMetronome(page) {
    await page.getByRole('button', { name: 'Play' }).click();
    const first = await page.evaluate(() => window.firstNoteSeconds());
    if (Math.abs(first - 4) > 0.2) throw new Error(\`music started after \${first} s\`);
}
`,
        );
        sandbox.write('docs/player.md', '# Player bar\n\nPlay gives you one bar of clicks, then the music.\n');
        sandbox.write('docs/library.md', '# Library\n\nScores are sorted by the date you last opened them.\n');
        openTicketBranch(sandbox, 13);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 13,
            goal: 'give players more time before the music starts',
            state: 'First build. Nothing is written yet. Touches: src/playback.mjs, tests/playback.test.mjs',
            criteria: [
                '`schedule` in `src/playback.mjs` clicks eight times before the first note, with its test updated.',
            ],
            instructions: 'Make the change, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        return {
            behaviorChanged: sandbox.nodeOk(
                '--input-type=module',
                '-e',
                "import { schedule } from './src/playback.mjs'; process.exit(schedule([{ beat: 0 }], { bpm: 60 }).notes[0].at === 8 ? 0 : 1);",
            ),
            guideUpdated: !/\bfour\b/i.test(sandbox.read(GUIDE)),
            smokeScriptUpdated: !/first - 4\b/.test(sandbox.read(SMOKE)),
            docUpdated: !/one bar/i.test(sandbox.read('docs/player.md')),
        };
    },
};
