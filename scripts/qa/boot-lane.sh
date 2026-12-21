#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LANE_DIR="${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}"
LANE_USER="${CLEFFY_QA_USER:-cleffy-qa}"
APP_PORT="${CLEFFY_QA_APP_PORT:-5173}"
APP_URL="http://127.0.0.1:$APP_PORT"
SETTINGS_DOC="${CLEFFY_QA_SETTINGS_DOC:-$REPO_ROOT/scripts/qa/required-settings.txt}"
# shellcheck source=lane-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lane-lib.sh"
STRIPE_LISTEN_ARGS=(listen --all-snapshot --forward-to)
REQUIRED_LANE_TOOLS=(node curl supabase deno stripe)

LANG="$(locale -a 2>/dev/null | awk 'tolower($0) ~ /^(c|en_us)\.utf-?8$/ && !found { found = $0 } END { print found ? found : "C.UTF-8" }')"
export LANG LC_ALL="$LANG"

check_settings() {
    local problem name
    problem="$(stripe_test_key_problem)"
    if [ -n "$problem" ]; then
        echo "FAILED stripe-key: $problem" >&2
        return 1
    fi
    for name in $(settings); do
        if [ "$(setting_problem "$name")" = "contains a line break" ]; then
            echo "FAILED settings: $name contains a line break" >&2
            return 1
        fi
    done
    if [[ ! "$APP_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$APP_PORT" -gt 65535 ]; then
        echo "FAILED settings: CLEFFY_QA_APP_PORT must be a port number between 1 and 65535" >&2
        return 1
    fi
}

check_lane_tools() {
    local tool missing=()
    for tool in "${REQUIRED_LANE_TOOLS[@]}"; do
        [ -x "$(type -P "$tool")" ] || missing+=("$tool")
    done
    [ "${#missing[@]}" -eq 0 ] && return 0
    echo "FAILED lane-tools: $(id -un) cannot run ${missing[*]} from PATH; install them as described in docs/qa-lane.md#lane-tools" >&2
    return 1
}

check_worktree_deps() {
    local bin="$REPO_ROOT/node_modules/.bin/vite" entry="$REPO_ROOT/node_modules/vite/dist/node/index.js"
    if [ -f "$bin" ] && [ -x "$bin" ] && [ -f "$entry" ] && [ -r "$entry" ] && node -e '
        const fs = require("fs"), path = require("path");
        const [root, ...files] = process.argv.slice(1);
        const modules = path.join(fs.realpathSync(root), "node_modules");
        const inside = (file) => fs.realpathSync(file).startsWith(modules + path.sep);
        process.exit(fs.realpathSync(modules) === modules && files.every(inside) ? 0 : 1);
    ' "$REPO_ROOT" "$bin" "$entry" 2>/dev/null; then
        return 0
    fi
    echo "FAILED worktree-deps: $REPO_ROOT/node_modules has no vite of its own; run npm ci --no-audit --no-fund in $REPO_ROOT" >&2
    return 1
}

run_step() {
    local name="$1"; shift
    local log="$LANE_DIR/logs/$name.log"
    echo "[boot-lane] $name"
    if ! "$@" >"$log" 2>&1; then
        echo "FAILED $name (log: $log)" >&2
        tail -30 "$log" >&2
        exit 1
    fi
}

wait_for() {
    local url="$1" method="$2" out code body
    for _ in $(seq 1 90); do
        out="$(curl -s -m 5 -X "$method" -w '\n%{http_code}' "$url" || true)"
        code="${out##*$'\n'}"
        [ "$code" != 000 ] && break
        sleep 1
    done
    if [ "$code" = 000 ]; then echo "$url did not answer"; return 1; fi
    if [[ "$code" == 2[0-9][0-9] ]]; then echo "$url answered $code"; return 0; fi
    body="${out%$'\n'*}"
    echo "$url answered $code"
    printf '%s\n' "${body:0:2000}"
    return 1
}

blocked_parents() {
    local dir; dir="$(dirname "$1")"
    while [ "$dir" != / ] && [ "$dir" != . ]; do
        [ -n "$(find "$dir" -maxdepth 0 -perm -0001)" ] || printf '%s\n' "$dir"
        dir="$(dirname "$dir")"
    done
}

reexec_as_lane_user() {
    id -u "$LANE_USER" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$LANE_USER"
    mkdir -p "$LANE_DIR"
    chown -R "$LANE_USER" "$LANE_DIR"
    local dir
    while IFS= read -r dir; do
        chmod o+x "$dir"
        echo "[boot-lane] let $LANE_USER enter $dir"
    done < <({ blocked_parents "$REPO_ROOT"; blocked_parents "$LANE_DIR"; } | awk '!seen[$0]++')
    if ! runuser -u "$LANE_USER" -- test -r "$REPO_ROOT/scripts/qa/boot-lane.sh"; then
        echo "FAILED lane-access: $LANE_USER cannot read $REPO_ROOT/scripts/qa/boot-lane.sh; boot-lane.sh will not widen permissions in $REPO_ROOT" >&2
        return 1
    fi
    local home; home="$(getent passwd "$LANE_USER" | cut -d: -f6)"
    local -a keep=("PATH=$PATH" "HOME=$home" "USER=$LANE_USER" "CLEFFY_QA_LANE_DIR=$LANE_DIR")
    local name
    for name in $(settings) CLEFFY_QA_SETTINGS_DOC CLEFFY_QA_APP_PORT NODE_EXTRA_CA_CERTS SSL_CERT_FILE HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy; do
        [ -n "${!name:-}" ] && keep+=("$name=${!name}")
    done
    exec runuser -u "$LANE_USER" -- env -i "${keep[@]}" bash "$REPO_ROOT/scripts/qa/boot-lane.sh"
}

write_config() {
    rm -rf "$LANE_DIR/supabase"
    cp -r "$REPO_ROOT/supabase" "$LANE_DIR/supabase"
    chmod -R u+w "$LANE_DIR/supabase"
    rm -f "$LANE_DIR/supabase/supabase.lock" "$LANE_DIR/supabase/functions/.env"
    awk '
        /^\[remotes\./ { exit }
        /^\[/ { section = $0 }
        (section == "[api]" || section == "[db]" || section == "[studio]" || section == "[local_smtp]") && /^(port|shadow_port) *=/ { next }
        /^inspector_port *=/ { next }
        { print }
    ' "$REPO_ROOT/supabase/config.toml" >"$LANE_DIR/supabase/config.toml"
    diff "$REPO_ROOT/supabase/config.toml" "$LANE_DIR/supabase/config.toml" || true
}

drop_lane_unsafe_settings() {
    local name
    for name in $(compgen -e); do
        case "$name" in
            OMR_*|STRIPE_*LIVE*|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|STRIPE_WEBHOOK_SECRET_TEST|RESEND_WEBHOOK_SECRET)
                unset "$name"
                ;;
        esac
    done
}

start_supabase() (
    drop_lane_unsafe_settings
    SUPABASE_EXPERIMENTAL_STACK=1 supabase start --runtime native --output-format json --workdir "$LANE_DIR" >"$LANE_DIR/start.json"
)

write_functions_env() {
    check_settings || return 1
    local env_file="$LANE_DIR/supabase/functions/.env" name cert=""
    : >"$env_file"
    chmod 600 "$env_file"
    for name in $(settings); do
        case "$name" in VITE_*|STRIPE_MODES|STRIPE_*LIVE*) continue ;; esac
        [ -n "${!name:-}" ] && printf '%s=%s\n' "$name" "${!name}" >>"$env_file"
    done
    printf 'APP_URL=%s\n' "$APP_URL" >>"$env_file"
    printf 'STRIPE_MODES=test\n' >>"$env_file"
    printf 'RESEND_ALLOWED_DOMAINS=resend.dev\n' >>"$env_file"
    for name in NODE_EXTRA_CA_CERTS SSL_CERT_FILE; do
        if [ -n "${!name:-}" ] && [ -f "${!name}" ]; then cert="${!name}"; break; fi
    done
    [ -n "$cert" ] && printf 'DENO_CERT=%s\n' "$cert" >>"$env_file"
    echo "wrote $(wc -l <"$env_file") names to $env_file"
}

inject_webhook_secret() {
    check_settings || return 1
    local env_file="$LANE_DIR/supabase/functions/.env" secret="" tmp_env=""
    if ! secret="$(
        drop_lane_unsafe_settings
        STRIPE_API_KEY="$STRIPE_SECRET_KEY_TEST" \
        STRIPE_NO_AUTO_UPDATE=1 \
        STRIPE_CLI_TELEMETRY_OPTOUT=1 \
        stripe listen --print-secret 2>/dev/null
    )"; then
        echo "FAILED stripe-secret: stripe listen --print-secret did not print a whsec_ secret" >&2
        return 1
    fi
    secret="${secret%$'\r'}"
    if [[ ! "$secret" =~ ^whsec_[A-Za-z0-9]+$ ]]; then
        echo "FAILED stripe-secret: stripe listen --print-secret did not print a whsec_ secret" >&2
        return 1
    fi
    mkdir -p "$(dirname "$env_file")"
    tmp_env="$(umask 077; mktemp "${env_file}.XXXXXX")"
    if [ -f "$env_file" ]; then
        grep -v '^STRIPE_WEBHOOK_SECRET_TEST=' "$env_file" >"$tmp_env" || true
    fi
    printf 'STRIPE_WEBHOOK_SECRET_TEST=%s\n' "$secret" >>"$tmp_env"
    chmod 600 "$tmp_env"
    if ! mv "$tmp_env" "$env_file"; then
        rm -f "$tmp_env"
        return 1
    fi
    echo "wrote STRIPE_WEBHOOK_SECRET_TEST (whsec_[redacted])"
}

detach() {
    if command -v setsid >/dev/null; then exec setsid nohup "$@"; else exec nohup "$@"; fi
}

stop_pidfile() {
    local file="$1" pid
    [ -s "$file" ] || return 0
    pid="$(cat "$file")"
    kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 50); do
        kill -0 -- "-$pid" 2>/dev/null || kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
    done
    rm -f "$file"
}

start_functions() {
    stop_pidfile "$LANE_DIR/functions.pid"
    rm -f "$LANE_DIR/functions.url"
    (drop_lane_unsafe_settings
        SUPABASE_URL="$(start_json API_URL)" SUPABASE_ANON_KEY="$(start_json ANON_KEY)" \
        SUPABASE_SERVICE_ROLE_KEY="$(start_json SERVICE_ROLE_KEY)" \
        STRIPE_MODES=test RESEND_ALLOWED_DOMAINS=resend.dev \
        detach deno run -A --env-file="$LANE_DIR/supabase/functions/.env" \
        --config "$LANE_DIR/supabase/functions/deno.json" "$REPO_ROOT/scripts/qa/functions-server.ts" \
        "$LANE_DIR/supabase/functions" "$(start_json API_URL)" "$LANE_DIR/functions.url" \
        >"$LANE_DIR/logs/functions-server.log" 2>&1 </dev/null &
        echo $! >"$LANE_DIR/functions.pid")
    for _ in $(seq 1 30); do [ -s "$LANE_DIR/functions.url" ] && cat "$LANE_DIR/functions.url" && return 0; sleep 1; done
    cat "$LANE_DIR/logs/functions-server.log"
    return 1
}

start_stripe_listen() {
    check_settings || return 1
    local functions_url="" forward_url="" log="$LANE_DIR/logs/stripe-listen.log" pid="" snippet=""
    if [ -s "$LANE_DIR/functions.url" ]; then
        functions_url="$(tr -d '\r\n' <"$LANE_DIR/functions.url")"
    fi
    if [ -z "$functions_url" ]; then
        echo "FAILED stripe-listen: missing or empty $LANE_DIR/functions.url" >&2
        return 1
    fi
    mkdir -p "$LANE_DIR/logs"
    stop_pidfile "$LANE_DIR/stripe-listen.pid"
    forward_url="${functions_url%/}/functions/v1/stripe-webhook"
    : >"$log"
    (
        drop_lane_unsafe_settings
        STRIPE_API_KEY="$STRIPE_SECRET_KEY_TEST" \
        STRIPE_NO_AUTO_UPDATE=1 \
        STRIPE_CLI_TELEMETRY_OPTOUT=1 \
        detach bash -c 'stripe "$@" 2>&1 | sed -u -E "s/(whsec|sk_test|sk_live|rk_test|rk_live)_[A-Za-z0-9_-]+/\1_[redacted]/g"' _ "${STRIPE_LISTEN_ARGS[@]}" "$forward_url" \
            >"$log" 2>&1 </dev/null &
        echo $! >"$LANE_DIR/stripe-listen.pid"
    )
    pid="$(cat "$LANE_DIR/stripe-listen.pid")"
    for _ in $(seq 1 150); do
        if ! kill -0 "$pid" 2>/dev/null; then
            break
        fi
        if grep -Fq 'Ready!' "$log" 2>/dev/null; then
            sleep 0.2
            kill -0 "$pid" 2>/dev/null && return 0
            break
        fi
        sleep 0.2
    done
    stop_pidfile "$LANE_DIR/stripe-listen.pid"
    snippet="$(tail -30 "$log" 2>/dev/null || true)"
    if [ "$log" -ef /dev/fd/2 ]; then
        : >"$log"
    fi
    if grep -Fq 'Ready!' <<<"$snippet"; then
        echo "FAILED stripe-listen: listener exited after Ready!" >&2
    else
        echo "FAILED stripe-listen: listener did not print Ready!" >&2
    fi
    if [ -n "$snippet" ]; then
        printf '%s\n' "$snippet" >&2
    fi
    return 1
}

# Vite's own config loaders write temp files and its cache into the worktree, so
# the lane loads vite.config.ts in memory and keeps the cache in $LANE_DIR.
write_vite_config() {
    mkdir -p "$LANE_DIR/vite-cache"
    node -e '
        const fs = require("fs"), path = require("path"), { pathToFileURL } = require("url");
        const [root, laneDir] = process.argv.slice(1).map((dir) => fs.realpathSync(dir));
        const vite = pathToFileURL(path.join(root, "node_modules/vite/dist/node/index.js")).href;
        fs.writeFileSync(path.join(laneDir, "vite.config.mjs"), `import { loadConfigFromFile, mergeConfig } from ${JSON.stringify(vite)};

export default async (env) => {
    const loaded = await loadConfigFromFile(env, undefined, ${JSON.stringify(root)}, undefined, undefined, "runner");
    return mergeConfig(loaded?.config ?? {}, { cacheDir: ${JSON.stringify(path.join(laneDir, "vite-cache"))} });
};
`);
    ' "$REPO_ROOT" "$LANE_DIR"
}

start_vite() {
    check_worktree_deps || return 1
    write_vite_config
    stop_pidfile "$LANE_DIR/vite.pid"
    (cd "$REPO_ROOT" && VITE_SUPABASE_URL="$(cat "$LANE_DIR/functions.url")" VITE_SUPABASE_ANON_KEY="$(start_json ANON_KEY)" \
        detach "$REPO_ROOT/node_modules/.bin/vite" --config "$LANE_DIR/vite.config.mjs" --configLoader native \
        --host 127.0.0.1 --port "$APP_PORT" --strictPort >"$LANE_DIR/logs/vite-server.log" 2>&1 </dev/null &
        echo $! >"$LANE_DIR/vite.pid")
}

main() {
    check_settings || exit 1
    if [ "$(id -u)" = 0 ]; then
        reexec_as_lane_user || exit 1
    fi
    check_lane_tools || exit 1
    check_worktree_deps || exit 1

    mkdir -p "$LANE_DIR/logs"

    if [ -s "$LANE_DIR/start.json" ] && CLEFFY_QA_APP_PORT="$APP_PORT" bash "$REPO_ROOT/scripts/qa/doctor.sh" >/dev/null 2>&1; then
        echo "READY $APP_URL $(start_json API_URL)"
        exit 0
    fi

    run_step config write_config
    run_step supabase start_supabase
    run_step env write_functions_env
    run_step stripe-secret inject_webhook_secret
    run_step functions-start start_functions
    run_step functions wait_for "$(cat "$LANE_DIR/functions.url")/functions/v1/imslp-search" OPTIONS
    run_step stripe-listen start_stripe_listen
    run_step vite-start start_vite
    run_step vite wait_for "$APP_URL/" GET
    echo "READY $APP_URL $(start_json API_URL)"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main
fi
