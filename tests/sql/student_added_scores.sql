-- LOCAL STACK only. One transaction ending in ROLLBACK; the last line is
-- `failures | total` (scripts/ci/sql-proof.sh reads it).
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create temp table t_kv (k text primary key, v uuid);
create temp table t_added_at (copy_id uuid primary key, added_at timestamptz not null);
grant all on t_results, t_kv, t_added_at to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('5ad0a000-11c0-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.kv(p_k text) returns uuid language sql stable as $f$ select v from t_kv where k = p_k $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused_with(p_sql text, p_state text) returns boolean language plpgsql as $f$
begin
execute p_sql;
return false;
exception when others then return sqlstate = p_state;
end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_anon() returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
perform set_config('role', 'anon', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

\ir ../../supabase/migrations/20261231120000_student_added_scores.sql
\ir ../../supabase/migrations/20261231120000_student_added_scores.sql

select pg_temp.chk('00 applied twice there is one security definer student_added_scores(); anon and PUBLIC lack execute, authenticated and service_role have it', $q$
    select (select count(*) from pg_proc where proname = 'student_added_scores'
            and pronamespace = 'public'::regnamespace) = 1
       and (select prosecdef from pg_proc where oid = 'public.student_added_scores()'::regprocedure)
       and not has_function_privilege('anon', 'public.student_added_scores()', 'execute')
       and not exists (select 1 from pg_proc p, aclexplode(p.proacl) x
                       where p.oid = 'public.student_added_scores()'::regprocedure
                         and x.grantee = 0 and x.privilege_type = 'EXECUTE')
       and has_function_privilege('authenticated', 'public.student_added_scores()', 'execute')
       and has_function_privilege('service_role', 'public.student_added_scores()', 'execute')$q$);

insert into auth.users (id, email) values
(pg_temp.u(1), 'added-scores-1@teachers.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data) values
(pg_temp.u(2), 'authenticated', 'authenticated', 'added-scores-2@students.cleffy.app', '{"user_type":"student"}'),
(pg_temp.u(3), 'authenticated', 'authenticated', 'added-scores-3@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at, archived_at) values
(pg_temp.u(102), pg_temp.u(1), pg_temp.u(2), 'Student 2', null, 'code', 'added_scores_s2', now(), null),
(pg_temp.u(103), pg_temp.u(1), pg_temp.u(3), 'Student 3', null, 'code', 'added_scores_s3', now(), null);
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_added_scores_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');

select pg_temp.as_user(2);
insert into t_kv select k, v from public.student_add_score('Minuet') s,
    lateral (values ('added_original', s.original_id), ('added_copy', s.copy_id)) x(k, v);
insert into t_kv select k, v from public.student_add_score('Gavotte') s,
    lateral (values ('archived_original', s.original_id), ('archived_copy', s.copy_id)) x(k, v);

select pg_temp.as_server();
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');

select pg_temp.as_user(1);
insert into t_kv select 'teacher_copy', x from public.assign_copies(pg_temp.u(10), array[pg_temp.u(2)]) x;
insert into t_kv select 'other_students_copy', x from public.assign_copies(pg_temp.kv('added_original'), array[pg_temp.u(3)]) x;

select pg_temp.as_server();
update public.documents set archived_at = now() where id = pg_temp.kv('archived_original');
-- Read as the server: the student cannot see the teacher-owned original.
insert into t_added_at select pg_temp.kv('added_copy'), created_at from public.documents where id = pg_temp.kv('added_original');
select pg_temp.chk('fixture: student 2 holds their added copy, their archived added copy and the teacher''s copy; student 3 holds a copy of student 2''s added score', $q$
    select (select count(*) from t_kv) = 6
       and (select count(*) from t_added_at) = 1
       and (select count(*) from public.assignments where student_user_id = pg_temp.u(2)
            and document_id in (pg_temp.kv('added_copy'), pg_temp.kv('archived_copy'), pg_temp.kv('teacher_copy'))) = 3
       and (select count(*) from public.assignments where student_user_id = pg_temp.u(3)
            and document_id = pg_temp.kv('other_students_copy')) = 1$q$);

select pg_temp.as_user(2);
select pg_temp.chk('01 student 2 gets exactly one row: their added copy, at its original''s created_at', $q$
    select array_agg(s.copy_id::text || '@' || s.added_at::text)
           = (select array_agg(e.copy_id::text || '@' || e.added_at::text) from t_added_at e)
    from public.student_added_scores() s$q$);
select pg_temp.chk('02 student 2 does not get the copy the teacher assigned them', $q$
    select not exists (select 1 from public.student_added_scores() where copy_id = pg_temp.kv('teacher_copy'))$q$);
select pg_temp.chk('06 the copy of an archived added original is not returned', $q$
    select not exists (select 1 from public.student_added_scores() where copy_id = pg_temp.kv('archived_copy'))$q$);

select pg_temp.as_user(3);
select pg_temp.chk('03 student 3 gets no rows, though they hold a copy of student 2''s added score', $q$
    select not exists (select 1 from public.student_added_scores())$q$);

select pg_temp.as_user(1);
select pg_temp.chk('04 the teacher gets no rows', $q$
    select not exists (select 1 from public.student_added_scores())$q$);

select pg_temp.as_anon();
select pg_temp.chk('05 anon is refused with 42501', $q$
    select pg_temp.refused_with('select * from public.student_added_scores()', '42501')$q$);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
