-- Trial mail: two outbox kinds, and a way to write a mail down for later.
--
-- `trial_started` goes out when a trial begins; `trial_ending_reminder` is
-- written down at the same moment for a few days before the trial ends. Both
-- carry a dedupe key, as every kind but `cancel_link` must.
--
-- schedule_billing_mail is a sibling of enqueue_billing_mail rather than a
-- fifth, defaulted argument to it: migrations land before the functions are
-- deployed, and in between the running webhook's four-argument named call
-- would be ambiguous between two overloads.
--
-- The row waits as `pending` with a future next_attempt_at, which
-- claim_billing_mail and billing_mail_outbox_tick already pass over until it
-- is due. Safe to run twice (tests/sql/migrations_ordered_replay.sql does).

alter table public.billing_mail_outbox drop constraint if exists billing_mail_outbox_kind_check;
alter table public.billing_mail_outbox add constraint billing_mail_outbox_kind_check check (
    kind in ('purchase_confirmation', 'cancellation_confirmation', 'cancel_link', 'trial_started', 'trial_ending_reminder')
);

-- Idempotent on (kind, dedupe_key) like enqueue: a replay answers the row it
-- already has and moves neither its send time nor anything else. A send time
-- in the past, or none, means now.
create or replace function public.schedule_billing_mail (
    p_kind text,
    p_dedupe_key text,
    p_mode text,
    p_payload jsonb,
    p_send_at timestamptz
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
    v_id uuid;
begin
    if p_dedupe_key is null then
        raise exception 'a scheduled mail needs a dedupe key' using errcode = '22023';
    end if;

    insert into public.billing_mail_outbox (kind, dedupe_key, mode, payload, next_attempt_at)
    values (p_kind, p_dedupe_key, p_mode, p_payload, greatest(p_send_at, now()))
    on conflict (kind, dedupe_key) where dedupe_key is not null do nothing
    returning id into v_id;

    if v_id is null then
        select o.id into v_id
        from public.billing_mail_outbox o
        where o.kind = p_kind and o.dedupe_key = p_dedupe_key;
    end if;
    return v_id;
end;
$$;

revoke all on function public.schedule_billing_mail (text, text, text, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.schedule_billing_mail (text, text, text, jsonb, timestamptz) to service_role;
