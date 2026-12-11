#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUPABASE_VERSION=3.2.0
DENO_VERSION=2.7.14
STRIPE_VERSION=1.56.0

has_version_token() { tr -s '[:space:]' '\n' | grep -Fx -- "$1" >/dev/null; }

install_cli() {
    local name="$1" version="$2"
    if "$name" --version 2>/dev/null | has_version_token "$version"; then
        echo "[cloud-setup] $name $version already installed"
    elif npm i -g "$name@$version"; then
        echo "[cloud-setup] $name $version installed"
    else
        npm i -g --prefix "$HOME/.local" "$name@$version"
        echo "[cloud-setup] $name $version installed in $HOME/.local/bin; put it on PATH"
    fi
}

stripe_asset() {
    case "$(uname -s)/$(uname -m)" in
        Linux/x86_64) echo "x86_64 85c1508970251f7d0e99938e3d76a05fb85c6cf7d81237c2e7eb4f13cf2cc367" ;;
        Linux/aarch64 | Linux/arm64) echo "arm64 a79edc6544a4fc22cd67cd1934ef6c6dc1b17f661d40e7284fa4f18dbdfdeb43" ;;
        *)
            echo "[cloud-setup] FAILED stripe: unsupported platform $(uname -s)/$(uname -m)" >&2
            return 1
            ;;
    esac
}

install_stripe_tarball() {
    local tarball="$1" sha="$2" bindir="$3" dir status=0
    if ! echo "$sha  $tarball" | sha256sum -c --quiet - >/dev/null 2>&1; then
        echo "[cloud-setup] FAILED stripe: checksum mismatch" >&2
        return 1
    fi
    dir="$(mktemp -d)"
    { tar -xzf "$tarball" -C "$dir" stripe && mkdir -p "$bindir" && install -m 0755 "$dir/stripe" "$bindir/stripe"; } || status=$?
    rm -rf "$dir"
    return "$status"
}

install_stripe() {
    local asset arch sha bindir dir status=0
    if STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1 stripe --version 2>/dev/null | has_version_token "$STRIPE_VERSION"; then
        echo "[cloud-setup] stripe $STRIPE_VERSION already installed"
        return 0
    fi
    asset="$(stripe_asset)" || return 1
    read -r arch sha <<<"$asset"
    if [ "$(id -u)" = 0 ]; then bindir=/usr/local/bin; else bindir="$HOME/.local/bin"; fi
    dir="$(mktemp -d)"
    {
        curl -fsSL --retry 3 -o "$dir/stripe.tar.gz" \
            "https://github.com/stripe/stripe-cli/releases/download/v$STRIPE_VERSION/stripe_${STRIPE_VERSION}_linux_$arch.tar.gz" &&
            install_stripe_tarball "$dir/stripe.tar.gz" "$sha" "$bindir"
    } || status=$?
    rm -rf "$dir"
    [ "$status" = 0 ] || return "$status"
    echo "[cloud-setup] stripe $STRIPE_VERSION installed in $bindir"
    [ "$bindir" = /usr/local/bin ] || echo "[cloud-setup] put $bindir on PATH"
}

main() {
    cd "$REPO_ROOT"

    echo "[cloud-setup] npm ci"
    npm ci --no-audit --no-fund

    echo "[cloud-setup] playwright chromium"
    if [ "$(id -u)" = 0 ]; then npx playwright install --with-deps chromium; else npx playwright install chromium; fi

    install_cli supabase "$SUPABASE_VERSION"
    install_cli deno "$DENO_VERSION"

    echo "[cloud-setup] stripe cli"
    install_stripe
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main
fi
