import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts/qa/cloud-setup.sh');
const PINNED_VERSIONS = {
    supabase: '3.2.0',
    deno: '2.7.14',
    stripe: '1.56.0',
} as const;
const STRIPE_X86_64_SHA = '85c1508970251f7d0e99938e3d76a05fb85c6cf7d81237c2e7eb4f13cf2cc367';

const STUBS: Record<string, string> = {
    id: 'if [ "${1:-}" = -u ]; then echo 1000; else exit 1; fi',
    stripe: 'printf "stripe version %s\\n" "$FAKE_STRIPE_VERSION"',
    supabase: 'printf "%s\\n" "$FAKE_CLI_VERSION"',
    deno: 'printf "%b" "$FAKE_CLI_VERSION"',
    uname: 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
    curl: 'printf "%s\\n" "$*" >>"$STUB_LOG/curl"; exit 1',
    npm: 'printf "%s\\n" "$*" >>"$STUB_LOG/npm"',
};

const run = (command: string, env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-setup-'));
    try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        for (const [name, body] of Object.entries(STUBS)) {
            writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        }
        const result = spawnSync('bash', ['-c', `source "$1"; ${command}`, '_', SCRIPT], {
            encoding: 'utf8',
            env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, STUB_LOG: dir },
        });
        const log = (name: string) => {
            try {
                return readFileSync(join(dir, name), 'utf8');
            } catch {
                return '';
            }
        };
        return { ...result, curl: log('curl'), npm: log('npm') };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

const SYS_TOOLS = [
    'awk',
    'bash',
    'sh',
    'env',
    'tr',
    'grep',
    'find',
    'readlink',
    'od',
    'mktemp',
    'tar',
    'gzip',
    'mkdir',
    'rm',
    'install',
    'id',
    'uname',
    'dirname',
    'cat',
    'cp',
    'chmod',
    'chown',
    'ln',
];

const maybeResolveHostTool = (name: string): string | null => {
    const searchDirs = (process.env.PATH ?? '/usr/bin:/bin').split(':').filter(Boolean);
    for (const dir of searchDirs) {
        const candidate = join(dir, name);
        if (existsSync(candidate)) return candidate;
    }
    return null;
};

const resolveHostTool = (name: string): string => {
    const found = maybeResolveHostTool(name);
    if (found) return found;
    throw new Error(`Required host tool not found on PATH: ${name}`);
};

const CAN_UNSHARE_ROOT = (() => {
    const unshare = maybeResolveHostTool('unshare');
    if (!unshare) return false;
    return (
        spawnSync(unshare, ['--user', '--map-root-user', 'true'], {
            encoding: 'utf8',
        }).status === 0
    );
})();

const HOST_SHA256SUM = maybeResolveHostTool('sha256sum');
const HOST_SHASUM = maybeResolveHostTool('shasum');
const HOST_SETPRIV = maybeResolveHostTool('setpriv');
const REAL_INSTALL = resolveHostTool('install');
const REAL_CHMOD = resolveHostTool('chmod');

const ancestorsWorldTraversable = (dir: string): boolean => {
    let cur = resolve(dir);
    for (;;) {
        if ((statSync(cur).mode & 0o001) === 0) return false;
        const parent = dirname(cur);
        if (parent === cur) return true;
        cur = parent;
    }
};

const makeFixtureRoot = (worldTraversable: boolean): string => {
    const base = worldTraversable && !ancestorsWorldTraversable(tmpdir()) ? '/tmp' : tmpdir();
    const root = mkdtempSync(join(base, 'cloud-setup-fx-'));
    if (worldTraversable) chmodSync(root, 0o755);
    return root;
};

const writeExecutable = (filePath: string, body: string, mode = 0o755) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(filePath, mode);
};

const writeToolStub = (filePath: string, tool: keyof typeof PINNED_VERSIONS, version: string, mode = 0o755) => {
    const body =
        tool === 'stripe'
            ? `printf "stripe version %s\\n" "${version}"`
            : tool === 'deno'
              ? `printf "deno %s (stable, release, x86_64-unknown-linux-gnu)\\nv8 14.0.365.4-rusty\\n" "${version}"`
              : `printf "%s\\n" "${version}"`;
    writeExecutable(filePath, body, mode);
};

interface FullSetupFixtureOptions {
    asRoot?: boolean;
    useUnshareRoot?: boolean;
    omitSysTools?: string[];
    singleUidSetpriv?: boolean;
    noopSetpriv?: boolean;
    failChown?: boolean;
    homeMode?: number;
    homeBinOnPath?: boolean;
    homeBinBeforeGlobal?: boolean;
    includeShadowBin?: boolean;
    stubSha256?: boolean;
    failGlobalNpm?: boolean | Array<'supabase' | 'deno'>;
    failLocalNpm?: boolean;
    npmInstallMode?: string;
    npmSymlinkIntoHome?: boolean;
    npmNoop?: boolean;
    npmCustomScript?: Partial<Record<'supabase' | 'deno', string>>;
    curlFail?: boolean;
    stripeArchiveBody?: string;
    stripeInstallMode?: string;
    recordPrivilegeTools?: boolean;
    extraEnv?: Record<string, string>;
}

const createFullSetupFixture = (opts: FullSetupFixtureOptions = {}) => {
    const useUnshareRoot = opts.useUnshareRoot ?? false;
    const asRoot = useUnshareRoot || (opts.asRoot ?? false);
    const root = makeFixtureRoot(asRoot);
    const sysBin = join(root, 'sys-bin');
    const stubs = join(root, 'stubs');
    const globalBin = join(root, 'global-bin');
    const shadowBin = join(root, 'shadow-bin');
    const home = join(root, 'home');
    const laneHome = join(root, 'lane-home');
    const customScriptsDir = join(root, 'custom-scripts');
    const logs = join(root, 'logs');
    const stripeStage = join(root, 'stripe-stage');
    const stripeTarball = join(root, 'stripe.tar.gz');

    for (const dir of [sysBin, stubs, globalBin, home, laneHome, customScriptsDir, logs, stripeStage]) {
        mkdirSync(dir, { recursive: true });
        if (asRoot) chmodSync(dir, 0o755);
    }
    if (opts.includeShadowBin) {
        mkdirSync(shadowBin, { recursive: true });
        if (asRoot) chmodSync(shadowBin, 0o755);
    }
    if (opts.homeMode !== undefined) {
        chmodSync(home, opts.homeMode);
    }

    for (const tool of SYS_TOOLS) {
        if (opts.omitSysTools?.includes(tool)) continue;
        symlinkSync(resolveHostTool(tool), join(sysBin, tool));
    }
    if (!opts.omitSysTools?.includes('sha256sum')) {
        if (HOST_SHA256SUM) {
            symlinkSync(HOST_SHA256SUM, join(sysBin, 'sha256sum'));
        } else if (HOST_SHASUM) {
            writeExecutable(
                join(sysBin, 'sha256sum'),
                `args=()
for arg in "$@"; do
    if [ "$arg" = --quiet ]; then
        args+=(-s)
    else
        args+=("$arg")
    fi
done
exec env LC_ALL=C "${HOST_SHASUM}" -a 256 "\${args[@]}"`,
            );
        } else {
            throw new Error('Required host tool not found on PATH: sha256sum or shasum');
        }
    }
    if (!opts.omitSysTools?.includes('setpriv') && HOST_SETPRIV) {
        symlinkSync(HOST_SETPRIV, join(sysBin, 'setpriv'));
    }

    for (const [pkg, body] of Object.entries(opts.npmCustomScript ?? {})) {
        if (body !== undefined) {
            writeFileSync(join(customScriptsDir, pkg), `#!/usr/bin/env bash\n${body}\n`);
        }
    }

    if (opts.stripeArchiveBody !== undefined) {
        writeExecutable(join(stripeStage, 'stripe'), opts.stripeArchiveBody, 0o755);
    } else {
        writeToolStub(join(stripeStage, 'stripe'), 'stripe', PINNED_VERSIONS.stripe, 0o755);
    }
    const tarResult = spawnSync('tar', ['-czf', stripeTarball, '-C', stripeStage, 'stripe'], {
        encoding: 'utf8',
    });
    if (tarResult.status !== 0) {
        throw new Error(`Failed to create stripe fixture tarball: ${tarResult.stderr}`);
    }
    const actualTarSha = createHash('sha256').update(readFileSync(stripeTarball)).digest('hex');

    const failGlobalList = Array.isArray(opts.failGlobalNpm)
        ? opts.failGlobalNpm.join(',')
        : opts.failGlobalNpm
          ? 'supabase,deno'
          : '';

    writeExecutable(
        join(stubs, 'npm'),
        `set -euo pipefail
printf '%s\\n' "$*" >>"$STUB_LOG/npm"
if [ "\${1:-}" = ci ]; then exit 0; fi
if [ "\${1:-}" = i ] && [ "\${2:-}" = -g ]; then
    prefix=""
    spec=""
    if [ "\${3:-}" = --prefix ]; then
        prefix="$4"
        spec="$5"
    else
        spec="$3"
    fi
    pkg="\${spec%@*}"
    ver="\${spec#*@}"
    if [ -z "$prefix" ]; then
        case ",\${NPM_FAIL_GLOBAL:-}," in
            *,"$pkg",*) exit 1 ;;
        esac
        if [ "\${NPM_NOOP:-0}" = 1 ]; then exit 0; fi
        if [ "\${NPM_SYMLINK_INTO_HOME:-0}" = 1 ]; then
            target="$HOME/.local/lib/$pkg-bin"
            mkdir -p "$HOME/.local/lib"
            printf '#!/usr/bin/env bash\\nprintf "%s\\\\n" "%s"\\n' "$ver" >"$target"
            "${REAL_CHMOD}" "\${NPM_INSTALL_MODE:-0755}" "$target"
            ln -sf "$target" "$GLOBAL_BIN/$pkg"
            exit 0
        fi
        dest="$GLOBAL_BIN/$pkg"
    else
        if [ "\${NPM_FAIL_LOCAL:-0}" = 1 ]; then exit 1; fi
        if [ "\${NPM_NOOP:-0}" = 1 ]; then exit 0; fi
        mkdir -p "$prefix/bin"
        dest="$prefix/bin/$pkg"
    fi
    if [ -f "$CUSTOM_SCRIPTS_DIR/$pkg" ]; then
        cp "$CUSTOM_SCRIPTS_DIR/$pkg" "$dest"
    elif [ "$pkg" = deno ]; then
        printf '#!/usr/bin/env bash\\nprintf "deno %s (stable, release, x86_64-unknown-linux-gnu)\\\\n"\\n' "$ver" >"$dest"
    else
        printf '#!/usr/bin/env bash\\nprintf "%s\\\\n"\\n' "$ver" >"$dest"
    fi
    "${REAL_CHMOD}" "\${NPM_INSTALL_MODE:-0755}" "$dest"
    exit 0
fi
exit 0`,
    );

    writeExecutable(join(stubs, 'npx'), `printf '%s\\n' "$*" >>"$STUB_LOG/npx"`);
    writeExecutable(join(stubs, 'uname'), `case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac`);
    writeExecutable(
        join(stubs, 'curl'),
        `printf '%s\\n' "$*" >>"$STUB_LOG/curl"
if [ "\${CURL_FAIL:-0}" = 1 ]; then exit 22; fi
out=""
while [ "$#" -gt 0 ]; do
    if [ "$1" = -o ]; then out="$2"; shift 2; continue; fi
    shift
done
cp "$STRIPE_TARBALL" "$out"`,
    );

    if (opts.stubSha256 ?? true) {
        writeExecutable(
            join(stubs, 'sha256sum'),
            `set -euo pipefail
line="$(cat)"
printf '%s\\n' "$line" >>"$STUB_LOG/sha256sum"
expected_sha="\${line%% *}"
file_path="\${line#*  }"
[ "$expected_sha" = "${STRIPE_X86_64_SHA}" ] || exit 1
printf '%s  %s\\n' "${actualTarSha}" "$file_path" | "${join(sysBin, 'sha256sum')}" -c --quiet -`,
        );
    }

    if (!useUnshareRoot) {
        if (asRoot) {
            writeExecutable(
                join(stubs, 'id'),
                `if [ "\${1:-}" = -u ] && [ "$#" -eq 1 ]; then
    echo "\${FAKE_PROBE_UID:-0}"
elif [ "\${1:-}" = -g ] && [ "$#" -eq 1 ]; then
    echo "\${FAKE_PROBE_GID:-0}"
elif [ "\${1:-}" = -u ] && [ "\${2:-}" = nobody ]; then
    echo 65534
elif [ "\${1:-}" = -g ] && [ "\${2:-}" = nobody ]; then
    echo 65534
else
    exit 1
fi`,
            );
            if (!opts.omitSysTools?.includes('setpriv')) {
                writeExecutable(
                    join(stubs, 'setpriv'),
                    `printf '%s\\n' "$*" >>"${join(logs, 'setpriv')}"
reuid=""
regid=""
clear_groups=0
no_new_privs=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --reuid=*) reuid="\${1#--reuid=}" ;;
        --regid=*) regid="\${1#--regid=}" ;;
        --clear-groups) clear_groups=1 ;;
        --no-new-privs) no_new_privs=1 ;;
        --) shift; break ;;
    esac
    shift
done
if [ "${opts.singleUidSetpriv ? '1' : '0'}" = 1 ] && [ -n "$reuid" ]; then exit 1; fi
if [ -n "$reuid" ] && [ -n "$regid" ] && [ "$clear_groups" -eq 1 ] && [ "$no_new_privs" -eq 1 ] && [ "${opts.noopSetpriv ? '1' : '0'}" != 1 ]; then
    export FAKE_PROBE_UID="$reuid" FAKE_PROBE_GID="$regid"
fi
exec "$@"`,
                );
            }
            writeExecutable(
                join(stubs, 'chown'),
                `printf '%s\\n' "$*" >>"${join(logs, 'chown')}"
if [ "${opts.failChown ? '1' : '0'}" = 1 ]; then exit 1; fi
exit 0`,
            );
        } else {
            writeExecutable(join(stubs, 'id'), `if [ "\${1:-}" = -u ]; then echo 1000; else exit 1; fi`);
        }
    }
    if (asRoot) {
        writeExecutable(
            join(stubs, 'install'),
            `set -euo pipefail
args=()
mode_override="\${STRIPE_INSTALL_MODE:-}"
while [ "$#" -gt 0 ]; do
    if [ "$1" = -m ] && [ -n "$mode_override" ]; then
        args+=(-m "$mode_override")
        shift 2
        continue
    fi
    if [ "$1" = /usr/local/bin/stripe ]; then
        args+=("$GLOBAL_BIN/stripe")
    else
        args+=("$1")
    fi
    shift
done
"${REAL_INSTALL}" "\${args[@]}"`,
        );
    }

    if (opts.recordPrivilegeTools) {
        writeExecutable(join(stubs, 'useradd'), `printf '%s\\n' "$*" >>"$STUB_LOG/useradd"; exit 99`);
        writeExecutable(join(stubs, 'runuser'), `printf '%s\\n' "$*" >>"$STUB_LOG/runuser"; exit 99`);
        writeExecutable(
            join(stubs, 'chmod'),
            `printf '%s\\n' "$*" >>"$STUB_LOG/chmod"
exec "${REAL_CHMOD}" "$@"`,
        );
    }

    const pathParts: string[] = [];
    if (opts.includeShadowBin) pathParts.push(shadowBin);
    if (opts.homeBinOnPath && opts.homeBinBeforeGlobal) pathParts.push(join(home, '.local/bin'));
    pathParts.push(globalBin);
    if (opts.homeBinOnPath && !opts.homeBinBeforeGlobal) pathParts.push(join(home, '.local/bin'));
    pathParts.push(stubs, sysBin);
    const lanePath = pathParts.join(':');

    const baseEnv: Record<string, string> = {
        PATH: lanePath,
        HOME: home,
        STUB_LOG: logs,
        GLOBAL_BIN: globalBin,
        CUSTOM_SCRIPTS_DIR: customScriptsDir,
        STRIPE_TARBALL: stripeTarball,
        NPM_FAIL_GLOBAL: failGlobalList,
        NPM_FAIL_LOCAL: opts.failLocalNpm ? '1' : '0',
        NPM_INSTALL_MODE: opts.npmInstallMode ?? '0755',
        NPM_SYMLINK_INTO_HOME: opts.npmSymlinkIntoHome ? '1' : '0',
        NPM_NOOP: opts.npmNoop ? '1' : '0',
        CURL_FAIL: opts.curlFail ? '1' : '0',
        STRIPE_INSTALL_MODE: opts.stripeInstallMode ?? '',
        ...opts.extraEnv,
    };

    const log = (name: string) => {
        try {
            return readFileSync(join(logs, name), 'utf8');
        } catch {
            return '';
        }
    };

    const runSetup = (overrideEnv: Record<string, string> = {}) => {
        const env = { ...baseEnv, ...overrideEnv };
        if (useUnshareRoot) {
            return spawnSync(
                resolveHostTool('unshare'),
                ['--user', '--map-root-user', resolveHostTool('bash'), SCRIPT],
                {
                    encoding: 'utf8',
                    env,
                },
            );
        }
        return spawnSync(resolveHostTool('bash'), [SCRIPT], {
            encoding: 'utf8',
            env,
        });
    };

    const runFreshShell = (cmd: string) =>
        spawnSync(resolveHostTool('bash'), ['--noprofile', '--norc', '-c', cmd], {
            encoding: 'utf8',
            env: { PATH: lanePath, HOME: asRoot ? laneHome : home },
        });

    const clearLogs = () => {
        for (const name of ['npm', 'npx', 'curl', 'sha256sum', 'useradd', 'runuser', 'chmod', 'setpriv', 'chown']) {
            rmSync(join(logs, name), { force: true });
        }
    };

    const cleanup = () => {
        if (existsSync(home)) chmodSync(home, 0o755);
        rmSync(root, { recursive: true, force: true });
    };

    return {
        root,
        home,
        stubs,
        globalBin,
        shadowBin,
        lanePath,
        runSetup,
        runFreshShell,
        log,
        clearLogs,
        cleanup,
    };
};

describe('cloud-setup.sh pinned CLI version check', () => {
    it.each(['2.1.56.0', '1.56.0-rc1', '1.56.0.1', '1a56b0'])(
        'downloads stripe 1.56.0 when stripe --version prints %s',
        (fake) => {
            const result = run('install_stripe', { FAKE_STRIPE_VERSION: fake });
            expect(result.stdout).not.toContain('already installed');
            expect(result.curl).toContain('/releases/download/v1.56.0/stripe_1.56.0_linux_x86_64.tar.gz');
        },
    );

    it('keeps stripe 1.56.0 when stripe --version prints exactly 1.56.0', () => {
        const result = run('install_stripe', { FAKE_STRIPE_VERSION: '1.56.0' });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('stripe 1.56.0 already installed');
        expect(result.curl).toBe('');
    });

    it.each(['13.2.0', '3.2.0-beta'])('reinstalls supabase 3.2.0 when supabase --version prints %s', (fake) => {
        const result = run('install_cli supabase 3.2.0', { FAKE_CLI_VERSION: fake });
        expect(result.stdout).not.toContain('already installed');
        expect(result.npm).toContain('i -g supabase@3.2.0');
    });

    it('keeps supabase 3.2.0 when supabase --version prints exactly 3.2.0', () => {
        const result = run('install_cli supabase 3.2.0', { FAKE_CLI_VERSION: '3.2.0' });
        expect(result.stdout).toContain('supabase 3.2.0 already installed');
        expect(result.npm).toBe('');
    });

    it('finds the deno version in its multi-line --version output', () => {
        const result = run('install_cli deno 2.7.14', {
            FAKE_CLI_VERSION:
                'deno 2.7.14 (stable, release, x86_64-unknown-linux-gnu)\\nv8 14.0.365.4-rusty\\ntypescript 5.9.2\\n',
        });
        expect(result.stdout).toContain('deno 2.7.14 already installed');
        expect(result.npm).toBe('');
    });
});

describe('cloud-setup.sh full entry point readiness (ac-1)', { timeout: 30_000 }, () => {
    it('fails when global npm install fails for supabase and the local prefix fallback is off PATH', () => {
        const fx = createFullSetupFixture({ failGlobalNpm: ['supabase'], homeBinOnPath: false });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain('supabase 3.2.0 installed');
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: not found on PATH');
            expect(existsSync(join(fx.home, '.local/bin/supabase'))).toBe(true);
            expect(fx.runFreshShell('type -P supabase').status).not.toBe(0);
        } finally {
            fx.cleanup();
        }
    });

    it('fails when global npm install fails for deno and the local prefix fallback is off PATH', () => {
        const fx = createFullSetupFixture({ failGlobalNpm: ['deno'], homeBinOnPath: false });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain('deno 2.7.14 installed');
            expect(result.stderr).toContain('[cloud-setup] FAILED deno: not found on PATH');
            expect(existsSync(join(fx.home, '.local/bin/deno'))).toBe(true);
            expect(fx.runFreshShell('type -P deno').status).not.toBe(0);
        } finally {
            fx.cleanup();
        }
    });

    it('fails when stripe installs into $HOME/.local/bin while $HOME/.local/bin is off PATH', () => {
        const fx = createFullSetupFixture({ homeBinOnPath: false });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain('stripe 1.56.0 installed');
            expect(result.stderr).toContain('[cloud-setup] FAILED stripe: not found on PATH');
            expect(existsSync(join(fx.home, '.local/bin/stripe'))).toBe(true);
            expect(fx.runFreshShell('type -P stripe').status).not.toBe(0);
        } finally {
            fx.cleanup();
        }
    });

    it.each([
        { tool: 'supabase' as const, drifted: '3.1.0', pinned: PINNED_VERSIONS.supabase },
        { tool: 'deno' as const, drifted: '2.7.13', pinned: PINNED_VERSIONS.deno },
        { tool: 'stripe' as const, drifted: '1.55.0', pinned: PINNED_VERSIONS.stripe },
    ])(
        'fails when a drifted $tool version shadows the newly installed pin first on PATH',
        ({ tool, drifted, pinned }) => {
            const fx = createFullSetupFixture({ includeShadowBin: true, homeBinOnPath: true });
            try {
                writeToolStub(join(fx.shadowBin, tool), tool, drifted);
                const result = fx.runSetup();
                expect(result.status).not.toBe(0);
                expect(result.stderr).toContain(
                    `[cloud-setup] FAILED ${tool}: pinned version ${pinned} not resolved on PATH`,
                );
            } finally {
                fx.cleanup();
            }
        },
    );

    it('rejects a drifted supabase CLI whose update notice mentions the pinned version on stdout', () => {
        const fx = createFullSetupFixture({
            homeBinOnPath: true,
            npmCustomScript: { supabase: "printf '3.1.0\\nupdate available: 3.2.0\\n'" },
        });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain(`supabase ${PINNED_VERSIONS.supabase} installed`);
            expect(result.stderr).toContain(
                `[cloud-setup] FAILED supabase: pinned version ${PINNED_VERSIONS.supabase} not resolved on PATH`,
            );
            expect(fx.runFreshShell('supabase --version').stdout.split('\n')[0]).toBe('3.1.0');
        } finally {
            fx.cleanup();
        }
    });

    it('accepts a pinned supabase CLI followed by an unrelated update notice line', () => {
        const fx = createFullSetupFixture({
            homeBinOnPath: true,
            npmCustomScript: { supabase: "printf '3.2.0\\nA new version of Supabase CLI is available: v3.3.0\\n'" },
        });
        try {
            const result = fx.runSetup();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(`supabase ${PINNED_VERSIONS.supabase} installed`);
        } finally {
            fx.cleanup();
        }
    });

    it('rejects drifted deno and stripe CLIs whose extra text mentions the pinned version, and nonzero version exits', () => {
        const denoFx = createFullSetupFixture({
            homeBinOnPath: true,
            npmCustomScript: { deno: "printf 'deno 2.7.13 (update available: 2.7.14)\\nv8 2.7.14\\n'" },
        });
        try {
            const result = denoFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain(`deno ${PINNED_VERSIONS.deno} installed`);
            expect(result.stderr).toContain(
                `[cloud-setup] FAILED deno: pinned version ${PINNED_VERSIONS.deno} not resolved on PATH`,
            );
        } finally {
            denoFx.cleanup();
        }

        const stripeFx = createFullSetupFixture({
            homeBinOnPath: true,
            stripeArchiveBody: "printf 'stripe version 1.55.0\\nupdate available: 1.56.0\\n'",
        });
        try {
            const result = stripeFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain(`stripe ${PINNED_VERSIONS.stripe} installed`);
            expect(result.stderr).toContain(
                `[cloud-setup] FAILED stripe: pinned version ${PINNED_VERSIONS.stripe} not resolved on PATH`,
            );
        } finally {
            stripeFx.cleanup();
        }

        const nonzeroExitFx = createFullSetupFixture({
            homeBinOnPath: true,
            npmCustomScript: { supabase: "printf '3.2.0\\n'; exit 1" },
        });
        try {
            const result = nonzeroExitFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain(
                `[cloud-setup] FAILED supabase: pinned version ${PINNED_VERSIONS.supabase} not resolved on PATH`,
            );
        } finally {
            nonzeroExitFx.cleanup();
        }
    });
});

describe('cloud-setup.sh fresh-shell visibility and root-mode lane isolation (ac-2)', { timeout: 30_000 }, () => {
    it('resolves exact pinned versions in a fresh shell after normal setup and on reuse without reinstalling', () => {
        const fx = createFullSetupFixture({ homeBinOnPath: true });
        try {
            const first = fx.runSetup();
            expect(first.status, first.stderr).toBe(0);
            expect(fx.log('npm')).toContain(`i -g supabase@${PINNED_VERSIONS.supabase}`);
            expect(fx.log('npm')).toContain(`i -g deno@${PINNED_VERSIONS.deno}`);
            expect(fx.log('curl')).toContain(`stripe_${PINNED_VERSIONS.stripe}_linux_x86_64.tar.gz`);

            const checkFresh = () => {
                const supa = fx.runFreshShell('supabase --version');
                expect(supa.status, supa.stderr).toBe(0);
                expect(supa.stdout.trim()).toBe(PINNED_VERSIONS.supabase);

                const deno = fx.runFreshShell('deno --version');
                expect(deno.status, deno.stderr).toBe(0);
                expect(deno.stdout).toContain(`deno ${PINNED_VERSIONS.deno}`);

                const stripe = fx.runFreshShell(
                    'STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version',
                );
                expect(stripe.status, stripe.stderr).toBe(0);
                expect(stripe.stdout).toContain(PINNED_VERSIONS.stripe);
            };

            checkFresh();

            fx.clearLogs();
            const second = fx.runSetup();
            expect(second.status, second.stderr).toBe(0);
            expect(second.stdout).toContain(`supabase ${PINNED_VERSIONS.supabase} already installed`);
            expect(second.stdout).toContain(`deno ${PINNED_VERSIONS.deno} already installed`);
            expect(second.stdout).toContain(`stripe ${PINNED_VERSIONS.stripe} already installed`);
            expect(fx.log('npm')).not.toContain('i -g');
            expect(fx.log('curl')).toBe('');

            checkFresh();
        } finally {
            fx.cleanup();
        }
    });

    it('passes the root-mode global control on install and reuse without creating users or changing dir modes', () => {
        const fx = createFullSetupFixture({ asRoot: true, homeMode: 0o700, recordPrivilegeTools: true });
        try {
            const first = fx.runSetup();
            expect(first.status, first.stderr).toBe(0);
            expect(fx.log('npx')).toContain('playwright install --with-deps chromium');
            expect(fx.log('useradd')).toBe('');
            expect(fx.log('runuser')).toBe('');
            expect(fx.log('chmod')).toBe('');
            expect(statSync(fx.home).mode & 0o777).toBe(0o700);
            expect(statSync(fx.globalBin).mode & 0o777).toBe(0o755);

            expect(fx.runFreshShell('supabase --version').stdout.trim()).toBe(PINNED_VERSIONS.supabase);
            expect(fx.runFreshShell('deno --version').stdout).toContain(`deno ${PINNED_VERSIONS.deno}`);
            expect(
                fx.runFreshShell('STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version').stdout,
            ).toContain(PINNED_VERSIONS.stripe);

            fx.clearLogs();
            const second = fx.runSetup();
            expect(second.status, second.stderr).toBe(0);
            expect(second.stdout).toContain(`supabase ${PINNED_VERSIONS.supabase} already installed`);
            expect(second.stdout).toContain(`deno ${PINNED_VERSIONS.deno} already installed`);
            expect(second.stdout).toContain(`stripe ${PINNED_VERSIONS.stripe} already installed`);
            expect(fx.log('npm')).not.toContain('i -g');
            expect(fx.log('curl')).toBe('');
            expect(fx.log('useradd')).toBe('');
            expect(fx.log('runuser')).toBe('');
            expect(fx.log('chmod')).toBe('');

            expect(fx.runFreshShell('supabase --version').stdout.trim()).toBe(PINNED_VERSIONS.supabase);
            expect(fx.runFreshShell('deno --version').stdout).toContain(`deno ${PINNED_VERSIONS.deno}`);
            expect(
                fx.runFreshShell('STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version').stdout,
            ).toContain(PINNED_VERSIONS.stripe);
        } finally {
            fx.cleanup();
        }
    });

    it('rejects a 0755 global deno launcher that depends on the private installer HOME when running as root (install and reuse)', () => {
        const fx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            npmCustomScript: { deno: 'exec "$HOME/.deno/bin/deno" "$@"' },
        });
        try {
            chmodSync(fx.home, 0o755);
            writeToolStub(join(fx.home, '.deno/bin/deno'), 'deno', PINNED_VERSIONS.deno, 0o755);
            chmodSync(fx.home, 0o700);

            const onInstall = fx.runSetup();
            expect(onInstall.status).not.toBe(0);
            expect(onInstall.stdout).not.toContain(`deno ${PINNED_VERSIONS.deno} installed`);
            expect(onInstall.stderr).toContain(
                `[cloud-setup] FAILED deno: pinned version ${PINNED_VERSIONS.deno} not resolved on PATH`,
            );

            expect([126, 127]).toContain(fx.runFreshShell('deno --version').status);

            const onReuse = fx.runSetup({ NPM_NOOP: '1' });
            expect(onReuse.status).not.toBe(0);
            expect(onReuse.stdout).not.toContain(`deno ${PINNED_VERSIONS.deno} already installed`);
            expect(onReuse.stderr).toContain(
                `[cloud-setup] FAILED deno: pinned version ${PINNED_VERSIONS.deno} not resolved on PATH`,
            );
        } finally {
            fx.cleanup();
        }
    });

    it.runIf(CAN_UNSHARE_ROOT)(
        'fails closed in a single-UID unshare userns on both install and reuse even when a 0755 deno launcher targets a 0700 owner home',
        () => {
            const fx = createFullSetupFixture({ useUnshareRoot: true, homeMode: 0o700 });
            try {
                writeToolStub(join(fx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
                writeToolStub(join(fx.globalBin, 'stripe'), 'stripe', PINNED_VERSIONS.stripe);
                chmodSync(fx.home, 0o755);
                const privateDeno = join(fx.home, '.deno/bin/deno');
                writeToolStub(privateDeno, 'deno', PINNED_VERSIONS.deno, 0o755);
                chmodSync(fx.home, 0o700);
                writeFileSync(
                    join(fx.root, 'custom-scripts/deno'),
                    `#!/usr/bin/env bash\nexec "${privateDeno}" "$@"\n`,
                );

                const first = fx.runSetup();
                expect(first.status).not.toBe(0);
                expect(first.stdout).not.toContain(`deno ${PINNED_VERSIONS.deno} installed`);
                expect(first.stderr).toContain(
                    '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
                );
                expect(`${first.stdout}\n${first.stderr}`).not.toContain(process.cwd());

                const second = fx.runSetup();
                expect(second.status).not.toBe(0);
                expect(second.stdout).not.toContain(`deno ${PINNED_VERSIONS.deno} already installed`);
                expect(second.stderr).toContain(
                    '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
                );
                expect(`${second.stdout}\n${second.stderr}`).not.toContain(process.cwd());
            } finally {
                fx.cleanup();
            }
        },
    );

    it.runIf(CAN_UNSHARE_ROOT)(
        'fails closed in a single-UID unshare userns even when all global tools are self-contained because no distinct non-root UID is mapped',
        () => {
            const fx = createFullSetupFixture({ useUnshareRoot: true, homeMode: 0o700 });
            try {
                const first = fx.runSetup();
                expect(first.status).not.toBe(0);
                expect(first.stdout).not.toContain(`supabase ${PINNED_VERSIONS.supabase} installed`);
                expect(first.stderr).toContain(
                    '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
                );
                expect(`${first.stdout}\n${first.stderr}`).not.toContain(process.cwd());

                const second = fx.runSetup({ NPM_NOOP: '1' });
                expect(second.status).not.toBe(0);
                expect(second.stdout).not.toContain(`supabase ${PINNED_VERSIONS.supabase} already installed`);
                expect(second.stderr).toContain(
                    '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
                );
            } finally {
                fx.cleanup();
            }
        },
    );

    it.runIf(CAN_UNSHARE_ROOT)('fails closed in unshare root when setpriv is unavailable', () => {
        const fx = createFullSetupFixture({ useUnshareRoot: true, omitSysTools: ['setpriv'] });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain(`supabase ${PINNED_VERSIONS.supabase} installed`);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: could not drop root privileges for probe');
            expect(`${result.stdout}\n${result.stderr}`).not.toContain(process.cwd());
        } finally {
            fx.cleanup();
        }
    });

    it('fails closed in root mode when setpriv cannot switch UID (single-UID userns) on install and reuse', () => {
        const singleUidFx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            singleUidSetpriv: true,
        });
        try {
            writeToolStub(join(singleUidFx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
            writeToolStub(join(singleUidFx.globalBin, 'stripe'), 'stripe', PINNED_VERSIONS.stripe);
            chmodSync(singleUidFx.home, 0o755);
            const privateDeno = join(singleUidFx.home, '.deno/bin/deno');
            writeToolStub(privateDeno, 'deno', PINNED_VERSIONS.deno, 0o755);
            chmodSync(singleUidFx.home, 0o700);
            writeFileSync(
                join(singleUidFx.root, 'custom-scripts/deno'),
                `#!/usr/bin/env bash\nexec "${privateDeno}" "$@"\n`,
            );

            const first = singleUidFx.runSetup();
            expect(first.status).not.toBe(0);
            expect(first.stderr).toContain('[cloud-setup] FAILED supabase: could not drop root privileges for probe');
            expect(singleUidFx.log('setpriv')).not.toContain('--inh-caps=-all');
            expect(`${first.stdout}\n${first.stderr}`).not.toContain(process.cwd());

            const second = singleUidFx.runSetup({ NPM_NOOP: '1' });
            expect(second.status).not.toBe(0);
            expect(second.stderr).toContain('[cloud-setup] FAILED supabase: could not drop root privileges for probe');
        } finally {
            singleUidFx.cleanup();
        }
    });

    it('fails closed in root mode when setpriv is missing, leaves UID unchanged, or probe-home chown fails', () => {
        const missingSetprivFx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            omitSysTools: ['setpriv'],
        });
        try {
            const result = missingSetprivFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: could not drop root privileges for probe');
            expect(`${result.stdout}\n${result.stderr}`).not.toContain(process.cwd());
        } finally {
            missingSetprivFx.cleanup();
        }

        const noopSetprivFx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            noopSetpriv: true,
        });
        try {
            const result = noopSetprivFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: could not drop root privileges for probe');
            expect(`${result.stdout}\n${result.stderr}`).not.toContain(process.cwd());
        } finally {
            noopSetprivFx.cleanup();
        }

        const failChownFx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            failChown: true,
        });
        try {
            const result = failChownFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: could not prepare probe home');
            expect(`${result.stdout}\n${result.stderr}`).not.toContain(process.cwd());
        } finally {
            failChownFx.cleanup();
        }
    });

    it('uses setpriv non-root uid/gid switching when available in root mode without calling useradd, runuser, or chmod', () => {
        const fx = createFullSetupFixture({ asRoot: true, homeMode: 0o700, recordPrivilegeTools: true });
        try {
            const result = fx.runSetup();
            expect(result.status, result.stderr).toBe(0);
            expect(fx.log('setpriv')).toContain('--reuid=65534 --regid=65534 --clear-groups --no-new-privs');
            expect(fx.log('setpriv')).not.toContain('--inh-caps=-all');
            expect(fx.log('chown')).toContain('65534:65534 ');
            expect(fx.log('chown')).not.toContain(fx.home);
            expect(fx.log('chown')).not.toContain(fx.globalBin);
            expect(fx.log('useradd')).toBe('');
            expect(fx.log('runuser')).toBe('');
            expect(fx.log('chmod')).toBe('');
        } finally {
            fx.cleanup();
        }
    });

    it('rejects tools under a 0700 private home on PATH when running as root (install and reuse)', () => {
        const fx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            homeBinOnPath: true,
            homeBinBeforeGlobal: true,
            failGlobalNpm: ['supabase'],
        });
        try {
            const onInstall = fx.runSetup();
            expect(onInstall.status).not.toBe(0);
            expect(onInstall.stderr).toContain('[cloud-setup] FAILED supabase: not accessible to a non-root lane user');

            const onReuse = fx.runSetup({ NPM_FAIL_GLOBAL: '' });
            expect(onReuse.status).not.toBe(0);
            expect(onReuse.stdout).not.toContain('supabase 3.2.0 already installed');
            expect(onReuse.stderr).toContain('[cloud-setup] FAILED supabase: not accessible to a non-root lane user');
        } finally {
            fx.cleanup();
        }
    });

    it('rejects a symlink from a 0755 global bin into a 0700 private home when running as root (install and reuse)', () => {
        const fx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            npmSymlinkIntoHome: true,
        });
        try {
            const onInstall = fx.runSetup();
            expect(onInstall.status).not.toBe(0);
            expect(onInstall.stderr).toContain('[cloud-setup] FAILED supabase: not accessible to a non-root lane user');

            const onReuse = fx.runSetup({ NPM_NOOP: '1' });
            expect(onReuse.status).not.toBe(0);
            expect(onReuse.stdout).not.toContain('supabase 3.2.0 already installed');
            expect(onReuse.stderr).toContain('[cloud-setup] FAILED supabase: not accessible to a non-root lane user');

            rmSync(join(fx.globalBin, 'supabase'));
            symlinkSync('../home/.local/lib/supabase-bin', join(fx.globalBin, 'supabase'));
            const onRelativeSymlink = fx.runSetup({ NPM_NOOP: '1' });
            expect(onRelativeSymlink.status).not.toBe(0);
            expect(onRelativeSymlink.stderr).toContain(
                '[cloud-setup] FAILED supabase: not accessible to a non-root lane user',
            );

            const linkDir = join(fx.root, 'linked-bin');
            symlinkSync(join(fx.home, '.local/lib'), linkDir);
            symlinkSync('supabase-bin', join(fx.home, '.local/lib/supabase'));
            const onSymlinkedDir = fx.runSetup({ NPM_NOOP: '1', PATH: `${linkDir}:${fx.lanePath}` });
            expect(onSymlinkedDir.status).not.toBe(0);
            expect(onSymlinkedDir.stderr).toContain(
                '[cloud-setup] FAILED supabase: not accessible to a non-root lane user',
            );
        } finally {
            fx.cleanup();
        }
    });

    it('enforces #! readability, symlink-hop bounds, and non-directory targets in path_accessible_by_other', () => {
        const root = makeFixtureRoot(true);
        try {
            const bin = join(root, 'bin');
            mkdirSync(bin, { recursive: true });
            chmodSync(bin, 0o755);

            const binary = join(bin, 'elf-like');
            writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
            chmodSync(binary, 0o711);

            const script = join(bin, 'shebang-script');
            writeFileSync(script, '#!/bin/sh\necho ok\n');
            chmodSync(script, 0o711);

            const loopA = join(bin, 'loop-a');
            const loopB = join(bin, 'loop-b');
            symlinkSync(loopB, loopA);
            symlinkSync(loopA, loopB);

            const probe = (targetPath: string) =>
                spawnSync('bash', ['-c', 'source "$1"; path_accessible_by_other "$2"', '_', SCRIPT, targetPath], {
                    encoding: 'utf8',
                });

            expect(probe(binary).status).toBe(0);
            expect(probe(script).status).not.toBe(0);
            expect(probe(loopA).status).not.toBe(0);
            expect(probe(bin).status).not.toBe(0);
            expect(probe('relative/path').status).not.toBe(0);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each([
        { tool: 'supabase' as const, mode: 0o700, label: '0700' },
        { tool: 'supabase' as const, mode: 0o750, label: '0750' },
        { tool: 'supabase' as const, mode: 0o711, label: '0711 #! script' },
        { tool: 'deno' as const, mode: 0o700, label: '0700' },
        { tool: 'deno' as const, mode: 0o750, label: '0750' },
        { tool: 'deno' as const, mode: 0o711, label: '0711 #! script' },
        { tool: 'stripe' as const, mode: 0o700, label: '0700' },
        { tool: 'stripe' as const, mode: 0o750, label: '0750' },
        { tool: 'stripe' as const, mode: 0o711, label: '0711 #! script' },
    ])('rejects root-only $label executable for $tool in a 0755 global bin when running as root', ({ tool, mode }) => {
        const modeOctal = `0${mode.toString(8)}`;
        const fx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            npmInstallMode: tool === 'stripe' ? '0755' : modeOctal,
            stripeInstallMode: tool === 'stripe' ? modeOctal : '',
        });
        try {
            if (tool === 'deno') writeToolStub(join(fx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
            if (tool === 'stripe') {
                writeToolStub(join(fx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
                writeToolStub(join(fx.globalBin, 'deno'), 'deno', PINNED_VERSIONS.deno);
            }

            const onInstall = fx.runSetup();
            expect(onInstall.status).not.toBe(0);
            expect(onInstall.stderr).toContain(`[cloud-setup] FAILED ${tool}: not accessible to a non-root lane user`);

            const onReuse = fx.runSetup({ NPM_NOOP: '1' });
            expect(onReuse.status).not.toBe(0);
            expect(onReuse.stdout).not.toContain(`${tool} ${PINNED_VERSIONS[tool]} already installed`);
            expect(onReuse.stderr).toContain(`[cloud-setup] FAILED ${tool}: not accessible to a non-root lane user`);
        } finally {
            fx.cleanup();
        }
    });
});

describe('cloud-setup.sh controls, failure paths, and diagnostic redaction (ac-3)', { timeout: 30_000 }, () => {
    it('succeeds in the visible local control when non-root $HOME/.local/bin is on PATH', () => {
        const fx = createFullSetupFixture({
            homeMode: 0o700,
            homeBinOnPath: true,
            failGlobalNpm: true,
        });
        try {
            const result = fx.runSetup();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain(`supabase ${PINNED_VERSIONS.supabase} installed locally`);
            expect(result.stdout).toContain(`deno ${PINNED_VERSIONS.deno} installed locally`);
            expect(result.stdout).toContain(`stripe ${PINNED_VERSIONS.stripe} installed locally`);
            expect(result.stdout).not.toContain(fx.home);
            expect(result.stdout).not.toContain('put ');

            expect(fx.runFreshShell('supabase --version').stdout.trim()).toBe(PINNED_VERSIONS.supabase);
            expect(fx.runFreshShell('deno --version').stdout).toContain(`deno ${PINNED_VERSIONS.deno}`);
            expect(
                fx.runFreshShell('STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version').stdout,
            ).toContain(PINNED_VERSIONS.stripe);
        } finally {
            fx.cleanup();
        }
    });

    it('repairs version drift in place when installers replace stale binaries on PATH', () => {
        const fx = createFullSetupFixture({ asRoot: true, homeMode: 0o700 });
        try {
            writeToolStub(join(fx.globalBin, 'supabase'), 'supabase', '3.1.0');
            writeToolStub(join(fx.globalBin, 'deno'), 'deno', '2.7.13');
            writeToolStub(join(fx.globalBin, 'stripe'), 'stripe', '1.55.0');

            const result = fx.runSetup();
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).not.toContain('already installed');
            expect(fx.runFreshShell('supabase --version').stdout.trim()).toBe(PINNED_VERSIONS.supabase);
            expect(fx.runFreshShell('deno --version').stdout).toContain(`deno ${PINNED_VERSIONS.deno}`);
            expect(
                fx.runFreshShell('STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version').stdout,
            ).toContain(PINNED_VERSIONS.stripe);
        } finally {
            fx.cleanup();
        }
    });

    it('fails closed when npm downloads fail globally and locally', () => {
        const fx = createFullSetupFixture({ failGlobalNpm: true, failLocalNpm: true, homeBinOnPath: true });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stdout).not.toContain('installed locally');
            expect(fx.log('curl')).toBe('');
        } finally {
            fx.cleanup();
        }
    });

    it('fails closed when curl fails to download stripe and leaves no binary', () => {
        const fx = createFullSetupFixture({ curlFail: true, homeBinOnPath: true });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(existsSync(join(fx.home, '.local/bin/stripe'))).toBe(false);
        } finally {
            fx.cleanup();
        }
    });

    it('enforces real sha256sum verification on stripe tarballs and leaves no binary on mismatch', () => {
        const fx = createFullSetupFixture({ stubSha256: false, homeBinOnPath: true });
        try {
            const result = fx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED stripe: checksum mismatch');
            expect(existsSync(join(fx.home, '.local/bin/stripe'))).toBe(false);
        } finally {
            fx.cleanup();
        }
    });

    it('emits bounded diagnostics free of workspace paths, setting values, and unfiltered tool output', () => {
        const sentinelSecret = 'sk_test_sentinel_do_not_leak_98765';
        const sentinelStdout = 'UNFILTERED_STDOUT_LEAK_XYZ';
        const sentinelStderr = 'UNFILTERED_STDERR_LEAK_ABC';

        const assertRedacted = (combined: string, fixtureRoot: string) => {
            expect(combined).not.toContain(process.cwd());
            expect(combined).not.toContain(fixtureRoot);
            expect(combined).not.toContain(sentinelSecret);
            expect(combined).not.toContain(sentinelStdout);
            expect(combined).not.toContain(sentinelStderr);
        };

        const missingFx = createFullSetupFixture({
            failGlobalNpm: ['supabase'],
            homeBinOnPath: false,
            extraEnv: { STRIPE_SECRET_KEY_TEST: sentinelSecret },
        });
        try {
            const result = missingFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: not found on PATH');
            assertRedacted(`${result.stdout}\n${result.stderr}`, missingFx.root);
        } finally {
            missingFx.cleanup();
        }

        const rootPrivateFx = createFullSetupFixture({
            asRoot: true,
            homeMode: 0o700,
            homeBinOnPath: true,
            homeBinBeforeGlobal: true,
            failGlobalNpm: ['supabase'],
            extraEnv: { STRIPE_SECRET_KEY_TEST: sentinelSecret },
        });
        try {
            const result = rootPrivateFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('[cloud-setup] FAILED supabase: not accessible to a non-root lane user');
            assertRedacted(`${result.stdout}\n${result.stderr}`, rootPrivateFx.root);
        } finally {
            rootPrivateFx.cleanup();
        }

        const noisyDriftFx = createFullSetupFixture({
            includeShadowBin: true,
            homeBinOnPath: true,
            extraEnv: { STRIPE_SECRET_KEY_TEST: sentinelSecret },
        });
        try {
            writeExecutable(
                join(noisyDriftFx.shadowBin, 'supabase'),
                `printf "3.1.0 %s %s %s\\n" "${sentinelStdout}" "${process.cwd()}" "$STRIPE_SECRET_KEY_TEST"
printf "update available: %s %s\\n" "${PINNED_VERSIONS.supabase}" "${sentinelStderr}" >&2`,
            );
            const result = noisyDriftFx.runSetup();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain(
                `[cloud-setup] FAILED supabase: pinned version ${PINNED_VERSIONS.supabase} not resolved on PATH`,
            );
            assertRedacted(`${result.stdout}\n${result.stderr}`, noisyDriftFx.root);
        } finally {
            noisyDriftFx.cleanup();
        }

        for (const nulPayload of ["printf '3.1.0\\000\\n'", "printf '3.2.0\\000\\n'"]) {
            const nulFx = createFullSetupFixture({
                homeBinOnPath: true,
                npmCustomScript: { supabase: nulPayload },
                extraEnv: { STRIPE_SECRET_KEY_TEST: sentinelSecret },
            });
            try {
                const result = nulFx.runSetup();
                expect(result.status).not.toBe(0);
                expect(result.stderr).toContain(
                    `[cloud-setup] FAILED supabase: pinned version ${PINNED_VERSIONS.supabase} not resolved on PATH`,
                );
                const combined = `${result.stdout}\n${result.stderr}`;
                expect(combined).not.toContain('warning:');
                expect(combined).not.toContain('ignored null byte');
                assertRedacted(combined, nulFx.root);
            } finally {
                nulFx.cleanup();
            }
        }
    });

    it('fails closed with a bounded tool diagnosis and no workspace path when TMPDIR is missing during root setup', () => {
        const missingTmp = join(process.cwd(), 'missing');
        const runMissingTmpCase = (useUnshareRoot: boolean) => {
            const fx = createFullSetupFixture({ asRoot: true, useUnshareRoot, homeMode: 0o700 });
            try {
                writeToolStub(join(fx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
                writeToolStub(join(fx.globalBin, 'deno'), 'deno', PINNED_VERSIONS.deno);
                writeToolStub(join(fx.globalBin, 'stripe'), 'stripe', PINNED_VERSIONS.stripe);

                const failed = fx.runSetup({ TMPDIR: missingTmp, NPM_NOOP: '1' });
                expect(failed.status).not.toBe(0);
                expect(failed.stderr).toContain('[cloud-setup] FAILED supabase: could not create probe home');
                const combined = `${failed.stdout}\n${failed.stderr}`;
                expect(combined).not.toContain(process.cwd());
                expect(combined).not.toContain('missing');
                expect(combined).not.toContain('mktemp');
                expect(combined).not.toContain('already installed');

                const validTmp = join(fx.root, 'valid-tmp');
                mkdirSync(validTmp, { recursive: true });
                chmodSync(validTmp, 0o755);
                const withValidTmp = fx.runSetup({ TMPDIR: validTmp, NPM_NOOP: '1' });
                if (useUnshareRoot) {
                    expect(withValidTmp.status).not.toBe(0);
                    expect(withValidTmp.stderr).toContain(
                        '[cloud-setup] FAILED supabase: could not drop root privileges for probe',
                    );
                } else {
                    expect(withValidTmp.status, withValidTmp.stderr).toBe(0);
                    expect(withValidTmp.stdout).toContain(`supabase ${PINNED_VERSIONS.supabase} already installed`);
                    expect(withValidTmp.stdout).toContain(`deno ${PINNED_VERSIONS.deno} already installed`);
                    expect(withValidTmp.stdout).toContain(`stripe ${PINNED_VERSIONS.stripe} already installed`);
                }
                expect(`${withValidTmp.stdout}\n${withValidTmp.stderr}`).not.toContain('mktemp');
                expect(`${withValidTmp.stdout}\n${withValidTmp.stderr}`).not.toContain(process.cwd());
            } finally {
                fx.cleanup();
            }
        };

        runMissingTmpCase(false);
        if (CAN_UNSHARE_ROOT) {
            runMissingTmpCase(true);
        }

        const stripeFx = createFullSetupFixture({ homeBinOnPath: true });
        try {
            writeToolStub(join(stripeFx.globalBin, 'supabase'), 'supabase', PINNED_VERSIONS.supabase);
            writeToolStub(join(stripeFx.globalBin, 'deno'), 'deno', PINNED_VERSIONS.deno);
            const failed = stripeFx.runSetup({ TMPDIR: missingTmp });
            expect(failed.status).not.toBe(0);
            expect(failed.stderr).toContain('[cloud-setup] FAILED stripe: could not create temporary directory');
            const combined = `${failed.stdout}\n${failed.stderr}`;
            expect(combined).not.toContain(process.cwd());
            expect(combined).not.toContain('missing');
            expect(combined).not.toContain('mktemp');
        } finally {
            stripeFx.cleanup();
        }
    });
});
