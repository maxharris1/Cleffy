#!/usr/bin/env bash

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "source scripts/qa/lane-lib.sh from a lane script" >&2
    exit 2
fi

TURNSTILE_TEST_SECRET_KEY=1x0000000000000000000000000000000AA
TURNSTILE_TEST_SITE_KEY=1x00000000000000000000AA

# Claude cloud sessions do not pass ANTHROPIC_API_KEY to commands, so a lane can
# supply it as CLEFFY_QA_ANTHROPIC_API_KEY. A set ANTHROPIC_API_KEY wins. The
# alias is removed so that modes which drop the key cannot pass it on.
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -n "${CLEFFY_QA_ANTHROPIC_API_KEY:-}" ]; then
    export ANTHROPIC_API_KEY="$CLEFFY_QA_ANTHROPIC_API_KEY"
fi
unset CLEFFY_QA_ANTHROPIC_API_KEY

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
    elif { [ "$1" = TURNSTILE_SECRET_KEY ] && [ "${!1}" != "$TURNSTILE_TEST_SECRET_KEY" ]; } ||
        { [ "$1" = VITE_TURNSTILE_SITE_KEY ] && [ "${!1}" != "$TURNSTILE_TEST_SITE_KEY" ]; }; then
        printf '%s\n' "is not Cloudflare's always-pass test key"
    fi
}

lane_mode() {
    case "${CLEFFY_QA_MODE:-}" in
        "" | standard) printf '%s\n' standard ;;
        non-ai) printf '%s\n' non-ai ;;
        notebook) printf '%s\n' notebook ;;
        *) return 1 ;;
    esac
}
