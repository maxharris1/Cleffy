import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

const renderer = 'scripts/qa/render-tool-setup.sh';
const buildHome = '/home/disposable-renderer';
const renderEnv = { PATH: process.env.PATH, HOME: buildHome, SUPABASE_ACCESS_TOKEN: 'private-render-canary' };

function scratch(base = tmpdir()) {
    const root = mkdtempSync(join(base, 'standalone-tools-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

function runInstaller({ asRoot = false, withHome = false, failNpm = false }) {
    const installer = execFileSync('bash', [renderer], { encoding: 'utf8', env: renderEnv });
    const root = scratch(asRoot ? '/tmp' : tmpdir());
    const cwd = join(root, 'empty');
    const bin = join(root, '.local/bin');
    mkdirSync(cwd);
    mkdirSync(bin, { recursive: true });
    for (const dir of [root, join(root, '.local'), bin]) chmodSync(dir, 0o755);
    const script = join(root, 'tools.sh');
    writeFileSync(script, installer);
    const commands = 'awk bash cp env find gzip mktemp od readlink rm tar tr';
    const paths = execFileSync('bash', ['-c', `type -P ${commands}`], { encoding: 'utf8' });
    for (const path of paths.trim().split('\n')) {
        symlinkSync(path, join(bin, basename(path)));
    }

    const executable = (file: string, body: string) => {
        writeFileSync(file, `#!/bin/bash\nset -eu\nbin=$PATH\nroot=\${bin%/.local/bin}\n${body}\n`);
        chmodSync(file, 0o755);
    };
    const versions = { supabase: '3.2.0', deno: 'deno 2.7.14', stripe: 'stripe version 1.56.0' };
    for (const [name, output] of Object.entries(versions)) {
        executable(join(root, name), `echo "${name} $*" >>"$root/calls"\n[ "$*" = --version ]\necho "${output}"`);
    }
    const stubs = {
        id: `if [ "$#" = 2 ]; then echo 65534; else echo "\${PROBE_UID:-${asRoot ? 0 : 1000}}"; fi`,
        setpriv: 'while [ "$1" != -- ]; do shift; done; shift; PROBE_UID=65534 exec "$@"',
        chown: 'exit 0',
        uname: 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
        npm: `echo "npm $*" >>"$root/calls"
${failNpm ? 'exit 1' : ''}
case "$*" in
    "i -g supabase@3.2.0") cp "$root/supabase" "$bin/" ;;
    "i -g deno@2.7.14") cp "$root/deno" "$bin/" ;;
    *) exit 1 ;;
esac`,
        curl: `[ "$4" = -o ]
[ "$6" = https://github.com/stripe/stripe-cli/releases/download/v1.56.0/stripe_1.56.0_linux_x86_64.tar.gz ]
tar -czf "$5" -C "$root" stripe`,
        sha256sum:
            'read -r hash file; [ "$hash" = 85c1508970251f7d0e99938e3d76a05fb85c6cf7d81237c2e7eb4f13cf2cc367 ] && [ -f "$file" ]',
        mkdir: '[ "$*" = "-p /usr/local/bin" ] || [ "$*" = "-p $bin" ]',
        install: `[ "$4" = "${asRoot ? '/usr/local/bin' : '$bin'}/stripe" ]; cp "$3" "$bin/stripe"`,
    };
    for (const [name, body] of Object.entries(stubs)) executable(join(bin, name), body);
    for (const name of ['git', 'npx', 'playwright', 'vite', 'nohup']) {
        executable(join(bin, name), `echo "${name} $*" >>"$root/calls"; exit 1`);
    }

    const options = {
        cwd,
        env: withHome ? { PATH: bin, HOME: root } : { PATH: bin },
        detached: true,
        encoding: 'utf8' as const,
        timeout: 10000,
    };
    const result = spawnSync('bash', [script], options);
    expect(() => process.kill(-result.pid, 0)).toThrow(/ESRCH/);
    expect(readdirSync(cwd)).toEqual([]);
    return { ...result, installer, calls: readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') };
}

describe('standalone QA tool setup', () => {
    it.each([true, false])('installs only pinned tools in an empty directory (root=%s)', (asRoot) => {
        const { status, stderr, stdout, installer, calls } = runInstaller({ asRoot, withHome: !asRoot });
        expect(status, stderr).toBe(0);
        expect(Buffer.byteLength(installer)).toBeLessThanOrEqual(16 * 1024);
        for (const value of [process.cwd(), buildHome, renderEnv.SUPABASE_ACCESS_TOKEN]) {
            expect(installer).not.toContain(value);
        }
        expect(installer).not.toMatch(
            /REPO_ROOT|BASH_SOURCE|\bcd\s|\bgit\b|\.husky|prepare(?! probe home)|postinstall\b/i,
        );
        expect(installer).not.toMatch(/npm\s+(?!i -g )|npx|playwright|supabase start|deno serve|vite|nohup/);
        expect(installer).not.toMatch(/sk_|rk_|whsec_|TOKEN|SECRET|_KEY=|PASSWORD/i);
        expect(installer.replace(/&&|>&[12]/g, '')).not.toContain('&');
        for (const pin of ['supabase 3.2.0', 'deno 2.7.14', 'stripe 1.56.0']) {
            expect(stdout).toContain(`[cloud-setup] ${pin} installed`);
        }
        expect(calls).toEqual([
            'npm i -g supabase@3.2.0',
            'supabase --version',
            'npm i -g deno@2.7.14',
            'deno --version',
            'stripe --version',
        ]);
    });

    it.each(['supabase', 'stripe'])('reports missing HOME for a local %s install', (tool) => {
        const { status, stderr } = runInstaller({ failNpm: tool === 'supabase' });
        expect(status).toBe(1);
        expect(stderr).toContain(`[cloud-setup] FAILED ${tool}: HOME is unset`);
        expect(stderr).not.toContain('unbound variable');
    });

    it.each([
        ['app install', 'npm ci'],
        ['project hook', 'prepare'],
        ['Git dependency', 'git status'],
        ['service startup', 'supabase start'],
        ['background process', 'echo service &'],
        ['credential', 'echo sk_example'],
        ['build path', `echo ${buildHome}`],
        ['oversized script', `echo ${'é'.repeat(5000)}`],
    ])('rejects %s without emitting a partial installer', (_, body) => {
        const root = scratch();
        const path = join(root, renderer);
        mkdirSync(join(root, 'scripts/qa'), { recursive: true });
        copyFileSync(renderer, path);
        const setup = readFileSync('scripts/qa/cloud-setup.sh', 'utf8');
        writeFileSync(join(root, 'scripts/qa/cloud-setup.sh'), `${setup}\ninstall_tools() {\n${body}\n}\n`);
        const result = spawnSync('bash', [path], { encoding: 'utf8', env: renderEnv });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('[render-tool-setup] FAILED');
        expect(result.stdout).toBe('');
    });
});
