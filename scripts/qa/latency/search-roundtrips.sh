#!/usr/bin/env bash
# Run from the candidate repository with the fixture root as argument.
set -euo pipefail
fixture="${1:?path to the cleffy328f local stack}"
test -d "$fixture/supabase"
grep -q '^project_id = "cleffy328f"' "$fixture/supabase/config.toml"
test "$(PGPASSWORD=postgres psql -XqAt -h 127.0.0.1 -p 54422 -U postgres -d postgres -c 'select count(*) from public.imslp_works')" = '244670'
dir=$(mktemp -d)
mkdir -p "$dir/before" "$dir/after/supabase"
git archive b46d1d5d351d039a75df50faa9effb1e2f6195ef supabase/functions | tar -x -C "$dir/before"
cp -R supabase/functions "$dir/after/supabase/"
cp scripts/qa/latency/search-roundtrips.mjs "$dir/"
# Use the ephemeral local CLI status only. Never load an application env file.
(cd "$fixture" && supabase status -o json) | python3 -c '
import json,os,sys
status=json.load(sys.stdin)
if status["API_URL"]!="http://127.0.0.1:54421":raise SystemExit("Local stack required")
env=dict(os.environ,SUPABASE_URL=status["API_URL"],SUPABASE_SERVICE_ROLE_KEY=status["SERVICE_ROLE_KEY"])
os.execvpe("deno",["deno","run","--cached-only","--config","supabase/functions/deno.json",
                   "--allow-read="+os.path.dirname(sys.argv[1]),
                   "--allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY",
                   "--allow-net=127.0.0.1:54421",sys.argv[1]],env)
' "$dir/search-roundtrips.mjs"
