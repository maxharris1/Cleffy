-- LOCAL STACK only. One transaction ending in ROLLBACK; the last line is
-- `failures | total` (scripts/ci/sql-proof.sh reads it).
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create temp table t_add (original_id uuid, copy_id uuid, storage_path text);
create temp table t_kv (k text primary key, v text);
grant all on t_results, t_add, t_kv to anon, authenticated, service_role;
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
create function pg_temp.error_of(p_sql text) returns jsonb language plpgsql as $f$
declare v_state text; v_message text; v_detail text;
begin
execute p_sql;
return null;
exception when others then
get stacked diagnostics v_state = returned_sqlstate, v_message = message_text, v_detail = pg_exception_detail;
return jsonb_build_object('state', v_state, 'message', v_message, 'detail', v_detail);
end $f$;
-- The Storage API's write of a PDF, as an upsert (upload with upsert: true) or a plain insert.
create function pg_temp.put(p_name text, p_size bigint, p_owner int, p_upsert boolean) returns text language sql immutable as $f$
select format('insert into storage.objects (bucket_id, name, owner, metadata) values (%L, %L, %L, %L)',
              'scores', p_name, pg_temp.u(p_owner), json_build_object('size', p_size)::text)
    || case when p_upsert then ' on conflict (bucket_id, name collate "C") where archived_at is null do update set metadata = excluded.metadata' else '' end
$f$;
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
-- Storage's signed-in policy probe: the insert runs as the caller, passes or
-- not, and is rolled back.
create function pg_temp.probe(p_sql text) returns boolean language plpgsql as $f$
begin
execute p_sql;
raise exception 'probe passed' using errcode = 'P0001';
exception when others then return sqlstate = 'P0001' and sqlerrm = 'probe passed';
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

\ir ../../supabase/migrations/20261229120000_documents_added_by_student.sql
\ir ../../supabase/migrations/20261230120000_student_add_score.sql
\ir ../../supabase/migrations/20261230120200_student_added_score_cap_and_upload.sql
\ir ../../supabase/migrations/20261230120300_student_added_score_finish.sql
\ir ../../supabase/migrations/20261230120400_student_add_score_upload.sql
\ir ../../supabase/migrations/20261229120000_documents_added_by_student.sql
\ir ../../supabase/migrations/20261230120000_student_add_score.sql
\ir ../../supabase/migrations/20261230120200_student_added_score_cap_and_upload.sql
\ir ../../supabase/migrations/20261230120300_student_added_score_finish.sql
\ir ../../supabase/migrations/20261230120400_student_add_score_upload.sql

select pg_temp.chk('00 the feature''s migrations applied twice in order leave one column, trigger and policy each, and anon no execute', $q$
    select (select count(*) from information_schema.columns
            where table_schema = 'public' and table_name = 'documents' and column_name = 'added_by_student') = 1
       and (select count(*) from pg_trigger where tgrelid = 'public.documents'::regclass
            and tgname in ('documents_student_add_cap', 'documents_guard_added_by_student')) = 2
       and (select count(*) from pg_trigger where tgrelid = 'storage.objects'::regclass
            and tgname = 'scores_require_live_document') = 1
       and (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
            and policyname = 'scores_student_added_insert') = 1
       and not has_function_privilege('anon', 'public.student_add_score(text)', 'execute')
       and not has_function_privilege('anon', 'public.student_finish_added_score(uuid, int)', 'execute')
       and not has_function_privilege('anon', 'public.student_cancel_added_score(uuid)', 'execute')$q$);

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

-- 7 student on teacher 1 (paid, no score cap), 8 a free teacher whose plan is
-- full, 9 student on teacher 8. Document 30 is teacher 1's own score, no object.
insert into auth.users (id, email) values (pg_temp.u(8), 'add-score-8@teachers.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data) values
(pg_temp.u(7), 'authenticated', 'authenticated', 'add-score-7@students.cleffy.app', '{"user_type":"student"}'),
(pg_temp.u(9), 'authenticated', 'authenticated', 'add-score-9@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at, archived_at) values
(pg_temp.u(107), pg_temp.u(1), pg_temp.u(7), 'Student 7', null, 'code', 'add_score_student_7', now(), null),
(pg_temp.u(109), pg_temp.u(8), pg_temp.u(9), 'Student 9', null, 'code', 'add_score_student_9', now(), null);
insert into public.documents (id, owner_id, title, storage_path)
select pg_temp.u(n), pg_temp.u(8), 'Teacher 8 score ' || n, pg_temp.u(n)::text || '/original.pdf' from generate_series(81, 83) n;
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(30), pg_temp.u(1), 'Teacher 1 score', pg_temp.u(30)::text || '/original.pdf');
insert into t_kv select 'p6', storage_path from public.documents where added_by_student = pg_temp.u(6) and copy_kind is null;
insert into t_kv values ('bytes_1_before', public.storage_owner_bytes(pg_temp.u(1))::text);

select pg_temp.as_user(9);
select pg_temp.chk('21 a student whose teacher''s plan is full is refused with the score cap''s limit_reached', $q$
    select e ->> 'state' = 'P0001' and e ->> 'message' = 'limit_reached'
       and (e ->> 'detail')::jsonb @> '{"code":"limit_reached","metric":"cloud_scores","limit":3}'
    from (select pg_temp.error_of($s$select public.student_add_score('Over the plan')$s$) e) x$q$);

select pg_temp.as_server();
select pg_temp.chk('22 the refused add left teacher 8 with their 3 scores and nothing added by student 9', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(8)) = 3
       and not exists (select 1 from public.documents where added_by_student = pg_temp.u(9))$q$);

select pg_temp.as_user(7);
select pg_temp.chk('23 a student adds 20 scores', $q$
    select count(*) = 20 from generate_series(1, 20) g, lateral public.student_add_score('Added ' || g)$q$);

select pg_temp.as_server();
insert into t_kv select 'p7', min(storage_path) from public.documents where added_by_student = pg_temp.u(7) and copy_kind is null;
select pg_temp.chk('24 the student has 20 active added originals and 20 edit copies', $q$
    select (select count(*) from public.documents where added_by_student = pg_temp.u(7) and copy_kind is null and archived_at is null) = 20
       and (select count(*) from public.assignments s join public.documents d on d.id = s.document_id
            where s.student_user_id = pg_temp.u(7) and d.copy_kind = 'student' and s.access = 'edit') = 20$q$);

select pg_temp.as_user(7);
select pg_temp.chk('25 the 21st add is refused with student_add_limit_reached, limit 20', $q$
    select e ->> 'state' = 'P0001' and e ->> 'message' = 'student_add_limit_reached'
       and (e ->> 'detail')::jsonb = '{"code":"student_add_limit_reached","limit":20}'
    from (select pg_temp.error_of($s$select public.student_add_score('Twenty-first')$s$) e) x$q$);

select pg_temp.as_server();
select pg_temp.chk('26 copies never count: 20 copies beside 20 originals, and the refused add left no original or copy', $q$
    select (select count(*) from public.documents where added_by_student = pg_temp.u(7) and copy_kind is null) = 20
       and (select count(*) from public.documents d join public.assignments s on s.document_id = d.id
            where s.student_user_id = pg_temp.u(7) and d.copy_kind = 'student') = 20
       and not exists (select 1 from public.documents where title = 'Twenty-first')$q$);
update public.documents set archived_at = now()
where id = (select id from public.documents where added_by_student = pg_temp.u(7) and copy_kind is null
            and storage_path <> (select v from t_kv where k = 'p7') order by id limit 1);

select pg_temp.as_user(7);
select pg_temp.chk('27 archiving one of the 20 frees a slot: the next add succeeds', $q$
    select count(*) = 1 from public.student_add_score('After archive')$q$);
select pg_temp.chk('28 the add after that is refused again with student_add_limit_reached', $q$
    select pg_temp.error_of($s$select public.student_add_score('Over again')$s$) ->> 'message' = 'student_add_limit_reached'$q$);

select pg_temp.as_user(2);
select pg_temp.chk('29 the cap is per student: another student of the same teacher still adds', $q$
    select count(*) = 1 from public.student_add_score('Second score')$q$);

select pg_temp.as_server();
select pg_temp.chk('30 the cap trigger function is not executable by anon or authenticated', $q$
    select not has_function_privilege('anon', 'public.documents_enforce_student_add_cap()', 'execute')
       and not has_function_privilege('authenticated', 'public.documents_enforce_student_add_cap()', 'execute')$q$);

select pg_temp.as_user(2);
select pg_temp.chk('31 the student uploads the PDF of a score they added, as the client''s upsert', $q$
    with ins as (
        insert into storage.objects (bucket_id, name, owner, metadata)
        select 'scores', storage_path, pg_temp.u(2), '{"size":1234}'::jsonb from t_add
        on conflict (bucket_id, name collate "C") where archived_at is null do update set metadata = excluded.metadata
        returning 1)
    select count(*) = 1 from ins$q$);
select pg_temp.chk('32 a second upload is refused (42501), as a plain insert and as an upsert', $q$
    select pg_temp.refused_with(pg_temp.put((select storage_path from t_add), 99, 2, false), '42501')
       and pg_temp.refused_with(pg_temp.put((select storage_path from t_add), 99, 2, true), '42501')$q$);
select pg_temp.chk('33 an upload is refused (42501) to the teacher''s score, another student''s added score, another file name and the copy''s folder', $q$
    select pg_temp.refused_with(pg_temp.put(pg_temp.u(30)::text || '/original.pdf', 99, 2, true), '42501')
       and pg_temp.refused_with(pg_temp.put((select v from t_kv where k = 'p7'), 99, 2, true), '42501')
       and pg_temp.refused_with(pg_temp.put((select original_id::text || '/pre-import-original.pdf' from t_add), 99, 2, true), '42501')
       and pg_temp.refused_with(pg_temp.put((select copy_id::text || '/original.pdf' from t_add), 99, 2, true), '42501')$q$);
select set_config('storage.allow_delete_query', 'true', true);
select pg_temp.chk('34 the student''s update and delete of the uploaded object change no row', $q$
    with upd as (
        update storage.objects set metadata = '{"size":1}'::jsonb
        where bucket_id = 'scores' and name = (select storage_path from t_add) returning 1),
    del as (
        delete from storage.objects
        where bucket_id = 'scores' and name = (select storage_path from t_add) returning 1)
    select (select count(*) from upd) = 0 and (select count(*) from del) = 0$q$);
select set_config('storage.allow_delete_query', '', true);

select pg_temp.as_user_at(6, floor(extract(epoch from now()))::bigint - 3600);
select pg_temp.chk('35 a student whose token predates the end of their sessions cannot upload to their added score (42501)', $q$
    select pg_temp.refused_with(pg_temp.put((select v from t_kv where k = 'p6'), 99, 6, true), '42501')$q$);

select pg_temp.as_server();
select pg_temp.chk('36 one object, still 1234 bytes, billed to the teacher and not the student', $q$
    select (select count(*) from storage.objects where bucket_id = 'scores'
            and name in ((select storage_path from t_add), (select v from t_kv where k = 'p7'), (select v from t_kv where k = 'p6'), pg_temp.u(30)::text || '/original.pdf')) = 1
       and (select metadata ->> 'size' from storage.objects where bucket_id = 'scores' and name = (select storage_path from t_add)) = '1234'
       and public.storage_owner_bytes(pg_temp.u(1)) = (select v::bigint from t_kv where k = 'bytes_1_before') + 1234
       and public.storage_owner_bytes(pg_temp.u(2)) = 0$q$);
select pg_temp.chk('37 anon has no execute on the upload check; authenticated and service_role do', $q$
    select not has_function_privilege('anon', 'public.student_can_upload_added_score(text)', 'execute')
       and has_function_privilege('authenticated', 'public.student_can_upload_added_score(text)', 'execute')
       and has_function_privilege('service_role', 'public.student_can_upload_added_score(text)', 'execute')$q$);

-- t_add: student 2's uploaded add. 'Second score': student 2's add with no
-- object. 'Third score': a fresh add for the refusals by other callers.
select pg_temp.as_server();
insert into t_kv select 'second', id::text from public.documents where added_by_student = pg_temp.u(2) and title = 'Second score' and copy_kind is null;
insert into t_kv select 'second_path', storage_path from public.documents where id = (select v::uuid from t_kv where k = 'second');
insert into t_kv select 'second_copy', id::text from public.documents where copy_of = (select v::uuid from t_kv where k = 'second');
insert into t_kv select 'p7_cancel', min(id::text) from public.documents where added_by_student = pg_temp.u(7) and copy_kind is null and archived_at is null;

select pg_temp.as_user(2);
insert into t_kv select 'third', original_id::text from public.student_add_score('Third score');
select pg_temp.chk('38 finishing an add with no uploaded object is refused (55000)', $q$
    select e ->> 'state' = '55000' and e ->> 'message' = 'upload the score before finishing it'
    from (select pg_temp.error_of(format('select public.student_finish_added_score(%L, 3)', (select v from t_kv where k = 'second'))) e) x$q$);
select pg_temp.chk('39 finishing with 0 or null pages is refused (22023)', $q$
    select pg_temp.refused_with(format('select public.student_finish_added_score(%L, 0)', (select original_id from t_add)), '22023')
       and pg_temp.refused_with(format('select public.student_finish_added_score(%L, null)', (select original_id from t_add)), '22023')$q$);
select pg_temp.chk('40 finishing the uploaded add with 3 pages succeeds', $q$
    select pg_temp.error_of(format('select public.student_finish_added_score(%L, 3)', (select original_id from t_add))) is null$q$);
select pg_temp.chk('41 a second finish is refused (55000) as already finished', $q$
    select e ->> 'state' = '55000' and e ->> 'message' = 'this score is already finished'
    from (select pg_temp.error_of(format('select public.student_finish_added_score(%L, 5)', (select original_id from t_add))) e) x$q$);
select pg_temp.chk('42 cancelling the uploaded add is refused (55000)', $q$
    select e ->> 'state' = '55000' and e ->> 'message' = 'an uploaded score cannot be cancelled'
    from (select pg_temp.error_of(format('select public.student_cancel_added_score(%L)', (select original_id from t_add))) e) x$q$);
select pg_temp.chk('43 cancelling the add with no object succeeds', $q$
    select pg_temp.error_of(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'second'))) is null$q$);
select pg_temp.chk('44 a second cancel of it is refused (42501)', $q$
    select pg_temp.refused_with(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'second')), '42501')$q$);
select pg_temp.chk('45 an upload to the cancelled add''s path is refused (42501)', $q$
    select pg_temp.refused_with(pg_temp.put((select v from t_kv where k = 'second_path'), 99, 2, true), '42501')$q$);

select pg_temp.as_server();
select pg_temp.chk('46 the finished add has 3 pages on the original and the student''s copy; the refused cancel left original, copy, assignment and object', $q$
    select (select page_count from public.documents where id = (select original_id from t_add)) = 3
       and (select page_count from public.documents where id = (select copy_id from t_add)) = 3
       and exists (select 1 from public.assignments where document_id = (select copy_id from t_add) and student_user_id = pg_temp.u(2))
       and exists (select 1 from storage.objects where bucket_id = 'scores' and name = (select storage_path from t_add))$q$);
select pg_temp.chk('47 the cancel removed the original, the copy, its assignment and memberships, and left no object', $q$
    select not exists (select 1 from public.documents where id in ((select v::uuid from t_kv where k = 'second'), (select v::uuid from t_kv where k = 'second_copy')))
       and not exists (select 1 from public.documents where copy_of = (select v::uuid from t_kv where k = 'second'))
       and not exists (select 1 from public.assignments where document_id = (select v::uuid from t_kv where k = 'second_copy'))
       and not exists (select 1 from public.document_members where document_id in ((select v::uuid from t_kv where k = 'second'), (select v::uuid from t_kv where k = 'second_copy')))
       and not exists (select 1 from storage.objects where bucket_id = 'scores' and name = (select v from t_kv where k = 'second_path'))$q$);

select pg_temp.as_user(7);
select pg_temp.chk('48 a student at the 20 cap cancels a pending add', $q$
    select pg_temp.error_of(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'p7_cancel'))) is null$q$);
select pg_temp.chk('49 the cancel freed the slot: the next add succeeds', $q$
    select count(*) = 1 from public.student_add_score('After cancel')$q$);

select pg_temp.as_user(1);
select pg_temp.chk('50 the teacher is refused finish and cancel (42501)', $q$
    select pg_temp.refused_with(format('select public.student_finish_added_score(%L, 2)', (select v from t_kv where k = 'third')), '42501')
       and pg_temp.refused_with(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'third')), '42501')$q$);

select pg_temp.as_user(7);
select pg_temp.chk('51 another student of the same teacher is refused finish and cancel (42501)', $q$
    select pg_temp.refused_with(format('select public.student_finish_added_score(%L, 2)', (select v from t_kv where k = 'third')), '42501')
       and pg_temp.refused_with(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'third')), '42501')$q$);

select pg_temp.as_anon();
select pg_temp.chk('52 anon is refused finish and cancel (42501)', $q$
    select pg_temp.refused_with(format('select public.student_finish_added_score(%L, 2)', (select v from t_kv where k = 'third')), '42501')
       and pg_temp.refused_with(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'third')), '42501')$q$);

select pg_temp.as_user_at(6, floor(extract(epoch from now()))::bigint - 3600);
select pg_temp.chk('53 a student whose token predates the end of their sessions is refused cancel (42501)', $q$
    select pg_temp.refused_with(format('select public.student_cancel_added_score(%L)', split_part((select v from t_kv where k = 'p6'), '/', 1)), '42501')$q$);

select pg_temp.as_server();
select pg_temp.chk('54 the refused calls left the third add''s original, copy and assignment unchanged and unfinished', $q$
    select (select count(*) from public.documents where id = (select v::uuid from t_kv where k = 'third') and page_count is null) = 1
       and (select count(*) from public.documents d join public.assignments s on s.document_id = d.id
            where d.copy_of = (select v::uuid from t_kv where k = 'third') and d.page_count is null and s.student_user_id = pg_temp.u(2)) = 1
       and exists (select 1 from public.documents where id = split_part((select v from t_kv where k = 'p6'), '/', 1)::uuid)$q$);
select pg_temp.chk('55 anon has no execute on finish or cancel; authenticated and service_role do; nobody but the server runs the lock helper', $q$
    select not has_function_privilege('anon', 'public.student_finish_added_score(uuid, int)', 'execute')
       and not has_function_privilege('anon', 'public.student_cancel_added_score(uuid)', 'execute')
       and has_function_privilege('authenticated', 'public.student_finish_added_score(uuid, int)', 'execute')
       and has_function_privilege('authenticated', 'public.student_cancel_added_score(uuid)', 'execute')
       and has_function_privilege('service_role', 'public.student_finish_added_score(uuid, int)', 'execute')
       and has_function_privilege('service_role', 'public.student_cancel_added_score(uuid)', 'execute')
       and not has_function_privilege('anon', 'public.student_lock_added_score(uuid)', 'execute')
       and not has_function_privilege('authenticated', 'public.student_lock_added_score(uuid)', 'execute')$q$);

-- The order Storage persists an upload in: the student's probe passes and is
-- rolled back, the student cancels the add, and only then does Storage write
-- the object on its own connection, with no caller.
insert into t_kv select 'third_path', storage_path from public.documents where id = (select v::uuid from t_kv where k = 'third');
select pg_temp.as_user(2);
select pg_temp.chk('56 Storage''s signed-in probe of the third add''s upload passes', $q$
    select pg_temp.probe(pg_temp.put((select v from t_kv where k = 'third_path'), 99, 2, false))$q$);
select pg_temp.chk('57 the student cancels the third add after that probe', $q$
    select pg_temp.error_of(format('select public.student_cancel_added_score(%L)', (select v from t_kv where k = 'third'))) is null$q$);
-- Each write runs in its own statement: a statement does not see rows that a
-- function it calls writes, so the checks read storage.objects afterwards.
select pg_temp.as_server();
insert into t_kv select 'put_third', coalesce(pg_temp.error_of(pg_temp.put((select v from t_kv where k = 'third_path'), 99, 2, false))::text, 'ok');
insert into t_kv select 'put_p6', coalesce(pg_temp.error_of(pg_temp.put((select v from t_kv where k = 'p6'), 99, 6, false))::text, 'ok');
select pg_temp.chk('58 Storage''s own write of that upload, with no caller, is refused (storage_folder_gone) and lands nothing', $q$
    select e ->> 'state' = '42501' and e ->> 'message' = 'storage_folder_gone'
       and not exists (select 1 from storage.objects where bucket_id = 'scores' and name = (select v from t_kv where k = 'third_path'))
    from (select v::jsonb from t_kv where k = 'put_third' and v <> 'ok') x(e)$q$);
select pg_temp.chk('59 Storage''s own write of a live pending add''s upload still lands', $q$
    select (select v from t_kv where k = 'put_p6') = 'ok'
       and exists (select 1 from storage.objects where bucket_id = 'scores' and name = (select v from t_kv where k = 'p6'))$q$);

insert into t_kv values ('no_doc_path', gen_random_uuid()::text || '/original.pdf');
select pg_temp.as_user(2);
-- A non-UUID folder may fail scores_insert's uuid cast (22P02) before the
-- name policy refuses it: policy order is not fixed.
select pg_temp.chk('60 an upload is refused to a folder with no document (42501), the student''s own id (42501) and a non-UUID folder', $q$
    select pg_temp.refused_with(pg_temp.put((select v from t_kv where k = 'no_doc_path'), 99, 2, true), '42501')
       and pg_temp.refused_with(pg_temp.put(pg_temp.u(2)::text || '/original.pdf', 99, 2, true), '42501')
       and pg_temp.error_of(pg_temp.put('not-a-uuid/original.pdf', 99, 2, true)) is not null$q$);

select pg_temp.as_server();
insert into storage.objects (bucket_id, name, owner, metadata)
values ('scores', pg_temp.u(30)::text || '/original.pdf', pg_temp.u(1), '{"size":500}'::jsonb);

select pg_temp.as_user(2);
select set_config('storage.allow_delete_query', 'true', true);
select pg_temp.chk('61 the student''s upsert onto the teacher''s uploaded score is refused (42501); their update and delete of it change no row', $q$
    with upd as (
        update storage.objects set metadata = '{"size":1}'::jsonb
        where bucket_id = 'scores' and name = pg_temp.u(30)::text || '/original.pdf' returning 1),
    del as (
        delete from storage.objects
        where bucket_id = 'scores' and name = pg_temp.u(30)::text || '/original.pdf' returning 1)
    select pg_temp.refused_with(pg_temp.put(pg_temp.u(30)::text || '/original.pdf', 99, 2, true), '42501')
       and (select count(*) from upd) = 0 and (select count(*) from del) = 0$q$);
select set_config('storage.allow_delete_query', '', true);

select pg_temp.as_server();
select pg_temp.chk('62 the refused writes landed nothing and left the teacher''s object at 500 bytes', $q$
    select not exists (select 1 from storage.objects where bucket_id = 'scores'
                       and name in ((select v from t_kv where k = 'no_doc_path'), pg_temp.u(2)::text || '/original.pdf', 'not-a-uuid/original.pdf'))
       and (select metadata ->> 'size' from storage.objects where bucket_id = 'scores' and name = pg_temp.u(30)::text || '/original.pdf') = '500'$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
