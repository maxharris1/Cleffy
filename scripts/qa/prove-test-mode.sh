#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LANE_DIR="${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}"
APP_URL="http://127.0.0.1:5173"
workdir=""
cleanup() { [ -n "$workdir" ] && rm -rf "$workdir" || true; }
trap cleanup EXIT

fail() {
    echo "FAIL checkout: $1" >&2
    exit 1
}

usage() {
    echo "usage: $(basename "$0") checkout" >&2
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

[ "$#" -eq 1 ] || usage
case "$1" in
    checkout) prove_checkout ;;
    *) usage ;;
esac
