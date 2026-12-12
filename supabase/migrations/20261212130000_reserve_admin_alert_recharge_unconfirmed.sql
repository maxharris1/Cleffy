-- A reserved row whose delivery is recorded, in its own transaction before it is settled, is never charged
-- again or capped. A reserved row with neither a delivery nor a refusal recorded may have been delivered,
-- so it is still never capped. But a refusal whose record and retry settle were both lost leaves the same
-- row, so it is charged again, uncapped, in each window its earlier charge no longer counts in. The row
-- remembers which windows took such a charge, and when the provider answers the retry with its earlier
-- acceptance of the same idempotency key, the delivery record hands those charges back: the retry delivered
-- nothing new, so it holds no slot a fresh alert needs. Otherwise as in
-- 20261211120000_reserve_admin_activity_alert.sql.
alter table public.admin_activity_alerts
    add column if not exists budget_delivered boolean not null default false,
    add column if not exists budget_recharged_hour boolean not null default false,
    add column if not exists budget_recharged_day boolean not null default false;

-- Records, in its own transaction, that the provider accepted the send this lease's reservation was
-- taken for, so a replay after a lost sent settle is never charged again. p_replayed: the provider
-- answered with its earlier acceptance of this row's idempotency key, so the uncapped charges this row
-- took again in its live windows are handed back.
create or replace function public.record_admin_activity_alert_delivery (
    p_id uuid,
    p_claim uuid,
    p_replayed boolean,
    p_hour_key text,
    p_day_key text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    now_ts timestamptz := clock_timestamp();
    alert record;
begin
    select o.budget_hour_until, o.budget_day_until, o.budget_recharged_hour, o.budget_recharged_day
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

    if coalesce(p_replayed, false) and alert.budget_recharged_hour then
        update public.edge_rate_buckets
        set count = greatest(count - 1, 0)
        where key = p_hour_key
          and reset_at = alert.budget_hour_until
          and reset_at > now_ts;
    end if;

    if coalesce(p_replayed, false) and alert.budget_recharged_day then
        update public.edge_rate_buckets
        set count = greatest(count - 1, 0)
        where key = p_day_key
          and reset_at = alert.budget_day_until
          and reset_at > now_ts;
    end if;

    update public.admin_activity_alerts
    set budget_delivered = true,
        budget_recharged_hour = false,
        budget_recharged_day = false
    where id = p_id;
    return true;
end;
$$;

revoke all on function public.record_admin_activity_alert_delivery (uuid, uuid, boolean, text, text)
    from public, anon, authenticated;
grant execute on function public.record_admin_activity_alert_delivery (uuid, uuid, boolean, text, text)
    to service_role;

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
    may_be_delivered boolean;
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

    select o.status, o.claim_token, o.budget_reserved_at, o.budget_hour_until, o.budget_day_until, o.budget_unsent,
           o.budget_delivered, o.budget_recharged_hour, o.budget_recharged_day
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
    may_be_delivered := alert.budget_reserved_at is not null and not alert.budget_unsent;
    if not may_be_delivered and coalesce(p_hour_limit, 0) < 1 then
        return 'hour_full';
    end if;
    if not may_be_delivered and coalesce(p_day_limit, 0) < 1 then
        return 'day_full';
    end if;

    insert into public.edge_rate_buckets (key, count, reset_at)
    values (p_hour_key, 0, now_ts), (p_day_key, 0, now_ts)
    on conflict (key) do nothing;

    select * into hour_bucket from public.edge_rate_buckets where key = p_hour_key for update;
    select * into day_bucket from public.edge_rate_buckets where key = p_day_key for update;

    charge_hour := not coalesce(hour_bucket.reset_at > now_ts and hour_bucket.reset_at = alert.budget_hour_until, false);
    charge_day := not coalesce(day_bucket.reset_at > now_ts and day_bucket.reset_at = alert.budget_day_until, false);
    hour_used := case when hour_bucket.reset_at <= now_ts then 0 else hour_bucket.count end;
    day_used := case when day_bucket.reset_at <= now_ts then 0 else day_bucket.count end;

    if not may_be_delivered and charge_hour and hour_used >= p_hour_limit then
        return 'hour_full';
    end if;
    if not may_be_delivered and charge_day and day_used >= p_day_limit then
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
        budget_recharged_hour = case when charge_hour then may_be_delivered else alert.budget_recharged_hour end,
        budget_recharged_day = case when charge_day then may_be_delivered else alert.budget_recharged_day end
    where id = p_id;
    return case when may_be_delivered then 'already_reserved' else 'reserved' end;
end;
$$;

revoke all on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    from public, anon, authenticated;
grant execute on function public.reserve_admin_activity_alert (uuid, uuid, text, integer, integer, text, integer, integer)
    to service_role;
