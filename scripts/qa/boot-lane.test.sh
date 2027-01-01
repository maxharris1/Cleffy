#!/usr/bin/env bash
set -euo pipefail
# A value from the machine must not stand in for the keys these tests set or unset.
unset CLEFFY_QA_ANTHROPIC_API_KEY

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_STRIPE="$(command -v stripe || true)"
tmp="$(mktemp -d)"
cleanup() {
    local pid
    for pid in $(cat "$tmp/server-pids" "$tmp/children" "$tmp/stripe-children" 2>/dev/null); do kill "$pid" 2>/dev/null || true; done
    for pid in $(cat "$tmp/vite-pids" "$tmp/listener-pids" 2>/dev/null); do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
    chmod -R u+w "$tmp" 2>/dev/null || true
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

(
    reexec_tmp="$tmp/reexec"
    reexec_bin="$reexec_tmp/bin"
    REPO_ROOT="$tmp/shared/shut/repo"
    LANE_DIR="$tmp/shared/shut/lane"
    LANE_USER="fixture-qa"
    CLEFFY_QA_APP_PORT="5199"
    mkdir -p "$reexec_bin" "$REPO_ROOT/scripts/qa" "$tmp/shared/shut"
    : >"$REPO_ROOT/scripts/qa/boot-lane.sh"
    chmod 711 "$tmp/shared"
    chmod 700 "$tmp/shared/shut"
    chmod 750 "$REPO_ROOT"
    chmod 640 "$REPO_ROOT/scripts/qa/boot-lane.sh"

    cat >"$reexec_bin/id" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
    cat >"$reexec_bin/useradd" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_USERADD_LOG"
EOF
    cat >"$reexec_bin/getent" <<'EOF'
#!/usr/bin/env bash
echo "fixture-qa:x:1234:1234::/home/fixture-qa:/bin/bash"
EOF
    cat >"$reexec_bin/chown" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CHOWN_LOG"
EOF
    cat >"$reexec_bin/chmod" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_CHMOD_LOG"
EOF
    cat >"$reexec_bin/runuser" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_RUNUSER_LOG"
if [ "${1:-}" = -u ] && [ "${3:-}" = -- ] && [ "${4:-}" = test ] && [ "${5:-}" = -r ]; then
    case "$6" in "${FAKE_ROOT_ONLY:-/nonexistent}"/*) exit 1 ;; esac
    exit "${FAKE_LANE_READ:-0}"
fi
if [ "${1:-}" = -u ] && [ "${3:-}" = -- ] && [ "${4:-}" = sh ]; then
    shift 3
    exec "$@"
fi
exit 0
EOF
    chmod +x "$reexec_bin"/*
    export PATH="$reexec_bin:$PATH" \
        FAKE_USERADD_LOG="$reexec_tmp/useradd.log" \
        FAKE_CHOWN_LOG="$reexec_tmp/chown.log" \
        FAKE_CHMOD_LOG="$reexec_tmp/chmod.log" \
        FAKE_RUNUSER_LOG="$reexec_tmp/runuser.log" \
        CLEFFY_QA_APP_PORT

    before_snap="$(stat -c '%u %a %n' "$REPO_ROOT" "$REPO_ROOT/scripts/qa/boot-lane.sh")"

    status=0
    (FAKE_LANE_READ=0 reexec_as_lane_user) >"$reexec_tmp/ok.out" 2>"$reexec_tmp/ok.err" || status=$?
    [ "$status" -eq 0 ] || fail "reexec_as_lane_user failed when readable (status=$status): $(cat "$reexec_tmp/ok.out" "$reexec_tmp/ok.err")"
    grep -Fqx -- "-R fixture-qa $LANE_DIR" "$FAKE_CHOWN_LOG" || fail "reexec_as_lane_user did not chown only LANE_DIR: $(cat "$FAKE_CHOWN_LOG" 2>/dev/null)"
    grep -Fq "$REPO_ROOT" "$FAKE_CHOWN_LOG" && fail "reexec_as_lane_user chowned under REPO_ROOT: $(cat "$FAKE_CHOWN_LOG")"
    [ "$(grep -Fxc -- "o+x $tmp/shared/shut" "$FAKE_CHMOD_LOG")" -eq 1 ] || fail "reexec_as_lane_user did not chmod $tmp/shared/shut exactly once: $(cat "$FAKE_CHMOD_LOG" 2>/dev/null)"
    [ "$(sort "$FAKE_CHMOD_LOG" | uniq -d | wc -l)" -eq 0 ] || fail "reexec_as_lane_user duplicated chmod calls: $(cat "$FAKE_CHMOD_LOG")"
    grep -Fq "$REPO_ROOT" "$FAKE_CHMOD_LOG" && fail "reexec_as_lane_user chmodded under REPO_ROOT: $(cat "$FAKE_CHMOD_LOG")"
    [ "$(grep -Fxc "[boot-lane] let fixture-qa enter $tmp/shared/shut" "$reexec_tmp/ok.out")" -eq 1 ] || fail "reexec_as_lane_user did not log enter once for $tmp/shared/shut: $(cat "$reexec_tmp/ok.out")"
    [ "$(stat -c '%u %a %n' "$REPO_ROOT" "$REPO_ROOT/scripts/qa/boot-lane.sh")" = "$before_snap" ] || fail "reexec_as_lane_user changed repo fixture ownership or modes"
    reexec_line="$(grep -F -- " -- env -i " "$FAKE_RUNUSER_LOG" || true)"
    [ -n "$reexec_line" ] || fail "reexec_as_lane_user did not re-exec with env -i: $(cat "$FAKE_RUNUSER_LOG" 2>/dev/null)"
    grep -Fq " CLEFFY_QA_APP_PORT=5199 " <<<"$reexec_line" || fail "reexec_as_lane_user did not forward CLEFFY_QA_APP_PORT=5199: $reexec_line"

    rm -f "$FAKE_CHOWN_LOG" "$FAKE_CHMOD_LOG" "$FAKE_RUNUSER_LOG"
    status=0
    (FAKE_LANE_READ=1 reexec_as_lane_user) >"$reexec_tmp/deny.out" 2>"$reexec_tmp/deny.err" || status=$?
    [ "$status" -ne 0 ] || fail "reexec_as_lane_user succeeded when boot-lane.sh was unreadable"
    grep -Fq "FAILED lane-access:" "$reexec_tmp/deny.err" || fail "reexec_as_lane_user missing FAILED lane-access on stderr: $(cat "$reexec_tmp/deny.err")"
    grep -Fq -- "env -i" "$FAKE_RUNUSER_LOG" && fail "reexec_as_lane_user re-execed despite unreadable boot-lane.sh: $(cat "$FAKE_RUNUSER_LOG")"
    grep -Fq "$REPO_ROOT" "$FAKE_CHOWN_LOG" && fail "reexec_as_lane_user chowned REPO_ROOT on unreadable failure: $(cat "$FAKE_CHOWN_LOG")"
    grep -Fq "$REPO_ROOT" "$FAKE_CHMOD_LOG" && fail "reexec_as_lane_user chmodded REPO_ROOT on unreadable failure: $(cat "$FAKE_CHMOD_LOG")"
    [ "$(stat -c '%u %a %n' "$REPO_ROOT" "$REPO_ROOT/scripts/qa/boot-lane.sh")" = "$before_snap" ] || fail "reexec_as_lane_user changed repo fixture modes on unreadable failure"

    # A CA bundle only root can read: the lane user gets its own copy, and the original stays as it was.
    export FAKE_ROOT_ONLY="$reexec_tmp/root-only"
    mkdir -p "$FAKE_ROOT_ONLY"
    root_ca="$FAKE_ROOT_ONLY/ca.pem"
    open_ca="$reexec_tmp/open-ca.pem"
    lane_ca="$LANE_DIR/certs/NODE_EXTRA_CA_CERTS.pem"
    ca_block="$(printf '%s\n' '-----BEGIN CERTIFICATE-----' 'Zml4dHVyZQ==' '-----END CERTIFICATE-----')"
    printf '%s\n' '# fixture bundle' "$ca_block" '-----BEGIN PRIVATE KEY-----' 'c2VjcmV0' '-----END PRIVATE KEY-----' "$ca_block" >"$root_ca"
    printf '%s\n' "$ca_block" >"$open_ca"
    /bin/chmod 600 "$root_ca"
    /bin/chmod 700 "$FAKE_ROOT_ONLY"
    ca_snap="$(stat -c '%u %a %Y %n' "$FAKE_ROOT_ONLY" "$root_ca"; sha256sum "$root_ca")"
    boot_with_ca() {
        rm -f "$FAKE_CHOWN_LOG" "$FAKE_CHMOD_LOG" "$FAKE_RUNUSER_LOG"
        status=0
        (NODE_EXTRA_CA_CERTS="$1" SSL_CERT_FILE="$2" reexec_as_lane_user) >"$reexec_tmp/ca.out" 2>"$reexec_tmp/ca.err" || status=$?
        reexec_line="$(grep -F -- " -- env -i " "$FAKE_RUNUSER_LOG" || true)"
    }

    boot_with_ca "$root_ca" "$open_ca"
    [ "$status" -eq 0 ] || fail "reexec_as_lane_user failed with a root-only CA bundle: $(cat "$reexec_tmp/ca.err")"
    grep -Fq " NODE_EXTRA_CA_CERTS=$lane_ca " <<<"$reexec_line" || fail "the lane user did not get its own copy of a root-only CA bundle: $reexec_line"
    grep -Fq " SSL_CERT_FILE=$open_ca " <<<"$reexec_line" || fail "a CA bundle the lane user can read was not passed as is: $reexec_line"
    [ "$(cat "$lane_ca")" = "$(printf '%s\n' "$ca_block" "$ca_block")" ] || fail "the CA copy is not exactly the bundle's certificates: $(cat "$lane_ca")"
    [ "$(stat -c '%u %a %Y %n' "$FAKE_ROOT_ONLY" "$root_ca"; sha256sum "$root_ca")" = "$ca_snap" ] || fail "reexec_as_lane_user changed the original CA bundle"
    grep -Fq "$FAKE_ROOT_ONLY" "$FAKE_CHMOD_LOG" "$FAKE_CHOWN_LOG" && fail "reexec_as_lane_user changed permissions on the original CA bundle"

    printf 'not a certificate\n' >"$root_ca"
    boot_with_ca "$root_ca" ""
    [ "$status" -ne 0 ] || fail "reexec_as_lane_user accepted a root-only CA file without certificates"
    grep -Fq "FAILED lane-ca: " "$reexec_tmp/ca.err" || fail "reexec_as_lane_user did not name the CA failure: $(cat "$reexec_tmp/ca.err")"
    [ -z "$reexec_line" ] || fail "reexec_as_lane_user re-execed without a usable CA bundle: $reexec_line"

    chmod 755 "$tmp/shared/shut"
)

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
echo "npx $*" >>"$FAKE_NPX_CALLS"
exit 1
EOF
chmod +x "$tmp/bin/npx"
export PATH="$tmp/bin:$PATH" FAKE_NPX_CALLS="$tmp/npx-calls"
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

(
    REPO_ROOT="$tmp/vite-repo"
    mkdir -p "$REPO_ROOT/node_modules/vite/bin" "$REPO_ROOT/node_modules/vite/dist/node" "$REPO_ROOT/node_modules/.bin"
    : >"$REPO_ROOT/node_modules/vite/dist/node/index.js"
    cat >"$REPO_ROOT/node_modules/vite/bin/vite.js" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$FAKE_VITE_ARGV"
printf '%s\n' "$VITE_SUPABASE_URL" >>"$FAKE_VITE_RECORD"
env | awk -F= '/^VITE_/ {print $1}' | sort >"$FAKE_VITE_NAMES"
sleep 300 &
echo "$!" >>"$FAKE_VITE_CHILDREN"
wait
EOF
    chmod +x "$REPO_ROOT/node_modules/vite/bin/vite.js"
    ln -s ../vite/bin/vite.js "$REPO_ROOT/node_modules/.bin/vite"
    export FAKE_VITE_ARGV="$tmp/vite-argv" FAKE_VITE_RECORD="$tmp/record" FAKE_VITE_CHILDREN="$tmp/children" FAKE_VITE_NAMES="$tmp/vite-names"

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
        grep -qx "$name" "$FAKE_VITE_NAMES" || fail "start_vite did not pass $name to Vite"
    done
    expected_argv="--config $CLEFFY_QA_LANE_DIR/vite.config.mjs --configLoader native --host 127.0.0.1 --port 5173 --strictPort"
    [ "$(cat "$FAKE_VITE_ARGV")" = "$expected_argv" ] || fail "start_vite ran Vite with: $(cat "$FAKE_VITE_ARGV")"
    grep -Fq "cacheDir: \"$(cd "$CLEFFY_QA_LANE_DIR" && pwd -P)/vite-cache\"" "$CLEFFY_QA_LANE_DIR/vite.config.mjs" ||
        fail "vite.config.mjs does not put the cache in the lane: $(cat "$CLEFFY_QA_LANE_DIR/vite.config.mjs")"
    [ -d "$CLEFFY_QA_LANE_DIR/vite-cache" ] || fail "start_vite did not create the lane's vite-cache"
    [ ! -e "$FAKE_NPX_CALLS" ] || fail "start_vite called npx: $(cat "$FAKE_NPX_CALLS")"
    kill -0 "$first_vite" 2>/dev/null && fail "first Vite ($first_vite) still running"
    kill -0 "$first_child" 2>/dev/null && fail "first Vite's child ($first_child) still running"
    kill -0 "$second_vite" 2>/dev/null || fail "second Vite ($second_vite) is not running"
)

(
    fix="$tmp/worktrees"
    tree1="$fix/tree1" tree2="$fix/tree2" stubs="$fix/stubs" lane="$fix/lane"
    mkdir -p "$stubs" "$tree1"
    export FIXTURE_CALLS="$fix/calls"

    for version in 0.0.1-fixture 0.0.2-fixture; do
        src="$fix/pkg-src/$version/package"
        mkdir -p "$src/bin" "$src/dist/node"
        canary="$fix/canary-$version"
        printf '{"name":"vite","version":"%s","type":"module","bin":{"vite":"bin/vite.js"},"exports":{".":"./dist/node/index.js"},"scripts":{"preinstall":"echo preinstall >>%s","install":"echo install >>%s","postinstall":"echo postinstall >>%s","prepare":"echo prepare >>%s"}}\n' \
            "$version" "$canary" "$canary" "$canary" "$canary" >"$src/package.json"
        cat >"$src/dist/node/index.js" <<'EOF'
import path from "node:path";
import { pathToFileURL } from "node:url";
export async function loadConfigFromFile(env, configFile, root, logLevel, logger, loader) {
    const file = path.join(root, "vite.config.mjs");
    const config = (await import(pathToFileURL(file).href)).default;
    return { path: file, config: { ...config, loader }, dependencies: [] };
}
export const mergeConfig = (base, overrides) => ({ ...base, ...overrides });
EOF
        cat >"$src/bin/vite.js" <<'EOF'
#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).version;
fs.appendFileSync(process.env.FIXTURE_CALLS, `vite ${version}\n`);
const config = await (await import(pathToFileURL(flag("--config")).href)).default({ command: "serve", mode: "development" });
const cacheDir = config.cacheDir ?? path.join(process.cwd(), "node_modules/.vite");
fs.mkdirSync(cacheDir, { recursive: true });
fs.writeFileSync(path.join(cacheDir, "fixture.cache"), version);
const page = `${fs.readFileSync("index.html", "utf8")}vite=${version} config=${config.marker} loader=${config.loader} configLoader=${flag("--configLoader")}\n`;
http.createServer((req, res) => res.end(page)).listen(Number(flag("--port")), flag("--host"));
EOF
        chmod +x "$src/bin/vite.js"
        tar -czf "$fix/vite-$version.tgz" -C "$(dirname "$src")" package
    done

    write_tree() {
        local version="$1" name="$2" integrity
        integrity="$(node -e 'process.stdout.write("sha512-" + require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$fix/vite-$version.tgz")"
        node -e '
            const [repoPackage, canary, version] = process.argv.slice(1);
            const { scripts } = JSON.parse(require("fs").readFileSync(repoPackage, "utf8"));
            const lane = Object.fromEntries(["qa:boot", "qa:doctor", "qa:recover"].map((name) => [name, scripts[name]]));
            console.log(JSON.stringify({
                name: "fixture",
                version: "0.0.0",
                scripts: { preinstall: `echo preinstall >>${canary}`, prepare: `echo prepare >>${canary}`, ...lane },
                devDependencies: { vite: `file:../vite-${version}.tgz` },
            }));
        ' "$HERE/../../package.json" "$fix/canary-root-$name" "$version" >package.json
        printf '{"name":"fixture","version":"0.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"0.0.0","hasInstallScript":true,"devDependencies":{"vite":"file:../vite-%s.tgz"}},"node_modules/vite":{"version":"%s","resolved":"file:../vite-%s.tgz","integrity":"%s","dev":true,"hasInstallScript":true,"bin":{"vite":"bin/vite.js"}}}}\n' \
            "$version" "$version" "$version" "$integrity" >package-lock.json
        printf 'app=%s\n' "$name" >index.html
        printf 'export default { marker: "%s-config" };\n' "$name" >vite.config.mjs
    }

    cd "$tree1"
    mkdir -p scripts/qa supabase/functions
    cp "$HERE/boot-lane.sh" "$HERE/prepare-worktree.sh" "$HERE/lane-lib.sh" "$HERE/doctor.sh" "$HERE/recover.sh" "$HERE/required-settings.txt" scripts/qa/
    printf '[api]\nport = 54321\n' >supabase/config.toml
    printf '{}\n' >supabase/functions/deno.json
    printf 'node_modules/\n' >.gitignore
    git init -q
    write_tree 0.0.1-fixture tree1
    git add -A && git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm tree1
    write_tree 0.0.2-fixture tree2
    git -c user.name=fixture -c user.email=fixture@example.invalid commit -qam tree2
    git worktree add -q --detach "$tree2" HEAD
    git checkout -q --detach HEAD~1
    npm ci --no-audit --no-fund >/dev/null 2>&1 || fail "npm ci failed in tree1"
    grep -qx postinstall "$fix/canary-0.0.1-fixture" || fail "plain npm ci in tree1 did not run the fixture's lifecycle canaries"
    tree2_head="$(git -C "$tree2" rev-parse HEAD)"
    git worktree add -q --detach "$fix/tree3" "$tree2_head"
    git worktree add -q --detach "$fix/tree4" "$tree2_head"
    cd "$HERE"

    functions="$(serve 204)"
    api="$(serve 200)"
    cat >"$stubs/supabase" <<EOF
#!/usr/bin/env bash
echo supabase >>"\$FIXTURE_CALLS"
echo '{"env":{"API_URL":"$api","ANON_KEY":"fixture-anon"}}'
EOF
    cat >"$stubs/stripe" <<'EOF'
#!/usr/bin/env bash
echo stripe >>"$FIXTURE_CALLS"
if [ "$2" = --print-secret ]; then echo whsec_fixture; exit 0; fi
echo 'Ready!'
exec sleep 300
EOF
    cat >"$stubs/deno" <<EOF
#!/usr/bin/env bash
echo deno >>"\$FIXTURE_CALLS"
echo "$functions" >"\${@: -1}"
exec sleep 300
EOF
    cp "$tmp/bin/npx" "$stubs/npx"
    chmod +x "$stubs"/*
    port="$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"

    sentinel="SENTINEL-7f3c9e1d"
    lane_settings=()
    while read -r name; do
        case "$name" in
            TURNSTILE_SECRET_KEY) lane_settings+=("$name=$TURNSTILE_TEST_SECRET_KEY") ;;
            VITE_TURNSTILE_SITE_KEY) lane_settings+=("$name=$TURNSTILE_TEST_SITE_KEY") ;;
            STRIPE_SECRET_KEY_TEST) lane_settings+=("$name=sk_test_$sentinel") ;;
            *) lane_settings+=("$name=$sentinel") ;;
        esac
    done <"$HERE/required-settings.txt"
    lane_path="$stubs:$tree1/node_modules/.bin:$PATH"

    run_lane() {
        local path="$1" script="$2"
        shift 2
        env -i PATH="$path" HOME="$fix" FIXTURE_CALLS="$FIXTURE_CALLS" FAKE_NPX_CALLS="$FAKE_NPX_CALLS" \
            CLEFFY_QA_LANE_DIR="$lane" CLEFFY_QA_APP_PORT="$port" "${lane_settings[@]}" "$@" \
            "$BASH" "$script" 2>&1
    }
    boot() {
        rm -rf "$lane" "$FIXTURE_CALLS" "$FAKE_NPX_CALLS"
        run_lane "${BOOT_PATH:-$lane_path}" "$tree2/scripts/qa/boot-lane.sh" "$@"
    }
    expect_deps_failure() {
        local out status=0
        out="$(boot)" || status=$?
        [ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 in tree2 with $1"
        grep -Fq "FAILED worktree-deps: $tree2/node_modules has no vite of its own; run npm ci --no-audit --no-fund in $tree2" <<<"$out" ||
            fail "boot-lane.sh in tree2 with $1 did not report worktree-deps: $out"
        [ ! -e "$lane/start.json" ] || fail "boot-lane.sh wrote start.json in tree2 with $1"
        [ ! -e "$FIXTURE_CALLS" ] || fail "boot-lane.sh in tree2 with $1 started: $(tr '\n' ' ' <"$FIXTURE_CALLS")"
        [ ! -e "$FAKE_NPX_CALLS" ] || fail "boot-lane.sh in tree2 with $1 called npx"
    }

    expect_deps_failure "no node_modules"
    ln -s "$tree1/node_modules" "$tree2/node_modules"
    expect_deps_failure "node_modules linked to tree1"
    rm "$tree2/node_modules"
    mkdir -p "$tree2/node_modules/.bin" "$tree2/node_modules/vite"
    ln -s "$tree1/node_modules/.bin/vite" "$tree2/node_modules/.bin/vite"
    ln -s "$tree1/node_modules/vite/dist" "$tree2/node_modules/vite/dist"
    expect_deps_failure "vite linked to tree1"
    rm -rf "$tree2/node_modules"

    real_npm="$(type -P npm)"
    npmrec="$fix/npm-recorder" npm_calls="$fix/npm-calls"
    mkdir -p "$npmrec" "$fix/npm-noisy" "$fix/npm-hang" "$fix/root-stubs" "$fix/owner-home"
    cat >"$npmrec/npm" <<EOF
#!/usr/bin/env node
const { spawnSync } = require("child_process");
require("fs").appendFileSync("$npm_calls", JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + "\n");
process.exit(spawnSync("$real_npm", process.argv.slice(2), { stdio: "inherit" }).status ?? 1);
EOF
    cat >"$fix/npm-noisy/npm" <<EOF
#!/usr/bin/env bash
[ "\$1" = ci ] || exec "$real_npm" "\$@"
mkdir -p node_modules/partial
for i in \$(seq 1 80); do
    echo "line \$i sk_test_$sentinel https://u:hunter2@registry.example.invalid/x Bearer $sentinel $sentinel \$(printf 'x%.0s' {1..300})"
done
exit 3
EOF
    cat >"$fix/npm-hang/npm" <<EOF
#!/usr/bin/env bash
[ "\$1" = ci ] || exec "$real_npm" "\$@"
mkdir -p node_modules/partial
sleep 300 &
echo \$! >"$fix/hang-pid"
wait
EOF
    cat >"$fix/root-stubs/runuser" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$fix/runuser-calls"
while [ "\$1" != -- ]; do shift; done
shift
exec "\$@"
EOF
    cat >"$fix/root-stubs/getent" <<EOF
#!/usr/bin/env bash
[ -z "\${GETENT_STATUS:-}" ] || exit "\$GETENT_STATUS"
echo "fixture-owner:x:\$2:\$2::$fix/owner-home:/bin/sh"
EOF
    for tool in chown chmod; do
        printf '#!/usr/bin/env bash\necho "%s $*" >>"%s"\n' "$tool" "$fix/owner-calls" >"$fix/root-stubs/$tool"
    done
    chmod +x "$npmrec/npm" "$fix/npm-noisy/npm" "$fix/npm-hang/npm" "$fix/root-stubs"/*
    allowed_env=" PATH HOME USER TMPDIR LANG LC_ALL npm_config_cache NODE_EXTRA_CA_CERTS SSL_CERT_FILE HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy npm_config_ignore_scripts "

    npm_call_count() { { grep -s '^{"argv":\["ci"' "$npm_calls" || true; } | wc -l; }
    expect_scrubbed_ci() {
        node -e '
            const [file, allowed, sentinel] = process.argv.slice(1);
            const calls = require("fs").readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))
                .filter((call) => call.argv[0] === "ci");
            if (calls.length !== 1) { console.log(`${calls.length} ci calls`); process.exit(1); }
            const [{ argv, env }] = calls;
            const problems = [];
            if (argv.join(" ") !== "ci --no-audit --no-fund --ignore-scripts") problems.push(`argv ${argv.join(" ")}`);
            for (const [name, value] of Object.entries(env)) {
                if (!allowed.includes(` ${name} `)) problems.push(`env ${name}`);
                if (value.includes(sentinel)) problems.push(`value of ${name}`);
            }
            if (env.npm_config_ignore_scripts !== "true") problems.push("npm_config_ignore_scripts");
            if (problems.length) { console.log(problems.join(", ")); process.exit(1); }
        ' "$npm_calls" "$allowed_env" "$sentinel" || fail "$1 ran npm unscrubbed"
    }
    tree1_snapshot() { find "$tree1/node_modules" -printf '%P %y %m %s %T@ %i %l\n' | sort | sha256sum; }
    tree1_before="$(tree1_snapshot)"
    prepare() { run_lane "${PREPARE_PATH:-$npmrec:$PATH}" "$tree2/scripts/qa/prepare-worktree.sh" "$@"; }
    expect_prepare_failure() {
        local reason="$1" expected="$2" out status=0
        shift 2
        out="$(prepare "$@")" || status=$?
        [ "$status" -ne 0 ] || fail "prepare-worktree.sh exited 0 with $reason"
        [ "$(head -n 1 <<<"$out")" = "FAILED worktree-prepare: $expected" ] || fail "prepare-worktree.sh with $reason printed: $out"
        [ "$(wc -l <<<"$out")" -le 21 ] || fail "prepare-worktree.sh with $reason printed more than 21 lines"
        [ "$(awk '{ if (length($0) > max) max = length($0) } END { print max + 0 }' <<<"$out")" -le 260 ] ||
            fail "prepare-worktree.sh with $reason printed a line over 260 chars"
        grep -Eq "$sentinel|hunter2|sk_test_" <<<"$out" && fail "prepare-worktree.sh with $reason printed a secret: $out"
        [ "$(tree1_snapshot)" = "$tree1_before" ] || fail "prepare-worktree.sh with $reason changed tree1's node_modules"
        PREPARE_OUT="$out"
    }
    restore_tree2() { rm -f "$tree2/package.json" "$tree2/package-lock.json"; git -C "$tree2" checkout -q -- .; }
    npm_lane() {
        local tree="$1" script="$2"
        shift 2
        (cd "$tree" && env -i PATH="${NPM_PATH:-$npmrec:$lane_path}" HOME="$fix" FIXTURE_CALLS="$FIXTURE_CALLS" FAKE_NPX_CALLS="$FAKE_NPX_CALLS" \
            CLEFFY_QA_LANE_DIR="$lane" CLEFFY_QA_APP_PORT="$port" npm_config_update_notifier=false "${lane_settings[@]}" "$@" \
            npm run "$script" 2>&1)
    }
    expect_nothing_started() {
        [ ! -e "$lane/start.json" ] || fail "$1 wrote start.json"
        [ ! -e "$FIXTURE_CALLS" ] || fail "$1 started: $(tr '\n' ' ' <"$FIXTURE_CALLS")"
        [ -z "$(find "$lane" -name '*.pid' 2>/dev/null)" ] || fail "$1 wrote a pid file"
        [ ! -e "$FAKE_NPX_CALLS" ] || fail "$1 called npx"
    }
    expect_entry_failure() {
        local reason="$1" expected="$2" out status=0
        shift 2
        rm -rf "$lane" "$FIXTURE_CALLS" "$FAKE_NPX_CALLS"
        out="$(npm_lane "$tree2" qa:boot "$@")" || status=$?
        [ "$status" -ne 0 ] || fail "npm run qa:boot exited 0 with $reason"
        grep -Fxq "FAILED worktree-prepare: $expected" <<<"$out" || fail "npm run qa:boot with $reason printed: $out"
        [ "$(wc -l <<<"$out")" -le 35 ] || fail "npm run qa:boot with $reason printed more than 35 lines: $out"
        [ "$(awk '{ if (length($0) > max) max = length($0) } END { print max + 0 }' <<<"$out")" -le 260 ] ||
            fail "npm run qa:boot with $reason printed a line over 260 chars"
        grep -Eq "$sentinel|hunter2|sk_test_" <<<"$out" && fail "npm run qa:boot with $reason printed a secret: $out"
        expect_nothing_started "npm run qa:boot with $reason"
        [ "$(tree1_snapshot)" = "$tree1_before" ] || fail "npm run qa:boot with $reason changed tree1's node_modules"
        ENTRY_OUT="$out"
    }

    rm "$tree2/package-lock.json"
    expect_prepare_failure "no package-lock.json" "package-lock.json is missing"
    restore_tree2
    cp "$tree2/package.json" "$fix/outside-package.json"
    rm "$tree2/package.json"
    ln -s "$fix/outside-package.json" "$tree2/package.json"
    expect_prepare_failure "package.json linked outside the tree" "package.json resolves outside the worktree"
    restore_tree2
    sed -i 's/vite-0.0.2-fixture.tgz/vite-0.0.1-fixture.tgz/' "$tree2/package.json"
    expect_prepare_failure "an inconsistent lockfile" "npm ci failed (exit 1)"
    [ ! -e "$tree2/node_modules" ] || fail "prepare-worktree.sh left node_modules after an inconsistent lockfile"
    restore_tree2
    expect_prepare_failure "a noisy failed install" "npm ci failed (exit 3)" PATH="$fix/npm-noisy:$PATH"
    [ "$(wc -l <<<"$PREPARE_OUT")" -eq 21 ] || fail "prepare-worktree.sh did not print the last 20 log lines: $PREPARE_OUT"
    grep -Fq 'https://[redacted]@registry.example.invalid/x Bearer [redacted] [redacted]' <<<"$PREPARE_OUT" ||
        fail "prepare-worktree.sh did not redact the failed install log: $PREPARE_OUT"
    [ ! -e "$tree2/node_modules" ] || fail "prepare-worktree.sh left a partial node_modules after a failed install"
    ln -s "$tree1/node_modules" "$tree2/node_modules"
    expect_prepare_failure "node_modules linked to tree1" "node_modules is a symlink; refusing to use or replace it"
    [ "$(readlink "$tree2/node_modules")" = "$tree1/node_modules" ] || fail "prepare-worktree.sh changed the node_modules link"
    rm "$tree2/node_modules"
    mkdir -p "$tree2/node_modules/.bin" "$tree2/node_modules/vite"
    ln -s "$tree1/node_modules/.bin/vite" "$tree2/node_modules/.bin/vite"
    ln -s "$tree1/node_modules/vite/dist" "$tree2/node_modules/vite/dist"
    expect_prepare_failure "vite linked to tree1" "existing node_modules has no worktree-local vite; refusing to replace it"
    [ "$(readlink "$tree2/node_modules/.bin/vite")" = "$tree1/node_modules/.bin/vite" ] &&
        [ "$(readlink "$tree2/node_modules/vite/dist")" = "$tree1/node_modules/vite/dist" ] || fail "prepare-worktree.sh changed the foreign vite links"
    rm -rf "$tree2/node_modules"
    mkdir "$tree2/node_modules"
    echo developer >"$tree2/node_modules/dev-marker.txt"
    expect_prepare_failure "a developer node_modules without vite" "existing node_modules has no worktree-local vite; refusing to replace it"
    [ "$(cat "$tree2/node_modules/dev-marker.txt")" = developer ] || fail "prepare-worktree.sh changed a developer node_modules"
    rm -rf "$tree2/node_modules"
    expect_prepare_failure "a non-numeric timeout" "CLEFFY_QA_PREPARE_TIMEOUT must be a whole number of seconds from 1 to 99999" CLEFFY_QA_PREPARE_TIMEOUT=abc
    [ "$(npm_call_count)" -eq 1 ] || fail "prepare-worktree.sh ran npm in a refusal case: $(npm_call_count) calls"
    echo "OK prepare-worktree failure controls"

    rm "$tree2/package-lock.json"
    expect_entry_failure "no package-lock.json" "package-lock.json is missing"
    restore_tree2
    sed -i 's/vite-0.0.2-fixture.tgz/vite-0.0.1-fixture.tgz/' "$tree2/package.json"
    expect_entry_failure "an inconsistent lockfile" "npm ci failed (exit 1)"
    [ ! -e "$tree2/node_modules" ] || fail "npm run qa:boot left node_modules after an inconsistent lockfile"
    restore_tree2
    NPM_PATH="$fix/npm-noisy:$npmrec:$lane_path" expect_entry_failure "a noisy failed install" "npm ci failed (exit 3)"
    grep -Fq 'https://[redacted]@registry.example.invalid/x Bearer [redacted] [redacted]' <<<"$ENTRY_OUT" ||
        fail "npm run qa:boot did not redact the failed install log: $ENTRY_OUT"
    [ ! -e "$tree2/node_modules" ] || fail "npm run qa:boot left a partial node_modules after a failed install"
    ln -s "$tree1/node_modules" "$tree2/node_modules"
    expect_entry_failure "node_modules linked to tree1" "node_modules is a symlink; refusing to use or replace it"
    [ "$(readlink "$tree2/node_modules")" = "$tree1/node_modules" ] || fail "npm run qa:boot changed the node_modules link"
    rm "$tree2/node_modules"
    mkdir -p "$tree2/node_modules/.bin" "$tree2/node_modules/vite"
    ln -s "$tree1/node_modules/.bin/vite" "$tree2/node_modules/.bin/vite"
    ln -s "$tree1/node_modules/vite/dist" "$tree2/node_modules/vite/dist"
    expect_entry_failure "vite linked to tree1" "existing node_modules has no worktree-local vite; refusing to replace it"
    [ "$(readlink "$tree2/node_modules/.bin/vite")" = "$tree1/node_modules/.bin/vite" ] &&
        [ "$(readlink "$tree2/node_modules/vite/dist")" = "$tree1/node_modules/vite/dist" ] || fail "npm run qa:boot changed the foreign vite links"
    rm -rf "$tree2/node_modules"
    mkdir "$tree2/node_modules"
    echo developer >"$tree2/node_modules/dev-marker.txt"
    expect_entry_failure "a developer node_modules without vite" "existing node_modules has no worktree-local vite; refusing to replace it"
    [ "$(cat "$tree2/node_modules/dev-marker.txt")" = developer ] || fail "npm run qa:boot changed a developer node_modules"
    rm -rf "$tree2/node_modules"
    [ "$(npm_call_count)" -eq 2 ] || fail "npm run qa:boot ran npm ci in a refusal case: $(npm_call_count) calls"
    echo "OK qa:boot stops before services on failed preparation"

    SECONDS=0
    expect_prepare_failure "a hung install" "npm ci timed out after 1s" PATH="$fix/npm-hang:$PATH" CLEFFY_QA_PREPARE_TIMEOUT=1
    [ "$SECONDS" -lt 10 ] || fail "prepare-worktree.sh took ${SECONDS}s to time out"
    hang_pid="$(cat "$fix/hang-pid")"
    echo "$hang_pid" >>"$tmp/children"
    for _ in $(seq 1 20); do kill -0 "$hang_pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$hang_pid" 2>/dev/null && fail "prepare-worktree.sh left the hung install's grandchild running"
    [ ! -e "$tree2/node_modules" ] || fail "prepare-worktree.sh left node_modules after a timeout"

    for target in group script; do
        rm -f "$fix/hang-pid"
        setsid env -i PATH="$fix/npm-hang:$PATH" HOME="$fix" CLEFFY_QA_LANE_DIR="$lane" "${lane_settings[@]}" \
            "$BASH" "$tree2/scripts/qa/prepare-worktree.sh" >"$fix/signal-out" 2>&1 &
        prepare_pid=$!
        await_lines "$fix/hang-pid" 1 || fail "hung install never started before SIGTERM to the $target"
        hang_pid="$(cat "$fix/hang-pid")"
        echo "$hang_pid" >>"$tmp/children"
        [ -d "$tree2/node_modules/partial" ] || fail "hung install did not create a partial node_modules"
        if [ "$target" = group ]; then kill -TERM -- "-$prepare_pid"; else kill -TERM "$prepare_pid"; fi
        status=0
        wait "$prepare_pid" || status=$?
        [ "$status" -eq 143 ] || fail "prepare-worktree.sh exited $status after SIGTERM to the $target: $(cat "$fix/signal-out")"
        [ "$(head -n 1 "$fix/signal-out")" = "FAILED worktree-prepare: npm ci was interrupted" ] ||
            fail "prepare-worktree.sh after SIGTERM to the $target printed: $(cat "$fix/signal-out")"
        for _ in $(seq 1 20); do kill -0 "$hang_pid" 2>/dev/null || break; sleep 0.1; done
        kill -0 "$hang_pid" 2>/dev/null && fail "prepare-worktree.sh left the install running after SIGTERM to the $target"
        [ ! -e "$tree2/node_modules" ] || fail "prepare-worktree.sh left a partial node_modules after SIGTERM to the $target"
    done

    sleep 300 &
    unrelated_pid=$!
    echo "$unrelated_pid" >>"$tmp/children"
    mkdir -p "$fix/npm-orphan" "$fix/npm-f2" "$fix/npm-f3"
    cat >"$fix/npm-orphan/npm" <<EOF
#!/usr/bin/env bash
trap '' TERM
mkdir -p node_modules/partial
setsid -f sh -c 'echo \$\$ >"$fix/orphan-pid"; sleep 1.15; mkdir -p node_modules; touch node_modules/late "$fix/orphan-late"; exec sleep 3'
exec sleep 5
EOF
    chmod +x "$fix/npm-orphan/npm"
    for mode in term-kill immediate-kill; do
        rm -f "$fix/orphan-pid" "$fix/orphan-late" "$fix/chain-started"
        rm -rf "$tree2/node_modules"
        setsid env -i PATH="$fix/npm-orphan:$PATH" HOME="$fix" CLEFFY_QA_LANE_DIR="$lane" "${lane_settings[@]}" \
            "$BASH" -c '"$1" "$2" && touch "$3"' _ "$BASH" "$tree2/scripts/qa/prepare-worktree.sh" "$fix/chain-started" >"$fix/orphan-out" 2>&1 &
        outer_pid=$!
        await_lines "$fix/orphan-pid" 1 || fail "orphan worker never started in $mode"
        orphan_pid="$(cat "$fix/orphan-pid")"
        echo "$orphan_pid" >>"$tmp/listener-pids"
        sleep 0.25
        if [ "$mode" = term-kill ]; then
            kill -TERM -- "-$outer_pid" 2>/dev/null || true
            sleep 0.8
            kill -KILL -- "-$outer_pid" 2>/dev/null || true
        else
            kill -KILL -- "-$outer_pid" 2>/dev/null || true
        fi
        wait "$outer_pid" 2>/dev/null || true
        sleep 1.4
        kill -0 "$unrelated_pid" 2>/dev/null || fail "prepare-worktree.sh killed an unrelated process in $mode"
        [ ! -e "$fix/chain-started" ] || fail "chained startup ran after interrupted prepare-worktree.sh in $mode"
        kill -0 "$orphan_pid" 2>/dev/null && fail "escaped setsid -f worker ($orphan_pid) survived $mode"
        [ ! -e "$fix/orphan-late" ] && [ ! -e "$tree2/node_modules" ] ||
            fail "escaped setsid -f worker recreated files after cleanup in $mode"
    done
    kill "$unrelated_pid" 2>/dev/null || true

    for partial_mode in empty partial; do
        rm -f "$fix/f2-count" "$fix/f2-marker"
        rm -rf "$tree2/node_modules"
        cat >"$fix/npm-f2/npm" <<EOF
#!/usr/bin/env bash
c=0
[ -f "$fix/f2-count" ] && c="\$(cat "$fix/f2-count")"
c=\$((c + 1))
echo "\$c" >"$fix/f2-count"
if [ "\$c" -eq 1 ]; then
    [ "$partial_mode" = partial ] && mkdir -p node_modules/partial
    echo started >"$fix/f2-marker"
    sleep 2
    exit 42
fi
mkdir -p node_modules/.bin node_modules/vite/dist/node
printf '#!/bin/sh\nexit 0\n' >node_modules/.bin/vite
chmod +x node_modules/.bin/vite
printf 'export {};\n' >node_modules/vite/dist/node/index.js
exit 0
EOF
        chmod +x "$fix/npm-f2/npm"
        env -i PATH="$fix/npm-f2:$PATH" HOME="$fix" CLEFFY_QA_LANE_DIR="$lane" "${lane_settings[@]}" \
            "$BASH" "$tree2/scripts/qa/prepare-worktree.sh" >"$fix/f2-out1" 2>&1 &
        first_prepare_pid=$!
        await_lines "$fix/f2-marker" 1 || fail "f-2 first attempt never started ($partial_mode)"
        kill -KILL "$first_prepare_pid" 2>/dev/null || true
        wait "$first_prepare_pid" 2>/dev/null || true
        status=0
        out="$(PREPARE_PATH="$fix/npm-f2:$PATH" prepare)" || status=$?
        [ "$status" -eq 0 ] || fail "f-2 retry failed ($partial_mode, status=$status): $out"
        [ -x "$tree2/node_modules/.bin/vite" ] && [ -r "$tree2/node_modules/vite/dist/node/index.js" ] ||
            fail "f-2 retry did not leave worktree-local vite ($partial_mode)"
        sleep 2.5
        [ -x "$tree2/node_modules/.bin/vite" ] && [ -r "$tree2/node_modules/vite/dist/node/index.js" ] ||
            fail "f-2 stale first attempt deleted the retry's node_modules ($partial_mode)"
        rm -rf "$tree2/node_modules"
    done

    cat >"$fix/npm-f3/npm" <<EOF
#!/usr/bin/env bash
trap '' TERM
mkdir -p node_modules/partial
echo \$\$ >"$fix/f3-pid"
exec sleep 5
EOF
    chmod +x "$fix/npm-f3/npm"
    cat >"$fix/f3-preload.cjs" <<'EOF'
const fs = require("fs");
const logPath = process.env.CLEFFY_F3_KILL_LOG;
const orig = process.kill;
process.kill = function (pid, sig) {
    if (logPath && pid < -1 && (sig === "SIGTERM" || sig === "SIGKILL")) {
        const before = process.hrtime.bigint();
        try {
            return orig.call(this, pid, sig);
        } finally {
            const after = process.hrtime.bigint();
            fs.appendFileSync(logPath, `${sig} ${before} ${after}\n`);
        }
    }
    return orig.call(this, pid, sig);
};
EOF
    for run in 1 2 3 4 5; do
        rm -f "$fix/f3-pid" "$fix/f3-kill.log"
        rm -rf "$tree2/node_modules"
        setsid env -i PATH="$fix/npm-f3:$PATH" HOME="$fix" CLEFFY_QA_LANE_DIR="$lane" \
            NODE_OPTIONS="--require=$fix/f3-preload.cjs" CLEFFY_F3_KILL_LOG="$fix/f3-kill.log" \
            "${lane_settings[@]}" "$BASH" "$tree2/scripts/qa/prepare-worktree.sh" >"$fix/f3-out" 2>&1 &
        f3_pid=$!
        await_lines "$fix/f3-pid" 1 || fail "f-3 worker never started on run $run"
        sleep 0.1
        kill -TERM -- "-$f3_pid" 2>/dev/null || true
        status=0
        wait "$f3_pid" || status=$?
        [ "$status" -eq 143 ] || fail "f-3 run $run exited $status: $(cat "$fix/f3-out")"
        node -e '
            const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean);
            const term = lines.find((l) => l.startsWith("SIGTERM "));
            const kill = lines.find((l) => l.startsWith("SIGKILL "));
            if (!term || !kill) { console.error("missing signal", lines); process.exit(1); }
            const termAfter = BigInt(term.split(" ")[2]);
            const killBefore = BigInt(kill.split(" ")[1]);
            const ms = Number(killBefore - termAfter) / 1e6;
            if (!(ms > 0 && ms <= 200)) { console.error(`escalation took ${ms.toFixed(2)}ms (> 200ms)`); process.exit(1); }
        ' "$fix/f3-kill.log" || fail "f-3 escalation bound failed on run $run"
        [ ! -e "$tree2/node_modules" ] || fail "f-3 run $run left partial node_modules"
    done
    echo "OK prepare-worktree bounded supervision, orphan cleanup, serialization and 200ms escalation"

    rm -f "$npm_calls"
    status=0
    out="$(prepare npm_config_script_shell=/bin/false npm_config_ignore_scripts=false)" || status=$?
    [ "$status" -eq 0 ] || fail "prepare-worktree.sh failed in cold tree2: $out"
    bash -c 'source "$1"; check_worktree_deps' _ "$tree2/scripts/qa/boot-lane.sh" || fail "tree2 has no worktree-local vite after prepare-worktree.sh"
    [ ! -L "$tree2/node_modules" ] && [ ! -L "$tree2/node_modules/vite" ] || fail "prepare-worktree.sh installed vite as a link"
    [ "$(node -p 'require(process.argv[1]).version' "$tree2/node_modules/vite/package.json")" = 0.0.2-fixture ] || fail "tree2 got the wrong vite"
    [ "$(git -C "$tree2" rev-parse HEAD)" = "$tree2_head" ] && [ -z "$(git -C "$tree2" status --porcelain)" ] ||
        fail "prepare-worktree.sh changed tree2's checkout"
    [ "$(tree1_snapshot)" = "$tree1_before" ] || fail "prepare-worktree.sh changed tree1's node_modules"
    [ ! -e "$fix/canary-0.0.2-fixture" ] && [ ! -e "$fix/canary-root-tree2" ] || fail "prepare-worktree.sh ran lifecycle scripts"
    [ "$(npm_call_count)" -eq 1 ] || fail "prepare-worktree.sh ran npm $(npm_call_count) times"
    expect_scrubbed_ci "prepare-worktree.sh"
    echo "OK prepare-worktree scrubbed ignore-scripts install"

    chmod -R a-w "$tree2"
    inode="$(stat -c %i "$tree2/node_modules/vite/package.json")"
    status=0
    out="$(prepare)" || status=$?
    [ "$status" -eq 0 ] && [ -z "$out" ] || fail "prepare-worktree.sh failed on prepared read-only tree2: $out"
    [ "$(npm_call_count)" -eq 1 ] || fail "prepare-worktree.sh reinstalled in a prepared tree"
    [ "$(stat -c %i "$tree2/node_modules/vite/package.json")" = "$inode" ] || fail "prepare-worktree.sh replaced tree2's vite"
    echo "OK prepare-worktree installs worktree-local vite and reuses read-only"

    as_root() {
        local tree="$1" setup="$2"
        (
            export PATH="$fix/root-stubs:$npmrec:$PATH" HOME="$fix"
            source "$tree/scripts/qa/prepare-worktree.sh"
            id() { if [ "$1" = -u ]; then echo 0; else command id "$@"; fi; }
            eval "$setup"
            main
        ) 2>&1
    }
    owner_stat() { stat -c '%u %g %a' "$1" "$1/.git"; }
    tree3="$fix/tree3" tree4="$fix/tree4"
    stat_before="$(owner_stat "$tree3")"
    mkdir -p "$fix/owner-cache" "$fix/owner-tmp" "$fix/root-cache" "$fix/root-tmp"
    chmod 555 "$fix/root-cache" "$fix/root-tmp"
    owner_install() { grep -E "^-u fixture-owner -- env -i " "$fix/runuser-calls"; }
    status=0
    out="$(as_root "$tree3" "umask 077; export npm_config_cache=$fix/owner-cache TMPDIR=$fix/owner-tmp")" || status=$?
    [ "$status" -eq 0 ] || fail "prepare-worktree.sh as root failed for a non-root owner: $out"
    grep -Eq "^-u fixture-owner -- env -i .*HOME=$fix/owner-home USER=fixture-owner TMPDIR=$fix/owner-tmp .*npm_config_cache=$fix/owner-cache .*npm_config_ignore_scripts=true npm ci --no-audit --no-fund --ignore-scripts$" "$fix/runuser-calls" ||
        fail "prepare-worktree.sh as root did not drop to the worktree owner: $(cat "$fix/runuser-calls" 2>/dev/null)"
    [ "$(node -p 'require(process.argv[1]).version' "$tree3/node_modules/vite/package.json")" = 0.0.2-fixture ] || fail "owner-drop install has the wrong vite"
    [ "$(owner_stat "$tree3")" = "$stat_before" ] || fail "prepare-worktree.sh as root changed tree3 ownership or mode"
    unreadable="$(find "$tree3/node_modules" ! -perm -o+r -printf '%P %m\n')"
    [ -z "$unreadable" ] || fail "owner-drop install under umask 077 is not world-readable: $unreadable"
    rm -rf "$tree3/node_modules" "$fix/runuser-calls"
    status=0
    out="$(as_root "$tree3" "export npm_config_cache=$fix/root-cache TMPDIR=$fix/root-tmp; mktemp() { command mktemp $fix/prepare-log.XXXXXX; }")" || status=$?
    [ "$status" -eq 0 ] || fail "prepare-worktree.sh as root failed with a cache and TMPDIR the owner cannot write: $out"
    owner_install | grep -Eq "npm_config_cache=|TMPDIR=" &&
        fail "prepare-worktree.sh forwarded a cache or TMPDIR the owner cannot write: $(owner_install)"
    rm -f "$fix/runuser-calls"
    status=0
    out="$(as_root "$tree4" 'worktree_owner_uid() { echo 0; }; umask 077')" || status=$?
    [ "$status" -eq 0 ] || fail "prepare-worktree.sh as root failed in a root-owned tree: $out"
    [ ! -e "$fix/runuser-calls" ] || fail "prepare-worktree.sh dropped privileges in a root-owned tree"
    [ $((0$(stat -c %a "$tree4/node_modules/vite/package.json") & 4)) -ne 0 ] || fail "root-owned install is not world-readable"
    rm -rf "$tree4/node_modules"
    expect_root_failure="FAILED worktree-prepare: cannot drop to worktree owner uid $(id -u)"
    status=0
    out="$(as_root "$tree4" 'export GETENT_STATUS=2')" || status=$?
    [ "$status" -ne 0 ] && [ "$out" = "$expect_root_failure" ] || fail "prepare-worktree.sh as root with no owner user printed: $out"
    [ ! -e "$tree4/node_modules" ] || fail "prepare-worktree.sh left node_modules when it could not drop privileges"
    [ ! -e "$fix/owner-calls" ] || fail "prepare-worktree.sh called chown or chmod: $(cat "$fix/owner-calls")"
    echo "OK prepare-worktree scrubbed ignore-scripts install, timeout and owner drop"

    toolbin="$fix/toolbin-$sentinel"
    make_toolbin() {
        local tool
        rm -rf "${toolbin:?}"
        mkdir -p "$toolbin"
        for tool in bash env dirname locale awk grep id node curl; do ln -s "$(type -P "$tool")" "$toolbin/$tool"; done
        for tool in supabase deno stripe; do ln -s "$stubs/$tool" "$toolbin/$tool"; done
        for tool in "$@"; do rm "${toolbin:?}/$tool"; done
    }
    expect_tools_failure() {
        local missing="$1" out status=0
        shift
        SECONDS=0
        out="$(BOOT_PATH="$toolbin" boot "$@")" || status=$?
        [ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 without $missing"
        [ "$out" = "FAILED lane-tools: $(id -un) cannot run $missing from PATH; install them as described in docs/qa-lane.md#lane-tools" ] ||
            fail "boot-lane.sh without $missing did not report only lane-tools: $out"
        [ ! -e "$lane/start.json" ] || fail "boot-lane.sh wrote start.json without $missing"
        [ ! -e "$FIXTURE_CALLS" ] || fail "boot-lane.sh without $missing started: $(tr '\n' ' ' <"$FIXTURE_CALLS")"
        [ -z "$(find "$lane" -name '*.pid' 2>/dev/null)" ] || fail "boot-lane.sh without $missing wrote a pid file"
        [ "$SECONDS" -lt 5 ] || fail "boot-lane.sh took ${SECONDS}s to report $missing missing"
    }
    for tool in "${REQUIRED_LANE_TOOLS[@]}"; do
        make_toolbin "$tool"
        expect_tools_failure "$tool"
    done
    make_toolbin "${REQUIRED_LANE_TOOLS[@]}"
    expect_tools_failure "${REQUIRED_LANE_TOOLS[*]}"
    make_toolbin stripe
    cp "$stubs/stripe" "$toolbin/stripe"
    chmod 644 "$toolbin/stripe"
    expect_tools_failure stripe
    echo "OK lane-tools matrix"

    make_toolbin stripe
    for tool in npm sh; do ln -s "$(type -P "$tool")" "$toolbin/$tool"; done
    rm -rf "$lane" "$FIXTURE_CALLS" "$FAKE_NPX_CALLS"
    status=0
    out="$(NPM_PATH="$toolbin" npm_lane "$tree2" qa:boot)" || status=$?
    [ "$status" -ne 0 ] || fail "npm run qa:boot exited 0 without stripe"
    grep -Fxq "FAILED lane-tools: $(id -un) cannot run stripe from PATH; install them as described in docs/qa-lane.md#lane-tools" <<<"$out" ||
        fail "npm run qa:boot without stripe did not report lane-tools: $out"
    grep -q '^FAILED worktree-prepare' <<<"$out" && fail "npm run qa:boot without stripe failed preparation: $out"
    expect_nothing_started "npm run qa:boot without stripe"
    echo "OK qa:boot keeps the lane-tools check"

    make_toolbin deno
    status=0
    out="$(BOOT_PATH="$toolbin" boot STRIPE_SECRET_KEY_TEST="sk_live_$sentinel")" || status=$?
    [ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 with a live Stripe key"
    [ "$out" = "FAILED stripe-key: STRIPE_SECRET_KEY_TEST does not start with sk_test_" ] ||
        fail "boot-lane.sh with a live Stripe key and no deno printed: $out"
    status=0
    out="$(BOOT_PATH="$toolbin" boot ANTHROPIC_API_KEY="$sentinel"$'\n'"$sentinel")" || status=$?
    [ "$status" -ne 0 ] || fail "boot-lane.sh exited 0 with a line break in ANTHROPIC_API_KEY"
    [ "$out" = "FAILED settings: ANTHROPIC_API_KEY contains a line break" ] ||
        fail "boot-lane.sh with a line break in ANTHROPIC_API_KEY printed: $out"
    rm -rf "${toolbin:?}"

    expect_doctor_ok() {
        local out status=0 check
        out="$(npm_lane "$1" qa:doctor)" || status=$?
        [ "$status" -eq 0 ] || fail "npm run qa:doctor failed $2: $out"
        while read -r check; do
            grep -qx "OK $check" <<<"$out" || fail "npm run qa:doctor $2 has no OK $check: $out"
        done < <(printf '%s\n' app api function "stripe listener" "webhook secret" "functions env" "stripe key"; sed 's/^/setting /' "$HERE/required-settings.txt")
        grep -Fq "$sentinel" <<<"$out" && fail "npm run qa:doctor $2 printed a setting value: $out"
        return 0
    }
    expect_clean_checkout() {
        [ "$(git -C "$1" rev-parse HEAD)" = "$tree2_head" ] && [ -z "$(git -C "$1" status --porcelain)" ] ||
            fail "$2 changed $1's checkout: $(git -C "$1" status --porcelain)"
    }
    record_listeners() { for pidfile in "$lane"/*.pid; do [ -s "$pidfile" ] && cat "$pidfile" >>"$tmp/listener-pids"; done; }

    cold="$fix/cold"
    git -C "$tree1" worktree add -q --detach "$cold" "$tree2_head"
    [ ! -e "$cold/node_modules" ] || fail "the cold worktree already has node_modules"
    rm -rf "$lane" "$FIXTURE_CALLS" "$FAKE_NPX_CALLS" "$npm_calls"
    cold_owner="$(owner_stat "$cold")"
    status=0
    out="$(npm_lane "$cold" qa:boot)" || status=$?
    record_listeners
    [ "$status" -eq 0 ] || fail "npm run qa:boot failed in the cold worktree: $out $(cat "$lane"/logs/vite-server.log 2>/dev/null)"
    grep -qx "READY http://127.0.0.1:$port $api" <<<"$out" || fail "npm run qa:boot in the cold worktree did not print READY: $out"
    grep -Fq "$sentinel" <<<"$out" && fail "npm run qa:boot printed a setting value: $out"
    page="$(curl -s "http://127.0.0.1:$port/")"
    grep -qx 'app=tree2' <<<"$page" || fail "cold lane served another tree's index.html: $page"
    grep -qx 'vite=0.0.2-fixture config=tree2-config loader=runner configLoader=native' <<<"$page" || fail "cold lane ran the wrong Vite or config: $page"
    [ "$(cat "$lane/vite-cache/fixture.cache")" = 0.0.2-fixture ] || fail "cold lane's Vite cache is not in the lane"
    grep -qx 'vite 0.0.2-fixture' "$FIXTURE_CALLS" || fail "cold lane never ran its own Vite"
    grep -q 'vite 0.0.1-fixture' "$FIXTURE_CALLS" && fail "cold lane ran tree1's Vite"
    [ ! -e "$FAKE_NPX_CALLS" ] || fail "cold lane called npx: $(cat "$FAKE_NPX_CALLS")"
    [ ! -L "$cold/node_modules" ] && [ ! -L "$cold/node_modules/vite" ] || fail "npm run qa:boot installed vite as a link"
    expect_doctor_ok "$cold" "after the first qa:boot"
    expect_clean_checkout "$cold" "npm run qa:boot"
    [ "$(npm_call_count)" -eq 1 ] || fail "npm run qa:boot ran npm ci $(npm_call_count) times"
    [ "$(tree1_snapshot)" = "$tree1_before" ] || fail "npm run qa:boot changed tree1's node_modules"
    echo "OK qa:boot boots a cold detached worktree to doctor"

    expect_scrubbed_ci "npm run qa:boot"
    [ ! -e "$fix/canary-0.0.2-fixture" ] && [ ! -e "$fix/canary-root-tree2" ] || fail "npm run qa:boot ran lifecycle scripts"
    [ "$(owner_stat "$cold")" = "$cold_owner" ] || fail "npm run qa:boot changed the cold worktree's ownership or mode"
    foreign="$(find "$cold" ! -user "$(id -u)" -printf '%P\n')"
    [ -z "$foreign" ] || fail "npm run qa:boot left files the worktree owner does not own: $foreign"
    vite_uid="$(ps -o uid= -p "$(cat "$lane/vite.pid")" | tr -d '[:space:]')"
    [ "$vite_uid" != 0 ] && [ "$vite_uid" = "$(id -u)" ] || fail "the cold lane's Vite runs as uid $vite_uid"
    echo "OK qa:boot keeps git ownership, ignore-scripts and a non-root app"

    chmod -R a-w "$cold"
    inode="$(stat -c %i "$cold/node_modules/vite/package.json")"
    vite_pid="$(cat "$lane/vite.pid")"
    calls_before="$(wc -l <"$FIXTURE_CALLS")"
    status=0
    out="$(npm_lane "$cold" qa:boot)" || status=$?
    [ "$status" -eq 0 ] || fail "second npm run qa:boot failed: $out"
    grep -qx "READY http://127.0.0.1:$port $api" <<<"$out" || fail "second npm run qa:boot did not print READY: $out"
    grep -q '^\[boot-lane\]' <<<"$out" && fail "second npm run qa:boot did not take the fast path: $out"
    [ "$(wc -l <"$FIXTURE_CALLS")" -eq "$calls_before" ] || fail "second npm run qa:boot started services: $(tr '\n' ' ' <"$FIXTURE_CALLS")"
    [ "$(cat "$lane/vite.pid")" = "$vite_pid" ] || fail "second npm run qa:boot replaced Vite"
    [ "$(npm_call_count)" -eq 1 ] || fail "second npm run qa:boot reinstalled"
    [ "$(stat -c %i "$cold/node_modules/vite/package.json")" = "$inode" ] || fail "second npm run qa:boot replaced the cold worktree's vite"
    expect_doctor_ok "$cold" "after the second qa:boot"
    expect_clean_checkout "$cold" "the second npm run qa:boot"
    echo "OK qa:boot reuses a healthy lane without reinstalling"

    status=0
    out="$(npm_lane "$cold" qa:recover)" || status=$?
    record_listeners
    [ "$status" -eq 0 ] || fail "npm run qa:recover failed: $out"
    grep -qx "READY http://127.0.0.1:$port $api" <<<"$out" || fail "npm run qa:recover did not print READY: $out"
    grep -Fq "$sentinel" <<<"$out" && fail "npm run qa:recover printed a setting value: $out"
    restarted="$(tail -n +"$((calls_before + 1))" "$FIXTURE_CALLS")"
    grep -qx supabase <<<"$restarted" || fail "npm run qa:recover did not restart supabase: $restarted"
    grep -qx 'vite 0.0.2-fixture' <<<"$restarted" || fail "npm run qa:recover did not restart the cold worktree's Vite: $restarted"
    [ "$(cat "$lane/vite.pid")" != "$vite_pid" ] || fail "npm run qa:recover kept the old Vite"
    expect_doctor_ok "$cold" "after qa:recover"
    cmp -s "$cold/scripts/qa/doctor.sh" "$HERE/doctor.sh" || fail "the fixture's doctor.sh differs from scripts/qa/doctor.sh"
    for pidfile in "$lane"/*.pid; do stop_pidfile "$pidfile"; done
    echo "OK prepared lane reuses and recovers to doctor"
    echo "OK redacted lane diagnostics"

    hung="$fix/hung"
    git -C "$tree1" worktree add -q --detach "$hung" "$tree2_head"
    rm -rf "$lane" "$FIXTURE_CALLS" "$FAKE_NPX_CALLS" "$fix/hang-pid"
    SECONDS=0
    status=0
    out="$(NPM_PATH="$fix/npm-hang:$npmrec:$lane_path" npm_lane "$hung" qa:boot CLEFFY_QA_PREPARE_TIMEOUT=1)" || status=$?
    [ "$status" -ne 0 ] || fail "npm run qa:boot exited 0 with a hung install"
    grep -Fxq "FAILED worktree-prepare: npm ci timed out after 1s" <<<"$out" || fail "npm run qa:boot with a hung install printed: $out"
    [ "$SECONDS" -lt 10 ] || fail "npm run qa:boot took ${SECONDS}s to time out"
    hang_pid="$(cat "$fix/hang-pid")"
    echo "$hang_pid" >>"$tmp/children"
    for _ in $(seq 1 20); do kill -0 "$hang_pid" 2>/dev/null || break; sleep 0.1; done
    kill -0 "$hang_pid" 2>/dev/null && fail "npm run qa:boot left the hung install's grandchild running"
    [ ! -e "$hung/node_modules" ] || fail "npm run qa:boot left node_modules after a timeout"
    expect_nothing_started "npm run qa:boot with a hung install"
    status=0
    out="$(npm_lane "$hung" qa:boot)" || status=$?
    record_listeners
    [ "$status" -eq 0 ] || fail "npm run qa:boot did not recover after a timed-out install: $out"
    grep -qx "READY http://127.0.0.1:$port $api" <<<"$out" || fail "npm run qa:boot after a timeout did not print READY: $out"
    expect_doctor_ok "$hung" "after recovering from a timed-out install"
    expect_clean_checkout "$hung" "npm run qa:boot after a timeout"
    for pidfile in "$lane"/*.pid; do stop_pidfile "$pidfile"; done
    echo "OK qa:boot times out a hung install and recovers"
)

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

cat >"$tmp/bin/stripe" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
    listen)
        if [ "${2:-}" = --print-secret ]; then
            [ -n "${FAKE_STRIPE_SECRET_ARGV:-}" ] && printf '%s\n' "$*" >"$FAKE_STRIPE_SECRET_ARGV"
            [ -n "${FAKE_STRIPE_SECRET_ENV:-}" ] && env >"$FAKE_STRIPE_SECRET_ENV"
            printf '%s\n' "${FAKE_STRIPE_PRINT_SECRET:-whsec_fakelistensecret}"
            exit "${FAKE_STRIPE_PRINT_EXIT:-0}"
        fi
        [ -n "${FAKE_STRIPE_LISTEN_ARGV:-}" ] && printf '%s\n' "$*" >"$FAKE_STRIPE_LISTEN_ARGV"
        [ -n "${FAKE_STRIPE_LISTEN_ENV:-}" ] && env >"$FAKE_STRIPE_LISTEN_ENV"
        has_forward=0
        has_snapshot=0
        has_thin=0
        has_events=0
        for arg in "${@:2}"; do
            case "$arg" in
                --forward-to|--forward-to=*) has_forward=1 ;;
                --all-snapshot) has_snapshot=1 ;;
                --all-thin) has_thin=1 ;;
                --events|--events=*|-e) has_events=1 ;;
            esac
        done
        if [ "$has_forward" = 1 ]; then
            if [ "$has_snapshot" = 0 ] && [ "$has_thin" = 0 ] && [ "$has_events" = 0 ]; then
                echo "must specify events to forward using --events, --all-snapshot, or --all-thin" >&2
                exit 1
            fi
            if [ "$has_snapshot" = 1 ] && [ "$has_thin" = 1 ]; then
                echo "cannot forward both snapshot and thin events to the same destination" >&2
                exit 1
            fi
        fi
        echo "Ready! Your webhook signing secret is whsec_fakelistensecret (^C to quit)"
        echo "test mode key sk_test_fixture"
        if [ "${FAKE_STRIPE_LISTEN_EXIT_AFTER_READY:-0}" = 1 ]; then
            exit 1
        fi
        trap 'kill "$child" 2>/dev/null || true; exit 0' TERM INT
        sleep 300 &
        child=$!
        [ -n "${FAKE_STRIPE_CHILDREN:-}" ] && echo "$child" >>"$FAKE_STRIPE_CHILDREN"
        wait "$child"
        ;;
    trigger)
        [ -n "${FAKE_STRIPE_TRIGGER_ARGV:-}" ] && printf '%s\n' "$*" >"$FAKE_STRIPE_TRIGGER_ARGV"
        [ -n "${FAKE_STRIPE_TRIGGER_ENV:-}" ] && env >"$FAKE_STRIPE_TRIGGER_ENV"
        echo "trigger stdout secret sk_test_trigger_stdout_secret"
        echo "trigger stderr secret whsec_trigger_stderr_secret" >&2
        if [ -n "${FAKE_STRIPE_TRIGGER_APPEND:-}" ] && [ -n "${FAKE_STRIPE_TRIGGER_LOG:-}" ]; then
            printf '%s\n' "$FAKE_STRIPE_TRIGGER_APPEND" >>"$FAKE_STRIPE_TRIGGER_LOG"
        fi
        exit "${FAKE_STRIPE_TRIGGER_EXIT:-0}"
        ;;
    *)
        echo "unexpected fake stripe args: $*" >&2
        exit 1
        ;;
esac
EOF
chmod +x "$tmp/bin/stripe"
export FAKE_STRIPE_SECRET_ARGV="$tmp/stripe-secret.argv" \
    FAKE_STRIPE_SECRET_ENV="$tmp/stripe-secret.env" \
    FAKE_STRIPE_LISTEN_ARGV="$tmp/stripe-listen.argv" \
    FAKE_STRIPE_LISTEN_ENV="$tmp/stripe-listen.env" \
    FAKE_STRIPE_CHILDREN="$tmp/stripe-children"

printf 'STRIPE_WEBHOOK_SECRET_TEST=whsec_staleold\n' >>"$env_file"
secret_out="$(inject_webhook_secret 2>&1)" || fail "inject_webhook_secret failed: $secret_out"
[ "$(stat -c %a "$env_file")" = 600 ] || fail "inject_webhook_secret changed .env mode to $(stat -c %a "$env_file")"
[ "$(grep -c '^STRIPE_WEBHOOK_SECRET_TEST=' "$env_file")" -eq 1 ] || fail "inject_webhook_secret did not leave exactly one STRIPE_WEBHOOK_SECRET_TEST line"
grep -qx 'STRIPE_WEBHOOK_SECRET_TEST=whsec_fakelistensecret' "$env_file" || fail "inject_webhook_secret did not write whsec_fakelistensecret to .env"
grep -Fq 'whsec_[redacted]' <<<"$secret_out" || fail "inject_webhook_secret output missing whsec_[redacted]: $secret_out"
grep -Fq 'whsec_fakelistensecret' <<<"$secret_out" && fail "inject_webhook_secret leaked secret to output"
grep -qx 'listen --print-secret' "$FAKE_STRIPE_SECRET_ARGV" || fail "unexpected stripe --print-secret argv: $(cat "$FAKE_STRIPE_SECRET_ARGV")"
grep -qE -- '--live|--api-key|sk_test_fixture' "$FAKE_STRIPE_SECRET_ARGV" && fail "stripe --print-secret argv had forbidden flag or key: $(cat "$FAKE_STRIPE_SECRET_ARGV")"
grep -qx 'STRIPE_API_KEY=sk_test_fixture' "$FAKE_STRIPE_SECRET_ENV" || fail "stripe --print-secret missing STRIPE_API_KEY"
grep -qx 'STRIPE_NO_AUTO_UPDATE=1' "$FAKE_STRIPE_SECRET_ENV" || fail "stripe --print-secret missing STRIPE_NO_AUTO_UPDATE=1"
grep -qx 'STRIPE_CLI_TELEMETRY_OPTOUT=1' "$FAKE_STRIPE_SECRET_ENV" || fail "stripe --print-secret missing STRIPE_CLI_TELEMETRY_OPTOUT=1"
grep -qE '^(OMR_|STRIPE_.*LIVE|STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=|STRIPE_WEBHOOK_SECRET_TEST=|RESEND_WEBHOOK_SECRET=)' "$FAKE_STRIPE_SECRET_ENV" && fail "stripe --print-secret inherited unsafe settings"

status=0
bad_secret_out="$(FAKE_STRIPE_PRINT_SECRET='not-a-secret' inject_webhook_secret 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "inject_webhook_secret succeeded on bad secret output"
grep -Fq 'FAILED stripe-secret: stripe listen --print-secret did not print a whsec_ secret' <<<"$bad_secret_out" || fail "missing failure message on bad secret: $bad_secret_out"
grep -Fq 'not-a-secret' <<<"$bad_secret_out" && fail "inject_webhook_secret echoed invalid output"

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
    'RESEND_WEBHOOK_SECRET',
];
Deno.serve(() =>
    Response.json({
        stripeModes: Deno.env.get('STRIPE_MODES') ?? null,
        resendAllowedDomains: Deno.env.get('RESEND_ALLOWED_DOMAINS') ?? null,
        webhookSecretIsListen: Deno.env.get('STRIPE_WEBHOOK_SECRET_TEST') === 'whsec_fakelistensecret',
        leakedUnsafe: unsafe.filter((name) => Deno.env.get(name) !== undefined),
    }),
);
EOF
printf '{"env":{"API_URL":"http://127.0.0.1:9","ANON_KEY":"fixture-anon-key","SERVICE_ROLE_KEY":"fixture"}}\n' >"$CLEFFY_QA_LANE_DIR/start.json"
inject_webhook_secret >/dev/null || fail "inject_webhook_secret before start_functions failed"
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
    if (got.webhookSecretIsListen !== true) {
        console.error("expected webhookSecretIsListen=true, got", got.webhookSecretIsListen);
        process.exit(1);
    }
    if (!Array.isArray(got.leakedUnsafe) || got.leakedUnsafe.length !== 0) {
        console.error("leaked unsafe env vars:", got.leakedUnsafe);
        process.exit(1);
    }
' "$seen" || fail "edge functions saw unexpected env: $seen"

env_line="$(grep -n 'run_step env ' "$HERE/boot-lane.sh" | head -n1 | cut -d: -f1)"
stripe_secret_line="$(grep -n 'run_step stripe-secret ' "$HERE/boot-lane.sh" | head -n1 | cut -d: -f1)"
functions_start_line="$(grep -n 'run_step functions-start ' "$HERE/boot-lane.sh" | head -n1 | cut -d: -f1)"
functions_line="$(grep -n 'run_step functions ' "$HERE/boot-lane.sh" | head -n1 | cut -d: -f1)"
stripe_listen_line="$(grep -n 'run_step stripe-listen ' "$HERE/boot-lane.sh" | head -n1 | cut -d: -f1)"
[ -n "$env_line" ] && [ -n "$stripe_secret_line" ] && [ -n "$functions_start_line" ] && [ -n "$functions_line" ] && [ -n "$stripe_listen_line" ] ||
    fail "main() missing expected run_step lines (env=$env_line stripe-secret=$stripe_secret_line functions-start=$functions_start_line functions=$functions_line stripe-listen=$stripe_listen_line)"
[ "$env_line" -lt "$stripe_secret_line" ] &&
    [ "$stripe_secret_line" -lt "$functions_start_line" ] &&
    [ "$functions_start_line" -lt "$functions_line" ] &&
    [ "$functions_line" -lt "$stripe_listen_line" ] ||
    fail "main() run_step order wrong: env=$env_line stripe-secret=$stripe_secret_line functions-start=$functions_start_line functions=$functions_line stripe-listen=$stripe_listen_line"

start_stripe_listen || fail "start_stripe_listen failed"
first_listener="$(cat "$CLEFFY_QA_LANE_DIR/stripe-listen.pid")"
echo "$first_listener" >>"$tmp/listener-pids"
kill -0 "$first_listener" 2>/dev/null || fail "first stripe listener ($first_listener) is not running"
await_lines "$FAKE_STRIPE_CHILDREN" 1 || fail "first fake stripe child never started"
first_stripe_child="$(sed -n 1p "$FAKE_STRIPE_CHILDREN")"
expected_forward_url="$(tr -d '\r\n' <"$CLEFFY_QA_LANE_DIR/functions.url")/functions/v1/stripe-webhook"
grep -qx "listen --all-snapshot --forward-to $expected_forward_url" "$FAKE_STRIPE_LISTEN_ARGV" || fail "unexpected stripe listen argv: $(cat "$FAKE_STRIPE_LISTEN_ARGV")"
grep -qE -- '--all-thin|--live|--api-key|sk_test_fixture' "$FAKE_STRIPE_LISTEN_ARGV" && fail "stripe listen argv had forbidden flag or key: $(cat "$FAKE_STRIPE_LISTEN_ARGV")"
grep -qx 'STRIPE_API_KEY=sk_test_fixture' "$FAKE_STRIPE_LISTEN_ENV" || fail "stripe listen missing STRIPE_API_KEY"
grep -qx 'STRIPE_NO_AUTO_UPDATE=1' "$FAKE_STRIPE_LISTEN_ENV" || fail "stripe listen missing STRIPE_NO_AUTO_UPDATE=1"
grep -qx 'STRIPE_CLI_TELEMETRY_OPTOUT=1' "$FAKE_STRIPE_LISTEN_ENV" || fail "stripe listen missing STRIPE_CLI_TELEMETRY_OPTOUT=1"
grep -qE '^(OMR_|STRIPE_.*LIVE|STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=|STRIPE_WEBHOOK_SECRET_TEST=|RESEND_WEBHOOK_SECRET=)' "$FAKE_STRIPE_LISTEN_ENV" && fail "stripe listen inherited unsafe settings"
listen_log="$CLEFFY_QA_LANE_DIR/logs/stripe-listen.log"
grep -Fq 'Ready!' "$listen_log" || fail "stripe-listen.log missing Ready!"
grep -Fq 'whsec_[redacted]' "$listen_log" || fail "stripe-listen.log missing whsec_[redacted]"
grep -Fq 'sk_test_[redacted]' "$listen_log" || fail "stripe-listen.log missing sk_test_[redacted]"
grep -Fq 'whsec_fakelistensecret' "$listen_log" && fail "stripe-listen.log leaked whsec_fakelistensecret"
grep -Fq 'sk_test_fixture' "$listen_log" && fail "stripe-listen.log leaked sk_test_fixture"

start_stripe_listen || fail "second start_stripe_listen failed"
second_listener="$(cat "$CLEFFY_QA_LANE_DIR/stripe-listen.pid")"
echo "$second_listener" >>"$tmp/listener-pids"
await_lines "$FAKE_STRIPE_CHILDREN" 2 || fail "second fake stripe child never started"
second_stripe_child="$(sed -n 2p "$FAKE_STRIPE_CHILDREN")"
kill -0 "$first_listener" 2>/dev/null && fail "first stripe listener ($first_listener) still running after reboot"
kill -0 "$first_stripe_child" 2>/dev/null && fail "first stripe listener child ($first_stripe_child) still running after reboot"
kill -0 "$second_listener" 2>/dev/null || fail "second stripe listener ($second_listener) is not running"

status=0
env -u STRIPE_SECRET_KEY_TEST CLEFFY_QA_LANE_DIR="$CLEFFY_QA_LANE_DIR" PATH="$PATH" bash "$HERE/recover.sh" >/dev/null 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "recover.sh exited 0 with STRIPE_SECRET_KEY_TEST unset"
kill -0 "$second_listener" 2>/dev/null && fail "recover.sh left stripe listener ($second_listener) running"
kill -0 "$second_stripe_child" 2>/dev/null && fail "recover.sh left stripe listener child ($second_stripe_child) running"
[ ! -e "$CLEFFY_QA_LANE_DIR/stripe-listen.pid" ] || fail "recover.sh left stripe-listen.pid behind"

status=0
dead_listen_out="$(FAKE_STRIPE_LISTEN_EXIT_AFTER_READY=1 start_stripe_listen 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "start_stripe_listen succeeded when listener exited immediately after Ready!"
[ ! -e "$CLEFFY_QA_LANE_DIR/stripe-listen.pid" ] || fail "start_stripe_listen left stripe-listen.pid behind after listener exited"
for secret in whsec_fakelistensecret sk_test_fixture; do
    grep -Fq "$secret" <<<"$dead_listen_out" && fail "start_stripe_listen output leaked $secret after listener exited"
    grep -Fq "$secret" "$listen_log" && fail "stripe-listen.log leaked $secret after listener exited"
done

status=0
missing_events_out="$( (STRIPE_LISTEN_ARGS=(listen --forward-to); start_stripe_listen) 2>&1 )" || status=$?
[ "$status" -ne 0 ] || fail "start_stripe_listen succeeded without an event selector flag"
grep -Fq 'FAILED stripe-listen: listener did not print Ready!' <<<"$missing_events_out" || fail "missing failure banner for bare --forward-to: $missing_events_out"
grep -Fq 'must specify events to forward using --events, --all-snapshot, or --all-thin' <<<"$missing_events_out" || fail "missing Stripe CLI 1.56.0 event-selector error: $missing_events_out"
[ ! -e "$CLEFFY_QA_LANE_DIR/stripe-listen.pid" ] || fail "start_stripe_listen left stripe-listen.pid behind after bare --forward-to failure"
grep -Fq 'sk_test_fixture' <<<"$missing_events_out" && fail "start_stripe_listen leaked sk_test_fixture on bare --forward-to failure"

status=0
both_styles_out="$( (STRIPE_LISTEN_ARGS=(listen --all-snapshot --all-thin --forward-to); start_stripe_listen) 2>&1 )" || status=$?
[ "$status" -ne 0 ] || fail "start_stripe_listen succeeded with both --all-snapshot and --all-thin"
grep -Fq 'FAILED stripe-listen: listener did not print Ready!' <<<"$both_styles_out" || fail "missing failure banner for --all-snapshot --all-thin: $both_styles_out"
grep -Fq 'cannot forward both snapshot and thin events to the same destination' <<<"$both_styles_out" || fail "missing Stripe CLI 1.56.0 mixed-style error: $both_styles_out"
[ ! -e "$CLEFFY_QA_LANE_DIR/stripe-listen.pid" ] || fail "start_stripe_listen left stripe-listen.pid behind after mixed-style failure"
grep -Fq 'sk_test_fixture' <<<"$both_styles_out" && fail "start_stripe_listen leaked sk_test_fixture on mixed-style failure"

if [ -n "$REAL_STRIPE" ] && STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 "$REAL_STRIPE" --version 2>/dev/null | grep -qw '1\.56\.0'; then
    real_probe_url="http://127.0.0.1:9/functions/v1/stripe-webhook"
    status=0
    real_missing_out="$(NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 STRIPE_API_KEY=sk_test_fixture "$REAL_STRIPE" listen --forward-to "$real_probe_url" --api-base http://127.0.0.1:9 2>&1)" || status=$?
    [ "$status" -ne 0 ] || fail "real stripe 1.56.0 accepted bare --forward-to"
    grep -Fq 'must specify events to forward using --events, --all-snapshot, or --all-thin' <<<"$real_missing_out" || fail "unexpected real stripe 1.56.0 bare --forward-to error: $real_missing_out"

    status=0
    real_both_out="$(NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 STRIPE_API_KEY=sk_test_fixture "$REAL_STRIPE" listen --all-snapshot --all-thin --forward-to "$real_probe_url" --api-base http://127.0.0.1:9 2>&1)" || status=$?
    [ "$status" -ne 0 ] || fail "real stripe 1.56.0 accepted --all-snapshot --all-thin on one --forward-to"
    grep -Fq 'cannot forward both snapshot and thin events to the same destination' <<<"$real_both_out" || fail "unexpected real stripe 1.56.0 mixed-style error: $real_both_out"

    real_ok_out="$(NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 STRIPE_API_KEY=sk_test_fixture "$REAL_STRIPE" "${STRIPE_LISTEN_ARGS[@]}" "$real_probe_url" --api-base http://127.0.0.1:9 2>&1 || true)"
    grep -Fq 'v1/stripecli/sessions' <<<"$real_ok_out" || fail "real stripe 1.56.0 rejected STRIPE_LISTEN_ARGS (${STRIPE_LISTEN_ARGS[*]}): $real_ok_out"
    echo "OK real stripe 1.56.0 listener flag check"
fi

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

mkdir -p "$prove_lane/logs"
sleep 300 &
webhook_live_pid=$!
echo "$webhook_live_pid" >>"$tmp/server-pids"
echo "$webhook_live_pid" >"$prove_lane/stripe-listen.pid"
prove_listen_log="$prove_lane/logs/stripe-listen.log"
printf 'Ready! Your webhook signing secret is whsec_[redacted] (^C to quit)\n' >"$prove_listen_log"

status=0
CLEFFY_QA_LANE_DIR="$prove_lane" \
    STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" \
    FAKE_STRIPE_TRIGGER_ARGV="$tmp/trigger.argv" \
    FAKE_STRIPE_TRIGGER_ENV="$tmp/trigger.env" \
    FAKE_STRIPE_TRIGGER_LOG="$prove_listen_log" \
    FAKE_STRIPE_TRIGGER_APPEND="2026-12-07 08:00:00  <--  [200] POST http://127.0.0.1:45678/functions/v1/stripe-webhook [evt_test_123]" \
    bash "$HERE/prove-test-mode.sh" webhook >"$tmp/webhook-pass.out" 2>"$tmp/webhook-pass.err" || status=$?
[ "$status" -eq 0 ] || fail "prove-test-mode.sh webhook failed on valid 200 delivery (status=$status): $(cat "$tmp/webhook-pass.out" "$tmp/webhook-pass.err")"
[ "$(cat "$tmp/webhook-pass.out")" = "OK webhook: listener Ready! (secret redacted), stripe-webhook [200]" ] || fail "unexpected prove-test-mode.sh webhook stdout: $(cat "$tmp/webhook-pass.out")"
[ ! -s "$tmp/webhook-pass.err" ] || fail "prove-test-mode.sh webhook wrote to stderr on pass: $(cat "$tmp/webhook-pass.err")"
grep -qx 'trigger customer.created' "$tmp/trigger.argv" || fail "unexpected stripe trigger argv: $(cat "$tmp/trigger.argv")"
grep -qx 'STRIPE_API_KEY=sk_test_webhook_sentinel' "$tmp/trigger.env" || fail "stripe trigger missing STRIPE_API_KEY"
grep -qx 'STRIPE_NO_AUTO_UPDATE=1' "$tmp/trigger.env" || fail "stripe trigger missing STRIPE_NO_AUTO_UPDATE=1"
grep -qx 'STRIPE_CLI_TELEMETRY_OPTOUT=1' "$tmp/trigger.env" || fail "stripe trigger missing STRIPE_CLI_TELEMETRY_OPTOUT=1"
grep -qE '^(OMR_|STRIPE_.*LIVE|STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=|STRIPE_WEBHOOK_SECRET_TEST=|RESEND_WEBHOOK_SECRET=)' "$tmp/trigger.env" && fail "stripe trigger inherited unsafe settings"
combined="$(cat "$tmp/webhook-pass.out" "$tmp/webhook-pass.err")"
for secret in sk_test_webhook_sentinel sk_test_trigger_stdout_secret whsec_trigger_stderr_secret; do
    grep -Fq "$secret" <<<"$combined" && fail "prove-test-mode.sh webhook leaked $secret on pass"
done

printf 'Ready! Your webhook signing secret is whsec_leaked_sentinel (^C to quit)\n' >"$prove_listen_log"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" bash "$HERE/prove-test-mode.sh" webhook 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh webhook succeeded with unredacted whsec_ in log"
for secret in whsec_leaked_sentinel sk_test_webhook_sentinel; do
    grep -Fq "$secret" <<<"$combined" && fail "prove-test-mode.sh webhook leaked $secret on unredacted log failure"
done

printf 'Ready! Your webhook signing secret is whsec_[redacted] (^C to quit)\n' >"$prove_listen_log"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" CLEFFY_QA_WEBHOOK_TIMEOUT=1 STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" bash "$HERE/prove-test-mode.sh" webhook 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh webhook succeeded on timeout without [200]"
grep -Fq 'sk_test_webhook_sentinel' <<<"$combined" && fail "prove-test-mode.sh webhook leaked key on timeout"

printf 'Ready! Your webhook signing secret is whsec_[redacted] (^C to quit)\n' >"$prove_listen_log"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" \
    STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" \
    FAKE_STRIPE_TRIGGER_LOG="$prove_listen_log" \
    FAKE_STRIPE_TRIGGER_APPEND="2026-12-07 08:00:00  <--  [400] POST http://127.0.0.1:45678/functions/v1/stripe-webhook [evt_test_400]" \
    bash "$HERE/prove-test-mode.sh" webhook 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh webhook succeeded on [400] response"
grep -Fq 'sk_test_webhook_sentinel' <<<"$combined" && fail "prove-test-mode.sh webhook leaked key on [400]"

(exit 0) &
dead_webhook_pid=$!
wait "$dead_webhook_pid"
echo "$dead_webhook_pid" >"$prove_lane/stripe-listen.pid"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" bash "$HERE/prove-test-mode.sh" webhook 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh webhook succeeded with dead listener pid"
grep -Fq 'sk_test_webhook_sentinel' <<<"$combined" && fail "prove-test-mode.sh webhook leaked key on dead listener pid"

echo "$webhook_live_pid" >"$prove_lane/stripe-listen.pid"
printf 'starting listener...\n' >"$prove_listen_log"
status=0
combined="$(CLEFFY_QA_LANE_DIR="$prove_lane" STRIPE_SECRET_KEY_TEST="sk_test_webhook_sentinel" bash "$HERE/prove-test-mode.sh" webhook 2>&1)" || status=$?
[ "$status" -ne 0 ] || fail "prove-test-mode.sh webhook succeeded without Ready! in log"
grep -Fq 'sk_test_webhook_sentinel' <<<"$combined" && fail "prove-test-mode.sh webhook leaked key on missing Ready!"

status=0
out="$(bash "$HERE/prove-test-mode.sh" unknown 2>&1)" || status=$?
[ "$status" -eq 2 ] || fail "prove-test-mode.sh exited $status instead of 2 on unknown subcommand"
grep -qi 'usage:.*checkout|webhook' <<<"$out" || fail "prove-test-mode.sh missing checkout|webhook usage message on unknown subcommand: $out"

echo "PASS boot-lane.test.sh"
