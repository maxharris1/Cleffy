#!/usr/bin/env bash
set -euo pipefail

fail() {
    echo "[render-tool-setup] FAILED $1" >&2
    exit 1
}

render_tool_setup() (
    export LC_ALL=C
    source "$(dirname "${BASH_SOURCE[0]}")/cloud-setup.sh" >/dev/null || fail "cannot load cloud setup"

    installer="$(
        printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail'
        declare -p SUPABASE_VERSION DENO_VERSION STRIPE_VERSION || exit 1
        for name in version_matches has_perm path_accessible_by_other make_temp_dir verify_tool \
            install_cli stripe_asset install_stripe_tarball install_stripe install_tools; do
            declare -f "$name" || exit 1
        done
        echo install_tools
    )" || fail "missing pin or tool function"

    (( ${#installer} + 1 <= 16384 )) || fail "installer exceeds 16 KiB"
    if [[ $installer == *"$REPO_ROOT"* || ( -n ${HOME:-} && $installer == *"${HOME:-}"* ) ]]; then
        fail "build path in installer"
    fi

    shopt -s nocasematch
    credentials='sk_|rk_|whsec_|TOKEN|SECRET|_KEY=|PASSWORD'
    project='REPO_ROOT|BASH_SOURCE|\.husky|(^|[^[:alnum:]_])(cd|git|npm|npx|playwright|prepare|postinstall)([^[:alnum:]_]|$)'
    services='supabase[[:space:]]+start|deno[[:space:]]+serve|vite|nohup|&'
    checked=${installer//npm i -g /}
    checked=${checked//could not prepare probe home/}
    checked=${checked//&&/}
    checked=${checked//>&[12]/}
    [[ ! $installer =~ $credentials ]] || fail "possible credential in installer"
    [[ ! $checked =~ $project ]] || fail "project dependency in installer"
    [[ ! $checked =~ $services ]] || fail "service or background command in installer"

    printf '%s\n' "$installer"
)

render_tool_setup
