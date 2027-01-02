#!/usr/bin/env bash
set -uo pipefail

HERE="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$HERE/../.." && pwd)"
PHYSICAL_ROOT="$(CDPATH= cd -- "$REPO_ROOT" && pwd -P)"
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

notebook_functions_env_problem() {
    local env_file="$1"
    if [ ! -r "$env_file" ]; then
        printf '%s\n' "no .env"
        return
    fi
    local required_list line key
    required_list="$(settings)"
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        line="${line#"${line%%[![:space:]]*}"}"
        [ -z "$line" ] || [[ "$line" == \#* ]] && continue
        case "$line" in
            export[[:space:]]*)
                line="${line#export}"
                line="${line#"${line%%[![:space:]]*}"}"
                ;;
        esac
        case "$line" in
            *=*)
                key="${line%%=*}"
                key="${key%"${key##*[![:space:]]}"}"
                ;;
            *)
                continue
                ;;
        esac
        case "$key" in
            ANTHROPIC_* | STRIPE_* | RESEND_*)
                printf 'has %s\n' "$key"
                return
                ;;
        esac
        if [ -n "$required_list" ] && printf '%s\n' "$required_list" | grep -qxF -- "$key"; then
            printf 'has %s\n' "$key"
            return
        fi
    done <"$env_file"
}

notebook_tail() {
    if [ ! -s "$LANE_DIR/start.json" ]; then
        report "functions env" "no $LANE_DIR/start.json"
        report "seeded score" "no $LANE_DIR/start.json"
        return
    fi
    local env_problem verify_status verify_out verify_msg
    env_problem="$(notebook_functions_env_problem "$LANE_DIR/supabase/functions/.env")"
    report "functions env" "${env_problem:-ok}"

    verify_status=0
    verify_out="$(env -i PATH="$PATH" \
        CLEFFY_LOCAL_SUPABASE_URL="$(start_json API_URL)" \
        CLEFFY_LOCAL_ANON_KEY="$(start_json ANON_KEY)" \
        node "$REPO_ROOT/scripts/qa/prepare-seeded-score.mjs" --verify 2>&1)" || verify_status=$?
    if [ "$verify_status" -eq 0 ]; then
        report "seeded score" ok
    else
        verify_msg="$(node -e '
            for (const line of process.argv[1].split(/\r?\n/).reverse()) {
                if (!line.trim()) continue;
                try {
                    const d = JSON.parse(line);
                    if (d && typeof d === "object" && d.code) {
                        process.stdout.write(d.detail ? `${d.code}: ${d.detail}` : String(d.code));
                        break;
                    }
                } catch {}
            }
        ' "$verify_out" 2>/dev/null || true)"
        if [ -z "$verify_msg" ]; then
            verify_msg="${verify_out//[$'\r\n']/ }"
            verify_msg="${verify_msg:-prepare-seeded-score.mjs exited $verify_status}"
        fi
        report "seeded score" "$verify_msg"
    fi
}

if ! mode="$(lane_mode)"; then
    report "lane mode" "CLEFFY_QA_MODE must be standard, non-ai or notebook"
    exit 1
fi

mode_file="$LANE_DIR/lane.mode"
if [ -e "$mode_file" ]; then
    recorded_mode=""
    recorded_root=""
    mode_count=0
    root_count=0
    if [ -f "$mode_file" ] && [ -r "$mode_file" ]; then
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                mode=*) recorded_mode="${line#mode=}"; mode_count=$((mode_count + 1)) ;;
                root=*) recorded_root="${line#root=}"; root_count=$((root_count + 1)) ;;
            esac
        done <"$mode_file"
    fi
    if [ "$mode_count" -ne 1 ] || [ "$recorded_mode" != "$mode" ]; then
        report "lane mode" "lane.mode records mode=${recorded_mode:-<missing>}, not $mode"
    elif [ "$root_count" -ne 1 ] || [ "$recorded_root" != "$PHYSICAL_ROOT" ]; then
        report "lane mode" "lane.mode records another worktree"
    else
        report "lane mode" ok
    fi
elif [ "$mode" != standard ]; then
    report "lane mode" "no $mode_file"
fi

if [ "$mode" = notebook ]; then
    missing_tools=""
    for tool in node curl supabase deno; do
        [ -x "$(type -P "$tool")" ] || missing_tools="${missing_tools:+$missing_tools }$tool"
    done
    if [ -z "$missing_tools" ]; then
        report tools ok
    else
        report tools "missing $missing_tools"
    fi
fi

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
    if [ "$mode" = notebook ]; then
        notebook_tail
        exit "$failed"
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
    elif [ "$mode" = non-ai ] && grep -Eq '^[[:space:]]*(export[[:space:]]+)?ANTHROPIC_API_KEY[[:space:]]*=' "$env_file"; then
        report "functions env" "unexpected Anthropic key in non-ai lane"
    else
        report "functions env" ok
    fi
else
    report api "no $LANE_DIR/start.json"
    report function "no $LANE_DIR/start.json"
    if [ "$mode" = notebook ]; then
        notebook_tail
        exit "$failed"
    fi
    report "stripe listener" "no $LANE_DIR/start.json"
    report "webhook secret" "no $LANE_DIR/start.json"
    report "functions env" "no $LANE_DIR/start.json"
fi

for name in $(settings); do
    if [ "$mode" = non-ai ] && [ "$name" = ANTHROPIC_API_KEY ]; then continue; fi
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
