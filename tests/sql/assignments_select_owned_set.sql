-- assignments_select (20270111120000): the same rows as the rule it replaced,
-- without asking document_role() about every assignment. LOCAL STACK or CI
-- only. One transaction, ROLLED BACK; the last line is `failures | total`.
--
-- Each caller below reads public.assignments through the policy. What they see
-- is checked twice: against the rows written out here, and against the rule as
-- 20261010120300 wrote it (pg_temp.old_rule). owned_document_ids() is checked
-- against document_role() score by score, so changing one without the other
-- fails here.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('5a130000-0c13-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
-- The policy before 20270111120000.
create function pg_temp.old_rule (p_student uuid, p_document uuid) returns boolean language sql stable as $f$
select coalesce((p_student = (select auth.uid()) and not (select public.student_access_revoked ()))
                or public.document_role (p_document) = 'owner', false)
$f$;

-- ---------------------------------------------------------------------------
-- Callers. The token of `reset_old` was issued before the teacher's reset and
-- that of `reset_new` after it: the same student on two devices.
-- ---------------------------------------------------------------------------
create temp table t_callers (who text primary key, uid uuid, student boolean, iat bigint, sees int[]);
insert into t_callers
select who, pg_temp.u(n), student, extract(epoch from now())::bigint + offs, sees
from (values
    -- Owns 10 to 13; 12 is restricted (still theirs), 11 removed, 13's
    -- removal was lifted.
    ('teacher', 1, false, 0, '{310,410,510,312,313}'::int[]),
    ('other_teacher', 2, false, 0, '{320}'),
    -- A student's own rows: whatever became of the score.
    ('student', 3, true, 0, '{310,311,312,313,320}'),
    ('archived', 4, true, 0, '{}'),
    ('reset_old', 5, true, -600, '{}'),
    ('reset_new', 5, true, 600, '{510}'),
    ('link_guest', 6, false, 0, '{}'),
    ('removed_from_score', 7, true, 0, '{}'),
    -- Their roster row is gone and their assignment is not: the leftover
    -- token still says student.
    ('removed_from_studio', 8, true, 0, '{}'),
    ('stranger', 9, false, 0, '{}'),
    -- Assigned 20 for its owner once, and holds an editor role on it.
    ('assigner_not_owner', 14, false, 0, '{}'),
    -- Owns 30 and is an archived roster student of 1.
    ('archived_owner', 15, true, 0, '{}')
) v (who, n, student, offs, sees);
insert into t_callers values ('no_user', null, false, extract(epoch from now())::bigint, '{}');

insert into auth.users (id, email)
select pg_temp.u(n), 'assignments-select-' || n || '@roster.test' from unnest(array[1, 2, 3, 4, 5, 6, 7, 8, 9, 14, 15]) n;

-- The rows are written as they are, triggers off, so that each state below is
-- exactly the one named.
set local session_replication_role = replica;
insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at, archived_at, access_revoked_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, 'code', 'asel_student_' || n, now(),
       case when n in (4, 15) then now() end, case when n = 5 then now() end
from unnest(array[3, 4, 5, 7, 15]) n;
insert into public.documents (id, owner_id, title, storage_path)
select pg_temp.u(d), pg_temp.u(o), 'D' || d, pg_temp.u(d)::text || '/original.pdf'
from (values (10, 1), (11, 1), (12, 1), (13, 1), (20, 2), (30, 15)) v (d, o);
insert into public.document_members (document_id, user_id, role)
select pg_temp.u(d), pg_temp.u(m), r from (values
    (10, 1, 'owner'), (11, 1, 'owner'), (12, 1, 'owner'), (13, 1, 'owner'), (20, 2, 'owner'), (30, 15, 'owner'),
    (10, 3, 'editor'), (11, 3, 'editor'), (12, 3, 'viewer'), (13, 3, 'editor'), (20, 3, 'editor'),
    (10, 4, 'editor'), (10, 5, 'editor'), (10, 6, 'editor'), (20, 6, 'viewer'), (20, 14, 'editor'), (20, 1, 'editor')
) v (d, m, r);
insert into public.content_takedowns (id, document_id, action, ground, legal_basis, facts, lifted_at) values
(pg_temp.u(211), pg_temp.u(11), 'remove', 'copyright', 'x', 'x', null),
(pg_temp.u(212), pg_temp.u(12), 'restrict', 'copyright', 'x', 'x', null),
(pg_temp.u(213), pg_temp.u(13), 'remove', 'copyright', 'x', 'x', now());
-- An assignment's id is its student (hundreds) and its score.
insert into public.assignments (id, document_id, student_user_id, assigned_by)
select pg_temp.u(s * 100 + d), pg_temp.u(d), pg_temp.u(s), pg_temp.u(case when d = 20 then 14 else 1 end)
from (values (3, 10), (3, 11), (3, 12), (3, 13), (3, 20), (4, 10), (5, 10), (8, 30)) v (s, d);
set local session_replication_role = origin;

create temp table t_seen (who text, how text, id uuid);
create temp table t_owned (who text, document_id uuid, role_says boolean, list_says boolean);
grant all on t_callers, t_seen, t_owned to authenticated;
grant execute on all functions in schema pg_temp to authenticated;
create temp table t_all as select id, document_id, student_user_id from public.assignments where id::text like '5a130000-%';
create temp table t_docs as select id from public.documents where id::text like '5a130000-%' union all select pg_temp.u(99);
grant select on t_all, t_docs to authenticated;

do $body$
declare r record;
begin
    for r in select * from t_callers loop
        perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', r.uid, 'role', 'authenticated', 'iat', r.iat,
            'app_metadata', case when r.student then '{"user_type":"student"}'::jsonb end))::text, true);
        perform set_config('role', 'authenticated', true);
        -- The whole table, then with each filter the app uses.
        insert into t_seen select r.who, 'all', a.id from public.assignments a;
        insert into t_seen select r.who, 'student', a.id from public.assignments a where a.student_user_id = pg_temp.u(3);
        insert into t_seen select r.who, 'score', a.id from public.assignments a where a.document_id = pg_temp.u(10);
        insert into t_seen select r.who, 'embed', a.id from public.assignments a
            left join lateral (select d.id, d.title from public.documents d where d.id = a.document_id) d on true;
        insert into t_seen select r.who, 'old', a.id from t_all a where pg_temp.old_rule (a.student_user_id, a.document_id);
        insert into t_owned select r.who, d.id, coalesce(public.document_role (d.id) = 'owner', false),
            coalesce(d.id = any (public.owned_document_ids ()), false) from t_docs d;
        perform set_config('role', 'postgres', true);
    end loop;
    perform set_config('request.jwt.claims', '', true);
end
$body$;

create function pg_temp.sees(p_who text[]) returns boolean language sql as $f$
select count(*) = cardinality(p_who) and bool_and(
    (select coalesce(array_agg(s.id order by s.id), '{}') from t_seen s where s.who = c.who and s.how = 'all')
    = (select coalesce(array_agg(pg_temp.u(n) order by pg_temp.u(n)), '{}') from unnest(c.sees) n))
from t_callers c where c.who = any (p_who)
$f$;
select pg_temp.chk('01 a teacher sees the assignments of the scores they own, a restricted one''s too and a removed one''s not', $q$
    select pg_temp.sees('{teacher,other_teacher}')$q$);
select pg_temp.chk('02 a student sees their own, and so does one signed in again since a reset', $q$
    select pg_temp.sees('{student,reset_new}')$q$);
select pg_temp.chk('03 an archived student and one signed in before the reset see nothing, even of a score they own', $q$
    select pg_temp.sees('{archived,reset_old,archived_owner}')$q$);
select pg_temp.chk('04 nor does a student removed from the score or from the studio', $q$
    select pg_temp.sees('{removed_from_score,removed_from_studio}')$q$);
select pg_temp.chk('05 nor a link guest, an editor who made the assignment, a stranger or a session with no user', $q$
    select pg_temp.sees('{link_guest,assigner_not_owner,stranger,no_user}')$q$);
select pg_temp.chk('06 no caller''s rows differ from the rule before', $q$
    select (select count(distinct who) from t_seen where how = 'old') = 4
       and not exists (
           (select who, id from t_seen where how = 'all' except select who, id from t_seen where how = 'old')
           union all
           (select who, id from t_seen where how = 'old' except select who, id from t_seen where how = 'all'))$q$);
select pg_temp.chk('07 a filter by student or by score narrows the same rows', $q$
    select not exists (
           (select s.who, s.id from t_seen s join t_all a using (id) where s.how = 'all' and a.student_user_id = pg_temp.u(3)
            except select who, id from t_seen where how = 'student')
           union all
           (select s.who, s.id from t_seen s join t_all a using (id) where s.how = 'all' and a.document_id = pg_temp.u(10)
            except select who, id from t_seen where how = 'score')
           union all
           (select who, id from t_seen where how in ('student', 'score') except select who, id from t_seen where how = 'all'))$q$);
select pg_temp.chk('08 owned_document_ids() lists a score exactly when document_role() says owner', $q$
    select count(*) = 13 * 7 and count(*) filter (where role_says) = 4 and not bool_or(role_says <> list_says) from t_owned$q$);

-- No time limit: with sequential scans discouraged, the old policy still had
-- to call document_role() on every assignment.
set local enable_seqscan = off;
create temp table t_plan (plan text);
grant all on t_plan to authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true) is not null as claims \gset
set local role authenticated;
do $proof$
declare v_line text;
begin
    for v_line in execute 'explain (costs off) select * from public.assignments' loop
        insert into t_plan values (v_line);
    end loop;
end
$proof$;
reset role;
select pg_temp.chk('09 a read with no filter goes through both indexes and asks document_role() nothing', $q$
    select bool_or(plan like '%Index Cond: (student_user_id = %') and bool_or(plan like '%Index Cond: (document_id = ANY %')
       and not bool_or(plan like '%document_role%') from t_plan$q$);
select pg_temp.chk('10 the policy is still the one read policy, for signed-in users', $q$
    select count(*) = 1 and bool_and(p.polname = 'assignments_select' and p.polcmd = 'r' and p.polpermissive
                                     and p.polroles = array['authenticated'::regrole::oid])
       and (select relrowsecurity from pg_class where oid = 'public.assignments'::regclass)
    from pg_policy p where p.polrelid = 'public.assignments'::regclass$q$);
select pg_temp.chk('11 owned_document_ids() is a stable definer function with no argument; signed-in users may call it, anon may not', $q$
    select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public'] and p.pronargs = 0
       and p.proowner = 'postgres'::regrole
       and has_function_privilege('authenticated', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
    from pg_proc p where p.oid = 'public.owned_document_ids()'::regprocedure$q$);

-- PostgREST embeds a score in its assignment through the one key between them;
-- a second would make the embed ambiguous.
select pg_temp.chk('12 assignments has one foreign key to documents, and a read that joins the score keeps every row', $q$
    select (select count(*) = 1 from pg_constraint where conrelid = 'public.assignments'::regclass
            and confrelid = 'public.documents'::regclass and contype = 'f')
       and not exists (
           (select who, id from t_seen where how = 'all' except select who, id from t_seen where how = 'embed')
           union all
           (select who, id from t_seen where how = 'embed' except select who, id from t_seen where how = 'all'))$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
