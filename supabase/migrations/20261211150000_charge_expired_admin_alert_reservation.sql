-- A row whose charge no longer counts in a window is charged again in that window, and capped like any
-- other row, whether or not a refusal was recorded on it: the retry settlement that records a refusal
-- can fail to commit, and a row reclaimed after its charge has expired would otherwise send uncharged.
-- A row whose charges all still count is never charged again or capped, as before.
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

    insert into public.edge_rate_buckets (key, count, reset_at)
    values (p_hour_key, 0, now_ts), (p_day_key, 0, now_ts)
    on conflict (key) do nothing;

    select * into hour_bucket from public.edge_rate_buckets where key = p_hour_key for update;
    select * into day_bucket from public.edge_rate_buckets where key = p_day_key for update;

    charge_hour := not coalesce(alert.budget_reserved_at is not null and hour_bucket.reset_at > now_ts
                                and hour_bucket.reset_at = alert.budget_hour_until, false);
    charge_day := not coalesce(alert.budget_reserved_at is not null and day_bucket.reset_at > now_ts
                               and day_bucket.reset_at = alert.budget_day_until, false);

    if alert.budget_reserved_at is not null and not alert.budget_unsent and not charge_hour and not charge_day then
        return 'already_reserved';
    end if;
    if coalesce(p_hour_limit, 0) < 1 then
        return 'hour_full';
    end if;
    if coalesce(p_day_limit, 0) < 1 then
        return 'day_full';
    end if;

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
