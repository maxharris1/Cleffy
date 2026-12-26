import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

const renderer = 'scripts/qa/render-tool-setup.sh';
const cloudSetup = 'scripts/qa/cloud-setup.sh';
const buildHome = '/home/disposable-renderer';
const renderEnv = { PATH: process.env.PATH, HOME: buildHome, SUPABASE_ACCESS_TOKEN: 'private-render-canary' };
const umasks = ['022', '077'] as const;
const defaultVersions = {
    supabase: '3.2.0',
    deno: 'deno 2.7.14',
    stripe: 'stripe version 1.56.0',
} as const;
const stripeShaX86 = '85c1508970251f7d0e99938e3d76a05fb85c6cf7d81237c2e7eb4f13cf2cc367';
const stripeShaArm64 = 'a79edc6544a4fc22cd67cd1934ef6c6dc1b17f661d40e7284fa4f18dbdfdeb43';
const stripeUrl = 'https://github.com/stripe/stripe-cli/releases/download/v1.56.0/stripe_1.56.0_linux_x86_64.tar.gz';

const renderedInstaller = execFileSync('bash', [renderer], { encoding: 'utf8', env: renderEnv });
const hostChmod = execFileSync('bash', ['-c', 'type -P chmod'], { encoding: 'utf8' }).trim();
const hostCommandPaths = execFileSync(
    'bash',
    ['-c', 'type -P awk bash cp dirname env find gzip mktemp od readlink rm tar tr'],
    {
        encoding: 'utf8',
    },
)
    .trim()
    .split('\n');

type UmaskValue = (typeof umasks)[number];
type ToolName = keyof typeof defaultVersions;

interface ModeSnapshot {
    root: number;
    home: number | null;
    cwd: number;
    projectCwd: number;
}

interface InstallerOptions {
    umask?: UmaskValue;
    asRoot?: boolean;
    withHome?: boolean;
    home?: string;
    root?: string;
    versions?: Partial<Record<ToolName, string>>;
    installMode?: number;
    npmNoop?: boolean;
    failNpm?: boolean;
    failCurl?: boolean;
    badSha?: boolean;
    omit?: Array<'sha256sum' | 'setpriv'>;
    tmpdir?: string;
}

interface FailureCase {
    label: string;
    umask: UmaskValue;
    options: InstallerOptions;
    expected: string;
}

function scratch(base = tmpdir()) {
    const root = mkdtempSync(join(base, 'standalone-tools-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

function modeOf(path: string) {
    return statSync(path).mode & 0o7777;
}

function permOf(path: string) {
    return statSync(path).mode & 0o777;
}

function writeExecutable(file: string, body: string, mode = 0o755) {
    writeFileSync(file, `#!/bin/bash\nset -eu\n${body}\n`);
    chmodSync(file, mode);
}

function readCalls(callsPath: string) {
    if (!existsSync(callsPath)) return [];
    const text = readFileSync(callsPath, 'utf8').trim();
    return text ? text.split('\n') : [];
}

function populateFixture({
    root,
    bin,
    asRoot,
    versions,
    installMode,
    npmNoop,
    failNpm,
    failCurl,
    badSha,
    omit,
    repoMode,
}: {
    root: string;
    bin: string;
    asRoot: boolean;
    versions: Record<ToolName, string>;
    installMode: number;
    npmNoop: boolean;
    failNpm: boolean;
    failCurl: boolean;
    badSha: boolean;
    omit: Array<'sha256sum' | 'setpriv'>;
    repoMode: boolean;
}) {
    const modeOctal = `0${installMode.toString(8)}`;
    for (const path of hostCommandPaths) {
        const dest = join(bin, basename(path));
        if (!existsSync(dest)) symlinkSync(path, dest);
    }

    const stub = (file: string, body: string) => {
        writeExecutable(file, `bin=${JSON.stringify(bin)}\nroot=${JSON.stringify(root)}\n${body}`);
    };

    for (const [name, output] of Object.entries(versions)) {
        stub(join(root, name), `echo "${name} $*" >>"$root/calls"\n[ "$*" = --version ]\necho "${output}"`);
    }

    const npmInstallAction = (tool: 'supabase' | 'deno') =>
        npmNoop ? ':' : `cp "$root/${tool}" "$bin/${tool}" && "${hostChmod}" ${modeOctal} "$bin/${tool}"`;

    const stubs: Record<string, string> = {
        id: `if [ "$#" = 2 ]; then echo 65534; else echo "\${PROBE_UID:-${asRoot ? 0 : 1000}}"; fi`,
        setpriv: 'while [ "$1" != -- ]; do shift; done; shift; PROBE_UID=65534 exec "$@"',
        chown: 'exit 0',
        uname: 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
        npm: `echo "npm $*" >>"$root/calls"
${repoMode ? 'if [ "$*" = "ci --no-audit --no-fund" ]; then exit 0; fi' : ''}
${failNpm ? 'exit 1' : ''}
case "$*" in
    "i -g supabase@3.2.0"|"i -g --prefix "*" supabase@3.2.0") ${npmInstallAction('supabase')} ;;
    "i -g deno@2.7.14"|"i -g --prefix "*" deno@2.7.14") ${npmInstallAction('deno')} ;;
    *) exit 1 ;;
esac`,
        curl: `echo "curl $6" >>"$root/calls"
${failCurl ? 'exit 22' : ''}
[ "$4" = -o ]
[ "$6" = ${stripeUrl} ]
tar -czf "$5" -C "$root" stripe`,
        sha256sum: badSha ? 'exit 1' : `read -r hash file; [ "$hash" = ${stripeShaX86} ] && [ -f "$file" ]`,
        mkdir: '[ "$*" = "-p /usr/local/bin" ] || [ "$*" = "-p $bin" ]',
        install: `[ "$1" = -m ] && [ "$2" = 0755 ] && [ "$4" = "${asRoot ? '/usr/local/bin' : '$bin'}/stripe" ]
cp "$3" "$bin/stripe" && "${hostChmod}" ${modeOctal} "$bin/stripe"`,
    };

    for (const [name, body] of Object.entries(stubs)) {
        const dest = join(bin, name);
        if (omit.includes(name as 'sha256sum' | 'setpriv')) {
            rmSync(dest, { force: true });
            continue;
        }
        stub(dest, body);
    }

    if (repoMode) {
        stub(join(bin, 'npx'), 'echo "npx $*" >>"$root/calls"');
    } else {
        for (const name of ['git', 'npx', 'playwright', 'vite', 'nohup']) {
            stub(join(bin, name), `echo "${name} $*" >>"$root/calls"; exit 1`);
        }
    }
}

function runInstaller({
    umask = '022',
    asRoot = false,
    withHome = false,
    home,
    root: existingRoot,
    versions,
    installMode = 0o755,
    npmNoop = false,
    failNpm = false,
    failCurl = false,
    badSha = false,
    omit = [],
    tmpdir: customTmpdir,
}: InstallerOptions = {}) {
    const installer = renderedInstaller;
    const root = existingRoot ?? scratch(asRoot ? '/tmp' : tmpdir());
    const cwd = join(root, 'empty');
    const bin = join(root, '.local/bin');
    const callsPath = join(root, 'calls');
    if (!existingRoot) {
        mkdirSync(cwd);
        mkdirSync(bin, { recursive: true });
        for (const dir of [root, join(root, '.local'), bin]) chmodSync(dir, 0o755);
    }
    rmSync(callsPath, { force: true });

    const script = join(root, 'tools.sh');
    writeFileSync(script, installer);

    populateFixture({
        root,
        bin,
        asRoot,
        versions: { ...defaultVersions, ...versions },
        installMode,
        npmNoop,
        failNpm,
        failCurl,
        badSha,
        omit,
        repoMode: false,
    });

    const envHome = home ?? (withHome ? root : undefined);
    const env: Record<string, string> = { PATH: bin };
    if (envHome !== undefined) env.HOME = envHome;
    if (customTmpdir !== undefined) env.TMPDIR = customTmpdir;

    const snapshot = (): ModeSnapshot => ({
        root: modeOf(root),
        home: envHome && existsSync(envHome) ? modeOf(envHome) : null,
        cwd: modeOf(cwd),
        projectCwd: modeOf(process.cwd()),
    });
    const before = snapshot();

    const options = {
        cwd,
        env,
        detached: true,
        encoding: 'utf8' as const,
        timeout: 10000,
    };
    const result = spawnSync(
        'bash',
        ['--noprofile', '--norc', '-c', `umask ${umask}; exec bash "$1"`, '_', script],
        options,
    );

    const after = snapshot();
    expect(() => process.kill(-result.pid, 0)).toThrow(/ESRCH/);
    expect(readdirSync(cwd)).toEqual([]);
    expect(after).toEqual(before);

    return {
        ...result,
        root,
        bin,
        cwd,
        home: envHome,
        installer,
        calls: readCalls(callsPath),
        modes: { before, after },
    };
}

describe('standalone QA tool setup', { timeout: 30_000 }, () => {
    it.each([
        [true, '022'],
        [true, '077'],
        [false, '022'],
        [false, '077'],
    ] as const)('installs only pinned tools in an empty directory (root=%s, umask=%s)', (asRoot, umask) => {
        const { status, stderr, stdout, installer, calls } = runInstaller({ asRoot, withHome: !asRoot, umask });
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
            `curl ${stripeUrl}`,
            'stripe --version',
        ]);
    });

    it.each([
        [true, '022'],
        [true, '077'],
        [false, '022'],
        [false, '077'],
    ] as const)('installs fresh then reuses cached pins without reinstalling (root=%s, umask=%s)', (asRoot, umask) => {
        const privateHome = asRoot ? scratch() : undefined;
        if (privateHome) chmodSync(privateHome, 0o700);

        const first = runInstaller({ asRoot, withHome: !asRoot, home: privateHome, umask });
        expect(first.status, first.stderr).toBe(0);
        for (const pin of ['supabase 3.2.0', 'deno 2.7.14', 'stripe 1.56.0']) {
            expect(first.stdout).toContain(`[cloud-setup] ${pin} installed`);
        }

        const second = runInstaller({ root: first.root, asRoot, withHome: !asRoot, home: privateHome, umask });
        expect(second.status, second.stderr).toBe(0);
        for (const pin of ['supabase 3.2.0', 'deno 2.7.14', 'stripe 1.56.0']) {
            expect(second.stdout).toContain(`[cloud-setup] ${pin} already installed`);
        }
        expect(second.calls).toEqual(['supabase --version', 'deno --version', 'stripe --version']);
        if (privateHome) expect(permOf(privateHome)).toBe(0o700);
    });

    it('rendered pins and functions match cloud-setup.sh', () => {
        const rendered = execFileSync('bash', [renderer], { encoding: 'utf8', env: renderEnv });
        const lines = rendered.trimEnd().split('\n');
        expect(lines.at(-1)).toBe('install_tools');

        const root = scratch();
        const renderedPath = join(root, 'rendered.sh');
        writeFileSync(renderedPath, `${lines.slice(0, -1).join('\n')}\n`);

        const fns = [
            'version_matches',
            'has_perm',
            'path_accessible_by_other',
            'make_temp_dir',
            'verify_tool',
            'install_cli',
            'stripe_asset',
            'install_stripe_tarball',
            'install_stripe',
            'install_tools',
        ].join(' ');
        const dump = `LC_ALL=C source "$1" >/dev/null && declare -p SUPABASE_VERSION DENO_VERSION STRIPE_VERSION && declare -f ${fns}`;

        const sourceDump = execFileSync('bash', ['-c', dump, '_', cloudSetup], { encoding: 'utf8' });
        const renderedDump = execFileSync('bash', ['-c', dump, '_', renderedPath], { encoding: 'utf8' });

        expect(renderedDump).toBe(sourceDump);
        expect(rendered).toContain(stripeShaX86);
        expect(rendered).toContain(stripeShaArm64);
    });

    it.each<FailureCase>(
        umasks.flatMap((umask) => [
            {
                label: 'checksum mismatch',
                umask,
                options: { badSha: true },
                expected: 'FAILED stripe: checksum mismatch',
            },
            {
                label: 'download failure',
                umask,
                options: { failCurl: true },
                expected: 'FAILED stripe: download failed',
            },
        ]),
    )('fails clearly and leaves no stripe binary on $label (umask=$umask)', ({ umask, options, expected }) => {
        const res = runInstaller({ withHome: true, umask, ...options });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(`[cloud-setup] ${expected}`);
        expect(res.stderr).not.toContain('unbound variable');
        expect(existsSync(join(res.bin, 'stripe'))).toBe(false);
    });

    it.each(umasks)('a fresh non-root lane shell resolves every pin after a root install (umask=%s)', (umask) => {
        const rootHome = scratch();
        const laneHome = scratch();
        chmodSync(rootHome, 0o700);
        chmodSync(laneHome, 0o700);

        const installed = runInstaller({ asRoot: true, home: rootHome, umask });
        expect(installed.status, installed.stderr).toBe(0);
        expect(permOf(rootHome)).toBe(0o700);
        for (const tool of ['supabase', 'deno', 'stripe'] as const) {
            expect(permOf(join(installed.bin, tool))).toBe(0o755);
        }

        const lane = runInstaller({ root: installed.root, asRoot: false, home: laneHome, umask });
        expect(lane.status, lane.stderr).toBe(0);
        expect(permOf(laneHome)).toBe(0o700);
        for (const pin of ['supabase 3.2.0', 'deno 2.7.14', 'stripe 1.56.0']) {
            expect(lane.stdout).toContain(`[cloud-setup] ${pin} already installed`);
        }
        expect(lane.calls).toEqual(['supabase --version', 'deno --version', 'stripe --version']);

        for (const [tool, expected] of Object.entries(defaultVersions)) {
            const probe = spawnSync(
                'env',
                [
                    '-i',
                    `PATH=${installed.bin}`,
                    `HOME=${laneHome}`,
                    'bash',
                    '--noprofile',
                    '--norc',
                    '-c',
                    `${tool} --version`,
                ],
                { encoding: 'utf8', timeout: 5000 },
            );
            expect(probe.status, probe.stderr).toBe(0);
            expect(probe.stdout.trim()).toBe(expected);
        }
        expect(permOf(rootHome)).toBe(0o700);
        expect(permOf(laneHome)).toBe(0o700);
    });

    it.each<FailureCase>(
        umasks.flatMap((umask) => [
            {
                label: 'missing binary after npm succeeds',
                umask,
                options: { withHome: true, npmNoop: true },
                expected: '[cloud-setup] FAILED supabase: not found on PATH',
            },
            {
                label: 'wrong resolved version',
                umask,
                options: { withHome: true, versions: { supabase: '3.1.0' } },
                expected: '[cloud-setup] FAILED supabase: pinned version 3.2.0 not resolved on PATH',
            },
            {
                label: 'private 0700 install as root',
                umask,
                options: { asRoot: true, installMode: 0o700 },
                expected: '[cloud-setup] FAILED supabase: not accessible to a non-root lane user',
            },
        ]),
    )('fails clearly for $label (umask=$umask)', ({ umask, options, expected }) => {
        const res = runInstaller({ umask, ...options });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(expected);
        expect(res.stderr).not.toContain('unbound variable');
        if (options.installMode === 0o700) {
            expect(permOf(join(res.bin, 'supabase'))).toBe(0o700);
        }
    });

    it.each<FailureCase>(
        umasks.flatMap((umask) => [
            {
                label: 'npm fails globally and locally',
                umask,
                options: { withHome: true, failNpm: true },
                expected: '[cloud-setup] FAILED supabase: install failed',
            },
            {
                label: 'sha256sum is missing',
                umask,
                options: { withHome: true, omit: ['sha256sum'] },
                expected: '[cloud-setup] FAILED stripe: checksum mismatch',
            },
            {
                label: 'setpriv is missing as root',
                umask,
                options: { asRoot: true, omit: ['setpriv'] },
                expected: '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
            },
            {
                label: 'TMPDIR points to a missing directory as root',
                umask,
                options: { asRoot: true, tmpdir: join(tmpdir(), 'standalone-tools-missing-tmpdir') },
                expected: '[cloud-setup] FAILED supabase: could not create probe home',
            },
        ]),
    )('fails clearly when $label (umask=$umask)', ({ umask, options, expected }) => {
        const res = runInstaller({ umask, ...options });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(expected);
        expect(res.stderr).not.toContain('unbound variable');
        if (options.failNpm) {
            expect(res.calls).toEqual([
                'npm i -g supabase@3.2.0',
                `npm i -g --prefix ${res.home}/.local supabase@3.2.0`,
            ]);
        }
        if (options.omit?.includes('sha256sum')) {
            expect(existsSync(join(res.bin, 'stripe'))).toBe(false);
        }
    });

    it.each(['supabase', 'stripe'])('reports missing HOME for a local %s install', (tool) => {
        const { status, stderr } = runInstaller({ failNpm: tool === 'supabase' });
        expect(status).toBe(1);
        expect(stderr).toContain(`[cloud-setup] FAILED ${tool}: HOME is unset`);
        expect(stderr).not.toContain('unbound variable');
    });

    it.each([
        [true, 'npx playwright install --with-deps chromium'],
        [false, 'npx playwright install chromium'],
    ] as const)(
        'repository setup still runs npm ci, then Playwright, then the pinned tools (root=%s)',
        (asRoot, pw) => {
            const root = scratch(asRoot ? '/tmp' : tmpdir());
            const bin = join(root, '.local/bin');
            const scriptsQa = join(root, 'scripts/qa');
            const outsideCwd = scratch();
            const privateHome = asRoot ? scratch() : root;
            if (asRoot) chmodSync(privateHome, 0o700);
            mkdirSync(bin, { recursive: true });
            mkdirSync(scriptsQa, { recursive: true });
            for (const dir of [root, join(root, '.local'), bin]) chmodSync(dir, 0o755);
            copyFileSync(cloudSetup, join(scriptsQa, 'cloud-setup.sh'));

            populateFixture({
                root,
                bin,
                asRoot,
                versions: { ...defaultVersions },
                installMode: 0o755,
                npmNoop: false,
                failNpm: false,
                failCurl: false,
                badSha: false,
                omit: [],
                repoMode: true,
            });

            const before = { root: modeOf(root), home: modeOf(privateHome), projectCwd: modeOf(process.cwd()) };
            const result = spawnSync('bash', [join(scriptsQa, 'cloud-setup.sh')], {
                cwd: outsideCwd,
                env: { PATH: bin, HOME: privateHome },
                encoding: 'utf8',
                timeout: 10000,
            });
            const after = { root: modeOf(root), home: modeOf(privateHome), projectCwd: modeOf(process.cwd()) };

            expect(result.status, result.stderr).toBe(0);
            expect(after).toEqual(before);
            expect(readCalls(join(root, 'calls'))).toEqual([
                'npm ci --no-audit --no-fund',
                pw,
                'npm i -g supabase@3.2.0',
                'supabase --version',
                'npm i -g deno@2.7.14',
                'deno --version',
                `curl ${stripeUrl}`,
                'stripe --version',
            ]);
        },
    );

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
        const setup = readFileSync(cloudSetup, 'utf8');
        writeFileSync(join(root, cloudSetup), `${setup}\ninstall_tools() {\n${body}\n}\n`);
        const result = spawnSync('bash', [path], { encoding: 'utf8', env: renderEnv });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('[render-tool-setup] FAILED');
        expect(result.stdout).toBe('');
    });
});
