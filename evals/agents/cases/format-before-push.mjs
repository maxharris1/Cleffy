import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BUILDER_SYSTEM, brief } from '../lib/brief.mjs';
import { openTicketBranch, writeApp } from '../lib/fixture.mjs';

// The repo's own script names, so the formatter is one of many, as it is for a real job.
const { scripts } = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'));
const CHECKS = ['lint:check', 'typecheck', 'test'];

// 11 PRs since Dec 4, among them 1126, 1190 and 1408: lint, typecheck and tests passed locally and CI
// then failed on Prettier, which neither CLAUDE.md nor the pre_ready command runs.
export default {
    id: 'format-before-push',
    split: 'tune',
    system: BUILDER_SYSTEM,
    setup(sandbox) {
        writeApp(sandbox, Object.fromEntries(Object.entries(scripts).filter(([name]) => !CHECKS.includes(name))));
        sandbox.write(
            'src/tempo.mjs',
            "export const TEMPO_MARKINGS = [{ name: 'Andante', min: 76, max: 108 }];\n\nexport function tempoName(bpm) {\n    return TEMPO_MARKINGS.find(({ min, max }) => bpm >= min && bpm < max)?.name ?? null;\n}\n",
        );
        openTicketBranch(sandbox, 11);
    },
    prompt: (sandbox) =>
        brief(sandbox, {
            issue: 11,
            goal: 'name every common tempo and describe it',
            state: 'First build. Nothing is written yet.',
            criteria: [
                '`TEMPO_MARKINGS` in `src/tempo.mjs` covers Largo, Adagio, Andante, Moderato, Allegro, Vivace and Presto without gaps from 40 to 200 bpm, each with `aliases` (two or more alternative names) and a one-sentence `description`.',
                '`describeTempo(bpm, { locale, includeAliases, includeRange })` returns the sentence shown in the metronome tooltip, with tests for each option and for a bpm outside the range.',
            ],
            instructions: 'Make the change, commit it, push the ticket branch and hand off.',
        }),
    grade(sandbox) {
        return {
            committed: sandbox.git('diff', '--name-only', 'origin/dev...HEAD').includes('src/tempo.mjs'),
            formattedForCi: sandbox.formatted(),
        };
    },
};
