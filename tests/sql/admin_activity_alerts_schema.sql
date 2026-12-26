\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create temp table t_ids (label text primary key, alert_id uuid, claim_token uuid);
grant all on t_ids to anon, authenticated, service_role;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'no error raised');
exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;

create function pg_temp.as_service() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    perform set_config('role', 'service_role', true);
end $f$;

create function pg_temp.as_auth() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
end $f$;

create function pg_temp.as_anon() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
    perform set_config('role', 'anon', true);
end $f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

delete from public.admin_alert_config;
delete from public.admin_activity_alerts;

select pg_temp.chk('01 RLS enabled with zero policies on both tables', $q$
    select bool_and(c.relrowsecurity)
       and count(*) = 2
       and not exists (
           select 1 from pg_policy p
           where p.polrelid in (
               'public.admin_alert_config'::regclass,
               'public.admin_activity_alerts'::regclass
           )
       )
    from pg_class c
    where c.oid in (
        'public.admin_alert_config'::regclass,
        'public.admin_activity_alerts'::regclass
    )$q$);

select pg_temp.chk('02 partial due index exists on public.admin_activity_alerts', $q$
    select exists (
        select 1
        from pg_indexes
        where schemaname = 'public'
          and tablename = 'admin_activity_alerts'
          and indexname = 'admin_activity_alerts_due'
          and indexdef ilike '%next_attempt_at, created_at%'
          and indexdef ilike '%where%pending%'
    )$q$);

select pg_temp.chk('03 service_role holds table privileges and public/anon/authenticated hold none', $q$
    select (
        select bool_and(
            has_table_privilege('service_role', t, 'SELECT')
            and has_table_privilege('service_role', t, 'INSERT')
            and has_table_privilege('service_role', t, 'UPDATE')
            and has_table_privilege('service_role', t, 'DELETE')
        )
        from unnest(array[
            'public.admin_alert_config'::regclass,
            'public.admin_activity_alerts'::regclass
        ]) t
    ) and not exists (
        select 1
        from unnest(array['public', 'anon', 'authenticated']) r,
             unnest(array[
                 'public.admin_alert_config'::regclass,
                 'public.admin_activity_alerts'::regclass
             ]) t
        where has_any_column_privilege(r, t, 'SELECT, INSERT, UPDATE, REFERENCES')
           or has_table_privilege(r, t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           or case when current_setting('server_version_num')::int >= 170000 then has_table_privilege(r, t, 'MAINTAIN') else false end
    )$q$);

select pg_temp.chk('04 both RPCs are SECURITY DEFINER with search_path pinned empty', $q$
    select count(*) = 2
       and bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
    from pg_proc p
    where p.oid in (
        'public.claim_admin_activity_alerts(integer, interval)'::regprocedure,
        'public.settle_admin_activity_alert(uuid, uuid, text, text, interval)'::regprocedure
    )$q$);

select pg_temp.chk('05 both RPCs are executable by service_role only', $q$
    select bool_and(
        has_function_privilege('service_role', f, 'execute')
        and not has_function_privilege('public', f, 'execute')
        and not has_function_privilege('anon', f, 'execute')
        and not has_function_privilege('authenticated', f, 'execute')
    )
    from unnest(array[
        'public.claim_admin_activity_alerts(integer, interval)'::regprocedure,
        'public.settle_admin_activity_alert(uuid, uuid, text, text, interval)'::regprocedure
    ]) f$q$);

select pg_temp.as_auth();
select pg_temp.refused('06a authenticated cannot read admin_alert_config', $q$select count(*) from public.admin_alert_config$q$, '42501');
select pg_temp.refused('06b authenticated cannot insert admin_alert_config', $q$insert into public.admin_alert_config default values$q$, '42501');
select pg_temp.refused('06c authenticated cannot read admin_activity_alerts', $q$select count(*) from public.admin_activity_alerts$q$, '42501');
select pg_temp.refused('06d authenticated cannot insert admin_activity_alerts', $q$insert into public.admin_activity_alerts (event_type, source_key, occurred_at) values ('demo_visit', 'demo_visit:auth', now())$q$, '42501');
select pg_temp.refused('06e authenticated cannot execute claim_admin_activity_alerts', $q$select count(*) from public.claim_admin_activity_alerts()$q$, '42501');
select pg_temp.refused('06f authenticated cannot execute settle_admin_activity_alert', $q$select public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), 'sent')$q$, '42501');
reset role;

select pg_temp.as_anon();
select pg_temp.refused('07a anon cannot read admin_alert_config', $q$select count(*) from public.admin_alert_config$q$, '42501');
select pg_temp.refused('07b anon cannot insert admin_alert_config', $q$insert into public.admin_alert_config default values$q$, '42501');
select pg_temp.refused('07c anon cannot read admin_activity_alerts', $q$select count(*) from public.admin_activity_alerts$q$, '42501');
select pg_temp.refused('07d anon cannot insert admin_activity_alerts', $q$insert into public.admin_activity_alerts (event_type, source_key, occurred_at) values ('demo_visit', 'demo_visit:anon', now())$q$, '42501');
select pg_temp.refused('07e anon cannot execute claim_admin_activity_alerts', $q$select count(*) from public.claim_admin_activity_alerts()$q$, '42501');
select pg_temp.refused('07f anon cannot execute settle_admin_activity_alert', $q$select public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), 'sent')$q$, '42501');
reset role;

select pg_temp.as_service();

insert into public.admin_alert_config default values;
select pg_temp.chk('10 admin_alert_config defaults to singleton id=true, enabled=false, hourly_cap=6, null recipient', $q$
    select id = true
       and enabled = false
       and recipient_email is null
       and excluded_emails = '{}'::text[]
       and excluded_user_ids = '{}'::uuid[]
       and hourly_cap = 6
       and updated_at is not null
       and updated_by = 'unknown'
    from public.admin_alert_config$q$);

select pg_temp.refused('11a admin_alert_config rejects id=false', $q$insert into public.admin_alert_config (id) values (false)$q$, '23514');
select pg_temp.refused('11b admin_alert_config rejects second id=true row', $q$insert into public.admin_alert_config (id) values (true)$q$, '23505');
select pg_temp.refused('12 admin_alert_config rejects non-positive hourly_cap', $q$update public.admin_alert_config set hourly_cap = 0$q$, '23514');
select pg_temp.refused('13 admin_alert_config rejects null element in excluded_emails', $q$update public.admin_alert_config set excluded_emails = array['a@example.test', null]$q$, '23514');
select pg_temp.refused('14 admin_alert_config rejects null element in excluded_user_ids', $q$update public.admin_alert_config set excluded_user_ids = array[gen_random_uuid(), null]$q$, '23514');

update public.admin_alert_config
set enabled = true,
    recipient_email = 'ops@cleffy.test',
    excluded_emails = array['test@cleffy.test'],
    excluded_user_ids = array['00000000-0000-4000-8000-000000000001'::uuid],
    hourly_cap = 12,
    updated_by = 'proof'
where id;

select pg_temp.chk('15 service_role can update admin_alert_config with valid values', $q$
    select enabled = true
       and recipient_email = 'ops@cleffy.test'
       and excluded_emails = array['test@cleffy.test']
       and excluded_user_ids = array['00000000-0000-4000-8000-000000000001'::uuid]
       and hourly_cap = 12
       and updated_by = 'proof'
    from public.admin_alert_config$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values ('demo_visit', 'demo_visit:1', now() - interval '5 minutes', now() - interval '2 minutes');

select pg_temp.chk('20 admin_activity_alerts defaults pending, attempts=0, unleased, unsent', $q$
    select id is not null
       and event_type = 'demo_visit'
       and status = 'pending'
       and attempts = 0
       and next_attempt_at is not null
       and claim_token is null
       and claimed_until is null
       and last_error is null
       and created_at is not null
       and sent_at is null
    from public.admin_activity_alerts
    where source_key = 'demo_visit:1'$q$);

select pg_temp.refused('21a duplicate source_key is rejected', $q$
    insert into public.admin_activity_alerts (event_type, source_key, occurred_at)
    values ('demo_visit', 'demo_visit:1', now())$q$, '23505');

insert into public.admin_activity_alerts (event_type, source_key, occurred_at)
values ('new_teacher', 'demo_visit:1', now())
on conflict (source_key) do nothing;

select pg_temp.chk('21b on conflict (source_key) do nothing deduplicates cleanly', $q$
    select count(*) = 1 and min(event_type) = 'demo_visit'
    from public.admin_activity_alerts
    where source_key = 'demo_visit:1'$q$);

select pg_temp.refused('22 blank source_key is rejected', $q$
    insert into public.admin_activity_alerts (event_type, source_key, occurred_at)
    values ('demo_visit', '   ', now())$q$, '23514');

select pg_temp.refused('23 unknown event_type is rejected', $q$
    insert into public.admin_activity_alerts (event_type, source_key, occurred_at)
    values ('other_event', 'other:1', now())$q$, '23514');

select pg_temp.refused('24 unknown status is rejected', $q$
    update public.admin_activity_alerts set status = 'failed' where source_key = 'demo_visit:1'$q$, '23514');

select pg_temp.refused('25 negative attempts is rejected', $q$
    update public.admin_activity_alerts set attempts = -1 where source_key = 'demo_visit:1'$q$, '23514');

select pg_temp.refused('30a claim rejects null p_lease', $q$select count(*) from public.claim_admin_activity_alerts(10, null)$q$, '22023');
select pg_temp.refused('30b claim rejects zero p_lease', $q$select count(*) from public.claim_admin_activity_alerts(10, interval '0')$q$, '22023');
select pg_temp.refused('30c claim rejects negative p_lease', $q$select count(*) from public.claim_admin_activity_alerts(10, interval '-1 second')$q$, '22023');

select pg_temp.chk('31 claim with p_limit <= 0 claims zero rows', $q$
    select (select count(*) from public.claim_admin_activity_alerts(0)) = 0
       and (select count(*) from public.claim_admin_activity_alerts(-5)) = 0$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values
    ('new_teacher', 'new_teacher:2', now() - interval '4 minutes', now() - interval '1 minute'),
    ('demo_visit', 'demo_visit:future', now(), now() + interval '10 minutes');

insert into t_ids (label, alert_id, claim_token)
select 'a1', id, claim_token
from public.claim_admin_activity_alerts(1, interval '2 minutes');

select pg_temp.chk('32 claim(1) leases earliest due row, increments attempts, skips future rows', $q$
    select (select count(*) from t_ids where label = 'a1') = 1
       and exists (
           select 1
           from public.admin_activity_alerts o
           join t_ids t on t.alert_id = o.id and t.label = 'a1'
           where o.source_key = 'demo_visit:1'
             and o.status = 'pending'
             and o.attempts = 1
             and o.claim_token = t.claim_token
             and o.claim_token is not null
             and o.claimed_until > now()
       )$q$);

insert into t_ids (label, alert_id, claim_token)
select 'b1', id, claim_token
from public.claim_admin_activity_alerts(10, interval '2 minutes');

select pg_temp.chk('33 active lease blocks double-claim; next claim takes only remaining due row', $q$
    select (select count(*) from t_ids where label = 'b1') = 1
       and exists (
           select 1
           from public.admin_activity_alerts o
           join t_ids t on t.alert_id = o.id and t.label = 'b1'
           where o.source_key = 'new_teacher:2'
             and o.attempts = 1
             and o.claim_token = t.claim_token
       )
       and (select count(*) from public.claim_admin_activity_alerts(10)) = 0$q$);

update public.admin_activity_alerts
set claimed_until = now() - interval '1 second'
where source_key = 'demo_visit:1';

insert into t_ids (label, alert_id, claim_token)
select 'a2', id, claim_token
from public.claim_admin_activity_alerts();

select pg_temp.chk('34 expired lease is reclaimed with attempts=2 and fresh claim_token', $q$
    select (select count(*) from t_ids where label = 'a2') = 1
       and exists (
           select 1
           from public.admin_activity_alerts o
           join t_ids t2 on t2.alert_id = o.id and t2.label = 'a2'
           join t_ids t1 on t1.alert_id = o.id and t1.label = 'a1'
           where o.source_key = 'demo_visit:1'
             and o.attempts = 2
             and o.claim_token = t2.claim_token
             and t2.claim_token <> t1.claim_token
             and o.claimed_until > now()
       )$q$);

select pg_temp.chk('35a stale claim_token cannot settle reclaimed row', $q$
    select not public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'a1'),
        (select claim_token from t_ids where label = 'a1'),
        'sent'
    )$q$);

select pg_temp.chk('35b reclaimed row remains pending under new claim_token', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        join t_ids t2 on t2.alert_id = o.id and t2.label = 'a2'
        where o.status = 'pending'
          and o.claim_token = t2.claim_token
          and o.sent_at is null
    )$q$);

select pg_temp.chk('36 missing id or null claim_token returns false', $q$
    select not public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), 'sent')
       and not public.settle_admin_activity_alert(
           (select alert_id from t_ids where label = 'a2'),
           null,
           'sent'
       )$q$);

select pg_temp.chk('37a settle retry returns true', $q$
    select public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'a2'),
        (select claim_token from t_ids where label = 'a2'),
        'retry',
        repeat('e', 600),
        null
    )$q$);

select pg_temp.chk('37b retry clears lease, truncates error to 500 chars, backs off default 1m', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        where o.source_key = 'demo_visit:1'
          and o.status = 'pending'
          and o.claim_token is null
          and o.claimed_until is null
          and char_length(o.last_error) = 500
          and o.next_attempt_at = now() + interval '1 minute'
    ) and (select count(*) from public.claim_admin_activity_alerts(10)) = 0$q$);

update public.admin_activity_alerts
set next_attempt_at = now() - interval '1 second'
where source_key = 'demo_visit:1';

insert into t_ids (label, alert_id, claim_token)
select 'a3', id, claim_token
from public.claim_admin_activity_alerts(10);

select pg_temp.chk('38a settle retry with zero p_retry_after returns true', $q$
    select public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'a3'),
        (select claim_token from t_ids where label = 'a3'),
        'retry',
        'transient',
        interval '0'
    )$q$);

select pg_temp.chk('38b zero p_retry_after leaves row immediately due', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        where o.source_key = 'demo_visit:1'
          and o.status = 'pending'
          and o.claim_token is null
          and o.claimed_until is null
          and o.next_attempt_at = now()
          and o.last_error = 'transient'
    )$q$);

insert into t_ids (label, alert_id, claim_token)
select 'a4', id, claim_token
from public.claim_admin_activity_alerts(10);

select pg_temp.chk('38c settle sent returns true', $q$
    select public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'a4'),
        (select claim_token from t_ids where label = 'a4'),
        'sent'
    )$q$);

select pg_temp.chk('38d sent marks status, sets sent_at, clears lease and last_error', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        where o.source_key = 'demo_visit:1'
          and o.status = 'sent'
          and o.sent_at is not null
          and o.claim_token is null
          and o.claimed_until is null
          and o.last_error is null
    )$q$);

select pg_temp.chk('39a already-settled row refuses second settle', $q$
    select not public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'a4'),
        (select claim_token from t_ids where label = 'a4'),
        'dropped'
    )$q$);

select pg_temp.chk('39b settled row is never reclaimed', $q$
    select (select count(*) from public.claim_admin_activity_alerts(10)) = 0$q$);

select pg_temp.chk('40a settle suppressed returns true', $q$
    select public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'b1'),
        (select claim_token from t_ids where label = 'b1'),
        'suppressed',
        'excluded_email'
    )$q$);

select pg_temp.chk('40b suppressed sets status, clears lease, keeps sent_at null, records last_error', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        where o.source_key = 'new_teacher:2'
          and o.status = 'suppressed'
          and o.sent_at is null
          and o.claim_token is null
          and o.claimed_until is null
          and o.last_error = 'excluded_email'
    )$q$);

insert into public.admin_activity_alerts (event_type, source_key, occurred_at, next_attempt_at)
values ('demo_visit', 'demo_visit:drop', now(), now() - interval '1 second');

insert into t_ids (label, alert_id, claim_token)
select 'd1', id, claim_token
from public.claim_admin_activity_alerts(10);

select pg_temp.chk('41a settle dropped returns true', $q$
    select public.settle_admin_activity_alert(
        (select alert_id from t_ids where label = 'd1'),
        (select claim_token from t_ids where label = 'd1'),
        'dropped',
        'disabled_flag'
    )$q$);

select pg_temp.chk('41b dropped sets status, clears lease, keeps sent_at null, records last_error', $q$
    select exists (
        select 1
        from public.admin_activity_alerts o
        where o.source_key = 'demo_visit:drop'
          and o.status = 'dropped'
          and o.sent_at is null
          and o.claim_token is null
          and o.claimed_until is null
          and o.last_error = 'disabled_flag'
    )$q$);

select pg_temp.refused('42a settle rejects unknown outcome before locking', $q$
    select public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), 'bogus')$q$, '22023');
select pg_temp.refused('42b settle rejects null outcome before locking', $q$
    select public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), null)$q$, '22023');
select pg_temp.refused('42c settle rejects negative p_retry_after on retry before locking', $q$
    select public.settle_admin_activity_alert(gen_random_uuid(), gen_random_uuid(), 'retry', 'err', interval '-1 second')$q$, '22023');

reset role;

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261210120000_admin_activity_alerts_schema.sql
reset client_min_messages;

select pg_temp.chk('50 rerunning migration preserves populated config and alert rows', $q$
    select exists (
        select 1
        from public.admin_alert_config
        where id = true
          and enabled = true
          and recipient_email = 'ops@cleffy.test'
          and hourly_cap = 12
          and updated_by = 'proof'
    ) and (select count(*) from public.admin_activity_alerts) = 4
      and exists (select 1 from public.admin_activity_alerts where source_key = 'demo_visit:1' and status = 'sent' and attempts = 4)
      and exists (select 1 from public.admin_activity_alerts where source_key = 'new_teacher:2' and status = 'suppressed' and attempts = 1)
      and exists (select 1 from public.admin_activity_alerts where source_key = 'demo_visit:drop' and status = 'dropped' and attempts = 1)
      and exists (select 1 from public.admin_activity_alerts where source_key = 'demo_visit:future' and status = 'pending' and attempts = 0)$q$);

select pg_temp.chk('51 RLS, grants, and search_path remain intact after rerun', $q$
    select (
        select bool_and(c.relrowsecurity) and count(*) = 2
        from pg_class c
        where c.oid in (
            'public.admin_alert_config'::regclass,
            'public.admin_activity_alerts'::regclass
        )
    ) and (
        select count(*) = 2 and bool_and(p.prosecdef and p.proconfig @> array['search_path=""'])
        from pg_proc p
        where p.oid in (
            'public.claim_admin_activity_alerts(integer, interval)'::regprocedure,
            'public.settle_admin_activity_alert(uuid, uuid, text, text, interval)'::regprocedure
        )
    ) and not has_function_privilege('anon', 'public.claim_admin_activity_alerts(integer, interval)', 'execute')
      and not has_function_privilege('authenticated', 'public.settle_admin_activity_alert(uuid, uuid, text, text, interval)', 'execute')
      and has_function_privilege('service_role', 'public.claim_admin_activity_alerts(integer, interval)', 'execute')
      and has_function_privilege('service_role', 'public.settle_admin_activity_alert(uuid, uuid, text, text, interval)', 'execute')$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
