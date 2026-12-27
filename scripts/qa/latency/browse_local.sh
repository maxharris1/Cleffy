#!/usr/bin/env bash
# Disposable local Postgres with the two committed catalog inserts only.
# No app, cloud connection, local project credentials or port forwarding.
set -euo pipefail
cd "$(dirname "$0")/../../.."
image=public.ecr.aws/supabase/postgres:17.6.1.167
pg=$(docker run --pull=never --rm -d --network none --user postgres --entrypoint /bin/sh "$image" -c \
    'initdb -D /tmp/browse --no-locale -E UTF8 >/tmp/startup && exec postgres -D /tmp/browse -k /tmp -c listen_addresses="" -c jit=off')
trap 'docker stop "$pg" >/dev/null' EXIT
for _ in {1..30}; do
    if docker exec -u postgres "$pg" pg_isready -h /tmp >/dev/null; then break; fi
    sleep 1
done
popular=$(node --experimental-strip-types -e "import('./supabase/functions/_shared/popularWorks.ts').then(m=>console.log(JSON.stringify(m.POPULAR_WORKS.map(x=>x.title))))")
psql_local() {
    docker exec -i -u postgres "$pg" psql -h /tmp -XqAt -d postgres -v ON_ERROR_STOP=1 -v "popular=$popular" "$@"
}
m=supabase/migrations
legacy="$m/20260909153000_imslp_works_snapshot_isolation.sql"
fix="$m/20270107120000_imslp_indexed_filter_browse.sql"
{
    echo 'create role anon; create role authenticated; create role service_role bypassrls;'
    sed -n '10,24p' "$m/20260907120000_imslp_works_mirror.sql"
    sed -n '40,125p;268,269p' "$legacy"
    cat "$m/20260910160000_imslp_works_catalog.sql"
    sed '/^delete from public.imslp_category_sync/,$d' "$m/20260910160001_imslp_works_catalog.sql"
    echo 'analyze public.imslp_works;'
    echo 'alter function public.imslp_browse_works(jsonb,text,int,int,text[],text[]) rename to original_browse;'
    cat "$fix" "$fix"
} | psql_local
[[ $(psql_local -c 'select count(*) from public.imslp_works') == 244202 ]]
proof=tests/sql/imslp_filter_browse.sql
old=$(sed 's/public.imslp_browse_works/public.original_browse/g' "$proof" | psql_local)
new=$(psql_local < "$proof")
[[ "$old" == *'10 filter browse can probe the category index|f|'* && "$old" == *'1|10' && "$new" == *'0|10' ]]
psql_local < scripts/qa/latency/browse_compare.sql | awk -F'|' '{ print } NR>1 && $4!="t" {bad=1} END {exit (bad || NR!=73)}'
