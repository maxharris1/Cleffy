-- Local / Cloud Agent seed for the current Cleffy schema only.
-- Applied after migrations by `supabase db reset` / first `supabase start`
-- when [db.seed] is enabled in config.toml.
--
-- LOCAL DEVELOPMENT ONLY — never run against hosted Supabase.
-- Idempotent: a second run inserts and updates nothing.
--
-- Test accounts (password for all: cleffy-local-test):
--   teacher@cleffy.local  — owns the sample library documents
--   student@cleffy.local  — second account for share / RLS checks
-- QA accounts (docs/qa-lane.md, "Seeded states"; same password):
--   qa-new@cleffy.test        — nothing uploaded, free plan
--   qa-one-score@cleffy.test  — one processed public-domain score, free plan
--   qa-subscribed@cleffy.test — active Personal subscription
--   qa-lapsed@cleffy.test     — canceled subscription that has ended, free plan
--   qa-gift@cleffy.test       — Teacher grant with about six months left
--   qa-gift-ending@cleffy.test — Teacher grant with ten days left
--   qa-trial-near@cleffy.test   — monthly Teacher trial with about 48 hours left
--   qa-trial-later@cleffy.test  — annual Teacher trial with about 7 days left
--   qa-trial-ending@cleffy.test — monthly Teacher trial with about 48 hours left, set to cancel
--   qa-trial-gbp@cleffy.test    — annual Teacher trial agreed at £150 VAT included, about 48 hours left
-- Unopened invite: qa-free-access-invite for qa-gift-invite@cleffy.test

-- ---------------------------------------------------------------------------
-- Storage: private scores bucket (also declared in config.toml, keep in sync)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
    'scores',
    'scores',
    false,
    52428800, -- 50 MiB; matches SETUP_SUPABASE.md / config.toml file_size_limit
    array['application/pdf']::text[]
)
on conflict (id) do update set
    public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types
where (storage.buckets.public, storage.buckets.file_size_limit, storage.buckets.allowed_mime_types)
    is distinct from (excluded.public, excluded.file_size_limit, excluded.allowed_mime_types);

-- ---------------------------------------------------------------------------
-- Auth users + identities (email/password sign-in)
-- ---------------------------------------------------------------------------
-- pgcrypto is preinstalled on local Supabase (extensions schema).
-- Token columns must be '' not NULL or GoTrue fails on sign-in.

with new_users as (
    insert into auth.users (
        instance_id,
        id,
        aud,
        role,
        email,
        encrypted_password,
        email_confirmed_at,
        confirmation_token,
        email_change,
        email_change_token_new,
        email_change_token_current,
        recovery_token,
        phone_change,
        phone_change_token,
        raw_app_meta_data,
        raw_user_meta_data,
        created_at,
        updated_at
    )
    values
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000001',
            'authenticated',
            'authenticated',
            'teacher@cleffy.local',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"Cleffy Teacher"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000002',
            'authenticated',
            'authenticated',
            'student@cleffy.local',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"Cleffy Student"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000011',
            'authenticated',
            'authenticated',
            'qa-new@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA New"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000012',
            'authenticated',
            'authenticated',
            'qa-one-score@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA One Score"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000013',
            'authenticated',
            'authenticated',
            'qa-subscribed@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Subscribed"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000014',
            'authenticated',
            'authenticated',
            'qa-lapsed@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Lapsed"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000015',
            'authenticated',
            'authenticated',
            'qa-gift@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Gift"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000016',
            'authenticated',
            'authenticated',
            'qa-gift-ending@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Gift Ending"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000017',
            'authenticated',
            'authenticated',
            'qa-trial-near@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Trial Near"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000018',
            'authenticated',
            'authenticated',
            'qa-trial-later@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Trial Later"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000019',
            'authenticated',
            'authenticated',
            'qa-trial-ending@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Trial Ending"}'::jsonb,
            now(),
            now()
        ),
        (
            '00000000-0000-0000-0000-000000000000',
            'a0000000-0000-4000-8000-000000000020',
            'authenticated',
            'authenticated',
            'qa-trial-gbp@cleffy.test',
            extensions.crypt('cleffy-local-test', extensions.gen_salt('bf')),
            now(),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '{"provider":"email","providers":["email"]}'::jsonb,
            '{"full_name":"QA Trial GBP"}'::jsonb,
            now(),
            now()
        )
    on conflict do nothing
    returning id, email
)
insert into auth.identities (
    id,
    user_id,
    provider,
    provider_id,
    identity_data,
    last_sign_in_at,
    created_at,
    updated_at
)
select
    extensions.gen_random_uuid(),
    id,
    'email',
    id::text,
    jsonb_build_object('sub', id::text, 'email', email),
    now(),
    now(),
    now()
from new_users;

-- ---------------------------------------------------------------------------
-- Sample library for teacher@cleffy.local (current documents schema only)
-- document_members owner rows are created by documents_owner_membership.
-- ---------------------------------------------------------------------------
insert into public.documents (id, owner_id, title, storage_path, page_count, content_rev)
values
    (
        'b0000000-0000-4000-8000-000000000001',
        'a0000000-0000-4000-8000-000000000001',
        'Bach — Invention No. 1 (seed)',
        'b0000000-0000-4000-8000-000000000001/original.pdf',
        2,
        0
    ),
    (
        'b0000000-0000-4000-8000-000000000002',
        'a0000000-0000-4000-8000-000000000001',
        'Clementi — Sonatina Op. 36 No. 1 (seed)',
        'b0000000-0000-4000-8000-000000000002/original.pdf',
        4,
        0
    ),
    (
        'b0000000-0000-4000-8000-000000000003',
        'a0000000-0000-4000-8000-000000000001',
        'Czerny — Op. 599 Excerpt (seed)',
        'b0000000-0000-4000-8000-000000000003/original.pdf',
        1,
        0
    )
on conflict (id) do nothing;

insert into public.document_favorites (document_id, user_id)
values (
    'b0000000-0000-4000-8000-000000000001',
    'a0000000-0000-4000-8000-000000000001'
)
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- QA states (docs/qa-lane.md, "Seeded states"). Local rows only: the Stripe
-- ids are made up and mode 'test' marks them sandbox.
-- ---------------------------------------------------------------------------
insert into public.documents (id, owner_id, title, storage_path, page_count, content_rev)
values (
    'b0000000-0000-4000-8000-000000000011',
    'a0000000-0000-4000-8000-000000000012',
    'Satie — Gymnopédie No. 1 (seed)',
    'b0000000-0000-4000-8000-000000000011/original.pdf',
    3,
    0
)
on conflict (id) do nothing;

insert into public.billing_customers (user_id, stripe_customer_id)
values
    ('a0000000-0000-4000-8000-000000000013', 'cus_qa_subscribed'),
    ('a0000000-0000-4000-8000-000000000014', 'cus_qa_lapsed')
on conflict do nothing;

insert into public.subscriptions (
    stripe_subscription_id,
    user_id,
    mode,
    tier,
    status,
    price_id,
    current_period_end,
    ended_at,
    created_at,
    updated_at
)
values
    (
        'sub_qa_subscribed',
        'a0000000-0000-4000-8000-000000000013',
        'test',
        'personal',
        'active',
        'price_qa_personal_monthly',
        '2099-01-01T00:00:00Z',
        null,
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
    ),
    (
        'sub_qa_lapsed',
        'a0000000-0000-4000-8000-000000000014',
        'test',
        'personal',
        'canceled',
        'price_qa_personal_monthly',
        '2026-02-01T00:00:00Z',
        '2026-02-01T00:00:00Z',
        '2026-01-01T00:00:00Z',
        '2026-02-01T00:00:00Z'
    )
on conflict do nothing;

-- Each trial also gets the billing_trials row the webhook writes; without it
-- the account reads as a grant-deferred first charge.
with trials as (
    select
        user_id, 'test'::text as mode, customer_id, subscription_id, price_id, cancel_at_period_end,
        amount_minor, currency, renewal_interval, tax_inclusive,
        trial_end - interval '336 hours' as trial_start, trial_end
    from (values
        (
            'a0000000-0000-4000-8000-000000000017'::uuid, 'cus_qa_trial_near', 'sub_qa_trial_near',
            'price_qa_teacher_monthly', false, 1900, 'usd', 'month', false, now() + interval '48 hours'
        ),
        (
            'a0000000-0000-4000-8000-000000000018'::uuid, 'cus_qa_trial_later', 'sub_qa_trial_later',
            'price_qa_teacher_annual', false, 19000, 'usd', 'year', false, now() + interval '168 hours'
        ),
        (
            'a0000000-0000-4000-8000-000000000019'::uuid, 'cus_qa_trial_ending', 'sub_qa_trial_ending',
            'price_qa_teacher_monthly', true, 1900, 'usd', 'month', false, now() + interval '48 hours'
        ),
        (
            'a0000000-0000-4000-8000-000000000020'::uuid, 'cus_qa_trial_gbp', 'sub_qa_trial_gbp',
            'price_qa_teacher_annual', false, 15000, 'gbp', 'year', true, now() + interval '48 hours'
        )
    ) as t(
        user_id, customer_id, subscription_id, price_id, cancel_at_period_end,
        amount_minor, currency, renewal_interval, tax_inclusive, trial_end
    )
),
customers as (
    insert into public.billing_customers (user_id, mode, stripe_customer_id)
    select user_id, mode, customer_id from trials
    on conflict do nothing
),
subs as (
    insert into public.subscriptions (
        stripe_subscription_id, user_id, mode, tier, status, price_id,
        amount_minor, currency, renewal_interval, tax_inclusive,
        current_period_end, cancel_at_period_end, created_at, updated_at
    )
    select
        subscription_id, user_id, mode, 'teacher', 'trialing', price_id,
        amount_minor, currency, renewal_interval, tax_inclusive,
        trial_end, cancel_at_period_end, trial_start, trial_start
    from trials
    on conflict do nothing
)
insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end, recorded_at)
select user_id, mode, subscription_id, trial_start, trial_end, trial_start
from trials
on conflict do nothing;

insert into public.access_grants (
    id, email, tier, duration_days, granted_by, created_at, token_hash, token_expires_at,
    opened_at, accepted_at, user_id, starts_at, ends_at
)
select
    grant_id, email, 'teacher', days, 'qa-seed', starts_at,
    encode(sha256(convert_to(token, 'UTF8')), 'hex'), starts_at + interval '30 days',
    starts_at, starts_at, user_id, starts_at, starts_at + make_interval(days => days)
from (values
    (
        'c0000000-0000-4000-8000-000000000011'::uuid, 'qa-gift@cleffy.test', 182, 'qa-gift',
        'a0000000-0000-4000-8000-000000000015'::uuid, now() - interval '1 day'
    ),
    (
        'c0000000-0000-4000-8000-000000000012'::uuid, 'qa-gift-ending@cleffy.test', 90, 'qa-gift-ending',
        'a0000000-0000-4000-8000-000000000016'::uuid, now() - interval '80 days'
    )
) as grants(grant_id, email, days, token, user_id, starts_at)
on conflict (id) do nothing;

insert into public.access_grants (id, email, tier, duration_days, granted_by, token_hash, token_expires_at)
values (
    'c0000000-0000-4000-8000-000000000013',
    'qa-gift-invite@cleffy.test',
    'teacher',
    180,
    'qa-seed',
    encode(sha256(convert_to('qa-free-access-invite', 'UTF8')), 'hex'),
    now() + interval '30 days'
)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Vault: the copyright strike pepper (20261022130100_content_strikes_survive_deletion.sql)
-- ---------------------------------------------------------------------------
-- A fixed, NON-SECRET development value, so a local stack and CI key and match
-- strikes the way production does. Production sets its own random value in
-- Vault (the migration's DEPLOY note); this one must never be used there.
do $$
begin
    if not exists (select 1 from vault.secrets where name = 'content_strike_pepper') then
        perform vault.create_secret (
            'cleffy-local-dev-content-strike-pepper-not-a-secret',
            'content_strike_pepper',
            'Local development only (supabase/seed.sql)'
        );
    end if;
end;
$$;
