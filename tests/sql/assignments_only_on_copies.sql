-- Behaviour proof for 20261201130000_assignments_only_on_copies.sql (#344,
-- part 4 of the #178 plan): no assignment reaches an original, assign_score
-- is gone, and set_assignment_access flips access on a copy's assignment.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migration.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/assignments_only_on_copies.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b20000-0c0b-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.allowed(p_name text, p_sql text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, true, null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
execute p_sql;
insert into t_results values (p_name, false, 'no error raised');
exception when others then
get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;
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
create function pg_temp.id(p text) returns uuid language sql as $f$ select id from t_ids where name = p $f$;
grant execute on function pg_temp.id(text) to anon, authenticated, service_role;

insert into auth.users (id, email)
select pg_temp.u(n), 'guard-' || n || '@copies.test' from generate_series(1, 2) n;
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'guard-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 4) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'guard_student_' || n, now()
from generate_series(3, 4) n;

-- Before the cutover, assign_score could still write onto an original after
-- the #343 backfill had run. The guard is off here, as it was then.
drop trigger if exists assignments_only_on_copies on public.assignments;
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(20), pg_temp.u(1), 'Etude', pg_temp.u(20)::text || '/original.pdf');
insert into public.assignments (id, document_id, student_user_id, assigned_by, note, access)
values (pg_temp.u(21), pg_temp.u(20), pg_temp.u(4), pg_temp.u(1), 'Left hand alone', 'view');

\ir ../../supabase/migrations/20261201130000_assignments_only_on_copies.sql
\ir ../../supabase/migrations/20261201130000_assignments_only_on_copies.sql

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');

select pg_temp.chk('01 assign_score is dropped', $q$
    select to_regprocedure('public.assign_score(uuid, uuid, text, text, timestamptz)') is null$q$);

select pg_temp.as_server();
select pg_temp.refused('02 an assignment written straight onto the original is refused, even by the server', $q$
    insert into public.assignments (id, document_id, student_user_id, assigned_by, access)
    values (gen_random_uuid(), pg_temp.u(10), pg_temp.u(3), pg_temp.u(1), 'edit')$q$, '42501');

select pg_temp.as_user(1);
select pg_temp.allowed('03 assign_copies still assigns the score, as a copy', $q$
    insert into t_ids select 'copy', x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3)], 'student', 'edit', 'Bars 1-8', null, false) x$q$);

select pg_temp.as_server();
select pg_temp.chk('04 the student holds the copy, and nothing points at the original', $q$
    select exists (select 1 from public.assignments a where a.document_id = pg_temp.id('copy') and a.student_user_id = pg_temp.u(3))
       and not exists (select 1 from public.assignments a where a.document_id = pg_temp.u(10))
       and not exists (select 1 from public.document_members m where m.document_id = pg_temp.u(10) and m.user_id = pg_temp.u(3))$q$);
select pg_temp.refused('05 moving an assignment onto the original is refused', $q$
    update public.assignments set document_id = pg_temp.u(10) where document_id = pg_temp.id('copy')$q$, '42501');

select pg_temp.as_user(1);
select pg_temp.allowed('06 the teacher flips the copy to view only', $q$
    select public.set_assignment_access(pg_temp.id('copy'), pg_temp.u(3), 'view')$q$);
select pg_temp.as_server();
select pg_temp.chk('07 access and member role follow, and the note stays', $q$
    select a.access = 'view' and a.note = 'Bars 1-8'
       and (select m.role from public.document_members m where m.document_id = a.document_id and m.user_id = pg_temp.u(3)) = 'viewer'
    from public.assignments a where a.document_id = pg_temp.id('copy') and a.student_user_id = pg_temp.u(3)$q$);

select pg_temp.as_user(1);
select pg_temp.allowed('08 and back to edit', $q$
    select public.set_assignment_access(pg_temp.id('copy'), pg_temp.u(3), 'edit')$q$);
select pg_temp.chk('09 the member is an editor again', $q$
    select role = 'editor' from public.document_members where document_id = pg_temp.id('copy') and user_id = pg_temp.u(3)$q$);
select pg_temp.refused('10 a student without that assignment is refused', $q$
    select public.set_assignment_access(pg_temp.id('copy'), pg_temp.u(4), 'view')$q$, 'P0002');
select pg_temp.refused('11 an access other than edit or view is refused', $q$
    select public.set_assignment_access(pg_temp.id('copy'), pg_temp.u(3), 'owner')$q$, '22023');

select pg_temp.as_user(2);
select pg_temp.refused('12 another teacher cannot flip it', $q$
    select public.set_assignment_access(pg_temp.id('copy'), pg_temp.u(3), 'view')$q$, '42501');

select pg_temp.as_server();
select pg_temp.chk('13 an assignment written onto an original before the cutover now sits on a group copy of a new original', $q$
    select d.copy_kind = 'group' and a.note = 'Left hand alone' and a.access = 'view'
       and n.copy_kind is null and n.owner_id = pg_temp.u(1) and n.title = 'Etude'
    from public.assignments a
    join public.documents d on d.id = a.document_id
    join public.documents n on n.id = d.copy_of
    where a.id = pg_temp.u(21) and a.document_id = pg_temp.u(20)$q$);
select pg_temp.chk('14 after the cutover no assignment points at an original', $q$
    select not exists (
        select 1 from public.assignments a join public.documents d on d.id = a.document_id
        where d.copy_kind is null and d.owner_id = pg_temp.u(1))$q$);
insert into t_ids select 'etude', copy_of from public.documents where id = pg_temp.u(20);

select pg_temp.as_user(1);
select pg_temp.chk('15 assign_copies on the new original skips the student who already holds it', $q$
    select count(*) = 0 from public.assign_copies(pg_temp.id('etude'), array[pg_temp.u(4)], 'student', 'edit', null, null, false)$q$);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
