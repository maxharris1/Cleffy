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

create function pg_temp.delivered(p_id uuid, p_claim uuid, p_replayed boolean) returns text language sql as $f$
    select public.record_admin_activity_alert_delivery(p_id, p_claim, p_replayed, 'proof:alert-hour', 'proof:alert-day')::text
$f$;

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
    ('90000000-0000-4000-8000-000000000009', 'demo_visit', 'proof:o', now(), 'c0000000-0000-4000-8000-000000000009', now() + interval '2 minutes', 1),
    ('a1000000-0000-4000-8000-000000000011', 'demo_visit', 'proof:p', now(), 'c0000000-0000-4000-8000-000000000011', now() + interval '2 minutes', 1);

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

select pg_temp.chk('16 a reserved row with no refusal recorded past its hour is never capped, and takes an uncapped charge in the new hour', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 5, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('20000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', 1, 5)$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$], $q$
    select $1 = array['proof:alert-hour', 'reserved', 'proof:alert-hour', 'reserved', 'already_reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 2$q$);

select pg_temp.chk('17 a refusal recorded on its own, with no retry settle, is charged again and capped past its hour', array[
    $s$select public.record_admin_activity_alert_refusal('10000000-0000-4000-8000-000000000001', gen_random_uuid())::text$s$,
    $s$select public.record_admin_activity_alert_refusal('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001')::text$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('20000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', 1, 5)$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('10000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 5)$s$], $q$
    select $1 = array['false', 'true', 'proof:alert-hour', 'already_reserved', 'hour_full', 'proof:alert-hour', 'reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and (select o.status = 'pending' and o.claim_token is not null and not o.budget_unsent
            from public.admin_activity_alerts o where o.source_key = 'proof:g')$q$);

select pg_temp.chk('18 a refusal whose record and retry settle were both lost still holds the new hour against the next row', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 1, 10)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 1, 10)$s$,
    $s$select pg_temp.reserve('40000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000004', 1, 10)$s$,
    $s$select pg_temp.reserve('30000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000003', 1, 10)$s$], $q$
    select $1 = array['proof:alert-hour', 'reserved', 'proof:alert-hour', 'already_reserved', 'hour_full', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and (select o.budget_hour_until = b.reset_at
            from public.admin_activity_alerts o, public.edge_rate_buckets b
            where o.source_key = 'proof:i' and b.key = 'proof:alert-hour')
       and (select budget_reserved_at is null from public.admin_activity_alerts where source_key = 'proof:j')$q$);

select pg_temp.chk('19 the delivery RPC is SECURITY DEFINER with search_path pinned empty, executable by service_role only', '{}', $q$
    select p.prosecdef and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
    from pg_proc p
    where p.oid = 'public.record_admin_activity_alert_delivery(uuid, uuid, boolean, text, text)'::regprocedure$q$);

select pg_temp.chk('20 a row whose delivery is recorded is never charged again, so its replay leaves the new hour to the next row', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', 1, 10)$s$,
    $s$select pg_temp.delivered('50000000-0000-4000-8000-000000000005', gen_random_uuid(), false)$s$,
    $s$select pg_temp.delivered('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', false)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', 1, 10)$s$,
    $s$select pg_temp.reserve('60000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000006', 1, 10)$s$,
    $s$select pg_temp.reserve('50000000-0000-4000-8000-000000000005', 'c0000000-0000-4000-8000-000000000005', 1, 10)$s$], $q$
    select $1 = array['proof:alert-hour', 'proof:alert-day', 'reserved', 'false', 'true', 'proof:alert-hour',
                      'already_reserved', 'reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 2
       and (select k.budget_delivered and k.budget_hour_until < b.reset_at and l.budget_hour_until = b.reset_at
            from public.admin_activity_alerts k, public.admin_activity_alerts l, public.edge_rate_buckets b
            where k.source_key = 'proof:k' and l.source_key = 'proof:l' and b.key = 'proof:alert-hour')$q$);

select pg_temp.chk('21 a replayed delivery of a row charged again in a new hour hands that charge back to the next row', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.expire('proof:alert-day')$s$,
    $s$select pg_temp.reserve('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 1, 10)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 1, 10)$s$,
    $s$select pg_temp.used('proof:alert-hour')::text$s$,
    $s$select pg_temp.delivered('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', true)$s$,
    $s$select pg_temp.reserve('80000000-0000-4000-8000-000000000008', 'c0000000-0000-4000-8000-000000000008', 1, 10)$s$,
    $s$select pg_temp.reserve('70000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000007', 1, 10)$s$], $q$
    select $1 = array['proof:alert-hour', 'proof:alert-day', 'reserved', 'proof:alert-hour', 'already_reserved', '1',
                      'true', 'reserved', 'already_reserved']
       and pg_temp.used('proof:alert-hour') = 1
       and pg_temp.used('proof:alert-day') = 2
       and (select budget_delivered and not budget_recharged_hour and not budget_recharged_day
            from public.admin_activity_alerts where source_key = 'proof:m')$q$);

select pg_temp.chk('22 a new delivery of a row charged again in a new hour keeps that charge, so the next row is capped', array[
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('90000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000009', 1, 10)$s$,
    $s$select pg_temp.expire('proof:alert-hour')$s$,
    $s$select pg_temp.reserve('90000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000009', 1, 10)$s$,
    $s$select pg_temp.delivered('90000000-0000-4000-8000-000000000009', 'c0000000-0000-4000-8000-000000000009', false)$s$,
    $s$select pg_temp.reserve('a1000000-0000-4000-8000-000000000011', 'c0000000-0000-4000-8000-000000000011', 1, 10)$s$], $q$
    select $1 = array['proof:alert-hour', 'reserved', 'proof:alert-hour', 'already_reserved', 'true', 'hour_full']
       and pg_temp.used('proof:alert-hour') = 1$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
