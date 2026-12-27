#!/usr/bin/env bash
# Disposable local project only. Use the pre-seeded subscriber without any plan changes.
set -euo pipefail
[[ $(docker inspect -f '{{.State.Running}}' supabase_db_cleffy328f) == true ]]
rows=${1:-100}
[[ "$rows" == 100 || "$rows" == 112 ]]
export PGPASSWORD=postgres
db=(psql -X -U postgres -h 127.0.0.1 -p 54422 -d postgres -v ON_ERROR_STOP=1)
[[ "$("${db[@]}" -Atc 'select count(*) from public.imslp_works')" = 244670 ]]
"${db[@]}" -v rows="$rows" <<'SQL'
insert into public.documents(id,owner_id,title,storage_path,page_count,content_rev,thumb_rev)
select id,'a0000000-0000-4000-8000-000000000013',page_title,id||'/original.pdf',4,0,0
from (select page_title, ('bb328f00-0000-4000-8000-'||lpad(row_number() over(order by page_id)::text,12,'0'))::uuid id
from public.imslp_works order by page_id limit :rows) t;
SQL
BOOT_COMMON_REPO_ROOT="$PWD"
source .cursor/lib/boot-common.sh
boot_common_env_defaults
for ((i=1; i<=rows; i++)); do
 id=$(printf 'bb328f00-0000-4000-8000-%012d' "$i")
 curl --noproxy '*' -fsS -o /dev/null -H "authorization: Bearer $LOCAL_SERVICE_ROLE_KEY" -H "apikey: $LOCAL_SERVICE_ROLE_KEY" -H 'Content-Type: image/jpeg' --data-binary @public/marketing/og.jpg "http://127.0.0.1:54421/storage/v1/object/thumbnails/$id/0.jpg"
done
