create or replace function public.end_access_grant_on_revoke () returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
    -- Concurrent revokes of different grants could each see the other grant as live.
    perform pg_advisory_xact_lock(hashtext('cleffy.access_grant_revoke'), hashtext(new.user_id::text));
    perform public.end_access_grant(new.id);
    return new;
end;
$$;

revoke all on function public.end_access_grant_on_revoke () from public, anon, authenticated;
grant execute on function public.end_access_grant_on_revoke () to service_role;

drop trigger if exists access_grants_end_on_revoke on public.access_grants;
create trigger access_grants_end_on_revoke after update of revoked_at on public.access_grants
for each row when (old.revoked_at is null and new.revoked_at is not null and new.accepted_at is not null)
execute function public.end_access_grant_on_revoke ();
