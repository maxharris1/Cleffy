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

create function pg_temp.used(p_key text) returns int language sql as $f$
    select coalesce((select count from public.edge_rate_buckets where key = p_key and reset_at > clock_timestamp()), 0)
$f$;

delete from public.edge_rate_buckets where key like 'proof:alert-%';
delete from public.admin_activity_alerts;

insert into public.admin_activity_alerts (id, event_type, source_key, occurred_at, claim_token, claimed_until, attempts)
values
    ('a0000000-0000-4000-8000-00000000000a', 'demo_visit', 'proof:a', now(), 'c0000000-0000-4000-8000-00000000000a', now() + interval '2 minutes', 1),
    ('b0000000-0000-4000-8000-00000000000b', 'demo_visit', 'proof:b', now(), 'c0000000-0000-4000-8000-00000000000b', now() + interval '2 minutes', 1),
    ('d0000000-0000-4000-8000-00000000000d', 'demo_visit', 'proof:d', now(), 'c0000000-0000-4000-8000-00000000000d', now() + interval '2 minutes', 1);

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

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
