#!/usr/bin/env bash
set -euo pipefail

DOCTOR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/doctor.sh"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SETTINGS_TXT="$REPO_ROOT/scripts/qa/required-settings.txt"
SETTINGS_MD="$REPO_ROOT/docs/qa-lane.md"
# shellcheck source=lane-lib.sh
source "$REPO_ROOT/scripts/qa/lane-lib.sh"
tmp="$(mktemp -d)"
cleanup() {
    local pid
    for pid in $(cat "$tmp/server-pids" 2>/dev/null); do kill "$pid" 2>/dev/null || true; done
    rm -rf "$tmp"
}
trap cleanup EXIT
printf '```qa-lane-settings\nQA_TEST_ALPHA\nQA_TEST_BETA\n```\n' >"$tmp/doc.md"

fail() { echo "FAIL doctor.test.sh: $1"; exit 1; }

status=0
out="$(env -u QA_TEST_BETA QA_TEST_ALPHA=placeholder CLEFFY_QA_SETTINGS_DOC="$tmp/doc.md" CLEFFY_QA_LANE_DIR="$tmp/lane" bash "$DOCTOR")" || status=$?
echo "$out"
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with QA_TEST_BETA unset"
grep -qx 'FAIL setting QA_TEST_BETA: unset' <<<"$out" || fail "no FAIL line naming QA_TEST_BETA"
grep -qx 'OK setting QA_TEST_ALPHA' <<<"$out" || fail "no OK line for QA_TEST_ALPHA"
grep -qx "FAIL stripe listener: no $tmp/lane/start.json" <<<"$out" || fail "missing FAIL stripe listener line when start.json is absent"
grep -qx "FAIL webhook secret: no $tmp/lane/start.json" <<<"$out" || fail "missing FAIL webhook secret line when start.json is absent"
grep -q placeholder <<<"$out" && fail "doctor.sh printed a setting's value"

alias_probe() {
    # shellcheck disable=SC2016
    env -u ANTHROPIC_API_KEY -u CLEFFY_QA_ANTHROPIC_API_KEY "$@" bash -c \
        'source "$1"; printf "%s %s\n" "${ANTHROPIC_API_KEY-unset}" "${CLEFFY_QA_ANTHROPIC_API_KEY-unset}"' \
        _ "$(dirname "$DOCTOR")/lane-lib.sh"
}
[ "$(alias_probe CLEFFY_QA_ANTHROPIC_API_KEY=alias)" = "alias unset" ] || fail "lane-lib.sh did not copy CLEFFY_QA_ANTHROPIC_API_KEY"
[ "$(alias_probe CLEFFY_QA_ANTHROPIC_API_KEY=alias ANTHROPIC_API_KEY=own)" = "own unset" ] || fail "lane-lib.sh replaced a set ANTHROPIC_API_KEY"
[ "$(alias_probe)" = "unset unset" ] || fail "lane-lib.sh set ANTHROPIC_API_KEY from nothing"

serve() {
    local port_file="$tmp/port.$RANDOM"
    node -e '
        const [code, body] = process.argv.slice(1);
        require("http").createServer((req, res) => { res.writeHead(Number(code)); res.end(body); })
            .listen(0, "127.0.0.1", function () { console.log(this.address().port); });
    ' "$1" "${2:-}" >"$port_file" &
    echo "$!" >>"$tmp/server-pids"
    for _ in $(seq 1 50); do [ -s "$port_file" ] && break; sleep 0.1; done
    echo "http://127.0.0.1:$(cat "$port_file")"
}

mkdir -p "$tmp/lane"
printf '{"env":{"API_URL":"%s","ANON_KEY":"fixture-anon-key"}}\n' "$(serve 200)" >"$tmp/lane/start.json"
run_lane_doctor() { env CLEFFY_QA_SETTINGS_DOC="$tmp/doc.md" CLEFFY_QA_LANE_DIR="$tmp/lane" QA_TEST_ALPHA=x QA_TEST_BETA=x bash "$DOCTOR"; }

serve 500 '{"code":"BOOT_ERROR","message":"Error: fixture import failure"}' >"$tmp/lane/functions.url"
status=0
out="$(run_lane_doctor)" || status=$?
echo "$out"
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with a function answering 500 BOOT_ERROR"
grep -qx 'OK api' <<<"$out" || fail "no OK line for the fake API"
grep -q '^FAIL function: .*BOOT_ERROR' <<<"$out" || fail "no FAIL function line showing BOOT_ERROR"

serve 204 >"$tmp/lane/functions.url"
out="$(run_lane_doctor)" || true
echo "$out"
grep -qx 'OK function' <<<"$out" || fail "no OK function line with a function answering 204"

app_url="$(serve 200)"
closed_port="$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"
out="$(CLEFFY_QA_APP_PORT="${app_url##*:}" run_lane_doctor)" || true
grep -qx 'OK app' <<<"$out" || fail "no OK app line with CLEFFY_QA_APP_PORT on a server answering 200: $out"
out="$(CLEFFY_QA_APP_PORT="$closed_port" run_lane_doctor)" || true
grep -qx "FAIL app: GET http://127.0.0.1:$closed_port/ returned 000" <<<"$out" ||
    fail "doctor.sh did not check the closed CLEFFY_QA_APP_PORT: $out"

expected_settings=(
    ANTHROPIC_API_KEY
    STRIPE_SECRET_KEY_TEST
    RESEND_API_KEY
    TURNSTILE_SECRET_KEY
    STRIPE_PRICE_PERSONAL_MONTHLY
    STRIPE_PRICE_PERSONAL_ANNUAL
    STRIPE_PRICE_TEACHER_MONTHLY
    STRIPE_PRICE_TEACHER_ANNUAL
    STRIPE_PRICE_ACADEMY_MONTHLY
    STRIPE_PRICE_ACADEMY_ANNUAL
    STRIPE_PRICE_FOUNDING_ANNUAL
    VITE_TURNSTILE_SITE_KEY
    VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY
    VITE_STRIPE_TEST_PRICE_PERSONAL_ANNUAL
    VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY
    VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL
    VITE_STRIPE_TEST_PRICE_ACADEMY_MONTHLY
    VITE_STRIPE_TEST_PRICE_ACADEMY_ANNUAL
    VITE_STRIPE_TEST_PRICE_FOUNDING_ANNUAL
)

awk 'NF && $1 !~ /^#/ {print $1}' "$SETTINGS_TXT" >"$tmp/settings.txt"
awk '/^```qa-lane-settings$/ {on=1; next} on && /^```/ {exit} on && NF {print $1}' "$SETTINGS_MD" >"$tmp/settings.md"
printf '%s\n' "${expected_settings[@]}" >"$tmp/settings.expected"

diff -u "$tmp/settings.txt" "$tmp/settings.md" || fail "required-settings.txt and docs/qa-lane.md qa-lane-settings block differ"
diff -u "$tmp/settings.expected" "$tmp/settings.txt" || fail "required-settings.txt does not match the 19 expected names"
for excluded in STRIPE_WEBHOOK_SECRET_TEST RESEND_WEBHOOK_SECRET; do
    grep -qx "$excluded" "$tmp/settings.txt" && fail "required-settings.txt must not contain $excluded"
    grep -qx "$excluded" "$tmp/settings.md" && fail "docs/qa-lane.md qa-lane-settings must not contain $excluded"
done

for source_label in required-settings.txt docs/qa-lane.md; do
    status=0
    if [ "$source_label" = "required-settings.txt" ]; then
        out="$(env -i PATH="$PATH" CLEFFY_QA_LANE_DIR="$tmp/lane" bash "$DOCTOR")" || status=$?
    else
        out="$(env -i PATH="$PATH" CLEFFY_QA_LANE_DIR="$tmp/lane" CLEFFY_QA_SETTINGS_DOC="$SETTINGS_MD" bash "$DOCTOR")" || status=$?
    fi
    [ "$status" -ne 0 ] || fail "doctor.sh exited 0 with all 19 settings unset ($source_label)"
    for name in "${expected_settings[@]}"; do
        grep -qx "FAIL setting $name: unset" <<<"$out" || fail "missing FAIL setting $name: unset ($source_label)"
    done
done

sentinel_env=("PATH=$PATH" "CLEFFY_QA_LANE_DIR=$tmp/lane")
sentinel_values=()
for name in "${expected_settings[@]}"; do
    if [ "$name" = STRIPE_SECRET_KEY_TEST ]; then
        val="sk_test_sentinel_stripe_secret"
    elif [ "$name" = TURNSTILE_SECRET_KEY ]; then
        val="$TURNSTILE_TEST_SECRET_KEY"
    elif [ "$name" = VITE_TURNSTILE_SITE_KEY ]; then
        val="$TURNSTILE_TEST_SITE_KEY"
    else
        val="sentinel_value_${name}"
    fi
    sentinel_env+=("$name=$val")
    sentinel_values+=("$val")
done

out="$(env -i "${sentinel_env[@]}" bash "$DOCTOR")" || true
for name in "${expected_settings[@]}"; do
    grep -qx "OK setting $name" <<<"$out" || fail "missing OK setting $name with all 19 settings set"
done
grep -qx 'OK stripe key' <<<"$out" || fail "missing OK stripe key with all 19 settings set"
for val in "${sentinel_values[@]}"; do
    grep -Fq "$val" <<<"$out" && fail "doctor.sh printed sentinel value $val"
done

status=0
out="$(env -i PATH="$PATH" CLEFFY_QA_SETTINGS_DOC="$tmp/doc.md" CLEFFY_QA_LANE_DIR="$tmp/lane" QA_TEST_ALPHA=x QA_TEST_BETA=x bash "$DOCTOR")" || status=$?
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with STRIPE_SECRET_KEY_TEST unset"
grep -qx 'FAIL stripe key: STRIPE_SECRET_KEY_TEST unset' <<<"$out" || fail "missing FAIL stripe key line for unset STRIPE_SECRET_KEY_TEST"

for bad_key in sk_live_fixture rk_test_fixture; do
    status=0
    out="$(env -i PATH="$PATH" CLEFFY_QA_SETTINGS_DOC="$tmp/doc.md" CLEFFY_QA_LANE_DIR="$tmp/lane" QA_TEST_ALPHA=x QA_TEST_BETA=x STRIPE_SECRET_KEY_TEST="$bad_key" bash "$DOCTOR")" || status=$?
    [ "$status" -ne 0 ] || fail "doctor.sh exited 0 with STRIPE_SECRET_KEY_TEST=$bad_key"
    grep -qx 'FAIL stripe key: STRIPE_SECRET_KEY_TEST does not start with sk_test_' <<<"$out" || fail "missing FAIL stripe key line for $bad_key"
    grep -Fq "$bad_key" <<<"$out" && fail "doctor.sh leaked $bad_key"
done

out="$(env -i PATH="$PATH" CLEFFY_QA_SETTINGS_DOC="$tmp/doc.md" CLEFFY_QA_LANE_DIR="$tmp/lane" QA_TEST_ALPHA=x QA_TEST_BETA=x STRIPE_SECRET_KEY_TEST=sk_test_fixture bash "$DOCTOR")" || true
grep -qx 'OK stripe key' <<<"$out" || fail "missing OK stripe key for sk_test_fixture"
grep -Fq 'sk_test_fixture' <<<"$out" && fail "doctor.sh leaked sk_test_fixture"

rm -f "$tmp/lane/stripe-listen.pid"
status=0
out="$(run_lane_doctor)" || status=$?
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with stripe-listen.pid missing"
grep -qx 'FAIL stripe listener: no live process in stripe-listen.pid' <<<"$out" || fail "missing FAIL stripe listener for missing pidfile: $out"

(exit 0) &
dead_pid=$!
wait "$dead_pid"
echo "$dead_pid" >"$tmp/lane/stripe-listen.pid"
status=0
out="$(run_lane_doctor)" || status=$?
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with dead stripe-listen.pid"
grep -qx 'FAIL stripe listener: no live process in stripe-listen.pid' <<<"$out" || fail "missing FAIL stripe listener for dead pid: $out"

sleep 300 &
live_pid=$!
echo "$live_pid" >>"$tmp/server-pids"
echo "$live_pid" >"$tmp/lane/stripe-listen.pid"
out="$(run_lane_doctor)" || true
grep -qx 'OK stripe listener' <<<"$out" || fail "missing OK stripe listener for live pid: $out"

mkdir -p "$tmp/lane/supabase/functions"
env_file="$tmp/lane/supabase/functions/.env"
printf 'STRIPE_MODES=test\n' >"$env_file"
status=0
out="$(run_lane_doctor)" || status=$?
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with STRIPE_WEBHOOK_SECRET_TEST missing from .env"
grep -qx 'FAIL webhook secret: STRIPE_WEBHOOK_SECRET_TEST in .env does not start with whsec_' <<<"$out" || fail "missing FAIL webhook secret when line is absent: $out"

printf 'STRIPE_WEBHOOK_SECRET_TEST=sk_test_wrongslot\n' >"$env_file"
status=0
out="$(run_lane_doctor)" || status=$?
[ "$status" -ne 0 ] || fail "doctor.sh exited 0 with non-whsec_ STRIPE_WEBHOOK_SECRET_TEST"
grep -qx 'FAIL webhook secret: STRIPE_WEBHOOK_SECRET_TEST in .env does not start with whsec_' <<<"$out" || fail "missing FAIL webhook secret for wrong prefix: $out"
grep -Fq 'sk_test_wrongslot' <<<"$out" && fail "doctor.sh leaked sk_test_wrongslot"

printf 'STRIPE_WEBHOOK_SECRET_TEST=whsec_doctorsentinel\n' >"$env_file"
out="$(run_lane_doctor)" || true
grep -qx 'OK webhook secret' <<<"$out" || fail "missing OK webhook secret for valid whsec_ line: $out"
grep -Fq 'whsec_doctorsentinel' <<<"$out" && fail "doctor.sh leaked whsec_doctorsentinel"

echo "PASS doctor.test.sh"
