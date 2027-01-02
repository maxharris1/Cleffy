-- Behaviour proof for what delete-account asks of the database for each of a
-- teacher's students (step 3 of supabase/functions/_shared/accountDeletion.ts):
-- memberships, then revoke_and_scrub_student(), or scrub_student_markings()
-- when that answers P0002, then the auth user; and the teacher's own last.
-- tests/account/accountDeletion.test.ts drives the order itself.
--
-- Teacher 1 has student 3 on the roster and student 4 with a provisioning that
-- never got its roster row. Student 5 is teacher 2's. All drew on score 10,
-- which belongs to teacher 2.
--
-- Runs in one transaction and ROLLS BACK.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/teacher_deletion_empties_student_marks.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0de1e7e-0116-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
-- The SQLSTATE a statement fails with, or 'ok'.
create function pg_temp.code(p_sql text) returns text language plpgsql as $f$
begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $f$;
create function pg_temp.as_student(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated', 'iat', extract(epoch from now())::bigint, 'app_metadata', json_build_object('user_type', 'student'))::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_service() returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
perform set_config('role', 'service_role', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
create function pg_temp.draws(n int, by_user int) returns text language sql volatile as $f$
select format($q$insert into public.annotations (id, document_id, page, kind, color, payload, created_by) values (%L, %L, 0, 'stroke', '#000', '{"pts":[0.777,0.1,0.5],"w":0.005}', %L)$q$, pg_temp.u(n), pg_temp.u(10), pg_temp.u(by_user)) $f$;
create function pg_temp.emptied(n int) returns boolean language sql stable security definer as $f$
select count(*) = 1 and bool_and(a.deleted_at is not null and a.payload::text !~ '0.777|SECRET') from public.annotations a where a.id = pg_temp.u(n) $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

insert into auth.users (id, email) select pg_temp.u(n), 'teacher-' || n || '@teacher-gone.test' from generate_series(1, 2) n;
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(s.n), 'authenticated', 'authenticated', 'teacher-gone-' || s.n || '@students.cleffy.app',
       jsonb_build_object('user_type', 'student', 'teacher_id', pg_temp.u(s.teacher))
from (values (3, 1), (4, 1), (5, 2)) s (n, teacher);
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + s.n), pg_temp.u(s.teacher), pg_temp.u(s.n), 'Student ' || s.n, null, 'code', 'teacher_gone_' || s.n, now()
from (values (3, 1), (5, 2)) s (n, teacher);
insert into public.documents (id, owner_id, title, storage_path) values (pg_temp.u(10), pg_temp.u(2), 'Sonata', pg_temp.u(10)::text || '/original.pdf');
insert into public.document_members (document_id, user_id, role) select pg_temp.u(10), pg_temp.u(n), 'editor' from generate_series(3, 5) n;
insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
select pg_temp.u(m.n), pg_temp.u(10), 0, m.kind, '#000',
       case when m.kind = 'text' then '{"x":0.1,"y":0.1,"size":0.02,"text":"SECRET"}'::jsonb else '{"pts":[0.777,0.1,0.5],"w":0.005}'::jsonb end,
       pg_temp.u(m.by)
from (values (21, 'stroke', 1), (22, 'stroke', 2), (23, 'stroke', 3), (24, 'text', 3), (25, 'stroke', 4), (26, 'stroke', 5)) m (n, kind, by);
insert into public.annotation_snapshots (id, document_id, captured_on, payload, created_by)
select pg_temp.u(60), pg_temp.u(10), current_date - 1,
       jsonb_agg(jsonb_build_object('id', a.id, 'createdBy', a.created_by, 'payload', a.payload) order by a.id), pg_temp.u(2)
from public.annotations a where a.document_id = pg_temp.u(10);
create temp table t_kept as select a.id, a.xmin::text as version from public.annotations a where a.id in (pg_temp.u(21), pg_temp.u(22), pg_temp.u(26));

-- Student 3, from the roster.
select pg_temp.as_service();
delete from public.document_members where user_id = pg_temp.u(3);
select pg_temp.chk('10 with the memberships already gone, a roster student is revoked and scrubbed', $q$
    select pg_temp.code('select public.revoke_and_scrub_student(pg_temp.u(3))') = 'ok'$q$);
select pg_temp.as_server();
select pg_temp.chk('11 their stroke and text are emptied on another teacher''s score', $q$select pg_temp.emptied(23) and pg_temp.emptied(24)$q$);
select pg_temp.as_student(3);
select pg_temp.chk('12 a mark drawn after that is refused as revoked', $q$select pg_temp.code(pg_temp.draws(31, 3)) = '42501'$q$);
select pg_temp.as_service();
select pg_temp.chk('13 a retry before the auth delete runs again without an error', $q$
    select pg_temp.code('select public.revoke_and_scrub_student(pg_temp.u(3))') = 'ok'$q$);
select pg_temp.as_server();
delete from auth.users where id = pg_temp.u(3);
select pg_temp.as_service();
select pg_temp.chk('14 with the account gone: P0002, then 22023 from the scrub, which delete-account reads as done', $q$
    select pg_temp.code('select public.revoke_and_scrub_student(pg_temp.u(3))') = 'P0002'
       and pg_temp.code('select public.scrub_student_markings(pg_temp.u(3))') = '22023'$q$);

-- Student 4, with no roster row.
select pg_temp.chk('20 without a roster row the revoke answers P0002', $q$
    select pg_temp.code('select public.revoke_and_scrub_student(pg_temp.u(4))') = 'P0002'$q$);
select pg_temp.as_server();
select pg_temp.chk('21 and has changed nothing', $q$select not pg_temp.emptied(25)$q$);
select pg_temp.as_student(4);
select pg_temp.chk('22 their own writes are refused already', $q$select pg_temp.code(pg_temp.draws(32, 4)) = '42501'$q$);
select pg_temp.as_service();
select public.scrub_student_markings(pg_temp.u(4));
select pg_temp.as_server();
select pg_temp.chk('23 the scrub alone empties their mark', $q$select pg_temp.emptied(25)$q$);
delete from auth.users where id = pg_temp.u(4);

select pg_temp.chk('30 the marks of the teacher, the score''s owner and the owner''s student were not written', $q$
    select count(*) = 3 and bool_and(a.xmin::text = k.version) from t_kept k join public.annotations a on a.id = k.id$q$);
select pg_temp.chk('31 the lesson day kept exactly those three', $q$
    select array_agg(e ->> 'id' order by e ->> 'id') = array[pg_temp.u(21), pg_temp.u(22), pg_temp.u(26)]::text[]
    from public.annotation_snapshots s, jsonb_array_elements(s.payload) e where s.id = pg_temp.u(60)$q$);
delete from auth.users where id = pg_temp.u(1);
select pg_temp.chk('32 the deleted teacher''s own mark stays as it was, without an author', $q$
    select created_by is null and deleted_at is null and payload::text ~ '0.777' from public.annotations where id = pg_temp.u(21)$q$);
select pg_temp.chk('33 and the emptied marks stay emptied', $q$select pg_temp.emptied(23) and pg_temp.emptied(24) and pg_temp.emptied(25)$q$);
select pg_temp.chk('34 the other teacher''s student is still on their roster', $q$
    select archived_at is null from public.managed_students where student_user_id = pg_temp.u(5)$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
