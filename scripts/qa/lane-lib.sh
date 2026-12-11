#!/usr/bin/env bash

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "source scripts/qa/lane-lib.sh from a lane script" >&2
    exit 2
fi

settings() {
    if grep -q '^```qa-lane-settings$' "$SETTINGS_DOC" 2>/dev/null; then
        awk '/^```qa-lane-settings$/ {on=1; next} on && /^```/ {exit} on && NF {print $1}' "$SETTINGS_DOC"
    else
        awk 'NF && $1 !~ /^#/ {print $1}' "$SETTINGS_DOC"
    fi
}

start_json() {
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).env?.[process.argv[2]] ?? "")' \
        "$LANE_DIR/start.json" "$1" 2>/dev/null || true
}

stripe_test_key_problem() {
    if [ -z "${STRIPE_SECRET_KEY_TEST:-}" ]; then
        printf '%s\n' "STRIPE_SECRET_KEY_TEST unset"
    elif [[ "${STRIPE_SECRET_KEY_TEST}" == *[$'\r\n']* ]]; then
        printf '%s\n' "STRIPE_SECRET_KEY_TEST contains a line break"
    elif [[ "${STRIPE_SECRET_KEY_TEST}" != sk_test_* ]]; then
        printf '%s\n' "STRIPE_SECRET_KEY_TEST does not start with sk_test_"
    fi
}

setting_problem() {
    if [ -z "${!1:-}" ]; then
        printf '%s\n' unset
    elif [[ "${!1}" == *[$'\r\n']* ]]; then
        printf '%s\n' "contains a line break"
    fi
}
