-- Behaviour proof for 20261227120250_assign_copies_skip_page_strokes.sql
-- (#825): assign_copies with p_include_marks copies the original's score
-- strokes only, and no page stroke reaches a copy as score ink.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migration.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/lesson_page_strokes_copies.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0be8250-0825-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.allowed(p_name text, p_sql text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, true, null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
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
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;
create temp table t_ids (name text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role;

\ir ../../supabase/migrations/20261227120250_assign_copies_skip_page_strokes.sql
\ir ../../supabase/migrations/20261227120250_assign_copies_skip_page_strokes.sql

insert into auth.users (id, email) values (pg_temp.u(1), 'teacher@page-copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'page-copies-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 5) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'page_copies_' || n, now()
from generate_series(3, 5) n;

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');
insert into public.lesson_pages (id, document_id, author_id, position) values
(pg_temp.u(30), pg_temp.u(10), pg_temp.u(1), 1);
-- Score strokes 20 and 23 share page 0 with page stroke 40, so a check on page alone cannot pass.
insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by, deleted_at) values
(pg_temp.u(20), pg_temp.u(10), null, 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(1), null),
(pg_temp.u(21), pg_temp.u(10), null, 1, 'stroke', '#f00', '{"pts":[1,1,1],"w":0.02}', pg_temp.u(1), null),
(pg_temp.u(22), pg_temp.u(10), null, 0, 'stroke', '#0f0', '{"pts":[0.2,0.2,1],"w":0.03}', pg_temp.u(1), now()),
(pg_temp.u(23), pg_temp.u(10), null, 0, 'stroke', '#00f', '{"pts":[0.3,0.3,1],"w":0.04}', pg_temp.u(1), null),
(pg_temp.u(40), pg_temp.u(10), pg_temp.u(30), 0, 'stroke', '#abcdef', '{"pts":[0.9,0.9,1],"w":0.09}', pg_temp.u(1), null);

select pg_temp.as_user(1);
select pg_temp.allowed('00a the teacher assigns a copy with marks', $q$
    insert into t_ids select 'student', x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3)], 'student', 'edit', null, null, true) x$q$);
select pg_temp.allowed('00b and a shared group copy with marks', $q$
    insert into t_ids select 'group', x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(4), pg_temp.u(5)], 'group', 'edit', null, null, true) x$q$);
select pg_temp.as_server();

create function pg_temp.copied_marks_match(p_copy uuid) returns boolean language sql as $f$
select (
    select array_agg(row(a.page, a.kind, a.color, a.payload::text)::text order by a.page, a.color)
    from public.annotations a where a.document_id = p_copy
) is not distinct from (
    select array_agg(row(a.page, a.kind, a.color, a.payload::text)::text order by a.page, a.color)
    from public.annotations a
    where a.document_id = pg_temp.u(10) and a.lesson_page_id is null and a.deleted_at is null
)
and not exists (
    select 1 from public.annotations c join public.annotations o on o.id = c.id
    where c.document_id = p_copy and o.document_id = pg_temp.u(10)
) $f$;

create function pg_temp.no_page_ink(p_copy uuid) returns boolean language sql as $f$
select not exists (
    select 1 from public.annotations c
    where c.document_id = p_copy
      and (c.lesson_page_id is not null or (c.color = '#abcdef' and c.payload = '{"pts":[0.9,0.9,1],"w":0.09}'::jsonb))
) $f$;

select pg_temp.chk('01 one assign_copies, filtering out page strokes', $q$
    select count(*) = 1 and bool_and(prosrc like '%a.lesson_page_id is null%')
    from pg_proc where proname = 'assign_copies' and pronamespace = 'public'::regnamespace$q$);
select pg_temp.chk('02 the student copy holds exactly the live score strokes, under new ids', $q$
    select pg_temp.copied_marks_match((select id from t_ids where name = 'student'))$q$);
select pg_temp.chk('03 no page stroke reaches the student copy as score ink', $q$
    select pg_temp.no_page_ink((select id from t_ids where name = 'student'))$q$);
select pg_temp.chk('04 the copy has no lesson pages and the page stroke stays on the original', $q$
    select not exists (select 1 from public.lesson_pages p where p.document_id = (select id from t_ids where name = 'student'))
       and exists (
           select 1 from public.annotations a
           where a.id = pg_temp.u(40) and a.document_id = pg_temp.u(10) and a.lesson_page_id = pg_temp.u(30)
             and a.page = 0 and a.color = '#abcdef' and a.deleted_at is null
       )$q$);
select pg_temp.chk('05 the group copy also holds score strokes only', $q$
    select pg_temp.copied_marks_match((select id from t_ids where name = 'group'))
       and pg_temp.no_page_ink((select id from t_ids where name = 'group'))$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
