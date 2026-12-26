-- Records, in its own transaction, that the provider refused the send this lease's reservation was
-- taken for, so the refusal survives a retry settlement that never commits. The row is then charged
-- again, and capped, in each window its earlier charge no longer counts in
-- (20261211120000_reserve_admin_activity_alert.sql). A row with no refusal recorded may have been
-- delivered, so it is still never charged again or capped.
create or replace function public.record_admin_activity_alert_refusal (p_id uuid, p_claim uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
    update public.admin_activity_alerts
    set budget_unsent = true
    where id = p_id
      and claim_token = p_claim
      and status = 'pending'
      and budget_reserved_at is not null;
    return found;
end;
$$;

revoke all on function public.record_admin_activity_alert_refusal (uuid, uuid) from public, anon, authenticated;
grant execute on function public.record_admin_activity_alert_refusal (uuid, uuid) to service_role;
