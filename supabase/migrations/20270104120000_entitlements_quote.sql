create or replace function public.entitlement_quote (
    p_ent jsonb
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
    select case
        when p_ent ->> 'source' = 'subscription' then (
            select case
                when count(*) = 1
                 and bool_and(
                     s.amount_minor is not null
                     and s.currency is not null
                     and s.renewal_interval is not null
                     and s.tax_inclusive is not null
                 )
                then (array_agg(jsonb_build_object(
                    'known', true,
                    'amount_minor', s.amount_minor,
                    'currency', s.currency,
                    'interval', s.renewal_interval,
                    'tax_inclusive', s.tax_inclusive
                )))[1]
                else jsonb_build_object(
                    'known', false,
                    'amount_minor', null::integer,
                    'currency', null::text,
                    'interval', null::text,
                    'tax_inclusive', null::boolean
                )
            end
            from public.subscriptions s
            where s.user_id = (p_ent ->> 'user_id')::uuid
              and public.subscription_is_live (s)
              and s.tier = p_ent ->> 'tier'
              and s.current_period_end is not distinct from (p_ent ->> 'current_period_end')::timestamptz
        )
        else jsonb_build_object(
            'known', false,
            'amount_minor', null::integer,
            'currency', null::text,
            'interval', null::text,
            'tax_inclusive', null::boolean
        )
    end;
$$;

revoke all on function public.entitlement_quote (jsonb) from public, anon, authenticated;
grant execute on function public.entitlement_quote (jsonb) to service_role;

create or replace function public.get_entitlements (p_user uuid default null) returns jsonb language plpgsql stable security definer
set search_path = public as $$
declare
    v_caller uuid := auth.uid();
    v_ent jsonb;
begin
    if v_caller is null then
        if p_user is null then
            raise exception 'get_entitlements requires p_user when unauthenticated' using errcode = '22023';
        end if;
        v_ent := public.entitlements_with_trial (public.resolve_entitlements (p_user));
        return v_ent || jsonb_build_object('quote', public.entitlement_quote (v_ent));
    end if;

    if p_user is not null and p_user <> v_caller then
        raise exception 'cannot read another user''s entitlements' using errcode = '42501';
    end if;
    v_ent := public.entitlements_with_trial (public.resolve_entitlements (v_caller));
    return v_ent || jsonb_build_object('quote', public.entitlement_quote (v_ent));
end;
$$;
