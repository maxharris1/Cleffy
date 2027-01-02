import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    accessSync,
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = process.cwd();
const PREPARE_SCRIPT = 'scripts/qa/prepare-worktree.sh';
const QA_FILES = [
    PREPARE_SCRIPT,
    'scripts/qa/boot-lane.sh',
    'scripts/qa/lane-lib.sh',
    'scripts/qa/required-settings.txt',
] as const;

const UNPRIVILEGED_ID = 65_534;
const WATCHDOG_AFTER_RECORDS_MS = 250;
const OUTER_GRACE_MS = 800;
const OUTER_GRACE_CEILING_MS = 1_200;
const DELAYED_WRITE_MS = 2_000;
const OBSERVER_SETTLE_MS = 400;
const OBSERVER_POLL_MS = 50;
const OBSERVER_TAIL_MS = 1_000;
const CASE_TIMEOUT_MS = 30_000;

type InstallerVariant = 'responsive' | 'resistant' | 'responsive-parent' | 'escaped' | 'partial-vite';
type StopMode = 'term-kill' | 'forced';

interface ProcStat {
    state: string;
    ppid: number;
    pgid: number;
    starttime: string;
}

interface ProcessRecord {
    role: string;
    pid: number;
    pgid: number;
    starttime: string;
}

interface ObserverConfig {
    fixtureRoot: string;
    tree2Modules: string;
    lateMarkers: string[];
    recorded: ProcessRecord[];
    ignoredProcesses?: Pick<ProcessRecord, 'pid' | 'starttime'>[];
    preReadyPath: string;
    stopSignalPath: string;
    reportPath: string;
    settleMs: number;
    pollIntervalMs: number;
    maxWaitForStopMs: number;
}

interface FixtureProcessMatch {
    pid: number;
    starttime: string;
    cmdline: string;
}

interface ObserverReport {
    observerPid: number;
    observerPgid: number;
    preStopSeenPids: number[];
    sampleCount: number;
    settledSampleCount: number;
    postSettleRecordedSurvivors: ProcessRecord[];
    postSettleFixtureSurvivors: FixtureProcessMatch[];
    lateMarkersSeen: string[];
    lateMarkersPresentAtEnd: string[];
    nodeModulesPresentAtEnd: boolean;
}

interface OuterExit {
    stderr: string;
    code: number | null;
    signal: NodeJS.Signals | null;
}

interface ScriptContract {
    prepareTimeout: string;
    installEnv: string[];
    installArgs: string[];
}

interface NpmCallRecord {
    argv: string[];
    ignoreScripts?: string;
    env: NodeJS.ProcessEnv;
}

interface Fixture {
    root: string;
    tree2: string;
    stubDir: string;
    recordsDir: string;
    reportDir: string;
    laneDir: string;
    homeDir: string;
    insideLateMarker: string;
    outsideLateMarker: string;
}

const resolveExecutable = (name: string): string => {
    const dirs = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(Boolean);
    for (const dir of dirs) {
        const candidate = join(dir, name);
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            continue;
        }
    }
    throw new Error(`Could not locate executable ${name} on PATH`);
};

const readProcStat = (pid: number): ProcStat | null => {
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rp = raw.lastIndexOf(')');
        if (rp === -1) return null;
        const rest = raw.slice(rp + 2).split(' ');
        const state = rest[0];
        const ppid = Number(rest[1]);
        const pgid = Number(rest[2]);
        const starttime = rest[19];
        if (!state || !starttime || !Number.isFinite(ppid) || !Number.isFinite(pgid)) {
            return null;
        }
        return { state, ppid, pgid, starttime };
    } catch {
        return null;
    }
};

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const sendSignal = (target: number, signal: NodeJS.Signals): boolean => {
    try {
        process.kill(target, signal);
        return true;
    } catch {
        return false;
    }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitAtLeastMs = async (startNs: bigint, targetMs: number): Promise<void> => {
    for (;;) {
        const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        const remainingMs = targetMs - elapsedMs;
        if (remainingMs <= 0) return;
        await sleep(Math.min(remainingMs, 50));
    }
};

const waitForJsonFile = async <T>(filePath: string, timeoutMs: number): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(filePath)) {
            try {
                const raw = readFileSync(filePath, 'utf8').trim();
                if (raw.length > 0) {
                    return JSON.parse(raw) as T;
                }
            } catch {
                await sleep(25);
                continue;
            }
        }
        await sleep(25);
    }
    throw new Error(`Timed out waiting for ${filePath}`);
};

const writeJsonAtomic = (filePath: string, payload: unknown): void => {
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`);
    renameSync(tmpPath, filePath);
};

const OBSERVER_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');

const cfg = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));

const readStat = (pid) => {
    try {
        const raw = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const rp = raw.lastIndexOf(')');
        if (rp === -1) return null;
        const rest = raw.slice(rp + 2).split(' ');
        if (rest.length < 20) return null;
        const ppid = Number(rest[1]);
        const pgid = Number(rest[2]);
        if (!Number.isFinite(ppid) || !Number.isFinite(pgid)) return null;
        return { state: rest[0], ppid, pgid, starttime: rest[19] };
    } catch {
        return null;
    }
};

const isLiveRecord = (rec) => {
    const st = readStat(rec.pid);
    return st !== null && !/^[ZX]/.test(st.state) && st.starttime === rec.starttime;
};

const scanFixtureProcesses = () => {
    const matches = [];
    let entries;
    try {
        entries = fs.readdirSync('/proc');
    } catch {
        return matches;
    }
    for (const entry of entries) {
        if (!/^[1-9][0-9]*$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        const st = readStat(pid);
        if (!st || /^[ZX]/.test(st.state)) continue;
        if (cfg.ignoredProcesses?.some(p => p.pid === pid && p.starttime === st.starttime)) continue;
        let cmdline = '';
        try {
            cmdline = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\\0+/g, ' ').trim();
        } catch {}
        let cwd = '';
        try {
            cwd = fs.readlinkSync('/proc/' + pid + '/cwd');
        } catch {}
        const matchesCmdline = cmdline.includes(cfg.fixtureRoot);
        const matchesCwd = cwd === cfg.fixtureRoot || cwd.startsWith(cfg.fixtureRoot + path.sep);
        if (matchesCmdline || matchesCwd) {
            matches.push({ pid, starttime: st.starttime, cmdline: cmdline || cwd });
        }
    }
    return matches;
};

const writeAtomic = (target, data) => {
    const tmp = target + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, target);
};

const waitBuf = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => {
    if (ms > 0) Atomics.wait(waitBuf, 0, 0, ms);
};

const selfStat = readStat(process.pid);
const preStopSeen = new Set();
const preDeadline = Date.now() + 500;
while (Date.now() < preDeadline) {
    for (const rec of cfg.recorded) {
        if (isLiveRecord(rec)) preStopSeen.add(rec.pid);
    }
    if (preStopSeen.size >= cfg.recorded.length) break;
    pause(20);
}
writeAtomic(cfg.preReadyPath, {
    observerPid: process.pid,
    observerPgid: selfStat ? selfStat.pgid : 0,
    preStopSeenPids: Array.from(preStopSeen),
});

const stopWaitDeadline = Date.now() + cfg.maxWaitForStopMs;
let stopInfo = null;
while (Date.now() < stopWaitDeadline) {
    if (fs.existsSync(cfg.stopSignalPath)) {
        try {
            const raw = fs.readFileSync(cfg.stopSignalPath, 'utf8').trim();
            if (raw.length > 0) {
                stopInfo = JSON.parse(raw);
                break;
            }
        } catch {}
    }
    pause(20);
}

const stopCompletedAtMs = stopInfo ? stopInfo.stopCompletedAtMs : Date.now();
const windowEndMs = stopInfo ? stopInfo.windowEndMs : Date.now() + 500;
const settledAtMs = stopCompletedAtMs + cfg.settleMs;

const recordedSurvivors = new Map();
const fixtureSurvivors = new Map();
const lateMarkersSeen = new Set();
let sampleCount = 0;
let settledSampleCount = 0;

const sample = () => {
    const now = Date.now();
    sampleCount += 1;
    for (const marker of cfg.lateMarkers) {
        if (fs.existsSync(marker)) lateMarkersSeen.add(marker);
    }
    if (now >= settledAtMs) {
        settledSampleCount += 1;
        for (const rec of cfg.recorded) {
            if (isLiveRecord(rec) && !recordedSurvivors.has(rec.pid)) {
                recordedSurvivors.set(rec.pid, rec);
            }
        }
        for (const match of scanFixtureProcesses()) {
            if (!fixtureSurvivors.has(match.pid)) {
                fixtureSurvivors.set(match.pid, match);
            }
        }
    }
};

for (;;) {
    sample();
    const remaining = windowEndMs - Date.now();
    if (remaining <= 0) break;
    pause(Math.min(cfg.pollIntervalMs, remaining));
}
sample();

writeAtomic(cfg.reportPath, {
    observerPid: process.pid,
    observerPgid: selfStat ? selfStat.pgid : 0,
    preStopSeenPids: Array.from(preStopSeen),
    sampleCount,
    settledSampleCount,
    postSettleRecordedSurvivors: Array.from(recordedSurvivors.values()),
    postSettleFixtureSurvivors: Array.from(fixtureSurvivors.values()),
    lateMarkersSeen: Array.from(lateMarkersSeen),
    lateMarkersPresentAtEnd: cfg.lateMarkers.filter((marker) => fs.existsSync(marker)),
    nodeModulesPresentAtEnd: fs.existsSync(cfg.tree2Modules),
});
`;

const partialVite = `mkdir -p node_modules/partial node_modules/.bin
echo unfinished > node_modules/partial/marker.txt
printf '#!/bin/bash\\ntouch ../service-calls\\n' > node_modules/.bin/vite
chmod +x node_modules/.bin/vite`;

const readScriptContract = (scriptPath: string): ScriptContract => {
    const script = `
        unset CLEFFY_QA_PREPARE_TIMEOUT
        source "$1"
        printf '%s\\0' "$PREPARE_TIMEOUT" "\${#INSTALL_ENV[@]}" "\${INSTALL_ENV[@]}" "\${INSTALL_ARGS[@]}"
    `;
    const fields = execFileSync('bash', ['-c', script, '_', scriptPath], {
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
    }).split('\0');
    const envEnd = 2 + Number(fields[1]);
    return { prepareTimeout: fields[0]!, installEnv: fields.slice(2, envEnd), installArgs: fields.slice(envEnd, -1) };
};

const checkInstallerArgs = (args: string[]) => `
[ "$#" -eq ${args.length} ] || exit 99
for expected in ${args.map(shellQuote).join(' ')}; do
    [ "$1" = "$expected" ] || exit 99
    shift
done`;

const buildStubInstaller = (fixture: Fixture, variant: InstallerVariant, args: string[]): string => {
    const installerIgnoresTerm = variant === 'resistant' || variant === 'escaped' || variant === 'partial-vite';
    const descendantIgnoresTerm = variant !== 'responsive';
    const descendantEscapes = variant === 'escaped';
    const delaySec = (DELAYED_WRITE_MS / 1000).toFixed(2);

    const recordFn = [
        'record_pid() {',
        '    local role="$1" pid="$2" stats pgid start tmp',
        '    stats="$(awk \'{ sub(/^.*\\) /, ""); print $3, $20 }\' "/proc/$pid/stat")"',
        '    read -r pgid start <<<"$stats"',
        `    tmp=${shellQuote(fixture.recordsDir)}/"$role.json.tmp.$pid"`,
        '    printf \'{"role":"%s","pid":%s,"pgid":%s,"starttime":"%s"}\\n\' "$role" "$pid" "$pgid" "$start" >"$tmp"',
        `    mv "$tmp" ${shellQuote(fixture.recordsDir)}/"$role.json"`,
        '}',
    ].join('\n');

    const descendantBody = [
        descendantIgnoresTerm ? "trap '' TERM" : '',
        'stats="$(awk \'{ sub(/^.*\\) /, ""); print $3, $20 }\' "/proc/$$/stat")"',
        'read -r pgid start <<<"$stats"',
        'tmp="$1/descendant.json.tmp.$$"',
        'printf \'{"role":"descendant","pid":%s,"pgid":%s,"starttime":"%s"}\\n\' "$$" "$pgid" "$start" >"$tmp"',
        'mv "$tmp" "$1/descendant.json"',
        `sleep ${delaySec}`,
        'mkdir -p "$3/node_modules"',
        'touch "$3/node_modules/late" "$2"',
        'exec sleep 5',
    ]
        .filter(Boolean)
        .join('\n');

    const descendantArgs = [
        shellQuote(descendantBody),
        '_',
        shellQuote(fixture.recordsDir),
        shellQuote(fixture.outsideLateMarker),
        shellQuote(fixture.tree2),
    ].join(' ');

    const spawnDescendant = descendantEscapes ? `setsid -f bash -c ${descendantArgs}` : `bash -c ${descendantArgs} &`;

    return [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        checkInstallerArgs(args),
        installerIgnoresTerm ? "trap '' TERM" : '',
        recordFn,
        variant === 'partial-vite' ? partialVite : 'mkdir -p node_modules/partial',
        spawnDescendant,
        'record_pid installer "$$"',
        `sleep ${delaySec}`,
        `mkdir -p ${shellQuote(join(fixture.tree2, 'node_modules'))}`,
        `touch ${shellQuote(fixture.insideLateMarker)} ${shellQuote(fixture.outsideLateMarker)}`,
        'exec sleep 5',
        '',
    ]
        .filter((line, idx, arr) => line !== '' || idx === arr.length - 1)
        .join('\n');
};

const readQaBoot = (dir: string): string => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
    };
    const qaBoot = pkg.scripts?.['qa:boot'];
    if (!qaBoot) {
        throw new Error(`${dir}/package.json is missing scripts["qa:boot"]`);
    }
    return qaBoot;
};

describe.skipIf(process.platform !== 'linux')(PREPARE_SCRIPT, () => {
    const npmAbs = resolveExecutable('npm');
    const repoQaBoot = readQaBoot(ROOT);
    let scriptContract: ScriptContract;
    let ciArgs: string[];

    beforeAll(() => {
        scriptContract = readScriptContract(join(ROOT, PREPARE_SCRIPT));
        ciArgs = scriptContract.installArgs.slice(1);
    });

    let fixture: Fixture;
    let cleanupTargets: Array<{ pid: number; starttime: string; group?: boolean }> = [];

    const registerForCleanup = (pid: number | undefined, group = false): void => {
        if (!pid || pid <= 1) return;
        const st = readProcStat(pid);
        if (st) {
            cleanupTargets.push({ pid, starttime: st.starttime, group });
        }
    };

    const killIfMatching = (pid: number, starttime: string, group = false): void => {
        const st = readProcStat(pid);
        if (!st || st.starttime !== starttime) return;
        if (group && st.pgid === pid) {
            sendSignal(-pid, 'SIGKILL');
        }
        sendSignal(pid, 'SIGKILL');
    };

    beforeEach(() => {
        cleanupTargets = [];
        const rawDir = mkdtempSync(join(tmpdir(), 'prepare-interruption-'));
        const root = realpathSync(rawDir);
        const tree2 = join(root, 'tree2');
        const stubDir = join(root, 'stub');
        const recordsDir = join(root, 'records');
        const reportDir = join(root, 'report');
        const laneDir = join(root, 'lane');
        const homeDir = join(root, 'home');

        mkdirSync(join(tree2, 'scripts/qa'), { recursive: true });
        mkdirSync(stubDir, { recursive: true });
        mkdirSync(recordsDir, { recursive: true });
        mkdirSync(reportDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });

        for (const relPath of QA_FILES) {
            const dest = join(tree2, relPath);
            copyFileSync(join(ROOT, relPath), dest);
            if (relPath.endsWith('.sh')) {
                chmodSync(dest, 0o755);
            }
        }

        writeFileSync(
            join(tree2, 'package.json'),
            JSON.stringify(
                {
                    name: 'cleffy-interruption-fixture',
                    private: true,
                    version: '0.0.0',
                    scripts: { 'qa:boot': repoQaBoot },
                },
                null,
                4,
            ),
        );
        writeFileSync(
            join(tree2, 'package-lock.json'),
            JSON.stringify(
                {
                    name: 'cleffy-interruption-fixture',
                    version: '0.0.0',
                    lockfileVersion: 3,
                    requires: true,
                    packages: {},
                },
                null,
                4,
            ),
        );

        fixture = {
            root,
            tree2,
            stubDir,
            recordsDir,
            reportDir,
            laneDir,
            homeDir,
            insideLateMarker: join(tree2, 'node_modules/late'),
            outsideLateMarker: join(root, 'outside-late.marker'),
        };
    });

    afterEach(() => {
        for (const target of cleanupTargets) {
            killIfMatching(target.pid, target.starttime, target.group);
        }
        cleanupTargets = [];
        execFileSync('chmod', ['-R', 'u+w', fixture.root]);
        rmSync(fixture.root, { recursive: true, force: true });
    });

    const spawnObserver = async (config: ObserverConfig): Promise<{ pid: number; pgid: number }> => {
        const cfgPath = join(fixture.reportDir, 'observer-config.json');
        writeJsonAtomic(cfgPath, config);
        const observer = spawn(process.execPath, ['-e', OBSERVER_SCRIPT, cfgPath], {
            cwd: ROOT,
            detached: true,
            stdio: 'ignore',
        });
        observer.unref();
        registerForCleanup(observer.pid, true);
        const ready = await waitForJsonFile<{ observerPid: number; observerPgid: number }>(config.preReadyPath, 5_000);
        return { pid: ready.observerPid, pgid: ready.observerPgid };
    };

    it('keeps fixture scripts and qa:boot command in parity with the repo', () => {
        for (const relPath of QA_FILES) {
            expect(readFileSync(join(fixture.tree2, relPath)).equals(readFileSync(join(ROOT, relPath)))).toBe(true);
        }
        expect(readScriptContract(join(fixture.tree2, PREPARE_SCRIPT))).toEqual(scriptContract);
        expect(scriptContract.prepareTimeout).toBe('600');
        expect(scriptContract.installArgs.slice(0, 2)).toEqual(['npm', 'ci']);
        expect(ciArgs).toContain('--ignore-scripts');
        expect(repoQaBoot).toBe('bash scripts/qa/prepare-worktree.sh && bash scripts/qa/boot-lane.sh');
        expect(readQaBoot(fixture.tree2)).toBe(repoQaBoot);
        writeOfflineTree(fixture.tree2, '0.0.2-fixture');
        expect(readQaBoot(fixture.tree2)).toBe(repoQaBoot);

        const stub = join(fixture.stubDir, 'npm');
        writeFileSync(stub, buildStubInstaller(fixture, 'responsive', ciArgs), { mode: 0o755 });
        for (const args of [
            ciArgs.slice(0, -1),
            [...ciArgs, '--unexpected'],
            [...ciArgs.slice(0, -1), '--unexpected'],
        ]) {
            expect(spawnSync(stub, args, { cwd: fixture.tree2, env: fixtureEnv() }).status).toBe(99);
        }
        expect(existsSync(join(fixture.tree2, 'node_modules'))).toBe(false);
    });

    it(
        'observer sensitivity control reports an unowned TERM-ignoring fixture process as a survivor',
        { timeout: CASE_TIMEOUT_MS },
        async () => {
            const markerArg = join(fixture.root, 'unowned-stray');
            const stray = spawn('bash', ['-c', 'trap "" TERM; sleep 30; :', '_', markerArg], {
                cwd: tmpdir(),
                detached: true,
                stdio: 'ignore',
            });
            stray.unref();
            expect(stray.pid).toBeDefined();
            const strayPid = stray.pid!;
            const strayStat = readProcStat(strayPid);
            expect(strayStat).not.toBeNull();
            registerForCleanup(strayPid, true);

            const strayRecord: ProcessRecord = {
                role: 'unowned-stray',
                pid: strayPid,
                pgid: strayStat!.pgid,
                starttime: strayStat!.starttime,
            };

            const preReadyPath = join(fixture.reportDir, 'observer-ready.json');
            const stopSignalPath = join(fixture.reportDir, 'stop-sent.json');
            const reportPath = join(fixture.reportDir, 'observer.json');

            const observer = await spawnObserver({
                fixtureRoot: fixture.root,
                tree2Modules: join(fixture.tree2, 'node_modules'),
                lateMarkers: [fixture.insideLateMarker, fixture.outsideLateMarker],
                recorded: [strayRecord],
                ignoredProcesses: [{ pid: strayPid, starttime: '0' }],
                preReadyPath,
                stopSignalPath,
                reportPath,
                settleMs: 100,
                pollIntervalMs: OBSERVER_POLL_MS,
                maxWaitForStopMs: 5_000,
            });

            process.kill(strayPid, 'SIGTERM');
            const now = Date.now();
            writeJsonAtomic(stopSignalPath, { stopCompletedAtMs: now, windowEndMs: now + 350 });

            const report = await waitForJsonFile<ObserverReport>(reportPath, 5_000);
            expect(observer.pid).not.toBe(process.pid);
            expect(report.preStopSeenPids).toContain(strayPid);
            expect(report.settledSampleCount).toBeGreaterThan(0);
            expect(report.postSettleRecordedSurvivors.some((rec) => rec.pid === strayPid)).toBe(true);
            expect(report.postSettleFixtureSurvivors.some((match) => match.pid === strayPid)).toBe(true);
        },
    );

    const matrix: Array<[InstallerVariant, StopMode]> = [
        ['responsive', 'term-kill'],
        ['responsive', 'forced'],
        ['resistant', 'term-kill'],
        ['resistant', 'forced'],
        ['responsive-parent', 'term-kill'],
        ['responsive-parent', 'forced'],
        ['escaped', 'term-kill'],
        ['escaped', 'forced'],
    ];

    const fixtureEnv = (...dirs: (string | undefined)[]): NodeJS.ProcessEnv => ({
        PATH: [...dirs, process.env.PATH ?? '/usr/bin:/bin'].filter(Boolean).join(delimiter),
        HOME: fixture.homeDir,
        CLEFFY_QA_LANE_DIR: fixture.laneDir,
        TMPDIR: process.env.TMPDIR,
        npm_config_offline: 'true',
    });

    const snapshotTree = (target: string): string[] => {
        const rows: string[] = [];
        const visit = (rel: string) => {
            const path = join(target, rel);
            const st = lstatSync(path, { bigint: true });
            const content = st.isSymbolicLink() ? readlinkSync(path) : st.isFile() ? readFileSync(path, 'base64') : '';
            rows.push([rel, st.mode, st.size, st.mtimeNs, st.ino, content].join('|'));
            if (st.isDirectory()) {
                for (const name of readdirSync(path).sort()) visit(join(rel, name));
            }
        };
        visit('');
        return rows;
    };

    const writeOfflineTree = (dir: string, version: string) => {
        const { root } = fixture;
        const src = join(root, version, 'package');
        mkdirSync(join(src, 'bin'), { recursive: true });
        mkdirSync(join(src, 'dist/node'), { recursive: true });
        const canary = `touch ${shellQuote(join(root, 'lifecycle-ran'))}`;
        const scripts = { preinstall: canary, install: canary, postinstall: canary, prepare: canary };
        const bin = { vite: 'bin/vite.js' };
        writeJsonAtomic(join(src, 'package.json'), { name: 'vite', version, bin, scripts });
        writeFileSync(join(src, 'bin/vite.js'), '#!/bin/bash\ntouch ../service-calls\n', { mode: 0o755 });
        writeFileSync(join(src, 'dist/node/index.js'), 'export {};\n');
        const archive = `vite-${version}.tgz`;
        const tarball = join(root, archive);
        execFileSync('tar', ['-czf', tarball, '-C', join(root, version), 'package']);
        const integrity = 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64');

        mkdirSync(dir, { recursive: true });
        const resolved = `file:../${archive}`;
        const pkg = { name: 'fixture', version: '0.0.0', devDependencies: { vite: resolved } };
        writeJsonAtomic(join(dir, 'package.json'), { ...pkg, scripts: { ...scripts, 'qa:boot': repoQaBoot } });
        writeJsonAtomic(join(dir, 'package-lock.json'), {
            name: pkg.name,
            version: pkg.version,
            lockfileVersion: 3,
            packages: {
                '': { ...pkg, hasInstallScript: true },
                'node_modules/vite': { version, resolved, integrity, dev: true, hasInstallScript: true, bin },
            },
        });
        writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    };

    const startSiblingLane = async (tree1: string) => {
        const lane = join(fixture.root, 'laneB');
        mkdirSync(lane);
        const ready = join(lane, 'start.json');
        const signalMarker = join(fixture.root, 'sibling-signal');
        const script = `
            const fs = require('node:fs');
            for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
                process.on(signal, () => fs.writeFileSync(process.argv[2], signal));
            }
            fs.writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid }));
            setInterval(() => {}, 1000);
        `;
        const child = spawn(process.execPath, ['-e', script, ready, signalMarker], {
            cwd: tree1,
            env: { ...fixtureEnv(), CLEFFY_QA_LANE_DIR: lane },
            detached: true,
            stdio: 'ignore',
        });
        child.unref();
        registerForCleanup(child.pid, true);
        const { pid } = await waitForJsonFile<{ pid: number }>(ready, 5_000);
        expect(pid).toBe(child.pid);
        const { pgid, starttime } = readProcStat(pid)!;
        const record = { role: 'sibling', pid, pgid, starttime };
        for (const file of ['vite.pid', 'functions.pid']) writeFileSync(join(lane, file), String(pid));
        const before = snapshotTree(lane);
        const assertIntact = () => {
            expect(readProcStat(pid)).toMatchObject({ pgid, starttime, state: expect.stringMatching(/^[^ZX]/) });
            expect(existsSync(signalMarker)).toBe(false);
            expect(snapshotTree(lane)).toEqual(before);
        };
        return { record, assertIntact };
    };

    const setupOfflineFixture = async () => {
        const { root, tree2, laneDir } = fixture;
        const tree1 = join(root, 'tree1');
        const siblingModules = join(tree1, 'node_modules');
        const modules = join(tree2, 'node_modules');
        writeOfflineTree(tree1, '0.0.1-fixture');
        writeOfflineTree(tree2, '0.0.2-fixture');
        execFileSync(npmAbs, [...ciArgs, '--offline'], {
            cwd: tree1,
            env: fixtureEnv(),
        });
        accessSync(join(siblingModules, '.bin/vite'), constants.X_OK);
        accessSync(join(siblingModules, 'vite/dist/node/index.js'), constants.R_OK);
        const before = snapshotTree(siblingModules);
        const git = (...args: string[]) =>
            execFileSync('git', args, { cwd: tree2, env: fixtureEnv(), encoding: 'utf8' });
        git('init', '-q');
        git('add', '.');
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');

        const serviceDir = join(root, 'services');
        mkdirSync(serviceDir);
        const calls = join(root, 'service-calls');
        for (const tool of ['supabase', 'stripe', 'deno', 'npx', 'curl']) {
            writeFileSync(join(serviceDir, tool), `#!/bin/bash\necho "$0" >> ${shellQuote(calls)}\nexit 1\n`, {
                mode: 0o755,
            });
        }
        const npmLog = join(root, 'npm-calls');
        const recorder = `#!/usr/bin/env node
const argv = process.argv.slice(2);
const call = { argv, ignoreScripts: process.env.npm_config_ignore_scripts, env: process.env };
require('node:fs').appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(call) + '\\n');
const env = { ...process.env, npm_config_offline: 'true' };
process.exit(require('node:child_process').spawnSync(${JSON.stringify(npmAbs)}, argv, { env, stdio: 'inherit' }).status ?? 1);
`;
        writeFileSync(join(serviceDir, 'npm'), recorder, { mode: 0o755 });
        const npmCalls = (): NpmCallRecord[] =>
            existsSync(npmLog)
                ? readFileSync(npmLog, 'utf8')
                      .trim()
                      .split('\n')
                      .map((line) => JSON.parse(line))
                : [];
        const laneB = await startSiblingLane(tree1);
        const assertIntact = () => {
            expect(existsSync(calls)).toBe(false);
            expect(existsSync(join(root, 'lifecycle-ran'))).toBe(false);
            for (const file of ['start.json', 'vite.pid', 'functions.pid', 'stripe-listen.pid', 'functions.url']) {
                expect(existsSync(join(laneDir, file)), file).toBe(false);
            }
            expect(snapshotTree(siblingModules)).toEqual(before);
            laneB.assertIntact();
        };
        return {
            modules,
            siblingModules,
            git,
            sibling: laneB.record,
            serviceDir,
            env: fixtureEnv(serviceDir),
            npmCalls,
            assertIntact,
        };
    };

    it.each(['sticky directory', 'regular file'])(
        'isolates offline installs when the host cache is a %s',
        async (kind) => {
            const cache = join(fixture.root, 'host-cache');
            if (kind === 'sticky directory') {
                const tmp = join(cache, '_cacache/tmp');
                mkdirSync(tmp, { recursive: true });
                chmodSync(cache, 0o1777);
                chmodSync(tmp, 0o555);
            } else {
                writeFileSync(cache, '');
            }
            const before = snapshotTree(cache);
            vi.stubEnv('npm_config_cache', cache);
            try {
                const { assertIntact } = await setupOfflineFixture();
                assertIntact();
                expect(snapshotTree(cache)).toEqual(before);
            } finally {
                vi.unstubAllEnvs();
            }
        },
    );

    const checkDeps = 'source scripts/qa/boot-lane.sh && check_worktree_deps';
    const invalidExisting = 'existing node_modules has no worktree-local vite; refusing to replace it';
    const timeoutArgs = ['-k', `${OUTER_GRACE_MS / 1000}s`, '15s'];
    const prepare = (env: NodeJS.ProcessEnv, args = [PREPARE_SCRIPT], user: { uid?: number; gid?: number } = {}) =>
        spawnSync('timeout', [...timeoutArgs, 'bash', ...args], {
            cwd: fixture.tree2,
            env,
            encoding: 'utf8',
            ...user,
        });

    const expectLocalVite = (modules: string, env: NodeJS.ProcessEnv) => {
        execFileSync('bash', ['-c', checkDeps], { cwd: fixture.tree2, env });
        expect(lstatSync(modules).isDirectory()).toBe(true);
        expect(lstatSync(join(modules, 'vite')).isDirectory()).toBe(true);
        const manifest = join(modules, 'vite/package.json');
        expect(JSON.parse(readFileSync(manifest, 'utf8')).version).toBe('0.0.2-fixture');
        return manifest;
    };

    const callerOverrides = { npm_config_ignore_scripts: 'false', npm_config_script_shell: '/bin/false' };

    it('installs tree2 dependencies cold and reuses them when read-only', { timeout: CASE_TIMEOUT_MS }, async () => {
        const { modules, env, assertIntact, npmCalls, git } = await setupOfflineFixture();
        const head = git('rev-parse', 'HEAD');
        const cold = prepare({ ...env, ...callerOverrides });
        expect(cold.status, cold.stderr).toBe(0);
        const manifest = expectLocalVite(modules, env);
        expect(npmCalls()).toMatchObject([{ argv: ciArgs, ignoreScripts: 'true' }]);
        expect(git('rev-parse', 'HEAD')).toBe(head);
        expect(git('status', '--porcelain')).toBe('');
        assertIntact();

        const inode = lstatSync(manifest).ino;
        execFileSync('chmod', ['-R', 'a-w', fixture.tree2]);
        try {
            const before = snapshotTree(modules);
            const reuse = prepare(env);
            expect(reuse.status, reuse.stderr).toBe(0);
            expect(reuse.stdout).toBe('');
            expect(reuse.stderr).toBe('');
            expect(npmCalls()).toHaveLength(1);
            expect(lstatSync(manifest).ino).toBe(inode);
            expect(snapshotTree(modules)).toEqual(before);
            assertIntact();
        } finally {
            execFileSync('chmod', ['-R', 'u+w', fixture.tree2]);
        }
    });

    it('scrubs caller secrets and enforces ignore-scripts during npm ci', { timeout: CASE_TIMEOUT_MS }, async () => {
        const { env, assertIntact, npmCalls } = await setupOfflineFixture();
        const sentinel = 'SENTINEL-7f3c9e1d';
        const result = prepare({
            ...env,
            ...callerOverrides,
            SUPABASE_SERVICE_ROLE_KEY: sentinel,
            STRIPE_SECRET_KEY_TEST: sentinel,
            GH_TOKEN: sentinel,
            ANTHROPIC_API_KEY: sentinel,
            TURNSTILE_SECRET_KEY: sentinel,
            NPM_TOKEN: sentinel,
        });
        expect(result.status, result.stderr).toBe(0);
        const calls = npmCalls();
        expect(calls).toHaveLength(1);
        const call = calls[0]!;
        expect(call.argv).toEqual(ciArgs);
        const allowed = new Set([...scriptContract.installEnv, 'npm_config_ignore_scripts']);
        for (const [name, value] of Object.entries(call.env)) {
            expect(allowed.has(name), name).toBe(true);
            expect(value, name).not.toContain(sentinel);
        }
        expect(call.env.npm_config_ignore_scripts).toBe('true');
        expect(call.env.npm_config_script_shell).toBeUndefined();
        assertIntact();
    });

    it.each(['non-root owner', 'unwritable cache and tmp', 'root-owned tree', 'missing owner'])(
        'handles preparation as simulated root with %s',
        { timeout: CASE_TIMEOUT_MS },
        async (scenario) => {
            const { root, tree2 } = fixture;
            const { modules, serviceDir, env, npmCalls, assertIntact } = await setupOfflineFixture();
            const ownerHome = join(root, 'owner-home');
            const stubs = join(root, 'root-stubs');
            const runuserCalls = join(root, 'runuser-calls');
            const ownerCalls = join(root, 'owner-calls');
            mkdirSync(stubs);
            mkdirSync(ownerHome);
            const stub = (tool: string, body: string) =>
                writeFileSync(join(stubs, tool), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
            stub(
                'runuser',
                `
                echo "$*" >> ${shellQuote(runuserCalls)}
                [ "$1" = -u ] && [ "$2" = fixture-owner ] && [ "$3" = -- ] || exit 99
                shift 3
                exec "$@"
            `,
            );
            // The scenarios simulate root over a tree a normal user owns. Under real
            // root the tree would be root's, with no owner to drop to, and root
            // ignores the read-only modes, so hand the fixture to a normal user.
            const user = process.getuid?.() === 0 ? { uid: UNPRIVILEGED_ID, gid: UNPRIVILEGED_ID } : {};
            const uid = user.uid ?? lstatSync(tree2).uid;
            stub(
                'getent',
                `
                [ "$1" = passwd ] && [ "$2" = ${uid} ] || exit 99
                [ -z "\${GETENT_STATUS:-}" ] || exit "$GETENT_STATUS"
                echo ${shellQuote(`fixture-owner:x:${uid}:${uid}::${ownerHome}:/bin/sh`)}
            `,
            );
            for (const tool of ['chown', 'chmod']) stub(tool, `echo "$0 $*" >> ${shellQuote(ownerCalls)}`);

            const unwritable = scenario === 'unwritable cache and tmp';
            const cache = join(root, unwritable ? 'root-cache' : 'owner-cache');
            const tmp = join(root, unwritable ? 'root-tmp' : 'owner-tmp');
            for (const dir of [cache, tmp]) {
                mkdirSync(dir);
                if (unwritable) chmodSync(dir, 0o555);
            }
            const ownership = () =>
                [tree2, join(tree2, '.git')].map((path) => {
                    const { uid, gid, mode } = lstatSync(path);
                    return { uid, gid, mode };
                });
            if (user.uid) execFileSync('chown', ['-R', `${user.uid}:${user.gid}`, root]);
            const before = ownership();
            const rootEnv = { ...fixtureEnv(stubs, serviceDir), npm_config_cache: cache, TMPDIR: tmp };
            const script = `
                source ${PREPARE_SCRIPT}
                id() { if [ "\${1:-}" = -u ]; then echo 0; else command id "$@"; fi; }
                umask 077
                ${unwritable ? `mktemp() { command mktemp ${shellQuote(join(root, 'prepare-log.XXXXXX'))}; }` : ''}
                ${scenario === 'root-owned tree' ? 'worktree_owner_uid() { echo 0; }' : ''}
                ${scenario === 'missing owner' ? 'export GETENT_STATUS=2' : ''}
                main
            `;
            const result = prepare(rootEnv, ['-c', script], user);
            expect(existsSync(ownerCalls)).toBe(false);
            expect(ownership()).toEqual(before);
            assertIntact();
            if (scenario === 'missing owner') {
                expect(result.status).toBe(1);
                expect(result.stderr.trim()).toBe(`FAILED worktree-prepare: cannot drop to worktree owner uid ${uid}`);
                expect(lstatSync(modules, { throwIfNoEntry: false })).toBeUndefined();
                expect(npmCalls()).toEqual([]);
                return;
            }

            expect(result.status, result.stderr).toBe(0);
            expectLocalVite(modules, env);
            const calls = npmCalls();
            expect(calls).toMatchObject([{ argv: ciArgs, ignoreScripts: 'true' }]);
            for (const name of ['', ...readdirSync(modules, { recursive: true, encoding: 'utf8' })]) {
                expect(lstatSync(join(modules, name)).mode & 0o004, name).toBeTruthy();
            }
            if (scenario === 'root-owned tree') {
                expect(existsSync(runuserCalls)).toBe(false);
                return;
            }
            const installs = readFileSync(runuserCalls, 'utf8')
                .split('\n')
                .filter((line) => line.startsWith('-u fixture-owner -- env -i '));
            expect(installs).toHaveLength(1);
            expect(
                installs[0]!.endsWith(` npm_config_ignore_scripts=true ${scriptContract.installArgs.join(' ')}`),
            ).toBe(true);
            const received = calls[0]!.env;
            expect(received.HOME).toBe(ownerHome);
            expect(received.USER).toBe('fixture-owner');
            expect(received.TMPDIR).toBe(unwritable ? undefined : tmp);
            expect(received.npm_config_cache).toBe(unwritable ? undefined : cache);
        },
    );

    const expectBootRefusal = (env: NodeJS.ProcessEnv, reason: string) => {
        const result = spawnSync('timeout', [...timeoutArgs, npmAbs, 'run', 'qa:boot'], {
            cwd: fixture.tree2,
            env,
            encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr.split('\n')).toContain(`FAILED worktree-prepare: ${reason}`);
    };

    const startStubBoot = async (variant: InstallerVariant, serviceDir?: string, timeout?: string) => {
        const stubPath = join(fixture.stubDir, 'npm');
        writeFileSync(stubPath, buildStubInstaller(fixture, variant, ciArgs), { mode: 0o755 });

        const spawnEnv = fixtureEnv(fixture.stubDir, serviceDir);
        expect(spawnEnv.CLEFFY_QA_PREPARE_TIMEOUT).toBeUndefined();

        if (timeout) spawnEnv.CLEFFY_QA_PREPARE_TIMEOUT = timeout;
        const outer = spawn(npmAbs, ['run', 'qa:boot'], {
            cwd: fixture.tree2,
            detached: true,
            stdio: timeout ? ['ignore', 'pipe', 'pipe'] : 'ignore',
            env: spawnEnv,
        });
        const outerExitPromise = new Promise<OuterExit>((resolve) => {
            let stderr = '';
            outer.stdout?.resume();
            outer.stderr?.setEncoding('utf8').on('data', (chunk) => {
                stderr += chunk;
            });
            outer.once('close', (code, signal) => resolve({ code, signal, stderr }));
        });

        expect(outer.pid).toBeDefined();
        const outerPid = outer.pid!;
        registerForCleanup(outerPid, true);

        const outerStat = readProcStat(outerPid);
        expect(outerStat).not.toBeNull();
        expect(outerStat!.pgid).toBe(outerPid);

        const [installer, descendant] = await Promise.all([
            waitForJsonFile<ProcessRecord>(join(fixture.recordsDir, 'installer.json'), 15_000),
            waitForJsonFile<ProcessRecord>(join(fixture.recordsDir, 'descendant.json'), 15_000),
        ]);
        const recordsReadyAtMs = Date.now();
        cleanupTargets.push({ pid: installer.pid, starttime: installer.starttime, group: true });
        cleanupTargets.push({ pid: descendant.pid, starttime: descendant.starttime, group: true });

        if (variant === 'partial-vite') {
            accessSync(join(fixture.tree2, 'node_modules/.bin/vite'), constants.X_OK);
            expect(existsSync(join(fixture.tree2, 'node_modules/vite/dist/node/index.js'))).toBe(false);
        }
        expect(installer.pgid).not.toBe(outerPid);
        if (variant === 'escaped') {
            expect(descendant.pgid).toBe(descendant.pid);
            expect(descendant.pgid).not.toBe(installer.pgid);
        } else {
            expect(descendant.pgid).toBe(installer.pgid);
        }

        return { outerPid, outerExitPromise, installer, descendant, recordsReadyAtMs };
    };

    const observeInstall = async (
        { outerPid, installer, descendant }: Awaited<ReturnType<typeof startStubBoot>>,
        sibling?: ProcessRecord,
        settleMs = OBSERVER_SETTLE_MS,
    ) => {
        const preReadyPath = join(fixture.reportDir, 'observer-ready.json');
        const stopSignalPath = join(fixture.reportDir, 'stop-sent.json');
        const reportPath = join(fixture.reportDir, 'observer.json');

        const observer = await spawnObserver({
            fixtureRoot: fixture.root,
            tree2Modules: join(fixture.tree2, 'node_modules'),
            lateMarkers: [fixture.insideLateMarker, fixture.outsideLateMarker],
            recorded: [installer, descendant],
            ignoredProcesses: sibling ? [sibling] : [],
            preReadyPath,
            stopSignalPath,
            reportPath,
            settleMs,
            pollIntervalMs: OBSERVER_POLL_MS,
            maxWaitForStopMs: 10_000,
        });
        expect(observer.pgid).not.toBe(outerPid);

        return { stopSignalPath, reportPath };
    };

    const expectCleanStop = (report: ObserverReport) => {
        expect(report.settledSampleCount).toBeGreaterThan(0);
        expect(report).toMatchObject({
            postSettleRecordedSurvivors: [],
            postSettleFixtureSurvivors: [],
            lateMarkersSeen: [],
            lateMarkersPresentAtEnd: [],
            nodeModulesPresentAtEnd: false,
        });
    };

    it(
        'enforces CLEFFY_QA_PREPARE_TIMEOUT and cleans up escaped descendants',
        { timeout: CASE_TIMEOUT_MS },
        async () => {
            const { serviceDir, sibling, assertIntact } = await setupOfflineFixture();
            const started = Date.now();
            const boot = await startStubBoot('escaped', serviceDir, '1');
            const exit = await boot.outerExitPromise;
            const stopCompletedAtMs = Date.now();
            expect(exit.code, exit.stderr).toBe(1);
            expect(exit.signal).toBeNull();
            expect(exit.stderr.split('\n')).toContain('FAILED worktree-prepare: npm ci timed out after 1s');
            expect(stopCompletedAtMs - started).toBeLessThan(10_000);

            const { stopSignalPath, reportPath } = await observeInstall(boot, sibling, 0);
            writeJsonAtomic(stopSignalPath, {
                stopCompletedAtMs,
                windowEndMs: boot.recordsReadyAtMs + DELAYED_WRITE_MS + OBSERVER_TAIL_MS,
            });
            expectCleanStop(await waitForJsonFile<ObserverReport>(reportPath, 10_000));
            assertIntact();
        },
    );

    const interruptedBootCase =
        (offline?: { serviceDir: string; sibling: ProcessRecord }) =>
        async (variant: InstallerVariant, stopMode: StopMode) => {
            const boot = await startStubBoot(variant, offline?.serviceDir);
            const { outerPid, outerExitPromise, installer, descendant, recordsReadyAtMs } = boot;
            const { stopSignalPath, reportPath } = await observeInstall(boot, offline?.sibling);
            const remainingWatchdogMs = recordsReadyAtMs + WATCHDOG_AFTER_RECORDS_MS - Date.now();
            if (remainingWatchdogMs > 0) {
                await sleep(remainingWatchdogMs);
            }

            let graceMs: number | null = null;
            if (stopMode === 'term-kill') {
                const termAtNs = process.hrtime.bigint();
                sendSignal(-outerPid, 'SIGTERM');
                await waitAtLeastMs(termAtNs, OUTER_GRACE_MS);
                const killAtNs = process.hrtime.bigint();
                sendSignal(-outerPid, 'SIGKILL');
                graceMs = Number(killAtNs - termAtNs) / 1e6;
            } else {
                sendSignal(-outerPid, 'SIGKILL');
            }

            const stopCompletedAtMs = Date.now();
            const windowEndMs = Math.max(
                recordsReadyAtMs + DELAYED_WRITE_MS + OBSERVER_TAIL_MS,
                stopCompletedAtMs + OBSERVER_SETTLE_MS + 1_000,
            );
            writeJsonAtomic(stopSignalPath, { stopCompletedAtMs, windowEndMs });

            const outerExit = await outerExitPromise;
            const report = await waitForJsonFile<ObserverReport>(reportPath, 10_000);

            expect(outerExit.code).toBeNull();
            if (stopMode === 'term-kill') {
                expect(['SIGTERM', 'SIGKILL']).toContain(outerExit.signal);
                expect(graceMs).not.toBeNull();
                expect(graceMs!).toBeGreaterThanOrEqual(OUTER_GRACE_MS);
                expect(graceMs!).toBeLessThan(OUTER_GRACE_CEILING_MS);
            } else {
                expect(outerExit.signal).toBe('SIGKILL');
            }

            expect(existsSync(join(fixture.laneDir, 'start.json'))).toBe(false);
            expect(report.preStopSeenPids).toContain(installer.pid);
            expect(report.preStopSeenPids).toContain(descendant.pid);
            expectCleanStop(report);
        };

    it.each(matrix)(
        'leaves no surviving install, late marker, or partial tree (%s, %s)',
        { timeout: CASE_TIMEOUT_MS },
        interruptedBootCase(),
    );

    const retryCases: Array<[InstallerVariant, StopMode]> = [
        ['partial-vite', 'term-kill'],
        ['partial-vite', 'forced'],
        ['escaped', 'term-kill'],
        ['escaped', 'forced'],
    ];

    it.each(retryCases)(
        "clean retry after interruption installs tree2's own vite and leaves the sibling lane intact (%s, %s)",
        { timeout: 2 * CASE_TIMEOUT_MS },
        async (variant, stopMode) => {
            const offline = await setupOfflineFixture();
            const interrupt = interruptedBootCase(offline);
            await interrupt(variant, stopMode);
            const { modules, env, assertIntact, npmCalls, git } = offline;
            expect(lstatSync(modules, { throwIfNoEntry: false })).toBeUndefined();
            assertIntact();

            const result = prepare(env);
            expect(result.status, result.stderr).toBe(0);
            expectLocalVite(modules, env);
            expect(npmCalls()).toMatchObject([{ argv: ciArgs, ignoreScripts: 'true' }]);
            expect(git('status', '--porcelain')).toBe('');
            assertIntact();
        },
    );

    it('never mistakes a partial install for healthy', { timeout: CASE_TIMEOUT_MS }, async () => {
        const { modules, env, assertIntact, npmCalls } = await setupOfflineFixture();
        const options = { cwd: fixture.tree2, env, encoding: 'utf8' } as const;
        execFileSync('bash', ['-ec', partialVite], options);
        const before = snapshotTree(modules);
        const check = spawnSync('bash', ['-c', checkDeps], options);
        expect(check.status).toBe(1);
        expect(check.stderr).toContain('FAILED worktree-deps:');
        expectBootRefusal(env, invalidExisting);
        expect(npmCalls()).toEqual([]);
        expect(snapshotTree(modules)).toEqual(before);
        assertIntact();

        rmSync(modules, { recursive: true });
        const partialInstaller = `#!/bin/bash\nset -e\n${checkInstallerArgs(ciArgs)}\n${partialVite}\n`;
        writeFileSync(join(fixture.stubDir, 'npm'), partialInstaller, { mode: 0o755 });
        expectBootRefusal(
            { ...env, PATH: `${fixture.stubDir}:${env.PATH}` },
            'installed node_modules has no worktree-local vite',
        );
        expect(lstatSync(modules, { throwIfNoEntry: false })).toBeUndefined();
        assertIntact();
    });

    it.each(['existing', 'foreign', 'linked'])(
        'preserves %s dependencies and a sibling lane',
        { timeout: CASE_TIMEOUT_MS },
        async (kind) => {
            const { modules, siblingModules, env, assertIntact, npmCalls } = await setupOfflineFixture();
            if (kind === 'linked') {
                symlinkSync(siblingModules, modules);
            } else if (kind === 'foreign') {
                mkdirSync(join(modules, '.bin'), { recursive: true });
                mkdirSync(join(modules, 'vite'));
                symlinkSync(join(siblingModules, '.bin/vite'), join(modules, '.bin/vite'));
                symlinkSync(join(siblingModules, 'vite/dist'), join(modules, 'vite/dist'));
            } else {
                mkdirSync(modules);
                writeFileSync(join(modules, 'dev-marker.txt'), 'developer dependencies');
            }
            const before = snapshotTree(modules);
            expectBootRefusal(
                env,
                kind === 'linked' ? 'node_modules is a symlink; refusing to use or replace it' : invalidExisting,
            );
            expect(npmCalls()).toEqual([]);
            expect(snapshotTree(modules)).toEqual(before);
            assertIntact();
        },
    );
});
