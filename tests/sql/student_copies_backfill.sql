-- Behaviour proof for 20261201120000_backfill_assignment_copies.sql (#343,
-- part 3 of the #178 plan): an assigned score becomes a group copy in place,
-- the teacher gets a clean original, and a second run changes nothing.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migration.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/student_copies_backfill.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
-- Seeds assignments on originals, the shape every assignment had before
-- 20261201130000 turned on assignments_only_on_copies.
alter table public.assignments disable trigger assignments_only_on_copies;
select set_config('storage.allow_delete_query', 'true', true);
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b30000-0c0b-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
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

-- A legacy score's own rows, as a count and a checksum per table. The
-- backfill must leave every one of them where it was.
create function pg_temp.fingerprint(p_doc uuid) returns text language sql as $f$
select concat_ws(' ',
    (select count(*) || ':' || coalesce(md5(string_agg(a::text, ',' order by a.id)), '') from public.assignments a where a.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(m::text, ',' order by m.user_id)), '') from public.document_members m where m.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(n::text, ',' order by n.id)), '') from public.annotations n where n.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(s::text, ',' order by s.id)), '') from public.annotation_snapshots s where s.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(p::text, ',' order by p.id)), '') from public.practice_notes p where p.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(f::text, ',' order by f.user_id)), '') from public.document_favorites f where f.document_id = p_doc),
    (select count(*) || ':' || coalesce(md5(string_agg(t::text, ',' order by t.tag_id)), '') from public.document_tags t where t.document_id = p_doc))
$f$;

-- The dry run the PR description carries: what the backfill would touch.
create function pg_temp.dry_run() returns table (legacy_scores bigint, teachers bigint, assignments bigint,
    student_members bigint, annotations bigint, teacher_live_marks bigint, snapshots bigint, practice_notes bigint)
language sql as $f$
with legacy as (
    select d.id, d.owner_id from public.documents d
    where d.copy_kind is null and exists (select 1 from public.assignments a where a.document_id = d.id)
      and not public.account_deletion_pending (d.owner_id)
)
select
    (select count(*) from legacy),
    (select count(distinct owner_id) from legacy),
    (select count(*) from public.assignments a join legacy l on l.id = a.document_id),
    (select count(*) from public.document_members m join legacy l on l.id = m.document_id where m.role <> 'owner'),
    (select count(*) from public.annotations a join legacy l on l.id = a.document_id),
    (select count(*) from public.annotations a join legacy l on l.id = a.document_id where a.created_by = l.owner_id and a.deleted_at is null),
    (select count(*) from public.annotation_snapshots s join legacy l on l.id = s.document_id),
    (select count(*) from public.practice_notes p join legacy l on l.id = p.document_id)
$f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

insert into auth.users (id, email) values (pg_temp.u(1), 'backfill-1@copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'backfill-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 4) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'backfill_student_' || n, now()
from generate_series(3, 4) n;

-- Score 10 was assigned the old way to students 3 and 4; score 11 never was.
insert into public.documents (id, owner_id, title, storage_path, page_count, source_url) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf', 4, 'https://example.test/sonata'),
(pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11)::text || '/original.pdf', 2, null);
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(10)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}');
insert into public.assignments (id, document_id, student_user_id, assigned_by, note, due_at, access) values
(pg_temp.u(30), pg_temp.u(10), pg_temp.u(3), pg_temp.u(1), 'Bars 1-8', '2026-12-05 17:00+00', 'edit'),
(pg_temp.u(31), pg_temp.u(10), pg_temp.u(4), pg_temp.u(1), 'Slow practice', '2026-12-06 17:00+00', 'view');
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(10), pg_temp.u(3), 'editor'), (pg_temp.u(10), pg_temp.u(4), 'viewer')
on conflict (document_id, user_id) do update set role = excluded.role;
insert into public.annotations (id, document_id, page, kind, color, payload, created_by, deleted_at) values
(pg_temp.u(20), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(1), null),
(pg_temp.u(21), pg_temp.u(10), 1, 'stroke', '#f00', '{"pts":[1,1,1],"w":0.02}', pg_temp.u(1), null),
(pg_temp.u(22), pg_temp.u(10), 0, 'stroke', '#0f0', '{"pts":[2,2,1],"w":0.03}', pg_temp.u(1), now()),
(pg_temp.u(23), pg_temp.u(10), 2, 'stroke', '#00f', '{"pts":[1.5,1.5,1],"w":0.04}', pg_temp.u(3), null);
insert into public.annotation_snapshots (id, document_id, captured_on, payload, created_by) values
(pg_temp.u(40), pg_temp.u(10), '2026-11-01', '[]', pg_temp.u(1)),
(pg_temp.u(41), pg_temp.u(10), '2026-11-02', '[{"id":"x"}]', pg_temp.u(3));
insert into public.practice_notes (id, document_id, student_user_id, author_id, body, shared) values
(pg_temp.u(50), pg_temp.u(10), pg_temp.u(3), pg_temp.u(1), 'Watch the left hand', true);
insert into public.library_tags (id, user_id, name) values (pg_temp.u(60), pg_temp.u(1), 'Recital');
insert into public.document_tags (document_id, tag_id) values (pg_temp.u(10), pg_temp.u(60));
insert into public.document_favorites (document_id, user_id) values (pg_temp.u(10), pg_temp.u(1)), (pg_temp.u(10), pg_temp.u(3));

create temp table t_before as
select pg_temp.fingerprint(pg_temp.u(10)) as legacy,
       (select count(*) from public.documents where owner_id = pg_temp.u(1) and archived_at is null and copy_kind is null) as originals,
       (select row(d.title, d.storage_path, d.owner_id)::text from public.documents d where d.id = pg_temp.u(11)) as untouched;

select pg_temp.chk('01 the dry run counts one legacy score with its two assignments, marks, history and note', $q$
    select row(r.*)::text = '(1,1,2,2,4,2,2,1)' from pg_temp.dry_run() r$q$);

-- Teacher 2: score 70 was archived by a plan lapse half a year ago; score 71
-- was assigned the old way to student 5, then assign_copies gave student 6 a
-- copy (72) of it. Teacher 8 is being deleted, with score 80 assigned.
insert into auth.users (id, email) values (pg_temp.u(2), 'backfill-2@copies.test'), (pg_temp.u(8), 'backfill-8@copies.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'backfill-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from unnest(array[5, 6, 9]) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(case when n = 9 then 8 else 2 end), pg_temp.u(n), 'Student ' || n, null, 'code', 'backfill_student_' || n, now()
from unnest(array[5, 6, 9]) n;
insert into public.documents (id, owner_id, title, storage_path, page_count, created_at, updated_at, archived_at, archived_reason) values
(pg_temp.u(70), pg_temp.u(2), 'Stale', pg_temp.u(70)::text || '/original.pdf', 1, now() - interval '200 days', now() - interval '180 days', now() - interval '10 days', 'plan_lapse'),
(pg_temp.u(71), pg_temp.u(2), 'Mixed', pg_temp.u(71)::text || '/original.pdf', 1, now(), now(), null, null),
(pg_temp.u(80), pg_temp.u(8), 'Leaving', pg_temp.u(80)::text || '/original.pdf', 1, now(), now(), null, null);
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind)
values (pg_temp.u(72), pg_temp.u(2), 'Mixed', pg_temp.u(71)::text || '/original.pdf', pg_temp.u(71), 'student');
insert into public.assignments (id, document_id, student_user_id, assigned_by, access) values
(pg_temp.u(73), pg_temp.u(70), pg_temp.u(5), pg_temp.u(2), 'view'),
(pg_temp.u(74), pg_temp.u(71), pg_temp.u(5), pg_temp.u(2), 'edit'),
(pg_temp.u(75), pg_temp.u(72), pg_temp.u(6), pg_temp.u(2), 'edit'),
(pg_temp.u(81), pg_temp.u(80), pg_temp.u(9), pg_temp.u(8), 'edit');
insert into public.account_deletions (user_id, destructive_started_at) values (pg_temp.u(8), now());

create temp table t_teacher2 as
select d.id, d.created_at, d.updated_at, d.archived_at from public.documents d where d.id = pg_temp.u(70);

\ir ../../supabase/migrations/20261201120000_backfill_assignment_copies.sql

create temp table t_after_first as
select (select original_id from public.student_copy_backfill where legacy_id = pg_temp.u(10)) as original,
       (select count(*) from public.documents) as documents,
       (select count(*) from public.annotations) as annotations,
       (select count(*) from public.document_tags) as tags,
       (select count(*) from public.document_favorites) as favorites,
       (select count(*) from public.student_copy_backfill) as audited;
create function pg_temp.n() returns uuid language sql as $f$ select original from t_after_first $f$;
grant execute on function pg_temp.n() to anon, authenticated, service_role;
grant select on t_after_first to anon, authenticated, service_role;

select pg_temp.chk('02 the assigned score is now a group copy of a new original, in place', $q$
    select d.copy_kind = 'group' and d.copy_of = pg_temp.n() and d.copy_source = pg_temp.n()
       and d.storage_path = pg_temp.u(10)::text || '/original.pdf' and d.owner_id = pg_temp.u(1)
    from public.documents d where d.id = pg_temp.u(10)$q$);
select pg_temp.chk('03 its assignments, members, marks, history, notes, tags and favourites are unchanged by count and checksum', $q$
    select pg_temp.fingerprint(pg_temp.u(10)) = (select legacy from t_before)$q$);
select pg_temp.chk('04 both students keep their access and notes on the copy', $q$
    select (select array_agg(row(a.student_user_id, a.access, a.note, a.due_at)::text order by a.id) from public.assignments a where a.document_id = pg_temp.u(10))
         = array[row(pg_temp.u(3), 'edit', 'Bars 1-8', '2026-12-05 17:00+00'::timestamptz)::text,
                 row(pg_temp.u(4), 'view', 'Slow practice', '2026-12-06 17:00+00'::timestamptz)::text]$q$);
select pg_temp.chk('05 the new original is the teacher''s, on the same PDF and provenance, with no students', $q$
    select n.copy_kind is null and n.copy_of is null and n.owner_id = pg_temp.u(1) and n.title = 'Sonata'
       and n.storage_path = pg_temp.u(10)::text || '/original.pdf' and n.page_count = 4
       and n.source_url = 'https://example.test/sonata' and n.archived_at is null
       and not exists (select 1 from public.assignments a where a.document_id = n.id)
       and (select array_agg(m.role) from public.document_members m where m.document_id = n.id) = array['owner']
    from public.documents n where n.id = pg_temp.n()$q$);
select pg_temp.chk('06 the new original holds copies of the teacher''s live marks only, under new ids', $q$
    select (select array_agg(row(a.page, a.color, a.payload::text, a.created_by)::text order by a.page) from public.annotations a where a.document_id = pg_temp.n())
         = (select array_agg(row(a.page, a.color, a.payload::text, a.created_by)::text order by a.page) from public.annotations a
            where a.document_id = pg_temp.u(10) and a.created_by = pg_temp.u(1) and a.deleted_at is null)
       and not exists (select 1 from public.annotations a where a.document_id = pg_temp.n()
                       and (a.deleted_at is not null or a.created_by <> pg_temp.u(1) or a.id in (pg_temp.u(20), pg_temp.u(21))))$q$);
select pg_temp.chk('07 the teacher''s tag and favourite carry over, the student''s favourite does not', $q$
    select (select array_agg(tag_id) from public.document_tags where document_id = pg_temp.n()) = array[pg_temp.u(60)]
       and (select array_agg(user_id) from public.document_favorites where document_id = pg_temp.n()) = array[pg_temp.u(1)]$q$);
select pg_temp.chk('08 the audit table records the backfill', $q$
    select count(*) = 1 and bool_and(b.owner_id = pg_temp.u(1) and b.original_id = pg_temp.n())
    from public.student_copy_backfill b where b.legacy_id = pg_temp.u(10)$q$);
select pg_temp.chk('09 the teacher''s cloud-score count is unchanged, and the never-assigned score is untouched', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(1) and archived_at is null and copy_kind is null) = (select originals from t_before)
       and (select row(d.title, d.storage_path, d.owner_id)::text from public.documents d where d.id = pg_temp.u(11)) = (select untouched from t_before)
       and (select copy_kind from public.documents where id = pg_temp.u(11)) is null$q$);
create temp table t_originals as select legacy_id, original_id from public.student_copy_backfill;
grant select on t_originals to anon, authenticated, service_role;
create function pg_temp.original_of(p_legacy uuid) returns uuid language sql as $f$
    select original_id from t_originals where legacy_id = p_legacy $f$;
grant execute on function pg_temp.original_of(uuid) to anon, authenticated, service_role;

select pg_temp.chk('09a an original backfilled from a lapsed score keeps its plan-lapse archive and its place by recency', $q$
    select n.archived_reason = 'plan_lapse' and n.archived_at = t.archived_at
       and n.created_at = t.created_at and n.updated_at = t.updated_at
    from public.documents n, t_teacher2 t where n.id = pg_temp.original_of(pg_temp.u(70))$q$);
select pg_temp.chk('09b a copy assign_copies took from a legacy score now belongs to the teacher''s new original, in place', $q$
    select d.copy_of = pg_temp.original_of(pg_temp.u(71)) and d.copy_kind = 'student'
       and d.storage_path = pg_temp.u(71)::text || '/original.pdf'
       and (select array_agg(a.id) from public.assignments a where a.document_id = d.id) = array[pg_temp.u(75)]
    from public.documents d where d.id = pg_temp.u(72)$q$);
select pg_temp.chk('09c a teacher whose account is being deleted is left alone, and the others are backfilled', $q$
    select (select copy_kind is null from public.documents where id = pg_temp.u(80))
       and not exists (select 1 from public.student_copy_backfill where owner_id = pg_temp.u(8))
       and (select count(*) = 3 from public.student_copy_backfill where owner_id in (pg_temp.u(1), pg_temp.u(2)))$q$);

select pg_temp.chk('10 the dry run finds nothing left to backfill', $q$
    select r.legacy_scores = 0 from pg_temp.dry_run() r$q$);

\ir ../../supabase/migrations/20261201120000_backfill_assignment_copies.sql

select pg_temp.chk('11 a second run changes no count and no checksum', $q$
    select (select count(*) from public.documents) = t.documents
       and (select count(*) from public.annotations) = t.annotations
       and (select count(*) from public.document_tags) = t.tags
       and (select count(*) from public.document_favorites) = t.favorites
       and (select count(*) from public.student_copy_backfill) = t.audited
       and (select original_id from public.student_copy_backfill where legacy_id = pg_temp.u(10)) = t.original
       and pg_temp.fingerprint(pg_temp.u(10)) = (select legacy from t_before)
    from t_after_first t$q$);
select pg_temp.chk('12 the backfill function itself reports no work on a rerun', $q$
    select public.backfill_assignment_copies() = 0$q$);

select pg_temp.as_user(3);
select pg_temp.chk('13 a student still reads the copy and its PDF', $q$
    select public.document_role(pg_temp.u(10)) = 'editor'
       and exists (select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.chk('14 a student cannot see the teacher''s new original', $q$
    select public.document_role(pg_temp.n()) is null
       and not exists (select 1 from public.documents d where d.id = pg_temp.n())$q$);

select pg_temp.as_user(2);
select pg_temp.chk('14a assigning the new original to students who hold its legacy or assigned copies issues none', $q$
    select count(*) = 0 from public.assign_copies(pg_temp.original_of(pg_temp.u(71)), array[pg_temp.u(5), pg_temp.u(6)])$q$);

select pg_temp.as_server();
select public.restore_user_plan_archived_scores(pg_temp.u(2));
select pg_temp.chk('14b renewing restores the original backfilled from a lapsed score', $q$
    select archived_at is null and archived_reason is null from public.documents where id = pg_temp.original_of(pg_temp.u(70))$q$);

select pg_temp.as_user(1);
select pg_temp.chk('15 the teacher reads the new original''s PDF', $q$
    select public.document_role(pg_temp.n()) = 'owner'
       and exists (select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.refused('16 a client cannot insert a score on another folder''s PDF', $q$
    insert into public.documents (id, owner_id, title, storage_path)
    values (pg_temp.u(12), pg_temp.u(1), 'Borrowed', pg_temp.u(11)::text || '/original.pdf')$q$, '42501');
select pg_temp.as_server();
select pg_temp.refused('17 the PDF the new original reads cannot be overwritten through the copy', $q$
    update storage.objects set metadata = '{"size": 200, "mimetype": "application/pdf"}'
    where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf'$q$, '55006');

-- The teacher deletes the group copy: its folder is cleaned, but the PDF the
-- new original reads is held.
delete from public.documents where id = pg_temp.u(10);
select pg_temp.as_user(1);
delete from storage.objects where bucket_id = 'scores' and name like pg_temp.u(10)::text || '/%';
select pg_temp.chk('18 after the copy is deleted, the teacher''s removal of the shared PDF is skipped and they still read it', $q$
    select exists (select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.chk('19a the copy''s cleanup finishes as far as it can', $q$
    select public.finish_document_storage_cleanup(pg_temp.u(10))$q$);
select pg_temp.chk('19 the copy''s cleanup is held while the original reads its PDF', $q$
    select held_by_copies from public.document_storage_cleanup where document_id = pg_temp.u(10)$q$);

select pg_temp.as_server();
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.n()::text || '/original.pdf', pg_temp.u(1), '{"size": 120, "mimetype": "application/pdf"}');
select pg_temp.as_user(1);
select public.commit_pdf_replacement(pg_temp.n(), (select content_rev from public.documents where id = pg_temp.n()));
select pg_temp.chk('20 replacing the new original''s PDF releases the held folder for the sweep', $q$
    select not held_by_copies from public.document_storage_cleanup where document_id = pg_temp.u(10)$q$);
select pg_temp.chk('20a and its owner can now remove the old PDF', $q$
    with gone as (delete from storage.objects where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf' returning 1)
    select count(*) = 1 from gone$q$);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
