-- LOCAL STACK only. One transaction ending in ROLLBACK; the last line is
-- `failures | total` (scripts/ci/sql-proof.sh reads it).
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('ad0b0000-11b0-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_sql text, p_message text) returns boolean language plpgsql as $f$
begin
execute p_sql;
return false;
exception when sqlstate '42501' then return sqlerrm = p_message;
end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_service() returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
perform set_config('role', 'service_role', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

insert into auth.users (id, email) values (pg_temp.u(1), 'added-by-1@teachers.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data) values
(pg_temp.u(2), 'authenticated', 'authenticated', 'added-by-2@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
values (pg_temp.u(102), pg_temp.u(1), pg_temp.u(2), 'Student 2', null, 'code', 'added_by_student_2', now());
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_added_by_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');

drop trigger documents_guard_added_by_student on public.documents;
drop trigger documents_student_add_cap on public.documents;
alter table public.documents drop column added_by_student;
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11)::text || '/original.pdf');
\ir ../../supabase/migrations/20261229120000_documents_added_by_student.sql
\ir ../../supabase/migrations/20261229120000_documents_added_by_student.sql
\ir ../../supabase/migrations/20261230120200_student_added_score_cap_and_upload.sql

select pg_temp.chk('00 added_by_student is a nullable uuid, set null when the account is deleted, guarded by a plain trigger', $q$
    select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'documents' and column_name = 'added_by_student'
          and data_type = 'uuid' and is_nullable = 'YES' and column_default is null)
       and exists (
        select 1 from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.conrelid = 'public.documents'::regclass and c.contype = 'f' and a.attname = 'added_by_student'
          and c.confrelid = 'auth.users'::regclass and c.confdeltype = 'n')
       and exists (
        select 1 from pg_trigger t
        where t.tgrelid = 'public.documents'::regclass and t.tgname = 'documents_guard_added_by_student' and not t.tgisinternal)
       and not (select prosecdef from pg_proc where oid = 'public.documents_guard_added_by_student()'::regprocedure)$q$);
select pg_temp.chk('01 rows that existed before the migration, applied twice, read null', $q$
    select count(*) = 2 from public.documents
    where id in (pg_temp.u(10), pg_temp.u(11)) and added_by_student is null$q$);
select pg_temp.chk('01b no document has added_by_student set after the migration', $q$
    select not exists (select 1 from public.documents where added_by_student is not null)$q$);

select pg_temp.as_server();
update public.documents set added_by_student = pg_temp.u(2) where id = pg_temp.u(11);

select pg_temp.as_user(1);
select pg_temp.chk('02 a signed-in teacher inserting a document with added_by_student set is refused (42501)', $q$
    select pg_temp.refused(
        format('insert into public.documents (id, owner_id, title, storage_path, added_by_student) values (%L, %L, %L, %L, %L)',
               pg_temp.u(12), pg_temp.u(1), 'Forged', pg_temp.u(12)::text || '/original.pdf', pg_temp.u(2)),
        'documents.added_by_student is set by the server')$q$);
select pg_temp.chk('02b the same insert without added_by_student succeeds', $q$
    with ins as (
        insert into public.documents (id, owner_id, title, storage_path)
        values (pg_temp.u(13), pg_temp.u(1), 'Plain', pg_temp.u(13)::text || '/original.pdf')
        returning added_by_student)
    select count(*) = 1 and bool_and(added_by_student is null) from ins$q$);
select pg_temp.chk('03 the owner changing added_by_student is refused (42501)', $q$
    select pg_temp.refused(
        format('update public.documents set added_by_student = %L where id = %L', pg_temp.u(1), pg_temp.u(11)),
        'documents.added_by_student cannot be changed')$q$);
select pg_temp.chk('04 the owner clearing added_by_student is refused (42501)', $q$
    select pg_temp.refused(
        format('update public.documents set added_by_student = null where id = %L', pg_temp.u(11)),
        'documents.added_by_student cannot be changed')$q$);
select pg_temp.chk('04b the owner setting added_by_student on their own original is refused (42501)', $q$
    select pg_temp.refused(
        format('update public.documents set added_by_student = %L where id = %L', pg_temp.u(2), pg_temp.u(10)),
        'documents.added_by_student cannot be changed')$q$);
select pg_temp.chk('05 the owner renaming the score succeeds and leaves added_by_student alone', $q$
    with upd as (
        update public.documents set title = 'Etude (renamed)' where id = pg_temp.u(11)
        returning added_by_student)
    select count(*) = 1 and bool_and(added_by_student = pg_temp.u(2)) from upd$q$);

select pg_temp.as_service();
select pg_temp.chk('06 the service role inserts a document with added_by_student set', $q$
    with ins as (
        insert into public.documents (id, owner_id, title, storage_path, added_by_student)
        values (pg_temp.u(14), pg_temp.u(1), 'Brought in', pg_temp.u(14)::text || '/original.pdf', pg_temp.u(2))
        returning added_by_student)
    select count(*) = 1 and bool_and(added_by_student = pg_temp.u(2)) from ins$q$);

select pg_temp.as_server();
select pg_temp.chk('07 the server (a definer function''s owner) sets added_by_student on update', $q$
    with upd as (
        update public.documents set added_by_student = pg_temp.u(2) where id = pg_temp.u(13)
        returning added_by_student)
    select count(*) = 1 and bool_and(added_by_student = pg_temp.u(2)) from upd$q$);

delete from auth.users where id = pg_temp.u(2);
select pg_temp.chk('08 deleting the student''s account keeps the teacher''s scores and clears added_by_student', $q$
    select count(*) = 3 and bool_and(owner_id = pg_temp.u(1) and added_by_student is null)
    from public.documents where id in (pg_temp.u(11), pg_temp.u(13), pg_temp.u(14))$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
