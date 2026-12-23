import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
    chmodSync,
    closeSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const BOOT = join(ROOT, 'scripts/qa/boot-lane.sh');
const RECOVER = join(ROOT, 'scripts/qa/recover.sh');

const psField = (pid: number, field: string): string => {
    const result = spawnSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
};

const isLive = (pid: number): boolean => {
    const stat = psField(pid, 'stat');
    return stat.length > 0 && !/^[ZX]/.test(stat);
};

const parseJson = <T>(raw: string): T | undefined => {
    try {
        return JSON.parse(raw) as T;
    } catch {
        return undefined;
    }
};

const freePort = async (): Promise<number> => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, 'close');
    return port;
};

const killProcessGroup = (pgid: number): void => {
    try {
        process.kill(-pgid, 'SIGKILL');
    } catch {
        return;
    }
};

const waitForJson = async <T>(file: string, timeoutMs = 5_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(file)) {
            const raw = readFileSync(file, 'utf8').trim();
            if (raw.length > 0) {
                const parsed = parseJson<T>(raw);
                if (parsed !== undefined) {
                    return parsed;
                }
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${file}`);
};

const waitForSignalFlush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
};

const GROUP_TREE_SCRIPT = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');

const [readyFile, mode, argA, argB] = process.argv.slice(1);
const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

const keepAlive = 'setInterval(() => {}, 1000);';

if (mode === 'graceful') {
    const childCode = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const grandchild = spawn(process.execPath, ['-e', \${JSON.stringify(keepAlive)}], { stdio: 'ignore' });
        fs.writeFileSync(process.argv[1], JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
        \${keepAlive}
    \`;
    const targetCode = \`
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', \${JSON.stringify(childCode)}, process.argv[1]], { stdio: 'ignore' });
        \${keepAlive}
    \`;
    const childReady = readyFile + '.child';
    const target = spawn(process.execPath, ['-e', targetCode, childReady], { stdio: 'ignore' });
    const poll = setInterval(() => {
        if (!fs.existsSync(childReady)) return;
        const raw = fs.readFileSync(childReady, 'utf8').trim();
        if (!raw) return;
        clearInterval(poll);
        const { child, grandchild } = JSON.parse(raw);
        fs.writeFileSync(
            readyFile,
            JSON.stringify({ launcher: process.pid, sibling: sibling.pid, target: target.pid, child, grandchild }),
        );
    }, 20);
} else if (mode === 'trap') {
    const childCode = \`
        const fs = require('node:fs');
        process.on('SIGTERM', () => fs.appendFileSync(process.argv[1], 'TERM\\\\n'));
        fs.writeFileSync(process.argv[2], JSON.stringify({ child: process.pid }));
        \${keepAlive}
    \`;
    const targetCode = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        process.on('SIGTERM', () => fs.appendFileSync(process.argv[1], 'TERM\\\\n'));
        spawn(process.execPath, ['-e', \${JSON.stringify(childCode)}, process.argv[2], process.argv[3]], { stdio: 'ignore' });
        \${keepAlive}
    \`;
    const childReady = readyFile + '.child';
    const target = spawn(process.execPath, ['-e', targetCode, argA, argB, childReady], { stdio: 'ignore' });
    const poll = setInterval(() => {
        if (!fs.existsSync(childReady)) return;
        const raw = fs.readFileSync(childReady, 'utf8').trim();
        if (!raw) return;
        clearInterval(poll);
        const { child } = JSON.parse(raw);
        fs.writeFileSync(
            readyFile,
            JSON.stringify({ launcher: process.pid, sibling: sibling.pid, target: target.pid, child }),
        );
    }, 20);
} else if (mode === 'vite') {
    const targetCode = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const child = spawn(process.execPath, ['-e', \${JSON.stringify(keepAlive)}], { stdio: 'ignore' });
        fs.writeFileSync(process.argv[1], JSON.stringify({ child: child.pid }));
        \${keepAlive}
    \`;
    const childReady = readyFile + '.child';
    const target = spawn(process.execPath, ['-e', targetCode, childReady, '--config', argA], { stdio: 'ignore' });
    const poll = setInterval(() => {
        if (!fs.existsSync(childReady)) return;
        const raw = fs.readFileSync(childReady, 'utf8').trim();
        if (!raw) return;
        clearInterval(poll);
        const { child } = JSON.parse(raw);
        fs.writeFileSync(
            readyFile,
            JSON.stringify({ launcher: process.pid, sibling: sibling.pid, target: target.pid, child }),
        );
    }, 20);
}

setInterval(() => {}, 1000);
`;

const UNRELATED_SCRIPT = `
const fs = require('node:fs');
const [readyFile, signalLog] = process.argv.slice(1);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGUSR1']) {
    process.on(sig, () => fs.appendFileSync(signalLog, sig + '\\n'));
}
fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid }));
setInterval(() => {}, 1000);
`;

describe('QA lane stop ownership and bounds', () => {
    let dir: string;
    let lane: string;
    let processGroups: number[];

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'boot-ownership-'));
        lane = join(dir, 'lane');
        mkdirSync(lane, { recursive: true });
        processGroups = [];
    });

    afterEach(() => {
        processGroups.forEach(killProcessGroup);
        rmSync(dir, { recursive: true, force: true });
    });

    const spawnDetached = (script: string, args: string[]): number => {
        const child = spawn(process.execPath, ['-e', script, ...args], { detached: true, stdio: 'ignore' });
        child.unref();
        if (!child.pid) {
            throw new Error('Failed to spawn fixture process');
        }
        processGroups.push(child.pid);
        return child.pid;
    };

    const runBash = (script: string, env: Record<string, string | undefined> = {}) => {
        const mergedEnv: Record<string, string> = {
            PATH: process.env.PATH ?? '',
            CLEFFY_QA_LANE_DIR: lane,
        };
        for (const [key, value] of Object.entries(env)) {
            if (value === undefined) {
                delete mergedEnv[key];
            } else {
                mergedEnv[key] = value;
            }
        }
        return spawnSync('bash', ['-c', script, '_', BOOT], {
            cwd: ROOT,
            encoding: 'utf8',
            env: mergedEnv,
            timeout: 30_000,
        });
    };

    it('stop_pidfile ends a non-leader process and its child within the bound', { timeout: 30_000 }, async () => {
        const gracefulReady = join(dir, 'graceful.json');
        spawnDetached(GROUP_TREE_SCRIPT, [gracefulReady, 'graceful']);
        const graceful = await waitForJson<{
            launcher: number;
            sibling: number;
            target: number;
            child: number;
            grandchild: number;
        }>(gracefulReady);

        expect(graceful.target).not.toBe(graceful.launcher);
        expect(psField(graceful.target, 'pgid')).toBe(String(graceful.launcher));
        expect(psField(graceful.sibling, 'pgid')).toBe(String(graceful.launcher));

        const gracefulPidfile = join(lane, 'graceful.pid');
        writeFileSync(gracefulPidfile, `${graceful.target}\n`);

        const gracefulRes = runBash(`source "$1"; stop_pidfile "${gracefulPidfile}"`);
        expect(gracefulRes.status, gracefulRes.stderr).toBe(0);
        expect(existsSync(gracefulPidfile)).toBe(false);
        expect(isLive(graceful.target)).toBe(false);
        expect(isLive(graceful.child)).toBe(false);
        expect(isLive(graceful.grandchild)).toBe(false);
        expect(isLive(graceful.sibling)).toBe(true);
        expect(isLive(graceful.launcher)).toBe(true);

        const trapReady = join(dir, 'trap.json');
        const targetTermLog = join(dir, 'target-term.log');
        const childTermLog = join(dir, 'child-term.log');
        spawnDetached(GROUP_TREE_SCRIPT, [trapReady, 'trap', targetTermLog, childTermLog]);
        const trapped = await waitForJson<{
            launcher: number;
            sibling: number;
            target: number;
            child: number;
        }>(trapReady);

        expect(trapped.target).not.toBe(trapped.launcher);
        expect(psField(trapped.target, 'pgid')).toBe(String(trapped.launcher));
        expect(psField(trapped.sibling, 'pgid')).toBe(String(trapped.launcher));

        const trapPidfile = join(lane, 'trapped.pid');
        writeFileSync(trapPidfile, `${trapped.target}\n`);

        const startedAt = Date.now();
        const trapRes = runBash(`source "$1"; stop_pidfile "${trapPidfile}"`);
        const elapsedMs = Date.now() - startedAt;

        expect(trapRes.status, trapRes.stderr).toBe(0);
        expect(existsSync(trapPidfile)).toBe(false);
        expect(readFileSync(targetTermLog, 'utf8')).toContain('TERM');
        expect(readFileSync(childTermLog, 'utf8')).toContain('TERM');
        expect(elapsedMs).toBeGreaterThanOrEqual(8_000);
        expect(elapsedMs).toBeLessThan(13_000);
        expect(isLive(trapped.target)).toBe(false);
        expect(isLive(trapped.child)).toBe(false);
        expect(isLive(trapped.sibling)).toBe(true);
        expect(isLive(trapped.launcher)).toBe(true);

        const viteReady = join(dir, 'vite.json');
        const viteConfig = join(lane, 'vite.config.mjs');
        spawnDetached(GROUP_TREE_SCRIPT, [viteReady, 'vite', viteConfig]);
        const viteTree = await waitForJson<{
            launcher: number;
            sibling: number;
            target: number;
            child: number;
        }>(viteReady);

        expect(viteTree.target).not.toBe(viteTree.launcher);
        expect(psField(viteTree.target, 'pgid')).toBe(String(viteTree.launcher));
        writeFileSync(join(lane, 'vite.pid'), `${viteTree.target}\n`);

        const viteRes = runBash('source "$1"; stop_vite');
        expect(viteRes.status, viteRes.stderr).toBe(0);
        expect(existsSync(join(lane, 'vite.pid'))).toBe(false);
        expect(isLive(viteTree.target)).toBe(false);
        expect(isLive(viteTree.child)).toBe(false);
        expect(isLive(viteTree.sibling)).toBe(true);
        expect(isLive(viteTree.launcher)).toBe(true);
    });

    it('a stale vite.pid naming an unrelated process is never signalled', { timeout: 30_000 }, async () => {
        const unrelatedReady = join(dir, 'unrelated.json');
        const signalLog = join(dir, 'unrelated-signals.log');
        spawnDetached(UNRELATED_SCRIPT, [unrelatedReady, signalLog]);
        const { pid: unrelatedPid } = await waitForJson<{ pid: number }>(unrelatedReady);

        expect(isLive(unrelatedPid)).toBe(true);

        const vitePidfile = join(lane, 'vite.pid');
        const marker = `--config ${join(lane, 'vite.config.mjs')}`;

        writeFileSync(vitePidfile, `${unrelatedPid}\n`);
        const directRes = runBash(`source "$1"; stop_pidfile "${vitePidfile}" "${marker}"`);
        await waitForSignalFlush();
        expect(directRes.status, directRes.stderr).toBe(0);
        expect(existsSync(vitePidfile)).toBe(false);
        expect(isLive(unrelatedPid)).toBe(true);
        expect(existsSync(signalLog)).toBe(false);

        writeFileSync(vitePidfile, `${unrelatedPid}\n`);
        const stopViteRes = runBash('source "$1"; stop_vite');
        await waitForSignalFlush();
        expect(stopViteRes.status, stopViteRes.stderr).toBe(0);
        expect(existsSync(vitePidfile)).toBe(false);
        expect(isLive(unrelatedPid)).toBe(true);
        expect(existsSync(signalLog)).toBe(false);

        writeFileSync(vitePidfile, `${unrelatedPid}\n`);
        const recoverRes = spawnSync('bash', [RECOVER], {
            cwd: ROOT,
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH ?? '',
                CLEFFY_QA_LANE_DIR: lane,
            },
            timeout: 30_000,
        });
        await waitForSignalFlush();
        expect(recoverRes.status).not.toBe(0);
        expect(existsSync(vitePidfile)).toBe(false);
        expect(isLive(unrelatedPid)).toBe(true);
        expect(existsSync(signalLog)).toBe(false);

        const fakeRepo = join(dir, 'fake-repo');
        mkdirSync(join(fakeRepo, 'node_modules/vite/dist/node'), { recursive: true });
        mkdirSync(join(fakeRepo, 'node_modules/.bin'), { recursive: true });
        mkdirSync(join(lane, 'logs'), { recursive: true });
        writeFileSync(join(fakeRepo, 'node_modules/vite/dist/node/index.js'), '');
        writeFileSync(join(fakeRepo, 'node_modules/.bin/vite'), '#!/usr/bin/env bash\nexit 0\n');
        chmodSync(join(fakeRepo, 'node_modules/.bin/vite'), 0o755);
        writeFileSync(join(lane, 'functions.url'), 'http://127.0.0.1:1111\n');
        writeFileSync(join(lane, 'start.json'), '{"env":{"ANON_KEY":"fixture"}}\n');
        writeFileSync(vitePidfile, `${unrelatedPid}\n`);

        // start_vite refuses a port something else answers on, as a running lane does on the default one.
        const startViteRes = runBash(`source "$1"; REPO_ROOT="${fakeRepo}"; start_vite`, {
            CLEFFY_QA_APP_PORT: String(await freePort()),
        });
        await waitForSignalFlush();
        expect(startViteRes.status, startViteRes.stderr).toBe(0);
        expect(isLive(unrelatedPid)).toBe(true);
        expect(existsSync(signalLog)).toBe(false);
        if (existsSync(vitePidfile)) {
            expect(readFileSync(vitePidfile, 'utf8').trim()).not.toBe(String(unrelatedPid));
        }
    });
});

const HTTP_SCRIPT = `
const fs = require('node:fs');
const [readyFile, signalLog, port, body] = process.argv.slice(1);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGUSR1']) {
    process.on(sig, () => fs.appendFileSync(signalLog, sig + '\\n'));
}
const server = require('node:http').createServer((_req, res) => res.end(body));
server.listen(Number(port), '127.0.0.1', () => {
    fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, port: server.address().port }));
});
`;

type StartedVite = { pid: number; child: number };

const VITE_STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const child = require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' });
fs.appendFileSync(process.env.FIXTURE_VITES, JSON.stringify({ pid: process.pid, child: child.pid }) + '\\n');
const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
require('node:http')
    .createServer((_req, res) => res.end(fs.readFileSync('index.html')))
    .on('error', () => process.exit(1))
    .listen(Number(flag('--port')), flag('--host'));
`;

// started() and ours() are copied from the Boot block in Factory's lib/brief/qa.py.
const FACTORY_OURS = `
started() {
  q=$2; while [ "\${q:-1}" -gt 1 ]; do
    [ "$q" = "$1" ] || [ "$(ps -o pgid= -p "$q" | tr -d ' ')" = "$1" ] && return 0
    q=$(ps -o ppid= -p "$q" | tr -d ' ')
  done; return 1
}
ours() { n=; for q in $O; do started "$1" "$q" || return 1; n=1; done; [ -n "$n" ]; }
P=$1; shift; O="$*"; ours "$P"
`;

const listenerPids = (port: number): number[] => {
    const ss = spawnSync('ss', ['-Htlnp', `sport = :${port}`], { encoding: 'utf8' });
    if (!ss.error) return [...new Set([...ss.stdout.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1])))];
    // Minimal images leave out iproute2, which has ss.
    const lsof = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    if (lsof.error) throw new Error('These tests need ss (iproute2) or lsof to see who holds a port');
    return lsof.stdout.split('\n').filter(Boolean).map(Number);
};

const factoryOwns = (launcher: number, port: number): boolean =>
    spawnSync('sh', ['-c', FACTORY_OURS, '_', String(launcher), ...listenerPids(port).map(String)]).status === 0;

const servedPage = (port: number): string =>
    spawnSync('curl', ['-s', '-m', '5', `http://127.0.0.1:${port}/`], { encoding: 'utf8' }).stdout;

describe('QA lane boot from a prepared worktree', () => {
    const MARKER = 'app=ownership-fixture';
    let dir: string;
    let lane: string;
    let tree: string;
    let calls: string;
    let vites: string;
    let port: number;
    let api: string;
    let env: Record<string, string>;
    let processGroups: number[];

    const startHttp = async (name: string, listenPort: number, body: string) => {
        const ready = join(dir, `${name}.json`);
        const signalLog = join(dir, `${name}-signals.log`);
        const args = ['-e', HTTP_SCRIPT, ready, signalLog, String(listenPort), body];
        const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
        child.unref();
        if (child.pid) processGroups.push(child.pid);
        return { ...(await waitForJson<{ pid: number; port: number }>(ready)), signalLog };
    };

    const git = (cwd: string, ...args: string[]) => {
        const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid'];
        const result = spawnSync('git', [...identity, '-c', 'commit.gpgsign=false', ...args], {
            cwd,
            encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
    };

    const writeExecutable = (file: string, content: string) => {
        writeFileSync(file, content);
        chmodSync(file, 0o755);
    };

    const stubNonRootId = (bin: string) => writeExecutable(join(bin, 'id'), '#!/bin/sh\necho 1000\n');

    const startedVites = (): StartedVite[] =>
        existsSync(vites)
            ? readFileSync(vites, 'utf8')
                  .trim()
                  .split('\n')
                  .map((line) => JSON.parse(line) as StartedVite)
            : [];

    const lanePid = (name: string) => Number(readFileSync(join(lane, `${name}.pid`), 'utf8').trim());

    const laneViteCount = () =>
        spawnSync('ps', ['-ww', '-e', '-o', 'args='], { encoding: 'utf8' })
            .stdout.split('\n')
            .filter((args) => args.includes(`--config ${join(lane, 'vite.config.mjs')}`)).length;

    const launch = async (script: 'qa:boot' | 'qa:recover', detached = true) => {
        const log = join(dir, 'launch.log');
        const fd = openSync(log, 'w');
        const child = spawn('npm', ['run', '-s', script], { cwd: tree, env, detached, stdio: ['ignore', fd, fd] });
        closeSync(fd);
        if (!child.pid) throw new Error('Failed to spawn npm');
        if (detached) processGroups.push(child.pid);
        const status = await new Promise<number | null>((resolve) => child.on('exit', resolve));
        return { leader: child.pid, status, output: readFileSync(log, 'utf8') };
    };

    const runInTree = (command: string, args: string[]) =>
        spawnSync(command, args, { cwd: tree, encoding: 'utf8', env, timeout: 60_000 });

    const expectDoctorOk = () => {
        const doctor = runInTree('bash', ['scripts/qa/doctor.sh']);
        expect(doctor.status, doctor.stdout).toBe(0);
        expect(doctor.stdout).not.toContain('FAIL');
    };

    const readyLine = () => `READY http://127.0.0.1:${port} ${api}\n`;

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), 'boot-worktree-'));
        lane = join(dir, 'lane');
        tree = join(dir, 'tree');
        calls = join(dir, 'calls.log');
        vites = join(dir, 'vites.jsonl');
        processGroups = [];

        const main = join(dir, 'main');
        mkdirSync(join(main, 'scripts/qa'), { recursive: true });
        mkdirSync(join(main, 'supabase/functions'), { recursive: true });
        for (const file of ['boot-lane.sh', 'lane-lib.sh', 'doctor.sh', 'recover.sh', 'required-settings.txt']) {
            copyFileSync(join(ROOT, 'scripts/qa', file), join(main, 'scripts/qa', file));
        }
        const scripts = { 'qa:boot': 'bash scripts/qa/boot-lane.sh', 'qa:recover': 'bash scripts/qa/recover.sh' };
        writeFileSync(join(main, 'package.json'), JSON.stringify({ name: 'fixture', scripts }));
        writeFileSync(join(main, 'index.html'), MARKER);
        writeFileSync(join(main, 'supabase/config.toml'), '[api]\nport = 54321\n');
        writeFileSync(join(main, 'supabase/functions/deno.json'), '{}\n');
        writeFileSync(join(main, '.gitignore'), 'node_modules/\n');
        git(main, 'init', '-q');
        git(main, 'add', '-A');
        git(main, 'commit', '-qm', 'fixture');
        git(main, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');

        mkdirSync(join(tree, 'node_modules/vite/dist/node'), { recursive: true });
        mkdirSync(join(tree, 'node_modules/.bin'), { recursive: true });
        writeFileSync(join(tree, 'node_modules/vite/dist/node/index.js'), '');
        writeExecutable(join(tree, 'node_modules/.bin/vite'), VITE_STUB);

        api = `http://127.0.0.1:${(await startHttp('api', 0, 'api')).port}`;
        const free = await startHttp('free', 0, '');
        killProcessGroup(free.pid);
        port = free.port;

        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const stub = (name: string, body: string) =>
            writeExecutable(join(bin, name), `#!/usr/bin/env bash\necho "${name} $1" >>"$FIXTURE_CALLS"\n${body}\n`);
        stub('supabase', `echo '${JSON.stringify({ env: { API_URL: api, ANON_KEY: 'fixture' } })}'`);
        stub('deno', `echo "${api}" >"\${@: -1}"\nexec sleep 300`);
        stub('stripe', `[ "$2" = --print-secret ] && echo whsec_fixture && exit 0\necho 'Ready!'\nexec sleep 300`);
        stubNonRootId(bin);

        const settings = readFileSync(join(ROOT, 'scripts/qa/required-settings.txt'), 'utf8').trim().split('\n');
        env = {
            ...Object.fromEntries(settings.map((name) => [name, 'fixture'])),
            STRIPE_SECRET_KEY_TEST: 'sk_test_fixture',
            TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
            VITE_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            HOME: dir,
            npm_config_update_notifier: 'false',
            CLEFFY_QA_LANE_DIR: lane,
            CLEFFY_QA_APP_PORT: String(port),
            FIXTURE_CALLS: calls,
            FIXTURE_VITES: vites,
        };
    });

    afterEach(() => {
        for (const name of ['functions', 'stripe-listen']) {
            if (existsSync(join(lane, `${name}.pid`))) killProcessGroup(lanePid(name));
        }
        startedVites()
            .flatMap(({ pid, child }) => [pid, child])
            .filter(isLive)
            .forEach((pid) => process.kill(pid, 'SIGKILL'));
        processGroups.forEach(killProcessGroup);
        rmSync(dir, { recursive: true, force: true });
    });

    it(
        'a lane booted under a group leader keeps its Vite owned after the launcher exits',
        { timeout: 180_000 },
        async () => {
            const first = await launch('qa:boot');
            expect(first.status, first.output).toBe(0);
            expect(first.output).toContain(readyLine());

            const vite = lanePid('vite');
            expect(isLive(first.leader)).toBe(false);
            expect(listenerPids(port)).toEqual([vite]);
            expect(psField(vite, 'pgid')).toBe(String(first.leader));
            expect(factoryOwns(first.leader, port)).toBe(true);
            expect(servedPage(port)).toBe(MARKER);
            expectDoctorOk();

            const callsBefore = readFileSync(calls, 'utf8');
            const reuse = await launch('qa:boot');
            expect(reuse.status, reuse.output).toBe(0);
            expect(reuse.output).toBe(readyLine());
            expect(readFileSync(calls, 'utf8')).toBe(callsBefore);
            expect(lanePid('vite')).toBe(vite);
            expect(listenerPids(port)).toEqual([vite]);
            expect(laneViteCount()).toBe(1);
            expect(factoryOwns(first.leader, port)).toBe(true);
        },
    );

    it(
        'an unrelated healthy listener on the lane port is refused and never signalled',
        { timeout: 180_000 },
        async () => {
            const refusal = `FAILED vite-start: something this lane did not start answers at http://127.0.0.1:${port}`;
            const stranger = await startHttp('stranger', port, 'app=stranger');

            const expectRefused = async (script: 'qa:boot' | 'qa:recover') => {
                const result = await launch(script);
                await waitForSignalFlush();
                expect(result.status, result.output).not.toBe(0);
                expect(result.output).toContain(refusal);
                expect(result.output).not.toContain('READY ');
                expect(factoryOwns(result.leader, port)).toBe(false);
                expect(existsSync(join(lane, 'vite.pid'))).toBe(false);
                expect(listenerPids(port)).toEqual([stranger.pid]);
                expect(servedPage(port)).toBe('app=stranger');
                expect(existsSync(stranger.signalLog)).toBe(false);
            };

            await expectRefused('qa:boot');

            expectDoctorOk();
            await expectRefused('qa:boot');

            writeFileSync(join(lane, 'vite.pid'), `${stranger.pid}\n`);
            await expectRefused('qa:boot');

            writeFileSync(join(lane, 'vite.pid'), `${stranger.pid}\n`);
            await expectRefused('qa:recover');

            expect(startedVites()).toEqual([]);
        },
    );

    it('restart and recovery stop the owned Vite and its child within the bound', { timeout: 180_000 }, async () => {
        const ownership = () => {
            const paths = [tree, join(tree, '.git'), join(dir, 'main/.git')];
            return spawnSync('stat', ['-c', '%u:%g %a %n', ...paths], { encoding: 'utf8' }).stdout;
        };
        const ownershipBefore = ownership();
        const first = await launch('qa:boot');
        expect(first.status, first.output).toBe(0);

        const recovered = await launch('qa:recover');
        expect(recovered.status, recovered.output).toBe(0);
        expect(startedVites()).toHaveLength(2);
        const [firstVite, secondVite] = startedVites() as [StartedVite, StartedVite];
        expect([firstVite.pid, firstVite.child].filter(isLive)).toEqual([]);
        expect(listenerPids(port)).toEqual([secondVite.pid]);
        expect(factoryOwns(recovered.leader, port)).toBe(true);
        expect(servedPage(port)).toBe(MARKER);
        expectDoctorOk();

        const restartStartedAt = Date.now();
        const restart = runInTree('bash', ['-c', 'source scripts/qa/boot-lane.sh; start_vite']);
        expect(restart.status, restart.stdout + restart.stderr).toBe(0);
        expect(Date.now() - restartStartedAt).toBeLessThan(13_000);
        expect([secondVite.pid, secondVite.child].filter(isLive)).toEqual([]);
        const answered = runInTree('bash', ['-c', 'source scripts/qa/boot-lane.sh; wait_for "$APP_URL/" GET']);
        expect(answered.status, answered.stdout).toBe(0);
        expect(listenerPids(port)).toEqual([lanePid('vite')]);
        expect(laneViteCount()).toBe(1);
        expect(servedPage(port)).toBe(MARKER);
        expectDoctorOk();

        expect(ownership()).toBe(ownershipBefore);
        expect(git(tree, 'status', '--porcelain')).toBe('');
    });

    it(
        'a standalone boot without its own process group keeps serving after it exits',
        { timeout: 180_000 },
        async () => {
            const result = await launch('qa:boot', false);
            expect(result.status, result.output).toBe(0);
            expect(result.output).toContain(readyLine());
            expect(servedPage(port)).toBe(MARKER);
            expectDoctorOk();
        },
    );

    it(
        'a boot that leads a terminal session keeps serving after the terminal hangs up',
        { timeout: 180_000 },
        async () => {
            const result = runInTree('script', ['-qec', 'npm run -s qa:boot', '/dev/null']);
            expect(result.status, result.stdout + result.stderr).toBe(0);
            expect(result.stdout).toContain('READY ');
            await waitForSignalFlush();
            expect(isLive(lanePid('vite'))).toBe(true);
            expect(servedPage(port)).toBe(MARKER);
            expectDoctorOk();
        },
    );
});
