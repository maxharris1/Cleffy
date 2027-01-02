create or replace function public.resolve_entitlements (p_user uuid) returns jsonb language plpgsql stable security definer
set search_path = public as $$
declare
    v_user uuid := p_user;
    v_tier text := 'free';
    v_status text;
    v_source text := 'none';
    v_period_end timestamptz;
    v_cancelling boolean := false;
    v_read_only boolean := false;
    v_sub record;
    v_grant record;
begin
    if v_user is null then
        raise exception 'resolve_entitlements requires p_user' using errcode = '22023';
    end if;

    perform 1
    from auth.users u
    where u.id = v_user
      and u.raw_app_meta_data ->> 'user_type' = 'student';

    if found then
        return jsonb_build_object(
            'user_id', v_user,
            'tier', 'student',
            'status', null::text,
            'source', 'managed',
            'current_period_end', null::timestamptz,
            'cancel_at_period_end', false,
            'seat_read_only', false,
            'limits', public.tier_limits ('student')
        );
    end if;

    select s.tier, s.status, s.current_period_end, s.cancel_at_period_end
    into v_sub
    from public.subscriptions s
    where s.user_id = v_user
      and public.subscription_is_live (s)
    order by case s.tier when 'academy' then 3 when 'teacher' then 2 when 'personal' then 1 else 0 end desc,
             s.current_period_end desc nulls last
    limit 1;

    if found then
        v_tier := v_sub.tier;
        v_status := v_sub.status;
        v_period_end := v_sub.current_period_end;
        v_cancelling := v_sub.cancel_at_period_end;
        v_source := 'subscription';
    else
        select s.status, s.current_period_end, s.cancel_at_period_end
        into v_sub
        from public.studio_members sm
        join public.studios st on st.id = sm.studio_id
        join public.subscriptions s on s.user_id = st.owner_id
        where sm.user_id = v_user
          and st.superseded_at is null
          and s.tier = 'academy'
          and public.subscription_is_live (s)
          and public.studio_seat_is_active (sm.studio_id, v_user)
        order by s.current_period_end desc nulls last
        limit 1;

        if found then
            v_tier := 'academy';
            v_status := v_sub.status;
            v_period_end := v_sub.current_period_end;
            v_cancelling := v_sub.cancel_at_period_end;
            v_source := 'studio_member';
        else
            select g.tier, g.ends_at
            into v_grant
            from public.access_grants g
            where g.user_id = v_user
              and g.accepted_at is not null
              and g.revoked_at is null
              and g.starts_at <= now()
              and now() < g.ends_at
            order by (g.tier = 'teacher') desc, g.ends_at desc
            limit 1;

            if found then
                v_tier := v_grant.tier;
                v_status := 'granted';
                v_period_end := v_grant.ends_at;
                v_source := 'grant';
            else
                perform 1
                from public.studio_members sm
                join public.studios st on st.id = sm.studio_id
                where sm.user_id = v_user
                  and st.superseded_at is null
                  and not public.studio_seat_is_active (sm.studio_id, v_user);

                if found then
                    v_read_only := true;
                    v_source := 'studio_member';
                end if;
            end if;
        end if;
    end if;

    return jsonb_build_object(
        'user_id', v_user,
        'tier', v_tier,
        'status', v_status,
        'source', v_source,
        'current_period_end', v_period_end,
        'cancel_at_period_end', coalesce(v_cancelling, false),
        'seat_read_only', v_read_only,
        'limits', case when v_read_only then public.tier_limits ('student') else public.tier_limits (v_tier) end
    );
end;
$$;

revoke all on function public.resolve_entitlements (uuid) from public;
revoke all on function public.resolve_entitlements (uuid) from anon;
revoke all on function public.resolve_entitlements (uuid) from authenticated;
grant execute on function public.resolve_entitlements (uuid) to service_role;
