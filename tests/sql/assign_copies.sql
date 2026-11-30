-- Behaviour proof for 20261130120000_assign_copies.sql (#342, part 2 of the
-- #178 plan): assign_copies, copies outside the cloud-score cap (trigger,
-- lapse, restore and library rows), unassigning a copy, and moving a copy
-- onto its own PDF before its original is replaced.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migrations.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/assign_copies.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b10000-0c0b-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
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
create function pg_temp.sees(p_bucket text, p_name text) returns boolean language sql as $f$
select exists (select 1 from storage.objects o where o.bucket_id = p_bucket and o.name = p_name) $f$;
-- Storage's last caller check: the overwrite runs as the caller in a
-- savepoint that is then rolled back, before Storage writes the object itself.
create function pg_temp.probe_overwrite(p_name text) returns boolean language plpgsql as $f$
begin
update storage.objects set metadata = '{"size": 200, "mimetype": "application/pdf"}', version = gen_random_uuid()::text
where bucket_id = 'scores' and name = p_name;
raise exception 'probe' using errcode = 'P0001';
exception when sqlstate 'P0001' then return true;
end $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;
create temp table t_ids (name text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role;
create function pg_temp.id(p text) returns uuid language sql as $f$ select id from t_ids where name = p $f$;
grant execute on function pg_temp.id(text) to anon, authenticated, service_role;

insert into auth.users (id, email)
select pg_temp.u(n), 'assign-' || n || '@copies.test' from generate_series(1, 2) n;
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'assign-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 7) n;
-- Teacher 1 is on Free (3 cloud scores, 0 students). Its four roster rows are
-- seeded as the server: the state a teacher who lapsed from a paid plan is in.
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), case when n = 7 then pg_temp.u(2) else pg_temp.u(1) end, pg_temp.u(n),
    'Student ' || n, null, 'code', 'assign_student_' || n, now()
from generate_series(3, 7) n;

\ir ../../supabase/migrations/20261128120000_document_copies.sql
\ir ../../supabase/migrations/20261130120000_assign_copies.sql
\ir ../../supabase/migrations/20261130120000_assign_copies.sql

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(10)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}');
insert into public.annotations (id, document_id, page, kind, color, payload, created_by, deleted_at) values
(pg_temp.u(20), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(1), null),
(pg_temp.u(21), pg_temp.u(10), 1, 'stroke', '#f00', '{"pts":[1,1,1],"w":0.02}', pg_temp.u(1), null),
(pg_temp.u(22), pg_temp.u(10), 0, 'stroke', '#0f0', '{"pts":[2,2,1],"w":0.03}', pg_temp.u(1), now());

select pg_temp.as_user(1);
select pg_temp.allowed('01 a Free teacher assigns "A copy each" to two students, clean', $q$
    insert into t_ids select 'each-' || row_number() over (), x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3), pg_temp.u(4)]) x$q$);
select pg_temp.allowed('02 and to two more students with their marks', $q$
    insert into t_ids select 'marked-' || row_number() over (), x
    from public.assign_copies(pg_temp.u(10), array[pg_temp.u(5), pg_temp.u(6)], 'student', 'view', 'Bars 1-8', null, true) x$q$);

select pg_temp.as_server();
insert into t_ids
select 'copy-' || (a.student_user_id = pg_temp.u(3))::int || (a.student_user_id = pg_temp.u(4))::int
    || (a.student_user_id = pg_temp.u(5))::int || (a.student_user_id = pg_temp.u(6))::int, a.document_id
from public.assignments a join public.documents d on d.id = a.document_id
where d.copy_of = pg_temp.u(10);

select pg_temp.chk('03 four students get four student copies of the original, each on the shared PDF', $q$
    select count(*) = 4 and count(distinct d.id) = 4
       and bool_and(d.copy_kind = 'student' and d.copy_of = pg_temp.u(10) and d.owner_id = pg_temp.u(1)
                    and d.storage_path = pg_temp.u(10)::text || '/original.pdf' and d.title = 'Sonata')
    from public.documents d where d.copy_of = pg_temp.u(10)$q$);
select pg_temp.chk('04 each copy has one assignment and one student member, at the asked access', $q$
    select bool_and(
        (select count(*) from public.assignments a where a.document_id = d.id) = 1
        and (select count(*) from public.document_members m where m.document_id = d.id and m.role <> 'owner') = 1
        and (select m.role from public.document_members m where m.document_id = d.id and m.user_id = pg_temp.u(1)) = 'owner')
       and (select count(*) from public.assignments a join public.documents d2 on d2.id = a.document_id
            where d2.copy_of = pg_temp.u(10) and a.access = 'view' and a.note = 'Bars 1-8') = 2
       and (select count(*) from public.document_members m join public.documents d2 on d2.id = m.document_id
            where d2.copy_of = pg_temp.u(10) and m.role = 'viewer') = 2
    from public.documents d where d.copy_of = pg_temp.u(10)$q$);
select pg_temp.chk('05 copies are clean by default', $q$
    select not exists (select 1 from public.annotations a where a.document_id in (pg_temp.id('copy-1000'), pg_temp.id('copy-0100')))$q$);
select pg_temp.chk('06 with marks, a copy holds exactly the original''s live marks under new ids', $q$
    select bool_and(
        (select array_agg(row(a.page, a.kind, a.color, a.payload::text, a.created_by)::text order by a.page)
         from public.annotations a where a.document_id = c and a.deleted_at is null)
        = (select array_agg(row(a.page, a.kind, a.color, a.payload::text, a.created_by)::text order by a.page)
           from public.annotations a where a.document_id = pg_temp.u(10) and a.deleted_at is null)
        and not exists (select 1 from public.annotations a where a.document_id = c
                        and (a.deleted_at is not null or a.id in (pg_temp.u(20), pg_temp.u(21), pg_temp.u(22)))))
    from unnest(array[pg_temp.id('copy-0010'), pg_temp.id('copy-0001')]) c$q$);
select pg_temp.chk('07 copies do not count: the Free teacher still has one cloud score and no copy is archived', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(1) and archived_at is null and copy_kind is null) = 1
       and (select count(*) from public.documents where owner_id = pg_temp.u(1) and archived_at is null) = 5$q$);

select pg_temp.as_user(1);
select pg_temp.allowed('08 a mark added to the original afterwards', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    values (pg_temp.u(23), pg_temp.u(10), 2, 'stroke', '#00f', '{"pts":[0.3,0.3,1],"w":0.01}', pg_temp.u(1))$q$);
select pg_temp.as_server();
select pg_temp.chk('09 never reaches a copy', $q$
    select (select count(*) from public.annotations a join public.documents d on d.id = a.document_id
            where d.copy_of = pg_temp.u(10)) = 4
       and not exists (select 1 from public.annotations a join public.documents d on d.id = a.document_id
            where d.copy_of = pg_temp.u(10) and a.page = 2)$q$);

select pg_temp.as_user(1);
select pg_temp.chk('10 a student who already holds a copy is skipped', $q$
    select not exists (select 1 from public.assign_copies(pg_temp.u(10), array[pg_temp.u(3)]))
       and (select count(*) from public.documents where copy_of = pg_temp.u(10)) = 4$q$);
select pg_temp.allowed('11 the 2nd and 3rd original still upload on Free', $q$
    insert into public.documents (id, owner_id, title, storage_path) values
    (pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11)::text || '/original.pdf'),
    (pg_temp.u(12), pg_temp.u(1), 'Waltz', pg_temp.u(12)::text || '/original.pdf')$q$);
select pg_temp.refused('12 the 4th original hits limit_reached at the same point as before', $q$
    insert into public.documents (id, owner_id, title, storage_path)
    values (pg_temp.u(13), pg_temp.u(1), 'Minuet', pg_temp.u(13)::text || '/original.pdf')$q$, 'P0001');
select pg_temp.allowed('13 "One shared copy" for three students at the cap', $q$
    insert into t_ids select 'group', x
    from public.assign_copies(pg_temp.u(11), array[pg_temp.u(3), pg_temp.u(4), pg_temp.u(6)], 'group') x$q$);
select pg_temp.as_server();
select pg_temp.chk('14 one group copy with three members', $q$
    select (select count(*) from public.documents where copy_of = pg_temp.u(11)) = 1
       and (select copy_kind from public.documents where id = pg_temp.id('group')) = 'group'
       and (select count(*) from public.assignments where document_id = pg_temp.id('group')) = 3
       and (select count(*) from public.document_members where document_id = pg_temp.id('group') and role = 'editor') = 3$q$);

select pg_temp.as_user(2);
select pg_temp.refused('15 another teacher cannot assign the score', $q$
    select * from public.assign_copies(pg_temp.u(10), array[pg_temp.u(7)])$q$, '42501');
select pg_temp.as_user(1);
select pg_temp.refused('16 a student off the roster is refused', $q$
    select * from public.assign_copies(pg_temp.u(12), array[pg_temp.u(7)])$q$, 'P0002');
select pg_temp.refused('17 assigning from a copy is refused', $q$
    select * from public.assign_copies(pg_temp.id('copy-1000'), array[pg_temp.u(4)])$q$, '22023');
select pg_temp.refused('18 an unknown kind is refused', $q$
    select * from public.assign_copies(pg_temp.u(12), array[pg_temp.u(4)], 'class')$q$, '22023');
select pg_temp.as_user(3);
select pg_temp.refused('19 a student cannot call it', $q$
    select * from public.assign_copies(pg_temp.u(10), array[pg_temp.u(4)])$q$, '42501');

select pg_temp.as_server();
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_assign_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');
select pg_temp.as_user(1);
select pg_temp.allowed('20 on a paid plan the teacher adds a 4th original', $q$
    insert into public.documents (id, owner_id, title, storage_path)
    values (pg_temp.u(13), pg_temp.u(1), 'Minuet', pg_temp.u(13)::text || '/original.pdf')$q$);
select pg_temp.as_server();
update public.subscriptions set status = 'canceled' where stripe_subscription_id = 'sub_assign_1';
select public.apply_free_tier_archival(pg_temp.u(1));
select pg_temp.chk('21 the lapse archives one original down to 3 and no copy', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(1) and copy_kind is null and archived_at is null) = 3
       and (select count(*) from public.documents where owner_id = pg_temp.u(1) and copy_kind is null
            and archived_reason = 'plan_lapse') = 1
       and not exists (select 1 from public.documents where owner_id = pg_temp.u(1) and copy_kind is not null and archived_at is not null)$q$);
select pg_temp.chk('22 on Free, restore finds no slot, because the five copies take none', $q$
    select public.restore_user_plan_archived_scores(pg_temp.u(1)) = 0$q$);
update public.subscriptions set status = 'active' where stripe_subscription_id = 'sub_assign_1';
select pg_temp.chk('23 paying again restores the archived original', $q$
    select public.restore_plan_archived_scores(pg_temp.u(1)) = 1$q$);
select pg_temp.chk('23b and nothing of the teacher stays archived', $q$
    select not exists (select 1 from public.documents where owner_id = pg_temp.u(1) and archived_at is not null)$q$);
update public.subscriptions set status = 'canceled' where stripe_subscription_id = 'sub_assign_1';
update public.documents set archived_at = now(), archived_reason = 'plan_lapse' where id = pg_temp.id('group');
select pg_temp.chk('24 a lapse-archived copy comes back on restore without a slot', $q$
    select public.restore_user_plan_archived_scores(pg_temp.u(1)) = 1$q$);
select pg_temp.chk('24b the restored copy is the group copy', $q$
    select archived_at is null from public.documents where id = pg_temp.id('group')$q$);

select pg_temp.as_user(3);
select pg_temp.allowed('25 the student marks their own copy', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    values (pg_temp.u(30), pg_temp.id('copy-1000'), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(3))$q$);
select pg_temp.as_user(1);
select pg_temp.allowed('26 unassign a student copy', $q$
    select public.unassign_score(pg_temp.id('copy-1000'), pg_temp.u(3))$q$);
select pg_temp.allowed('27 remove one member of the group copy', $q$
    select public.unassign_score(pg_temp.id('group'), pg_temp.u(4))$q$);
select pg_temp.as_server();
select pg_temp.chk('28 unassigning a student copy withdraws access and keeps the copy and the student''s marks', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('copy-1000'))
       and not exists (select 1 from public.assignments where document_id = pg_temp.id('copy-1000'))
       and not exists (select 1 from public.document_members where document_id = pg_temp.id('copy-1000') and user_id = pg_temp.u(3))
       and exists (select 1 from public.annotations where id = pg_temp.u(30) and document_id = pg_temp.id('copy-1000'))$q$);
select pg_temp.chk('29 removing one member of a group copy leaves the copy for the rest', $q$
    select exists (select 1 from public.documents where id = pg_temp.id('group'))
       and (select array_agg(student_user_id order by student_user_id) from public.assignments
            where document_id = pg_temp.id('group')) = array[pg_temp.u(3), pg_temp.u(6)]
       and (select array_agg(user_id order by user_id) from public.document_members
            where document_id = pg_temp.id('group') and role <> 'owner') = array[pg_temp.u(3), pg_temp.u(6)]$q$);

select pg_temp.as_user(1);
select pg_temp.refused('30 a copy cannot be moved onto a file that is not there', $q$
    select public.repoint_copy_pdf(pg_temp.id('copy-0010'))$q$, '22023');
select pg_temp.allowed('31 the teacher copies the shared PDF into the copy''s folder', $q$
    insert into storage.objects (bucket_id, name, owner, metadata)
    values ('scores', pg_temp.id('copy-0010')::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}')$q$);
select pg_temp.as_user(2);
select pg_temp.refused('32 another teacher cannot move the copy', $q$
    select public.repoint_copy_pdf(pg_temp.id('copy-0010'))$q$, '42501');
select pg_temp.as_user(1);
select pg_temp.refused('33 an original is not moved by it', $q$
    select public.repoint_copy_pdf(pg_temp.u(10))$q$, '42501');
select pg_temp.chk('34 the owner moves the copy onto its own file, and again changes nothing', $q$
    select (public.repoint_copy_pdf(pg_temp.id('copy-0010'))).storage_path = pg_temp.id('copy-0010')::text || '/original.pdf'
       and (public.repoint_copy_pdf(pg_temp.id('copy-0010'))).storage_path = pg_temp.id('copy-0010')::text || '/original.pdf'$q$);
select pg_temp.chk('34b moving the copy bumped its revision once, so a reader of its old row re-reads it', $q$
    select content_rev = 1 from public.documents where id = pg_temp.id('copy-0010')$q$);
select pg_temp.chk('35 the original''s other copies stay on the shared file', $q$
    select (select count(*) from public.documents where copy_of = pg_temp.u(10)
            and storage_path = pg_temp.u(10)::text || '/original.pdf') = 3$q$);
select pg_temp.as_user(5);
select pg_temp.chk('36 the student reads the moved copy''s own PDF', $q$
    select exists (select 1 from storage.objects where bucket_id = 'scores'
        and name = pg_temp.id('copy-0010')::text || '/original.pdf')$q$);

select pg_temp.as_user(1);
select pg_temp.chk('37 library rows carry copy_kind for the client''s cap check', $q$
    select count(*) filter (where r ->> 'copy_kind' is null) = 4 and count(*) filter (where r ->> 'copy_kind' is not null) = 5
    from jsonb_array_elements(public.library_documents() -> 'documents') r$q$);

select pg_temp.refused('38 the owner cannot overwrite the original''s PDF while a copy reads it', $q$
    update storage.objects set metadata = '{"size": 200, "mimetype": "application/pdf"}'
    where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf'$q$, '55006');
select pg_temp.as_server();
select pg_temp.chk('39 the refused overwrite left the shared PDF as it was', $q$
    select metadata ->> 'size' = '100' from storage.objects
    where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf'$q$);
select pg_temp.as_user(1);
select pg_temp.allowed('40 the teacher copies the shared PDF into every other copy''s folder', $q$
    insert into storage.objects (bucket_id, name, owner, metadata)
    select 'scores', d.id::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}'
    from public.documents d
    where d.copy_of = pg_temp.u(10) and d.storage_path = pg_temp.u(10)::text || '/original.pdf'$q$);
select pg_temp.chk('41 the teacher moves every other copy onto its own file', $q$
    select count(public.repoint_copy_pdf(d.id)) = 3
    from public.documents d
    where d.copy_of = pg_temp.u(10) and d.storage_path = pg_temp.u(10)::text || '/original.pdf'$q$);
select pg_temp.chk('42 once no copy reads it, the owner can overwrite the original''s PDF', $q$
    with replaced as (
        update storage.objects set metadata = '{"size": 200, "mimetype": "application/pdf"}'
        where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf'
        returning 1
    )
    select count(*) = 1 from replaced$q$);

-- The order Storage persists an upload in: the caller's probe passes and is
-- rolled back, a student is assigned the score, and only then does Storage
-- write the object on its own connection, with no caller.
select pg_temp.as_server();
insert into storage.objects (bucket_id, name, owner, metadata, version) values
('scores', pg_temp.u(12)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}', 'before');
select pg_temp.as_user(1);
select pg_temp.chk('43 Storage''s signed-in probe of an overwrite passes while no copy reads the PDF', $q$
    select pg_temp.probe_overwrite(pg_temp.u(12)::text || '/original.pdf')$q$);
select pg_temp.allowed('44 a student is assigned the score after that probe', $q$
    insert into t_ids select 'late', x from public.assign_copies(pg_temp.u(12), array[pg_temp.u(5)]) x$q$);
select pg_temp.as_server();
select pg_temp.refused('45 Storage''s own write of the overwrite, with no caller, is refused while the late copy reads the PDF', $q$
    update storage.objects set metadata = '{"size": 200, "mimetype": "application/pdf"}', version = 'after'
    where bucket_id = 'scores' and name = pg_temp.u(12)::text || '/original.pdf'$q$, '55006');
select pg_temp.chk('46 the late copy still reads the version its assignment was made on', $q$
    select o.version = 'before' and o.metadata ->> 'size' = '100'
    from public.documents d join storage.objects o on o.bucket_id = 'scores' and o.name = d.storage_path
    where d.id = pg_temp.id('late')$q$);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
