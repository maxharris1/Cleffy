-- Local Supabase only. GoTrue's dblink session needs committed fixtures
-- and faults, including a temporarily renamed admin_alert_config.enabled.
-- PostgreSQL 17 doesn't forward dblink warnings to psql, so 84 repeats
-- the six auth writes in this transaction for the stderr warning count.
\set ON_ERROR_STOP on
\o /dev/null
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to service_role;

create temp table t_pokes (at timestamptz not null default clock_timestamp());
grant all on t_pokes to service_role;

create temp table t_queue_mark (label text primary key, max_id bigint not null);
grant all on t_queue_mark to service_role;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.runs(p_name text, p_sql text) returns void language plpgsql as $f$
begin
    execute p_sql;
    insert into t_results values (p_name, true, null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.as_service() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    perform set_config('role', 'service_role', true);
end $f$;

grant execute on all functions in schema pg_temp to service_role;

\if :{?peer_password}
\else
\set peer_password postgres
\endif
create extension if not exists dblink with schema extensions;
select extensions.dblink_connect(conn, format('host=%s port=%s dbname=%s user=%s password=%s',
    coalesce(nullif(host(inet_server_addr()), '127.0.0.1'), 'supabase_db_cleffy'),
    coalesce(inet_server_port(), 5432), current_database(), login, :'peer_password'))
from (values ('gotrue', 'supabase_auth_admin'), ('admin', 'postgres')) as peers(conn, login);

create function pg_temp.check_teacher_alert(p_name text, p_fixture int, p_guest boolean, p_expected int)
returns void language sql as $f$
    insert into t_results
    select p_name, is_guest is not distinct from p_guest and alerts = p_expected,
           format('anonymous=%s, alerts=%s', is_guest, alerts)
    from extensions.dblink('admin', format($q$
        select bool_and(u.is_anonymous), count(a.id)
        from fixtures f
        left join auth.users u on u.id = f.id
        left join public.admin_activity_alerts a on a.source_key = 'new_teacher:' || f.id
        where f.n = %s
    $q$, p_fixture)) as result(is_guest boolean, alerts bigint)
$f$;

do $proof$
begin
    perform extensions.dblink_exec('admin', $setup$
        set lock_timeout = '30s';
        create temp table fixtures as
            select n, ('ad000000-0000-4000-8000-000000000' || n)::uuid as id
            from generate_series(121, 126) as n;
        create temp view fixtures_absent as
            select not exists (select from auth.users where id in (select id from fixtures))
               and not exists (select from public.guest_email_verifications where user_id in (select id from fixtures))
               and not exists (select from public.admin_activity_alerts where source_key in (select 'new_teacher:' || id from fixtures)) as ok;
        do $$ begin
            if not (select ok from fixtures_absent) then
                raise exception 'admin alert fixture already exists';
            end if;
        end $$;
        create temp table saved_config as table public.admin_alert_config;
        delete from public.admin_alert_config;
        insert into public.admin_alert_config (enabled, recipient_email, excluded_user_ids, excluded_emails)
        values (true, 'ops@example.invalid', array['ad000000-0000-4000-8000-000000000124']::uuid[],
                array['EXCLUDED@example.invalid', 'EXCLUDED-GUEST@example.invalid']);
    $setup$);

    begin
        perform extensions.dblink_exec('gotrue', $signups$
            set lock_timeout = '30s';
            do $$
            declare
                gate jsonb := '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}';
            begin
                perform set_config('role', 'supabase_auth_admin', true);
                insert into auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
                select ('ad000000-0000-4000-8000-000000000' || n)::uuid, 'authenticated', 'authenticated',
                       email, metadata::jsonb, gate, guest
                from (values
                    (121, 'gotrue-teacher@example.invalid', '{"user_type":"teacher"}', false),
                    (122, null, '{}', true),
                    (123, 'gotrue-student@example.invalid', '{"user_type":"student"}', false),
                    (124, 'excluded-id@example.invalid', '{"user_type":"teacher"}', false),
                    (125, 'Excluded@Example.Invalid', '{"user_type":"teacher"}', false),
                    (126, null, '{}', true)
                ) as accounts(n, email, metadata, guest);
            end $$;
        $signups$);
        perform pg_temp.check_teacher_alert('05a teacher sign-up queues one alert', 121, false, 1);
        perform pg_temp.check_teacher_alert('05b anonymous guest queues nothing', 122, true, 0);
        perform pg_temp.check_teacher_alert('05c roster student queues nothing', 123, false, 0);
        perform pg_temp.check_teacher_alert('05d excluded_user_ids account queues nothing', 124, false, 0);
        perform pg_temp.check_teacher_alert('05e excluded_emails ignores case', 125, false, 0);
        perform pg_temp.check_teacher_alert('05f guest before excluded upgrade queues nothing', 126, true, 0);

        perform extensions.dblink_exec('admin', $verify$
            insert into public.guest_email_verifications (user_id, email, verified_email, code_hash, expires_at, verified_at)
            select id, email, email, 'h', now() + interval '15 minutes', clock_timestamp()
            from fixtures join (values (121, 'gotrue-teacher@example.invalid'),
                                       (122, 'gotrue-guest@example.invalid'),
                                       (126, 'excluded-guest@example.invalid')) as verified(n, email) using (n)
        $verify$);
        perform extensions.dblink_exec('gotrue', $upgrade$
            do $$ begin
                perform set_config('role', 'supabase_auth_admin', true);
                update auth.users set email = 'gotrue-guest@example.invalid', is_anonymous = false
                where id = 'ad000000-0000-4000-8000-000000000122';
                update auth.users set email = 'excluded-guest@example.invalid', is_anonymous = false
                where id = 'ad000000-0000-4000-8000-000000000126';
                update auth.users set is_anonymous = false, updated_at = now()
                where id = 'ad000000-0000-4000-8000-000000000121';
                update auth.users set is_anonymous = false, last_sign_in_at = now()
                where id = 'ad000000-0000-4000-8000-000000000121';
            end $$;
        $upgrade$);
        perform pg_temp.check_teacher_alert('06a guest upgrade queues one alert', 122, false, 1);
        perform pg_temp.check_teacher_alert('06b excluded guest upgrade queues nothing', 126, false, 0);
        perform pg_temp.check_teacher_alert('06c repeated updates keep one teacher alert', 121, false, 1);

        perform extensions.dblink_exec('gotrue', $repeat$
            do $$ begin
                perform set_config('role', 'supabase_auth_admin', true);
                update auth.users set is_anonymous = true, email = null
                where id = 'ad000000-0000-4000-8000-000000000121';
                update auth.users set is_anonymous = false, email = 'gotrue-teacher@example.invalid'
                where id = 'ad000000-0000-4000-8000-000000000121' and is_anonymous;
                if not found then
                    raise exception 'already alerted teacher did not upgrade from a guest';
                end if;
            end $$;
        $repeat$);
        perform pg_temp.check_teacher_alert('06d upgrading an already alerted teacher keeps one alert', 121, false, 1);
    exception when others then
        insert into t_results values ('06 supabase_auth_admin writes', false, sqlstate || ' ' || sqlerrm);
    end;

    perform extensions.dblink_exec('admin', $cleanup$
        delete from public.admin_activity_alerts where source_key in (select 'new_teacher:' || id from fixtures);
        delete from auth.users where id in (select id from fixtures);
        delete from public.admin_alert_config;
        insert into public.admin_alert_config table saved_config;
    $cleanup$);
end $proof$;

select pg_temp.chk('07 committed users, verifications and alerts removed; original config restored', $q$
    select ok from extensions.dblink('admin', $check$
        select ok and (select to_jsonb(c) from public.admin_alert_config c)
                      is not distinct from (select to_jsonb(c) from saved_config c)
        from fixtures_absent
    $check$) as result(ok boolean)$q$);

create temp table t_auth_faults as
select ('ad000000-0000-4000-8000-000000000' || signup_n)::uuid as signup_id,
       ('ad000000-0000-4000-8000-000000000' || upgrade_n)::uuid as upgrade_id,
       fault, signup_case, upgrade_case, expected_status, inject, undo
from (values
    (131, 134, 'outbox failure', 'a', 'b', null, $inject$
        create function public.t_fail_auth_outbox() returns trigger language plpgsql as $$
        begin raise exception 'injected outbox failure'; end $$;
        create trigger t_fail_auth_outbox before insert on public.admin_activity_alerts
            for each row execute function public.t_fail_auth_outbox();
    $inject$, $undo$
        drop trigger t_fail_auth_outbox on public.admin_activity_alerts;
        drop function public.t_fail_auth_outbox();
    $undo$),
    (132, 135, 'poke failure', 'c', 'd', 'pending', $inject$
        create or replace function public.poke_admin_alerts_worker() returns void
        language plpgsql security definer set search_path = '' as $$
        begin raise exception 'injected poke failure'; end $$;
    $inject$, pg_get_functiondef('public.poke_admin_alerts_worker()'::regprocedure)),
    (133, 136, 'broken config', 'e', 'f', null,
        'alter table public.admin_alert_config rename column enabled to enabled_broken',
        'alter table public.admin_alert_config rename column enabled_broken to enabled')
) as faults(signup_n, upgrade_n, fault, signup_case, upgrade_case, expected_status, inject, undo);

create temp view t_auth_cases as
    select signup_id as id, signup_case || ' ' || fault || ' on sign-up' as label, expected_status from t_auth_faults
    union all
    select upgrade_id, upgrade_case || ' ' || fault || ' on upgrade', expected_status from t_auth_faults;

do $proof$
declare
    f t_auth_faults;
    undo_fault text;
begin
    perform extensions.dblink_exec('admin', $setup$
        truncate fixtures;
        insert into fixtures
            select n, ('ad000000-0000-4000-8000-000000000' || n)::uuid
            from generate_series(131, 136) as n;
        do $$ begin
            if not (select ok from fixtures_absent) then
                raise exception 'admin alert fixture already exists';
            end if;
        end $$;
        delete from public.admin_alert_config;
        insert into public.admin_alert_config (enabled, recipient_email) values (true, 'ops@example.invalid');
    $setup$);

    begin
        perform extensions.dblink_exec('gotrue', $guests$
            set local role supabase_auth_admin;
            insert into auth.users (id, aud, role, raw_app_meta_data, raw_user_meta_data, is_anonymous)
            select ('ad000000-0000-4000-8000-000000000' || n)::uuid, 'authenticated', 'authenticated', '{}',
                   '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', true
            from generate_series(134, 136) as n;
        $guests$);
        perform extensions.dblink_exec('admin', $verify$
            insert into public.guest_email_verifications (user_id, email, verified_email, code_hash, expires_at, verified_at)
            select id, id || '@example.invalid', id || '@example.invalid', 'h', now() + interval '15 minutes', clock_timestamp()
            from fixtures where n >= 134;
        $verify$);
        for f in select * from t_auth_faults order by signup_id loop
            perform extensions.dblink_exec('admin', f.inject);
            undo_fault := f.undo;
            perform extensions.dblink_exec('gotrue', format($writes$
                set local role supabase_auth_admin;
                insert into auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
                values (%1$L, 'authenticated', 'authenticated', %1$L || '@example.invalid', '{"user_type":"teacher"}',
                        '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', false);
                update auth.users set email = id || '@example.invalid', is_anonymous = false
                where id = %2$L and is_anonymous;
            $writes$, f.signup_id, f.upgrade_id));
            perform extensions.dblink_exec('admin', undo_fault);
            undo_fault := null;
        end loop;

        insert into t_results
        select '08' || c.label, u.is_guest is false and u.status is not distinct from c.expected_status,
               format('anonymous=%s, alert=%s', u.is_guest, coalesce(u.status, 'absent'))
        from t_auth_cases c
        left join extensions.dblink('admin', $check$
            select u.id, u.is_anonymous, a.status
            from fixtures f join auth.users u using (id)
            left join public.admin_activity_alerts a on a.source_key = 'new_teacher:' || u.id
        $check$) as u(id uuid, is_guest boolean, status text) using (id);
    exception when others then
        insert into t_results values ('08 supabase_auth_admin writes', false, sqlstate || ' ' || sqlerrm);
    end;

    if undo_fault is not null then
        perform extensions.dblink_exec('admin', undo_fault);
    end if;
    perform extensions.dblink_exec('admin', $cleanup$
        delete from public.admin_activity_alerts where source_key in (select 'new_teacher:' || id from fixtures);
        delete from auth.users where id in (select id from fixtures);
        delete from public.admin_alert_config;
        insert into public.admin_alert_config table saved_config;
    $cleanup$);
end $proof$;

select pg_temp.chk('08g committed fixtures removed, config and poke restored, fault trigger gone', $q$
    select ok and poke = (select undo from t_auth_faults where fault = 'poke failure')
    from extensions.dblink('admin', $check$
        select ok and (select to_jsonb(c) from public.admin_alert_config c)
                      is not distinct from (select to_jsonb(c) from saved_config c)
               and exists (select from pg_attribute where attrelid = 'public.admin_alert_config'::regclass
                           and attname = 'enabled' and not attisdropped)
               and not exists (select from pg_trigger where tgrelid = 'public.admin_activity_alerts'::regclass
                               and tgname = 't_fail_auth_outbox')
               and to_regprocedure('public.t_fail_auth_outbox()') is null,
               pg_get_functiondef('public.poke_admin_alerts_worker()'::regprocedure)
        from fixtures_absent
    $check$) as result(ok boolean, poke text)$q$);
select extensions.dblink_disconnect('gotrue');
select extensions.dblink_disconnect('admin');

create function pg_temp.signup_teacher(p_id uuid, p_email text) returns void language sql as $f$
    insert into auth.users (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, is_anonymous)
    values (p_id, 'authenticated', 'authenticated', p_email, '{"user_type":"teacher"}',
            '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', false)
$f$;

delete from public.admin_activity_alerts;
delete from vault.secrets where name in ('admin_alerts_url', 'admin_alerts_secret');

select pg_temp.chk('01 both functions are SECURITY DEFINER with search_path pinned empty', $q$
    select count(*) = 2
       and bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
    from pg_proc p
    where p.oid in (
        'public.poke_admin_alerts_worker()'::regprocedure,
        'public.admin_activity_alerts_tick()'::regprocedure
    )$q$);

select pg_temp.chk('02 both functions are executable by service_role only with no PUBLIC proacl entry', $q$
    select count(*) = 2
       and bool_and(
           has_function_privilege('service_role', p.oid, 'execute')
           and not has_function_privilege('public', p.oid, 'execute')
           and not has_function_privilege('anon', p.oid, 'execute')
           and not has_function_privilege('authenticated', p.oid, 'execute')
           and p.proacl is not null
           and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
           and not exists (select 1 from unnest(p.proacl::text[]) e where e like '=X/%')
       )
    from pg_proc p
    where p.oid in (
        'public.poke_admin_alerts_worker()'::regprocedure,
        'public.admin_activity_alerts_tick()'::regprocedure
    )$q$);

select pg_temp.chk('03 cron.job schedules admin-activity-alerts every 5 minutes calling admin_activity_alerts_tick', $q$
    select count(*) = 1
       and bool_and(
           schedule = '*/5 * * * *'
           and command like '%admin_activity_alerts_tick%'
       )
    from cron.job
    where jobname = 'admin-activity-alerts'$q$);

insert into t_queue_mark (label, max_id)
select 'before_absent', coalesce(max(id), 0) from net.http_request_queue;

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values ('demo_visit', 'absent:due', now() - interval '1 minute', now() - interval '1 minute');

select pg_temp.as_service();
select pg_temp.runs('10 poke returns without raising when Vault secrets are absent', $q$
    select public.poke_admin_alerts_worker()$q$);
select pg_temp.runs('11 tick with due row returns without raising when Vault secrets are absent', $q$
    select public.admin_activity_alerts_tick()$q$);
reset role;

select pg_temp.chk('12 no net.http_request_queue row is queued when Vault secrets are absent', $q$
    select not exists (
        select 1
        from net.http_request_queue
        where id > (select max_id from t_queue_mark where label = 'before_absent')
    )$q$);

insert into t_queue_mark (label, max_id)
select 'before_poke', coalesce(max(id), 0) from net.http_request_queue;

select vault.create_secret('http://127.0.0.1:9/admin-alerts/', 'admin_alerts_url', 'proof');
select vault.create_secret('s3cret', 'admin_alerts_secret', 'proof');

select pg_temp.as_service();
select pg_temp.runs('20 poke queues HTTP POST when Vault secrets are present', $q$
    select public.poke_admin_alerts_worker()$q$);
reset role;

select pg_temp.chk('21 exactly one net.http_request_queue row has trimmed URL, POST method, and secret header', $q$
    select count(*) = 1
       and bool_and(
           url = 'http://127.0.0.1:9/admin-alerts'
           and method = 'POST'
           and headers ->> 'x-admin-alerts-secret' = 's3cret'
           and coalesce(headers ->> 'Content-Type', headers ->> 'content-type') = 'application/json'
           and timeout_milliseconds = 5000
       )
    from net.http_request_queue
    where id > (select max_id from t_queue_mark where label = 'before_poke')$q$);

create or replace function public.poke_admin_alerts_worker ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into pg_temp.t_pokes default values;
end;
$$;

delete from public.admin_activity_alerts;
truncate t_pokes;

select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;
select pg_temp.chk('30a tick with no rows does not call poke', $q$
    select count(*) = 0 from t_pokes$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values ('demo_visit', 'tick:future', now(), now() + interval '10 minutes');
select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;
select pg_temp.chk('30b tick with only future next_attempt_at does not call poke', $q$
    select count(*) = 0 from t_pokes$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at, claim_token, claimed_until)
values ('demo_visit', 'tick:leased', now() - interval '2 minutes', now() - interval '1 minute', gen_random_uuid(), now() + interval '2 minutes');
select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;
select pg_temp.chk('30c tick with only actively leased pending row does not call poke', $q$
    select count(*) = 0 from t_pokes$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values ('new_teacher', 'tick:due', now() - interval '2 minutes', now() - interval '1 minute');
select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;
select pg_temp.chk('30d tick with due pending row calls poke exactly once', $q$
    select count(*) = 1 from t_pokes$q$);

delete from public.admin_activity_alerts where source_key = 'tick:due';
truncate t_pokes;
update public.admin_activity_alerts
set claimed_until = now()
where source_key = 'tick:leased';
select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;
select pg_temp.chk('30e tick with expired lease pending row calls poke exactly once', $q$
    select count(*) = 1 from t_pokes$q$);

delete from public.admin_activity_alerts;
truncate t_pokes;

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, status, next_attempt_at, created_at, sent_at)
values
    ('demo_visit',  'purge:sent_old',       now() - interval '31 days', 'sent',       now() - interval '31 days', now() - interval '31 days', now() - interval '31 days'),
    ('demo_visit',  'purge:suppressed_old', now() - interval '31 days', 'suppressed', now() - interval '31 days', now() - interval '31 days', null),
    ('new_teacher', 'purge:dropped_old',    now() - interval '31 days', 'dropped',    now() - interval '31 days', now() - interval '31 days', null),
    ('demo_visit',  'purge:sent_new',       now() - interval '40 days', 'sent',       now() - interval '40 days', now() - interval '40 days', now() - interval '29 days'),
    ('demo_visit',  'purge:suppressed_new', now() - interval '29 days', 'suppressed', now() - interval '29 days', now() - interval '29 days', null),
    ('new_teacher', 'purge:dropped_new',    now() - interval '29 days', 'dropped',    now() - interval '29 days', now() - interval '29 days', null),
    ('new_teacher', 'purge:pending_old',    now() - interval '40 days', 'pending',    now() + interval '10 minutes', now() - interval '40 days', null);

select pg_temp.as_service();
select public.admin_activity_alerts_tick();
reset role;

select pg_temp.chk('40 tick deletes sent/suppressed/dropped older than 30 days and keeps newer and pending rows', $q$
    select (select count(*) from public.admin_activity_alerts) = 4
       and not exists (
           select 1 from public.admin_activity_alerts
           where source_key in ('purge:sent_old', 'purge:suppressed_old', 'purge:dropped_old')
       )
       and (
           select count(*) from public.admin_activity_alerts
           where source_key in ('purge:sent_new', 'purge:suppressed_new', 'purge:dropped_new', 'purge:pending_old')
       ) = 4
       and (select count(*) from t_pokes) = 0$q$);

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261210130000_admin_activity_alerts_poke.sql
reset client_min_messages;

select pg_temp.chk('50 rerun preserves SECURITY DEFINER, empty search_path, grants, and single cron job', $q$
    select (
        select count(*) = 2
           and bool_and(
               p.prosecdef
               and p.proconfig @> array['search_path=""']
               and has_function_privilege('service_role', p.oid, 'execute')
               and not has_function_privilege('public', p.oid, 'execute')
               and not has_function_privilege('anon', p.oid, 'execute')
               and not has_function_privilege('authenticated', p.oid, 'execute')
               and p.proacl is not null
               and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
               and not exists (select 1 from unnest(p.proacl::text[]) e where e like '=X/%')
           )
        from pg_proc p
        where p.oid in (
            'public.poke_admin_alerts_worker()'::regprocedure,
            'public.admin_activity_alerts_tick()'::regprocedure
        )
    ) and (
        select count(*) = 1
           and bool_and(
               schedule = '*/5 * * * *'
               and command like '%admin_activity_alerts_tick%'
           )
        from cron.job
        where jobname = 'admin-activity-alerts'
    )$q$);

insert into t_queue_mark (label, max_id)
select 'after_rerun', coalesce(max(id), 0) from net.http_request_queue;

select pg_temp.as_service();
select public.poke_admin_alerts_worker();
reset role;

select pg_temp.chk('51 rerun restores real poke function', $q$
    select count(*) = 1
       and bool_and(url = 'http://127.0.0.1:9/admin-alerts' and method = 'POST')
    from net.http_request_queue
    where id > (select max_id from t_queue_mark where label = 'after_rerun')$q$);

create or replace function public.poke_admin_alerts_worker ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into pg_temp.t_pokes default values;
end;
$$;

delete from public.admin_activity_alerts;
truncate t_pokes;

delete from public.admin_alert_config;
insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid());
select pg_temp.chk('60 config row absent: demo_visit queues nothing', $q$
    select (select count(*) from public.admin_activity_alerts) = 0
       and (select count(*) from t_pokes) = 0$q$);

select pg_temp.signup_teacher('ad000000-0000-4000-8000-000000000101', 'signup-01@example.invalid');
select pg_temp.chk('60b config row absent: teacher sign-up queues nothing', $q$
    select not exists (select 1 from public.admin_activity_alerts where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000101')
       and (select count(*) from t_pokes) = 0$q$);

insert into public.admin_alert_config (enabled, recipient_email) values (false, 'ops@example.invalid');
insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid());
select pg_temp.chk('61 enabled = false: demo_visit queues nothing', $q$
    select (select count(*) from public.admin_activity_alerts) = 0
       and (select count(*) from t_pokes) = 0$q$);

select pg_temp.signup_teacher('ad000000-0000-4000-8000-000000000102', 'signup-02@example.invalid');
select pg_temp.chk('61b enabled = false: teacher sign-up queues nothing', $q$
    select not exists (select 1 from public.admin_activity_alerts where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000102')
       and (select count(*) from t_pokes) = 0$q$);

update public.admin_alert_config set enabled = true, recipient_email = '  ';
insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid());
select pg_temp.chk('62 blank recipient: demo_visit queues nothing', $q$
    select (select count(*) from public.admin_activity_alerts) = 0
       and (select count(*) from t_pokes) = 0$q$);

select pg_temp.signup_teacher('ad000000-0000-4000-8000-000000000103', 'signup-03@example.invalid');
select pg_temp.chk('62b blank recipient: teacher sign-up queues nothing', $q$
    select not exists (select 1 from public.admin_activity_alerts where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000103')
       and (select count(*) from t_pokes) = 0$q$);

insert into auth.users (id, aud, role, email, raw_app_meta_data, is_anonymous)
values ('ad000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'alerts-student@example.invalid', '{"user_type":"student"}', false),
       ('ad000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', null, '{}', true),
       ('ad000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'alerts-excl-id@example.invalid', '{"user_type":"teacher"}', false),
       ('ad000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'Alerts-Excluded@Example.Invalid', '{"user_type":"teacher"}', false),
       ('ad000000-0000-4000-8000-000000000005', 'authenticated', 'authenticated', 'alerts-teacher@example.invalid', '{"user_type":"teacher"}', false);

update public.admin_alert_config set recipient_email = 'ops@example.invalid';
create temp table t_demo_visit (id bigint not null);
with ins as (
    insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid())
    returning id
)
insert into t_demo_visit select id from ins;
select pg_temp.chk('63 enabled config with recipient: signed-out demo_visit queues exactly one pending row and one poke', $q$
    select (
        select count(*) = 1
           and bool_and(
               a.event_type = 'demo_visit'
               and a.source_key = 'demo_visit:' || (select id from t_demo_visit)
               and a.status = 'pending'
           )
        from public.admin_activity_alerts a
    ) and (select count(*) = 1 from t_pokes)$q$);

update public.admin_alert_config
set excluded_user_ids = array['ad000000-0000-4000-8000-000000000003']::uuid[],
    excluded_emails = array['ALERTS-EXCLUDED@example.INVALID'];

create temp table t_ev (label text primary key, id bigint not null);
with ins as (
    insert into public.web_events (event, path, session_key, user_id)
    values ('demo_visit', '/', gen_random_uuid(), 'ad000000-0000-4000-8000-000000000001')
    returning id
)
insert into t_ev select 'student', id from ins;
with ins as (
    insert into public.web_events (event, path, session_key, user_id)
    values ('demo_visit', '/', gen_random_uuid(), 'ad000000-0000-4000-8000-000000000002')
    returning id
)
insert into t_ev select 'guest', id from ins;
with ins as (
    insert into public.web_events (event, path, session_key, user_id)
    values ('demo_visit', '/', gen_random_uuid(), 'ad000000-0000-4000-8000-000000000003')
    returning id
)
insert into t_ev select 'excl_id', id from ins;
with ins as (
    insert into public.web_events (event, path, session_key, user_id)
    values ('demo_visit', '/', gen_random_uuid(), 'ad000000-0000-4000-8000-000000000004')
    returning id
)
insert into t_ev select 'excl_email', id from ins;
with ins as (
    insert into public.web_events (event, path, session_key, user_id)
    values ('demo_visit', '/', gen_random_uuid(), 'ad000000-0000-4000-8000-000000000005')
    returning id
)
insert into t_ev select 'teacher', id from ins;
with ins as (
    insert into public.web_events (event, path, session_key)
    values ('page_view', '/', gen_random_uuid())
    returning id
)
insert into t_ev select 'page_view', id from ins;

select pg_temp.chk('64 signed-in student demo_visit queues nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'demo_visit:' || (select id from t_ev where label = 'student')
    )$q$);

select pg_temp.chk('65 anonymous guest demo_visit queues nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'demo_visit:' || (select id from t_ev where label = 'guest')
    )$q$);

select pg_temp.chk('66 user in excluded_user_ids: demo_visit queues nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'demo_visit:' || (select id from t_ev where label = 'excl_id')
    )$q$);

select pg_temp.chk('67 email matching excluded_emails in another case: demo_visit queues nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'demo_visit:' || (select id from t_ev where label = 'excl_email')
    )$q$);

select pg_temp.chk('68 signed-in non-excluded teacher demo_visit queues exactly one pending row keyed by its id', $q$
    select count(*) = 1
       and bool_and(event_type = 'demo_visit' and status = 'pending')
    from public.admin_activity_alerts
    where source_key = 'demo_visit:' || (select id from t_ev where label = 'teacher')$q$);

select pg_temp.chk('69 page_view queues nothing; only the signed-out and teacher demo_visits queued, with one poke each', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key like '%:' || (select id from t_ev where label = 'page_view')
    ) and (select count(*) = 2 from public.admin_activity_alerts)
      and (select count(*) = 2 from t_pokes)$q$);

select pg_temp.signup_teacher('ad000000-0000-4000-8000-000000000111', 'signup-teacher@example.invalid');
select pg_temp.chk('69a enabled config: teacher sign-up queues exactly one pending new_teacher row keyed by its id', $q$
    select count(*) = 1
       and bool_and(event_type = 'new_teacher' and status = 'pending')
    from public.admin_activity_alerts
    where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000111'$q$);

insert into auth.users (id, aud, role, email, raw_user_meta_data, is_anonymous)
values ('ad000000-0000-4000-8000-000000000112', 'authenticated', 'authenticated', null,
        '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', true);
select pg_temp.chk('69b guest sign-up queues nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000112'
    )$q$);

insert into public.guest_email_verifications (user_id, email, verified_email, code_hash, expires_at, verified_at)
values ('ad000000-0000-4000-8000-000000000112', 'upgraded-guest@example.invalid', 'upgraded-guest@example.invalid',
        'h', now() + interval '15 minutes', clock_timestamp());
update auth.users set email = 'upgraded-guest@example.invalid', is_anonymous = false
where id = 'ad000000-0000-4000-8000-000000000112';
select pg_temp.chk('69c guest upgrade queues exactly one pending new_teacher row keyed by its id', $q$
    select count(*) = 1
       and bool_and(event_type = 'new_teacher' and status = 'pending')
    from public.admin_activity_alerts
    where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000112'$q$);

-- GoTrue's order (tests/sql/guest_email_verification.sql 80): the guest
-- leaves is_anonymous before its proven address is attached.
create function pg_temp.upgrade_guest_in_gotrue_order(p_id uuid, p_email text) returns void language plpgsql as $f$
begin
    insert into auth.users (id, aud, role, email, raw_user_meta_data, is_anonymous)
    values (p_id, 'authenticated', 'authenticated', null,
            '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', true);
    insert into public.guest_email_verifications (user_id, email, verified_email, code_hash, expires_at, verified_at)
    values (p_id, p_email, p_email, 'h', now() + interval '15 minutes', clock_timestamp());
    update auth.users set email_confirmed_at = now() where id = p_id;
    update auth.users set is_anonymous = false where id = p_id;
    update auth.users set email = p_email where id = p_id;
end $f$;

update public.admin_alert_config set excluded_emails = excluded_emails || array['UPGRADED-EXCLUDED@example.invalid'];
truncate t_pokes;
select pg_temp.upgrade_guest_in_gotrue_order('ad000000-0000-4000-8000-000000000113', 'upgraded-excluded@example.invalid');
select pg_temp.chk('69d guest upgrading in GoTrue''s order to an address in excluded_emails queues nothing and pokes nothing', $q$
    select not exists (
        select 1 from public.admin_activity_alerts
        where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000113'
    ) and (select count(*) = 0 from t_pokes)$q$);

select pg_temp.upgrade_guest_in_gotrue_order('ad000000-0000-4000-8000-000000000114', 'upgraded-ordered@example.invalid');
select pg_temp.chk('69e guest upgrading in GoTrue''s order to an address not excluded queues exactly one pending row', $q$
    select count(*) = 1
       and bool_and(event_type = 'new_teacher' and status = 'pending')
       and (select count(*) = 1 from t_pokes)
    from public.admin_activity_alerts
    where source_key = 'new_teacher:ad000000-0000-4000-8000-000000000114'$q$);

select pg_temp.chk('70 both new functions are SECURITY DEFINER with search_path pinned empty', $q$
    select count(*) = 2
       and bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
    from pg_proc p
    where p.oid in (
        'public.enqueue_admin_activity_alert(text,text,timestamptz,uuid)'::regprocedure,
        'public.admin_alert_on_web_event()'::regprocedure
    )$q$);

select pg_temp.chk('71 public, anon, authenticated and service_role cannot execute either new function', $q$
    select count(*) = 2
       and bool_and(
           not has_function_privilege('public', p.oid, 'execute')
           and not has_function_privilege('anon', p.oid, 'execute')
           and not has_function_privilege('authenticated', p.oid, 'execute')
           and not has_function_privilege('service_role', p.oid, 'execute')
           and p.proacl is not null
           and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
       )
    from pg_proc p
    where p.oid in (
        'public.enqueue_admin_activity_alert(text,text,timestamptz,uuid)'::regprocedure,
        'public.admin_alert_on_web_event()'::regprocedure
    )$q$);

select pg_temp.chk('72 exactly one AFTER INSERT ROW trigger admin_alert_on_web_event on public.web_events', $q$
    select count(*) = 1
       and bool_and(
           t.tgtype = 5
           and t.tgfoid = 'public.admin_alert_on_web_event()'::regprocedure
           and t.tgenabled = 'O'
           and pg_get_triggerdef(t.oid) like '%demo_visit%'
       )
    from pg_trigger t
    where t.tgrelid = 'public.web_events'::regclass
      and not t.tgisinternal
      and t.tgname = 'admin_alert_on_web_event'$q$);

create function pg_temp.auth_user_alert_catalog_ok() returns boolean language sql as $f$
    select (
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
        where p.oid = 'public.admin_alert_on_auth_user()'::regprocedure
    ) and not has_function_privilege('supabase_auth_admin', 'public.enqueue_admin_activity_alert(text,text,timestamptz,uuid)', 'execute')
      and not has_function_privilege('supabase_auth_admin', 'public.admin_alert_on_web_event()', 'execute')
      and not has_function_privilege('supabase_auth_admin', 'public.poke_admin_alerts_worker()', 'execute')
      and (
        select count(*) filter (where t.tgname = 'admin_alert_on_teacher_signup' and t.tgtype = 5) = 1
           and count(*) filter (where t.tgname = 'admin_alert_on_guest_upgrade' and t.tgtype = 17) = 1
           and count(*) = 2
           and bool_and(t.tgfoid = 'public.admin_alert_on_auth_user()'::regprocedure and t.tgenabled = 'O')
        from pg_trigger t
        where t.tgrelid = 'auth.users'::regclass
          and not t.tgisinternal
          and t.tgname in ('admin_alert_on_teacher_signup', 'admin_alert_on_guest_upgrade')
    )
$f$;

select pg_temp.chk('74 admin_alert_on_auth_user: SECURITY DEFINER, empty search_path, executable by supabase_auth_admin alone; one sign-up and one upgrade trigger on auth.users', $q$
    select pg_temp.auth_user_alert_catalog_ok()$q$);

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261211130000_admin_activity_alerts_web_events.sql
reset client_min_messages;

select pg_temp.chk('73 rerun keeps SECURITY DEFINER, empty search_path, no execute grants, and exactly one trigger', $q$
    select (
        select count(*) = 2
           and bool_and(
               p.prosecdef
               and p.proconfig @> array['search_path=""']
               and not has_function_privilege('public', p.oid, 'execute')
               and not has_function_privilege('anon', p.oid, 'execute')
               and not has_function_privilege('authenticated', p.oid, 'execute')
               and not has_function_privilege('service_role', p.oid, 'execute')
               and p.proacl is not null
               and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
           )
        from pg_proc p
        where p.oid in (
            'public.enqueue_admin_activity_alert(text,text,timestamptz,uuid)'::regprocedure,
            'public.admin_alert_on_web_event()'::regprocedure
        )
    ) and (
        select count(*) = 1
           and bool_and(
               t.tgtype = 5
               and t.tgfoid = 'public.admin_alert_on_web_event()'::regprocedure
               and t.tgenabled = 'O'
               and pg_get_triggerdef(t.oid) like '%demo_visit%'
           )
        from pg_trigger t
        where t.tgrelid = 'public.web_events'::regclass
          and not t.tgisinternal
          and t.tgname = 'admin_alert_on_web_event'
    )$q$);

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261212120000_admin_activity_alerts_auth_users.sql
reset client_min_messages;

select pg_temp.chk('75 rerun keeps admin_alert_on_auth_user grants and exactly one of each auth.users trigger', $q$
    select pg_temp.auth_user_alert_catalog_ok()$q$);

delete from public.admin_activity_alerts;
truncate t_pokes;

create function public.t_fail_outbox() returns trigger language plpgsql as $$
begin
    raise exception 'injected outbox failure';
end;
$$;

create trigger t_fail_outbox before insert on public.admin_activity_alerts
for each row execute function public.t_fail_outbox();

with ins as (
    insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid())
    returning id
)
insert into t_ev select 'outbox_failure', id from ins;

drop trigger t_fail_outbox on public.admin_activity_alerts;
drop function public.t_fail_outbox();

select pg_temp.chk('80 outbox insert failure: web_events row kept, no outbox row, no poke', $q$
    select exists (
        select 1 from public.web_events where id = (select id from t_ev where label = 'outbox_failure')
    ) and not exists (select 1 from public.admin_activity_alerts)
      and not exists (select 1 from t_pokes)$q$);

create or replace function public.poke_admin_alerts_worker ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    raise exception 'injected poke failure';
end;
$$;

with ins as (
    insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid())
    returning id
)
insert into t_ev select 'poke_failure', id from ins;

create or replace function public.poke_admin_alerts_worker ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    insert into pg_temp.t_pokes default values;
end;
$$;

select public.admin_activity_alerts_tick();
select pg_temp.chk('81 poke failure: web_events row kept, alert pending and cron tick retries the poke', $q$
    select exists (
        select 1 from public.web_events w
        join public.admin_activity_alerts a on a.source_key = 'demo_visit:' || w.id
        where w.id = (select id from t_ev where label = 'poke_failure')
          and a.status = 'pending'
    ) and (select count(*) = 1 from t_pokes)$q$);

truncate t_pokes;
alter table public.admin_alert_config rename column enabled to enabled_broken;
with ins as (
    insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid())
    returning id
)
insert into t_ev select 'broken_config', id from ins;
alter table public.admin_alert_config rename column enabled_broken to enabled;

select pg_temp.chk('82 broken admin_alert_config: web_events row kept without an outbox row', $q$
    select exists (
        select 1 from public.web_events w
        left join public.admin_activity_alerts a on a.source_key = 'demo_visit:' || w.id
        where w.id = (select id from t_ev where label = 'broken_config')
          and a.id is null
    ) and not exists (select 1 from t_pokes)$q$);

with ins as (
    insert into public.web_events (event, path, session_key) values ('demo_visit', '/', gen_random_uuid())
    returning id
)
insert into t_ev select 'restored_config', id from ins;

select pg_temp.chk('83 config restored: a fresh demo_visit queues one pending row and one poke', $q$
    select count(*) = 1 and (select count(*) = 1 from t_pokes)
    from public.admin_activity_alerts
    where source_key = 'demo_visit:' || (select id from t_ev where label = 'restored_config')
      and status = 'pending'$q$);

truncate t_pokes;
update t_auth_faults set undo = pg_get_functiondef('public.poke_admin_alerts_worker()'::regprocedure)
where fault = 'poke failure';
do $proof$
declare
    f t_auth_faults;
begin
    for f in select * from t_auth_faults order by signup_id loop
        execute f.inject;
        perform pg_temp.signup_teacher(f.signup_id, f.signup_id || '@example.invalid');
        perform pg_temp.upgrade_guest_in_gotrue_order(f.upgrade_id, f.upgrade_id || '@example.invalid');
        execute f.undo;
    end loop;
end $proof$;

insert into t_results
select '84' || c.label, u.is_anonymous is false and a.status is not distinct from c.expected_status
       and not exists (select from t_pokes),
       format('anonymous=%s, alert=%s', u.is_anonymous, coalesce(a.status, 'absent'))
from t_auth_cases c
left join auth.users u on u.id = c.id
left join public.admin_activity_alerts a on a.source_key = 'new_teacher:' || c.id;

\o
select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
