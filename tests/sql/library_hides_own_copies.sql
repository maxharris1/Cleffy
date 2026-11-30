-- Behaviour proof for 20261130130000_library_hides_own_copies.sql (#345,
-- part 5 of the #178 plan): library_documents hides the copies a teacher
-- owns, while each student still lists the copy they were given.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migrations.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/library_hides_own_copies.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b10000-11b0-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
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
create function pg_temp.listed(p_query text default null) returns uuid[] language sql as $f$
select coalesce(array_agg((r ->> 'id')::uuid order by r ->> 'id'), '{}')
from jsonb_array_elements(public.library_documents(p_query => p_query) -> 'documents') r $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;
create temp table t_ids (name text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role;
create function pg_temp.id(p text) returns uuid language sql as $f$ select id from t_ids where name = p $f$;
grant execute on function pg_temp.id(text) to anon, authenticated, service_role;

insert into auth.users (id, email) values (pg_temp.u(1), 'library-1@copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'library-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 5) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'library_student_' || n, now()
from generate_series(3, 5) n;

\ir ../../supabase/migrations/20261128120000_document_copies.sql
\ir ../../supabase/migrations/20261130120000_assign_copies.sql
\ir ../../supabase/migrations/20261130130000_library_hides_own_copies.sql
\ir ../../supabase/migrations/20261130130000_library_hides_own_copies.sql

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11)::text || '/original.pdf');

select pg_temp.as_user(1);
insert into t_ids select 'each-' || row_number() over (), x
from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3), pg_temp.u(4)]) x;
insert into t_ids select 'group', x
from public.assign_copies(pg_temp.u(11), array[pg_temp.u(4), pg_temp.u(5)], 'group') x;

select pg_temp.as_server();
select pg_temp.chk('00 the setup made two student copies and one group copy, all owned by the teacher', $q$
    select count(*) = 3 from public.documents where owner_id = pg_temp.u(1) and copy_kind is not null$q$);

select pg_temp.as_user(1);
select pg_temp.chk('01 the teacher lists their two originals and none of their copies', $q$
    select pg_temp.listed() = (select array_agg(x order by x::text) from unnest(array[pg_temp.u(10), pg_temp.u(11)]) x)$q$);
select pg_temp.chk('02 a title search finds the original, not its copies', $q$
    select pg_temp.listed('Sonata') = array[pg_temp.u(10)]$q$);
select pg_temp.chk('02b the library''s first paint (library_bootstrap) holds no copies either', $q$
    select not exists (
        select 1 from jsonb_array_elements(public.library_bootstrap() -> 'documents') r
        where r ->> 'copy_kind' is not null)
       and jsonb_array_length(public.library_bootstrap() -> 'documents') = 2$q$);
select pg_temp.chk('03 the teacher still opens a copy they own', $q$
    select public.document_role(pg_temp.id('each-1')) = 'owner'$q$);

select pg_temp.as_user(3);
select pg_temp.chk('04 a student lists the copy they were given, and nothing else', $q$
    select pg_temp.listed() = array[pg_temp.id('each-1')]$q$);

select pg_temp.as_user(4);
select pg_temp.chk('05 a student on both lists their own copy and the group copy', $q$
    select pg_temp.listed() = (select array_agg(x order by x::text) from unnest(array[pg_temp.id('each-2'), pg_temp.id('group')]) x)$q$);

select pg_temp.as_user(5);
select pg_temp.chk('06 another group member lists the group copy only', $q$
    select pg_temp.listed() = array[pg_temp.id('group')]$q$);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
