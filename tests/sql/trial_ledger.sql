\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('71a1ed00-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'no error raised');
exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;

create function pg_temp.as_service() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    perform set_config('role', 'service_role', true);
end $f$;

create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
end $f$;

create function pg_temp.as_anon() returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
    perform set_config('role', 'anon', true);
end $f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

insert into auth.users (id, email) values
    (pg_temp.u(1), 'trial-fresh@trial-ledger.test'),
    (pg_temp.u(2), 'trial-incomplete@trial-ledger.test'),
    (pg_temp.u(3), 'trial-incomplete-expired@trial-ledger.test'),
    (pg_temp.u(4), 'trial-active@trial-ledger.test'),
    (pg_temp.u(5), 'trial-trialing@trial-ledger.test'),
    (pg_temp.u(6), 'trial-past-due@trial-ledger.test'),
    (pg_temp.u(7), 'trial-canceled@trial-ledger.test'),
    (pg_temp.u(8), 'trial-unpaid@trial-ledger.test'),
    (pg_temp.u(9), 'trial-consent-open@trial-ledger.test'),
    (pg_temp.u(10), 'trial-consent-done-test@trial-ledger.test'),
    (pg_temp.u(11), 'trial-consent-done-live@trial-ledger.test'),
    (pg_temp.u(12), 'trial-ledger-test@trial-ledger.test'),
    (pg_temp.u(13), 'trial-ledger-live@trial-ledger.test');

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status) values
    ('sub_tl_incomplete', pg_temp.u(2), 'live', 'teacher', 'incomplete'),
    ('sub_tl_inc_exp', pg_temp.u(3), 'live', 'teacher', 'incomplete_expired'),
    ('sub_tl_active', pg_temp.u(4), 'live', 'teacher', 'active'),
    ('sub_tl_trialing', pg_temp.u(5), 'test', 'teacher', 'trialing'),
    ('sub_tl_past_due', pg_temp.u(6), 'live', 'teacher', 'past_due'),
    ('sub_tl_canceled', pg_temp.u(7), 'live', 'teacher', 'canceled'),
    ('sub_tl_unpaid', pg_temp.u(8), 'live', 'teacher', 'unpaid');

insert into public.checkout_consents (
    user_id, mode, stripe_customer_id, price_id, plan_slot, currency,
    amount_minor, renewal_interval, tax_inclusive, wording, wording_version,
    terms_version, refund_policy_version, declared_country, completed_at
) values
    (pg_temp.u(9), 'live', 'cus_tl_9', 'price_tl_1', 'teacherMonthly', 'usd',
     1900, 'month', false, 'I agree', 'v1', 'v1', 'v1', 'US', null),
    (pg_temp.u(10), 'test', 'cus_tl_10', 'price_tl_1', 'teacherMonthly', 'usd',
     1900, 'month', false, 'I agree', 'v1', 'v1', 'v1', 'US', now()),
    (pg_temp.u(11), 'live', 'cus_tl_11', 'price_tl_1', 'teacherMonthly', 'usd',
     1900, 'month', false, 'I agree', 'v1', 'v1', 'v1', 'US', now());

select pg_temp.as_service();

select pg_temp.chk('01 fresh user with no billing history is eligible', $q$
    select public.trial_eligible(pg_temp.u(1), array['live'])
       and public.trial_eligible(pg_temp.u(1), array['test'])
       and public.trial_eligible(pg_temp.u(1), array['live', 'test'])
$q$);

select pg_temp.chk('02 incomplete and incomplete_expired subscriptions alone leave user eligible', $q$
    select public.trial_eligible(pg_temp.u(2), array['live'])
       and public.trial_eligible(pg_temp.u(3), array['live'])
$q$);

select pg_temp.chk('03 active, trialing, past_due, canceled and unpaid subscriptions disqualify user', $q$
    select not public.trial_eligible(pg_temp.u(4), array['live'])
       and not public.trial_eligible(pg_temp.u(5), array['test'])
       and not public.trial_eligible(pg_temp.u(6), array['live'])
       and not public.trial_eligible(pg_temp.u(7), array['live'])
       and not public.trial_eligible(pg_temp.u(8), array['live'])
$q$);

select pg_temp.chk('04 uncompleted checkout_consents leaves user eligible; completed disqualifies', $q$
    select public.trial_eligible(pg_temp.u(9), array['live'])
       and not public.trial_eligible(pg_temp.u(10), array['test'])
       and not public.trial_eligible(pg_temp.u(11), array['live'])
$q$);

select pg_temp.chk('05a service_role inserts billing_trials ledger rows', $q$
    with ins as (
        insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end)
        values
            (pg_temp.u(12), 'test', 'sub_tl_ledger_test_1', now() - interval '1 day', now() + interval '13 days'),
            (pg_temp.u(13), 'live', 'sub_tl_ledger_live_1', now() - interval '1 day', now() + interval '13 days')
        returning 1
    )
    select count(*) = 2 from ins
$q$);

select pg_temp.chk('05b billing_trials row alone disqualifies user', $q$
    select not public.trial_eligible(pg_temp.u(12), array['test'])
       and not public.trial_eligible(pg_temp.u(13), array['live'])
$q$);

select pg_temp.chk('06 mode isolation holds across billing_trials, subscriptions and checkout_consents', $q$
    select public.trial_eligible(pg_temp.u(12), array['live'])
       and public.trial_eligible(pg_temp.u(13), array['test'])
       and public.trial_eligible(pg_temp.u(5), array['live'])
       and public.trial_eligible(pg_temp.u(4), array['test'])
       and public.trial_eligible(pg_temp.u(10), array['live'])
       and public.trial_eligible(pg_temp.u(11), array['test'])
       and not public.trial_eligible(pg_temp.u(12), array['live', 'test'])
       and not public.trial_eligible(pg_temp.u(4), array['live', 'test'])
       and not public.trial_eligible(pg_temp.u(10), array['live', 'test'])
$q$);

select pg_temp.chk('07 fail-closed on null user, null/empty/null-only/invalid modes', $q$
    select public.trial_eligible(null, array['live']) is false
       and public.trial_eligible(pg_temp.u(1), null) is false
       and public.trial_eligible(pg_temp.u(1), '{}'::text[]) is false
       and public.trial_eligible(pg_temp.u(1), array[null::text]) is false
       and public.trial_eligible(pg_temp.u(1), array['staging']::text[]) is false
$q$);

select pg_temp.chk('08a insert-once conflict on (user_id, mode) inserts zero rows', $q$
    with dup as (
        insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end)
        values (pg_temp.u(12), 'test', 'sub_tl_ledger_test_2', now(), now() + interval '14 days')
        on conflict (user_id, mode) do nothing
        returning 1
    )
    select count(*) = 0 from dup
$q$);

select pg_temp.chk('08b ledger retains one row with original stripe_subscription_id', $q$
    select count(*) = 1
       and min(stripe_subscription_id) = 'sub_tl_ledger_test_1'
    from public.billing_trials
    where user_id = pg_temp.u(12) and mode = 'test'
$q$);

select pg_temp.refused('09 invalid mode on billing_trials is refused', $q$
    insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end)
    values (pg_temp.u(1), 'staging', 'sub_tl_bad_mode', now(), now() + interval '14 days')
$q$, '23514');

reset role;
select pg_temp.as_user(1);
select pg_temp.refused('10 authenticated cannot select billing_trials', $q$
    select count(*) from public.billing_trials
$q$, '42501');
select pg_temp.refused('11 authenticated cannot insert billing_trials', $q$
    insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end)
    values (pg_temp.u(1), 'test', 'sub_tl_auth', now(), now() + interval '14 days')
$q$, '42501');
select pg_temp.refused('12 authenticated cannot execute trial_eligible', $q$
    select public.trial_eligible(pg_temp.u(1), array['live'])
$q$, '42501');

reset role;
select pg_temp.as_anon();
select pg_temp.refused('13 anon cannot select billing_trials', $q$
    select count(*) from public.billing_trials
$q$, '42501');
select pg_temp.refused('14 anon cannot insert billing_trials', $q$
    insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end)
    values (pg_temp.u(1), 'test', 'sub_tl_anon', now(), now() + interval '14 days')
$q$, '42501');
select pg_temp.refused('15 anon cannot execute trial_eligible', $q$
    select public.trial_eligible(pg_temp.u(1), array['live'])
$q$, '42501');

reset role;
set local "request.jwt.claims" = '';

select pg_temp.chk('16 RLS enabled with no client policies and explicit service_role grants', $q$
    select c.relrowsecurity
       and not exists (select 1 from pg_policy pl where pl.polrelid = c.oid)
       and has_table_privilege('service_role', c.oid, 'SELECT')
       and has_table_privilege('service_role', c.oid, 'INSERT')
       and has_table_privilege('service_role', c.oid, 'UPDATE')
       and has_table_privilege('service_role', c.oid, 'DELETE')
       and not has_table_privilege('public', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
       and not has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
       and not has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE')
       and has_function_privilege('service_role', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('authenticated', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
    from pg_class c
    where c.oid = 'public.billing_trials'::regclass
$q$);

select pg_temp.chk('17 trial_eligible metadata: security definer, stable, search_path empty', $q$
    select p.prosecdef
       and p.provolatile = 's'
       and p.proconfig @> array['search_path=""']
    from pg_proc p
    where p.oid = 'public.trial_eligible(uuid, text[])'::regprocedure
$q$);

delete from auth.users where id = pg_temp.u(13);
select pg_temp.chk('18 deleting auth.users row cascades to billing_trials', $q$
    select not exists (select 1 from public.billing_trials where user_id = pg_temp.u(13))
$q$);

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261218120000_trial_ledger.sql
reset client_min_messages;

select pg_temp.chk('19 replaying the migration preserves data and grants', $q$
    select exists (
           select 1 from public.billing_trials
           where user_id = pg_temp.u(12) and mode = 'test' and stripe_subscription_id = 'sub_tl_ledger_test_1'
       )
       and has_table_privilege('service_role', 'public.billing_trials'::regclass, 'SELECT')
       and has_table_privilege('service_role', 'public.billing_trials'::regclass, 'INSERT')
       and has_table_privilege('service_role', 'public.billing_trials'::regclass, 'UPDATE')
       and has_table_privilege('service_role', 'public.billing_trials'::regclass, 'DELETE')
       and not has_table_privilege('public', 'public.billing_trials'::regclass, 'SELECT, INSERT, UPDATE, DELETE')
       and not has_table_privilege('anon', 'public.billing_trials'::regclass, 'SELECT, INSERT, UPDATE, DELETE')
       and not has_table_privilege('authenticated', 'public.billing_trials'::regclass, 'SELECT, INSERT, UPDATE, DELETE')
       and has_function_privilege('service_role', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
       and not has_function_privilege('authenticated', 'public.trial_eligible(uuid, text[])'::regprocedure, 'execute')
$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
