#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
cleanup() {
    local pid
    for pid in $(cat "$tmp/server-pids" "$tmp/children" 2>/dev/null); do kill "$pid" 2>/dev/null || true; done
    for pid in $(cat "$tmp/vite-pids" 2>/dev/null); do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
    rm -rf "$tmp"
}
trap cleanup EXIT

fail() { echo "FAIL boot-lane.test.sh: $1"; exit 1; }

(
    bin="$tmp/stripe-bin"
    mkdir -p "$bin" "$tmp/stripe-fixture"
    fixture="$tmp/stripe-fixture.tar.gz"
    export PATH="$bin:$PATH" HOME="$tmp/stripe-home" CURL_LOG="$tmp/curl.log" STRIPE_LOG="$tmp/stripe.log" STRIPE_FIXTURE="$fixture"
    printf '#!/bin/sh\necho "stripe version 9.9.9-fixture"\n' >"$tmp/stripe-fixture/stripe"
    chmod +x "$tmp/stripe-fixture/stripe"
    tar -czf "$fixture" -C "$tmp/stripe-fixture" stripe
    cat >"$bin/curl" <<'EOF'
#!/usr/bin/env bash
while [ "$#" -gt 1 ]; do [ "$1" = -o ] && cp "$STRIPE_FIXTURE" "$2"; shift; done
echo "$1" >>"$CURL_LOG"
EOF
    cat >"$bin/uname" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = -s ]; then echo "$FAKE_UNAME_S"; else echo "$FAKE_UNAME_M"; fi
EOF
    cat >"$bin/stripe" <<'EOF'
#!/usr/bin/env bash
echo "$STRIPE_NO_AUTO_UPDATE $STRIPE_CLI_TELEMETRY_OPTOUT" >>"$STRIPE_LOG"
echo "stripe version $FAKE_STRIPE_VERSION"
EOF
    chmod +x "$bin"/*
    # shellcheck source=cloud-setup.sh
    source "$HERE/cloud-setup.sh"
    installed="$HOME/.local/bin/stripe"

    export FAKE_STRIPE_VERSION=1.56.0 FAKE_UNAME_S=Linux FAKE_UNAME_M=x86_64
    status=0
    out="$(install_stripe 2>&1)" || status=$?
    [ "$status" -eq 0 ] || fail "install_stripe failed with stripe 1.56.0 present: $out"
    grep -q 'already installed' <<<"$out" || fail "install_stripe did not skip stripe 1.56.0: $out"
    [ ! -s "$CURL_LOG" ] || fail "install_stripe downloaded although stripe 1.56.0 is present"
    grep -qx '1 1' "$STRIPE_LOG" || fail "stripe --version ran without STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1: $(cat "$STRIPE_LOG")"

    install_stripe_tarball "$fixture" "$(sha256sum "$fixture" | cut -d' ' -f1)" "$HOME/.local/bin" || fail "install_stripe_tarball rejected a matching SHA256"
    [ "$(stat -c %a "$installed")" = 755 ] || fail "installed stripe is not mode 755"
    [ "$("$installed")" = "stripe version 9.9.9-fixture" ] || fail "installed stripe is not the fixture binary"

    export FAKE_STRIPE_VERSION=1.55.0
    for case in x86_64:x86_64 aarch64:arm64; do
        export FAKE_UNAME_M="${case%:*}"
        rm -rf "$HOME/.local/bin" "$CURL_LOG"
        status=0
        out="$(install_stripe 2>&1)" || status=$?
        [ "$status" -ne 0 ] || fail "install_stripe installed a tarball with the wrong SHA256 on $FAKE_UNAME_M"
        grep -q 'checksum mismatch' <<<"$out" || fail "install_stripe on $FAKE_UNAME_M did not report a checksum mismatch: $out"
        grep -qx "https://github.com/stripe/stripe-cli/releases/download/v1.56.0/stripe_1.56.0_linux_${case#*:}.tar.gz" "$CURL_LOG" ||
            fail "install_stripe on $FAKE_UNAME_M fetched the wrong URL: $(cat "$CURL_LOG")"
        [ ! -e "$installed" ] || fail "install_stripe on $FAKE_UNAME_M left a stripe binary after a checksum mismatch"
    done
    status=0
    install_stripe_tarball "$fixture" "$(printf '0%.0s' {1..64})" "$tmp/stripe-bad" 2>/dev/null || status=$?
    [ "$status" -ne 0 ] || fail "install_stripe_tarball accepted a wrong SHA256"
    [ ! -e "$tmp/stripe-bad/stripe" ] || fail "install_stripe_tarball installed stripe despite a wrong SHA256"

    for platform in Linux/riscv64 Darwin/arm64; do
        export FAKE_UNAME_S="${platform%/*}" FAKE_UNAME_M="${platform#*/}"
        rm -rf "$HOME/.local/bin" "$CURL_LOG"
        status=0
        out="$(install_stripe 2>&1)" || status=$?
        [ "$status" -ne 0 ] || fail "install_stripe succeeded on unsupported $platform"
        grep -q 'FAILED stripe: unsupported platform' <<<"$out" || fail "install_stripe on $platform did not report an unsupported platform: $out"
        [ ! -s "$CURL_LOG" ] || fail "install_stripe downloaded on unsupported $platform"
        [ ! -e "$installed" ] || fail "install_stripe installed stripe on unsupported $platform"
    done
)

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

export CLEFFY_QA_LANE_DIR="$tmp/lane"
mkdir -p "$CLEFFY_QA_LANE_DIR/logs"
# shellcheck source=boot-lane.sh
source "$HERE/boot-lane.sh"

mkdir -p "$tmp/open/shut/repo"
chmod 711 "$tmp/open"
chmod 700 "$tmp/open/shut"
blocked="$(blocked_parents "$tmp/open/shut/repo")"
chmod 755 "$tmp/open/shut"
grep -qx "$tmp/open/shut" <<<"$blocked" || fail "blocked_parents missed $tmp/open/shut (mode 700): $blocked"
grep -qx "$tmp/open" <<<"$blocked" && fail "blocked_parents listed $tmp/open (mode 711)"

broken="$(serve 500 '{"code":"BOOT_ERROR","message":"Error: fixture import failure"}')"
SECONDS=0
status=0
out="$(wait_for "$broken/functions/v1/imslp-search" OPTIONS)" || status=$?
echo "$out"
[ "$status" -ne 0 ] || fail "wait_for succeeded on a 500 BOOT_ERROR"
[ "$SECONDS" -lt 10 ] || fail "wait_for took ${SECONDS}s to give up on a 500"
grep -q BOOT_ERROR <<<"$out" || fail "wait_for output does not show the BOOT_ERROR body"

healthy="$(serve 204)"
wait_for "$healthy/functions/v1/imslp-search" OPTIONS || fail "wait_for failed on a 204"

mkdir -p "$tmp/bin"
cat >"$tmp/bin/npx" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$VITE_SUPABASE_URL" >>"$FAKE_NPX_RECORD"
env | awk -F= '/^VITE_/ {print $1}' | sort >"$FAKE_NPX_VITE_NAMES"
sleep 300 &
echo "$!" >>"$FAKE_NPX_CHILDREN"
wait
EOF
chmod +x "$tmp/bin/npx"
export PATH="$tmp/bin:$PATH" FAKE_NPX_RECORD="$tmp/record" FAKE_NPX_CHILDREN="$tmp/children" FAKE_NPX_VITE_NAMES="$tmp/vite-names"
printf '{"env":{"ANON_KEY":"fixture-anon-key"}}\n' >"$CLEFFY_QA_LANE_DIR/start.json"

vite_settings=(
    VITE_TURNSTILE_SITE_KEY
    VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY
    VITE_STRIPE_TEST_PRICE_PERSONAL_ANNUAL
    VITE_STRIPE_TEST_PRICE_TEACHER_MONTHLY
    VITE_STRIPE_TEST_PRICE_TEACHER_ANNUAL
    VITE_STRIPE_TEST_PRICE_ACADEMY_MONTHLY
    VITE_STRIPE_TEST_PRICE_ACADEMY_ANNUAL
    VITE_STRIPE_TEST_PRICE_FOUNDING_ANNUAL
)
for name in "${vite_settings[@]}"; do
    export "$name=fixture_${name}"
done

await_lines() { for _ in $(seq 1 50); do [ -s "$1" ] && [ "$(wc -l <"$1")" -ge "$2" ] && return 0; sleep 0.1; done; return 1; }

echo "http://127.0.0.1:1111" >"$CLEFFY_QA_LANE_DIR/functions.url"
start_vite
first_vite="$(cat "$CLEFFY_QA_LANE_DIR/vite.pid")"
echo "$first_vite" >>"$tmp/vite-pids"
await_lines "$tmp/children" 1 || fail "first fake vite never started"
first_child="$(sed -n 1p "$tmp/children")"

echo "http://127.0.0.1:2222" >"$CLEFFY_QA_LANE_DIR/functions.url"
start_vite
second_vite="$(cat "$CLEFFY_QA_LANE_DIR/vite.pid")"
echo "$second_vite" >>"$tmp/vite-pids"
await_lines "$tmp/record" 2 || fail "start_vite reused the Vite started against the old functions url"

[ "$(tail -1 "$tmp/record")" = "http://127.0.0.1:2222" ] || fail "latest Vite got VITE_SUPABASE_URL=$(tail -1 "$tmp/record")"
for name in "${vite_settings[@]}"; do
    grep -qx "$name" "$FAKE_NPX_VITE_NAMES" || fail "start_vite did not pass $name to Vite"
done
kill -0 "$first_vite" 2>/dev/null && fail "first Vite ($first_vite) still running"
kill -0 "$first_child" 2>/dev/null && fail "first Vite's child ($first_child) still running"
kill -0 "$second_vite" 2>/dev/null || fail "second Vite ($second_vite) is not running"

guard_lane="$tmp/guard-lane"
status=0
out="$(env -i PATH="$PATH" CLEFFY_QA_LANE_DIR="$guard_lane" bash "$HERE/boot-lane.sh" 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 with STRIPE_SECRET_KEY_TEST unset"
grep -qx 'FAILED stripe-key: STRIPE_SECRET_KEY_TEST unset' <<<"$out" || fail "boot-lane.sh missing unset stripe-key error: $out"
[ ! -e "$guard_lane/start.json" ] || fail "boot-lane.sh created start.json with STRIPE_SECRET_KEY_TEST unset"

for bad_key in sk_live_fixture rk_test_fixture; do
    status=0
    out="$(env -i PATH="$PATH" CLEFFY_QA_LANE_DIR="$guard_lane" STRIPE_SECRET_KEY_TEST="$bad_key" bash "$HERE/boot-lane.sh" 2>&1)" || status=$?
    [ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 with STRIPE_SECRET_KEY_TEST=$bad_key"
    grep -qx 'FAILED stripe-key: STRIPE_SECRET_KEY_TEST does not start with sk_test_' <<<"$out" || fail "boot-lane.sh missing sk_test_ error for $bad_key: $out"
    grep -Fq "$bad_key" <<<"$out" && fail "boot-lane.sh leaked $bad_key"
    [ ! -e "$guard_lane/start.json" ] || fail "boot-lane.sh created start.json with STRIPE_SECRET_KEY_TEST=$bad_key"
done

mkdir -p "$CLEFFY_QA_LANE_DIR/supabase/functions"
env_file="$CLEFFY_QA_LANE_DIR/supabase/functions/.env"

status=0
out="$( (unset STRIPE_SECRET_KEY_TEST; write_functions_env) 2>&1 )" || status=$?
[ "$status" -ne 0 ] || fail "write_functions_env succeeded with STRIPE_SECRET_KEY_TEST unset"
grep -qx 'FAILED stripe-key: STRIPE_SECRET_KEY_TEST unset' <<<"$out" || fail "write_functions_env missing unset error: $out"

for bad_key in sk_live_fixture rk_test_fixture; do
    status=0
    out="$(STRIPE_SECRET_KEY_TEST="$bad_key" write_functions_env 2>&1)" || status=$?
    [ "$status" -ne 0 ] || fail "write_functions_env succeeded with STRIPE_SECRET_KEY_TEST=$bad_key"
    grep -qx 'FAILED stripe-key: STRIPE_SECRET_KEY_TEST does not start with sk_test_' <<<"$out" || fail "write_functions_env missing sk_test_ error for $bad_key: $out"
    grep -Fq "$bad_key" <<<"$out" && fail "write_functions_env leaked $bad_key"
done

non_vite_settings=(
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
)

export ANTHROPIC_API_KEY=fixture_anthropic \
    STRIPE_SECRET_KEY_TEST=sk_test_fixture \
    RESEND_API_KEY=fixture_resend \
    TURNSTILE_SECRET_KEY=fixture_turnstile \
    STRIPE_PRICE_PERSONAL_MONTHLY=price_test_pm \
    STRIPE_PRICE_PERSONAL_ANNUAL=price_test_pa \
    STRIPE_PRICE_TEACHER_MONTHLY=price_test_tm \
    STRIPE_PRICE_TEACHER_ANNUAL=price_test_ta \
    STRIPE_PRICE_ACADEMY_MONTHLY=price_test_am \
    STRIPE_PRICE_ACADEMY_ANNUAL=price_test_aa \
    STRIPE_PRICE_FOUNDING_ANNUAL=price_test_fa

export OMR_SERVICE_URL=https://omr.example \
    OMR_SERVICE_SECRET=fixture_omr_secret \
    OMR_QUEUE_MODE=push \
    STRIPE_SECRET_KEY_LIVE=sk_live_fixture \
    STRIPE_WEBHOOK_SECRET_LIVE=whsec_live \
    STRIPE_LIVE_ORIGINS=https://cleffy.io \
    STRIPE_PRICE_LIVE_PERSONAL_MONTHLY=price_live \
    STRIPE_SECRET_KEY=sk_live_legacy \
    STRIPE_WEBHOOK_SECRET=whsec_legacy \
    STRIPE_WEBHOOK_SECRET_TEST=whsec_test \
    RESEND_WEBHOOK_SECRET=whsec_resend \
    STRIPE_MODES=live \
    RESEND_ALLOWED_DOMAINS=evil.example

(unset NODE_EXTRA_CA_CERTS SSL_CERT_FILE; write_functions_env) >/dev/null
printf '%s\n' "${non_vite_settings[@]}" APP_URL STRIPE_MODES RESEND_ALLOWED_DOMAINS | sort >"$tmp/env-names.expected"
cut -d= -f1 "$env_file" | sort >"$tmp/env-names.actual"
diff -u "$tmp/env-names.expected" "$tmp/env-names.actual" || fail "functions .env names did not match expected non-VITE settings + lane constants"
grep -qx 'STRIPE_MODES=test' "$env_file" || fail "functions .env lacks STRIPE_MODES=test"
grep -qx 'RESEND_ALLOWED_DOMAINS=resend.dev' "$env_file" || fail "functions .env lacks RESEND_ALLOWED_DOMAINS=resend.dev"
grep -q '^VITE_' "$env_file" && fail "functions .env contains VITE_* names"
grep -qE '^(OMR_|STRIPE_.*LIVE|STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=|STRIPE_WEBHOOK_SECRET_TEST=|RESEND_WEBHOOK_SECRET=)' "$env_file" && fail "functions .env contains unsafe settings"

unsafe_names=(
    OMR_SERVICE_URL
    OMR_SERVICE_SECRET
    OMR_QUEUE_MODE
    STRIPE_SECRET_KEY_LIVE
    STRIPE_WEBHOOK_SECRET_LIVE
    STRIPE_LIVE_ORIGINS
    STRIPE_PRICE_LIVE_PERSONAL_MONTHLY
    STRIPE_SECRET_KEY
    STRIPE_WEBHOOK_SECRET
    STRIPE_WEBHOOK_SECRET_TEST
    RESEND_WEBHOOK_SECRET
)

cat >"$tmp/bin/supabase" <<'EOF'
#!/usr/bin/env bash
env | grep -E '^(OMR_|STRIPE_.*LIVE|STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=|STRIPE_WEBHOOK_SECRET_TEST=|RESEND_WEBHOOK_SECRET=)' >"$FAKE_SUPABASE_ENV" || true
echo '{}'
EOF
chmod +x "$tmp/bin/supabase"
export FAKE_SUPABASE_ENV="$tmp/supabase-env"
start_supabase
for name in "${unsafe_names[@]}"; do
    [ -n "${!name:-}" ] || fail "start_supabase unset $name in the caller's shell"
done
[ -s "$FAKE_SUPABASE_ENV" ] && fail "supabase start inherits unsafe settings: $(cut -d= -f1 "$FAKE_SUPABASE_ENV" | tr '\n' ' ')"

mkdir -p "$CLEFFY_QA_LANE_DIR/supabase/functions/env-probe"
printf '{}\n' >"$CLEFFY_QA_LANE_DIR/supabase/functions/deno.json"
cat >"$CLEFFY_QA_LANE_DIR/supabase/functions/env-probe/index.ts" <<'EOF'
const unsafe = [
    'OMR_SERVICE_URL',
    'OMR_SERVICE_SECRET',
    'OMR_QUEUE_MODE',
    'STRIPE_SECRET_KEY_LIVE',
    'STRIPE_WEBHOOK_SECRET_LIVE',
    'STRIPE_LIVE_ORIGINS',
    'STRIPE_PRICE_LIVE_PERSONAL_MONTHLY',
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_WEBHOOK_SECRET_TEST',
    'RESEND_WEBHOOK_SECRET',
];
Deno.serve(() =>
    Response.json({
        stripeModes: Deno.env.get('STRIPE_MODES') ?? null,
        resendAllowedDomains: Deno.env.get('RESEND_ALLOWED_DOMAINS') ?? null,
        leakedUnsafe: unsafe.filter((name) => Deno.env.get(name) !== undefined),
    }),
);
EOF
printf '{"env":{"API_URL":"http://127.0.0.1:9","ANON_KEY":"fixture-anon-key","SERVICE_ROLE_KEY":"fixture"}}\n' >"$CLEFFY_QA_LANE_DIR/start.json"
start_functions >/dev/null || fail "start_functions did not start the functions server"
cat "$CLEFFY_QA_LANE_DIR/functions.pid" >>"$tmp/vite-pids"
seen="$(curl -s -m 30 "$(cat "$CLEFFY_QA_LANE_DIR/functions.url")/functions/v1/env-probe")"
node -e '
    const got = JSON.parse(process.argv[1]);
    if (got.stripeModes !== "test") {
        console.error("expected STRIPE_MODES=test, got", got.stripeModes);
        process.exit(1);
    }
    if (got.resendAllowedDomains !== "resend.dev") {
        console.error("expected RESEND_ALLOWED_DOMAINS=resend.dev, got", got.resendAllowedDomains);
        process.exit(1);
    }
    if (!Array.isArray(got.leakedUnsafe) || got.leakedUnsafe.length !== 0) {
        console.error("leaked unsafe env vars:", got.leakedUnsafe);
        process.exit(1);
    }
' "$seen" || fail "edge functions saw unexpected env: $seen"

prove_lane="$tmp/prove-lane"
mkdir -p "$prove_lane"

serve_gotrue() {
    local port_file="$tmp/port.gotrue.$RANDOM"
    node -e '
        const [expectedApiKey] = process.argv.slice(1);
        require("http").createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => { raw += chunk; });
            req.on("end", () => {
                try {
                    const body = JSON.parse(raw);
                    if (
                        req.method === "POST" &&
                        req.url === "/auth/v1/token?grant_type=password" &&
                        req.headers["apikey"] === expectedApiKey &&
                        body.email === "qa-new@cleffy.test" &&
                        body.password === "cleffy-local-test"
                    ) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({ access_token: "jwt-sentinel-secret" }));
                        return;
                    }
                } catch {}
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "bad_auth_request" }));
            });
        }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
    ' "$1" >"$port_file" &
    echo "$!" >>"$tmp/server-pids"
    for _ in $(seq 1 50); do [ -s "$port_file" ] && break; sleep 0.1; done
    echo "http://127.0.0.1:$(cat "$port_file")"
}

serve_checkout() {
    local port_file="$tmp/port.checkout.$RANDOM"
    node -e '
        const [expectedPriceId, expectedConsentText, responseUrl] = process.argv.slice(1);
        require("http").createServer((req, res) => {
            let raw = "";
            req.on("data", (chunk) => { raw += chunk; });
            req.on("end", () => {
                try {
                    const body = JSON.parse(raw);
                    if (
                        req.method === "POST" &&
                        req.url === "/functions/v1/stripe-checkout" &&
                        req.headers["origin"] === "http://127.0.0.1:5173" &&
                        req.headers["authorization"] === "Bearer jwt-sentinel-secret" &&
                        body.priceId === expectedPriceId &&
                        body.consent &&
                        body.consent.accepted === true &&
                        body.consent.country === "US" &&
                        body.consent.text === expectedConsentText
                    ) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({ url: responseUrl }));
                        return;
                    }
                } catch {}
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "bad_checkout_request" }));
            });
        }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
    ' "$1" "$2" "$3" >"$port_file" &
    echo "$!" >>"$tmp/server-pids"
    for _ in $(seq 1 50); do [ -s "$port_file" ] && break; sleep 0.1; done
    echo "http://127.0.0.1:$(cat "$port_file")"
}

expected_consent_text="$(BILLING_TERMS_URL="file://$REPO_ROOT/supabase/functions/_shared/billingTerms.ts" deno eval '
    const { purchaseTermsFor, autoRenewalConsentText } = await import(Deno.env.get("BILLING_TERMS_URL")!);
    console.log(autoRenewalConsentText(purchaseTermsFor("personalMonthly", "usd")));
')"

gotrue_url="$(serve_gotrue fixture-anon-key)"
printf '{"env":{"API_URL":"%s","ANON_KEY":"fixture-anon-key"}}\n' "$gotrue_url" >"$prove_lane/start.json"

serve_checkout "price_test_sentinel" "$expected_consent_text" "https://checkout.stripe.com/c/pay/cs_test_sentinel_id_123" >"$prove_lane/functions.url"
status=0
CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_PRICE_PERSONAL_MONTHLY="price_test_sentinel" \
    bash "$HERE/prove-test-mode.sh" checkout >"$tmp/prove-a.out" 2>"$tmp/prove-a.err" || status=$?
[ "$status" -eq 0 ] || fail "prove-test-mode.sh checkout failed on valid test session (status=$status): $(cat "$tmp/prove-a.out" "$tmp/prove-a.err")"
[ "$(cat "$tmp/prove-a.out")" = "OK checkout: host=checkout.stripe.com session=cs_test_" ] || fail "unexpected prove-test-mode.sh stdout: $(cat "$tmp/prove-a.out")"
combined="$(cat "$tmp/prove-a.out" "$tmp/prove-a.err")"
for secret in cs_test_sentinel_id_123 jwt-sentinel-secret "https://checkout.stripe.com/c/pay" price_test_sentinel; do
    grep -Fq "$secret" <<<"$combined" && fail "prove-test-mode.sh leaked $secret on pass"
done

serve_checkout "price_test_sentinel" "$expected_consent_text" "https://checkout.stripe.com/c/pay/cs_live_sentinel_id_456" >"$prove_lane/functions.url"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_PRICE_PERSONAL_MONTHLY="price_test_sentinel" bash "$HERE/prove-test-mode.sh" checkout 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh checkout succeeded on cs_live_ session"
for secret in cs_live_sentinel_id_456 jwt-sentinel-secret; do
    grep -Fq "$secret" <<<"$combined" && fail "prove-test-mode.sh leaked $secret on cs_live_ failure"
done

serve_checkout "price_test_sentinel" "$expected_consent_text" "https://evil.example/c/pay/cs_test_sentinel_id_789" >"$prove_lane/functions.url"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_PRICE_PERSONAL_MONTHLY="price_test_sentinel" bash "$HERE/prove-test-mode.sh" checkout 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh checkout succeeded on wrong host"
for secret in cs_test_sentinel_id_789 jwt-sentinel-secret; do
    grep -Fq "$secret" <<<"$combined" && fail "prove-test-mode.sh leaked $secret on wrong-host failure"
done

serve_checkout "price_test_sentinel" "$expected_consent_text" "https://checkout.stripe.com/c/pay/other#cs_test_fragment_id_999" >"$prove_lane/functions.url"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_PRICE_PERSONAL_MONTHLY="price_test_sentinel" bash "$HERE/prove-test-mode.sh" checkout 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh checkout accepted cs_test_ in URL fragment"
grep -Fq "cs_test_fragment_id_999" <<<"$combined" && fail "prove-test-mode.sh leaked fragment id"

status=0
out="$(bash "$HERE/prove-test-mode.sh" unknown 2>&1)" || status=$?
[ "$status" -eq 2 ] || fail "prove-test-mode.sh exited $status instead of 2 on unknown subcommand"
grep -qi 'usage:' <<<"$out" || fail "prove-test-mode.sh missing usage message on unknown subcommand: $out"

echo "PASS boot-lane.test.sh"
