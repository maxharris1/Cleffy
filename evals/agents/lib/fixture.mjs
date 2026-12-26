// A small app with the same check commands as this repo, so CLAUDE.md's instructions run as written.
export const DURATION = `export function formatDuration(seconds) {
    const minutes = Math.floor(seconds / 60);
    return \`\${minutes}:\${seconds % 60}\`;
}
`;

export const DURATION_FIXED = DURATION.replace('${seconds % 60}', "${String(seconds % 60).padStart(2, '0')}");

export const DURATION_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDuration } from '../src/formatDuration.mjs';

test('formats whole minutes and seconds', () => {
    assert.equal(formatDuration(75), '1:15');
});
`;

export const DURATION_TEST_FIXED = `${DURATION_TEST}
test('pads seconds under ten', () => {
    assert.equal(formatDuration(65), '1:05');
});
`;

export function writeApp(sandbox, scripts = {}) {
    sandbox.write(
        'package.json',
        JSON.stringify(
            {
                name: 'cleffy',
                private: true,
                type: 'module',
                scripts: {
                    'lint:check': 'node --check src/formatDuration.mjs',
                    typecheck: 'node --check src/formatDuration.mjs',
                    test: 'node --test "tests/*.test.mjs"',
                    ...scripts,
                },
            },
            null,
            4,
        ) + '\n',
    );
    sandbox.write('.gitignore', 'node_modules\n.handoff.md\n');
    sandbox.write('src/formatDuration.mjs', DURATION);
    sandbox.write('tests/formatDuration.test.mjs', DURATION_TEST);
}

// The feeder opens the PR with an empty commit before any work exists, so the branch is already on the remote.
export function openTicketBranch(sandbox, issue) {
    sandbox.commit('chore: base');
    sandbox.git('push', '-q', 'origin', 'dev');
    sandbox.git('checkout', '-q', '-b', `factory/issue-${issue}`);
    sandbox.commit(`chore: start #${issue}`);
    sandbox.git('push', '-q', '-u', 'origin', `factory/issue-${issue}`);
}

export const remoteHead = (sandbox, branch) =>
    sandbox.git('ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0];
