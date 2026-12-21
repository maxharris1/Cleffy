#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=boot-lane.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/boot-lane.sh"
PREPARE_TIMEOUT="${CLEFFY_QA_PREPARE_TIMEOUT:-600}"
INSTALL_ENV=(PATH HOME USER TMPDIR LANG LC_ALL npm_config_cache NODE_EXTRA_CA_CERTS SSL_CERT_FILE
    HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy)
INSTALL_ARGS=(npm ci --no-audit --no-fund --ignore-scripts)
PREPARE_LOG=""
INSTALL_PID=""
LOCK_FD=""
GUARD_FD=""

release_worktree_lock() {
    if [ -n "$LOCK_FD" ]; then
        eval "exec ${LOCK_FD}<&-" 2>/dev/null || true
        LOCK_FD=""
    fi
}

acquire_worktree_lock() {
    local flock_bin=""
    release_worktree_lock
    flock_bin="$(type -P flock || true)"
    [ -n "$flock_bin" ] || [ ! -x /usr/bin/flock ] || flock_bin=/usr/bin/flock
    [ -n "$flock_bin" ] || return 0
    exec {LOCK_FD}<"$REPO_ROOT"
    "$flock_bin" "$LOCK_FD"
}

cleanup_prepare() {
    if [ -n "$GUARD_FD" ]; then
        eval "exec ${GUARD_FD}>&-" 2>/dev/null || true
        GUARD_FD=""
    fi
    release_worktree_lock
    [ -z "$PREPARE_LOG" ] || rm -f "$PREPARE_LOG"
}
trap cleanup_prepare EXIT

prepare_fail() {
    echo "FAILED worktree-prepare: $1" >&2
    [ -z "${2:-}" ] || print_log_tail "$2" >&2
    exit 1
}

print_log_tail() {
    node -e '
        const [log, ...names] = process.argv.slice(1);
        const secrets = names.map((name) => process.env[name] ?? "").filter((value) => value.length >= 8)
            .sort((a, b) => b.length - a.length);
        const redact = (line) => secrets
            .reduce((text, secret) => text.split(secret).join("[redacted]"), line)
            .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi, "$1[redacted]@")
            .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
            .replace(/\b(?:whsec|sk_test|sk_live|rk_test|rk_live|npm|gh[pousr])_[\w-]+|\bsk-ant-[\w-]+/g, "[redacted]");
        const lines = require("fs").readFileSync(log, "utf8").split("\n").filter(Boolean).slice(-20);
        for (const line of lines) console.log(redact(line).slice(0, 240));
    ' "$1" $(settings)
}

check_inputs() {
    local tool problem
    [[ "$PREPARE_TIMEOUT" =~ ^[1-9][0-9]{0,4}$ ]] ||
        prepare_fail "CLEFFY_QA_PREPARE_TIMEOUT must be a whole number of seconds from 1 to 99999"
    for tool in node npm; do
        [ -x "$(type -P "$tool")" ] || prepare_fail "$tool is not on PATH"
    done
    problem="$(node -e '
        const fs = require("fs"), path = require("path");
        const root = fs.realpathSync(process.argv[1]);
        for (const name of ["package.json", "package-lock.json"]) {
            let real;
            try { real = fs.realpathSync(path.join(root, name)); } catch { console.log(`${name} is missing`); process.exit(); }
            if (!real.startsWith(root + path.sep)) { console.log(`${name} resolves outside the worktree`); process.exit(); }
            if (!fs.statSync(real).isFile()) { console.log(`${name} is not a regular file`); process.exit(); }
        }
    ' "$REPO_ROOT")"
    [ -z "$problem" ] || prepare_fail "$problem"
}

worktree_owner_uid() {
    node -e 'process.stdout.write(String(require("fs").statSync(process.argv[1]).uid))' "$REPO_ROOT"
}

run_bounded() {
    local bash_pid="$1" has_lock_fd="$2" supervisor runner
    shift 2
    release_worktree_lock
    read -r -d '' supervisor <<'EOF' || true
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const signals = require("os").constants.signals;

const [subreaperRaw, parentPidRaw, hasLockFdRaw, cwd, log, cmd, ...args] = process.argv.slice(1);
const subreaperActive = subreaperRaw === "1";
const parentPid = Number(parentPidRaw);
const hasLockFd = hasLockFdRaw === "1";
const selfPid = process.pid;
const modules = path.join(cwd, "node_modules");
const ESCALATE_MS = 150;

const isAlive = (target) => {
    if (!target || Math.abs(target) <= 1) return false;
    try {
        process.kill(target, 0);
        return true;
    } catch (err) {
        return err && err.code === "EPERM";
    }
};

const readProcStat = (pid) => {
    try {
        const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rp = raw.lastIndexOf(")");
        if (rp === -1) return null;
        const rest = raw.slice(rp + 2).split(" ");
        if (rest.length < 20) return null;
        const ppid = Number(rest[1]);
        const pgid = Number(rest[2]);
        if (!Number.isFinite(ppid) || !Number.isFinite(pgid)) return null;
        return { pid, stat: rest[0], ppid, pgid, start: rest[19] };
    } catch {
        return null;
    }
};

const readProcFsTable = () => {
    try {
        const entries = fs.readdirSync("/proc");
        const table = new Map();
        for (const name of entries) {
            if (!/^[1-9][0-9]*$/.test(name)) continue;
            const entry = readProcStat(Number(name));
            if (entry) table.set(entry.pid, entry);
        }
        return table;
    } catch {
        return null;
    }
};

const readProcTable = () => {
    const procTable = readProcFsTable();
    if (procTable) return { map: procTable, fromProcFs: true };
    const res = spawnSync("ps", ["-e", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8" });
    if (res.status !== 0 || !res.stdout) return null;
    const table = new Map();
    for (const line of res.stdout.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const pgid = Number(parts[2]);
        if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(pgid)) continue;
        table.set(pid, { pid, ppid, pgid, stat: parts[3], start: null });
    }
    return { map: table, fromProcFs: false };
};

const hasOpenFile = (pid, dev, ino) => {
    try {
        const fds = fs.readdirSync(`/proc/${pid}/fd`);
        for (const fd of fds) {
            try {
                const st = fs.statSync(`/proc/${pid}/fd/${fd}`);
                if (st.dev === dev && st.ino === ino) return true;
            } catch {}
        }
    } catch {}
    return false;
};

const parentStat = readProcStat(parentPid);
let parentPgid = parentStat ? parentStat.pgid : 0;
if (!parentPgid) {
    const res = spawnSync("ps", ["-o", "pgid=", "-p", String(parentPid)], { encoding: "utf8" });
    const parsed = Number((res.stdout || "").trim());
    if (Number.isFinite(parsed) && parsed > 1) parentPgid = parsed;
}

const isExcluded = (pid, pgid) =>
    pid <= 1 ||
    pid === selfPid ||
    pid === parentPid ||
    (parentPgid > 1 && pgid === parentPgid);

const tracked = new Map();
const trackedPgids = new Set();
let child = null;
let childPid = 0;
let childStart = null;
let logStat = null;
let childExited = false;
let stopping = false;
let escalating = false;
let finishing = false;
let parentGone = false;
let exitCode = 1;
let killTimer = null;
let trackTimer = null;

const stopTracking = () => {
    if (trackTimer) {
        clearInterval(trackTimer);
        trackTimer = null;
    }
};

const isParentGone = () => {
    if (parentGone || process.stdin.destroyed || process.stdin.readableEnded) return true;
    if (process.ppid !== parentPid) return true;
    if (!isAlive(parentPid)) return true;
    const st = readProcStat(parentPid);
    return st !== null && /^[ZX]/.test(st.stat);
};

const collectOwned = (table, fromProcFs) => {
    for (const [pid, start] of tracked) {
        const p = table.get(pid);
        if (!p || (start !== null && p.start !== null && p.start !== start)) {
            tracked.delete(pid);
        }
    }
    const activePgids = new Set();
    for (const p of table.values()) {
        if (!/^[ZX]/.test(p.stat) && !isExcluded(p.pid, p.pgid)) activePgids.add(p.pgid);
    }
    for (const pgid of trackedPgids) {
        if (!activePgids.has(pgid)) trackedPgids.delete(pgid);
    }

    const owned = new Set();
    for (const p of table.values()) {
        if (isExcluded(p.pid, p.pgid)) continue;
        const isChild =
            childPid > 1 &&
            p.pid === childPid &&
            (childStart !== null ? p.start === childStart : !childExited);
        const isDirectOrReparented = fromProcFs && p.ppid === selfPid;
        if (
            isChild ||
            isDirectOrReparented ||
            (childPid > 1 && p.pgid === childPid) ||
            tracked.has(p.pid) ||
            trackedPgids.has(p.pgid)
        ) {
            owned.add(p.pid);
        }
    }

    if (fromProcFs && !subreaperActive && logStat) {
        for (const p of table.values()) {
            if (owned.has(p.pid) || isExcluded(p.pid, p.pgid) || /^[ZX]/.test(p.stat)) continue;
            if (hasOpenFile(p.pid, logStat.dev, logStat.ino)) {
                owned.add(p.pid);
            }
        }
    }

    let grew = true;
    while (grew) {
        grew = false;
        for (const p of table.values()) {
            if (owned.has(p.pid) || isExcluded(p.pid, p.pgid)) continue;
            if (owned.has(p.ppid)) {
                owned.add(p.pid);
                grew = true;
            }
        }
    }

    const live = [];
    for (const pid of owned) {
        const p = table.get(pid);
        if (!p) continue;
        tracked.set(pid, p.start);
        if (
            p.pgid > 1 &&
            p.pgid !== childPid &&
            !isExcluded(p.pgid, p.pgid) &&
            (p.pgid === p.pid || owned.has(p.pgid))
        ) {
            trackedPgids.add(p.pgid);
        }
        if (!/^[ZX]/.test(p.stat)) live.push(p);
    }
    return live;
};

const signalGroups = (signal) => {
    if (childPid > 1) {
        try { process.kill(-childPid, signal); } catch {}
    }
    for (const pgid of trackedPgids) {
        try { process.kill(-pgid, signal); } catch {}
    }
};

const signalTargets = (signal, live) => {
    signalGroups(signal);
    if (!live) return;
    for (const p of live) {
        try { process.kill(p.pid, signal); } catch {}
    }
};

const isRealDirectory = (target) => {
    try {
        return fs.lstatSync(target).isDirectory();
    } catch {
        return false;
    }
};

const finish = async (allGone) => {
    if (finishing) return;
    finishing = true;
    stopTracking();
    if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
    }
    if (allGone && isRealDirectory(modules)) {
        try {
            await fs.promises.rm(modules, { recursive: true, force: true });
        } catch {}
    }
    if (isParentGone()) {
        try { fs.unlinkSync(log); } catch {}
    }
    process.exit(exitCode);
};

const escalate = () => {
    if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
    }
    if (escalating || finishing) return;
    escalating = true;
    signalGroups("SIGKILL");
    const deadline = Date.now() + 2000;
    let cleanScans = 0;
    const poll = () => {
        if (finishing) return;
        const table = readProcTable();
        if (!table) {
            if (childExited && !isAlive(-childPid)) {
                cleanScans += 1;
                if (cleanScans >= 2) {
                    void finish(true);
                    return;
                }
            } else {
                cleanScans = 0;
                signalGroups("SIGKILL");
            }
        } else {
            const live = collectOwned(table.map, table.fromProcFs);
            if (childExited && live.length === 0) {
                cleanScans += 1;
                if (cleanScans >= 2) {
                    void finish(true);
                    return;
                }
            } else {
                cleanScans = 0;
                signalTargets("SIGKILL", live);
            }
        }
        if (Date.now() >= deadline) {
            void finish(false);
            return;
        }
        setTimeout(poll, 15);
    };
    poll();
};

const abort = (status, immediate) => {
    if (!stopping) {
        stopping = true;
        exitCode = status;
    }
    if (!child) {
        childExited = true;
        void finish(true);
        return;
    }
    if (immediate) {
        escalate();
        return;
    }
    if (escalating || killTimer) return;
    const table = readProcTable();
    const live = table ? collectOwned(table.map, table.fromProcFs) : null;
    signalTargets("SIGTERM", live);
    killTimer = setTimeout(escalate, ESCALATE_MS);
};

const onParentGone = () => {
    parentGone = true;
    abort(143, true);
};

process.stdin.on("end", onParentGone);
process.stdin.on("close", onParentGone);
process.stdin.on("error", onParentGone);
process.stdin.resume();

for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(name, () => abort(128 + signals[name], false));
}

if (isParentGone()) {
    parentGone = true;
    try { fs.unlinkSync(log); } catch {}
    process.exit(143);
}

let out;
try {
    out = fs.openSync(log, "a");
    try {
        const st = fs.fstatSync(out);
        logStat = { dev: st.dev, ino: st.ino };
    } catch {}
    const childStdio = hasLockFd ? ["ignore", out, out, "ignore"] : ["ignore", out, out];
    child = spawn(cmd, args, { cwd, detached: true, stdio: childStdio });
} catch {
    childExited = true;
    exitCode = 127;
    void finish(true);
} finally {
    if (out !== undefined) {
        try { fs.closeSync(out); } catch {}
    }
}

if (child) {
    childPid = child.pid || 0;
    if (childPid > 1) {
        const st = readProcStat(childPid);
        childStart = st ? st.start : null;
        tracked.set(childPid, childStart);
        if (readProcFsTable()) {
            trackTimer = setInterval(() => {
                if (stopping || finishing) {
                    stopTracking();
                    return;
                }
                const table = readProcFsTable();
                if (table) collectOwned(table, true);
            }, 50);
            trackTimer.unref();
        }
    }

    child.on("error", () => {
        childExited = true;
        if (!stopping) exitCode = 127;
        abort(exitCode, true);
    });

    child.on("exit", (code, signal) => {
        childExited = true;
        if (code === 0 && !stopping && !isParentGone()) {
            stopTracking();
            process.exit(0);
        }
        const status = code ?? (signal ? 128 + signals[signal] : 1);
        if (isParentGone()) parentGone = true;
        abort(stopping ? exitCode : (parentGone ? 143 : status), true);
    });
}
EOF

    read -r -d '' runner <<'EOF' || true
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const signals = require("os").constants.signals;

const [supervisorCode, bashPidRaw, hasLockFdRaw, seconds, cwd, log, cmd, ...args] = process.argv.slice(1);
const bashPid = Number(bashPidRaw);
const hasLockFd = hasLockFdRaw === "1";
let sup = null;
let stopped = null;
let signaled = false;

const isAlive = (pid) => {
    if (!pid || pid <= 1) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err && err.code === "EPERM";
    }
};

const isBashGone = () =>
    process.stdin.destroyed ||
    process.stdin.readableEnded ||
    (bashPid > 1 && (process.ppid !== bashPid || !isAlive(bashPid)));

const stop = (status) => {
    if (stopped === null) stopped = status;
    if (!sup) process.exit(stopped);
    if (!signaled) {
        signaled = true;
        if (sup.pid) {
            try { process.kill(sup.pid, "SIGTERM"); } catch {}
        }
    }
};

const onBashGone = () => {
    clearTimeout(timer);
    if (sup && sup.stdin) {
        try { sup.stdin.destroy(); } catch {}
    }
    process.exit(stopped ?? 143);
};

for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(name, () => stop(128 + signals[name]));
}
const timer = setTimeout(() => stop(124), Number(seconds) * 1000);

process.stdin.on("end", onBashGone);
process.stdin.on("close", onBashGone);
process.stdin.on("error", onBashGone);
process.stdin.resume();

if (isBashGone()) {
    clearTimeout(timer);
    process.exit(143);
}

const findPython3 = () => {
    if (process.platform !== "linux") return null;
    const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    const candidates = [...dirs.map((dir) => path.join(dir, "python3")), "/usr/bin/python3"];
    for (const candidate of candidates) {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch {}
    }
    return null;
};

const subreaperPy = [
    "import ctypes, os, sys",
    'ok = "0"',
    "try:",
    "    libc = ctypes.CDLL(None)",
    "    libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]",
    "    libc.prctl.restype = ctypes.c_int",
    "    if libc.prctl(36, 1, 0, 0, 0) == 0:",
    "        val = ctypes.c_int(0)",
    "        if libc.prctl(37, ctypes.addressof(val), 0, 0, 0) == 0 and val.value == 1:",
    '            ok = "1"',
    "except Exception:",
    "    pass",
    'os.execv(sys.argv[1], [sys.argv[1], "-e", sys.argv[2], ok, *sys.argv[3:]])',
].join("\n");

const python3 = findPython3();
const supCmd = python3 || process.execPath;
const supTail = [String(process.pid), hasLockFd ? "1" : "0", cwd, log, cmd, ...args];
const supArgs = python3
    ? ["-c", subreaperPy, process.execPath, supervisorCode, ...supTail]
    : ["-e", supervisorCode, "0", ...supTail];
const supStdio = hasLockFd ? ["pipe", "ignore", "ignore", 3] : ["pipe", "ignore", "ignore"];

sup = spawn(supCmd, supArgs, { detached: true, stdio: supStdio });
sup.stdin.on("error", () => {});
sup.on("error", () => {
    clearTimeout(timer);
    process.exit(stopped ?? 127);
});
sup.on("exit", (code, signal) => {
    clearTimeout(timer);
    if (stopped !== null) process.exit(stopped);
    process.exit(code ?? (signal ? 128 + signals[signal] : 1));
});
EOF

    exec node -e "$runner" "$supervisor" "$bash_pid" "$has_lock_fd" "$PREPARE_TIMEOUT" "$REPO_ROOT" "$@"
}

interrupt_install() {
    trap '' HUP INT TERM
    if [ -n "$INSTALL_PID" ]; then
        kill -TERM "$INSTALL_PID" 2>/dev/null || true
        wait "$INSTALL_PID" || true
        INSTALL_PID=""
    fi
    if [ -n "$GUARD_FD" ]; then
        eval "exec ${GUARD_FD}>&-" 2>/dev/null || true
        GUARD_FD=""
    fi
    echo "FAILED worktree-prepare: npm ci was interrupted" >&2
    exit "$1"
}

remove_new_modules() {
    local modules="$REPO_ROOT/node_modules"
    if [ -d "$modules" ] && [ ! -L "$modules" ]; then
        rm -rf -- "$modules"
    fi
}

install_deps() {
    local name value uid entry owner="" owner_home="" status=0 drop=() env_args=()
    local bash_pid="$BASHPID" has_lock_fd=0
    if [ "$(id -u)" = 0 ]; then
        umask 022
        uid="$(worktree_owner_uid)"
        if [ "$uid" != 0 ]; then
            entry="$(getent passwd "$uid" 2>/dev/null)" && [ -x "$(type -P runuser)" ] ||
                prepare_fail "cannot drop to worktree owner uid $uid"
            owner="${entry%%:*}"
            owner_home="$(cut -d: -f6 <<<"$entry")"
            [ -n "$owner" ] && [ -n "$owner_home" ] || prepare_fail "cannot drop to worktree owner uid $uid"
            drop=(runuser -u "$owner" --)
        fi
    fi
    for name in "${INSTALL_ENV[@]}"; do
        value="${!name-}"
        if [ -n "$owner" ]; then
            case "$name" in
                HOME) env_args+=("HOME=$owner_home"); continue ;;
                USER) env_args+=("USER=$owner"); continue ;;
                npm_config_cache | TMPDIR) runuser -u "$owner" -- test -d "$value" -a -w "$value" || continue ;;
            esac
        fi
        [ -z "${!name+x}" ] || env_args+=("$name=$value")
    done
    env_args+=(npm_config_ignore_scripts=true)

    PREPARE_LOG="$(mktemp "${TMPDIR:-/tmp}/cleffy-worktree-prepare.XXXXXX")"
    trap 'interrupt_install 129' HUP
    trap 'interrupt_install 130' INT
    trap 'interrupt_install 143' TERM
    if [ -n "$LOCK_FD" ]; then
        has_lock_fd=1
        exec {GUARD_FD}> >(run_bounded "$bash_pid" "$has_lock_fd" "$PREPARE_LOG" ${drop[@]+"${drop[@]}"} env -i "${env_args[@]}" "${INSTALL_ARGS[@]}" 3<&"$LOCK_FD")
    else
        exec {GUARD_FD}> >(run_bounded "$bash_pid" "$has_lock_fd" "$PREPARE_LOG" ${drop[@]+"${drop[@]}"} env -i "${env_args[@]}" "${INSTALL_ARGS[@]}")
    fi
    INSTALL_PID=$!
    wait "$INSTALL_PID" || status=$?
    INSTALL_PID=""
    if [ -n "$GUARD_FD" ]; then
        eval "exec ${GUARD_FD}>&-" 2>/dev/null || true
        GUARD_FD=""
    fi
    trap - HUP INT TERM
    if [ "$status" -eq 124 ]; then
        prepare_fail "npm ci timed out after ${PREPARE_TIMEOUT}s" "$PREPARE_LOG"
    elif [ "$status" -ne 0 ]; then
        prepare_fail "npm ci failed (exit $status)" "$PREPARE_LOG"
    elif ! check_worktree_deps 2>/dev/null; then
        remove_new_modules
        prepare_fail "installed node_modules has no worktree-local vite" "$PREPARE_LOG"
    fi
}

main() {
    local modules="$REPO_ROOT/node_modules"
    check_inputs
    acquire_worktree_lock
    if [ -L "$modules" ]; then
        release_worktree_lock
        prepare_fail "node_modules is a symlink; refusing to use or replace it"
    elif [ -e "$modules" ]; then
        if ! check_worktree_deps 2>/dev/null; then
            release_worktree_lock
            prepare_fail "existing node_modules has no worktree-local vite; refusing to replace it"
        fi
    else
        install_deps
    fi
    release_worktree_lock
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main
fi
