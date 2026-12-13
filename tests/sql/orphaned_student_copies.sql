-- Deleting a student leaves the teacher-owned copy row behind: the assignment
-- and the student's membership cascade away, the library hides a copy the
-- teacher owns, and deleting the original afterwards only nulls copy_of.
-- The hidden copy, and any file it holds, must not survive either order.
--
-- A copy a living student still holds survives the original (copy_of goes
-- null). Unassign still leaves the withdrawn copy. Archiving does not delete it.
--
-- Runs in one transaction and ROLLS BACK.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/orphaned_student_copies.sql
--
-- Proves 20261217120000_delete_orphaned_student_copies.sql. The migration is
-- included twice: once up front (and again, so a rerun is the same), and once
-- after the fixtures that stand in for copies already left behind.
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
set local client_min_messages = warning;
\ir ../../supabase/migrations/20261217120000_delete_orphaned_student_copies.sql
\ir ../../supabase/migrations/20261217120000_delete_orphaned_student_copies.sql
reset client_min_messages;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role, supabase_auth_admin;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b60000-0c0b-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), 'got ' || coalesce(v::text, 'null'));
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
create function pg_temp.listed() returns uuid[] language sql as $f$
select coalesce(array_agg((r ->> 'id')::uuid order by r ->> 'id'), '{}')
from jsonb_array_elements(public.library_documents() -> 'documents') r $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role, supabase_auth_admin;
create temp table t_ids (name text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role, supabase_auth_admin;
create function pg_temp.id(p text) returns uuid language sql as $f$ select id from t_ids where name = p $f$;
grant execute on function pg_temp.id(text) to anon, authenticated, service_role, supabase_auth_admin;
create function pg_temp.repoint(p text) returns void language plpgsql as $f$
begin
    perform public.repoint_copy_pdf(pg_temp.id(p));
end $f$;
grant execute on function pg_temp.repoint(text) to anon, authenticated, service_role, supabase_auth_admin;
select set_config('storage.allow_delete_query', 'true', true);

insert into auth.users (id, aud, role, email)
values (pg_temp.u(1), 'authenticated', 'authenticated', 'orphan-teacher@copies.test'),
       (pg_temp.u(2), 'authenticated', 'authenticated', 'orphan-other@copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'orphan-' || n || '@students.cleffy.app', '{"user_type":"student"}'::jsonb
from generate_series(3, 6) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), case when n = 6 then pg_temp.u(2) else pg_temp.u(1) end, pg_temp.u(n),
       'Student ' || n, null, 'code', 'orphan_student_' || n, now()
from generate_series(3, 6) n;
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_orphan_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically'),
       ('sub_orphan_2', pg_temp.u(2), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(20), pg_temp.u(1), 'Etude', pg_temp.u(20)::text || '/original.pdf'),
(pg_temp.u(30), pg_temp.u(1), 'Waltz', pg_temp.u(30)::text || '/original.pdf'),
(pg_temp.u(40), pg_temp.u(2), 'Prelude', pg_temp.u(40)::text || '/original.pdf'),
(pg_temp.u(50), pg_temp.u(1), 'Nocturne', pg_temp.u(50)::text || '/original.pdf');

select pg_temp.as_user(1);
-- The teacher cannot select a copy they own, so the returned id is stored directly.
insert into t_ids select 's3-sonata', c from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3)]) c;
insert into t_ids select 's4-sonata', c from public.assign_copies(pg_temp.u(10), array[pg_temp.u(4)]) c;
insert into t_ids select 'group-etude', c from public.assign_copies(pg_temp.u(20), array[pg_temp.u(3), pg_temp.u(4)], 'group') c;
insert into t_ids select 's4-waltz', c from public.assign_copies(pg_temp.u(30), array[pg_temp.u(4)]) c;
insert into t_ids select 's5-nocturne', c from public.assign_copies(pg_temp.u(50), array[pg_temp.u(5)]) c;

select pg_temp.as_user(2);
insert into t_ids
select 'other-prelude', c
from public.assign_copies(pg_temp.u(40), array[pg_temp.u(6)]) c;

select pg_temp.as_server();
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(10)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}'),
('scores', pg_temp.u(30)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}'),
('scores', pg_temp.u(50)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}'),
('scores', pg_temp.id('s5-nocturne')::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}');

select pg_temp.as_user(1);
select pg_temp.repoint('s5-nocturne');

select pg_temp.chk('00 the teacher library hides the copies it owns', $q$
    select pg_temp.listed() = array[pg_temp.u(10), pg_temp.u(20), pg_temp.u(30), pg_temp.u(50)]$q$);
select pg_temp.as_user(3);
select pg_temp.chk('00b the student lists the copies they were given and not the original', $q$
    select pg_temp.listed() @> array[pg_temp.id('s3-sonata'), pg_temp.id('group-etude')]
       and not (pg_temp.listed() && array[pg_temp.u(10)])$q$);

select pg_temp.as_server();
update public.managed_students set archived_at = now() where student_user_id = pg_temp.u(3);
select pg_temp.chk('01 archiving a student leaves their copy', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('s3-sonata') and copy_kind = 'student')$q$);
update public.managed_students set archived_at = null where student_user_id = pg_temp.u(3);

select pg_temp.as_user(1);
select public.unassign_score(pg_temp.id('s4-sonata'), pg_temp.u(4));
select pg_temp.as_server();
select pg_temp.chk('02 unassign leaves the withdrawn copy', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('s4-sonata'))
       and not exists (select 1 from public.assignments where document_id = pg_temp.id('s4-sonata'))$q$);

-- The copy on its own file must go with the student, and that file must be
-- queued, without removing the original or its PDF. Retention deletes the
-- auth user as the table owner; GoTrue deletes it as supabase_auth_admin.
-- Both fire the same trigger. The grant is checked below.
select pg_temp.as_server();
delete from auth.users where id = pg_temp.u(5);
select pg_temp.chk('03 deleting the student removes the copy that has its own PDF', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s5-nocturne'))$q$);
select pg_temp.chk('04 that copy''s own file is queued and the original PDF remains', $q$
    select exists (
        select 1 from public.document_storage_cleanup
        where document_id = pg_temp.id('s5-nocturne')
          and storage_path = pg_temp.id('s5-nocturne')::text || '/original.pdf'
          and owner_id = pg_temp.u(1)
          and not held_by_copies
    )
    and exists (select 1 from storage.objects where bucket_id = 'scores' and name = pg_temp.u(50)::text || '/original.pdf')
    and exists (select 1 from storage.objects where bucket_id = 'scores' and name = pg_temp.id('s5-nocturne')::text || '/original.pdf')
    and exists (select 1 from public.documents where id = pg_temp.u(50) and copy_kind is null)$q$);

-- Student, then the score.
delete from auth.users where id = pg_temp.u(3);
select pg_temp.chk('05 deleting the student removes their student copy', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s3-sonata'))$q$);
select pg_temp.chk('06 the original, the other student''s copy and the withdrawn copy stay', $q$
    select exists (select 1 from public.documents where id = pg_temp.u(10) and copy_kind is null)
       and exists (select 1 from public.documents where id = pg_temp.id('s4-waltz') and copy_of = pg_temp.u(30))
       and exists (select 1 from public.documents where id = pg_temp.id('s4-sonata'))$q$);
select pg_temp.chk('07 a group copy stays while another student is still assigned', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('group-etude') and copy_kind = 'group')
       and exists (
           select 1 from public.assignments
           where document_id = pg_temp.id('group-etude') and student_user_id = pg_temp.u(4)
       )$q$);
select pg_temp.chk('08 another teacher''s copy is untouched', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('other-prelude') and copy_of = pg_temp.u(40))$q$);

select pg_temp.as_user(1);
delete from public.documents where id = pg_temp.u(10);
select pg_temp.as_server();
select pg_temp.chk('09 after the student and then the score, that student''s copy is still gone', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s3-sonata'))
       and not exists (select 1 from public.documents where id = pg_temp.u(10))$q$);
select pg_temp.chk('09b deleting the score removes a withdrawn copy nobody holds', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s4-sonata'))$q$);
select pg_temp.chk('10 the original''s PDF is not held by the deleted student''s copy', $q$
    select not exists (
        select 1 from public.documents
        where id = pg_temp.id('s3-sonata')
           or (copy_kind is not null and storage_path = pg_temp.u(10)::text || '/original.pdf' and id = pg_temp.id('s3-sonata'))
    )$q$);

-- Score, then the student. The living student's copy survives the original.
select pg_temp.as_user(1);
delete from public.documents where id = pg_temp.u(30);
select pg_temp.as_server();
select pg_temp.chk('11 deleting the score first keeps the living student''s copy', $q$
    select exists (
        select 1 from public.documents
        where id = pg_temp.id('s4-waltz') and copy_of is null and copy_kind = 'student'
    )
    and exists (
        select 1 from public.document_members
        where document_id = pg_temp.id('s4-waltz') and user_id = pg_temp.u(4) and role <> 'owner'
    )$q$);
select pg_temp.chk('12 the shared PDF stays while that copy remains', $q$
    select exists (select 1 from storage.objects where bucket_id = 'scores' and name = pg_temp.u(30)::text || '/original.pdf')
       and exists (
           select 1 from public.documents
           where id = pg_temp.id('s4-waltz') and storage_path = pg_temp.u(30)::text || '/original.pdf'
       )$q$);

delete from auth.users where id = pg_temp.u(4);
select pg_temp.chk('13 deleting the student after the score removes their copy', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s4-waltz'))$q$);
select pg_temp.chk('14 the last student leaving removes the group copy too', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('group-etude'))$q$);
select pg_temp.chk('15 the shared PDF is no longer held by a copy', $q$
    select not exists (
        select 1 from public.documents
        where copy_kind is not null and storage_path = pg_temp.u(30)::text || '/original.pdf'
    )
    and exists (
        select 1 from public.document_storage_cleanup
        where document_id = pg_temp.u(30) and owner_id = pg_temp.u(1) and not held_by_copies
    )$q$);
select pg_temp.as_user(1);
select pg_temp.chk('16 with no copy left, the owner''s purge can remove the PDF', $q$
    with gone as (
        delete from storage.objects
        where bucket_id = 'scores' and name = pg_temp.u(30)::text || '/original.pdf'
        returning 1
    )
    select (select count(*) from gone) = 1
       and public.finish_document_storage_cleanup(pg_temp.u(30))$q$);

select pg_temp.chk('17 the trigger is security definer, an empty search_path, and executable by GoTrue alone', $q$
    select p.prosecdef
       and p.proconfig @> array['search_path=""']
       and has_function_privilege('supabase_auth_admin', p.oid, 'execute')
       and not has_function_privilege('public', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
       and not has_function_privilege('service_role', p.oid, 'execute')
       and p.proacl is not null
       and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
    from pg_proc p
    where p.oid = 'public.delete_copies_held_only_by_user()'::regprocedure$q$);
select pg_temp.chk('18 one before-delete trigger on auth.users calls it', $q$
    select count(*) = 1
       and bool_and(pg_get_triggerdef(t.oid) like '%BEFORE DELETE%'
                    and t.tgfoid = 'public.delete_copies_held_only_by_user()'::regprocedure)
    from pg_trigger t
    where t.tgrelid = 'auth.users'::regclass
      and not t.tgisinternal
      and t.tgname = 'users_delete_orphan_copies'$q$);
select pg_temp.chk('18b deleting an original drops unheld copies, and clients cannot call that function', $q$
    select p.prosecdef
       and p.proconfig @> array['search_path=""']
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
       and not has_function_privilege('public', p.oid, 'execute')
       and not has_function_privilege('service_role', p.oid, 'execute')
       and (
           select count(*) = 1
              and bool_and(pg_get_triggerdef(t.oid) like '%BEFORE DELETE%FOR EACH ROW%')
           from pg_trigger t
           where t.tgrelid = 'public.documents'::regclass
             and not t.tgisinternal
             and t.tgname = 'documents_note_unheld_copies'
             and t.tgfoid = p.oid
       )
       and (
           select count(*) = 1
              and bool_and(pg_get_triggerdef(t.oid) like '%AFTER DELETE%FOR EACH STATEMENT%')
           from pg_trigger t
           where t.tgrelid = 'public.documents'::regclass
             and not t.tgisinternal
             and t.tgname = 'documents_delete_unheld_copies'
             and t.tgfoid = p.oid
       )
    from pg_proc p
    where p.oid = 'public.delete_unheld_copies_of_original()'::regprocedure$q$);

-- Copies already left behind. Inserted as the table owner: a client cannot
-- insert a copy, and cannot clear copy_of. The cleanup runs when the
-- migration is applied again.
select pg_temp.as_server();
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(70), pg_temp.u(1), 'Gone', pg_temp.u(70)::text || '/original.pdf'),
(pg_temp.u(80), pg_temp.u(1), 'Kept', pg_temp.u(80)::text || '/original.pdf'),
(pg_temp.u(90), pg_temp.u(1), 'Still', pg_temp.u(90)::text || '/original.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(71), pg_temp.u(1), 'Gone', 'ignored', pg_temp.u(70), 'student'),
(pg_temp.u(81), pg_temp.u(1), 'Kept', 'ignored', pg_temp.u(80), 'student'),
(pg_temp.u(91), pg_temp.u(1), 'Still', 'ignored', pg_temp.u(90), 'student');
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(81), pg_temp.u(6), 'editor');
delete from public.documents where id in (pg_temp.u(70), pg_temp.u(80));

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261217120000_delete_orphaned_student_copies.sql
reset client_min_messages;

select pg_temp.chk('19 cleanup removes a copy whose original is gone and that nobody holds', $q$
    select not exists (select 1 from public.documents where id = pg_temp.u(71))$q$);
select pg_temp.chk('20 cleanup keeps a copy a student can still open after the original is gone', $q$
    select exists (
        select 1 from public.documents
        where id = pg_temp.u(81) and copy_of is null and copy_kind = 'student'
    )
    and exists (
        select 1 from public.document_members
        where document_id = pg_temp.u(81) and user_id = pg_temp.u(6) and role = 'editor'
    )$q$);
select pg_temp.chk('21 cleanup keeps a memberless copy whose original still exists', $q$
    select exists (
        select 1 from public.documents
        where id = pg_temp.u(91) and copy_of = pg_temp.u(90) and copy_kind = 'student'
    )
    and exists (select 1 from public.documents where id = pg_temp.u(90) and copy_kind is null)$q$);
select pg_temp.chk('22 cleanup removes the withdrawn copy once its original is gone', $q$
    select not exists (select 1 from public.documents where id = pg_temp.id('s4-sonata'))$q$);
select pg_temp.chk('23 the other teacher''s copy is still there after cleanup', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('other-prelude') and copy_of = pg_temp.u(40))$q$);

-- Account deletion cascades every document the teacher owns in one command.
-- A before-row delete of an unheld copy that the same command also deletes
-- raises "tuple to be updated was already modified" and the account stays.
select pg_temp.as_server();
insert into auth.users (id, aud, role, email) values
(pg_temp.u(7), 'authenticated', 'authenticated', 'orphan-bulk@copies.test'),
(pg_temp.u(8), 'authenticated', 'authenticated', 'orphan-cascade@copies.test');
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(95), pg_temp.u(7), 'Bulk', pg_temp.u(95)::text || '/original.pdf'),
(pg_temp.u(96), pg_temp.u(7), 'Bulk plain', pg_temp.u(96)::text || '/original.pdf'),
(pg_temp.u(98), pg_temp.u(8), 'Cascade', pg_temp.u(98)::text || '/original.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(97), pg_temp.u(7), 'Bulk', 'ignored', pg_temp.u(95), 'student'),
(pg_temp.u(99), pg_temp.u(8), 'Cascade', 'ignored', pg_temp.u(98), 'student');
-- The delete and the read have to be separate statements. One statement sees
-- its own snapshot, so NOT EXISTS would still find the rows it just removed.
create function pg_temp.delete_pair() returns boolean language plpgsql as $f$
declare
    n int;
begin
    delete from public.documents where id in (pg_temp.u(95), pg_temp.u(97));
    get diagnostics n = row_count;
    return n = 2
       and not exists (select 1 from public.documents where id in (pg_temp.u(95), pg_temp.u(97)))
       and exists (select 1 from public.documents where id = pg_temp.u(96) and copy_kind is null)
       and exists (select 1 from public.documents where id = pg_temp.id('other-prelude'));
exception when others then
    raise exception '% %', sqlstate, sqlerrm;
end $f$;
create function pg_temp.delete_teacher() returns boolean language plpgsql as $f$
declare
    n int;
begin
    delete from auth.users where id = pg_temp.u(8);
    get diagnostics n = row_count;
    return n = 1
       and not exists (select 1 from public.documents where owner_id = pg_temp.u(8))
       and exists (select 1 from public.documents where id = pg_temp.u(96) and owner_id = pg_temp.u(7))
       and exists (
           select 1 from public.documents
           where id = pg_temp.id('other-prelude') and copy_of = pg_temp.u(40)
       );
exception when others then
    raise exception '% %', sqlstate, sqlerrm;
end $f$;
grant execute on function pg_temp.delete_pair() to anon, authenticated, service_role, supabase_auth_admin;
grant execute on function pg_temp.delete_teacher() to anon, authenticated, service_role, supabase_auth_admin;
select pg_temp.chk('24 one delete of an original and its unheld copy removes both', $q$
    select pg_temp.delete_pair()$q$);
select pg_temp.chk('25 deleting the teacher cascades an original and its unheld copy', $q$
    select pg_temp.delete_teacher()$q$);

-- Deleting one original with no copy must succeed. The statement trigger
-- clears its queue with a WHERE, because API sessions load safeupdate and
-- refuse a DELETE that has none.
create function pg_temp.delete_one_original() returns boolean language plpgsql as $f$
declare
    n int;
begin
    delete from public.documents where id = pg_temp.u(94);
    get diagnostics n = row_count;
    return n = 1
       and not exists (select 1 from public.documents where id = pg_temp.u(94))
       and exists (select 1 from public.documents where id = pg_temp.u(96) and copy_kind is null);
exception when others then
    raise exception '% %', sqlstate, sqlerrm;
end $f$;
grant execute on function pg_temp.delete_one_original() to anon, authenticated, service_role, supabase_auth_admin;
select pg_temp.as_server();
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(94), pg_temp.u(1), 'Alone', pg_temp.u(94)::text || '/original.pdf');
select pg_temp.chk('26 deleting one original with no copy succeeds', $q$
    select pg_temp.delete_one_original()$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
