create table if not exists public.billing_trials (
    user_id uuid not null references auth.users (id) on delete cascade,
    mode text not null check (mode in ('live', 'test')),
    stripe_subscription_id text not null,
    trial_start timestamptz not null,
    trial_end timestamptz not null,
    recorded_at timestamptz not null default now(),
    primary key (user_id, mode)
);

alter table public.billing_trials enable row level security;

revoke all on table public.billing_trials from public, anon, authenticated;
grant select, insert, update, delete on table public.billing_trials to service_role;

create or replace function public.trial_eligible (
    p_user uuid,
    p_modes text[]
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select p_user is not null
       and coalesce(p_modes && array['live', 'test']::text[], false)
       and not exists (
           select 1
           from public.billing_trials t
           where t.user_id = p_user
             and t.mode = any (p_modes)
       )
       and not exists (
           select 1
           from public.subscriptions s
           where s.user_id = p_user
             and s.mode = any (p_modes)
             and s.status not in ('incomplete', 'incomplete_expired')
       )
       and not exists (
           select 1
           from public.checkout_consents c
           where c.user_id = p_user
             and c.mode = any (p_modes)
             and c.completed_at is not null
       );
$$;

revoke all on function public.trial_eligible (uuid, text[]) from public, anon, authenticated;
grant execute on function public.trial_eligible (uuid, text[]) to service_role;
