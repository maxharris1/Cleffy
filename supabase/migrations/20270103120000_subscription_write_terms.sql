grant all on table public.subscriptions to service_role;

drop function if exists public.write_subscription_under_lock (
    uuid, text, uuid, text, text, text, text, timestamptz, boolean, timestamptz, text, timestamptz
);

create or replace function public.write_subscription_under_lock (
    p_holder uuid,
    p_subscription_id text,
    p_user uuid,
    p_mode text,
    p_tier text,
    p_status text,
    p_price_id text,
    p_current_period_end timestamptz,
    p_cancel_at_period_end boolean,
    p_last_event_created_at timestamptz,
    p_collection_method text default null,
    p_ended_at timestamptz default null,
    p_amount_minor integer default null,
    p_currency text default null,
    p_renewal_interval text default null,
    p_tax_inclusive boolean default null
) returns text language plpgsql set search_path = public as $$
declare
    v_constraint text;
begin
    perform 1
    from public.subscription_writes
    where stripe_subscription_id = p_subscription_id and holder = p_holder
    for update;

    if not found then
        return 'lost_lock';
    end if;

    begin
        insert into public.subscriptions (
            stripe_subscription_id,
            user_id,
            mode,
            tier,
            status,
            price_id,
            current_period_end,
            cancel_at_period_end,
            last_event_created_at,
            collection_method,
            ended_at,
            amount_minor,
            currency,
            renewal_interval,
            tax_inclusive,
            updated_at
        ) values (
            p_subscription_id,
            p_user,
            p_mode,
            p_tier,
            p_status,
            p_price_id,
            p_current_period_end,
            p_cancel_at_period_end,
            p_last_event_created_at,
            p_collection_method,
            p_ended_at,
            p_amount_minor,
            p_currency,
            p_renewal_interval,
            p_tax_inclusive,
            now()
        )
        on conflict (stripe_subscription_id) do update
        set user_id = excluded.user_id,
            mode = excluded.mode,
            tier = excluded.tier,
            status = excluded.status,
            price_id = excluded.price_id,
            current_period_end = excluded.current_period_end,
            cancel_at_period_end = excluded.cancel_at_period_end,
            last_event_created_at = excluded.last_event_created_at,
            collection_method = coalesce(excluded.collection_method, subscriptions.collection_method),
            ended_at = coalesce(excluded.ended_at, subscriptions.ended_at),
            amount_minor = excluded.amount_minor,
            currency = excluded.currency,
            renewal_interval = excluded.renewal_interval,
            tax_inclusive = excluded.tax_inclusive,
            updated_at = now();
    exception
        when unique_violation then
            get stacked diagnostics v_constraint = constraint_name;
            if v_constraint = 'subscriptions_one_entitling_per_user_mode' then
                return 'duplicate';
            end if;
            raise;
        when foreign_key_violation then
            return 'missing_user';
    end;

    return 'written';
end;
$$;

revoke all on function public.write_subscription_under_lock (
    uuid, text, uuid, text, text, text, text, timestamptz, boolean, timestamptz, text, timestamptz,
    integer, text, text, boolean
) from public, anon, authenticated;

grant execute on function public.write_subscription_under_lock (
    uuid, text, uuid, text, text, text, text, timestamptz, boolean, timestamptz, text, timestamptz,
    integer, text, text, boolean
) to service_role;
