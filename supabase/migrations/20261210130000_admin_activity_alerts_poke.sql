create or replace function public.poke_admin_alerts_worker ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_url text;
    v_secret text;
begin
    select s.decrypted_secret into v_url
    from vault.decrypted_secrets s
    where s.name = 'admin_alerts_url'
    limit 1;

    select s.decrypted_secret into v_secret
    from vault.decrypted_secrets s
    where s.name = 'admin_alerts_secret'
    limit 1;

    v_url := rtrim(btrim(coalesce(v_url, '')), '/');

    if v_url = '' or v_secret is null or length(btrim(v_secret)) = 0 then
        raise notice 'poke_admin_alerts_worker: vault secrets admin_alerts_url/admin_alerts_secret missing — skip';
        return;
    end if;

    perform net.http_post(
        url := v_url,
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-admin-alerts-secret', v_secret
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 5000
    );
end;
$$;

create or replace function public.admin_activity_alerts_tick ()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    delete from public.admin_activity_alerts
    where status in ('sent', 'suppressed', 'dropped')
      and coalesce(sent_at, created_at) < now() - interval '30 days';

    if exists (
        select 1
        from public.admin_activity_alerts
        where status = 'pending'
          and next_attempt_at <= now()
          and (claimed_until is null or claimed_until <= now())
    ) then
        perform public.poke_admin_alerts_worker();
    end if;
end;
$$;

revoke all on function public.poke_admin_alerts_worker () from public, anon, authenticated;
revoke all on function public.admin_activity_alerts_tick () from public, anon, authenticated;
grant execute on function public.poke_admin_alerts_worker () to service_role;
grant execute on function public.admin_activity_alerts_tick () to service_role;

do $$
begin
    perform cron.unschedule (jobid)
    from cron.job
    where jobname = 'admin-activity-alerts';
exception
    when undefined_table then null;
    when others then null;
end;
$$;

select cron.schedule ('admin-activity-alerts', '*/5 * * * *', $$select public.admin_activity_alerts_tick ()$$);
