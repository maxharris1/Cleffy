alter table public.access_grants add column if not exists first_name text;

alter table public.access_grants drop constraint if exists access_grants_first_name_check;
alter table public.access_grants add constraint access_grants_first_name_check check (
    first_name is null or (btrim(first_name) <> '' and char_length(first_name) <= 80)
);

create index if not exists access_grants_email_created_idx
    on public.access_grants (email, created_at desc) where email is not null;

drop function if exists public.create_access_grant (text, text, int, text, text, text);

create or replace function public.create_access_grant (
    p_token_hash text,
    p_tier text,
    p_duration_days int,
    p_granted_by text,
    p_email text default null,
    p_note text default null,
    p_first_name text default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_id uuid;
begin
    insert into public.access_grants (email, tier, duration_days, note, first_name, granted_by, token_hash, token_expires_at)
    values (
        nullif(lower(btrim(p_email)), ''),
        p_tier,
        p_duration_days,
        p_note,
        nullif(btrim(p_first_name), ''),
        p_granted_by,
        lower(p_token_hash),
        now() + interval '30 days'
    )
    returning id into v_id;

    return v_id;
end;
$$;

revoke all on function public.create_access_grant (text, text, int, text, text, text, text) from public, anon, authenticated;
grant execute on function public.create_access_grant (text, text, int, text, text, text, text) to service_role;

alter table public.billing_mail_outbox drop constraint if exists billing_mail_outbox_kind_check;
alter table public.billing_mail_outbox add constraint billing_mail_outbox_kind_check check (
    kind in (
        'purchase_confirmation',
        'cancellation_confirmation',
        'cancel_link',
        'trial_started',
        'trial_ending_reminder',
        'access_grant_invite'
    )
) not valid;
