create or replace function public.enqueue_admin_activity_alert (
    p_event_type text,
    p_source_key text,
    p_occurred_at timestamptz,
    p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    cfg public.admin_alert_config%rowtype;
    inserted boolean := false;
begin
    select * into cfg from public.admin_alert_config where id;

    if not found or cfg.enabled is not true or nullif(btrim(cfg.recipient_email), '') is null then
        return false;
    end if;

    if p_user_id is not null and exists (
        select 1
        from auth.users u
        where u.id = p_user_id
          and (
              u.is_anonymous
              or u.raw_app_meta_data ->> 'user_type' = 'student'
              or u.id = any (cfg.excluded_user_ids)
              or lower(btrim(u.email)) in (select lower(btrim(e)) from unnest(cfg.excluded_emails) e)
          )
    ) then
        return false;
    end if;

    insert into public.admin_activity_alerts (event_type, source_key, occurred_at)
    values (p_event_type, p_source_key, p_occurred_at)
    on conflict (source_key) do nothing
    returning true into inserted;

    if inserted then
        begin
            perform public.poke_admin_alerts_worker();
        exception
            when others then
                raise warning 'admin_activity_alerts: poke failed for %: %', p_source_key, sqlerrm;
        end;
    end if;

    return coalesce(inserted, false);
end;
$$;

-- Fails open: an alert error must never roll back the visitor's web_events row.
create or replace function public.admin_alert_on_web_event ()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    begin
        perform public.enqueue_admin_activity_alert('demo_visit', 'demo_visit:' || new.id, new.occurred_at, new.user_id);
    exception
        when others then
            raise warning 'admin_activity_alerts: % skipped: %', 'demo_visit:' || new.id, sqlerrm;
    end;
    return null;
end;
$$;

drop trigger if exists admin_alert_on_web_event on public.web_events;

create trigger admin_alert_on_web_event
after insert on public.web_events
for each row
when (new.event = 'demo_visit')
execute function public.admin_alert_on_web_event ();

revoke all on function public.enqueue_admin_activity_alert (text, text, timestamptz, uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_alert_on_web_event () from public, anon, authenticated, service_role;
