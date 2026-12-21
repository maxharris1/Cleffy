#!/usr/bin/env bash
set -uo pipefail

HERE="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$HERE/../.." && pwd)"
# shellcheck source=lane-lib.sh
source "$HERE/lane-lib.sh" || exit 1
LANE_DIR="${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}"
SETTINGS_DOC="${CLEFFY_QA_SETTINGS_DOC:-$REPO_ROOT/scripts/qa/required-settings.txt}"
APP_URL="http://127.0.0.1:${CLEFFY_QA_APP_PORT:-5173}"
failed=0

http_code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@" || true; }
report() {
    if [ "$2" = ok ]; then echo "OK $1"; else echo "FAIL $1: $2"; failed=1; fi
}

code="$(http_code "$APP_URL/")"
[ "$code" = 200 ] && report app ok || report app "GET $APP_URL/ returned $code"

if [ -s "$LANE_DIR/start.json" ]; then
    api_url="$(start_json API_URL)"
    code="$(http_code -H "apikey: $(start_json ANON_KEY)" "$api_url/rest/v1/")"
    [ "$code" = 200 ] && report api ok || report api "GET $api_url/rest/v1/ returned $code"
    functions_url="$(cat "$LANE_DIR/functions.url" 2>/dev/null)/functions/v1"
    out="$(curl -s -m 10 -X OPTIONS -w '\n%{http_code}' "$functions_url/imslp-search" || true)"
    code="${out##*$'\n'}"
    body="${out%$'\n'*}"
    body="${body//[$'\r\n']/ }"
    if [[ "$code" == 2[0-9][0-9] ]]; then
        report function ok
    else
        report function "OPTIONS $functions_url/imslp-search returned $code${body:+ ${body:0:300}}"
    fi
    listener_pid=""
    if [ -r "$LANE_DIR/stripe-listen.pid" ]; then
        listener_pid="$(tr -d '[:space:]' <"$LANE_DIR/stripe-listen.pid")"
    fi
    if [[ "$listener_pid" =~ ^[0-9]+$ ]] && ps -p "$listener_pid" -o stat= 2>/dev/null | grep -Eq '^[[:space:]]*[^[:space:]Z]'; then
        report "stripe listener" ok
    else
        report "stripe listener" "no live process in stripe-listen.pid"
    fi
    env_file="$LANE_DIR/supabase/functions/.env"
    if [ -r "$env_file" ] && grep -q '^STRIPE_WEBHOOK_SECRET_TEST=whsec_[A-Za-z0-9]' "$env_file" 2>/dev/null; then
        report "webhook secret" ok
    else
        report "webhook secret" "STRIPE_WEBHOOK_SECRET_TEST in .env does not start with whsec_"
    fi
    if [ ! -r "$env_file" ]; then
        report "functions env" "no .env"
    elif grep -Eq '^[[:space:]]*(export[[:space:]]+)?STRIPE_[A-Z0-9_]*LIVE' "$env_file"; then
        report "functions env" "has a STRIPE_*LIVE* name"
    elif [ "$(grep -Ec '^[[:space:]]*(export[[:space:]]+)?STRIPE_MODES=' "$env_file")" != 1 ] || ! grep -qx 'STRIPE_MODES=test' "$env_file"; then
        report "functions env" "STRIPE_MODES is not exactly one STRIPE_MODES=test line"
    else
        report "functions env" ok
    fi
else
    report api "no $LANE_DIR/start.json"
    report function "no $LANE_DIR/start.json"
    report "stripe listener" "no $LANE_DIR/start.json"
    report "webhook secret" "no $LANE_DIR/start.json"
    report "functions env" "no $LANE_DIR/start.json"
fi

for name in $(settings); do
    problem="$(setting_problem "$name")"
    report "setting $name" "${problem:-ok}"
done

stripe_problem="$(stripe_test_key_problem)"
if [ -n "$stripe_problem" ]; then
    report "stripe key" "$stripe_problem"
else
    report "stripe key" ok
fi

exit "$failed"
