-- Fails open: an alert error must never roll back a sign-up or guest upgrade.
create or replace function public.admin_alert_on_auth_user ()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    begin
        perform public.enqueue_admin_activity_alert('new_teacher', 'new_teacher:' || new.id, now(), new.id);
    exception
        when others then
            raise warning 'admin_activity_alerts: % skipped: %', 'new_teacher:' || new.id, sqlerrm;
    end;
    return null;
end;
$$;

revoke all on function public.admin_alert_on_auth_user () from public, anon, authenticated, service_role;

grant execute on function public.admin_alert_on_auth_user () to supabase_auth_admin;

drop trigger if exists admin_alert_on_teacher_signup on auth.users;

create trigger admin_alert_on_teacher_signup
after insert on auth.users
for each row
when (not coalesce(new.is_anonymous, false))
execute function public.admin_alert_on_auth_user ();

drop trigger if exists admin_alert_on_guest_upgrade on auth.users;

create trigger admin_alert_on_guest_upgrade
after update of is_anonymous on auth.users
for each row
when (old.is_anonymous is true and new.is_anonymous is false)
execute function public.admin_alert_on_auth_user ();
