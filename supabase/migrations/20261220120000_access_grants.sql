create table if not exists public.access_grants (
    id uuid primary key default gen_random_uuid(),
    email text check (email is null or (email = lower(btrim(email)) and email <> '')),
    tier text not null check (tier in ('teacher', 'personal')),
    duration_days int not null check (duration_days > 0),
    note text,
    granted_by text not null check (btrim(granted_by) <> ''),
    created_at timestamptz not null default now(),
    token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
    token_expires_at timestamptz not null,
    opened_at timestamptz,
    accepted_at timestamptz,
    user_id uuid references auth.users (id) on delete cascade,
    starts_at timestamptz,
    ends_at timestamptz,
    revoked_at timestamptz,
    ended_processed_at timestamptz,
    check (
        (accepted_at, user_id, starts_at, ends_at) is null
        or ((accepted_at, user_id, starts_at, ends_at) is not null and ends_at > starts_at)
    )
);

create index if not exists access_grants_user_accepted_idx
    on public.access_grants (user_id, accepted_at desc) where accepted_at is not null;

alter table public.access_grants enable row level security;

revoke all on table public.access_grants from public, anon, authenticated;
grant select, insert, update, delete on table public.access_grants to service_role;

create or replace function public.create_access_grant (
    p_token_hash text,
    p_tier text,
    p_duration_days int,
    p_granted_by text,
    p_email text default null,
    p_note text default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_id uuid;
begin
    insert into public.access_grants (email, tier, duration_days, note, granted_by, token_hash, token_expires_at)
    values (nullif(lower(btrim(p_email)), ''), p_tier, p_duration_days, p_note, p_granted_by,
            lower(p_token_hash), now() + interval '30 days')
    returning id into v_id;

    return v_id;
end;
$$;

revoke all on function public.create_access_grant (text, text, int, text, text, text) from public, anon, authenticated;
grant execute on function public.create_access_grant (text, text, int, text, text, text) to service_role;
