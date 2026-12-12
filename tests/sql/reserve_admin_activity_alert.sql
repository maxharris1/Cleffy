\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);

-- Each step runs as its own statement, and the check reads their results as $1 in a later one:
-- a statement's snapshot never sees what a function it calls writes.
create function pg_temp.chk(p_name text, p_steps text[], p_sql text) returns void language plpgsql as $f$
declare
    v boolean;
    step text;
    r text;
    results text[] := '{}';
begin
    foreach step in array p_steps loop
        execute step into r;
        results := results || r;
    end loop;
    execute p_sql using results into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.reserve(p_id uuid, p_claim uuid, p_hour int, p_day int) returns text language sql as $f$
    select public.reserve_admin_activity_alert(
        p_id, p_claim,
        'proof:alert-hour', p_hour, 3600000,
        'proof:alert-day', p_day, 86400000
    )
$f$;

-- Settles a refused send, then claims the row again under the same token, as the next attempt would.
create function pg_temp.unsent(p_id uuid, p_claim uuid) returns text language plpgsql as $f$
declare
    settled boolean := public.settle_admin_activity_alert(p_id, p_claim, 'refused', 'http_429', interval '0');
begin
    update public.admin_activity_alerts
    set claim_token = p_claim, claimed_until = now() + interval '2 minutes'
    where id = p_id and status = 'pending' and claim_token is null;
    return settled::text;
end $f$;

-- Settles a plain retry, then claims the row again under the same token, as the next attempt would.
create function pg_temp.retry(p_id uuid, p_claim uuid) returns text language plpgsql as $f$
declare
    settled boolean := public.settle_admin_activity_alert(p_id, p_claim, 'retry', 'timeout');
begin
    update public.admin_activity_alerts
    set claim_token = p_claim, claimed_until = now() + interval '2 minutes'
    where id = p_id and status = 'pending' and claim_token is null;
    return settled::text;
end $f$;

-- Settles a plain retry under the old lease, then claims the row under a new token, as the next drain run would.
create function pg_temp.reclaim(p_id uuid, p_old uuid, p_new uuid) returns text language plpgsql as $f$
declare
    settled boolean := public.settle_admin_activity_alert(p_id, p_old, 'retry', 'timeout');
begin
    update public.admin_activity_alerts
    set claim_token = p_new, claimed_until = now() + interval '2 minutes'
    where id = p_id and status = 'pending' and claim_token is null;
    return settled::text;
end $f$;

create function pg_temp.expire(p_key text) returns text language sql as $f$
    update public.edge_rate_buckets set reset_at = clock_timestamp() - interval '1 second' where key = p_key returning key
$f$;

create function pg_temp.used(p_key text) returns int language sql as $f$
    select coalesce((select count from public.edge_rate_buckets where key = p_key and reset_at > clock_timestamp()), 0)
$f$;

delete from public.edge_rate_buckets where key like 'proof:alert-%';
delete from public.admin_activity_alerts;

insert into public.admin_activity_alerts (id, event_type, source_key, occurred_at, claim_token, claimed_until, attempts)
values
    ('a0000000-0000-4000-8000-00000000000a', 'demo_visit', 'proof:a', now(), 'c0000000-0000-4000-8000-00000000000a', now() + interval '2 minutes', 1),
    ('b0000000-0000-4000-8000-00000000000b', 'demo_visit', 'proof:b', now(), 'c0000000-0000-4000-8000-00000000000b', now() + interval '2 minutes', 1),
    ('d0000000-0000-4000-8000-00000000000d', 'demo_visit', 'proof:d', now(), 'c0000000-0000-4000-8000-00000000000d', now() + interval '2 minutes', 1),
    ('e0000000-0000-4000-8000-00000000000e', 'demo_visit', 'proof:e', now(), 'c0000000-0000-4000-8000-00000000000e', now() + interval '2 minutes', 1),
    ('f0000000-0000-4000-8000-00000000000f', 'demo_visit', 'proof:f', now(), 'c0000000-0000-4000-8000-00000000000f', now() + interval '2 minutes', 1),
    ('10000000-0000-4000-8000-000000000001', 'demo_visit', 'proof:g', now(), 'c0000000-0000-4000-8000-000000000001', now() + interval '2 minutes', 1),
    ('20000000-0000-4000-8000-000000000002', 'demo_visit', 'proof:h', now(), 'c0000000-0000-4000-8000-000000000002', now() + interval '2 minutes', 1),
    ('30000000-0000-4000-8000-000000000003', 'demo_visit', 'proof:i', now(), 'c0000000-0000-4000-8000-000000000003', now() + interval '2 minutes', 1),
    ('40000000-0000-4000-8000-000000000004', 'demo_visit', 'proof:j', now(), 'c0000000-0000-4000-8000-000000000004', now() + interval '2 minutes', 1),
    ('50000000-0000-4000-8000-000000000005', 'demo_visit', 'proof:k', now(), 'c0000000-0000-4000-8000-000000000005', now() + interval '2 minutes', 1),
    ('60000000-0000-4000-8000-000000000006', 'demo_visit', 'proof:l', now(), 'c0000000-0000-4000-8000-000000000006', now() + interval '2 minutes', 1),
    ('70000000-0000-4000-8000-000000000007', 'demo_visit', 'proof:m', now(), 'c0000000-0000-4000-8000-000000000007', now() + interval '2 minutes', 1),
    ('80000000-0000-4000-8000-000000000008', 'demo_visit', 'proof:n', now(), 'c0000000-0000-4000-8000-000000000008', now() + interval '2 minutes', 1),
    ('90000000-0000-4000-8000-000000000009', 'demo_visit', 'proof:o', now(), 'c0000000-0000-4000-8000-000000000009', now() + interval '2 minutes', 1);

select pg_temp.chk('01 RPC is SECURITY DEFINER with search_path pinned empty, executable by service_role only', '{}', $q$
    select p.prosecdef and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
    from pg_proc p
    where p.oid = 'public.reserve_admin_activity_alert(uuid, uuid, text, integer, integer, text, integer, integer)'::regprocedure$q$);

select pg_temp.chk('02 a stale claim token reserves nothing', array[$s$select pg_temp.reserve('a0000000-0000-4000-8000-00000000000a', gen_random_uuid(), 1, 1)$s$], $q$
    select $1 = array['lease_lost']
       and pg_temp.used('proof:alert-hour') = 0
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:a')$q$);

select pg_temp.chk('03 the lease holder takes one hour and one day charge and records them on the row', array[$s$select pg_temp.reserve('a0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a', 1, 1)$s$], $q$
    select $1 = array['reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1
       and (select budget_reserved_at is not null from public.admin_activity_alerts where source_key = 'proof:a')$q$);

select pg_temp.chk('04 a reserved row is not charged again, even with both caps full or zero', array[
    $s$select pg_temp.reserve('a0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a', 1, 1)$s$,
    $s$select pg_temp.reserve('a0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a', 0, 0)$s$], $q$
    select $1 = array['already_reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1$q$);

select pg_temp.chk('05 another row is refused at the hourly cap and charged nothing', array[$s$select pg_temp.reserve('b0000000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b', 1, 5)$s$], $q$
    select $1 = array['hour_full']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:b')$q$);

select pg_temp.chk('06 a full day refuses without taking the hourly charge', array[$s$select pg_temp.reserve('b0000000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b', 5, 1)$s$], $q$
    select $1 = array['day_full']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:b')$q$);

select pg_temp.chk('07 a retry settle keeps the reservation on the row', array[$s$select public.settle_admin_activity_alert('a0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a', 'retry', 'timeout')$s$], $q$
    select $1 = array['true']
       and (select budget_reserved_at is not null and claim_token is null from public.admin_activity_alerts where source_key = 'proof:a')$q$);

select pg_temp.chk('08 a settled row reserves nothing', array[
    $s$select public.settle_admin_activity_alert('d0000000-0000-4000-8000-00000000000d', 'c0000000-0000-4000-8000-00000000000d', 'suppressed', 'hourly_cap_exceeded')$s$,
    $s$select pg_temp.reserve('d0000000-0000-4000-8000-00000000000d', 'c0000000-0000-4000-8000-00000000000d', 5, 5)$s$], $q$
    select $1 = array['true', 'lease_lost']
       and pg_temp.used('proof:alert-hour') = 1
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:d')$q$);

select pg_temp.chk('09 a plain retry settle does not record a refusal, and no RPC marks a row unsent without its lease', '{}', $q$
    select not (select budget_unsent from public.admin_activity_alerts where source_key = 'proof:a')
       and to_regprocedure('public.mark_admin_activity_alert_unsent(uuid, uuid)') is null$q$);

select pg_temp.chk('10 only the lease holder of a reserved row records a refusal as unsent', array[
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 5, 5)$s$,
    $s$select pg_temp.unsent('e0000000-0000-4000-8000-00000000000e', gen_random_uuid())$s$,
    $s$select pg_temp.unsent('b0000000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b')$s$,
    $s$select pg_temp.unsent('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e')$s$], $q$
    select $1 = array['reserved', 'false', 'true', 'true']
       and (select budget_unsent and last_error = 'http_429' from public.admin_activity_alerts where source_key = 'proof:e')
       and not (select budget_unsent from public.admin_activity_alerts where source_key = 'proof:b')$q$);

select pg_temp.chk('11 an unsent row whose charges still count is reserved again without a new charge, even at full caps', array[
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 2, 2)$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 2, 2)$s$], $q$
    select $1 = array['reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 2
       and pg_temp.used('proof:alert-day') = 2
       and not (select budget_unsent from public.admin_activity_alerts where source_key = 'proof:e')$q$);

select pg_temp.chk('12 an unsent row past its hour takes a charge in the new hour and keeps its day charge', array[
    $s$select pg_temp.unsent('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e')$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 1, 2)$s$], $q$
    select $1 = array['true', 'proof:alert-hour', 'reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 2$q$);

select pg_temp.chk('13 an unsent row past its hour is refused when the new hour is full, and charged nothing', array[
    $s$select pg_temp.unsent('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e')$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('f0000000-0000-4000-8000-00000000000f', 'c0000000-0000-4000-8000-00000000000f', 1, 5)$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 1, 5)$s$], $q$
    select $1 = array['true', 'proof:alert-hour', 'reserved', 'hour_full']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 3$q$);

select pg_temp.chk('14 an unsent row past its day is refused at a zero day cap, then takes one new day charge', array[
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 5, 0)$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 5, 1)$s$,
    $s$select pg_temp.unsent('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e')$s$,
    $s$select pg_temp.reserve('e0000000-0000-4000-8000-00000000000e', 'c0000000-0000-4000-8000-00000000000e', 5, 1)$s$], $q$
    select $1 = array['proof:alert-day', 'proof:alert-hour', 'day_full', 'reserved', 'true', 'reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1$q$);

select pg_temp.chk('15 the refusal RPC is SECURITY DEFINER with search_path pinned empty, executable by service_role only', '{}', $q$
    select p.prosecdef and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
    from pg_proc p
    where p.oid = 'public.record_admin_activity_alert_refusal(uuid, uuid)'::regprocedure$q$);

select pg_temp.chk('16 an unconfirmed reserved row past its hour takes one uncapped charge, so the next row is capped', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 5, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('20000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', 1, 5)$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 2, 5)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 1, 5)$s$], $q$
    select $1 = array['proof:alert-hour', 'reserved', 'proof:alert-hour', 'reserved', 'already_reserved',
                      'hour_pending', '2', 'proof:alert-hour', 'reserved']$q$);

select pg_temp.chk('17 a refusal recorded on its own, with no retry settle, is charged again and capped past its hour', array[
    $s$select public.record_admin_activity_alert_refusal('10000000-0000-4000-8000-000000000001', gen_random_uuid())::text$s$,
    $s$select public.record_admin_activity_alert_refusal('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001')::text$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$], $q$
    select $1 = array['false', 'true', 'hour_full', 'proof:alert-hour', 'reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and (select o.status = 'pending' and o.claim_token is not null and not o.budget_unsent
            from public.admin_activity_alerts o where o.source_key = 'proof:g')$q$);

select pg_temp.chk('18 the delivery RPC is SECURITY DEFINER with search_path pinned empty, executable by service_role only', '{}', $q$
    select p.prosecdef and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
    from pg_proc p
    where p.oid = 'public.record_admin_activity_alert_delivery(uuid, uuid, boolean, text, text)'::regprocedure$q$);

select pg_temp.chk('19 only the lease holder of a pending, reserved row records delivery', array[
    $s$select public.record_admin_activity_alert_delivery(id, gen_random_uuid()) from public.admin_activity_alerts where source_key = 'proof:g'$s$,
    $s$select budget_delivered from public.admin_activity_alerts where source_key = 'proof:g'$s$,
    $s$select public.record_admin_activity_alert_delivery(id, claim_token) from public.admin_activity_alerts where source_key = 'proof:b'$s$,
    $s$select public.record_admin_activity_alert_delivery(id, claim_token) from public.admin_activity_alerts where source_key = 'proof:g'$s$,
    $s$select budget_delivered from public.admin_activity_alerts where source_key = 'proof:g'$s$,
    $s$select public.settle_admin_activity_alert(id, claim_token, 'sent') from public.admin_activity_alerts where source_key = 'proof:g'$s$,
    $s$select public.record_admin_activity_alert_delivery('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001')$s$], $q$
    select $1 = array['false', 'false', 'false', 'true', 'true', 'true', 'false']
       and (select status = 'sent' and budget_delivered from public.admin_activity_alerts where source_key = 'proof:g')
       and not (select budget_delivered from public.admin_activity_alerts where source_key = 'proof:b')$q$);

select pg_temp.chk('20 a delivered row past its hour is not charged again, so the next row takes the hour', array[
    $s$select public.record_admin_activity_alert_delivery('20000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002')::text$s$,
    $s$select pg_temp.used('proof:alert-day')::text$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('20000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', 1, 9)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.used('proof:alert-day')::text$s$,
    $s$select pg_temp.reserve('b0000000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b', 1, 9)$s$], $q$
    select $1[1] = 'true'
       and $1[3:5] = array['proof:alert-hour', 'already_reserved', '0']
       and $1[6] = $1[2]
       and $1[7] = 'reserved'
       and pg_temp.used('proof:alert-hour') = 1$q$);

select pg_temp.chk('21 a same-window retry keeps its charge, and an unconfirmed row reserved twice in a new window at zero caps is charged once', array[
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 5, 9)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.retry('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004')$s$,
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 0, 0)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 0, 0)$s$,
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 0, 0)$s$], $q$
    select $1 = array['reserved', '2', 'true', 'already_reserved', '2', 'proof:alert-hour', 'already_reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 1$q$);

select pg_temp.chk('23 the recharging lease''s replayed delivery hands back its hour and day charge, and a first charge''s replay hands back nothing', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 0, 0)$s$,
    $s$select pg_temp.used('proof:alert-hour') || '/' || pg_temp.used('proof:alert-day')$s$,
    $s$select public.record_admin_activity_alert_delivery('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', true, 'proof:alert-hour', 'proof:alert-day')::text$s$,
    $s$select pg_temp.used('proof:alert-hour') || '/' || pg_temp.used('proof:alert-day')$s$,
    $s$select pg_temp.reserve('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', 1, 1)$s$,
    $s$select pg_temp.used('proof:alert-hour') || '/' || pg_temp.used('proof:alert-day')$s$,
    $s$select public.record_admin_activity_alert_delivery('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', true, 'proof:alert-hour', 'proof:alert-day')::text$s$], $q$
    select $1 = array['proof:alert-hour', 'proof:alert-day', 'already_reserved', '1/1', 'true', '0/0', 'reserved', '1/1', 'true']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 1
       and (select budget_delivered and budget_hour_recharge_claim is null and budget_day_recharge_claim is null
            from public.admin_activity_alerts where source_key = 'proof:j')$q$);

select pg_temp.chk('25 a later lease''s replay in the recharged window refunds nothing, nor does a replay after its window rolls over', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('60000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000006', 5, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('60000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000006', 0, 0)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.reclaim('60000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000006', 'c1000000-0000-4000-8000-000000000006')$s$,
    $s$select pg_temp.reserve('60000000-0000-4000-8000-000000000006', 'c1000000-0000-4000-8000-000000000006', 0, 0)$s$,
    $s$select public.record_admin_activity_alert_delivery('60000000-0000-4000-8000-000000000006', 'c1000000-0000-4000-8000-000000000006', true, 'proof:alert-hour', 'proof:alert-day')::text$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select budget_delivered::text from public.admin_activity_alerts where source_key = 'proof:l'$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 0, 0)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('b0000000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b', 5, 9)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select public.record_admin_activity_alert_delivery('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', true, 'proof:alert-hour', 'proof:alert-day')::text$s$], $q$
    select $1 = array['proof:alert-hour', 'proof:alert-day', 'reserved', 'proof:alert-hour', 'already_reserved', '1',
                      'true', 'already_reserved', 'true', '1', 'true',
                      'proof:alert-hour', 'already_reserved', 'proof:alert-hour', 'already_reserved', '1', 'true']
       and pg_temp.used('proof:alert-hour') = 1$q$);

select pg_temp.chk('22 a bucket full only by a live lease''s unconfirmed recharge is pending, and a pending bucket never masks a full one', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 5, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 0, 0)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 1, 5)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 5, 1)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 1, 1)$s$,
    $s$select pg_temp.used('proof:alert-hour') || '/' || pg_temp.used('proof:alert-day')$s$,
    $s$select pg_temp.reserve('90000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000009', 2, 2)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 1, 2)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 2, 1)$s$], $q$
    select $1 = array['proof:alert-hour', 'proof:alert-day', 'reserved', 'proof:alert-hour', 'proof:alert-day', 'already_reserved',
                      'hour_pending', 'day_pending', 'hour_pending', '1/1',
                      'reserved', 'hour_full', 'day_full']
       and pg_temp.used('proof:alert-hour') = 2
       and pg_temp.used('proof:alert-day') = 2
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:n')$q$);

select pg_temp.chk('24 once the recharging lease is settled or expires, the full result returns', array[
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 2, 5)$s$,
    $s$select public.settle_admin_activity_alert('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 'retry', 'timeout')::text$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 2, 5)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 5, 2)$s$,
    $s$update public.admin_activity_alerts set claim_token = 'c0000000-0000-4000-8000-000000000007', claimed_until = now() + interval '2 minutes'
       where source_key = 'proof:m' and claim_token is null returning 'reclaimed'$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 2, 5)$s$,
    $s$update public.admin_activity_alerts set claimed_until = clock_timestamp() - interval '1 second'
       where source_key = 'proof:m' returning 'expired'$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 2, 5)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 5, 2)$s$], $q$
    select $1 = array['hour_pending', 'true', 'hour_full', 'day_full', 'reclaimed', 'hour_pending', 'expired', 'hour_full', 'day_full']
       and pg_temp.used('proof:alert-hour') = 2
       and pg_temp.used('proof:alert-day') = 2
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:n')$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
