#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/boot-lane.sh"

as_lane_user() {
    if [ "$(id -u)" = 0 ] && id -u "$LANE_USER" >/dev/null 2>&1; then
        runuser -u "$LANE_USER" -- env "HOME=$(getent passwd "$LANE_USER" | cut -d: -f6)" "PATH=$PATH" "$@"
    else
        "$@"
    fi
}

read_lane_mode || exit 1
stop_vite
stop_pidfile "$LANE_DIR/functions.pid"
stop_pidfile "$LANE_DIR/stripe-listen.pid"
if [ -d "$LANE_DIR/supabase" ]; then
    as_lane_user env SUPABASE_EXPERIMENTAL_STACK=1 supabase stop --workdir "$LANE_DIR" || true
fi
rm -f "$LANE_DIR/start.json" "$LANE_DIR/lane.mode"
exec bash "$REPO_ROOT/scripts/qa/boot-lane.sh"
