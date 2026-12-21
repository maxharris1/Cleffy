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
    exec node -e '
        const { spawn } = require("child_process"), fs = require("fs");
        const [seconds, cwd, log, cmd, ...args] = process.argv.slice(1);
        const out = fs.openSync(log, "a");
        const child = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", out, out] });
        const group = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
        const signals = require("os").constants.signals;
        let stopped = null;
        const stop = (status) => {
            if (stopped !== null) return;
            stopped = status;
            group("SIGTERM");
            setTimeout(() => group("SIGKILL"), 5000).unref();
        };
        for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, () => stop(128 + signals[name]));
        const timer = setTimeout(() => stop(124), Number(seconds) * 1000);
        child.on("error", () => process.exit(127));
        child.on("exit", (code, signal) => {
            clearTimeout(timer);
            if (stopped !== null) { group("SIGKILL"); process.exit(stopped); }
            process.exit(code ?? 128 + signals[signal]);
        });
    ' "$PREPARE_TIMEOUT" "$REPO_ROOT" "$@"
}

interrupt_install() {
    [ -z "$INSTALL_PID" ] || { kill -TERM "$INSTALL_PID" 2>/dev/null || true; wait "$INSTALL_PID" || true; }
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
