import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

        const startViteRes = runBash(`source "$1"; REPO_ROOT="${fakeRepo}"; start_vite`);
        await waitForSignalFlush();
        expect(startViteRes.status, startViteRes.stderr).toBe(0);
        expect(isLive(unrelatedPid)).toBe(true);
        expect(existsSync(signalLog)).toBe(false);
        if (existsSync(vitePidfile)) {
            expect(readFileSync(vitePidfile, 'utf8').trim()).not.toBe(String(unrelatedPid));
        }
    });
});
