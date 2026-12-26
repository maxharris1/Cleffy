-- Behaviour proof for 20270115120000_past_deleted_student_marks.sql: the marks
-- emptied by a deletion from before 20270114120000 are listed, nothing else is,
-- and no other row changes.
--
-- Student 3 is deleted by the scrub as it was before 20270114120000 (this
-- replays 20261021120200, then 20270114120000 on top). Their marks: 20 a stroke,
-- 21 a text, 22 a highlight erased by the teacher before the deletion. Marks 30
-- and up must not be listed.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migrations.
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/past_deleted_student_marks.sql
--
-- Every row should read `t`; the last line is `failures | total`. With
-- -v without_migration=1 the migration is not applied, which shows what fails
-- without it.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
\ir ../../supabase/migrations/20270114120000_deleted_student_marks_stay_gone.sql
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0de1e7e-0115-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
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
create function pg_temp.gone(n int) returns boolean language sql stable security definer as $f$
select count(*) = 1 and bool_and(a.deleted_at is not null and a.payload = pg_temp.empty(a.kind)) from public.annotations a where a.id = pg_temp.u(n) $f$;
-- This proof's listed ids, by number.
create function pg_temp.listed() returns text language sql stable security definer as $f$
select coalesce(string_agg(right(d.id::text, 2), ' ' order by d.id), '') from public.deleted_student_mark_ids d where d.id::text like 'c0de1e7e-0115-%' $f$;
-- Rows this transaction has written so far, in every table but the list.
create function pg_temp.written() returns bigint language sql volatile as $f$
select coalesce(sum(pg_stat_get_xact_tuples_inserted(c.oid) + pg_stat_get_xact_tuples_updated(c.oid) + pg_stat_get_xact_tuples_deleted(c.oid)), 0)::bigint
from pg_class c
where c.relkind = 'r' and c.relnamespace in ('public'::regnamespace, 'auth'::regnamespace, 'storage'::regnamespace, 'realtime'::regnamespace)
  and c.oid <> 'public.deleted_student_mark_ids'::regclass $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

-- Teacher 1, a departed collaborator 2; students 3 (deleted long ago), 4 (their
-- deletion stopped after the scrub), 5 (deleted since 20270114120000).
insert into auth.users (id, email) select pg_temp.u(n), 'past-' || n || '@past-gone.test' from generate_series(1, 2) n;
insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'past-gone-' || n || '@students.cleffy.app', '{"user_type":"student"}' from generate_series(3, 5) n;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, null, 'code', 'past_gone_' || n, now() from generate_series(3, 5) n;
insert into public.documents (id, owner_id, title, storage_path) values (pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf');
insert into public.annotations (id, document_id, page, kind, color, payload, created_by, deleted_at)
select pg_temp.u(m.n), pg_temp.u(10), 0, m.kind, '#000', m.payload, pg_temp.u(m.by), m.gone
from (values
    (20, 'stroke', pg_temp.ink('stroke'), 3, null::timestamptz),
    (21, 'text', pg_temp.ink('text'), 3, null),
    (22, 'highlight', pg_temp.ink('highlight'), 3, now() - interval '9 days'),
    (30, 'stroke', pg_temp.ink('stroke'), 1, null), -- a live mark
    (31, 'stroke', pg_temp.ink('stroke'), 1, now()), -- an ordinary erased mark
    (32, 'stroke', pg_temp.empty('stroke'), 1, now()), -- erased and emptied-looking, with an author
    (33, 'stroke', pg_temp.empty('stroke'), 1, null), -- live and emptied-looking
    (34, 'stroke', pg_temp.ink('stroke'), 2, null), -- the collaborator's: live,
    (35, 'text', pg_temp.ink('text'), 2, now()), -- erased,
    (36, 'text', pg_temp.empty('text'), 2, null), -- live and emptied-looking,
    (37, 'stroke', '{"pts":[0,0,0],"w":0.002}', 2, now()), -- and erased, nearly emptied-looking
    (38, 'text', '{"x":0,"y":0,"size":0.01,"text":" "}', 2, now()),
    (39, 'stroke', '{"pts":[0,0,0],"w":0.001,"extra":1}', 2, now()),
    (40, 'stroke', pg_temp.ink('stroke'), 4, null),
    (50, 'stroke', pg_temp.ink('stroke'), 5, null)
) m (n, kind, payload, by, gone);
insert into public.annotation_snapshots (id, document_id, captured_on, payload, created_by) values
(pg_temp.u(60), pg_temp.u(10), current_date - 1, jsonb_build_array(jsonb_build_object('id', pg_temp.u(30), 'createdBy', pg_temp.u(1))), pg_temp.u(1));

-- The deletions of 3 and 4 as they were then.
\ir ../../supabase/migrations/20261021120200_delete_student_markings.sql
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.revoke_and_scrub_student(pg_temp.u(3)), public.revoke_and_scrub_student(pg_temp.u(4));
delete from auth.users where id in (pg_temp.u(2), pg_temp.u(3));

\ir ../../supabase/migrations/20270114120000_deleted_student_marks_stay_gone.sql
-- And of 5 since.
select public.revoke_and_scrub_student(pg_temp.u(5));
delete from auth.users where id = pg_temp.u(5);
-- The same numbers written another way.
update public.annotations set payload = '{"pts":[0.0,0,0.00],"w":0.0010}' where id = pg_temp.u(20);

select pg_temp.chk('01 before: the old deletion emptied its marks and listed none, the new one listed its own', $q$
    select pg_temp.gone(20) and pg_temp.gone(21) and pg_temp.gone(22) and pg_temp.gone(40) and pg_temp.gone(50) and pg_temp.listed() = '50'$q$);
create temp table t_marks as select a.id, a.xmin::text as version, to_jsonb(a) as row from public.annotations a where a.document_id = pg_temp.u(10);
create temp table t_days as select s.id, s.xmin::text as version, to_jsonb(s) as row from public.annotation_snapshots s where s.document_id = pg_temp.u(10);
create temp table t_written as select pg_temp.written() as n;

\if :{?without_migration}
\else
\ir ../../supabase/migrations/20270115120000_past_deleted_student_marks.sql
\endif
create temp table t_first as select count(*) as n from public.deleted_student_mark_ids;

select pg_temp.chk('10 the stroke, the text and the highlight of the past deletion are listed', $q$
    select count(*) = 3 from public.deleted_student_mark_ids where id in (pg_temp.u(20), pg_temp.u(21), pg_temp.u(22))$q$);
select pg_temp.chk('11 a live mark is not', $q$select pg_temp.listed() !~ '30|34'$q$);
select pg_temp.chk('12 nor an ordinary erased mark, with or without an author', $q$select pg_temp.listed() !~ '31|35'$q$);
select pg_temp.chk('13 nor an erased, emptied-looking mark with an author', $q$select pg_temp.listed() !~ '32'$q$);
select pg_temp.chk('14 nor a live, emptied-looking one, with or without an author', $q$select pg_temp.listed() !~ '33|36'$q$);
select pg_temp.chk('15 nor one that only nearly looks emptied', $q$select pg_temp.listed() !~ '37|38|39'$q$);
select pg_temp.chk('16 nor the marks of a student whose account is still there', $q$select pg_temp.listed() !~ '40'$q$);
select pg_temp.chk('17 so the list is exactly these', $q$select pg_temp.listed() = '20 21 22 50'$q$);
select pg_temp.chk('18 no mark and no history day was written, not even with the same content', $q$
    select (select count(*) = 15 and bool_and(a.xmin::text = b.version and to_jsonb(a) = b.row) from t_marks b join public.annotations a on a.id = b.id)
       and (select count(*) = 1 and bool_and(s.xmin::text = b.version and to_jsonb(s) = b.row) from t_days b join public.annotation_snapshots s on s.id = b.id)$q$);
select pg_temp.chk('19 nor any other row in the database', $q$select pg_temp.written() = n from t_written$q$);

\if :{?without_migration}
\else
\ir ../../supabase/migrations/20270115120000_past_deleted_student_marks.sql
\endif
select pg_temp.chk('20 a second run adds nothing', $q$select count(*) = (select n from t_first) from public.deleted_student_mark_ids$q$);

-- The rule of 20270114120000 now holds for the old marks.
select pg_temp.as_user(1);
update public.annotations set deleted_at = null, payload = pg_temp.ink('stroke') where id = pg_temp.u(20);
update public.annotations set deleted_at = null, payload = pg_temp.ink('text') where id = pg_temp.u(21);
select pg_temp.chk('30 a restore with content leaves them erased and emptied', $q$select pg_temp.gone(20) and pg_temp.gone(21)$q$);
select pg_temp.as_server();
delete from public.annotations where id = pg_temp.u(22);
select pg_temp.as_user(1);
insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
values (pg_temp.u(22), pg_temp.u(10), 0, 'highlight', '#000', pg_temp.ink('highlight'), pg_temp.u(1)) on conflict (id) do nothing;
select pg_temp.chk('31 an insert after the clean-up goes in erased and emptied', $q$select pg_temp.gone(22)$q$);
insert into public.annotation_snapshots (id, document_id, captured_on, payload) values
(pg_temp.u(61), pg_temp.u(10), current_date, jsonb_build_array(
    jsonb_build_object('id', pg_temp.u(20), 'payload', pg_temp.ink('stroke')), jsonb_build_object('id', pg_temp.u(30), 'payload', '{}'::jsonb)));
select pg_temp.chk('32 a history day is stored without them', $q$
    select jsonb_array_length(payload) = 1 and payload -> 0 ->> 'id' = pg_temp.u(30)::text from public.annotation_snapshots where id = pg_temp.u(61)$q$);
select pg_temp.as_server();

-- The deletion that had stopped half way, run again.
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.revoke_and_scrub_student(pg_temp.u(4));
select pg_temp.chk('40 running a stopped deletion again lists that student''s marks', $q$select pg_temp.listed() ~ '40'$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
