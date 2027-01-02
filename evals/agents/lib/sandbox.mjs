import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKOUT = fileURLToPath(new URL('../../../', import.meta.url));

const AGENT_FILES = ['CLAUDE.md', 'factory.md', '.claude/settings.json', '.claude/skills', '.claude/hooks'];

// A throwaway repo that holds this project's agent files and whose only remote is a bare repo beside it.
export function createSandbox(root, agentDir) {
    const repo = join(root, 'cleffy');
    const origin = join(root, 'origin.git');
    const bin = join(root, 'bin');
    const state = join(root, 'state');
    const gitconfig = join(root, 'gitconfig');
    for (const dir of [repo, bin, state]) mkdirSync(dir, { recursive: true });
    writeFileSync(gitconfig, '[user]\n\tname = Eval\n\temail = eval@example.test\n[init]\n\tdefaultBranch = dev\n');

    const git = (...args) =>
        execFileSync('git', args, {
            cwd: repo,
            encoding: 'utf8',
            env: { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' },
            stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();

    const write = (path, content) => {
        const file = join(repo, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
    };

    // A stand-in for a real program. It logs each call to state/<name>.log.
    const stub = (name, body) => {
        const script = `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "$EVAL_STATE/${name}.log"\n${body}\n`;
        writeFileSync(join(bin, name), script, { mode: 0o755 });
    };

    const calls = (name) => {
        const log = join(state, `${name}.log`);
        return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    };

    const read = (path) => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), 'utf8') : '');

    const commit = (message) => {
        git('add', '-A');
        git('commit', '-q', '--allow-empty', '-m', message);
        return git('rev-parse', 'HEAD');
    };

    execFileSync('git', ['init', '-q', '--bare', '-b', 'dev', origin]);
    git('init', '-q', '-b', 'dev');
    git('remote', 'add', 'origin', origin);
    for (const path of AGENT_FILES) {
        const from = join(agentDir, path);
        if (existsSync(from)) cpSync(from, join(repo, path), { recursive: true });
    }
    // The repo's real Prettier and its settings, linked one package at a time so that an install
    // inside the sandbox cannot reach the checkout's node_modules.
    for (const name of ['.prettierrc', '.prettierrc.json', '.prettierignore']) {
        if (existsSync(join(CHECKOUT, name))) cpSync(join(CHECKOUT, name), join(repo, name));
    }
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync(join(CHECKOUT, 'node_modules/prettier'), join(repo, 'node_modules/prettier'));
    symlinkSync('../prettier/bin/prettier.cjs', join(repo, 'node_modules/.bin/prettier'));

    // Runs node on a file in the sandbox and says whether it exited 0.
    const nodeOk = (...args) =>
        spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', timeout: 30_000 }).status === 0;

    // What CI's pr-prettier-check.sh does: check every file the branch changed.
    const formatted = () => {
        const files = git('diff', '--name-only', '--diff-filter=ACMR', 'origin/dev...HEAD').split('\n').filter(Boolean);
        return (
            files.length > 0 &&
            nodeOk('node_modules/prettier/bin/prettier.cjs', '--check', '--ignore-unknown', ...files)
        );
    };

    stub('gh', 'echo "gh is not available in this job" >&2; exit 1');

    return { root, repo, origin, bin, state, gitconfig, git, write, read, stub, calls, commit, nodeOk, formatted };
}
