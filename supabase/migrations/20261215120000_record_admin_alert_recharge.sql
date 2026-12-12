alter table public.admin_activity_alerts
    add column if not exists budget_hour_recharge_claim uuid,
    add column if not exists budget_day_recharge_claim uuid;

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
    unconfirmed boolean;
    charge_hour boolean;
    charge_day boolean;
    hour_until timestamptz;
    day_until timestamptz;
begin
    if p_hour_window_ms is null or p_hour_window_ms < 1 or p_day_window_ms is null or p_day_window_ms < 1 then
        raise exception 'window must be positive' using errcode = '22023';
    end if;

    select o.status, o.claim_token, o.budget_reserved_at, o.budget_hour_until, o.budget_day_until,
           o.budget_unsent, o.budget_delivered
    into alert
    from public.admin_activity_alerts o
    where o.id = p_id
    for update;

    if not found or alert.status <> 'pending' or alert.claim_token is distinct from p_claim then
        return 'lease_lost';
    end if;
    if alert.budget_reserved_at is not null and alert.budget_delivered then
        return 'already_reserved';
    end if;

    unconfirmed := alert.budget_reserved_at is not null and not alert.budget_unsent;
    if not unconfirmed and coalesce(p_hour_limit, 0) < 1 then
        return 'hour_full';
    end if;
    if not unconfirmed and coalesce(p_day_limit, 0) < 1 then
        return 'day_full';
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
    hour_used := case when hour_bucket.reset_at <= now_ts then 0 else hour_bucket.count end;
    day_used := case when day_bucket.reset_at <= now_ts then 0 else day_bucket.count end;

    if not unconfirmed and charge_hour and hour_used >= p_hour_limit then
        return 'hour_full';
    end if;
    if not unconfirmed and charge_day and day_used >= p_day_limit then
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
        budget_unsent = false,
        budget_hour_recharge_claim = case when unconfirmed and charge_hour then p_claim
                                          when charge_hour then null
                                          else budget_hour_recharge_claim end,
        budget_day_recharge_claim = case when unconfirmed and charge_day then p_claim
                                         when charge_day then null
                                         else budget_day_recharge_claim end
    where id = p_id;
    return case when unconfirmed then 'already_reserved' else 'reserved' end;
end;
$$;

revoke all on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    from public, anon, authenticated;
grant execute on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    to service_role;

drop function if exists public.record_admin_activity_alert_delivery (uuid, uuid);

create or replace function public.record_admin_activity_alert_delivery (
    p_id uuid,
    p_claim uuid,
    p_replayed boolean default false,
    p_hour_key text default null,
    p_day_key text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    alert record;
begin
    select o.budget_hour_until, o.budget_day_until, o.budget_hour_recharge_claim, o.budget_day_recharge_claim
    into alert
    from public.admin_activity_alerts o
    where o.id = p_id
      and o.claim_token = p_claim
      and o.status = 'pending'
      and o.budget_reserved_at is not null
    for update;

    if not found then
        return false;
    end if;

    if p_replayed and alert.budget_hour_recharge_claim = p_claim then
        update public.edge_rate_buckets
        set count = greatest(count - 1, 0)
        where key = p_hour_key
          and reset_at = alert.budget_hour_until
          and reset_at > clock_timestamp();
    end if;

    if p_replayed and alert.budget_day_recharge_claim = p_claim then
        update public.edge_rate_buckets
        set count = greatest(count - 1, 0)
        where key = p_day_key
          and reset_at = alert.budget_day_until
          and reset_at > clock_timestamp();
    end if;

    update public.admin_activity_alerts
    set budget_delivered = true,
        budget_hour_recharge_claim = null,
        budget_day_recharge_claim = null
    where id = p_id;
    return true;
end;
$$;

revoke all on function public.record_admin_activity_alert_delivery (uuid, uuid, boolean, text, text)
    from public, anon, authenticated;
grant execute on function public.record_admin_activity_alert_delivery (uuid, uuid, boolean, text, text)
    to service_role;
