\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('71a1e000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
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

create function pg_temp.write_terms(
    p_sub text,
    p_user uuid,
    p_amount_minor integer,
    p_currency text,
    p_renewal_interval text,
    p_tax_inclusive boolean,
    p_event_created_at timestamptz default now(),
    p_mode text default 'test'
) returns text language plpgsql as $f$
declare
    v_holder uuid;
    v_answer text;
begin
    v_holder := public.claim_subscription_write(p_sub, interval '5 minutes');
    v_answer := public.write_subscription_under_lock(
        v_holder, p_sub, p_user, p_mode, 'teacher', 'active', 'price_te_terms',
        now() + interval '30 days', false, p_event_created_at, 'charge_automatically', null::timestamptz,
        p_amount_minor, p_currency, p_renewal_interval, p_tax_inclusive
    );
    perform public.release_subscription_write(p_sub, v_holder);
    return v_answer;
end $f$;

create function pg_temp.write_without_terms(p_sub text, p_user uuid) returns text language plpgsql as $f$
declare
    v_holder uuid;
    v_answer text;
begin
    v_holder := public.claim_subscription_write(p_sub, interval '5 minutes');
    v_answer := public.write_subscription_under_lock(
        v_holder, p_sub, p_user, 'test', 'teacher', 'active', 'price_te_terms',
        now() + interval '30 days', false, now() + interval '1 second', 'charge_automatically', null::timestamptz
    );
    perform public.release_subscription_write(p_sub, v_holder);
    return v_answer;
end $f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

delete from public.deployment_config;

insert into auth.users (id, aud, role, email) values
    (pg_temp.u(1), 'authenticated', 'authenticated', 'te-fresh@trial-entitlements.test'),
    (pg_temp.u(2), 'authenticated', 'authenticated', 'te-trialing@trial-entitlements.test'),
    (pg_temp.u(3), 'authenticated', 'authenticated', 'te-active@trial-entitlements.test'),
    (pg_temp.u(4), 'authenticated', 'authenticated', 'te-ledger-test@trial-entitlements.test'),
    (pg_temp.u(6), 'authenticated', 'authenticated', 'te-academy-owner@trial-entitlements.test'),
    (pg_temp.u(7), 'authenticated', 'authenticated', 'te-academy-seat@trial-entitlements.test'),
    (pg_temp.u(8), 'authenticated', 'authenticated', 'te-ledger-live@trial-entitlements.test'),
    (pg_temp.u(9), 'authenticated', 'authenticated', 'te-grant-charge@trial-entitlements.test'),
    (pg_temp.u(10), 'authenticated', 'authenticated', 'te-terms-pre@trial-entitlements.test'),
    (pg_temp.u(11), 'authenticated', 'authenticated', 'te-terms-direct@trial-entitlements.test'),
    (pg_temp.u(12), 'authenticated', 'authenticated', 'te-terms-usd@trial-entitlements.test'),
    (pg_temp.u(13), 'authenticated', 'authenticated', 'te-terms-gbp@trial-entitlements.test'),
    (pg_temp.u(14), 'authenticated', 'authenticated', 'te-terms-writer-pre@trial-entitlements.test'),
    (pg_temp.u(15), 'authenticated', 'authenticated', 'te-terms-ordering@trial-entitlements.test'),
    (pg_temp.u(16), 'authenticated', 'authenticated', 'te-quote-usd@trial-entitlements.test'),
    (pg_temp.u(17), 'authenticated', 'authenticated', 'te-quote-gbp@trial-entitlements.test'),
    (pg_temp.u(18), 'authenticated', 'authenticated', 'te-quote-seat@trial-entitlements.test'),
    (pg_temp.u(19), 'authenticated', 'authenticated', 'te-quote-tie@trial-entitlements.test'),
    (pg_temp.u(22), 'authenticated', 'authenticated', 'te-quote-switch@trial-entitlements.test'),
    (pg_temp.u(23), 'authenticated', 'authenticated', 'te-quote-other-test@trial-entitlements.test'),
    (pg_temp.u(24), 'authenticated', 'authenticated', 'te-quote-cancelling@trial-entitlements.test'),
    (pg_temp.u(25), 'authenticated', 'authenticated', 'te-quote-grant-only@trial-entitlements.test'),
    (pg_temp.u(26), 'authenticated', 'authenticated', 'te-quote-conflict@trial-entitlements.test'),
    (pg_temp.u(27), 'authenticated', 'authenticated', 'te-quote-past-due@trial-entitlements.test');

insert into auth.users (id, aud, role, email, raw_app_meta_data) values
    (pg_temp.u(5), 'authenticated', 'authenticated', 'te-student@trial-entitlements.test', '{"user_type":"student"}'::jsonb);

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, current_period_end) values
    ('sub_te_trialing', pg_temp.u(2), 'test', 'teacher', 'trialing', now() + interval '14 days'),
    ('sub_te_active', pg_temp.u(3), 'live', 'teacher', 'active', now() + interval '30 days'),
    ('sub_te_academy', pg_temp.u(6), 'live', 'academy', 'active', now() + interval '30 days'),
    ('sub_te_grant_charge', pg_temp.u(9), 'test', 'teacher', 'trialing', now() + interval '2 days');

insert into public.billing_trials (user_id, mode, stripe_subscription_id, trial_start, trial_end) values
    (pg_temp.u(4), 'test', 'sub_te_prior_test', now() - interval '20 days', now() - interval '6 days'),
    (pg_temp.u(2), 'test', 'sub_te_trialing', now(), now() + interval '14 days'),
    (pg_temp.u(8), 'live', 'sub_te_prior_live', now() - interval '20 days', now() - interval '6 days'),
    (pg_temp.u(9), 'test', 'sub_te_prior_trial', now() - interval '60 days', now() - interval '46 days');

insert into public.studios (id, owner_id, name) values
    (pg_temp.u(20), pg_temp.u(6), 'Trial Entitlements Academy');

insert into public.studio_members (studio_id, user_id) values
    (pg_temp.u(20), pg_temp.u(7));

select pg_temp.as_user(1);
select pg_temp.chk('01a fresh free teacher via authenticated get_entitlements() is trial_eligible with null trial_end', $q$
    with ent as (select public.get_entitlements() as e)
    select e ->> 'tier' = 'free'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is true
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_service();
select pg_temp.chk('01b fresh free teacher via service_role get_entitlements(p_user) is trial_eligible with null trial_end', $q$
    with ent as (select public.get_entitlements(pg_temp.u(1)) as e)
    select e ->> 'tier' = 'free'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is true
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_user(2);
select pg_temp.chk('02a trialing teacher via authenticated get_entitlements() gets trial_eligible false and trial_end = current_period_end', $q$
    with ent as (select public.get_entitlements() as e)
    select e ->> 'tier' = 'teacher'
       and e ->> 'status' = 'trialing'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(e -> 'trial_end') = 'string'
       and (e -> 'trial_end') = (e -> 'current_period_end')
       and e -> 'trial_recorded' = 'true'::jsonb
    from ent
$q$);

reset role;
select pg_temp.as_service();
select pg_temp.chk('02b trialing teacher via service_role get_entitlements(p_user) gets trial_eligible false and trial_end = current_period_end', $q$
    with ent as (select public.get_entitlements(pg_temp.u(2)) as e)
    select e ->> 'tier' = 'teacher'
       and e ->> 'status' = 'trialing'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(e -> 'trial_end') = 'string'
       and (e -> 'trial_end') = (e -> 'current_period_end')
       and e -> 'trial_recorded' = 'true'::jsonb
    from ent
$q$);

select pg_temp.chk('03 active teacher gets trial_eligible false and null trial_end', $q$
    with ent as (select public.get_entitlements(pg_temp.u(3)) as e)
    select e ->> 'tier' = 'teacher'
       and e ->> 'status' = 'active'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is false
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
       and e -> 'trial_recorded' = 'false'::jsonb
    from ent
$q$);

select pg_temp.chk('04 free teacher with billing_trials ledger row gets trial_eligible false and null trial_end', $q$
    with ent as (select public.get_entitlements(pg_temp.u(4)) as e)
    select e ->> 'tier' = 'free'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is false
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_user(5);
select pg_temp.chk('05 provisioned student gets tier student, trial_eligible false and null trial_end', $q$
    with ent as (select public.get_entitlements() as e)
    select e ->> 'tier' = 'student'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is false
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_user(7);
select pg_temp.chk('06 seated academy teacher with no personal history gets tier academy, trial_eligible true and null trial_end', $q$
    with ent as (select public.get_entitlements() as e)
    select e ->> 'tier' = 'academy'
       and e ->> 'source' = 'studio_member'
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
       and (e ->> 'trial_eligible')::boolean is true
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_user(1);
select pg_temp.chk('07a library_bootstrap entitlements matches get_entitlements for fresh free teacher', $q$
    with b as (select public.library_bootstrap() -> 'entitlements' as be, public.get_entitlements() as ge)
    select be -> 'trial_eligible' = ge -> 'trial_eligible'
       and be -> 'trial_end' = ge -> 'trial_end'
       and (be ->> 'trial_eligible')::boolean is true
       and jsonb_typeof(be -> 'trial_end') = 'null'
    from b
$q$);

reset role;
select pg_temp.as_user(2);
select pg_temp.chk('07b library_bootstrap entitlements matches get_entitlements for trialing teacher', $q$
    with b as (select public.library_bootstrap() -> 'entitlements' as be, public.get_entitlements() as ge)
    select be -> 'trial_eligible' = ge -> 'trial_eligible'
       and be -> 'trial_end' = ge -> 'trial_end'
       and (be ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(be -> 'trial_end') = 'string'
       and be -> 'trial_end' = ge -> 'current_period_end'
    from b
$q$);

reset role;
select pg_temp.as_service();
insert into public.deployment_config (id, entitling_billing_modes, updated_by)
values (true, array['live'], 'proof');

select pg_temp.chk('08a deployment_config live-only ignores test-mode trial subscription and ledger rows', $q$
    with e_sub as (select public.get_entitlements(pg_temp.u(2)) as e),
         e_ledger as (select public.get_entitlements(pg_temp.u(4)) as e)
    select e_sub.e ->> 'tier' = 'free'
       and (e_sub.e ->> 'trial_eligible')::boolean is true
       and jsonb_typeof(e_sub.e -> 'trial_end') = 'null'
       and e_ledger.e ->> 'tier' = 'free'
       and (e_ledger.e ->> 'trial_eligible')::boolean is true
       and jsonb_typeof(e_ledger.e -> 'trial_end') = 'null'
    from e_sub, e_ledger
$q$);

select pg_temp.chk('08b deployment_config live-only still disqualifies live-mode ledger and active subscription', $q$
    with e_live_ledger as (select public.get_entitlements(pg_temp.u(8)) as e),
         e_live_sub as (select public.get_entitlements(pg_temp.u(3)) as e)
    select e_live_ledger.e ->> 'tier' = 'free'
       and (e_live_ledger.e ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(e_live_ledger.e -> 'trial_end') = 'null'
       and e_live_sub.e ->> 'tier' = 'teacher'
       and (e_live_sub.e ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(e_live_sub.e -> 'trial_end') = 'null'
    from e_live_ledger, e_live_sub
$q$);

delete from public.deployment_config;

select pg_temp.chk('08c trialing subscription absent from billing_trials (a first charge deferred to a grant end) gets null trial_end and trial_recorded false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(9)) as e)
    select e ->> 'tier' = 'teacher'
       and e ->> 'status' = 'trialing'
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
       and e -> 'trial_recorded' = 'false'::jsonb
    from ent
$q$);

select pg_temp.refused('09a service_role calling get_entitlements(null) raises 22023', $q$
    select public.get_entitlements(null)
$q$, '22023');

select pg_temp.chk('09b entitlements_with_trial fails closed on missing tier and missing current_period_end', $q$
    with no_tier as (select public.entitlements_with_trial(jsonb_build_object('user_id', pg_temp.u(1))) as e),
         no_end as (select public.entitlements_with_trial(jsonb_build_object('user_id', pg_temp.u(1), 'tier', 'teacher', 'status', 'trialing')) as e)
    select jsonb_typeof(no_tier.e -> 'trial_eligible') = 'boolean'
       and (no_tier.e ->> 'trial_eligible')::boolean is false
       and no_tier.e ? 'trial_end'
       and jsonb_typeof(no_tier.e -> 'trial_end') = 'null'
       and no_end.e ? 'trial_end'
       and jsonb_typeof(no_end.e -> 'trial_end') = 'null'
       and no_end.e -> 'trial_recorded' = 'false'::jsonb
    from no_tier, no_end
$q$);

select pg_temp.chk('09c resolve_entitlements does not emit trial_eligible or trial_end', $q$
    with r1 as (select public.resolve_entitlements(pg_temp.u(1)) as e),
         r2 as (select public.resolve_entitlements(pg_temp.u(2)) as e),
         r5 as (select public.resolve_entitlements(pg_temp.u(5)) as e)
    select not (r1.e ? 'trial_eligible') and not (r1.e ? 'trial_end')
       and not (r2.e ? 'trial_eligible') and not (r2.e ? 'trial_end')
       and not (r5.e ? 'trial_eligible') and not (r5.e ? 'trial_end')
    from r1, r2, r5
$q$);

reset role;
select pg_temp.as_user(1);
select pg_temp.refused('10a authenticated calling get_entitlements(other_user) raises 42501', $q$
    select public.get_entitlements(pg_temp.u(2))
$q$, '42501');

select pg_temp.refused('10b authenticated cannot execute entitlements_with_trial', $q$
    select public.entitlements_with_trial('{}'::jsonb)
$q$, '42501');

reset role;
select pg_temp.as_anon();
select pg_temp.refused('10c anon cannot execute entitlements_with_trial', $q$
    select public.entitlements_with_trial('{}'::jsonb)
$q$, '42501');

select pg_temp.refused('10d anon cannot execute get_entitlements', $q$
    select public.get_entitlements(pg_temp.u(1))
$q$, '42501');

reset role;
set local "request.jwt.claims" = '';

select pg_temp.chk('11 entitlements_with_trial and get_entitlements metadata and execute grants', $q$
    select p.prosecdef
       and p.provolatile = 's'
       and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('authenticated', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and has_function_privilege('authenticated', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and has_function_privilege('service_role', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
    from pg_proc p
    where p.oid = 'public.entitlements_with_trial(jsonb)'::regprocedure
$q$);

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261218120100_trial_entitlements.sql
reset client_min_messages;

select pg_temp.chk('12a replaying migration preserves grants on entitlements_with_trial and get_entitlements', $q$
    select has_function_privilege('service_role', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('authenticated', 'public.entitlements_with_trial(jsonb)'::regprocedure, 'execute')
       and has_function_privilege('authenticated', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and has_function_privilege('service_role', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
$q$);

select pg_temp.as_user(2);
select pg_temp.chk('12b replaying migration preserves trial_eligible and trial_end behavior', $q$
    with ent as (select public.get_entitlements() as e)
    select e ->> 'tier' = 'teacher'
       and e ->> 'status' = 'trialing'
       and (e ->> 'trial_eligible')::boolean is false
       and jsonb_typeof(e -> 'trial_end') = 'string'
       and (e -> 'trial_end') = (e -> 'current_period_end')
    from ent
$q$);

reset role;
select pg_temp.as_service();
select set_config('te.write_32a', coalesce(pg_temp.write_without_terms('sub_te_pre_writer', pg_temp.u(14)), ''), true);

reset role;
set local "request.jwt.claims" = '';

set local client_min_messages = warning;
alter table public.subscriptions
    drop column if exists amount_minor,
    drop column if exists currency,
    drop column if exists renewal_interval,
    drop column if exists tax_inclusive;

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status)
values ('sub_te_pre_terms', pg_temp.u(10), 'test', 'teacher', 'canceled');

\ir ../../supabase/migrations/20270102120000_subscription_terms.sql
reset client_min_messages;

select pg_temp.chk('13a pre-migration subscriptions retain unknown terms', $q$
    select count(*) = 5
       and bool_and(amount_minor is null and currency is null and renewal_interval is null and tax_inclusive is null)
    from public.subscriptions
    where stripe_subscription_id in (
        'sub_te_pre_terms', 'sub_te_trialing', 'sub_te_active', 'sub_te_academy', 'sub_te_grant_charge'
    )
$q$);

select pg_temp.chk('13b terms have the expected types, no defaults and an all-or-none check', $q$
    select count(*) = 4 and exists (
        select 1 from pg_constraint
        where conrelid = 'public.subscriptions'::regclass and conname = 'subscriptions_terms_all_or_none'
    )
    from information_schema.columns
    where table_schema = 'public' and table_name = 'subscriptions' and column_default is null
      and (column_name, data_type) in (('amount_minor', 'integer'), ('currency', 'text'),
                                      ('renewal_interval', 'text'), ('tax_inclusive', 'boolean'))
$q$);

select pg_temp.as_service();
select pg_temp.refused('13c unsupported currency jpy is refused', $q$
    insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status,
                                      amount_minor, currency, renewal_interval, tax_inclusive)
    values ('sub_te_terms_jpy', pg_temp.u(11), 'test', 'teacher', 'canceled', 1200, 'jpy', 'month', false)
$q$, '23514');

select pg_temp.refused('13d partial terms are refused', $q$
    insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, amount_minor)
    values ('sub_te_terms_partial', pg_temp.u(11), 'test', 'teacher', 'canceled', 1200)
$q$, '23514');

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status,
                                  amount_minor, currency, renewal_interval, tax_inclusive)
values ('sub_te_terms', pg_temp.u(11), 'test', 'teacher', 'canceled', 1200, 'usd', 'month', false);

reset role;
select pg_temp.as_user(11);
select pg_temp.chk('13e the owner can read complete subscription terms', $q$
    select amount_minor = 1200 and currency = 'usd' and renewal_interval = 'month' and tax_inclusive is false
    from public.subscriptions where stripe_subscription_id = 'sub_te_terms'
$q$);

reset role;
select pg_temp.as_service();
select set_config('te.write_30a', coalesce(pg_temp.write_terms('sub_te_terms_usd', pg_temp.u(12), 999, 'usd', 'month', false), ''), true);
select pg_temp.chk('30a write_subscription_under_lock stores usd monthly terms', $q$
    select current_setting('te.write_30a') = 'written'
       and amount_minor = 999
       and currency = 'usd'
       and renewal_interval = 'month'
       and tax_inclusive is false
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_usd'
$q$);

select set_config('te.write_30b', coalesce(pg_temp.write_terms('sub_te_terms_gbp', pg_temp.u(13), 9900, 'gbp', 'year', true), ''), true);
select pg_temp.chk('30b write_subscription_under_lock stores gbp annual terms', $q$
    select current_setting('te.write_30b') = 'written'
       and amount_minor = 9900
       and currency = 'gbp'
       and renewal_interval = 'year'
       and tax_inclusive is true
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_gbp'
$q$);

select set_config('te.write_30c', coalesce(pg_temp.write_without_terms('sub_te_terms_usd', pg_temp.u(12)), ''), true);
select pg_temp.chk('30c 12-arg write_subscription_under_lock clears prior terms without coalesce', $q$
    select current_setting('te.write_30c') = 'written'
       and amount_minor is null
       and currency is null
       and renewal_interval is null
       and tax_inclusive is null
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_usd'
$q$);

select set_config('te.write_31a_first', coalesce(pg_temp.write_terms('sub_te_terms_order', pg_temp.u(15), 999, 'usd', 'month', false, now() + interval '1 hour'), ''), true);
select set_config('te.write_31a_again', coalesce(pg_temp.write_terms('sub_te_terms_order', pg_temp.u(15), 999, 'usd', 'month', false, now() + interval '1 hour'), ''), true);
select pg_temp.chk('31a the same terms write applied twice leaves one row with identical terms', $q$
    select current_setting('te.write_31a_first') = 'written'
       and current_setting('te.write_31a_again') = 'written'
       and count(*) = 1
       and bool_and(amount_minor = 999 and currency = 'usd' and renewal_interval = 'month' and tax_inclusive is false
                    and last_event_created_at = now() + interval '1 hour')
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_order'
$q$);

select set_config('te.write_31b', coalesce(pg_temp.write_terms('sub_te_terms_order', pg_temp.u(15), 9900, 'gbp', 'year', true, now() + interval '2 hours'), ''), true);
select pg_temp.chk('31b a newer-stamped write replaces the terms', $q$
    select current_setting('te.write_31b') = 'written'
       and amount_minor = 9900 and currency = 'gbp' and renewal_interval = 'year' and tax_inclusive is true
       and last_event_created_at = now() + interval '2 hours'
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_order'
$q$);

select set_config('te.write_31c', coalesce(pg_temp.write_terms('sub_te_terms_order', pg_temp.u(15), 999, 'usd', 'month', false, now() + interval '1 hour'), ''), true);
select pg_temp.chk('31c an older-stamped write after a newer one is refused and the newer terms are kept', $q$
    select current_setting('te.write_31c') = 'written'
       and amount_minor = 9900 and currency = 'gbp' and renewal_interval = 'year' and tax_inclusive is true
       and last_event_created_at = now() + interval '2 hours'
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_order'
$q$);

select pg_temp.chk('32a pre-migration writer row retains its status and price with unknown terms', $q$
    select current_setting('te.write_32a') = 'written'
       and status = 'active' and price_id = 'price_te_terms'
       and amount_minor is null and currency is null and renewal_interval is null and tax_inclusive is null
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_pre_writer'
$q$);

select set_config('te.write_32b', coalesce(pg_temp.write_terms('sub_te_terms_gbp', pg_temp.u(13), null, null, null, null), ''), true);
select pg_temp.chk('32b explicit null terms clear prior terms through the writer', $q$
    select current_setting('te.write_32b') = 'written'
       and amount_minor is null and currency is null and renewal_interval is null and tax_inclusive is null
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms_gbp'
$q$);

select pg_temp.refused('32c writer refuses unsupported currency jpy', $q$
    select pg_temp.write_terms('sub_te_terms', pg_temp.u(11), 1200, 'jpy', 'month', false)
$q$, '23514');

select pg_temp.refused('32c writer refuses partial terms', $q$
    select pg_temp.write_terms('sub_te_terms', pg_temp.u(11), 1200, null, null, null)
$q$, '23514');

select pg_temp.chk('32c refused writes leave stored terms unchanged', $q$
    select amount_minor = 1200 and currency = 'usd' and renewal_interval = 'month' and tax_inclusive is false
    from public.subscriptions
    where stripe_subscription_id = 'sub_te_terms'
$q$);

reset role;
set local "request.jwt.claims" = '';

set local client_min_messages = warning;
\ir ../../supabase/migrations/20261228120200_entitlements_trial_end_recorded_trials.sql
\ir ../../supabase/migrations/20270104120000_entitlements_quote.sql
\ir ../../supabase/migrations/20270105120000_entitlement_quote_reasons.sql
reset client_min_messages;

select pg_temp.as_service();
select set_config('te.write_40a', coalesce(pg_temp.write_terms('sub_te_quote_usd', pg_temp.u(16), 1234, 'usd', 'month', false), ''), true);
select set_config('te.write_40b', coalesce(pg_temp.write_terms('sub_te_quote_gbp', pg_temp.u(17), 9876, 'gbp', 'year', true), ''), true);

reset role;
select pg_temp.as_user(16);
select pg_temp.chk('40a authenticated get_entitlements returns usd monthly exclusive quote written via lock', $q$
    select current_setting('te.write_40a') = 'written'
       and public.get_entitlements() -> 'quote' = '{"known":true,"amount_minor":1234,"currency":"usd","interval":"month","tax_inclusive":false}'::jsonb
$q$);

reset role;
select pg_temp.as_user(17);
select pg_temp.chk('40b authenticated get_entitlements returns gbp annual inclusive quote written via lock', $q$
    select current_setting('te.write_40b') = 'written'
       and public.get_entitlements() -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
$q$);

reset role;
select pg_temp.as_service();
select pg_temp.chk('40c service_role get_entitlements returns the identical quote for reminder reads', $q$
    select public.get_entitlements(pg_temp.u(17)) -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
$q$);

select set_config('te.write_40d_clear', coalesce(pg_temp.write_terms('sub_te_quote_usd', pg_temp.u(16), null, null, null, null, now() + interval '1 second'), ''), true);

reset role;
set local "request.jwt.claims" = '';

insert into public.subscriptions (
    stripe_subscription_id, user_id, mode, tier, status, current_period_end,
    amount_minor, currency, renewal_interval, tax_inclusive
) values (
    'sub_te_quote_tie_live', pg_temp.u(19), 'live', 'academy', 'active', now() + interval '30 days',
    4900, 'usd', 'month', false
);

insert into public.studios (id, owner_id, name) values
    (pg_temp.u(21), pg_temp.u(19), 'Trial Entitlements Quote Academy');

insert into public.studio_members (studio_id, user_id) values
    (pg_temp.u(21), pg_temp.u(18));

select pg_temp.as_service();
select set_config('te.quote_40d_owner_before', coalesce((public.get_entitlements(pg_temp.u(19)) -> 'quote')::text, ''), true);

reset role;
select pg_temp.as_user(18);
select set_config('te.quote_40d_seat', coalesce((public.get_entitlements() -> 'quote')::text, ''), true);
select set_config('te.source_40d_seat', coalesce(public.get_entitlements() ->> 'source', ''), true);

reset role;
set local "request.jwt.claims" = '';

insert into public.subscriptions (
    stripe_subscription_id, user_id, mode, tier, status, current_period_end,
    amount_minor, currency, renewal_interval, tax_inclusive
) values (
    'sub_te_quote_tie_test', pg_temp.u(19), 'test', 'academy', 'active', now() + interval '30 days',
    3900, 'gbp', 'month', true
);

select pg_temp.as_service();
select pg_temp.chk('40d quote fails closed to known:false with reason for free, null terms, academy seat, and live/test tie', $q$
    select current_setting('te.write_40d_clear') = 'written'
       and current_setting('te.quote_40d_owner_before')::jsonb = '{"known":true,"amount_minor":4900,"currency":"usd","interval":"month","tax_inclusive":false}'::jsonb
       and public.get_entitlements(pg_temp.u(1)) -> 'quote' = '{"known":false,"reason":"no_subscription"}'::jsonb
       and public.get_entitlements(pg_temp.u(16)) -> 'quote' = '{"known":false,"reason":"missing_terms"}'::jsonb
       and current_setting('te.source_40d_seat') = 'studio_member'
       and current_setting('te.quote_40d_seat')::jsonb = '{"known":false,"reason":"no_subscription"}'::jsonb
       and public.get_entitlements(pg_temp.u(19)) ->> 'source' = 'subscription'
       and public.get_entitlements(pg_temp.u(19)) -> 'quote' = '{"known":false,"reason":"conflicting"}'::jsonb
$q$);

select set_config('te.write_40d_restore', coalesce(pg_temp.write_terms('sub_te_quote_usd', pg_temp.u(16), 1234, 'usd', 'month', false, now() + interval '2 seconds'), ''), true);

reset role;
select pg_temp.as_user(16);
select pg_temp.refused('40e authenticated cannot execute entitlement_quote', $q$
    select public.entitlement_quote('{}'::jsonb)
$q$, '42501');

reset role;
select pg_temp.as_anon();
select pg_temp.refused('40f anon cannot execute entitlement_quote', $q$
    select public.entitlement_quote('{}'::jsonb)
$q$, '42501');

reset role;
set local "request.jwt.claims" = '';
select pg_temp.chk('40g entitlement_quote metadata, grants, and restored quote', $q$
    select p.prosecdef
       and p.provolatile = 's'
       and p.proconfig @> array['search_path=""']
       and has_function_privilege('service_role', 'public.entitlement_quote(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.entitlement_quote(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.entitlement_quote(jsonb)'::regprocedure, 'execute')
       and not has_function_privilege('authenticated', 'public.entitlement_quote(jsonb)'::regprocedure, 'execute')
       and has_function_privilege('authenticated', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and has_function_privilege('service_role', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('public', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and not has_function_privilege('anon', 'public.get_entitlements(uuid)'::regprocedure, 'execute')
       and current_setting('te.write_40d_restore') = 'written'
       and public.get_entitlements(pg_temp.u(16)) -> 'quote' = '{"known":true,"amount_minor":1234,"currency":"usd","interval":"month","tax_inclusive":false}'::jsonb
    from pg_proc p
    where p.oid = 'public.entitlement_quote(jsonb)'::regprocedure
$q$);

select pg_temp.as_service();
select set_config('te.write_41a_first', coalesce(pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 1234, 'usd', 'month', false, now() + interval '1 hour', 'live'), ''), true);
select set_config('te.write_41a_again', coalesce(pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 1234, 'usd', 'month', false, now() + interval '1 hour', 'live'), ''), true);
select pg_temp.chk('41a repeated terms write leaves one row and an unchanged quote', $q$
    select current_setting('te.write_41a_first') = 'written'
       and current_setting('te.write_41a_again') = 'written'
       and (select count(*) = 1 from public.subscriptions where user_id = pg_temp.u(22))
       and public.get_entitlements(pg_temp.u(22)) -> 'quote' = '{"known":true,"amount_minor":1234,"currency":"usd","interval":"month","tax_inclusive":false}'::jsonb
$q$);

select set_config('te.write_41b', coalesce(pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 9876, 'gbp', 'year', true, now() + interval '2 hours', 'live'), ''), true);
select pg_temp.chk('41b newer switch write updates the quote to annual terms', $q$
    select current_setting('te.write_41b') = 'written'
       and (select count(*) = 1 from public.subscriptions where user_id = pg_temp.u(22))
       and public.get_entitlements(pg_temp.u(22)) -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
$q$);

select set_config('te.write_41c', coalesce(pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 1234, 'usd', 'month', false, now() + interval '1 hour', 'live'), ''), true);
select pg_temp.chk('41c older-stamped monthly write keeps the annual quote', $q$
    select current_setting('te.write_41c') = 'written'
       and public.get_entitlements(pg_temp.u(22)) -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
$q$);

select set_config('te.write_41d_other', coalesce(pg_temp.write_terms('sub_te_quote_other_test', pg_temp.u(23), 5555, 'eur', 'month', true, now() + interval '3 hours', 'test'), ''), true);

reset role;
select pg_temp.as_user(22);
select set_config('te.quote_41d_auth', coalesce((public.get_entitlements() -> 'quote')::text, ''), true);

reset role;
select pg_temp.as_service();
select pg_temp.chk('41d different user test-mode row never appears in this account quote', $q$
    select current_setting('te.write_41d_other') = 'written'
       and current_setting('te.quote_41d_auth')::jsonb = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
       and public.get_entitlements(pg_temp.u(22)) -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
       and public.get_entitlements(pg_temp.u(23)) -> 'quote' = '{"known":true,"amount_minor":5555,"currency":"eur","interval":"month","tax_inclusive":true}'::jsonb
$q$);

reset role;
set local "request.jwt.claims" = '';

insert into public.subscriptions (
    stripe_subscription_id, user_id, mode, tier, status, current_period_end, cancel_at_period_end,
    amount_minor, currency, renewal_interval, tax_inclusive
) values
    ('sub_te_quote_cancelling', pg_temp.u(24), 'live', 'teacher', 'active', now() + interval '30 days', true, 1234, 'usd', 'month', false),
    ('sub_te_quote_conflict_live', pg_temp.u(26), 'live', 'teacher', 'active', now() + interval '30 days', false, 1234, 'usd', 'month', false),
    ('sub_te_quote_conflict_test', pg_temp.u(26), 'test', 'teacher', 'active', now() + interval '14 days', false, 9876, 'gbp', 'year', true);

insert into public.subscriptions (
    stripe_subscription_id, user_id, mode, tier, status, current_period_end, past_due_since,
    amount_minor, currency, renewal_interval, tax_inclusive
) values (
    'sub_te_quote_past_due', pg_temp.u(27), 'live', 'academy', 'past_due', now() - interval '1 day', now() - interval '1 day',
    4900, 'usd', 'month', false
);

insert into public.access_grants (
    email, tier, duration_days, granted_by, token_hash, token_expires_at,
    accepted_at, user_id, starts_at, ends_at
) values (
    'te-quote-grant-only@trial-entitlements.test', 'teacher', 30, 'proof', '71a1e000' || repeat('a', 56), now() + interval '30 days',
    now() - interval '1 day', pg_temp.u(25), now() - interval '1 day', now() + interval '29 days'
);

select pg_temp.as_service();
select pg_temp.chk('42a legacy row without terms gives missing_terms', $q$
    with ent as (select public.get_entitlements(pg_temp.u(3)) as e)
    select e ->> 'source' = 'subscription'
       and e -> 'quote' = '{"known":false,"reason":"missing_terms"}'::jsonb
    from ent
$q$);

select pg_temp.chk('42b live and test rows both entitling give conflicting', $q$
    with ent as (select public.get_entitlements(pg_temp.u(26)) as e)
    select e ->> 'source' = 'subscription'
       and e -> 'quote' = '{"known":false,"reason":"conflicting"}'::jsonb
    from ent
$q$);

select pg_temp.chk('42c cancelling subscription gives not_renewing', $q$
    with ent as (select public.get_entitlements(pg_temp.u(24)) as e)
    select e ->> 'source' = 'subscription'
       and (e ->> 'cancel_at_period_end')::boolean is true
       and e -> 'quote' = '{"known":false,"reason":"not_renewing"}'::jsonb
    from ent
$q$);

select pg_temp.chk('42d grant-only account gives no_subscription with trial_recorded false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(25)) as e)
    select e ->> 'source' = 'grant'
       and e -> 'quote' = '{"known":false,"reason":"no_subscription"}'::jsonb
       and e -> 'trial_recorded' = 'false'::jsonb
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

select pg_temp.chk('42e grant-deferred trialing row without terms gives missing_terms with trial_recorded false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(9)) as e)
    select e ->> 'source' = 'subscription'
       and e ->> 'status' = 'trialing'
       and e -> 'quote' = '{"known":false,"reason":"missing_terms"}'::jsonb
       and e -> 'trial_recorded' = 'false'::jsonb
       and e ? 'trial_end'
       and jsonb_typeof(e -> 'trial_end') = 'null'
    from ent
$q$);

select pg_temp.chk('42f academy seat gives no_subscription', $q$
    with ent as (select public.get_entitlements(pg_temp.u(7)) as e)
    select e ->> 'source' = 'studio_member'
       and e ->> 'tier' = 'academy'
       and e -> 'quote' = '{"known":false,"reason":"no_subscription"}'::jsonb
    from ent
$q$);

select pg_temp.refused('42g unsupported currency jpy is refused', $q$
    select pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 1200, 'jpy', 'month', false, now() + interval '4 hours', 'live')
$q$, '23514');

select pg_temp.refused('42h partial terms are refused', $q$
    select pg_temp.write_terms('sub_te_quote_switch', pg_temp.u(22), 1200, 'usd', null, null, now() + interval '4 hours', 'live')
$q$, '23514');

select pg_temp.chk('42h refused writes leave annual quote unchanged', $q$
    select public.get_entitlements(pg_temp.u(22)) -> 'quote' = '{"known":true,"amount_minor":9876,"currency":"gbp","interval":"year","tax_inclusive":true}'::jsonb
$q$);

select pg_temp.chk('42i past_due subscription inside grace gives past_due', $q$
    with ent as (select public.get_entitlements(pg_temp.u(27)) as e)
    select e ->> 'source' = 'subscription'
       and e ->> 'status' = 'past_due'
       and e -> 'quote' = '{"known":false,"reason":"past_due"}'::jsonb
    from ent
$q$);

reset role;
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
