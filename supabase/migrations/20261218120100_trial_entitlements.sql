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
        end
    );
$$;

revoke all on function public.entitlements_with_trial (jsonb) from public, anon, authenticated;
grant execute on function public.entitlements_with_trial (jsonb) to service_role;

create or replace function public.get_entitlements (p_user uuid default null) returns jsonb language plpgsql stable security definer
set search_path = public as $$
declare
    v_caller uuid := auth.uid();
begin
    if v_caller is null then
        if p_user is null then
            raise exception 'get_entitlements requires p_user when unauthenticated' using errcode = '22023';
        end if;
        return public.entitlements_with_trial (public.resolve_entitlements (p_user));
    end if;

    if p_user is not null and p_user <> v_caller then
        raise exception 'cannot read another user''s entitlements' using errcode = '42501';
    end if;
    return public.entitlements_with_trial (public.resolve_entitlements (v_caller));
end;
$$;
