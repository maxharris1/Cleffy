-- Behaviour proof for 20270112120000_assign_copies_quiet_marks.sql and
-- 20270113120000_annotation_payload_check_plpgsql.sql: assigning a score with
-- its marks sends no live message for the copied marks, every other write of a
-- mark still does, and the copies hold the same marks as before. The payload
-- check still answers what 20261010120301's SQL version answered.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migrations.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/assign_copies_quiet_marks.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0be9120-0912-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.allowed(p_name text, p_sql text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, true, null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, false, 'no error raised');
exception when others then insert into t_results values (p_name, sqlstate = p_state, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
create function pg_temp.sent(p_doc uuid) returns bigint language sql as $f$
select count(*) from realtime.messages where topic = public.document_db_topic(p_doc) $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;
create temp table t_ids (name text, id uuid);
grant all on t_ids to anon, authenticated, service_role;

-- 20261010120301's check, restated as it was, to compare answers with.
create function pg_temp.old_number(p_value jsonb) returns numeric language sql immutable as $f$
select case when jsonb_typeof(p_value) = 'number' then (p_value #>> '{}')::numeric end $f$;
create function pg_temp.old_valid(p_kind text, p_payload jsonb) returns boolean language sql immutable as $f$
select coalesce(
    jsonb_typeof(p_payload) = 'object'
    and octet_length(p_payload::text) <= 1048576
    and case
        when p_kind in ('stroke', 'highlight') then case
            when jsonb_typeof(p_payload -> 'pts') is distinct from 'array' then false
            else
                jsonb_array_length(p_payload -> 'pts') >= 3
                and jsonb_array_length(p_payload -> 'pts') % 3 = 0
                and not jsonb_path_exists(
                    p_payload, 'strict $.pts[*] ? (@.type() != "number" || @ < -1 || @ > 2)'
                )
                and pg_temp.old_number(p_payload -> 'w') > 0
                and pg_temp.old_number(p_payload -> 'w') <= 1
                and (not p_payload ? 'sp' or p_payload -> 'sp' = '1'::jsonb)
                and (not p_payload ? 'src' or p_payload -> 'src' = '1'::jsonb)
        end
        when p_kind = 'text' then
            pg_temp.old_number(p_payload -> 'x') between -1 and 2
            and pg_temp.old_number(p_payload -> 'y') between -1 and 2
            and pg_temp.old_number(p_payload -> 'size') > 0
            and pg_temp.old_number(p_payload -> 'size') <= 1
            and jsonb_typeof(p_payload -> 'text') = 'string'
            and char_length(p_payload ->> 'text') <= 10000
            and (not p_payload ? 'src' or p_payload -> 'src' = '1'::jsonb)
            and (not p_payload ? 'sf' or p_payload -> 'sf' = '1'::jsonb)
            and (not p_payload ? 'hw' or p_payload -> 'hw' = '1'::jsonb)
            and (not p_payload ? 'bold' or p_payload -> 'bold' = '1'::jsonb)
            and (not p_payload ? 'italic' or p_payload -> 'italic' in ('0'::jsonb, '1'::jsonb))
            and (not p_payload ? 'font' or p_payload -> 'font' in ('"sans"'::jsonb, '"serif"'::jsonb))
        else false
    end,
    false
) $f$;

\ir ../../supabase/migrations/20270112120000_assign_copies_quiet_marks.sql
\ir ../../supabase/migrations/20270113120000_annotation_payload_check_plpgsql.sql
\ir ../../supabase/migrations/20270112120000_assign_copies_quiet_marks.sql
\ir ../../supabase/migrations/20270113120000_annotation_payload_check_plpgsql.sql

insert into auth.users (id, email) values
(pg_temp.u(1), 'teacher@quiet-copies.test'), (pg_temp.u(2), 'other@quiet-copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'quiet-copies-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 6) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'quiet_copies_' || n, now()
from generate_series(3, 6) n;
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');
insert into public.annotations (id, document_id, page, kind, color, payload, created_by, created_at, deleted_at) values
(pg_temp.u(20), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(1), now() - interval '3 days', null),
(pg_temp.u(21), pg_temp.u(10), 1, 'highlight', '#f00', '{"pts":[1,1,1],"w":0.02}', pg_temp.u(1), now() - interval '2 days', null),
(pg_temp.u(22), pg_temp.u(10), 2, 'text', '#0f0', '{"x":0.1,"y":0.2,"size":0.02,"text":"rit."}', null, now() - interval '1 day', null),
(pg_temp.u(23), pg_temp.u(10), 0, 'stroke', '#00f', '{"pts":[0.3,0.3,1],"w":0.04}', pg_temp.u(1), now(), now());

select pg_temp.chk('00 a mark on a score people can have open is sent', $q$select pg_temp.sent(pg_temp.u(10)) = 4$q$);

select pg_temp.as_user(1);
select pg_temp.allowed('01a the teacher assigns two copies with marks', $q$
    insert into t_ids select 'student', x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3), pg_temp.u(4)], 'student', 'edit', null, null, true) x$q$);
select pg_temp.allowed('01b and a shared group copy with marks', $q$
    insert into t_ids select 'group', x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(5), pg_temp.u(6)], 'group', 'edit', null, null, true) x$q$);
select pg_temp.chk('02 the setting is cleared before assign_copies returns', $q$
    select coalesce(current_setting('cleffy.new_copy', true), '') = ''$q$);
select pg_temp.as_server();

select pg_temp.chk('03 three copies, and none of their marks was sent', $q$
    select count(*) = 3 and sum(pg_temp.sent(id)) = 0
       and not exists (select 1 from realtime.messages m join t_ids i on m.topic like '%' || i.id || '%') from t_ids$q$);
select pg_temp.chk('04 every copy holds the live marks: same page, kind, colour, payload, author and time', $q$
    select bool_and((
        select array_agg(row(a.page, a.kind, a.color, a.payload::text, a.created_by, a.created_at, a.deleted_at)::text order by a.page)
        from public.annotations a where a.document_id = i.id
    ) = (
        select array_agg(row(a.page, a.kind, a.color, a.payload::text, a.created_by, a.created_at, a.deleted_at)::text order by a.page)
        from public.annotations a where a.document_id = pg_temp.u(10) and a.deleted_at is null
    )) from t_ids i$q$);
select pg_temp.chk('05 under new ids, each with its own new seq', $q$
    select count(*) = 9 and count(distinct a.id) = 9 and count(distinct a.seq) = 9
       and min(a.seq) > (select max(seq) from public.annotations where document_id = pg_temp.u(10))
       and not exists (select 1 from public.annotations o where o.document_id = pg_temp.u(10) and o.id = any (array_agg(a.id)))
    from public.annotations a join t_ids i on i.id = a.document_id$q$);

-- The copy is an ordinary score from here on, in the same transaction too.
select pg_temp.as_user(3);
select pg_temp.allowed('06a the student marks their copy', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    select pg_temp.u(30), a.document_id, 0, 'stroke', '#123456', '{"pts":[0.5,0.5,1],"w":0.01}', auth.uid()
    from public.assignments a where a.student_user_id = auth.uid()$q$);
select pg_temp.allowed('06b and deletes one that was copied', $q$
    update public.annotations set deleted_at = now()
    where page = 1 and document_id = (select a.document_id from public.assignments a where a.student_user_id = auth.uid())$q$);
select pg_temp.as_server();
select pg_temp.chk('07 both reach the copy''s topic', $q$
    select array_agg(m.event order by m.event) = array['INSERT', 'UPDATE']
    from realtime.messages m
    where m.topic = public.document_db_topic((select document_id from public.assignments where student_user_id = pg_temp.u(3)))$q$);

-- The skip is for the named score alone.
select set_config('cleffy.new_copy', (select id::text from t_ids where name = 'group'), true);
insert into public.annotations (id, document_id, page, kind, color, payload, created_by) values
(pg_temp.u(31), pg_temp.u(10), 0, 'stroke', '#abcdef', '{"pts":[0.6,0.6,1],"w":0.01}', pg_temp.u(1));
select set_config('cleffy.new_copy', '', true);
select pg_temp.chk('08 a mark on another score is sent while a copy is being filled', $q$
    select pg_temp.sent(pg_temp.u(10)) = 5$q$);

select pg_temp.as_user(2);
select pg_temp.refused('09 a stranger still cannot assign it', $q$
    select public.assign_copies(pg_temp.u(10), array[pg_temp.u(3)], 'student', 'edit', null, null, true)$q$, '42501');
select pg_temp.as_server();

select pg_temp.chk('10 one trigger, still for score marks only', $q$
    select count(*) = 1 and bool_and(pg_get_triggerdef(oid) like '%new.lesson_page_id IS NULL%'
                                     and pg_get_triggerdef(oid) like '%AFTER INSERT OR UPDATE%' and tgenabled = 'O')
    from pg_trigger where tgrelid = 'public.annotations'::regclass and tgname = 'annotations_broadcast'$q$);
select pg_temp.chk('11 assign_copies: definer, pinned path, for signed-in callers only', $q$
    select prosecdef and proconfig = array['search_path=public'] and not has_function_privilege('anon', oid, 'execute')
       and has_function_privilege('authenticated', oid, 'execute')
    from pg_proc where oid = 'public.assign_copies(uuid, uuid[], text, text, text, timestamptz, boolean)'::regprocedure$q$);

-- Every kind against payloads right, wrong and missing in each field.
create temp table t_payloads as
with v(j) as (
    select unnest(array['null', 'true', '"0.5"', '""', '[]', '{}', '[1]', '-2', '-1', '-0.001', '0', '0.5', '1', '1.0', '1.001', '2', '2.5', '1e300',
        '"sans"', '"serif"', '"mono"'])::jsonb
), base(b) as (
    select unnest(array['{"pts":[0,0,1],"w":0.01}', '{"pts":[0,0,1,2,-1,0],"w":1,"sp":1,"src":1}',
        '{"x":0.1,"y":0.2,"size":0.02,"text":"a"}',
        '{"x":0,"y":0,"size":1,"text":"","src":1,"sf":1,"hw":1,"bold":1,"italic":0,"font":"sans"}'])::jsonb
), k(key) as (
    select unnest(array['pts', 'w', 'sp', 'src', 'x', 'y', 'size', 'text', 'sf', 'hw', 'bold', 'italic', 'font', 'other'])
)
select b as p from base
union all select b - key from base, k
union all select b || jsonb_build_object(key, j) from base, k, v
union all select b || jsonb_build_object('pts', jsonb_build_array(0, j, 1)) from base, v
union all select b || jsonb_build_object('pts', jsonb_build_array(0, 0, 1, j)) from base, v
union all select j from v
union all select b || jsonb_build_object('text', repeat('x', n)) from base, unnest(array[10000, 10001, 1048400, 1048600]) n
union all select null;
select pg_temp.chk('12 the payload check answers as before for every kind and payload', $q$
    select count(*) > 8000 and count(*) filter (where public.annotation_payload_valid(kind, p)) > 1000
       and bool_and(public.annotation_payload_valid(kind, p) is not distinct from pg_temp.old_valid(kind, p))
    from t_payloads, unnest(array['stroke', 'highlight', 'text', 'other', '', null]) kind$q$);
select pg_temp.refused('13 and the table still refuses a bad mark', $q$
    insert into public.annotations (document_id, id, page, kind, color, payload, created_by)
    values (pg_temp.u(10), pg_temp.u(32), 0, 'stroke', '#000', '{"pts":[0,0],"w":0.01}', pg_temp.u(1))$q$, '23514');

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
