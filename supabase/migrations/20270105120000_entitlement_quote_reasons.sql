create or replace function public.entitlement_quote (
    p_ent jsonb
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
    select case
        when p_ent ->> 'source' is distinct from 'subscription'
          or p_ent ->> 'user_id' is null
            then jsonb_build_object('known', false, 'reason', 'no_subscription')
        else (
            select case
                when count(*) = 0
                    then jsonb_build_object('known', false, 'reason', 'no_subscription')
                when count(*) > 1
                    then jsonb_build_object('known', false, 'reason', 'conflicting')
                when bool_or(coalesce(s.cancel_at_period_end, false))
                    then jsonb_build_object('known', false, 'reason', 'not_renewing')
                when bool_or(s.status not in ('active', 'trialing'))
                    then jsonb_build_object('known', false, 'reason', 'past_due')
                when bool_or(
                    s.amount_minor is null
                    or s.currency is null
                    or s.renewal_interval is null
                    or s.tax_inclusive is null
                )
                    then jsonb_build_object('known', false, 'reason', 'missing_terms')
                else (array_agg(jsonb_build_object(
                    'known', true,
                    'amount_minor', s.amount_minor,
                    'currency', s.currency,
                    'interval', s.renewal_interval,
                    'tax_inclusive', s.tax_inclusive
                )))[1]
            end
            from public.subscriptions s
            where s.user_id = (p_ent ->> 'user_id')::uuid
              and public.subscription_is_live (s)
        )
    end;
$$;

revoke all on function public.entitlement_quote (jsonb) from public, anon, authenticated;
grant execute on function public.entitlement_quote (jsonb) to service_role;
