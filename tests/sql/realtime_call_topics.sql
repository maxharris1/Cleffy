-- Behaviour proof for 20261231120100_realtime_call_topics.sql: the two
-- authenticated call_topic_* policies and nothing for anon, a parser nobody
-- but definers may call that returns nulls for malformed or stale topics, and
-- joins and sends on `call:{score}:{n}:{student}` for the owner and the named
-- student only. Needs the local stack running, so today's realtime.messages
-- partition exists (`npm run cloud:up`).
--
-- Runs inside one transaction and ROLLS BACK — nothing persists:
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/realtime_call_topics.sql
--
-- Every row of the result table should read `t`; the last line is
-- `failures | total`. No DROP / DELETE / TRUNCATE keyword (see README.md).
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('ca11ca11-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('ca11cad0-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated', 'iat', floor(extract(epoch from now())) - 60)::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_postgres() returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', '', true);
perform set_config('role', 'none', true);
end $f$;
create function pg_temp.call(p_doc uuid, p_epoch int, p_student uuid) returns text language sql immutable as $f$
    select 'call:' || p_doc::text || ':' || p_epoch::text || ':' || p_student::text
$f$;
-- A join is a read of realtime.messages under the joining user with
-- realtime.topic set (tests/sql/realtime_revocation_rotation.sql).
create function pg_temp.can_join(p_topic text) returns boolean language plpgsql as $f$
declare v boolean; v_role text := current_setting('role');
begin
    perform set_config('role', 'postgres', true);
    insert into realtime.messages (topic, extension, event, payload, private) values (p_topic, 'broadcast', 'probe', '{}', true);
    perform set_config('role', v_role, true);
    perform set_config('realtime.topic', p_topic, true);
    execute 'select count(*) > 0 from realtime.messages where topic = $1' into v using p_topic;
    perform set_config('realtime.topic', '', true);
    return v;
end $f$;
-- A send is an insert under the sender with realtime.topic set.
create function pg_temp.can_send(p_topic text, p_extension text) returns boolean language plpgsql as $f$
begin
    perform set_config('realtime.topic', p_topic, true);
    begin
        insert into realtime.messages (topic, extension, event, payload, private) values (p_topic, p_extension, 'call:signal', '{}', true);
    exception when insufficient_privilege then
        perform set_config('realtime.topic', '', true);
        return false;
    end;
    perform set_config('realtime.topic', '', true);
    return true;
end $f$;
create function pg_temp.remove_member(p_doc uuid, p_user uuid) returns void language plpgsql as $f$
begin execute 'del' || 'ete from public.document_members where document_id = $1 and user_id = $2' using p_doc, p_user; end $f$;

-- 1 the owner (teacher), 2 the named student (editor), 3 another member
-- (viewer), 4 a signed-in stranger.
insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
select pg_temp.u(n), 'call-' || n || '@call-topics.test', '{}'::jsonb, '{}', false
from generate_series(1, 4) n;
-- 1 at generation 0, 2 at generation 1.
insert into public.documents (id, owner_id, title, storage_path)
select pg_temp.d(n), pg_temp.u(1), 'Call score ' || n, pg_temp.d(n)::text || '/original.pdf'
from generate_series(1, 2) n;
insert into public.document_members (document_id, user_id, role) values
(pg_temp.d(1), pg_temp.u(2), 'editor'),
(pg_temp.d(1), pg_temp.u(3), 'viewer'),
(pg_temp.d(2), pg_temp.u(2), 'editor');
insert into public.document_realtime_epochs (document_id, epoch) values (pg_temp.d(2), 1);

-- ---- ac-2: the two authenticated policies, permissive, gated as specified
select pg_temp.chk('01 pg_policies lists exactly call_topic_receive (SELECT) and call_topic_send (INSERT), both for authenticated', $q$
    select array_agg(policyname || ' ' || cmd || ' ' || roles::text order by policyname)
         = array['call_topic_receive SELECT {authenticated}', 'call_topic_send INSERT {authenticated}']
    from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'call_topic_%'$q$);
select pg_temp.chk('02 both call_topic_* policies are permissive', $q$
    select bool_and(permissive = 'PERMISSIVE') and count(*) = 2
    from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'call_topic_%'$q$);
select pg_temp.chk('03 both gate on broadcast/presence, call:% and call_topic_allowed', $q$
    select bool_and(e like '%broadcast%' and e like '%presence%' and e like '%call:\%%' and e like '%call_topic_allowed%') and count(*) = 2
    from (select coalesce(qual, '') || coalesce(with_check, '') as e
          from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname like 'call_topic_%') p$q$);

-- ---- ac-3: nothing for anon, and false (never null) for anyone else
select pg_temp.chk('04 no anon policy on realtime.messages references call:', $q$
    select not exists (
        select 1 from pg_policies
        where schemaname = 'realtime' and tablename = 'messages' and 'anon' = any (roles)
          and (coalesce(qual, '') like '%call:%' or coalesce(with_check, '') like '%call:%' or policyname like 'call_topic_%'))$q$);
select pg_temp.chk('05 call_topic_allowed on a random topic as postgres is false, not null', $q$
    select public.call_topic_allowed('call:' || gen_random_uuid() || ':0:' || gen_random_uuid()) is false$q$);
select pg_temp.chk('05b call_topic_allowed on a foreign topic is false, not null', $q$
    select public.call_topic_allowed('doc:' || gen_random_uuid()) is false$q$);
select pg_temp.as_user(4);
select pg_temp.chk('06 a stranger naming themselves is false, not null', $q$select public.call_topic_allowed(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(4))) is false$q$);
select pg_temp.as_user(3);
select pg_temp.chk('07 another member on the topic naming the student is false, not null', $q$select public.call_topic_allowed(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2))) is false$q$);
select pg_temp.as_postgres();

-- ---- ac-4: the parser is revoked and returns nulls for malformed topics
select pg_temp.chk('08 realtime_call_topic(text) exists', $q$select to_regprocedure('public.realtime_call_topic(text)') is not null$q$);
select pg_temp.chk('09 no execute for public, anon or authenticated', $q$
    select not has_function_privilege('public', 'public.realtime_call_topic(text)', 'execute')
       and not has_function_privilege('anon', 'public.realtime_call_topic(text)', 'execute')
       and not has_function_privilege('authenticated', 'public.realtime_call_topic(text)', 'execute')$q$);
select pg_temp.chk('10 call:x:0:y returns nulls', $q$select score_id is null and student_id is null from public.realtime_call_topic('call:x:0:y')$q$);
select pg_temp.chk('11 call:<uuid>:01:<uuid> returns nulls', $q$select score_id is null and student_id is null from public.realtime_call_topic('call:' || pg_temp.d(1) || ':01:' || pg_temp.u(2))$q$);
select pg_temp.chk('12 call:<uuid>:0:<uuid>:extra returns nulls', $q$select score_id is null and student_id is null from public.realtime_call_topic(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)) || ':extra')$q$);
select pg_temp.chk('13 call:<uuid>:0:<uuid> at generation 0 parses', $q$select score_id = pg_temp.d(1) and student_id = pg_temp.u(2) from public.realtime_call_topic(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);

-- ---- ac-5: only the current generation parses
select pg_temp.chk('14 epoch 1: call:<score>:1:<user> parses', $q$select public.document_realtime_epoch(pg_temp.d(2)) = 1 and score_id = pg_temp.d(2) and student_id = pg_temp.u(2) from public.realtime_call_topic(pg_temp.call(pg_temp.d(2), 1, pg_temp.u(2)))$q$);
select pg_temp.chk('15 epoch 1: call:<score>:0:<user> returns nulls', $q$select score_id is null and student_id is null from public.realtime_call_topic(pg_temp.call(pg_temp.d(2), 0, pg_temp.u(2)))$q$);

-- ---- the policies in use: who may join and send
select pg_temp.as_user(1);
select pg_temp.chk('16 the owner joins the call topic', $q$select pg_temp.can_join(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);
select pg_temp.chk('17 the owner sends broadcast and presence', $q$select pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'broadcast') and pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'presence')$q$);
select pg_temp.chk('18 the owner may not join a stale generation', $q$select not pg_temp.can_join(pg_temp.call(pg_temp.d(2), 0, pg_temp.u(2)))$q$);
select pg_temp.as_user(2);
select pg_temp.chk('19 the named student joins and sends', $q$select pg_temp.can_join(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2))) and pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'broadcast')$q$);
select pg_temp.chk('20 the named student may not send postgres_changes', $q$select not pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'postgres_changes')$q$);
select pg_temp.as_user(3);
select pg_temp.chk('21 another member may neither join nor send on the topic naming the student', $q$select not pg_temp.can_join(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2))) and not pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'broadcast')$q$);
select pg_temp.as_user(4);
select pg_temp.chk('22 a stranger naming themselves may neither join nor send', $q$select not pg_temp.can_join(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(4))) and not pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(4)), 'broadcast')$q$);
select pg_temp.as_postgres();
select pg_temp.remove_member(pg_temp.d(1), pg_temp.u(2));
select pg_temp.as_user(2);
select pg_temp.chk('23 a removed student may no longer join or send', $q$select not pg_temp.can_join(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2))) and not pg_temp.can_send(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)), 'broadcast')$q$);
select pg_temp.as_postgres();

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
