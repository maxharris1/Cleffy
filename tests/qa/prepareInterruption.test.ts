import { type ChildProcess, spawn } from 'node:child_process';
import {
    accessSync,
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const QA_FILES = [
    'scripts/qa/prepare-worktree.sh',
    'scripts/qa/boot-lane.sh',
    'scripts/qa/lane-lib.sh',
    'scripts/qa/required-settings.txt',
] as const;

const WATCHDOG_AFTER_RECORDS_MS = 250;
const OUTER_GRACE_MS = 800;
const OUTER_GRACE_CEILING_MS = 1_200;
const DELAYED_WRITE_MS = 2_000;
const OBSERVER_SETTLE_MS = 400;
const OBSERVER_POLL_MS = 50;
const OBSERVER_TAIL_MS = 1_000;
const CASE_TIMEOUT_MS = 30_000;

type InstallerVariant = 'responsive' | 'resistant' | 'responsive-parent' | 'escaped';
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
    code: number | null;
    signal: NodeJS.Signals | null;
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

const buildStubInstaller = (fixture: Fixture, variant: InstallerVariant): string => {
    const installerIgnoresTerm = variant === 'resistant' || variant === 'escaped';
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
        '[ "${1:-}" = "ci" ] || exit 99',
        installerIgnoresTerm ? "trap '' TERM" : '',
        recordFn,
        'mkdir -p node_modules/partial',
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

const readRepoQaBoot = (): string => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
    };
    const qaBoot = pkg.scripts?.['qa:boot'];
    if (!qaBoot) {
        throw new Error('Repo package.json is missing scripts["qa:boot"]');
    }
    return qaBoot;
};

describe.skipIf(process.platform !== 'linux')('scripts/qa/prepare-worktree.sh outer-stop interruption', () => {
    const npmAbs = resolveExecutable('npm');
    const repoQaBoot = readRepoQaBoot();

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
        const fixturePkg = JSON.parse(readFileSync(join(fixture.tree2, 'package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(fixturePkg.scripts['qa:boot']).toBe(repoQaBoot);
        expect(readFileSync(join(fixture.tree2, 'scripts/qa/prepare-worktree.sh'), 'utf8')).toContain(
            'PREPARE_TIMEOUT="${CLEFFY_QA_PREPARE_TIMEOUT:-600}"',
        );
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

    it.each(matrix)(
        'leaves no surviving install, late marker, or partial tree (%s, %s)',
        { timeout: CASE_TIMEOUT_MS },
        async (variant, stopMode) => {
            const stubPath = join(fixture.stubDir, 'npm');
            writeFileSync(stubPath, buildStubInstaller(fixture, variant));
            chmodSync(stubPath, 0o755);

            const spawnEnv: Record<string, string> = {
                PATH: `${fixture.stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
                HOME: fixture.homeDir,
                CLEFFY_QA_LANE_DIR: fixture.laneDir,
            };
            if (process.env.npm_config_cache) {
                spawnEnv.npm_config_cache = process.env.npm_config_cache;
            }
            if (process.env.TMPDIR) {
                spawnEnv.TMPDIR = process.env.TMPDIR;
            }
            expect(spawnEnv.CLEFFY_QA_PREPARE_TIMEOUT).toBeUndefined();

            const outer: ChildProcess = spawn(npmAbs, ['run', 'qa:boot'], {
                cwd: fixture.tree2,
                detached: true,
                stdio: 'ignore',
                env: spawnEnv,
            });
            const outerExitPromise = new Promise<OuterExit>((resolve) => {
                outer.once('exit', (code, signal) => resolve({ code, signal }));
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

            expect(installer.pgid).not.toBe(outerPid);
            if (variant === 'escaped') {
                expect(descendant.pgid).toBe(descendant.pid);
                expect(descendant.pgid).not.toBe(installer.pgid);
            } else {
                expect(descendant.pgid).toBe(installer.pgid);
            }

            const preReadyPath = join(fixture.reportDir, 'observer-ready.json');
            const stopSignalPath = join(fixture.reportDir, 'stop-sent.json');
            const reportPath = join(fixture.reportDir, 'observer.json');

            const observer = await spawnObserver({
                fixtureRoot: fixture.root,
                tree2Modules: join(fixture.tree2, 'node_modules'),
                lateMarkers: [fixture.insideLateMarker, fixture.outsideLateMarker],
                recorded: [installer, descendant],
                preReadyPath,
                stopSignalPath,
                reportPath,
                settleMs: OBSERVER_SETTLE_MS,
                pollIntervalMs: OBSERVER_POLL_MS,
                maxWaitForStopMs: 10_000,
            });
            expect(observer.pgid).not.toBe(outerPid);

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
            expect(report.settledSampleCount).toBeGreaterThan(0);
            expect({
                postSettleRecordedSurvivors: report.postSettleRecordedSurvivors,
                postSettleFixtureSurvivors: report.postSettleFixtureSurvivors,
                lateMarkersSeen: report.lateMarkersSeen,
                lateMarkersPresentAtEnd: report.lateMarkersPresentAtEnd,
                nodeModulesPresentAtEnd: report.nodeModulesPresentAtEnd,
            }).toEqual({
                postSettleRecordedSurvivors: [],
                postSettleFixtureSurvivors: [],
                lateMarkersSeen: [],
                lateMarkersPresentAtEnd: [],
                nodeModulesPresentAtEnd: false,
            });
        },
    );
});
