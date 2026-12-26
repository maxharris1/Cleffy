create table if not exists public.admin_alert_config (
    id boolean primary key default true check (id),
    enabled boolean not null default false,
    recipient_email text,
    excluded_emails text[] not null default '{}' check (array_position(excluded_emails, null) is null),
    excluded_user_ids uuid[] not null default '{}' check (array_position(excluded_user_ids, null) is null),
    hourly_cap integer not null default 6 check (hourly_cap > 0),
    updated_at timestamptz not null default now(),
    updated_by text not null default 'unknown'
);

create table if not exists public.admin_activity_alerts (
    id uuid primary key default gen_random_uuid(),
    event_type text not null check (event_type in ('demo_visit', 'new_teacher')),
    source_key text not null unique check (char_length(trim(source_key)) > 0),
    occurred_at timestamptz not null,
    status text not null default 'pending' check (status in ('pending', 'sent', 'suppressed', 'dropped')),
    attempts integer not null default 0 check (attempts >= 0),
    next_attempt_at timestamptz not null default now(),
    claim_token uuid,
    claimed_until timestamptz,
    last_error text,
    created_at timestamptz not null default now(),
    sent_at timestamptz
);

create index if not exists admin_activity_alerts_due
    on public.admin_activity_alerts (next_attempt_at, created_at)
    where status = 'pending';

alter table public.admin_alert_config enable row level security;
alter table public.admin_activity_alerts enable row level security;

revoke all on table public.admin_alert_config, public.admin_activity_alerts from public, anon, authenticated;
grant all on table public.admin_alert_config, public.admin_activity_alerts to service_role;

create or replace function public.claim_admin_activity_alerts (
    p_limit integer default 20,
    p_lease interval default interval '2 minutes'
)
returns setof public.admin_activity_alerts
language plpgsql
security definer
set search_path = ''
as $$
begin
    if p_lease is null or p_lease <= interval '0' then
        raise exception 'p_lease must be positive' using errcode = '22023';
    end if;

    return query
    with due as (
        select d.id
        from public.admin_activity_alerts d
        where d.status = 'pending'
          and d.next_attempt_at <= now()
          and (d.claimed_until is null or d.claimed_until <= now())
        order by d.next_attempt_at, d.created_at, d.id
        limit least(greatest(coalesce(p_limit, 20), 0), 100)
        for update skip locked
    ),
    claimed as (
        update public.admin_activity_alerts o
        set claim_token = gen_random_uuid(),
            claimed_until = now() + p_lease,
            attempts = o.attempts + 1
        from due
        where o.id = due.id
        returning o.*
    )
    select c.*
    from claimed c
    order by c.next_attempt_at, c.created_at, c.id;
end;
$$;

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
    if p_outcome is null or p_outcome not in ('sent', 'suppressed', 'dropped', 'retry') then
        raise exception 'unknown outcome %', p_outcome using errcode = '22023';
    end if;

    if p_outcome = 'retry' and p_retry_after is not null and p_retry_after < interval '0' then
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
            next_attempt_at = now() + coalesce(p_retry_after, interval '1 minute')
        where id = p_id;
    end if;

    return true;
end;
$$;

revoke all on function public.claim_admin_activity_alerts (integer, interval) from public, anon, authenticated;
revoke all on function public.settle_admin_activity_alert (uuid, uuid, text, text, interval) from public, anon, authenticated;
grant execute on function public.claim_admin_activity_alerts (integer, interval) to service_role;
grant execute on function public.settle_admin_activity_alert (uuid, uuid, text, text, interval) to service_role;
