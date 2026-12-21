#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUPABASE_VERSION=3.2.0
DENO_VERSION=2.7.14
STRIPE_VERSION=1.56.0

version_matches() {
    LC_ALL=C tr '\0' '\1' | LC_ALL=C TOOL_NAME="$1" PIN_VERSION="$2" awk '
        NR == 1 {
            sub(/\r$/, "")
            name = ENVIRON["TOOL_NAME"]
            ver = ENVIRON["PIN_VERSION"]
            if (name == "supabase") ok = (NF == 1 && $1 == ver)
            else if (name == "deno") ok = (NF >= 2 && $1 == "deno" && $2 == ver)
            else if (name == "stripe") ok = (NF == 3 && $1 == "stripe" && $2 == "version" && $3 == ver)
        }
        END { exit(ok ? 0 : 1) }
    '
}

has_perm() {
    [ -n "$(find "$1" -maxdepth 0 -perm "$2" 2>/dev/null || true)" ]
}

path_accessible_by_other() {
    local path="$1" cur="/" hops=0 part next target final=""
    local -a rem=() parts=()
    [[ "$path" == /* && "$path" != */ ]] || return 1
    [ -d / ] && has_perm / -0001 || return 1
    IFS=/ read -r -a rem <<<"${path#/}"
    while [ "${#rem[@]}" -gt 0 ]; do
        part="${rem[0]}"
        rem=("${rem[@]:1}")
        if [ -z "$part" ] || [ "$part" = . ]; then
            continue
        fi
        if [ "$part" = .. ]; then
            cur="${cur%/*}"
            cur="${cur:-/}"
            continue
        fi
        if [ "$cur" = / ]; then next="/$part"; else next="$cur/$part"; fi
        if [ -L "$next" ]; then
            hops=$((hops + 1))
            [ "$hops" -le 40 ] || return 1
            target="$(readlink -- "$next" 2>/dev/null)" || return 1
            [ -n "$target" ] || return 1
            if [[ "$target" == */ && "${#rem[@]}" -eq 0 ]]; then
                return 1
            fi
            if [[ "$target" == /* ]]; then
                cur="/"
                target="${target#/}"
            fi
            IFS=/ read -r -a parts <<<"$target"
            rem=(${parts[@]+"${parts[@]}"} ${rem[@]+"${rem[@]}"})
            continue
        fi
        if [ "${#rem[@]}" -eq 0 ]; then
            final="$next"
            break
        fi
        [ -d "$next" ] && has_perm "$next" -0001 || return 1
        cur="$next"
    done
    [ -n "$final" ] && [ -f "$final" ] && has_perm "$final" -0001 || return 1
    if [ "$(od -An -tx1 -N2 -- "$final" 2>/dev/null | tr -d ' \n')" = 2321 ]; then
        has_perm "$final" -0004 || return 1
    fi
}

has_kernel_privilege() {
    [ -r /proc/self/status ] || return 0
    LC_ALL=C awk '
        $1 == "Uid:" { euid = $3; fsuid = $5; saw_uid = 1 }
        $1 == "CapEff:" { cap_eff = $2; saw_cap = 1 }
        END {
            if (!saw_uid || !saw_cap) exit 0
            if (euid == 0 || fsuid == 0 || cap_eff ~ /[^0]/) exit 0
            exit 1
        }
    ' /proc/self/status 2>/dev/null
}

is_single_uid_userns() {
    [ -r /proc/self/uid_map ] || return 1
    LC_ALL=C awk '
        NF >= 3 { total += $3; seen = 1 }
        END { exit(seen && total == 1 ? 0 : 1) }
    ' /proc/self/uid_map 2>/dev/null
}

verify_tool() {
    local name="$1" version="$2" quiet="${3:-}" is_root=0 tool_path probe_home="" probe_uid="" probe_gid="" status=0
    local -a stripe_env=() probe_cmd=()
    [ "$(id -u)" = 0 ] && is_root=1
    if [ "$is_root" -eq 1 ]; then
        tool_path="$(env -i PATH="$PATH" bash --noprofile --norc -c 'type -P -- "$1"' _ "$name" 2>/dev/null || true)"
    else
        tool_path="$(BASH_ENV= bash --noprofile --norc -c 'type -P -- "$1"' _ "$name" 2>/dev/null || true)"
    fi
    if [[ -z "$tool_path" || "$tool_path" != /* ]]; then
        [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: not found on PATH" >&2
        return 1
    fi
    if [ "$is_root" -eq 1 ] && ! path_accessible_by_other "$tool_path"; then
        [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: not accessible to a non-root lane user" >&2
        return 1
    fi
    [ "$name" = stripe ] && stripe_env=(STRIPE_NO_AUTO_UPDATE=1 STRIPE_CLI_TELEMETRY_OPTOUT=1)
    if [ "$is_root" -eq 1 ]; then
        if ! probe_home="$(mktemp -d 2>/dev/null)" || [ -z "$probe_home" ] || [ ! -d "$probe_home" ]; then
            [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: could not create probe home" >&2
            return 1
        fi
        probe_uid="$(id -u nobody 2>/dev/null || true)"
        probe_gid="$(id -g nobody 2>/dev/null || true)"
        [[ "$probe_uid" =~ ^[1-9][0-9]*$ ]] || probe_uid=65534
        [[ "$probe_gid" =~ ^[1-9][0-9]*$ ]] || probe_gid=65534
        if command -v setpriv >/dev/null 2>&1 &&
            setpriv --reuid="$probe_uid" --regid="$probe_gid" --clear-groups --no-new-privs -- \
                bash --noprofile --norc -c : 2>/dev/null; then
            if ! chown "$probe_uid:$probe_gid" "$probe_home" 2>/dev/null; then
                rm -rf "$probe_home" 2>/dev/null || true
                [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: could not prepare probe home" >&2
                return 1
            fi
            probe_cmd=(setpriv --reuid="$probe_uid" --regid="$probe_gid" --clear-groups --no-new-privs --)
        elif is_single_uid_userns && command -v setpriv >/dev/null 2>&1 &&
            setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- \
                bash --noprofile --norc -c : 2>/dev/null; then
            probe_cmd=(setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --)
        elif ! has_kernel_privilege; then
            probe_cmd=()
        else
            rm -rf "$probe_home" 2>/dev/null || true
            [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: could not drop root privileges for probe" >&2
            return 1
        fi
        (
            set -o pipefail
            ${probe_cmd[@]+"${probe_cmd[@]}"} env -i PATH="$PATH" HOME="$probe_home" ${stripe_env[@]+"${stripe_env[@]}"} \
                bash --noprofile --norc -c '"$1" --version' _ "$tool_path" 2>/dev/null |
                version_matches "$name" "$version"
        ) || status=$?
        rm -rf "$probe_home" 2>/dev/null || true
    else
        (
            set -o pipefail
            env ${stripe_env[@]+"${stripe_env[@]}"} BASH_ENV= \
                bash --noprofile --norc -c '"$1" --version' _ "$tool_path" 2>/dev/null |
                version_matches "$name" "$version"
        ) || status=$?
    fi
    if [ "$status" -ne 0 ]; then
        [ "$quiet" = quiet ] || echo "[cloud-setup] FAILED $name: pinned version $version not resolved on PATH" >&2
        return 1
    fi
}

install_cli() {
    local name="$1" version="$2" scope="installed"
    if verify_tool "$name" "$version" quiet; then
        echo "[cloud-setup] $name $version already installed"
        return 0
    fi
    if ! npm i -g "$name@$version"; then
        npm i -g --prefix "$HOME/.local" "$name@$version" || return 1
        scope="installed locally"
    fi
    verify_tool "$name" "$version" || return 1
    echo "[cloud-setup] $name $version $scope"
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
    if ! dir="$(mktemp -d 2>/dev/null)" || [ -z "$dir" ] || [ ! -d "$dir" ]; then
        echo "[cloud-setup] FAILED stripe: could not create temporary directory" >&2
        return 1
    fi
    { tar -xzf "$tarball" -C "$dir" stripe && mkdir -p "$bindir" && install -m 0755 "$dir/stripe" "$bindir/stripe"; } || status=$?
    rm -rf "$dir" 2>/dev/null || true
    return "$status"
}

install_stripe() {
    local asset arch sha bindir dir status=0
    if verify_tool stripe "$STRIPE_VERSION" quiet; then
        echo "[cloud-setup] stripe $STRIPE_VERSION already installed"
        return 0
    fi
    asset="$(stripe_asset)" || return 1
    read -r arch sha <<<"$asset"
    if [ "$(id -u)" = 0 ]; then bindir=/usr/local/bin; else bindir="$HOME/.local/bin"; fi
    if ! dir="$(mktemp -d 2>/dev/null)" || [ -z "$dir" ] || [ ! -d "$dir" ]; then
        echo "[cloud-setup] FAILED stripe: could not create temporary directory" >&2
        return 1
    fi
    {
        curl -fsSL --retry 3 -o "$dir/stripe.tar.gz" \
            "https://github.com/stripe/stripe-cli/releases/download/v$STRIPE_VERSION/stripe_${STRIPE_VERSION}_linux_$arch.tar.gz" &&
            install_stripe_tarball "$dir/stripe.tar.gz" "$sha" "$bindir"
    } || status=$?
    rm -rf "$dir" 2>/dev/null || true
    [ "$status" = 0 ] || return "$status"
    verify_tool stripe "$STRIPE_VERSION" || return 1
    if [ "$bindir" = /usr/local/bin ]; then
        echo "[cloud-setup] stripe $STRIPE_VERSION installed"
    else
        echo "[cloud-setup] stripe $STRIPE_VERSION installed locally"
    fi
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
