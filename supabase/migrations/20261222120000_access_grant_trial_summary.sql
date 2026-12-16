create or replace function public.trial_eligible (
    p_user uuid,
    p_modes text[]
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select p_user is not null
       and coalesce(p_modes && array['live', 'test']::text[], false)
       and not exists (
           select 1
           from public.billing_trials t
           where t.user_id = p_user
             and t.mode = any (p_modes)
       )
       and not exists (
           select 1
           from public.subscriptions s
           where s.user_id = p_user
             and s.mode = any (p_modes)
             and s.status not in ('incomplete', 'incomplete_expired')
       )
       and not exists (
           select 1
           from public.checkout_consents c
           where c.user_id = p_user
             and c.mode = any (p_modes)
             and c.completed_at is not null
       )
       and not exists (
           select 1
           from public.access_grants g
           where g.user_id = p_user
             and g.accepted_at is not null
       );
$$;

revoke all on function public.trial_eligible (uuid, text[]) from public, anon, authenticated;
grant execute on function public.trial_eligible (uuid, text[]) to service_role;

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
            when p_ent ->> 'status' = 'trialing'
                then coalesce(p_ent -> 'current_period_end', 'null'::jsonb)
            else 'null'::jsonb
        end,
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
    );
$$;

revoke all on function public.entitlements_with_trial (jsonb) from public, anon, authenticated;
grant execute on function public.entitlements_with_trial (jsonb) to service_role;
