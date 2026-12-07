#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=boot-lane.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/boot-lane.sh"

SCOPE=""
workdir=""
cleanup() { [ -n "$workdir" ] && rm -rf "$workdir" || true; }
trap cleanup EXIT

fail() {
    echo "FAIL ${SCOPE:-prove-test-mode}: $1" >&2
    exit 1
}

usage() {
    echo "usage: $(basename "$0") checkout|webhook" >&2
    exit 2
}

start_json() {
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).env?.[process.argv[2]] ?? "")' "$LANE_DIR/start.json" "$1" 2>/dev/null
}

prove_checkout() {
    [ -s "$LANE_DIR/start.json" ] || fail "missing $LANE_DIR/start.json"
    [ -s "$LANE_DIR/functions.url" ] || fail "missing $LANE_DIR/functions.url"
    [ -n "${STRIPE_PRICE_PERSONAL_MONTHLY:-}" ] || fail "STRIPE_PRICE_PERSONAL_MONTHLY unset"

    local api_url anon_key functions_url auth_body checkout_body payload_file auth_code checkout_code token
    api_url="$(start_json API_URL)"
    anon_key="$(start_json ANON_KEY)"
    functions_url="$(tr -d '\r\n' <"$LANE_DIR/functions.url")"
    api_url="${api_url%/}"
    functions_url="${functions_url%/}"

    [ -n "$api_url" ] || fail "API_URL missing from start.json"
    [ -n "$anon_key" ] || fail "ANON_KEY missing from start.json"
    [ -n "$functions_url" ] || fail "functions.url is empty"

    workdir="$(mktemp -d)"
    auth_body="$workdir/auth.json"
    checkout_body="$workdir/checkout.json"
    payload_file="$workdir/payload.json"

    auth_code="$(curl -s -m 30 -o "$auth_body" -w '%{http_code}' \
        -X POST "$api_url/auth/v1/token?grant_type=password" \
        -H "apikey: $anon_key" \
        -H "Content-Type: application/json" \
        -d '{"email":"qa-new@cleffy.test","password":"cleffy-local-test"}' || true)"
    [ "$auth_code" = 200 ] || fail "auth returned HTTP $auth_code"

    token="$(node -e '
        const fs = require("fs");
        try {
            const parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
            if (typeof parsed.access_token === "string" && parsed.access_token.length > 0) {
                process.stdout.write(parsed.access_token);
            }
        } catch {}
    ' "$auth_body")"
    [ -n "$token" ] || fail "auth response missing access_token"

    BILLING_TERMS_URL="file://$REPO_ROOT/supabase/functions/_shared/billingTerms.ts" \
        deno eval '
            const { purchaseTermsFor, autoRenewalConsentText } = await import(Deno.env.get("BILLING_TERMS_URL")!);
            const text = autoRenewalConsentText(purchaseTermsFor("personalMonthly", "usd"));
            console.log(JSON.stringify({
                priceId: Deno.env.get("STRIPE_PRICE_PERSONAL_MONTHLY"),
                consent: { accepted: true, country: "US", text },
            }));
        ' >"$payload_file"

    checkout_code="$(curl -s -m 30 -o "$checkout_body" -w '%{http_code}' \
        -X POST "$functions_url/functions/v1/stripe-checkout" \
        -H "Origin: $APP_URL" \
        -H "Authorization: Bearer $token" \
        -H "Content-Type: application/json" \
        --data-binary "@$payload_file" || true)"
    [ "$checkout_code" = 200 ] || fail "stripe-checkout returned HTTP $checkout_code"

    node -e '
        const fs = require("fs");
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        } catch {
            console.error("FAIL checkout: response is not valid JSON");
            process.exit(1);
        }
        if (!parsed || typeof parsed.url !== "string") {
            console.error("FAIL checkout: response missing url");
            process.exit(1);
        }
        let u;
        try {
            u = new URL(parsed.url);
        } catch {
            console.error("FAIL checkout: url is not parseable");
            process.exit(1);
        }
        if (u.protocol !== "https:") {
            console.error("FAIL checkout: unexpected protocol");
            process.exit(1);
        }
        if (u.host !== "checkout.stripe.com") {
            console.error("FAIL checkout: unexpected host");
            process.exit(1);
        }
        const segments = u.pathname.split("/").filter(Boolean);
        if (segments.some((s) => s.startsWith("cs_live_"))) {
            console.error("FAIL checkout: live session detected");
            process.exit(1);
        }
        if (!segments.some((s) => s.startsWith("cs_test_"))) {
            console.error("FAIL checkout: missing cs_test_ session segment");
            process.exit(1);
        }
    ' "$checkout_body"

    echo "OK checkout: host=checkout.stripe.com session=cs_test_"
}

prove_webhook() {
    if [ -z "${STRIPE_SECRET_KEY_TEST:-}" ]; then
        fail "STRIPE_SECRET_KEY_TEST unset"
    fi
    if [[ "${STRIPE_SECRET_KEY_TEST}" != sk_test_* ]]; then
        fail "STRIPE_SECRET_KEY_TEST does not start with sk_test_"
    fi

    local pid_file="$LANE_DIR/stripe-listen.pid"
    local log="$LANE_DIR/logs/stripe-listen.log"
    local secret_re='(whsec|sk_test|sk_live|rk_test|rk_live)_[A-Za-z0-9]'
    local pid="" before_lines=0 timeout="${CLEFFY_QA_WEBHOOK_TIMEOUT:-30}" ticks=1 new_lines=""

    if [ -r "$pid_file" ]; then
        pid="$(tr -d '[:space:]' <"$pid_file")"
    fi
    if ! [[ "$pid" =~ ^[0-9]+$ ]] || ! ps -p "$pid" -o stat= 2>/dev/null | grep -Eq '^[[:space:]]*[^[:space:]Z]'; then
        fail "no live process in $pid_file"
    fi

    [ -r "$log" ] || fail "missing $log"
    grep -Fq 'Ready!' "$log" || fail "$log does not contain Ready!"
    if grep -Eq "$secret_re" "$log"; then
        fail "$log contains an unredacted Stripe secret"
    fi

    before_lines="$(wc -l <"$log")"

    if ! (
        drop_lane_unsafe_settings
        STRIPE_API_KEY="$STRIPE_SECRET_KEY_TEST" \
        STRIPE_NO_AUTO_UPDATE=1 \
        STRIPE_CLI_TELEMETRY_OPTOUT=1 \
        stripe trigger customer.created >/dev/null 2>&1
    ); then
        fail "stripe trigger customer.created failed"
    fi

    ticks=$((timeout * 5))
    [ "$ticks" -lt 1 ] && ticks=1

    for _ in $(seq 1 "$ticks"); do
        if grep -Eq "$secret_re" "$log"; then
            fail "$log contains an unredacted Stripe secret"
        fi
        new_lines="$(tail -n "+$((before_lines + 1))" "$log" 2>/dev/null || true)"
        if grep -Eq '\[400\][[:space:]]+POST[[:space:]]+.*/functions/v1/stripe-webhook' <<<"$new_lines"; then
            fail "stripe-webhook returned HTTP 400"
        fi
        if grep -Eq '\[200\][[:space:]]+POST[[:space:]]+.*/functions/v1/stripe-webhook' <<<"$new_lines"; then
            echo "OK webhook: listener Ready! (secret redacted), stripe-webhook [200]"
            return 0
        fi
        sleep 0.2
    done

    if grep -Eq "$secret_re" "$log"; then
        fail "$log contains an unredacted Stripe secret"
    fi
    fail "timed out waiting for stripe-webhook [200] in $log"
}

[ "$#" -eq 1 ] || usage
case "$1" in
    checkout) SCOPE=checkout; prove_checkout ;;
    webhook) SCOPE=webhook; prove_webhook ;;
    *) usage ;;
esac
