\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('ca11ca11-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$
    select ('ca11cad0-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;
create function pg_temp.call(p_doc uuid, p_epoch int, p_student uuid) returns text language sql immutable as $f$
    select 'call:' || p_doc::text || ':' || p_epoch::text || ':' || p_student::text
$f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;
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
create function pg_temp.as_anon() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    perform set_config('role', 'anon', true);
end $f$;
create function pg_temp.as_link_viewer(p_doc uuid) returns void language plpgsql as $f$
declare v_link uuid;
begin
    perform set_config('role', 'postgres', true);
    select id into v_link from public.share_links where document_id = p_doc and general and revoked_at is null;
    perform set_config('request.jwt.claims', json_build_object('iss', 'cleffy-share', 'role', 'anon',
        'cleffy_link', json_build_object('doc', p_doc, 'link', v_link, 'v', 1))::text, true);
    perform set_config('role', 'anon', true);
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
        insert into realtime.messages (topic, extension, event, payload, private) values (p_topic, p_extension, 'call:signal', '{}', true);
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

insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
select pg_temp.u(n), 'call-' || n || '@call-topics.test', '{}'::jsonb, '{}', false
from generate_series(1, 4) n;

insert into public.documents (id, owner_id, title, storage_path)
select pg_temp.d(n), pg_temp.u(1), 'Call score ' || n, pg_temp.d(n)::text || '/original.pdf'
from generate_series(1, 2) n;

insert into public.document_members (document_id, user_id, role) values
    (pg_temp.d(1), pg_temp.u(2), 'editor'),
    (pg_temp.d(1), pg_temp.u(3), 'viewer'),
    (pg_temp.d(2), pg_temp.u(2), 'editor');

insert into public.document_realtime_epochs (document_id, epoch) values (pg_temp.d(2), 1);

select pg_temp.chk('01 no policy on realtime.messages references call_topic_ or call:', $q$
    select not exists (
        select 1 from pg_policies
        where schemaname = 'realtime' and tablename = 'messages'
          and (policyname like 'call_topic_%'
               or coalesce(qual, '') like '%call:%'
               or coalesce(with_check, '') like '%call:%'
               or coalesce(qual, '') like '%call_topic_allowed%'
               or coalesce(with_check, '') like '%call_topic_allowed%')
    )$q$);
select pg_temp.chk('02 call_topic_allowed(text) and realtime_call_topic(text) do not exist', $q$
    select to_regprocedure('public.call_topic_allowed(text)') is null
       and to_regprocedure('public.realtime_call_topic(text)') is null$q$);
select pg_temp.chk('03 lesson_topic policies and functions remain intact', $q$
    select (select array_agg(policyname || ' ' || cmd || ' ' || roles::text order by policyname)
            from pg_policies
            where schemaname = 'realtime' and tablename = 'messages' and policyname like 'lesson_topic_%')
         = array['lesson_topic_receive SELECT {authenticated}', 'lesson_topic_send INSERT {authenticated}']
       and to_regprocedure('public.lesson_topic_allowed(text)') is not null
       and to_regprocedure('public.realtime_lesson_topic(text)') is not null$q$);

select pg_temp.as_user(1);
select pg_temp.chk('04 owner is refused on score 1 call topic at generation 0', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);
select pg_temp.chk('05 owner is refused on score 2 call topic at generation 1', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(2), 1, pg_temp.u(2)))$q$);

select pg_temp.as_user(2);
select pg_temp.chk('06 named student is refused on score 1 call topic at generation 0', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);
select pg_temp.chk('07 named student is refused on score 2 call topic at generation 1', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(2), 1, pg_temp.u(2)))$q$);

select pg_temp.as_user(3);
select pg_temp.chk('08 another member is refused on score 1 call topic', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);

select pg_temp.as_user(4);
select pg_temp.chk('09 signed-in stranger is refused on score 1 call topic', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);
select pg_temp.chk('10 signed-in stranger naming self is refused on score 1 call topic', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(4)))$q$);

select pg_temp.as_postgres();
select pg_temp.as_anon();
select pg_temp.chk('11 anon is refused on score 1 call topic', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);

select pg_temp.as_postgres();
select pg_temp.as_user(1);
select pg_temp.chk('12 owner opens a general viewer link on score 1', $q$select count(*) >= 0 from public.set_general_access(pg_temp.d(1), 'anyone', 'viewer')$q$);

select pg_temp.as_postgres();
select pg_temp.as_link_viewer(pg_temp.d(1));
select pg_temp.chk('13 link viewer token is live on score 1 (control for 14)', $q$select public.link_view_access() ->> 'status' = 'open'$q$);
select pg_temp.chk('14 signed-out link viewer is refused on score 1 call topic', $q$select pg_temp.refused(pg_temp.call(pg_temp.d(1), 0, pg_temp.u(2)))$q$);

select pg_temp.as_postgres();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
