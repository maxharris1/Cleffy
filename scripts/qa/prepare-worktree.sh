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
trap '[ -z "$PREPARE_LOG" ] || rm -f "$PREPARE_LOG"' EXIT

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
    local supervisor runner
    read -r -d '' supervisor <<'EOF' || true
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const signals = require("os").constants.signals;

const [parentPidRaw, cwd, log, cmd, ...args] = process.argv.slice(1);
const parentPid = Number(parentPidRaw);
const selfPid = process.pid;
const modules = path.join(cwd, "node_modules");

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
    if (procTable) return procTable;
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
    return table;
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

const collectOwned = (table) => {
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
        if (isChild || (childPid > 1 && p.pgid === childPid) || tracked.has(p.pid) || trackedPgids.has(p.pgid)) {
            owned.add(p.pid);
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

const signalTargets = (signal, live) => {
    if (childPid > 1) {
        try { process.kill(-childPid, signal); } catch {}
    }
    for (const pgid of trackedPgids) {
        try { process.kill(-pgid, signal); } catch {}
    }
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
    const deadline = Date.now() + 2000;
    const poll = () => {
        if (finishing) return;
        const table = readProcTable();
        if (!table) {
            if (childExited && !isAlive(-childPid)) {
                void finish(true);
                return;
            }
            signalTargets("SIGKILL", null);
        } else {
            const live = collectOwned(table);
            if (childExited && live.length === 0) {
                void finish(true);
                return;
            }
            signalTargets("SIGKILL", live);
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
    const live = table ? collectOwned(table) : null;
    signalTargets("SIGTERM", live);
    killTimer = setTimeout(escalate, 200);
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
    child = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", out, out] });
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
                if (table) collectOwned(table);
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
const signals = require("os").constants.signals;

const [supervisorCode, seconds, cwd, log, cmd, ...args] = process.argv.slice(1);
let sup = null;
let stopped = null;
let signaled = false;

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

for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(name, () => stop(128 + signals[name]));
}
const timer = setTimeout(() => stop(124), Number(seconds) * 1000);

sup = spawn(
    process.execPath,
    ["-e", supervisorCode, String(process.pid), cwd, log, cmd, ...args],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
);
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

    exec node -e "$runner" "$supervisor" "$PREPARE_TIMEOUT" "$REPO_ROOT" "$@"
}

interrupt_install() {
    trap '' HUP INT TERM
    [ -z "$INSTALL_PID" ] || { kill -TERM "$INSTALL_PID" 2>/dev/null || true; wait "$INSTALL_PID" || true; INSTALL_PID=""; }
    remove_new_modules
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
    run_bounded "$PREPARE_LOG" ${drop[@]+"${drop[@]}"} env -i "${env_args[@]}" "${INSTALL_ARGS[@]}" &
    INSTALL_PID=$!
    wait "$INSTALL_PID" || status=$?
    INSTALL_PID=""
    trap - HUP INT TERM
    if [ "$status" -eq 124 ]; then
        remove_new_modules
        prepare_fail "npm ci timed out after ${PREPARE_TIMEOUT}s" "$PREPARE_LOG"
    elif [ "$status" -ne 0 ]; then
        remove_new_modules
        prepare_fail "npm ci failed (exit $status)" "$PREPARE_LOG"
    elif ! check_worktree_deps 2>/dev/null; then
        remove_new_modules
        prepare_fail "installed node_modules has no worktree-local vite" "$PREPARE_LOG"
    fi
}

main() {
    local modules="$REPO_ROOT/node_modules"
    check_inputs
    if [ -L "$modules" ]; then
        prepare_fail "node_modules is a symlink; refusing to use or replace it"
    elif [ -e "$modules" ]; then
        check_worktree_deps 2>/dev/null ||
            prepare_fail "existing node_modules has no worktree-local vite; refusing to replace it"
    else
        install_deps
    fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main
fi
