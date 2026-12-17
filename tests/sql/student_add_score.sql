-- LOCAL STACK only. One transaction ending in ROLLBACK; the last line is
-- `failures | total` (scripts/ci/sql-proof.sh reads it).
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create temp table t_add (original_id uuid, copy_id uuid, storage_path text);
grant all on t_results, t_add to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('5ad0a000-11b0-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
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
create function pg_temp.as_user_at(n int, p_iat bigint) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated', 'iat', p_iat)::text, true);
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

\ir ../../supabase/migrations/20261230120000_student_add_score.sql
\ir ../../supabase/migrations/20261230120000_student_add_score.sql

-- 1 teacher, 2 student, 3 signed-in user with no roster row, 4 roster row but
-- no user_type student, 5 student whose roster row is archived, 6 student
-- whose sessions the teacher ended (a login code or email reset).
insert into auth.users (id, email) values
(pg_temp.u(1), 'add-score-1@teachers.test'),
(pg_temp.u(3), 'add-score-3@users.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data) values
(pg_temp.u(2), 'authenticated', 'authenticated', 'add-score-2@students.cleffy.app', '{"user_type":"student"}'),
(pg_temp.u(4), 'authenticated', 'authenticated', 'add-score-4@students.cleffy.app', '{}'),
(pg_temp.u(5), 'authenticated', 'authenticated', 'add-score-5@students.cleffy.app', '{"user_type":"student"}'),
(pg_temp.u(6), 'authenticated', 'authenticated', 'add-score-6@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at, archived_at) values
(pg_temp.u(102), pg_temp.u(1), pg_temp.u(2), 'Student 2', null, 'code', 'add_score_student_2', now(), null),
(pg_temp.u(104), pg_temp.u(1), pg_temp.u(4), 'Student 4', null, 'code', 'add_score_student_4', now(), null),
(pg_temp.u(105), pg_temp.u(1), pg_temp.u(5), 'Student 5', null, 'code', 'add_score_student_5', now(), now());
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at, archived_at, access_revoked_at) values
(pg_temp.u(106), pg_temp.u(1), pg_temp.u(6), 'Student 6', null, 'code', 'add_score_student_6', now(), null, now());
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_add_score_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');

select pg_temp.as_user(2);
insert into t_add select * from public.student_add_score('  Minuet ');

select pg_temp.as_server();
select pg_temp.chk('01 the add returns one row whose storage_path is {original_id}/original.pdf', $q$
    select count(*) = 1 and bool_and(storage_path = original_id::text || '/original.pdf') from t_add$q$);
select pg_temp.chk('02 the original is the teacher''s, added by the student, not a copy, titled and at that path', $q$
    select count(*) = 1 from public.documents d join t_add a on d.id = a.original_id
    where d.owner_id = pg_temp.u(1) and d.added_by_student = pg_temp.u(2) and d.copy_kind is null
      and d.copy_of is null and d.title = 'Minuet' and d.storage_path = a.storage_path and d.page_count is null$q$);
select pg_temp.chk('03 the copy is a teacher-owned student copy of the original sharing its storage path', $q$
    select count(*) = 1 from public.documents d join t_add a on d.id = a.copy_id
    where d.copy_of = a.original_id and d.copy_kind = 'student' and d.owner_id = pg_temp.u(1)
      and d.storage_path = a.storage_path and d.title = 'Minuet' and d.added_by_student is null$q$);
select pg_temp.chk('04 the copy has one assignment, to the student, with edit access, assigned by the teacher', $q$
    select count(*) = 1 and bool_and(s.student_user_id = pg_temp.u(2) and s.access = 'edit' and s.assigned_by = pg_temp.u(1))
    from public.assignments s join t_add a on s.document_id = a.copy_id$q$);
select pg_temp.chk('05 the student edits the copy and is not a member of the original; the teacher owns both', $q$
    select (select array_agg(m.user_id::text || ':' || m.role order by m.user_id) from public.document_members m join t_add a on m.document_id = a.copy_id)
           = array[pg_temp.u(1)::text || ':owner', pg_temp.u(2)::text || ':editor']
       and (select array_agg(m.user_id::text || ':' || m.role) from public.document_members m join t_add a on m.document_id = a.original_id)
           = array[pg_temp.u(1)::text || ':owner']$q$);
select pg_temp.chk('06 anon has no execute; authenticated and service_role do', $q$
    select not has_function_privilege('anon', 'public.student_add_score(text)', 'execute')
       and has_function_privilege('authenticated', 'public.student_add_score(text)', 'execute')
       and has_function_privilege('service_role', 'public.student_add_score(text)', 'execute')$q$);

select pg_temp.as_user(2);
select pg_temp.chk('07 the student reads their copy and not the original', $q$
    select exists (select 1 from public.documents d join t_add a on d.id = a.copy_id)
       and not exists (select 1 from public.documents d join t_add a on d.id = a.original_id)$q$);
select pg_temp.chk('08 a blank title is refused (22023)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('   ')$s$, '22023')
       and pg_temp.refused_with($s$select public.student_add_score(null)$s$, '22023')$q$);
select pg_temp.chk('09 the student inserting a document with added_by_student set is refused (42501)', $q$
    select pg_temp.refused(
        format('insert into public.documents (id, owner_id, title, storage_path, added_by_student) values (%L, %L, %L, %L, %L)',
               pg_temp.u(20), pg_temp.u(2), 'Forged', pg_temp.u(20)::text || '/original.pdf', pg_temp.u(2)),
        'documents.added_by_student is set by the server')$q$);
-- documents_update is owner-only, so an editor's update matches no row.
select pg_temp.chk('10 the student setting added_by_student on their editor copy or the original changes no row', $q$
    with upd as (
        update public.documents set added_by_student = pg_temp.u(2)
        where id in (select copy_id from t_add union all select original_id from t_add)
        returning 1)
    select count(*) = 0 from upd$q$);

select pg_temp.as_user(1);
select pg_temp.chk('11 the teacher clearing added_by_student on the added original is refused (42501)', $q$
    select pg_temp.refused(
        format('update public.documents set added_by_student = null where id = %L', (select original_id from t_add)),
        'documents.added_by_student cannot be changed')$q$);
select pg_temp.chk('12 the teacher changing added_by_student on the added original is refused (42501)', $q$
    select pg_temp.refused(
        format('update public.documents set added_by_student = %L where id = %L', pg_temp.u(3), (select original_id from t_add)),
        'documents.added_by_student cannot be changed')$q$);
select pg_temp.chk('13 the teacher''s add is refused (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('Teacher add')$s$, '42501')$q$);

select pg_temp.as_user(3);
select pg_temp.chk('14 a signed-in user with no roster row is refused (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('No roster')$s$, '42501')$q$);

select pg_temp.as_user(4);
select pg_temp.chk('15 a roster user without user_type student is refused (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('Not a student')$s$, '42501')$q$);

select pg_temp.as_user(5);
select pg_temp.chk('16 a student whose roster row is archived is refused (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('Archived')$s$, '42501')$q$);

select pg_temp.as_user_at(6, floor(extract(epoch from now()))::bigint - 60);
select pg_temp.chk('19 a student whose token predates the end of their sessions is refused (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('After code reset')$s$, '42501')$q$);
select pg_temp.as_user_at(6, ceil(extract(epoch from now()))::bigint + 1);
select pg_temp.chk('20 the same student signed in again after the reset adds a score', $q$
    select count(*) = 1 from public.student_add_score('Signed in again')$q$);

select pg_temp.as_anon();
select pg_temp.chk('17 anon is refused: permission denied for the function (42501)', $q$
    select pg_temp.refused_with($s$select public.student_add_score('Anon add')$s$, '42501')$q$);

select pg_temp.as_server();
select pg_temp.chk('18 the refused calls left no document behind and only the two added originals have added_by_student', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(1)) = 4
       and not exists (select 1 from public.documents where owner_id in (pg_temp.u(2), pg_temp.u(3), pg_temp.u(4), pg_temp.u(5), pg_temp.u(6)))
       and not exists (select 1 from public.documents where title = 'After code reset')
       and (select array_agg(added_by_student::text order by added_by_student) from public.documents where added_by_student is not null)
           = array[pg_temp.u(2)::text, pg_temp.u(6)::text]$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
