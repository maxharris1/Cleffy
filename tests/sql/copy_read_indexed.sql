-- can_read_through_copy() (20270110120000): the same answer as the rule it
-- replaced, found by index. LOCAL STACK or CI only. One transaction, ROLLED
-- BACK; the last line is `failures | total`.
--
-- Every caller below asks about every file below. The answers are checked
-- twice: against a list written out here of the only reads that succeed, and
-- against the rule as 20261201120000 wrote it (pg_temp.old_rule). Then the
-- same callers read storage.objects through its policies. The plan checks
-- explain the function's own body, because EXPLAIN of a definer call shows
-- only a Result.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('5a120000-0c12-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;

-- The rule before 20270110120000, word for word.
create function pg_temp.old_rule (p_bucket text, p_name text) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1
        from public.documents d
        where (
              d.copy_kind is not null
              or exists (select 1 from public.student_copy_backfill b where b.original_id = d.id)
          )
          and case p_bucket
              when 'scores' then d.storage_path = p_name
              when 'thumbnails' then d.copy_source::text = split_part(p_name, '/', 1)
                  or d.storage_path = split_part(p_name, '/', 1) || '/original.pdf'
              else false
          end
          and public.document_role (d.id) is not null
          and not public.copy_source_taken_down (d.copy_of, d.copy_takedown)
    ) and not exists (
        select 1
        from public.content_takedowns ct
        where ct.document_id::text = split_part(p_name, '/', 1)
          and ct.lifted_at is null
    );
$$;

-- ---------------------------------------------------------------------------
-- Callers. The token of `reset_old` was issued before the teacher's reset and
-- that of `reset_new` after it: the same student on two devices.
-- ---------------------------------------------------------------------------
create temp table t_callers (who text primary key, uid uuid, student boolean, iat bigint);
insert into t_callers
select who, pg_temp.u(n), student, extract(epoch from now())::bigint + offs
from (values
    ('teacher', 1, false, 0), ('other_teacher', 2, false, 0), ('student', 3, true, 0),
    ('archived', 4, true, 0), ('reset_old', 5, true, -600), ('reset_new', 5, true, 600),
    ('link_guest', 6, false, 0), ('removed_from_score', 7, true, 0),
    ('removed_from_studio', 8, true, 0), ('stranger', 9, false, 0)
) v (who, n, student, offs);
insert into t_callers values ('no_user', null, false, 0);

insert into auth.users (id, email)
select pg_temp.u(n), 'copy-read-' || n || '@copies.test' from generate_series(1, 9) n;

-- The rows are written as they are, triggers off, so that each state below is
-- exactly the one named.
set local session_replication_role = replica;

-- 8 has no roster row left, only a token that still says student.
insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at, archived_at, access_revoked_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, 'code', 'copy_read_student_' || n, now(),
       case when n = 4 then now() end, case when n = 5 then now() end
from unnest(array[3, 4, 5, 7]) n;

\set shared '00000000-0000-0000-0000-000000000000'
-- n: the score; src: what it was copied from; pdf: the folder its PDF is in.
insert into public.documents (id, owner_id, title, storage_path, copy_kind, copy_of, copy_source)
select pg_temp.u(n), pg_temp.u(1), 'D' || n,
       case when pdf = 0 then :'shared' || '/' || repeat('c', 64) || '.pdf' else pg_temp.u(pdf)::text || '/original.pdf' end,
       kind, pg_temp.u(copy_of), pg_temp.u(src)
from (values
    -- Originals, none shared with anyone.
    (10, 10, null, null, null), (11, 11, null, null, null), (13, 13, null, null, null),
    (14, 14, null, null, null), (16, 16, null, null, null),
    -- An original shared as itself: not this function's to allow.
    (12, 12, null, null, null),
    (20, 10, 'student', 10, 10),    -- a copy on its source's PDF
    (21, 21, 'group', 11, 11),      -- a copy moved onto its own PDF
    (23, 13, 'student', 13, 13),    -- its source is taken down
    (24, 14, 'student', 14, 14),    -- its source's takedown was lifted
    (25, 15, 'student', null, 15),  -- taken down, then the source deleted
    (26, 16, 'student', null, 16),  -- reads a folder that is taken down
    (27, 0, 'student', null, 17),   -- on the shared IMSLP file, source deleted
    (30, 31, null, null, null)      -- a backfilled original on 31's PDF
) v (n, pdf, kind, copy_of, src);
insert into public.student_copy_backfill (legacy_id, original_id, owner_id) values (pg_temp.u(31), pg_temp.u(30), pg_temp.u(1));

insert into public.content_takedowns (id, document_id, action, ground, legal_basis, facts, lifted_at) values
(pg_temp.u(213), pg_temp.u(13), 'restrict', 'copyright', 'x', 'x', null),
(pg_temp.u(214), pg_temp.u(14), 'remove', 'copyright', 'x', 'x', now()),
(pg_temp.u(215), null, 'remove', 'copyright', 'x', 'x', null),
(pg_temp.u(216), pg_temp.u(16), 'remove', 'copyright', 'x', 'x', null);
update public.documents set copy_takedown = pg_temp.u(215) where id = pg_temp.u(25);

-- The teacher owns every score; 3 to 6 are members of each one that is shared.
-- 7 was a member and is not now, and neither is 8.
insert into public.document_members (document_id, user_id, role)
select d.id, pg_temp.u(1), 'owner' from public.documents d where d.owner_id = pg_temp.u(1)
union all
select pg_temp.u(d), pg_temp.u(m), case when m = 6 then 'viewer' else 'editor' end
from unnest(array[12, 20, 21, 23, 24, 25, 26, 27, 30]) d, unnest(array[3, 4, 5, 6]) m;

-- ---------------------------------------------------------------------------
-- Files
-- ---------------------------------------------------------------------------
create temp table t_files (bucket text, name text);
insert into t_files
select b, pg_temp.u(n)::text || f
from generate_series(10, 32) n, (values ('scores', '/original.pdf'), ('thumbnails', '/0.jpg'), ('scores', '/other.pdf'), ('other', '/original.pdf'), (null, '/original.pdf')) v (b, f);
insert into t_files
select b, n from (values ('scores'), ('thumbnails')) b (b), (values
    (:'shared' || '/' || repeat('c', 64) || '.pdf'), (:'shared' || '/' || repeat('d', 64) || '.pdf'),
    (null), (''), ('/'), ('garbage'), ('garbage/original.pdf'), ('/original.pdf'),
    (upper(pg_temp.u(10)::text) || '/original.pdf'), (upper(pg_temp.u(11)::text) || '/0.jpg'),
    ('{' || pg_temp.u(11)::text || '}/0.jpg'), (replace(pg_temp.u(11)::text, '-', '') || '/0.jpg'),
    (' ' || pg_temp.u(11)::text || '/0.jpg'), (pg_temp.u(11)::text || E'\n/0.jpg'), (pg_temp.u(11)::text)
) v (n);

-- What a member of the shared scores reads through them, and nothing else.
create temp table t_readable (bucket text, name text);
insert into t_readable values
('scores', pg_temp.u(10)::text || '/original.pdf'), ('thumbnails', pg_temp.u(10)::text || '/0.jpg'),
('scores', pg_temp.u(21)::text || '/original.pdf'), ('thumbnails', pg_temp.u(21)::text || '/0.jpg'),
('thumbnails', pg_temp.u(11)::text || '/0.jpg'), ('thumbnails', pg_temp.u(11)::text),
('scores', pg_temp.u(14)::text || '/original.pdf'), ('thumbnails', pg_temp.u(14)::text || '/0.jpg'),
('thumbnails', pg_temp.u(17)::text || '/0.jpg'), ('scores', :'shared' || '/' || repeat('c', 64) || '.pdf'),
('scores', pg_temp.u(31)::text || '/original.pdf'), ('thumbnails', pg_temp.u(31)::text || '/0.jpg');

insert into storage.objects (bucket_id, name, metadata)
select bucket, name, '{"size": 1}' from t_files
where bucket in ('scores', 'thumbnails') and name like '5a120000-%/%' and name not like E'%\n%';

create temp table t_answers (who text, bucket text, name text, old boolean, new boolean);
create temp table t_seen (who text, bucket text, name text);
grant all on t_files, t_callers, t_answers, t_seen to authenticated;
grant execute on all functions in schema pg_temp to authenticated;

do $body$
declare
    r record;
    -- Compared with =, which may run before the policy: a LIKE may not.
    v_names text[] := (select array_agg(distinct name) from t_files where name like '5a120000-%');
begin
    for r in select * from t_callers loop
        perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', r.uid, 'role', 'authenticated', 'iat', r.iat,
            'app_metadata', case when r.student then '{"user_type":"student"}'::jsonb end))::text, true);
        perform set_config('role', 'authenticated', true);
        insert into t_answers
        select r.who, f.bucket, f.name, pg_temp.old_rule (f.bucket, f.name), public.can_read_through_copy (f.bucket, f.name) from t_files f;
        insert into t_seen
        select r.who, o.bucket_id, o.name from storage.objects o where o.name = any (v_names) and o.bucket_id in ('scores', 'thumbnails');
        perform set_config('role', 'postgres', true);
    end loop;
    perform set_config('request.jwt.claims', '', true);
end
$body$;

select pg_temp.chk('01 every caller asked about every file, and each got an answer', $q$
    select count(*) = (select count(*) from t_callers) * (select count(*) from t_files) and count(*) > 1500
       and bool_and(new is not null) from t_answers$q$);
select pg_temp.chk('02 no answer differs from the rule before', $q$
    select not exists (select from t_answers where old is distinct from new)$q$);
select pg_temp.chk('03 the teacher, a student, a student signed in since a reset and a link guest read the files of their copies, and only those', $q$
    select count(*) = 4 * (select count(*) from t_readable)
       and bool_and(exists (select from t_readable r where r.bucket = a.bucket and r.name = a.name))
    from t_answers a
    where a.new and a.who in ('teacher', 'student', 'reset_new', 'link_guest')$q$);
select pg_temp.chk('04 an archived student and one signed in before the reset read nothing', $q$
    select count(*) > 0 and not bool_or(new) from t_answers where who in ('archived', 'reset_old')$q$);
select pg_temp.chk('05 nor does a student removed from the score or from the studio', $q$
    select count(*) > 0 and not bool_or(new) from t_answers where who in ('removed_from_score', 'removed_from_studio')$q$);
select pg_temp.chk('06 nor another teacher, a stranger or a session with no user', $q$
    select count(*) > 0 and not bool_or(new) from t_answers where who in ('other_teacher', 'stranger', 'no_user')$q$);
select pg_temp.chk('07 through the storage policies, a student sees those files and their own shared scores'' folders', $q$
    select not exists (
        (select bucket, name from t_seen where who = 'student'
         except
         (select bucket, name from t_readable
          union select f.bucket, f.name from t_files f
          where split_part(f.name, '/', 1) in (select pg_temp.u(n)::text from unnest(array[12, 20, 21, 23, 24, 25, 26, 27, 30]) n)))
        union all
        (select r.bucket, r.name from t_readable r join storage.objects o on o.bucket_id = r.bucket and o.name = r.name
         where r.name like '5a120000-%'
         except select bucket, name from t_seen where who = 'student'))$q$);
select pg_temp.chk('08 ... and the refused callers see none', $q$
    select count(*) filter (where who = 'student') > 0
       and count(*) filter (where who not in ('teacher', 'student', 'reset_new', 'link_guest')) = 0 from t_seen$q$);

-- ---------------------------------------------------------------------------
-- Found by index. No time limit: with sequential scans discouraged, the old
-- rule could still only read the whole table.
-- ---------------------------------------------------------------------------
set local enable_seqscan = off;
set local plan_cache_mode = force_generic_plan;
create temp table t_plan (relation text, index_name text, cond text);
do $proof$
declare
    v_body text;
    v_plan jsonb;
begin
    select replace(replace(rtrim(prosrc, E' \r\n\t;'), 'p_bucket', '$1'), 'p_name', '$2') into strict v_body
    from pg_proc where oid = 'public.can_read_through_copy(text,text)'::regprocedure;
    execute 'prepare copy_read_probe (text, text) as ' || v_body;
    execute format('explain (format json) execute copy_read_probe (%L, %L)', 'scores', pg_temp.u(10)::text || '/original.pdf') into v_plan;
    insert into t_plan
    select n ->> 'Relation Name', n ->> 'Index Name', coalesce(n ->> 'Index Cond', n ->> 'Recheck Cond')
    from jsonb_path_query(v_plan, 'strict $.**{0 to last} ? (exists (@."Node Type"))') n;
end
$proof$;
select pg_temp.chk('09 every read of documents is bound by the PDF path or the source, never the whole table', $q$
    select count(*) = 3 and count(*) filter (where cond like '%storage_path = %') = 2
       and count(*) filter (where cond like '%copy_source = %') = 1
    from t_plan where relation = 'documents'$q$);
select pg_temp.chk('10 through the two indexes', $q$
    select count(*) filter (where index_name = 'documents_storage_path') = 2
       and count(*) filter (where index_name = 'documents_copy_source') = 1 from t_plan$q$);
select pg_temp.chk('11 it is still a stable definer function on the public path; signed-in users may call it, anon may not', $q$
    select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public']
       and p.proowner = 'postgres'::regrole and p.prorettype = 'boolean'::regtype
       and has_function_privilege('authenticated', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
    from pg_proc p where p.oid = 'public.can_read_through_copy(text,text)'::regprocedure$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
