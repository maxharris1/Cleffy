create or replace function public.accept_access_grant (p_token_hash text, p_user uuid) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_grant public.access_grants;
    v_user_email text;
    v_sub_end timestamptz;
    v_starts_at timestamptz;
    v_ends_at timestamptz;
begin
    select * into v_grant from public.access_grants g
    where g.token_hash = lower(p_token_hash)
    for update;

    if not found then
        raise exception 'grant_not_found'
            using errcode = 'P0002', detail = json_build_object('code', 'grant_not_found')::text;
    end if;

    if v_grant.revoked_at is not null then
        raise exception 'grant_revoked'
            using errcode = 'P0001', detail = json_build_object('code', 'grant_revoked')::text;
    end if;

    if v_grant.accepted_at is not null then
        if v_grant.user_id is distinct from p_user then
            raise exception 'grant_already_used'
                using errcode = 'P0001', detail = json_build_object('code', 'grant_already_used')::text;
        end if;
        return jsonb_build_object('id', v_grant.id, 'tier', v_grant.tier,
                                  'starts_at', v_grant.starts_at, 'ends_at', v_grant.ends_at);
    end if;

    if v_grant.token_expires_at <= v_now then
        raise exception 'grant_expired'
            using errcode = 'P0001', detail = json_build_object('code', 'grant_expired')::text;
    end if;

    select u.email into v_user_email from auth.users u where u.id = p_user;
    if not found then
        raise exception 'user_not_found'
            using errcode = 'P0002', detail = json_build_object('code', 'user_not_found')::text;
    end if;

    if v_grant.email is not null and lower(btrim(v_user_email)) is distinct from v_grant.email then
        raise exception 'grant_email_mismatch'
            using errcode = '42501', detail = json_build_object('code', 'grant_email_mismatch')::text;
    end if;

    select max(s.current_period_end) into v_sub_end
    from public.subscriptions s
    where s.user_id = p_user and public.subscription_is_live(s);

    v_starts_at := greatest(v_now, coalesce(v_sub_end, v_now));
    v_ends_at := v_starts_at + make_interval(days => v_grant.duration_days);

    update public.access_grants
    set accepted_at = v_now, user_id = p_user, starts_at = v_starts_at, ends_at = v_ends_at
    where id = v_grant.id;

    return jsonb_build_object('id', v_grant.id, 'tier', v_grant.tier,
                              'starts_at', v_starts_at, 'ends_at', v_ends_at);
end;
$$;

revoke all on function public.accept_access_grant (text, uuid) from public, anon, authenticated;
grant execute on function public.accept_access_grant (text, uuid) to service_role;
