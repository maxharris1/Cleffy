alter table public.admin_activity_alerts
    add column if not exists budget_delivered boolean not null default false;

create or replace function public.record_admin_activity_alert_delivery (p_id uuid, p_claim uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
    update public.admin_activity_alerts
    set budget_delivered = true
    where id = p_id
      and claim_token = p_claim
      and status = 'pending'
      and budget_reserved_at is not null;
    return found;
end;
$$;

revoke all on function public.record_admin_activity_alert_delivery (uuid, uuid) from public, anon, authenticated;
grant execute on function public.record_admin_activity_alert_delivery (uuid, uuid) to service_role;
