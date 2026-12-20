-- Free-access ending reminders (#792): accept and the backfill schedule an
-- access_ending_reminder 14 and 3 days before ends_at, skipping a send time
-- already past or before a deferred grant starts. LOCAL STACK only; run from the repository root:
--
--     bash scripts/ci/sql-proof.sh "postgresql://postgres:postgres@127.0.0.1:54422/postgres" \
--         tests/sql/access_grant_reminders.sql

\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('ac792000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.reminders(p_grant uuid) returns setof public.billing_mail_outbox language sql as $f$
    select * from public.billing_mail_outbox
    where kind = 'access_ending_reminder' and payload ->> 'grantId' = p_grant::text
    order by next_attempt_at
$f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

insert into auth.users (id, email)
select pg_temp.u(n), 'reminders-' || n || '@grants.test' from generate_series(1, 11) n;

insert into public.access_grants (id, tier, duration_days, granted_by, token_hash, token_expires_at)
values (pg_temp.u(11), 'teacher', 180, 'Max', repeat('1', 64), now() + interval '1 day'),
       (pg_temp.u(12), 'teacher', 10, 'Max', repeat('2', 64), now() + interval '1 day'),
       (pg_temp.u(13), 'teacher', 90, 'Max', repeat('3', 64), now() + interval '1 day'),
       (pg_temp.u(14), 'teacher', 10, 'Max', repeat('a', 64), now() + interval '1 day'),
       (pg_temp.u(15), 'teacher', 20, 'Max', repeat('b', 64), now() + interval '1 day');

set local role service_role;
select public.accept_access_grant(repeat('1', 64), pg_temp.u(1)) is not null as accepted_180;
select public.accept_access_grant(repeat('2', 64), pg_temp.u(2)) is not null as accepted_10;
reset role;

select pg_temp.chk('01 a 180-day grant gets reminders at end minus 14 and minus 3 days', $q$
    select count(*) = 2
       and array_agg(r.dedupe_key order by r.next_attempt_at) = array[g.id || ':14', g.id || ':3']
       and array_agg(r.next_attempt_at order by r.next_attempt_at)
           = array[g.ends_at - interval '14 days', g.ends_at - interval '3 days']
       and array_agg((r.payload -> 'daysBefore') order by r.next_attempt_at) = array['14'::jsonb, '3'::jsonb]
       and bool_and(r.status = 'pending' and r.mode = 'test')
       and g.ends_at = g.accepted_at + interval '180 days'
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(11)
    group by g.id, g.ends_at, g.accepted_at
$q$);

select pg_temp.chk('02 a 10-day grant gets only the 3-day reminder', $q$
    select count(*) = 1
       and bool_and(r.dedupe_key = g.id || ':3' and r.next_attempt_at = g.ends_at - interval '3 days')
       and not exists (select from public.billing_mail_outbox o where o.dedupe_key = g.id || ':14')
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(12)
    group by g.id, g.ends_at
$q$);

-- A paid subscription defers the start: these grants run from day 8.
insert into public.subscriptions
    (stripe_subscription_id, user_id, mode, tier, status, price_id, current_period_end)
values ('sub_792_deferred_10', pg_temp.u(10), 'live', 'personal', 'active', 'price_monthly', now() + interval '8 days'),
       ('sub_792_deferred_20', pg_temp.u(11), 'live', 'personal', 'active', 'price_monthly', now() + interval '8 days');
set local role service_role;
select public.accept_access_grant(repeat('a', 64), pg_temp.u(10)) is not null as accepted_10_deferred;
select public.accept_access_grant(repeat('b', 64), pg_temp.u(11)) is not null as accepted_20_deferred;
reset role;

select pg_temp.chk('02b a deferred 10-day grant gets only the 3-day reminder', $q$
    select count(*) = 1
       and bool_and(r.dedupe_key = g.id || ':3' and r.next_attempt_at = g.ends_at - interval '3 days')
       and g.starts_at > now() + interval '7 days'
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(14)
    group by g.id, g.ends_at, g.starts_at
$q$);

select pg_temp.chk('02c a deferred 20-day grant still gets both reminders', $q$
    select array_agg(r.dedupe_key order by r.next_attempt_at) = array[g.id || ':14', g.id || ':3']
       and g.starts_at > now() + interval '7 days'
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(15)
    group by g.id, g.starts_at
$q$);

create temp table before_reaccept as select id, next_attempt_at from pg_temp.reminders(pg_temp.u(11));
set local role service_role;
select public.accept_access_grant(repeat('1', 64), pg_temp.u(1)) is not null as reaccepted;
reset role;

select pg_temp.chk('03 accepting again keeps the two rows and their send times', $q$
    select (select array_agg((id, next_attempt_at) order by id) from pg_temp.reminders(pg_temp.u(11)))
         = (select array_agg((id, next_attempt_at) order by id) from before_reaccept)
       and (select count(*) = 2 from before_reaccept)
$q$);

insert into public.access_grants (id, tier, duration_days, granted_by, token_hash, token_expires_at,
                                  user_id, accepted_at, starts_at, ends_at, revoked_at, ended_processed_at)
values
    (pg_temp.u(21), 'teacher', 90, 'Max', repeat('4', 64), now(), pg_temp.u(4),
     now() - interval '10 days', now() - interval '10 days', now() + interval '80 days', null, null),
    (pg_temp.u(22), 'teacher', 30, 'Max', repeat('5', 64), now(), pg_temp.u(5),
     now() - interval '25 days', now() - interval '25 days', now() + interval '5 days', null, null),
    (pg_temp.u(23), 'teacher', 90, 'Max', repeat('6', 64), now(), pg_temp.u(6),
     now() - interval '10 days', now() - interval '10 days', now() + interval '80 days', now(), null),
    (pg_temp.u(24), 'teacher', 90, 'Max', repeat('7', 64), now(), pg_temp.u(7),
     now() - interval '10 days', now() - interval '10 days', now() + interval '80 days', null, now()),
    (pg_temp.u(25), 'teacher', 90, 'Max', repeat('8', 64), now() + interval '1 day', null,
     null, null, null, null, null),
    (pg_temp.u(26), 'teacher', 30, 'Max', repeat('9', 64), now(), pg_temp.u(9),
     now() - interval '31 days', now() - interval '31 days', now() - interval '1 day', null, null);

\ir ../../supabase/migrations/20261227120000_access_grant_reminders.sql

select pg_temp.chk('04a backfill gives a live 90-day grant both reminders', $q$
    select array_agg(r.dedupe_key order by r.next_attempt_at) = array[g.id || ':14', g.id || ':3']
       and array_agg(r.next_attempt_at order by r.next_attempt_at)
           = array[g.ends_at - interval '14 days', g.ends_at - interval '3 days']
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(21)
    group by g.id, g.ends_at
$q$);
select pg_temp.chk('04b backfill gives a grant ending in 5 days only the 3-day reminder', $q$
    select array_agg(r.dedupe_key) = array[g.id || ':3']
    from public.access_grants g cross join pg_temp.reminders(g.id) r
    where g.id = pg_temp.u(22)
    group by g.id
$q$);
select pg_temp.chk('04c backfill skips revoked, processed, unaccepted and ended grants', $q$
    select count(*) = 0 from public.billing_mail_outbox
    where kind = 'access_ending_reminder'
      and payload ->> 'grantId' in (select unnest(array[pg_temp.u(23), pg_temp.u(24), pg_temp.u(25), pg_temp.u(26)])::text)
$q$);

-- The seed's accepted grants have reminders of their own once CI replays
-- the migrations, so count only this proof's grants.
create function pg_temp.own_reminders() returns setof public.billing_mail_outbox language sql as $f$
    select * from public.billing_mail_outbox
    where kind = 'access_ending_reminder' and payload ->> 'grantId' like 'ac792000-%'
$f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

create temp table after_backfill as select id, next_attempt_at from pg_temp.own_reminders();
\ir ../../supabase/migrations/20261227120000_access_grant_reminders.sql
select pg_temp.chk('04d a second backfill adds and moves nothing', $q$
    select (select count(*) = 9 from after_backfill)
       and (select array_agg((id, next_attempt_at) order by id) from pg_temp.own_reminders())
         = (select array_agg((id, next_attempt_at) order by id) from after_backfill)
$q$);

-- A recovery replays every migration in order over an outbox that already
-- holds reminders: the older kind checks must not refuse rows of a newer kind.
set local client_min_messages = warning;
\ir ../../supabase/migrations/20261219120000_trial_mail_outbox.sql
\ir ../../supabase/migrations/20261223120000_access_grant_admin.sql
\ir ../../supabase/migrations/20261227120000_access_grant_reminders.sql
reset client_min_messages;
select pg_temp.chk('04e replaying the older kind checks over existing reminders keeps them', $q$
    select (select array_agg((id, next_attempt_at) order by id) from pg_temp.own_reminders())
         = (select array_agg((id, next_attempt_at) order by id) from after_backfill)
$q$);
create function pg_temp.refuses_kind(p_kind text) returns boolean language plpgsql as $f$
begin
    insert into public.billing_mail_outbox (kind, dedupe_key, mode, payload) values (p_kind, 'x', 'test', '{}');
    return false;
exception when check_violation then
    return true;
end $f$;
select pg_temp.chk('04f after the replay the outbox still refuses an unknown kind',
    $q$select pg_temp.refuses_kind('no_such_kind')$q$);

insert into public.deployment_config (id, entitling_billing_modes, updated_by)
values (true, array['live'], 'proof')
on conflict (id) do update set entitling_billing_modes = excluded.entitling_billing_modes;
set local role service_role;
select public.accept_access_grant(repeat('3', 64), pg_temp.u(3)) is not null as accepted_live;
reset role;
select pg_temp.chk('05 a production deployment schedules live-mode reminders', $q$
    select count(*) = 2 and bool_and(mode = 'live') from pg_temp.reminders(pg_temp.u(13))
$q$);

select pg_temp.chk('06a only service_role may schedule reminders', $q$
    select has_function_privilege('service_role', 'public.schedule_access_grant_reminders(uuid)', 'execute')
       and not has_function_privilege('anon', 'public.schedule_access_grant_reminders(uuid)', 'execute')
       and not has_function_privilege('authenticated', 'public.schedule_access_grant_reminders(uuid)', 'execute')
$q$);
select pg_temp.chk('06b accept_access_grant keeps its grants', $q$
    select has_function_privilege('service_role', 'public.accept_access_grant(text, uuid)', 'execute')
       and not has_function_privilege('anon', 'public.accept_access_grant(text, uuid)', 'execute')
       and not has_function_privilege('authenticated', 'public.accept_access_grant(text, uuid)', 'execute')
$q$);
select pg_temp.chk('06c the outbox holds one kind check and it takes access_ending_reminder', $q$
    select count(*) = 1 and bool_and(pg_get_constraintdef(oid) like '%access_ending_reminder%')
    from pg_constraint
    where conrelid = 'public.billing_mail_outbox'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%kind = ANY%'
$q$);

select name, ok, detail from t_results order by name;

select count(*) filter (where not ok) as failures, count(*) as total from t_results;

rollback;
