-- The QA seeded states (supabase/seed.sql, docs/qa-lane.md "Seeded states"):
-- each account is there in the state the doc names, and running the seed a
-- second time inserts and rewrites no row. LOCAL STACK only, after a seeded
-- start or reset. One transaction, ROLLED BACK; the last line is
-- `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.uid(p_email text) returns uuid language sql stable as $f$
    select id from auth.users where email = p_email $f$;
create function pg_temp.ent(p_email text) returns jsonb language sql stable as $f$
    select public.resolve_entitlements (pg_temp.uid(p_email)) $f$;
create function pg_temp.seeded_rows() returns table (tbl text, row_xmin text, row_text text) language sql stable as $f$
    select 'auth.users', xmin::text, t::text from auth.users t
    union all select 'auth.identities', xmin::text, t::text from auth.identities t
    union all select 'storage.buckets', xmin::text, t::text from storage.buckets t
    union all select 'public.documents', xmin::text, t::text from public.documents t
    union all select 'public.document_members', xmin::text, t::text from public.document_members t
    union all select 'public.document_favorites', xmin::text, t::text from public.document_favorites t
    union all select 'public.billing_customers', xmin::text, t::text from public.billing_customers t
    union all select 'public.subscriptions', xmin::text, t::text from public.subscriptions t
    union all select 'public.access_grants', xmin::text, t::text from public.access_grants t
    union all select 'public.billing_trials', xmin::text, t::text from public.billing_trials t
    union all select 'vault.secrets', xmin::text, t.name from vault.secrets t $f$;
create function pg_temp.hours_left(p_end timestamptz, p_at timestamptz) returns numeric language sql immutable as $f$
    select extract(epoch from p_end - p_at) / 3600 $f$;

select pg_temp.chk('01 each QA account signs in with the documented password and has its email identity', $q$
    select count(distinct u.email) = 10 from auth.users u
    where u.email in ('qa-new@cleffy.test', 'qa-one-score@cleffy.test', 'qa-subscribed@cleffy.test',
                      'qa-lapsed@cleffy.test', 'qa-gift@cleffy.test', 'qa-gift-ending@cleffy.test',
                      'qa-trial-near@cleffy.test', 'qa-trial-later@cleffy.test', 'qa-trial-ending@cleffy.test',
                      'qa-trial-gbp@cleffy.test')
      and u.email_confirmed_at is not null
      and u.encrypted_password = extensions.crypt('cleffy-local-test', u.encrypted_password)
      and exists (select 1 from auth.identities i where i.user_id = u.id and i.provider = 'email')$q$);

select pg_temp.chk('02 qa-new: free plan, no scores, no subscription', $q$
    select pg_temp.ent('qa-new@cleffy.test') ->> 'tier' = 'free'
       and not exists (select 1 from public.documents where owner_id = pg_temp.uid('qa-new@cleffy.test'))
       and not exists (select 1 from public.subscriptions where user_id = pg_temp.uid('qa-new@cleffy.test'))$q$);

select pg_temp.chk('03 qa-one-score: free plan, exactly one active processed score it owns, no subscription', $q$
    select pg_temp.ent('qa-one-score@cleffy.test') ->> 'tier' = 'free'
       and (select count(*) = 1 and bool_and(d.page_count > 0 and d.archived_at is null and m.role = 'owner')
            from public.documents d
            join public.document_members m on m.document_id = d.id and m.user_id = d.owner_id
            where d.owner_id = pg_temp.uid('qa-one-score@cleffy.test'))
       and not exists (select 1 from public.subscriptions where user_id = pg_temp.uid('qa-one-score@cleffy.test'))$q$);

select pg_temp.chk('04 qa-subscribed: an active Personal subscription entitles it, no scores', $q$
    select pg_temp.ent('qa-subscribed@cleffy.test') ->> 'tier' = 'personal'
       and pg_temp.ent('qa-subscribed@cleffy.test') ->> 'source' = 'subscription'
       and pg_temp.ent('qa-subscribed@cleffy.test') ->> 'status' = 'active'
       and not exists (select 1 from public.documents where owner_id = pg_temp.uid('qa-subscribed@cleffy.test'))$q$);

select pg_temp.chk('05 qa-lapsed: its subscription is canceled and ended, so it is back on the free plan, no scores', $q$
    select pg_temp.ent('qa-lapsed@cleffy.test') ->> 'tier' = 'free'
       and pg_temp.ent('qa-lapsed@cleffy.test') ->> 'source' = 'none'
       and exists (select 1 from public.subscriptions
                   where user_id = pg_temp.uid('qa-lapsed@cleffy.test')
                     and status = 'canceled' and ended_at < now())
       and not exists (select 1 from public.documents where owner_id = pg_temp.uid('qa-lapsed@cleffy.test'))$q$);

select pg_temp.chk('06 qa-gift: Teacher from a grant with over 14 days left, no subscription', $q$
    select ent @> '{"tier":"teacher","source":"grant","status":"granted"}'
       and (ent ->> 'current_period_end')::timestamptz > now() + interval '14 days'
       and not exists (select 1 from public.subscriptions where user_id = pg_temp.uid('qa-gift@cleffy.test'))
    from pg_temp.ent('qa-gift@cleffy.test') ent$q$);

select pg_temp.chk('07 qa-gift-ending: Teacher grant ends within 14 days', $q$
    select ent @> '{"tier":"teacher","source":"grant","status":"granted"}'
       and (ent ->> 'current_period_end')::timestamptz > now()
       and (ent ->> 'current_period_end')::timestamptz <= now() + interval '14 days'
       and not exists (select 1 from public.subscriptions where user_id = pg_temp.uid('qa-gift-ending@cleffy.test'))
    from pg_temp.ent('qa-gift-ending@cleffy.test') ent$q$);

select pg_temp.chk('08 qa-free-access-invite: valid unopened Teacher invite for a new account', $q$
    select exists (
        select 1 from public.access_grants g
        where g.token_hash = encode(sha256(convert_to('qa-free-access-invite', 'UTF8')), 'hex')
          and g.revoked_at is null and g.accepted_at is null and g.token_expires_at > now()
          and g.opened_at is null and g.tier = 'teacher' and g.duration_days = 180
          and g.email = 'qa-gift-invite@cleffy.test'
          and not exists (select 1 from auth.users u where u.email = g.email)
    )$q$);

create temp table t_trials (email text, customer_id text, subscription_id text, price_id text, cancels boolean);
insert into t_trials values
    ('qa-trial-near@cleffy.test', 'cus_qa_trial_near', 'sub_qa_trial_near', 'price_qa_teacher_monthly', false),
    ('qa-trial-later@cleffy.test', 'cus_qa_trial_later', 'sub_qa_trial_later', 'price_qa_teacher_annual', false),
    ('qa-trial-ending@cleffy.test', 'cus_qa_trial_ending', 'sub_qa_trial_ending', 'price_qa_teacher_monthly', true),
    ('qa-trial-gbp@cleffy.test', 'cus_qa_trial_gbp', 'sub_qa_trial_gbp', 'price_qa_teacher_annual', false);

select pg_temp.chk('10 qa-trial-*: one customer, trialing Teacher subscription and ledger row each, ids and term dates matching, no grant', $q$
    select count(distinct u.id) = 4 and count(distinct c.stripe_customer_id) = 4 and count(distinct s.stripe_subscription_id) = 4
       and bool_and(c.stripe_customer_id = e.customer_id and s.stripe_subscription_id = e.subscription_id
                    and s.tier = 'teacher' and s.status = 'trialing' and s.price_id = e.price_id
                    and s.cancel_at_period_end = e.cancels and s.ended_at is null
                    and s.created_at = b.trial_start and s.updated_at = b.trial_start
                    and b.stripe_subscription_id = s.stripe_subscription_id
                    and b.trial_end = s.current_period_end
                    and b.trial_end - b.trial_start = interval '336 hours'
                    and b.recorded_at = b.trial_start)
       and bool_and((select count(*) from public.billing_customers where user_id = u.id) = 1
                    and (select count(*) from public.subscriptions where user_id = u.id) = 1
                    and (select count(*) from public.billing_trials where user_id = u.id) = 1
                    and not exists (select 1 from public.access_grants where user_id = u.id))
    from t_trials e
    join auth.users u on u.email = e.email
    join public.billing_customers c on c.user_id = u.id and c.mode = 'test'
    join public.subscriptions s on s.user_id = u.id and s.mode = 'test'
    join public.billing_trials b on b.user_id = u.id and b.mode = 'test'$q$);

select pg_temp.chk('11 qa-trial-near, qa-trial-ending and qa-trial-gbp: Teacher trial ends in 24 to 48 hours; only qa-trial-ending cancels', $q$
    select count(*) = 3 and bool_and(
           ent @> '{"tier":"teacher","source":"subscription","status":"trialing"}'
       and pg_temp.hours_left((ent ->> 'current_period_end')::timestamptz, now()) > 24
       and pg_temp.hours_left((ent ->> 'current_period_end')::timestamptz, now()) <= 48
       and (ent ->> 'cancel_at_period_end')::boolean = e.cancels)
    from t_trials e, pg_temp.ent(e.email) ent
    where e.email in ('qa-trial-near@cleffy.test', 'qa-trial-ending@cleffy.test', 'qa-trial-gbp@cleffy.test')$q$);

select pg_temp.chk('12b qa-trial-gbp: stored agreement is 15000 gbp a year, tax inclusive; the USD trials store none of it', $q$
    select count(*) = 4 and bool_and(
           case when e.email = 'qa-trial-gbp@cleffy.test'
                then s.amount_minor = 15000 and s.currency = 'gbp' and s.renewal_interval = 'year' and s.tax_inclusive
                when e.price_id = 'price_qa_teacher_annual'
                then s.amount_minor = 19000 and s.currency = 'usd' and s.renewal_interval = 'year' and not s.tax_inclusive
                else s.amount_minor = 1900 and s.currency = 'usd' and s.renewal_interval = 'month' and not s.tax_inclusive
           end)
    from t_trials e
    join public.subscriptions s on s.stripe_subscription_id = e.subscription_id$q$);

select pg_temp.chk('12 qa-trial-later: annual Teacher trial ends in 144 to 168 hours, not canceling', $q$
    select ent @> '{"tier":"teacher","source":"subscription","status":"trialing","cancel_at_period_end":false}'
       and pg_temp.hours_left((ent ->> 'current_period_end')::timestamptz, now()) > 144
       and pg_temp.hours_left((ent ->> 'current_period_end')::timestamptz, now()) <= 168
       and exists (select 1 from public.subscriptions
                   where user_id = pg_temp.uid('qa-trial-later@cleffy.test') and price_id = 'price_qa_teacher_annual')
    from pg_temp.ent('qa-trial-later@cleffy.test') ent$q$);

select pg_temp.chk('13 qa-trial-*: each trial is recorded (#837 predicate) and spends trial eligibility', $q$
    select count(*) = 4 and bool_and(
           exists (select 1 from public.billing_trials b
                   join public.subscriptions s
                     on s.stripe_subscription_id = b.stripe_subscription_id
                    and s.user_id = b.user_id and s.mode = b.mode and s.status = 'trialing'
                   where b.user_id = pg_temp.uid(e.email)
                     and b.mode = any (public.entitling_billing_modes ()))
       and not public.trial_eligible (pg_temp.uid(e.email), public.entitling_billing_modes ()))
    from t_trials e$q$);

create temp table t_before as select * from pg_temp.seeded_rows();
\ir ../../supabase/seed.sql
create temp table t_after as select * from pg_temp.seeded_rows();

select pg_temp.chk('09 seeding a second time inserts, deletes and rewrites no row', $q$
    select not exists (select * from t_before except select * from t_after)
       and not exists (select * from t_after except select * from t_before)
       and (select count(*) from t_before) = (select count(*) from t_after)$q$);

-- The seed at fixed clocks either side of both 2026 clock changes in New York,
-- with UTC controls. Its unqualified now() resolves to qa_clock.now() through
-- search_path; each run is rolled back to the savepoint.
create schema qa_clock;
create function qa_clock.now() returns timestamptz language sql stable as $f$
    select current_setting('qa.clock')::timestamptz $f$;
create function pg_temp.pin_clock(p_clock text, p_tz text) returns void language plpgsql as $f$
begin
    delete from public.billing_trials where user_id in (select pg_temp.uid(email) from t_trials);
    delete from public.subscriptions where user_id in (select pg_temp.uid(email) from t_trials);
    delete from public.billing_customers where user_id in (select pg_temp.uid(email) from t_trials);
    perform set_config('qa.clock', p_clock, true);
    perform set_config('TimeZone', p_tz, true);
    perform set_config('search_path', 'qa_clock, pg_catalog, public, extensions', true);
end $f$;
create function pg_temp.pinned_trials(p_name text) returns table (name text, ok boolean, detail text)
language sql stable as $f$
    select p_name,
           count(*) = 4 and bool_and(
               s.created_at = b.trial_start and s.updated_at = b.trial_start and b.recorded_at = b.trial_start
               and s.current_period_end = b.trial_end
               and pg_temp.hours_left(b.trial_end, b.trial_start) = 336
               and pg_temp.hours_left(b.trial_end, current_setting('qa.clock')::timestamptz)
                   = case when e.subscription_id = 'sub_qa_trial_later' then 168 else 48 end),
           string_agg(format('%s %sh left, %sh term', e.subscription_id,
                             round(pg_temp.hours_left(b.trial_end, current_setting('qa.clock')::timestamptz), 2),
                             round(pg_temp.hours_left(b.trial_end, b.trial_start), 2)), '; ' order by e.subscription_id)
    from t_trials e
    join public.subscriptions s on s.stripe_subscription_id = e.subscription_id
    join public.billing_trials b on b.stripe_subscription_id = e.subscription_id $f$;

savepoint pinned;
select pg_temp.pin_clock('2026-03-05 12:00Z', 'America/New_York');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('14 seeded at 2026-03-05 12:00 UTC in America/New_York: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-03-11 12:00Z', 'America/New_York');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('15 seeded at 2026-03-11 12:00 UTC in America/New_York: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-10-29 12:00Z', 'America/New_York');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('16 seeded at 2026-10-29 12:00 UTC in America/New_York: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-11-04 12:00Z', 'America/New_York');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('17 seeded at 2026-11-04 12:00 UTC in America/New_York: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-03-05 12:00Z', 'UTC');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('18 seeded at 2026-03-05 12:00 UTC in UTC: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-03-11 12:00Z', 'UTC');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('19 seeded at 2026-03-11 12:00 UTC in UTC: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-10-29 12:00Z', 'UTC');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('20 seeded at 2026-10-29 12:00 UTC in UTC: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

savepoint pinned;
select pg_temp.pin_clock('2026-11-04 12:00Z', 'UTC');
\ir ../../supabase/seed.sql
select * from pg_temp.pinned_trials('21 seeded at 2026-11-04 12:00 UTC in UTC: 336h terms, 48h/168h left') \gset
rollback to savepoint pinned;
insert into t_results values (:'name', :'ok', :'detail');

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
