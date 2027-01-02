#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=boot-lane.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/boot-lane.sh"

fail() { echo "FAIL prove-root-boot.sh: $1"; exit 1; }
table() { awk -F'\t' '{ printf "%-16s %8s %s\n", $1, $2, substr($3, 1, 200) }'; }
caller_git() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git -C "$REPO_ROOT" "$@"; }

[ "$(id -u)" = 0 ] || fail "run as root; this proves boot-lane.sh drops from root to $LANE_USER"
STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version || fail "stripe --version failed after cloud-setup.sh"
probe_out="$(
    drop_lane_unsafe_settings
    NO_PROXY=127.0.0.1 \
    no_proxy=127.0.0.1 \
    STRIPE_API_KEY="sk_test_qa-placeholder" \
    STRIPE_NO_AUTO_UPDATE=1 \
    STRIPE_CLI_TELEMETRY_OPTOUT=1 \
    stripe "${STRIPE_LISTEN_ARGS[@]}" "http://127.0.0.1:9/functions/v1/stripe-webhook" --api-base http://127.0.0.1:9 2>&1 || true
)"
grep -Fq 'v1/stripecli/sessions' <<<"$probe_out" || fail "real stripe rejected listener args (${STRIPE_LISTEN_ARGS[*]}): $probe_out"

if ! expected_sha="$(caller_git rev-parse HEAD 2>&1)"; then
    fail "caller cannot run git in $REPO_ROOT before boot: $expected_sha"
fi
if ! common_gitdir="$(caller_git rev-parse --path-format=absolute --git-common-dir 2>&1)"; then
    fail "caller cannot resolve git common dir in $REPO_ROOT before boot: $common_gitdir"
fi
[ -d "$REPO_ROOT/node_modules" ] || fail "$REPO_ROOT/node_modules is missing before boot"
snapshot_paths() {
    stat -c '%u:%g %a %n' "$REPO_ROOT" "$REPO_ROOT/.git" "$common_gitdir" "$REPO_ROOT/node_modules"
}
baseline_snap="$(snapshot_paths)"

export STRIPE_SECRET_KEY_TEST="${STRIPE_SECRET_KEY_TEST:-sk_test_qa-placeholder}"
export TURNSTILE_SECRET_KEY="${TURNSTILE_SECRET_KEY:-$TURNSTILE_TEST_SECRET_KEY}"
export VITE_TURNSTILE_SITE_KEY="${VITE_TURNSTILE_SITE_KEY:-$TURNSTILE_TEST_SITE_KEY}"
for name in $(settings); do export "$name=${!name:-qa-placeholder}"; done

# A bundle only root can read, like the one a cloud sandbox keeps in /root.
ca_dir="$(mktemp -d /tmp/cleffy-root-ca.XXXXXX)"
ca_bundle="$ca_dir/ca.pem"
cat "${NODE_EXTRA_CA_CERTS:-/etc/ssl/certs/ca-certificates.crt}" >"$ca_bundle"
chmod 600 "$ca_bundle"
export NODE_EXTRA_CA_CERTS="$ca_bundle" SSL_CERT_FILE="$ca_bundle"
ca_snapshot() { stat -c '%u:%g %a %Y %n' "$ca_dir" "$ca_bundle"; sha256sum "$ca_bundle"; }
baseline_ca="$(ca_snapshot)"

log="$(mktemp)"
reuse_log="$(mktemp)"
stub_dir="$(mktemp -d /tmp/cleffy-stripe-stub.XXXXXX)"
chmod 755 "$stub_dir"
cleanup() {
    stop_pidfile "$LANE_DIR/vite.pid"
    stop_pidfile "$LANE_DIR/functions.pid"
    stop_pidfile "$LANE_DIR/stripe-listen.pid"
    rm -rf "$log" "$reuse_log" "$stub_dir" "$ca_dir"
}
trap cleanup EXIT
cat >"$stub_dir/stripe" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = listen ] && [ "${2:-}" = --print-secret ] && [ "$#" -eq 2 ]; then
    echo "whsec_rootbootstub0"
    exit 0
fi
if [ "${1:-}" = listen ] && [ "${2:-}" = --all-snapshot ] && [ "${3:-}" = --forward-to ] && [ -n "${4:-}" ] && [ "$#" -eq 4 ]; then
    echo "Ready! Your webhook signing secret is whsec_rootbootstub0 (^C to quit)"
    trap 'kill "$child" 2>/dev/null || true; exit 0' TERM INT
    sleep infinity &
    child=$!
    wait "$child"
    exit 0
fi
echo "unexpected stripe stub args: $*" >&2
exit 1
EOF
chmod 755 "$stub_dir/stripe"
export PATH="$stub_dir:$PATH"

check_lane() {
    local label="$1" actual_sha tracked_status safe_dirs="" safe_status=0
    local current_snap lane_owned vite_cache_owner
    local rows kept foreign vite_pids pid vite_env_names name env_file listen_log lane_ca

    bash "$REPO_ROOT/scripts/qa/doctor.sh" || fail "$label: doctor.sh exited non-zero"

    if ! actual_sha="$(caller_git rev-parse HEAD 2>&1)"; then
        fail "$label: caller git rev-parse HEAD failed: $actual_sha"
    fi
    [ "$actual_sha" = "$expected_sha" ] || fail "$label: caller git rev-parse HEAD returned $actual_sha, expected $expected_sha"

    if ! tracked_status="$(caller_git status --porcelain --untracked-files=no 2>&1)"; then
        fail "$label: caller git status failed: $tracked_status"
    fi
    [ -z "$tracked_status" ] || fail "$label: tracked state is dirty: $tracked_status"

    safe_dirs="$(caller_git config --local --get-all safe.directory 2>&1)" || safe_status=$?
    if [ "$safe_status" -eq 0 ] || [ -n "$safe_dirs" ]; then
        fail "$label: local git safe.directory is set: $safe_dirs"
    elif [ "$safe_status" -ne 1 ]; then
        fail "$label: caller git config --local --get-all safe.directory exited $safe_status"
    fi

    current_snap="$(snapshot_paths)"
    if [ "$current_snap" != "$baseline_snap" ]; then
        diff -u <(printf '%s\n' "$baseline_snap") <(printf '%s\n' "$current_snap") || true
        fail "$label: ownership or permissions changed on worktree paths"
    fi

    lane_owned="$(find "$REPO_ROOT" -user "$LANE_USER" -print -quit)"
    [ -z "$lane_owned" ] || fail "$label: found $LANE_USER-owned path in $REPO_ROOT: $lane_owned"

    [ -d "$LANE_DIR/vite-cache" ] || fail "$label: $LANE_DIR/vite-cache does not exist"
    vite_cache_owner="$(stat -c '%U' "$LANE_DIR/vite-cache")"
    [ "$vite_cache_owner" = "$LANE_USER" ] || fail "$label: $LANE_DIR/vite-cache owned by $vite_cache_owner, expected $LANE_USER"

    rows="$(ps -eo user:32=,pid=,args=)"
    kept="$(awk '
        { user = $1; pid = $2; sub(/^ *[^ ]+ +[0-9]+ +/, "") }
        tolower($0) ~ /postgres|postgrest|gotrue|supabase|deno|vite|stripe/ { printf "%s\t%s\t%s\n", user, pid, $0 }
    ' <<<"$rows")"

    printf '%-16s %8s %s\n' USER PID COMMAND
    table <<<"$kept"

    awk -F'\t' 'tolower($3) ~ /postgres([^t]|$)/ { found = 1 } END { exit !found }' <<<"$kept" || fail "$label: no postgres process is running"
    awk -F'\t' 'tolower($3) ~ /stripe/ { found = 1 } END { exit !found }' <<<"$kept" || fail "$label: no stripe process is running"
    foreign="$(awk -F'\t' -v user="$LANE_USER" '$1 != user' <<<"$kept")"
    if [ -n "$foreign" ]; then
        table <<<"$foreign"
        fail "$label: the processes above do not run as $LANE_USER"
    fi

    vite_pids="$(awk -F'\t' 'tolower($3) ~ /vite/ { print $2 }' <<<"$kept")"
    [ -n "$vite_pids" ] || fail "$label: no vite process is running"
    for pid in $vite_pids; do
        [ -r "/proc/$pid/environ" ] || fail "$label: cannot read /proc/$pid/environ"
        vite_env_names="$(tr '\0' '\n' <"/proc/$pid/environ" | cut -d= -f1)"
        for name in $(settings); do
            case "$name" in
                VITE_*)
                    grep -qx "$name" <<<"$vite_env_names" || fail "$label: vite pid $pid missing $name in /proc/$pid/environ"
                    ;;
            esac
        done
    done

    env_file="$LANE_DIR/supabase/functions/.env"
    grep -qx 'STRIPE_MODES=test' "$env_file" || fail "$label: $env_file lacks STRIPE_MODES=test"
    grep -qx 'RESEND_ALLOWED_DOMAINS=resend.dev' "$env_file" || fail "$label: $env_file lacks RESEND_ALLOWED_DOMAINS=resend.dev"
    grep -q '^STRIPE_WEBHOOK_SECRET_TEST=whsec_' "$env_file" || fail "$label: $env_file lacks STRIPE_WEBHOOK_SECRET_TEST=whsec_..."

    lane_ca="$(sed -n 's/^DENO_CERT=//p' "$env_file")"
    [ "$lane_ca" = "$LANE_DIR/certs/NODE_EXTRA_CA_CERTS.pem" ] || fail "$label: DENO_CERT is '$lane_ca', not the lane's copy of the CA bundle"
    runuser -u "$LANE_USER" -- grep -q 'BEGIN CERTIFICATE' "$lane_ca" || fail "$label: $LANE_USER cannot read certificates in $lane_ca"
    runuser -u "$LANE_USER" -- test -r "$ca_bundle" && fail "$label: $LANE_USER can read the root-only $ca_bundle"
    [ "$(ca_snapshot)" = "$baseline_ca" ] || fail "$label: the root-only CA bundle changed"

    listen_log="$LANE_DIR/logs/stripe-listen.log"
    grep -Fq 'Ready!' "$listen_log" || fail "$label: $listen_log lacks Ready!"
    grep -Fq 'whsec_[redacted]' "$listen_log" || fail "$label: $listen_log lacks whsec_[redacted]"
    if grep -Fq 'whsec_rootbootstub0' "$listen_log"; then
        fail "$label: $listen_log leaked unredacted whsec_ secret"
    fi
}

bash "$REPO_ROOT/scripts/qa/boot-lane.sh" 2>&1 | tee "$log" || fail "first boot: boot-lane.sh exited non-zero"
grep -q '^READY ' "$log" || fail "first boot: boot-lane.sh never printed READY"
check_lane "first boot"

first_vite_pid="$(cat "$LANE_DIR/vite.pid" 2>/dev/null || true)"
[ -n "$first_vite_pid" ] || fail "first boot: $LANE_DIR/vite.pid is missing or empty"

bash "$REPO_ROOT/scripts/qa/boot-lane.sh" 2>&1 | tee "$reuse_log" || fail "reuse: boot-lane.sh exited non-zero"
grep -q '^READY ' "$reuse_log" || fail "reuse: boot-lane.sh never printed READY"
grep -Fq '[boot-lane] supabase' "$reuse_log" && fail "reuse: boot-lane.sh restarted supabase instead of reusing the lane"
reuse_vite_pid="$(cat "$LANE_DIR/vite.pid" 2>/dev/null || true)"
[ "$reuse_vite_pid" = "$first_vite_pid" ] || fail "reuse: vite pid changed from $first_vite_pid to $reuse_vite_pid"
check_lane "reuse"

echo "PASS prove-root-boot.sh"
