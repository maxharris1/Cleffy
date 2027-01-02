create or replace function public.end_access_grant (p_grant uuid) returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
    v_user uuid;
begin
    select g.user_id into v_user
    from public.access_grants g
    where g.id = p_grant
      and g.accepted_at is not null
      and g.ended_processed_at is null
      and (g.ends_at <= now() or g.revoked_at is not null)
    for update;

    if not found then
        return false;
    end if;

    if not exists (
        select 1 from public.subscriptions s
        where s.user_id = v_user and public.subscription_is_live(s)
    ) and not exists (
        select 1 from public.access_grants g
        where g.user_id = v_user and g.id <> p_grant
          and g.accepted_at is not null and g.revoked_at is null
          and g.starts_at <= now() and now() < g.ends_at
    ) then
        perform public.apply_free_tier_archival(v_user);
    end if;

    update public.access_grants set ended_processed_at = now() where id = p_grant;
    return true;
end;
$$;

revoke all on function public.end_access_grant (uuid) from public, anon, authenticated;
grant execute on function public.end_access_grant (uuid) to service_role;

create or replace function public.process_ended_access_grants () returns int
language plpgsql security definer
set search_path = ''
as $$
declare
    v_grant uuid;
    v_processed int := 0;
begin
    for v_grant in
        select g.id from public.access_grants g
        where g.accepted_at is not null
          and g.ended_processed_at is null
          and (g.ends_at <= now() or g.revoked_at is not null)
        order by g.ends_at, g.id
        for update skip locked
    loop
        if public.end_access_grant(v_grant) then
            v_processed := v_processed + 1;
        end if;
    end loop;
    return v_processed;
end;
$$;

revoke all on function public.process_ended_access_grants () from public, anon, authenticated;
grant execute on function public.process_ended_access_grants () to service_role;

select cron.schedule ('access-grant-expiry', '23 * * * *', $$select public.process_ended_access_grants ()$$);
