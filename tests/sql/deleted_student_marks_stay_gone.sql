-- Behaviour proof for 20270114120000_deleted_student_marks_stay_gone.sql: once
-- Delete student has emptied a mark, no client write puts its content back,
-- revives it or stores it in a lesson history day, and no such write is an
-- error. Other people's marks, and a mark that only looks emptied, behave as
-- before.
--
-- The student's marks: 20 a stroke, 21 a text, 22 erased by the teacher before
-- the deletion, 23 erased and compacted before it (named only by a history
-- day), 24 on another score. The races between sessions are in
-- tests/sql/deleted_student_marks_race.sql.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migration.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/deleted_student_marks_stay_gone.sql
--
-- Every row should read `t`; the last line is `failures | total`. With
-- -v without_migration=1 the migration is not applied, which on a database
-- that does not have it shows what fails without it.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0de1e7e-0114-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.allowed(p_name text, p_sql text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, true, null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, false, 'no error raised');
exception when others then insert into t_results values (p_name, sqlstate = p_state, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated', 'iat', extract(epoch from now())::bigint)::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;

create function pg_temp.ink(p_kind text) returns jsonb language sql immutable as $f$
select case when p_kind = 'text' then '{"x":0.1,"y":0.1,"size":0.02,"text":"SECRET"}'::jsonb else '{"pts":[0.777,0.1,0.5],"w":0.005}'::jsonb end $f$;
create function pg_temp.empty(p_kind text) returns jsonb language sql immutable as $f$
select case when p_kind = 'text' then '{"x":0,"y":0,"size":0.01,"text":""}'::jsonb else '{"pts":[0,0,0],"w":0.001}'::jsonb end $f$;
create function pg_temp.holds(p text) returns boolean language sql immutable as $f$ select p ~ 'SECRET|0\.777' $f$;
-- A mark as a client sends it, to insert_annotations_batch or in a history day.
create function pg_temp.sent(n int, p_kind text, p_by int, p_doc int default 10) returns jsonb language sql immutable as $f$
select jsonb_build_object('id', pg_temp.u(n), 'document_id', pg_temp.u(p_doc), 'page', 0, 'kind', p_kind, 'color', '#000',
    'payload', pg_temp.ink(p_kind), 'created_by', pg_temp.u(p_by), 'created_at', '2026-01-02T00:00:00Z') $f$;
create function pg_temp.drawn(n int, p_kind text, p_by uuid) returns jsonb language sql immutable as $f$
select jsonb_build_object('id', pg_temp.u(n), 'docId', pg_temp.u(10), 'page', 0, 'kind', p_kind, 'color', '#000',
    'payload', pg_temp.ink(p_kind), 'createdBy', p_by, 'deletedAt', null) $f$;
create function pg_temp.gone(n int) returns boolean language sql stable security definer as $f$
select count(*) = 1 and bool_and(a.deleted_at is not null and a.payload = pg_temp.empty(a.kind)) from public.annotations a where a.id = pg_temp.u(n) $f$;
create function pg_temp.seq(n int) returns bigint language sql stable security definer as $f$ select seq from public.annotations where id = pg_temp.u(n) $f$;
create temp table t_seq (label text primary key, n bigint);
grant all on t_seq to anon, authenticated, service_role;
create function pg_temp.was(p text) returns bigint language sql stable as $f$ select n from t_seq where label = p $f$;
-- The last live message about a mark.
create function pg_temp.told(n int) returns jsonb language sql stable security definer as $f$
select m.payload from realtime.messages m
where m.topic = public.document_db_topic(pg_temp.u(10)) and m.payload #>> '{record,id}' = pg_temp.u(n)::text
order by (m.payload #>> '{record,seq}')::bigint desc limit 1 $f$;
create function pg_temp.day(p_on date) returns jsonb language sql stable security definer as $f$
select s.payload from public.annotation_snapshots s where s.document_id = pg_temp.u(10) and s.captured_on = p_on $f$;
create function pg_temp.ids(p jsonb) returns text[] language sql immutable as $f$
select array_agg(right(e ->> 'id', 2) order by ord) from jsonb_array_elements(p) with ordinality t(e, ord) $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

\if :{?without_migration}
\else
\ir ../../supabase/migrations/20270114120000_deleted_student_marks_stay_gone.sql
\ir ../../supabase/migrations/20270114120000_deleted_student_marks_stay_gone.sql
\endif

-- Teacher 1 and fellow editor 2; students 3 (to be deleted) and 4; stranger 5.
insert into auth.users (id, email) select pg_temp.u(n), 'ink-' || n || '@stay-gone.test' from unnest(array[1, 2, 5]) n;
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'stay-gone-' || n || '@students.cleffy.app', '{"user_type":"student"}'
from generate_series(3, 4) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'stay_gone_' || n, now()
from generate_series(3, 4) n;
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11)::text || '/original.pdf');
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(10), pg_temp.u(2), 'editor'), (pg_temp.u(10), pg_temp.u(3), 'editor'), (pg_temp.u(10), pg_temp.u(4), 'editor'),
(pg_temp.u(11), pg_temp.u(3), 'editor');
insert into public.annotations (id, document_id, page, kind, color, payload, created_by, deleted_at) values
(pg_temp.u(20), pg_temp.u(10), 0, 'stroke', '#000', pg_temp.ink('stroke'), pg_temp.u(3), null),
(pg_temp.u(21), pg_temp.u(10), 0, 'text', '#000', pg_temp.ink('text'), pg_temp.u(3), null),
(pg_temp.u(22), pg_temp.u(10), 0, 'highlight', '#000', pg_temp.ink('highlight'), pg_temp.u(3), '2026-01-03T00:00:00Z'),
(pg_temp.u(24), pg_temp.u(11), 0, 'stroke', '#000', pg_temp.ink('stroke'), pg_temp.u(3), null),
(pg_temp.u(30), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0.3,0.3,1],"w":0.01}', pg_temp.u(1), null),
(pg_temp.u(31), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0.4,0.4,1],"w":0.01}', pg_temp.u(2), null),
(pg_temp.u(32), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0.5,0.5,1],"w":0.01}', pg_temp.u(4), null),
(pg_temp.u(33), pg_temp.u(10), 0, 'stroke', '#000', pg_temp.empty('stroke'), pg_temp.u(1), null),
(pg_temp.u(34), pg_temp.u(10), 0, 'text', '#000', pg_temp.empty('text'), pg_temp.u(1), null),
(pg_temp.u(35), pg_temp.u(10), 0, 'stroke', '#000', '{"pts":[0.6,0.6,1],"w":0.01}', pg_temp.u(1), null);
-- Yesterday's history: marks by the student, one of them (20) saved before it
-- had an author, one (23) long compacted, one of the teacher's (35) that a
-- client wrongly named as the student's, and an entry whose id is no uuid.
insert into public.annotation_snapshots (id, document_id, captured_on, payload, created_by) values
(pg_temp.u(40), pg_temp.u(10), current_date - 1, jsonb_build_array(
    pg_temp.drawn(20, 'stroke', null), pg_temp.drawn(21, 'text', pg_temp.u(3)), pg_temp.drawn(23, 'stroke', pg_temp.u(3)),
    jsonb_build_object('id', pg_temp.u(35), 'createdBy', pg_temp.u(3)), jsonb_build_object('id', 'x', 'createdBy', pg_temp.u(3)),
    jsonb_build_object('id', pg_temp.u(30), 'createdBy', pg_temp.u(1))), pg_temp.u(1));

create temp table t_before as select a.id, to_jsonb(a) as row from public.annotations a
where a.document_id in (pg_temp.u(10), pg_temp.u(11)) and a.created_by is distinct from pg_temp.u(3);

-- Delete student, as student-provision does it.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
create temp table t_scrub as select public.revoke_and_scrub_student(pg_temp.u(3)) as v;

select pg_temp.chk('01 the scrub empties the four marks and cleans the one day, as before', $q$
    select (select v = '{"annotations":4,"snapshots":1}' from t_scrub)
       and pg_temp.gone(20) and pg_temp.gone(21) and pg_temp.gone(22) and pg_temp.gone(24)$q$);
select pg_temp.chk('02 the mark erased before keeps the time it was erased', $q$
    select deleted_at = '2026-01-03T00:00:00Z' from public.annotations where id = pg_temp.u(22)$q$);
select pg_temp.chk('03 the day also loses the student''s mark saved without an author', $q$
    select pg_temp.ids(pg_temp.day(current_date - 1)) = array['30']$q$);
select pg_temp.chk('04 it lists every mark of the student, compacted ones included, and no one else''s', $q$
    select array_agg(right(id::text, 2) order by id) = array['20', '21', '22', '23', '24'] from public.deleted_student_mark_ids
    where id::text like 'c0de1e7e-0114-%'$q$);
select pg_temp.chk('05 other people''s marks are untouched', $q$
    select count(*) = 6 and bool_and(to_jsonb(a) = b.row) from t_before b join public.annotations a on a.id = b.id$q$);
insert into t_seq select 'scrub ' || n, pg_temp.seq(n) from unnest(array[20, 21, 22, 24]) n;

select pg_temp.chk('06 a second scrub does the same again', $q$
    select public.scrub_student_markings(pg_temp.u(3)) = '{"annotations":4,"snapshots":0}'
       and pg_temp.gone(20) and pg_temp.gone(21) and pg_temp.gone(22) and pg_temp.gone(24)$q$);
delete from auth.users where id = pg_temp.u(3);
select pg_temp.chk('07 deleting the account clears the author and nothing else', $q$
    select bool_and(created_by is null) and count(*) = 4 and pg_temp.gone(20) and pg_temp.gone(22)
    from public.annotations where id in (pg_temp.u(20), pg_temp.u(21), pg_temp.u(22), pg_temp.u(24))$q$);
insert into t_seq select 'deleted ' || n, pg_temp.seq(n) from unnest(array[20, 21, 22]) n;

-- ---- updates of an emptied mark
select pg_temp.as_user(1);
select pg_temp.chk('10 a restore with its content is answered as done, batched with another mark', $q$
    select public.patch_annotations_batch(jsonb_build_array(
        jsonb_build_object('id', pg_temp.u(20), 'document_id', pg_temp.u(10), 'deleted_at', null, 'payload', pg_temp.ink('stroke'), 'color', '#f00'),
        jsonb_build_object('id', pg_temp.u(30), 'document_id', pg_temp.u(10), 'color', '#0f0'),
        jsonb_build_object('id', pg_temp.u(22), 'document_id', pg_temp.u(10), 'deleted_at', null, 'payload', pg_temp.ink('highlight'))))
        = array[pg_temp.u(20), pg_temp.u(30), pg_temp.u(22)]$q$);
select pg_temp.chk('11 the mark stays erased and emptied', $q$select pg_temp.gone(20)$q$);
select pg_temp.chk('12 so does the one erased before the deletion, still at that time', $q$
    select pg_temp.gone(22) and (select deleted_at = '2026-01-03T00:00:00Z' from public.annotations where id = pg_temp.u(22))$q$);
select pg_temp.chk('13 the other mark of the batch is changed', $q$select color = '#0f0' from public.annotations where id = pg_temp.u(30)$q$);
select pg_temp.chk('14 the row has a new seq, so the device pulls it, emptied', $q$
    select pg_temp.gone(20) and pg_temp.seq(20) > pg_temp.was('deleted 20') and pg_temp.seq(22) > pg_temp.was('deleted 22')$q$);
select pg_temp.chk('15 and is sent live, emptied in what it says it was and is', $q$
    select pg_temp.told(20) ->> 'operation' = 'UPDATE' and (pg_temp.told(20) #>> '{record,seq}')::bigint = pg_temp.seq(20)
       and pg_temp.told(20) #>> '{record,deleted_at}' is not null and not pg_temp.holds(pg_temp.told(20)::text)$q$);
select pg_temp.allowed('16a content alone, without reviving it', $q$
    update public.annotations set payload = pg_temp.ink('text') where id = pg_temp.u(21)$q$);
select pg_temp.chk('16b does not land', $q$select pg_temp.gone(21)$q$);
select pg_temp.allowed('17a reviving it without content', $q$
    update public.annotations set deleted_at = null where id = pg_temp.u(21)$q$);
select pg_temp.chk('17b does not either', $q$select pg_temp.gone(21)$q$);
select pg_temp.as_server();
update public.annotations set payload = pg_temp.ink('text'), deleted_at = null where id = pg_temp.u(21);
select pg_temp.chk('18 nor does a write by the server', $q$select pg_temp.gone(21)$q$);

-- ---- inserts under the id, the row still there
insert into t_seq select 'insert ' || n, pg_temp.seq(n) from unnest(array[20, 21]) n;
select pg_temp.as_user(2);
select pg_temp.allowed('20a a batch with two of the marks and a new one goes through', $q$
    select public.insert_annotations_batch(jsonb_build_array(
        pg_temp.sent(20, 'stroke', 2), pg_temp.sent(50, 'stroke', 2) || '{"payload":{"pts":[0.2,0.2,1],"w":0.01}}', pg_temp.sent(21, 'text', 2)))$q$);
select pg_temp.chk('20b the new one is there', $q$
    select deleted_at is null and payload = '{"pts":[0.2,0.2,1],"w":0.01}' and created_by = pg_temp.u(2) from public.annotations where id = pg_temp.u(50)$q$);
select pg_temp.chk('20c the two are still emptied, and stamped so the device hears', $q$
    select pg_temp.gone(20) and pg_temp.gone(21) and pg_temp.seq(20) > pg_temp.was('insert 20') and pg_temp.seq(21) > pg_temp.was('insert 21')$q$);
select pg_temp.as_server();
insert into t_seq select 'stranger', pg_temp.seq(20);
select pg_temp.as_user(5);
select pg_temp.refused('21a someone without the score is refused, as before', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    values (pg_temp.u(20), pg_temp.u(10), 0, 'stroke', '#000', pg_temp.ink('stroke'), pg_temp.u(5)) on conflict (id) do nothing$q$, '42501');
select pg_temp.as_server();
select pg_temp.chk('21b and does not stamp the mark', $q$select pg_temp.seq(20) = pg_temp.was('stranger')$q$);

-- ---- and after the 90-day clean-up
-- What compact_annotation_tombstones leaves, for these scores only: it works on
-- the whole table.
with gone as (
    delete from public.annotations where document_id in (pg_temp.u(10), pg_temp.u(11)) and deleted_at is not null
    returning document_id, seq
)
insert into public.annotation_sync_floors (document_id, floor_seq) select document_id, max(seq) from gone group by 1;
select pg_temp.as_user(1);
select pg_temp.allowed('31a the teacher''s device sends them again under the teacher''s name, with a new mark', $q$
    select public.insert_annotations_batch(jsonb_build_array(
        pg_temp.sent(20, 'stroke', 1), pg_temp.sent(51, 'stroke', 1) || '{"payload":{"pts":[0.2,0.2,1],"w":0.01}}',
        pg_temp.sent(21, 'text', 1), pg_temp.sent(23, 'stroke', 1)))$q$);
select pg_temp.chk('31b they go in erased and emptied', $q$select pg_temp.gone(20) and pg_temp.gone(21)$q$);
select pg_temp.chk('31c so does the one compacted before the deletion', $q$select pg_temp.gone(23)$q$);
select pg_temp.chk('31d the new mark is there', $q$select deleted_at is null and payload = '{"pts":[0.2,0.2,1],"w":0.01}' from public.annotations where id = pg_temp.u(51)$q$);
select pg_temp.chk('31e the devices are told: a seq past the clean-up''s floor, and a live message without content', $q$
    select pg_temp.gone(20) and pg_temp.seq(20) > public.annotation_resync_floor(pg_temp.u(10)) and pg_temp.told(20) ->> 'operation' = 'INSERT'
       and pg_temp.told(20) #>> '{record,deleted_at}' is not null and not pg_temp.holds(pg_temp.told(20)::text)$q$);
select pg_temp.allowed('32a one at a time, as a plain upsert, and claiming to be live', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by, deleted_at)
    values (pg_temp.u(22), pg_temp.u(10), 0, 'highlight', '#000', pg_temp.ink('highlight'), pg_temp.u(1), null) on conflict (id) do nothing$q$);
select pg_temp.chk('32b the same', $q$select pg_temp.gone(22)$q$);
select pg_temp.allowed('33a undoing the erase the device then sees', $q$
    update public.annotations set deleted_at = null, payload = pg_temp.ink('stroke') where id = pg_temp.u(20)$q$);
select pg_temp.chk('33b changes nothing', $q$select pg_temp.gone(20)$q$);

-- ---- lesson history
select pg_temp.allowed('40a a day saved offline is stored, with the marks in any shape a client might send', $q$
    insert into public.annotation_snapshots (id, document_id, captured_on, payload) values
    (pg_temp.u(41), pg_temp.u(10), current_date, jsonb_build_array(
        jsonb_build_object('id', pg_temp.u(30), 'createdBy', pg_temp.u(1)), pg_temp.drawn(20, 'stroke', pg_temp.u(3)), pg_temp.drawn(21, 'text', null),
        pg_temp.drawn(22, 'highlight', pg_temp.u(1)), pg_temp.drawn(23, 'stroke', pg_temp.u(3)) || jsonb_build_object('id', upper(pg_temp.u(23)::text)),
        jsonb_build_object('id', pg_temp.u(31), 'createdBy', pg_temp.u(2)))) on conflict (document_id, captured_on) do nothing$q$);
select pg_temp.chk('40b without them, the rest in order', $q$select pg_temp.ids(pg_temp.day(current_date)) = array['30', '31']$q$);
select pg_temp.allowed('41a a day without them is stored', $q$
    insert into public.annotation_snapshots (id, document_id, captured_on, payload) values
    (pg_temp.u(42), pg_temp.u(10), current_date - 2, '[{"id":"not-a-uuid","a":[1, 2.50]},{"b":null},7,"x",null,[1]]')$q$);
select pg_temp.chk('41b exactly as sent, whatever is in it', $q$
    select pg_temp.day(current_date - 2)::text = '[{"id":"not-a-uuid","a":[1, 2.50]},{"b":null},7,"x",null,[1]]'::jsonb::text$q$);
select pg_temp.allowed('42a an empty day, and one that is no list', $q$
    insert into public.annotation_snapshots (id, document_id, captured_on, payload) values
    (pg_temp.u(43), pg_temp.u(10), current_date - 3, '[]'), (pg_temp.u(44), pg_temp.u(10), current_date - 4, '{"id":1}')$q$);
select pg_temp.chk('42b are stored as they are', $q$select pg_temp.day(current_date - 3) = '[]' and pg_temp.day(current_date - 4) = '{"id":1}'$q$);
select pg_temp.allowed('43a a day of nothing but theirs', $q$
    insert into public.annotation_snapshots (id, document_id, captured_on, payload) values
    (pg_temp.u(45), pg_temp.u(10), current_date - 5, jsonb_build_array(pg_temp.drawn(20, 'stroke', pg_temp.u(3))))$q$);
select pg_temp.chk('43b is stored empty', $q$select pg_temp.day(current_date - 5) = '[]'$q$);

-- ---- everything else as before
select pg_temp.allowed('50a the teacher erases their mark and undoes it', $q$
    update public.annotations set deleted_at = now() where id = pg_temp.u(35)$q$);
select pg_temp.chk('50b (erased)', $q$select deleted_at is not null and payload = '{"pts":[0.6,0.6,1],"w":0.01}' from public.annotations where id = pg_temp.u(35)$q$);
update public.annotations set deleted_at = null where id = pg_temp.u(35);
select pg_temp.chk('50c (back, content and all)', $q$select deleted_at is null and payload = '{"pts":[0.6,0.6,1],"w":0.01}' from public.annotations where id = pg_temp.u(35)$q$);
update public.annotations set deleted_at = now() where id in (pg_temp.u(32), pg_temp.u(33), pg_temp.u(34));
update public.annotations set deleted_at = null, color = '#00f' where id = pg_temp.u(32);
select pg_temp.chk('51 and another student''s mark, recoloured in the same write', $q$
    select deleted_at is null and color = '#00f' and payload = '{"pts":[0.5,0.5,1],"w":0.01}' and created_by = pg_temp.u(4) from public.annotations where id = pg_temp.u(32)$q$);
update public.annotations set deleted_at = null, payload = '{"pts":[0.9,0.9,1],"w":0.02}' where id = pg_temp.u(33);
update public.annotations set deleted_at = null where id = pg_temp.u(34);
select pg_temp.chk('52 a mark that merely looks emptied is erased, undone and redrawn like any other', $q$
    select (select deleted_at is null and payload = '{"pts":[0.9,0.9,1],"w":0.02}' from public.annotations where id = pg_temp.u(33))
       and (select deleted_at is null and payload = pg_temp.empty('text') from public.annotations where id = pg_temp.u(34))$q$);
select pg_temp.as_user(2);
select pg_temp.refused('53 a client still cannot change what a mark is', $q$
    update public.annotations set kind = 'text' where id = pg_temp.u(20)$q$, '42501');
select pg_temp.refused('54 nor read the list', $q$select count(*) from public.deleted_student_mark_ids$q$, '42501');
select pg_temp.refused('55 nor call its functions', $q$select public.without_deleted_student_marks('[]')$q$, '42501');
select pg_temp.as_server();

-- ---- copies
select pg_temp.as_user(1);
create temp table t_copy as
select x as id from public.assign_copies(pg_temp.u(10), array[pg_temp.u(4)], 'student', 'edit', null, null, true) x;
select pg_temp.as_server();
select pg_temp.chk('60 a copy with marks gets the live ones, none of the student''s', $q$
    select count(*) = (select count(*) from public.annotations o where o.document_id = pg_temp.u(10) and o.deleted_at is null and o.lesson_page_id is null)
       and count(*) > 0 and not bool_or(pg_temp.holds(a.payload::text))
    from public.annotations a where a.document_id = (select id from t_copy)$q$);

select pg_temp.chk('70 the content is nowhere on the server', $q$
    select not exists (select 1 from public.annotations a where a.document_id in (pg_temp.u(10), pg_temp.u(11), (select id from t_copy)) and pg_temp.holds(a.payload::text))
       and not exists (select 1 from public.annotation_snapshots s where s.document_id = pg_temp.u(10) and pg_temp.holds(s.payload::text))$q$);
select pg_temp.chk('71 the list: ids only, RLS on, no policy, closed to clients, open to the service role', $q$
    select (select array_agg(attname::text) = array['id'] from pg_attribute where attrelid = c.oid and attnum > 0 and not attisdropped)
       and c.relrowsecurity and not exists (select 1 from pg_policy where polrelid = c.oid)
       and not has_any_column_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
       and not has_any_column_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
       and has_table_privilege('service_role', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
    from pg_class c where c.oid = 'public.deleted_student_mark_ids'::regclass$q$);
select pg_temp.chk('72 the functions: pinned path, and no client may call them', $q$
    select count(*) = 5 and bool_and(proconfig is not null and not has_function_privilege('anon', oid, 'execute') and not has_function_privilege('authenticated', oid, 'execute'))
    from pg_proc where pronamespace = 'public'::regnamespace and proname in
        ('emptied_mark_payload', 'annotations_keep_emptied', 'without_deleted_student_marks', 'annotation_snapshots_drop_deleted', 'scrub_student_markings')$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
