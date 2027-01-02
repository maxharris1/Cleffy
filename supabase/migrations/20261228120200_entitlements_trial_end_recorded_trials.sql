-- trial_end names a 14-day trial only. A first charge deferred to an access
-- grant's end is also `trialing` in Stripe, but the webhook never records it in
-- billing_trials (stripeEvents.recordTrial), so trial_end stays null for it and
-- for an older trial's ledger row once that subscription has stopped trialing.
-- trial_recorded marks this answer: payloads from the function before it, still
-- in clients' entitlement caches, set trial_end for those deferred charges too.
create or replace function public.entitlements_with_trial (
    p_ent jsonb
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
    select p_ent || jsonb_build_object(
        'trial_eligible',
        coalesce((p_ent ->> 'tier') <> 'student', false)
            and public.trial_eligible (
                (p_ent ->> 'user_id')::uuid,
                public.entitling_billing_modes ()
            ),
        'trial_end',
        case
            when r.recorded then coalesce(p_ent -> 'current_period_end', 'null'::jsonb)
            else 'null'::jsonb
        end,
        'trial_recorded',
        r.recorded,
        'access_grant',
        case
            when coalesce((p_ent ->> 'tier') <> 'student', false)
                then coalesce(
                    (
                        select jsonb_build_object(
                            'tier', g.tier,
                            'starts_at', g.starts_at,
                            'ends_at', g.ends_at,
                            'state', case
                                when g.starts_at > now() then 'waiting'
                                when now() < g.ends_at then 'active'
                                else 'ended'
                            end
                        )
                        from public.access_grants g
                        where g.user_id = (p_ent ->> 'user_id')::uuid
                          and g.accepted_at is not null
                          and g.revoked_at is null
                          and g.ends_at > now() - interval '30 days'
                        order by g.accepted_at desc, g.ends_at desc, g.id desc
                        limit 1
                    ),
                    'null'::jsonb
                )
            else 'null'::jsonb
        end
    )
    from (
        select coalesce(p_ent ->> 'status' = 'trialing', false)
           and exists (
               select 1
               from public.billing_trials t
               join public.subscriptions s
                 on s.stripe_subscription_id = t.stripe_subscription_id
                and s.user_id = t.user_id
                and s.mode = t.mode
               where t.user_id = (p_ent ->> 'user_id')::uuid
                 and s.status = 'trialing'
                 and s.mode = any (public.entitling_billing_modes ())
           ) as recorded
    ) r;
$$;

revoke all on function public.entitlements_with_trial (jsonb) from public, anon, authenticated;
grant execute on function public.entitlements_with_trial (jsonb) to service_role;
