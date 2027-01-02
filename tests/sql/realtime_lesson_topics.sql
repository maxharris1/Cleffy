\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('1e550000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;
create function pg_temp.r(n int) returns uuid language sql immutable as $f$
    select ('1e550001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;
create function pg_temp.lesson(p_roster uuid) returns text language sql immutable as $f$
    select 'lesson:' || p_roster::text
$f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;
create function pg_temp.as_user(
    n int,
    p_is_anon boolean default false,
    p_iat bigint default floor(extract(epoch from now()))::bigint - 60
) returns void language plpgsql as $f$
begin
    perform set_config(
        'request.jwt.claims',
        jsonb_strip_nulls(jsonb_build_object(
            'sub', pg_temp.u(n),
            'role', 'authenticated',
            'is_anonymous', p_is_anon,
            'iat', p_iat,
            'app_metadata', case when n in (2, 4) then jsonb_build_object('user_type', 'student') else '{}'::jsonb end
        ))::text,
        true
    );
    perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_anon() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    perform set_config('role', 'anon', true);
end $f$;
create function pg_temp.as_postgres() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', '', true);
    perform set_config('role', 'none', true);
end $f$;
create function pg_temp.can_join(p_topic text, p_extension text default 'broadcast') returns boolean language plpgsql as $f$
declare v boolean; v_role text := current_setting('role');
begin
    perform set_config('role', 'postgres', true);
    insert into realtime.messages (topic, extension, event, payload, private) values (p_topic, p_extension, 'probe', '{}', true);
    perform set_config('role', v_role, true);
    perform set_config('realtime.topic', p_topic, true);
    begin
        execute 'select count(*) > 0 from realtime.messages where topic = $1 and extension = $2' into v using p_topic, p_extension;
    exception when insufficient_privilege then
        v := false;
    end;
    perform set_config('realtime.topic', '', true);
    return v;
end $f$;
create function pg_temp.can_send(p_topic text, p_extension text) returns boolean language plpgsql as $f$
begin
    perform set_config('realtime.topic', p_topic, true);
    begin
        insert into realtime.messages (topic, extension, event, payload, private) values (p_topic, p_extension, 'lesson:signal', '{}', true);
    exception when insufficient_privilege then
        perform set_config('realtime.topic', '', true);
        return false;
    end;
    perform set_config('realtime.topic', '', true);
    return true;
end $f$;
create function pg_temp.refused(p_topic text) returns boolean language sql as $f$
    select not pg_temp.can_join(p_topic, 'broadcast') and not pg_temp.can_join(p_topic, 'presence')
       and not pg_temp.can_send(p_topic, 'broadcast') and not pg_temp.can_send(p_topic, 'presence')
$f$;
create function pg_temp.admitted(p_topic text) returns boolean language sql as $f$
    select pg_temp.can_join(p_topic, 'broadcast') and pg_temp.can_join(p_topic, 'presence')
       and pg_temp.can_send(p_topic, 'broadcast') and pg_temp.can_send(p_topic, 'presence')
$f$;

insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
select pg_temp.u(n), 'lesson-' || n || '@lesson-topics.test',
       case when n in (2, 4) then '{"user_type":"student"}'::jsonb else '{}'::jsonb end,
       '{}',
       n = 5
from generate_series(1, 5) n;

insert into public.managed_students
    (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
values
    (pg_temp.r(1), pg_temp.u(1), pg_temp.u(2), 'Lesson Student 1', null, 'code', 'lesson_s1', now()),
    (pg_temp.r(2), pg_temp.u(3), pg_temp.u(4), 'Lesson Student 2', null, 'code', 'lesson_s2', now());

select pg_temp.chk('01 pg_policies lists exactly lesson_topic_receive (SELECT) and lesson_topic_send (INSERT) for authenticated', $q$
    select array_agg(policyname || ' ' || cmd || ' ' || roles::text order by policyname)
         = array['lesson_topic_receive SELECT {authenticated}', 'lesson_topic_send INSERT {authenticated}']
    from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'lesson_topic_%'$q$);
select pg_temp.chk('02 both lesson_topic_* policies are permissive', $q$
    select bool_and(permissive = 'PERMISSIVE') and count(*) = 2
    from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'lesson_topic_%'$q$);
select pg_temp.chk('03 both gate on broadcast/presence, lesson:% and lesson_topic_allowed', $q$
    select bool_and(e like '%broadcast%' and e like '%presence%' and e like '%lesson:\%%' and e like '%lesson_topic_allowed%') and count(*) = 2
    from (select coalesce(qual, '') || coalesce(with_check, '') as e
          from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'lesson_topic_%') p$q$);
select pg_temp.chk('04 no anon policy on realtime.messages references lesson:', $q$
    select not exists (
        select 1 from pg_policies
        where schemaname = 'realtime' and tablename = 'messages' and 'anon' = any (roles)
          and (coalesce(qual, '') like '%lesson:%' or coalesce(with_check, '') like '%lesson:%' or policyname like 'lesson_topic_%'))$q$);
select pg_temp.chk('05 realtime_lesson_topic(text) exists and is revoked from public, anon and authenticated', $q$
    select to_regprocedure('public.realtime_lesson_topic(text)') is not null
       and not has_function_privilege('public', 'public.realtime_lesson_topic(text)', 'execute')
       and not has_function_privilege('anon', 'public.realtime_lesson_topic(text)', 'execute')
       and not has_function_privilege('authenticated', 'public.realtime_lesson_topic(text)', 'execute')$q$);
select pg_temp.chk('06 lesson_topic_allowed(text) is revoked from public and anon, granted to authenticated', $q$
    select not has_function_privilege('public', 'public.lesson_topic_allowed(text)', 'execute')
       and not has_function_privilege('anon', 'public.lesson_topic_allowed(text)', 'execute')
       and has_function_privilege('authenticated', 'public.lesson_topic_allowed(text)', 'execute')$q$);
select pg_temp.chk('07 both functions are security definer with search_path = public', $q$
    select bool_and(prosecdef and proconfig @> array['search_path=public']) and count(*) = 2
    from pg_proc
    where oid in ('public.realtime_lesson_topic(text)'::regprocedure, 'public.lesson_topic_allowed(text)'::regprocedure)$q$);

select pg_temp.chk('08 realtime_lesson_topic parses a canonical lower-case roster uuid', $q$select public.realtime_lesson_topic(pg_temp.lesson(pg_temp.r(1))) = pg_temp.r(1)$q$);
select pg_temp.chk('09 realtime_lesson_topic returns null for lesson:', $q$select public.realtime_lesson_topic('lesson:') is null$q$);
select pg_temp.chk('10 realtime_lesson_topic returns null for lesson:{uuid}:x', $q$select public.realtime_lesson_topic(pg_temp.lesson(pg_temp.r(1)) || ':x') is null$q$);
select pg_temp.chk('11 realtime_lesson_topic returns null for lesson:{uuid}:', $q$select public.realtime_lesson_topic(pg_temp.lesson(pg_temp.r(1)) || ':') is null$q$);
select pg_temp.chk('12 realtime_lesson_topic returns null for an upper-case uuid', $q$select public.realtime_lesson_topic('lesson:' || upper(pg_temp.r(1)::text)) is null$q$);
select pg_temp.chk('13 realtime_lesson_topic returns null for a non-uuid', $q$select public.realtime_lesson_topic('lesson:not-a-uuid') is null$q$);
select pg_temp.chk('14 realtime_lesson_topic returns null for a g-prefixed uuid', $q$select public.realtime_lesson_topic('lesson:g' || substr(pg_temp.r(1)::text, 2)) is null$q$);
select pg_temp.chk('15 realtime_lesson_topic returns null for a 35-character uuid', $q$select public.realtime_lesson_topic('lesson:' || left(pg_temp.r(1)::text, 35)) is null$q$);
select pg_temp.chk('16 realtime_lesson_topic returns null for foreign topics and null', $q$
    select public.realtime_lesson_topic('doc:' || pg_temp.r(1)) is null
       and public.realtime_lesson_topic('call:' || pg_temp.r(1) || ':0:' || pg_temp.u(2)) is null
       and public.realtime_lesson_topic(null) is null$q$);
select pg_temp.chk('17 lesson_topic_allowed with null auth.uid() is false, not null', $q$select public.lesson_topic_allowed(pg_temp.lesson(pg_temp.r(1))) is false$q$);

select pg_temp.as_user(1);
select pg_temp.chk('17b lesson_topic_allowed returns false (not null) for unknown, malformed, foreign and null topics', $q$
    select public.lesson_topic_allowed(pg_temp.lesson(pg_temp.r(99))) is false
       and public.lesson_topic_allowed('lesson:') is false
       and public.lesson_topic_allowed(pg_temp.lesson(pg_temp.r(1)) || ':x') is false
       and public.lesson_topic_allowed('lesson:' || upper(pg_temp.r(1)::text)) is false
       and public.lesson_topic_allowed('lesson:not-a-uuid') is false
       and public.lesson_topic_allowed('doc:' || pg_temp.r(1)) is false
       and public.lesson_topic_allowed(null) is false$q$);
select pg_temp.chk('20 teacher 1 receives broadcast on lesson:{r1}', $q$select pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'broadcast')$q$);
select pg_temp.chk('20b teacher 1 receives presence on lesson:{r1}', $q$select pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'presence')$q$);
select pg_temp.chk('20c teacher 1 sends broadcast on lesson:{r1}', $q$select pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'broadcast')$q$);
select pg_temp.chk('20d teacher 1 sends presence on lesson:{r1}', $q$select pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'presence')$q$);
select pg_temp.chk('20e teacher 1 is refused postgres_changes on lesson:{r1}', $q$select not pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'postgres_changes') and not pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'postgres_changes')$q$);
select pg_temp.chk('22 teacher 1 is refused on lesson:', $q$select pg_temp.refused('lesson:')$q$);
select pg_temp.chk('22b teacher 1 is refused on lesson:{r1}:x', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)) || ':x')$q$);
select pg_temp.chk('22c teacher 1 is refused on lesson:{r1}:', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)) || ':')$q$);
select pg_temp.chk('22d teacher 1 is refused on an upper-case uuid', $q$select pg_temp.refused('lesson:' || upper(pg_temp.r(1)::text))$q$);
select pg_temp.chk('22e teacher 1 is refused on a non-uuid', $q$select pg_temp.refused('lesson:not-a-uuid')$q$);
select pg_temp.chk('22f teacher 1 is refused on a g-prefixed uuid', $q$select pg_temp.refused('lesson:g' || substr(pg_temp.r(1)::text, 2))$q$);
select pg_temp.chk('22g teacher 1 is refused on a 35-character uuid', $q$select pg_temp.refused('lesson:' || left(pg_temp.r(1)::text, 35))$q$);

select pg_temp.as_user(2);
select pg_temp.chk('21 student 1 receives broadcast on lesson:{r1}', $q$select pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'broadcast')$q$);
select pg_temp.chk('21b student 1 receives presence on lesson:{r1}', $q$select pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'presence')$q$);
select pg_temp.chk('21c student 1 sends broadcast on lesson:{r1}', $q$select pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'broadcast')$q$);
select pg_temp.chk('21d student 1 sends presence on lesson:{r1}', $q$select pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'presence')$q$);
select pg_temp.chk('21e student 1 is refused postgres_changes on lesson:{r1}', $q$select not pg_temp.can_join(pg_temp.lesson(pg_temp.r(1)), 'postgres_changes') and not pg_temp.can_send(pg_temp.lesson(pg_temp.r(1)), 'postgres_changes')$q$);
select pg_temp.chk('23 student 1 is refused on malformed topics without error', $q$
    select pg_temp.refused('lesson:')
       and pg_temp.refused(pg_temp.lesson(pg_temp.r(1)) || ':x')
       and pg_temp.refused('lesson:' || upper(pg_temp.r(1)::text))
       and pg_temp.refused('lesson:not-a-uuid')$q$);

select pg_temp.as_postgres();
select pg_temp.as_anon();
select pg_temp.chk('24 anon is refused on malformed topics without error', $q$
    select pg_temp.refused('lesson:')
       and pg_temp.refused(pg_temp.lesson(pg_temp.r(1)) || ':x')
       and pg_temp.refused('lesson:' || upper(pg_temp.r(1)::text))
       and pg_temp.refused('lesson:not-a-uuid')$q$);
select pg_temp.chk('32 signed-out anon is refused on lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);

select pg_temp.as_postgres();
select pg_temp.as_user(3);
select pg_temp.chk('30 teacher 2 is admitted on own roster lesson:{r2} (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(2)))$q$);
select pg_temp.chk('30b teacher 2 is refused on teacher 1''s lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.chk('30c teacher 2 is refused on an unknown roster uuid', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(99)))$q$);

select pg_temp.as_user(4);
select pg_temp.chk('31 student 2 is admitted on own roster lesson:{r2} (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(2)))$q$);
select pg_temp.chk('31b student 2 is refused on student 1''s lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);

select pg_temp.as_user(5, true);
select pg_temp.chk('33 authenticated is_anonymous guest is refused on lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);

select pg_temp.as_postgres();
update public.managed_students set access_revoked_at = now() where id = pg_temp.r(1);

select pg_temp.as_user(2);
select pg_temp.chk('40 revoked student 1 (pre-revocation iat) is refused on lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(2, false, null);
select pg_temp.chk('41 revoked student 1 (missing iat) is refused on lesson:{r1}', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(1);
select pg_temp.chk('42 teacher 1 stays admitted on lesson:{r1} after student revocation (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(2, false, ceil(extract(epoch from clock_timestamp()))::bigint + 1);
select pg_temp.chk('43 student 1 with post-revocation iat is re-admitted on lesson:{r1} (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(1)))$q$);

select pg_temp.as_postgres();
update public.managed_students set archived_at = now() where id = pg_temp.r(1);

select pg_temp.as_user(1);
select pg_temp.chk('50 teacher 1 is refused on lesson:{r1} once archived_at is set', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(2);
select pg_temp.chk('51 student 1 (pre-revocation iat) is refused on lesson:{r1} once archived_at is set', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(2, false, ceil(extract(epoch from clock_timestamp()))::bigint + 1);
select pg_temp.chk('52 student 1 (fresh iat) is refused on lesson:{r1} once archived_at is set', $q$select pg_temp.refused(pg_temp.lesson(pg_temp.r(1)))$q$);
select pg_temp.as_user(3);
select pg_temp.chk('53 teacher 2 stays admitted on unarchived lesson:{r2} (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(2)))$q$);
select pg_temp.as_user(4);
select pg_temp.chk('54 student 2 stays admitted on unarchived lesson:{r2} (control)', $q$select pg_temp.admitted(pg_temp.lesson(pg_temp.r(2)))$q$);

select pg_temp.as_postgres();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
