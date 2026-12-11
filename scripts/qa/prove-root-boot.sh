#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=boot-lane.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/boot-lane.sh"

fail() { echo "FAIL prove-root-boot.sh: $1"; exit 1; }
table() { awk -F'\t' '{ printf "%-16s %8s %s\n", $1, $2, substr($3, 1, 200) }'; }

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

export STRIPE_SECRET_KEY_TEST="${STRIPE_SECRET_KEY_TEST:-sk_test_qa-placeholder}"
export TURNSTILE_SECRET_KEY="${TURNSTILE_SECRET_KEY:-$TURNSTILE_TEST_SECRET_KEY}"
export VITE_TURNSTILE_SITE_KEY="${VITE_TURNSTILE_SITE_KEY:-$TURNSTILE_TEST_SITE_KEY}"
for name in $(settings); do export "$name=${!name:-qa-placeholder}"; done

log="$(mktemp)"
stub_dir="$(mktemp -d /tmp/cleffy-stripe-stub.XXXXXX)"
chmod 755 "$stub_dir"
trap 'rm -rf "$log" "$stub_dir"' EXIT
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
bash "$REPO_ROOT/scripts/qa/boot-lane.sh" 2>&1 | tee "$log" || fail "boot-lane.sh exited non-zero"
grep -q '^READY ' "$log" || fail "boot-lane.sh never printed READY"

bash "$REPO_ROOT/scripts/qa/doctor.sh" || fail "doctor.sh exited non-zero"

rows="$(ps -eo user:32=,pid=,args=)"
kept="$(awk '
    { user = $1; pid = $2; sub(/^ *[^ ]+ +[0-9]+ +/, "") }
    tolower($0) ~ /postgres|postgrest|gotrue|supabase|deno|vite|stripe/ { printf "%s\t%s\t%s\n", user, pid, $0 }
' <<<"$rows")"

printf '%-16s %8s %s\n' USER PID COMMAND
table <<<"$kept"

awk -F'\t' 'tolower($3) ~ /postgres([^t]|$)/ { found = 1 } END { exit !found }' <<<"$kept" || fail "no postgres process is running"
awk -F'\t' 'tolower($3) ~ /stripe/ { found = 1 } END { exit !found }' <<<"$kept" || fail "no stripe process is running"
foreign="$(awk -F'\t' -v user="$LANE_USER" '$1 != user' <<<"$kept")"
if [ -n "$foreign" ]; then
    table <<<"$foreign"
    fail "the processes above do not run as $LANE_USER"
fi

vite_pids="$(awk -F'\t' 'tolower($3) ~ /vite/ { print $2 }' <<<"$kept")"
[ -n "$vite_pids" ] || fail "no vite process is running"
for pid in $vite_pids; do
    [ -r "/proc/$pid/environ" ] || fail "cannot read /proc/$pid/environ"
    vite_env_names="$(tr '\0' '\n' <"/proc/$pid/environ" | cut -d= -f1)"
    for name in $(settings); do
        case "$name" in
            VITE_*)
                grep -qx "$name" <<<"$vite_env_names" || fail "vite pid $pid missing $name in /proc/$pid/environ"
                ;;
        esac
    done
done

env_file="$LANE_DIR/supabase/functions/.env"
grep -qx 'STRIPE_MODES=test' "$env_file" || fail "$env_file lacks STRIPE_MODES=test"
grep -qx 'RESEND_ALLOWED_DOMAINS=resend.dev' "$env_file" || fail "$env_file lacks RESEND_ALLOWED_DOMAINS=resend.dev"
grep -q '^STRIPE_WEBHOOK_SECRET_TEST=whsec_' "$env_file" || fail "$env_file lacks STRIPE_WEBHOOK_SECRET_TEST=whsec_..."

listen_log="$LANE_DIR/logs/stripe-listen.log"
grep -Fq 'Ready!' "$listen_log" || fail "$listen_log lacks Ready!"
grep -Fq 'whsec_[redacted]' "$listen_log" || fail "$listen_log lacks whsec_[redacted]"
if grep -Fq 'whsec_rootbootstub0' "$listen_log"; then
    fail "$listen_log leaked unredacted whsec_ secret"
fi

echo "PASS prove-root-boot.sh"
