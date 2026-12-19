-- Behaviour proof for 20261219120000_trial_mail_outbox.sql: the two trial
-- kinds, and schedule_billing_mail writing a mail down for a later send time.
--
--   1. the outbox takes trial_started and trial_ending_reminder, still refuses
--      an unknown kind, and holds exactly one kind check;
--   2. a scheduled row waits as pending with its future send time;
--   3. claim_billing_mail passes over it until it is due, then claims it once;
--   4. the cron tick sees nothing due and leaves the row alone, then pokes the
--      worker once the row is due;
--   5. a send time in the past, or none, means now;
--   6. a replay answers the same row and moves nothing; a scheduled mail needs
--      a dedupe key;
--   7. the client roles cannot call it.
--
-- One transaction ending in ROLLBACK. Run it against the LOCAL stack (CI does:
-- scripts/ci/sql-proof.sh):
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/trial_mail_outbox.sql
--
-- Every row of the result table should read `t`; the last line is
-- `failures | total`.
\set ON_ERROR_STOP on
\o /dev/null
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create temp table t_ids (label text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role;
create temp table t_queue_mark (label text primary key, max_id bigint);
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
execute p_sql;
insert into t_results values (p_name, false, 'no error raised');
exception when others then
get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;
create function pg_temp.as_role(p_role text) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('role', p_role)::text, true);
perform set_config('role', p_role, true);
end $f$;
create function pg_temp.mark(p_label text) returns void language sql as $f$
insert into t_queue_mark values (p_label, (select coalesce(max(id), 0) from net.http_request_queue))
$f$;
create function pg_temp.queued_since(p_label text) returns bigint language sql as $f$
select count(*) from net.http_request_queue where id > (select max_id from t_queue_mark where label = p_label)
$f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

-- Nothing else in this database is due while the proofs below run.
update public.billing_mail_outbox set next_attempt_at = now() + interval '1 day' where status = 'pending';

do $$
declare v_name text;
begin
    foreach v_name in array array['billing_outbox_url', 'billing_outbox_secret'] loop
        perform vault.update_secret(s.id, case v_name when 'billing_outbox_url' then 'http://127.0.0.1:9/billing-outbox/' else 'trial-proof' end)
        from vault.secrets s where s.name = v_name;
        if not found then
            perform vault.create_secret(case v_name when 'billing_outbox_url' then 'http://127.0.0.1:9/billing-outbox/' else 'trial-proof' end, v_name, 'trial mail proof');
        end if;
    end loop;
end $$;

-- ===========================================================================
-- 1. Kinds
-- ===========================================================================
select pg_temp.as_role('service_role');
select pg_temp.chk('01 enqueue_billing_mail takes trial_started',
$q$select public.enqueue_billing_mail ('trial_started', 'sub_trial_proof_1', 'test', '{"userId": "x"}') is not null$q$);
select pg_temp.chk('02 enqueue_billing_mail takes trial_ending_reminder',
$q$select public.enqueue_billing_mail ('trial_ending_reminder', 'sub_trial_proof_2', 'test', '{"userId": "x"}') is not null$q$);
select pg_temp.refused('03 an unknown kind is refused',
$q$select public.enqueue_billing_mail ('trial_whatever', 'sub_trial_proof_3', 'test', '{}')$q$, '23514');
reset role;
select pg_temp.chk('04 the outbox holds exactly one kind check',
$q$select count(*) = 1 from pg_constraint
   where conrelid = 'public.billing_mail_outbox'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%kind = ANY%'$q$);

-- ===========================================================================
-- 2. A future send time
-- ===========================================================================
select pg_temp.as_role('service_role');
insert into t_ids
select 'future', public.schedule_billing_mail ('trial_ending_reminder', 'sub_trial_future', 'test', '{"userId": "x"}', now() + interval '3 days');
select pg_temp.chk('10 a scheduled row waits as pending with its send time',
$q$select next_attempt_at = now() + interval '3 days' and status = 'pending' and attempts = 0
   from public.billing_mail_outbox where id = (select id from t_ids where label = 'future')$q$);

-- ===========================================================================
-- 3 and 4. Not claimed, and no poke, before it is due
-- ===========================================================================
select pg_temp.chk('20 the claim passes over a row that is not due',
$q$select not exists (select 1 from public.claim_billing_mail (10, interval '1 minute') c
                      where c.id = (select id from t_ids where label = 'future'))$q$);
select pg_temp.chk('21 ... and leaves its attempts at 0',
$q$select attempts = 0 and claim_token is null
   from public.billing_mail_outbox where id = (select id from t_ids where label = 'future')$q$);

-- The kinds rows enqueued in section 1 are due now; park them too, so the
-- only pending row the tick can see is the future one.
update public.billing_mail_outbox set next_attempt_at = now() + interval '1 day'
where dedupe_key in ('sub_trial_proof_1', 'sub_trial_proof_2');

reset role;
select pg_temp.mark('before_idle_tick');
select pg_temp.as_role('service_role');
select public.billing_mail_outbox_tick ();
reset role;
select pg_temp.chk('30 with only a future row pending, the tick pokes no worker',
$q$select pg_temp.queued_since('before_idle_tick') = 0$q$);
select pg_temp.chk('31 ... and keeps the future row',
$q$select exists (select 1 from public.billing_mail_outbox
                  where id = (select id from t_ids where label = 'future') and status = 'pending')$q$);

update public.billing_mail_outbox set next_attempt_at = now() - interval '1 second'
where id = (select id from t_ids where label = 'future');

select pg_temp.mark('before_due_tick');
select pg_temp.as_role('service_role');
select public.billing_mail_outbox_tick ();
reset role;
select pg_temp.chk('32 once the row is due, one tick pokes the worker once',
$q$select pg_temp.queued_since('before_due_tick') = 1$q$);

select pg_temp.as_role('service_role');
select pg_temp.chk('22 once it is due, the claim takes it',
$q$select count(*) = 1 from public.claim_billing_mail (10, interval '1 minute') c
   where c.id = (select id from t_ids where label = 'future')$q$);
select pg_temp.chk('23 ... exactly once',
$q$select not exists (select 1 from public.claim_billing_mail (10, interval '1 minute') c
                      where c.id = (select id from t_ids where label = 'future'))
   and (select attempts = 1 from public.billing_mail_outbox where id = (select id from t_ids where label = 'future'))$q$);

-- ===========================================================================
-- 5. Clamp
-- ===========================================================================
insert into t_ids
select 'past', public.schedule_billing_mail ('trial_started', 'sub_trial_past', 'test', '{}', now() - interval '1 day');
insert into t_ids
select 'unset', public.schedule_billing_mail ('trial_started', 'sub_trial_null', 'test', '{}', null);
select pg_temp.chk('40 a send time in the past means now',
$q$select next_attempt_at = now() from public.billing_mail_outbox where id = (select id from t_ids where label = 'past')$q$);
select pg_temp.chk('41 no send time means now',
$q$select next_attempt_at = now() from public.billing_mail_outbox where id = (select id from t_ids where label = 'unset')$q$);

-- ===========================================================================
-- 6. Dedupe
-- ===========================================================================
insert into t_ids
select 'dedupe', public.schedule_billing_mail ('trial_ending_reminder', 'sub_trial_dedupe', 'test', '{"n": 1}', now() + interval '5 days');
select pg_temp.chk('50 a replay with another send time answers the same row',
$q$select public.schedule_billing_mail ('trial_ending_reminder', 'sub_trial_dedupe', 'test', '{"n": 2}', now() + interval '1 day')
        = (select id from t_ids where label = 'dedupe')$q$);
select pg_temp.chk('51 ... which is still the one row, with its first send time and payload',
$q$select count(*) = 1 and bool_and(next_attempt_at = now() + interval '5 days' and payload = '{"n": 1}')
   from public.billing_mail_outbox where kind = 'trial_ending_reminder' and dedupe_key = 'sub_trial_dedupe'$q$);
insert into t_ids
select 'other_kind', public.schedule_billing_mail ('trial_started', 'sub_trial_dedupe', 'test', '{}', now());
select pg_temp.chk('52 the same key under the other trial kind is a separate row',
$q$select (select id from t_ids where label = 'other_kind') <> (select id from t_ids where label = 'dedupe')
   and (select count(*) = 2 from public.billing_mail_outbox where dedupe_key = 'sub_trial_dedupe')$q$);
select pg_temp.refused('53 a scheduled mail without a dedupe key is refused',
$q$select public.schedule_billing_mail ('trial_started', null, 'test', '{}', now())$q$, '22023');
reset role;

-- ===========================================================================
-- 7. Grants
-- ===========================================================================
select pg_temp.as_role('anon');
select pg_temp.refused('60 anon cannot schedule a mail',
$q$select public.schedule_billing_mail ('trial_started', 'sub_trial_anon', 'test', '{}', now())$q$, '42501');
reset role;
select pg_temp.as_role('authenticated');
select pg_temp.refused('61 authenticated cannot schedule a mail',
$q$select public.schedule_billing_mail ('trial_started', 'sub_trial_auth', 'test', '{}', now())$q$, '42501');
reset role;

-- ---------------------------------------------------------------------------
-- Report: every check, then `failures | total`
-- ---------------------------------------------------------------------------
\o
select name, ok, detail from t_results order by name;

select count(*) filter (where not ok) as failures, count(*) as total from t_results;

rollback;
