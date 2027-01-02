-- One alert takes one hour and one day charge, in the same transaction that records it on the row.
-- A row that holds a charge may already have been delivered, so it is never charged again or capped,
-- unless the attempt that took the charge was refused by the provider: then the row is charged again
-- in each window its earlier charge no longer counts in.
alter table public.admin_activity_alerts
    add column if not exists budget_reserved_at timestamptz,
    add column if not exists budget_hour_until timestamptz,
    add column if not exists budget_day_until timestamptz,
    add column if not exists budget_unsent boolean not null default false;

create or replace function public.reserve_admin_activity_alert (
    p_id uuid,
    p_claim uuid,
    p_hour_key text,
    p_hour_limit integer,
    p_hour_window_ms integer,
    p_day_key text,
    p_day_limit integer,
    p_day_window_ms integer
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    now_ts timestamptz := clock_timestamp();
    alert record;
    hour_bucket public.edge_rate_buckets%rowtype;
    day_bucket public.edge_rate_buckets%rowtype;
    hour_used integer;
    day_used integer;
    charge_hour boolean;
    charge_day boolean;
    hour_until timestamptz;
    day_until timestamptz;
begin
    if p_hour_window_ms is null or p_hour_window_ms < 1 or p_day_window_ms is null or p_day_window_ms < 1 then
        raise exception 'window must be positive' using errcode = '22023';
    end if;

    select o.status, o.claim_token, o.budget_reserved_at, o.budget_hour_until, o.budget_day_until, o.budget_unsent
    into alert
    from public.admin_activity_alerts o
    where o.id = p_id
    for update;

    if not found or alert.status <> 'pending' or alert.claim_token is distinct from p_claim then
        return 'lease_lost';
    end if;
    if alert.budget_reserved_at is not null and not alert.budget_unsent then
        return 'already_reserved';
    end if;
    if coalesce(p_hour_limit, 0) < 1 then
        return 'hour_full';
    end if;
    if coalesce(p_day_limit, 0) < 1 then
        return 'day_full';
    end if;

    insert into public.edge_rate_buckets (key, count, reset_at)
    values (p_hour_key, 0, now_ts), (p_day_key, 0, now_ts)
    on conflict (key) do nothing;

    select * into hour_bucket from public.edge_rate_buckets where key = p_hour_key for update;
    select * into day_bucket from public.edge_rate_buckets where key = p_day_key for update;

    charge_hour := not coalesce(alert.budget_unsent and hour_bucket.reset_at > now_ts
                                and hour_bucket.reset_at = alert.budget_hour_until, false);
    charge_day := not coalesce(alert.budget_unsent and day_bucket.reset_at > now_ts
                               and day_bucket.reset_at = alert.budget_day_until, false);
    hour_used := case when hour_bucket.reset_at <= now_ts then 0 else hour_bucket.count end;
    day_used := case when day_bucket.reset_at <= now_ts then 0 else day_bucket.count end;

    if charge_hour and hour_used >= p_hour_limit then
        return 'hour_full';
    end if;
    if charge_day and day_used >= p_day_limit then
        return 'day_full';
    end if;

    hour_until := alert.budget_hour_until;
    day_until := alert.budget_day_until;

    if charge_hour then
        update public.edge_rate_buckets
        set count = hour_used + 1,
            reset_at = case when reset_at <= now_ts
                            then now_ts + make_interval(secs => p_hour_window_ms / 1000.0)
                            else reset_at end
        where key = p_hour_key
        returning reset_at into hour_until;
    end if;

    if charge_day then
        update public.edge_rate_buckets
        set count = day_used + 1,
            reset_at = case when reset_at <= now_ts
                            then now_ts + make_interval(secs => p_day_window_ms / 1000.0)
                            else reset_at end
        where key = p_day_key
        returning reset_at into day_until;
    end if;

    update public.admin_activity_alerts
    set budget_reserved_at = now_ts,
        budget_hour_until = hour_until,
        budget_day_until = day_until,
        budget_unsent = false
    where id = p_id;
    return 'reserved';
end;
$$;

revoke all on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    from public, anon, authenticated;
grant execute on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    to service_role;

-- 'refused' settles a retry whose provider refused the send this lease's reservation was taken for,
-- and records in the same transaction that nothing was delivered for that reservation. Every other
-- outcome is as in 20261210120000_admin_activity_alerts_schema.sql.
create or replace function public.settle_admin_activity_alert (
    p_id uuid,
    p_claim uuid,
    p_outcome text,
    p_error text default null,
    p_retry_after interval default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
    if p_outcome is null or p_outcome not in ('sent', 'suppressed', 'dropped', 'retry', 'refused') then
        raise exception 'unknown outcome %', p_outcome using errcode = '22023';
    end if;

    if p_outcome in ('retry', 'refused') and p_retry_after is not null and p_retry_after < interval '0' then
        raise exception 'p_retry_after must be non-negative' using errcode = '22023';
    end if;

    perform 1
    from public.admin_activity_alerts o
    where o.id = p_id
      and o.claim_token = p_claim
      and o.status = 'pending'
    for update;

    if not found then
        return false;
    end if;

    if p_outcome = 'sent' then
        update public.admin_activity_alerts
        set status = 'sent',
            sent_at = now(),
            claim_token = null,
            claimed_until = null,
            last_error = null
        where id = p_id;
    elsif p_outcome in ('suppressed', 'dropped') then
        update public.admin_activity_alerts
        set status = p_outcome,
            sent_at = null,
            claim_token = null,
            claimed_until = null,
            last_error = left(p_error, 500)
        where id = p_id;
    else
        update public.admin_activity_alerts
        set claim_token = null,
            claimed_until = null,
            last_error = left(p_error, 500),
            next_attempt_at = now() + coalesce(p_retry_after, interval '1 minute'),
            budget_unsent = budget_unsent or (p_outcome = 'refused' and budget_reserved_at is not null)
        where id = p_id;
    end if;

    return true;
end;
$$;

revoke all on function public.settle_admin_activity_alert (uuid, uuid, text, text, interval) from public, anon, authenticated;
grant execute on function public.settle_admin_activity_alert (uuid, uuid, text, text, interval) to service_role;
