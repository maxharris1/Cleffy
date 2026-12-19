\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
create temp table t_codes (name text, code text);
grant all on t_results, t_codes to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('ac737000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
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

create function pg_temp.refused_code(p_name text, p_sql text, p_code text) returns void language plpgsql as $f$
declare v_detail text; v_code text;
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'no error raised');
exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    v_code := case when v_detail like '{%' then v_detail::jsonb ->> 'code' end;
    insert into t_codes values (p_name, v_code);
    insert into t_results values (p_name, v_code is not distinct from p_code, coalesce(v_code, sqlstate || ' ' || sqlerrm));
end $f$;

create function pg_temp.h(p_token text) returns text language sql immutable as $f$
    select encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
$f$;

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
    (pg_temp.u(1), 'ana@access-grants.test'),
    (pg_temp.u(2), 'bo@access-grants.test'),
    (pg_temp.u(3), 'cy@access-grants.test'),
    (pg_temp.u(4), 'Dee@Access-Grants.Test'),
    (pg_temp.u(5), null),
    (pg_temp.u(6), 'eve@access-grants.test'),
    (pg_temp.u(7), 'fay@access-grants.test');

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, price_id, current_period_end)
values ('sub_ac738_live', pg_temp.u(6), 'live', 'personal', 'active', 'price_personal_monthly', now() + interval '40 days'),
       ('sub_ac738_canceled', pg_temp.u(7), 'live', 'teacher', 'canceled', 'price_teacher_annual', now() + interval '40 days');

select pg_temp.as_service();

create temp table issued as
select public.create_access_grant(
    upper(encode(sha256('invite-fixture'::bytea), 'hex')), 'teacher', 90, 'Max',
    '  Ana@Example.COM  ', 'Feedback teacher'
) as id;

select pg_temp.chk('01 service_role gets a pending grant id and the link expires in 30 days', $q$
    select email = 'ana@example.com' and tier = 'teacher' and duration_days = 90
       and granted_by = 'Max' and note = 'Feedback teacher'
       and token_expires_at = created_at + interval '30 days'
       and opened_at is null and accepted_at is null and user_id is null
       and starts_at is null and ends_at is null and revoked_at is null and ended_processed_at is null
    from public.access_grants join issued using (id)
$q$);

select pg_temp.chk('02 only the lowercase digest is stored', $q$
    select token_hash = encode(sha256('invite-fixture'::bytea), 'hex')
       and not exists (select from jsonb_each_text(to_jsonb(g)) where value = 'invite-fixture')
    from public.access_grants g join issued using (id)
$q$);

select pg_temp.chk('02a personal grants can be issued without an email', $q$
    select public.create_access_grant(repeat('e', 64), 'personal', 30, 'Max', '   ') is not null
$q$);
select pg_temp.chk('02b blank email and omitted note are null', $q$
    select email is null and note is null and tier = 'personal'
    from public.access_grants where token_hash = repeat('e', 64)
$q$);

select pg_temp.refused('03 duplicate digest', $q$
    select public.create_access_grant(encode(sha256('invite-fixture'::bytea), 'hex'), 'teacher', 90, 'Max')
$q$, '23505');
select pg_temp.refused('04 non-hex digest', $q$
    select public.create_access_grant(repeat('z', 64), 'teacher', 90, 'Max')
$q$, '23514');
select pg_temp.refused('05 zero duration', $q$
    select public.create_access_grant(repeat('a', 64), 'teacher', 0, 'Max')
$q$, '23514');
select pg_temp.refused('06 invalid tier', $q$
    select public.create_access_grant(repeat('b', 64), 'studio', 90, 'Max')
$q$, '23514');

select pg_temp.refused('06a incomplete acceptance', $q$
    update public.access_grants set accepted_at = now() where id = (select id from issued)
$q$, '23514');
select pg_temp.refused('06b nonpositive access period', $q$
    update public.access_grants set accepted_at = now(), user_id = pg_temp.u(1), starts_at = now(), ends_at = now()
    where id = (select id from issued)
$q$, '23514');

select pg_temp.as_anon();
select pg_temp.refused('07 anon cannot read grants', 'select * from public.access_grants', '42501');
select pg_temp.refused('08 anon cannot insert grants', 'insert into public.access_grants default values', '42501');
select pg_temp.refused('09 anon cannot call create_access_grant', $q$
    select public.create_access_grant(repeat('c', 64), 'personal', 30, 'Max')
$q$, '42501');

select pg_temp.as_user(1);
select pg_temp.refused('10 authenticated cannot read grants', 'select * from public.access_grants', '42501');
select pg_temp.refused('11 authenticated cannot insert grants', 'insert into public.access_grants default values', '42501');
select pg_temp.refused('12 authenticated cannot call create_access_grant', $q$
    select public.create_access_grant(repeat('d', 64), 'personal', 30, 'Max')
$q$, '42501');

reset role;
select pg_temp.chk('13 RLS is enabled with no policies', $q$
    select relrowsecurity and not exists (select from pg_policy where polrelid = c.oid)
    from pg_class c where oid = 'public.access_grants'::regclass
$q$);

select pg_temp.chk('14 clients have no table or column privileges', $q$
    select not bool_or(
        has_table_privilege(r, 'public.access_grants', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        or has_any_column_privilege(r, 'public.access_grants', 'SELECT, INSERT, UPDATE, REFERENCES')
    )
    from unnest(array['public', 'anon', 'authenticated']) r
$q$);

select pg_temp.chk('15 every grant function is service-only with an empty definer search path', $q$
    select count(*) > 0 and bool_and(
        p.prosecdef and coalesce('search_path=""' = any(p.proconfig), false)
        and has_function_privilege('service_role', p.oid, 'EXECUTE')
        and not has_function_privilege('public', p.oid, 'EXECUTE')
        and not has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
    )
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like '%access_grant%'
$q$);

reset role;
select pg_temp.as_service();

select public.create_access_grant(pg_temp.h('open'), 'teacher', 30, 'Max');
select public.create_access_grant(pg_temp.h('revoked'), 'teacher', 30, 'Max');
select public.create_access_grant(pg_temp.h('expired'), 'teacher', 30, 'Max');
select public.create_access_grant(pg_temp.h('bound'), 'teacher', 30, 'Max', 'dee@access-grants.test');
select public.create_access_grant(pg_temp.h('waits'), 'teacher', 90, 'Max');
select public.create_access_grant(pg_temp.h('no-wait'), 'personal', 60, 'Max');
update public.access_grants set revoked_at = now() where token_hash = pg_temp.h('revoked');
update public.access_grants set token_expires_at = now() - interval '1 second' where token_hash = pg_temp.h('expired');

select pg_temp.refused_code('16 unknown token is grant_not_found', $q$
    select public.accept_access_grant(pg_temp.h('nobody issued this'), pg_temp.u(2))
$q$, 'grant_not_found');
select pg_temp.refused_code('16a null token is grant_not_found', $q$
    select public.accept_access_grant(null, pg_temp.u(2))
$q$, 'grant_not_found');
select pg_temp.refused_code('17 revoked grant is grant_revoked', $q$
    select public.accept_access_grant(pg_temp.h('revoked'), pg_temp.u(2))
$q$, 'grant_revoked');
select pg_temp.refused_code('18 link past its 30-day expiry is grant_expired', $q$
    select public.accept_access_grant(pg_temp.h('expired'), pg_temp.u(2))
$q$, 'grant_expired');
select pg_temp.refused_code('19 grant bound to another email is grant_email_mismatch', $q$
    select public.accept_access_grant(pg_temp.h('bound'), pg_temp.u(2))
$q$, 'grant_email_mismatch');
select pg_temp.refused_code('19a grant bound to an email refuses a user without one', $q$
    select public.accept_access_grant(pg_temp.h('bound'), pg_temp.u(5))
$q$, 'grant_email_mismatch');
select pg_temp.refused_code('20 unknown user is user_not_found', $q$
    select public.accept_access_grant(pg_temp.h('open'), pg_temp.u(99))
$q$, 'user_not_found');

create temp table accepted as
select public.accept_access_grant(upper(pg_temp.h('open')), pg_temp.u(2)) as r;
grant all on accepted to service_role;

select pg_temp.chk('21 first accept of an open grant starts now for the grant duration', $q$
    select g.accepted_at = now() and g.user_id = pg_temp.u(2) and g.starts_at = now()
       and g.ends_at = g.starts_at + interval '30 days' and g.opened_at is null
       and a.r = jsonb_build_object('id', g.id, 'tier', 'teacher', 'starts_at', g.starts_at, 'ends_at', g.ends_at)
    from public.access_grants g, accepted a where g.token_hash = pg_temp.h('open')
$q$);

select pg_temp.refused_code('22 second accept by another user is grant_already_used', $q$
    select public.accept_access_grant(pg_temp.h('open'), pg_temp.u(3))
$q$, 'grant_already_used');

select pg_temp.chk('23 the five required refusals carry five distinct codes', $q$
    select count(distinct code) = 5 and count(*) = 5 from t_codes
    where name ~ '^(16|17|18|19|22) '
$q$);

select pg_temp.chk('24 refusals leave grants unaccepted and the first acceptance intact', $q$
    select bool_and(case token_hash
        when pg_temp.h('open') then user_id = pg_temp.u(2) and accepted_at = now()
        else (accepted_at, user_id, starts_at, ends_at) is null end)
    from public.access_grants
    where token_hash in (pg_temp.h('open'), pg_temp.h('revoked'), pg_temp.h('expired'), pg_temp.h('bound'))
$q$);

update public.access_grants set token_expires_at = now() - interval '1 day' where token_hash = pg_temp.h('open');
select pg_temp.chk('25 same-user retry returns the stored grant, even after the link expires', $q$
    select public.accept_access_grant(pg_temp.h('open'), pg_temp.u(2)) = (select r from accepted)
$q$);

select pg_temp.chk('26 email match ignores case', $q$
    select (public.accept_access_grant(pg_temp.h('bound'), pg_temp.u(4)) ->> 'tier') = 'teacher'
$q$);
select pg_temp.chk('26a the matching user holds the bound grant', $q$
    select user_id = pg_temp.u(4) from public.access_grants where token_hash = pg_temp.h('bound')
$q$);

select pg_temp.chk('27 a live own subscription delays the start to its period end', $q$
    select (r ->> 'starts_at')::timestamptz = now() + interval '40 days'
       and (r ->> 'ends_at')::timestamptz = now() + interval '40 days' + interval '90 days'
    from (select public.accept_access_grant(pg_temp.h('waits'), pg_temp.u(6)) as r) x
$q$);

select pg_temp.chk('28 a canceled subscription does not delay the start', $q$
    select (r ->> 'starts_at')::timestamptz = now()
       and (r ->> 'ends_at')::timestamptz = now() + interval '60 days'
    from (select public.accept_access_grant(pg_temp.h('no-wait'), pg_temp.u(7)) as r) x
$q$);

select pg_temp.chk('28a the accepted open grant stays live after link expiry', $q$
    select public.resolve_entitlements(pg_temp.u(2)) @> '{"tier":"teacher","source":"grant"}'::jsonb
$q$);

update public.access_grants set revoked_at = now() where token_hash = pg_temp.h('open');
select pg_temp.refused_code('29 revoking an accepted grant blocks the original user too', $q$
    select public.accept_access_grant(pg_temp.h('open'), pg_temp.u(2))
$q$, 'grant_revoked');

select pg_temp.as_anon();
select pg_temp.refused('30 anon cannot call accept_access_grant', $q$
    select public.accept_access_grant(pg_temp.h('no-wait'), pg_temp.u(7))
$q$, '42501');
select pg_temp.as_user(7);
select pg_temp.refused('31 authenticated cannot call accept_access_grant', $q$
    select public.accept_access_grant(pg_temp.h('no-wait'), pg_temp.u(7))
$q$, '42501');

select pg_temp.as_service();
select pg_temp.chk('32 a current Teacher grant without a subscription returns grant status and the exact end date', $q$
    select g.starts_at = now()
       and not exists (select from public.subscriptions where user_id = g.user_id)
       and public.resolve_entitlements(g.user_id) = jsonb_build_object(
           'user_id', g.user_id,
           'tier', 'teacher',
           'source', 'grant',
           'status', 'granted',
           'current_period_end', g.ends_at,
           'cancel_at_period_end', false,
           'seat_read_only', false,
           'limits', public.tier_limits('teacher')
       )
    from public.access_grants g where g.token_hash = pg_temp.h('bound') and g.user_id = pg_temp.u(4)
$q$);

select pg_temp.chk('33 a revoked grant gives no access', $q$
    select public.resolve_entitlements(pg_temp.u(2)) @> '{"tier":"free","source":"none"}'::jsonb
$q$);
select pg_temp.chk('34 an accepted Personal grant gives Personal access', $q$
    select public.resolve_entitlements(pg_temp.u(7)) @> '{"tier":"personal","source":"grant"}'::jsonb
$q$);
update public.access_grants set starts_at = now() + interval '1 day' where token_hash = pg_temp.h('no-wait');
select pg_temp.chk('35 a future grant gives no access yet', $q$
    select public.resolve_entitlements(pg_temp.u(7)) @> '{"tier":"free","source":"none"}'::jsonb
$q$);
update public.access_grants set starts_at = now() - interval '60 days', ends_at = now()
where token_hash = pg_temp.h('no-wait');
select pg_temp.chk('36 access stops exactly at ends_at', $q$
    select public.resolve_entitlements(pg_temp.u(7)) @> '{"tier":"free","source":"none"}'::jsonb
$q$);
select pg_temp.chk('37 a user without a grant stays free', $q$
    select public.resolve_entitlements(pg_temp.u(3)) @> '{"tier":"free","source":"none"}'::jsonb
$q$);

select pg_temp.as_user(4);
select pg_temp.chk('38 authenticated get_entitlements includes the grant and trial keys', $q$
    select e @> '{"tier":"teacher","source":"grant","trial_end":null}'::jsonb
       and jsonb_typeof(e -> 'trial_eligible') = 'boolean'
    from (select public.get_entitlements() as e) x
$q$);

select pg_temp.as_service();
select pg_temp.chk('39 an accepted grant waits for the live subscription, which keeps its tier', $q$
    select g.starts_at = s.current_period_end
       and g.ends_at = s.current_period_end + interval '90 days'
       and public.resolve_entitlements(pg_temp.u(6)) = jsonb_build_object(
           'user_id', pg_temp.u(6),
           'tier', 'personal',
           'source', 'subscription',
           'status', 'active',
           'current_period_end', s.current_period_end,
           'cancel_at_period_end', false,
           'seat_read_only', false,
           'limits', public.tier_limits('personal')
       )
    from public.access_grants g
    join public.subscriptions s on s.user_id = g.user_id and s.stripe_subscription_id = 'sub_ac738_live'
    where g.token_hash = pg_temp.h('waits') and g.user_id = pg_temp.u(6)
$q$);

reset role;
update public.access_grants set starts_at = now() - interval '1 day', ends_at = now() + interval '89 days'
where token_hash = pg_temp.h('waits');
select pg_temp.as_service();
select pg_temp.chk('40 a live own subscription beats a current higher-tier grant', $q$
    select public.resolve_entitlements(pg_temp.u(6)) @> '{"tier":"personal","source":"subscription","status":"active"}'::jsonb
$q$);

reset role;
update public.subscriptions set status = 'canceled', current_period_end = now() - interval '1 second'
where stripe_subscription_id = 'sub_ac738_live';
update public.access_grants set starts_at = now() - interval '1 second', ends_at = now() - interval '1 second' + interval '90 days'
where token_hash = pg_temp.h('waits');
select pg_temp.as_service();
select pg_temp.chk('41 the waiting grant takes over once the subscription ends', $q$
    select public.resolve_entitlements(pg_temp.u(6)) = jsonb_build_object(
        'user_id', pg_temp.u(6),
        'tier', 'teacher',
        'source', 'grant',
        'status', 'granted',
        'current_period_end', g.ends_at,
        'cancel_at_period_end', false,
        'seat_read_only', false,
        'limits', public.tier_limits('teacher')
    )
    from public.access_grants g where g.token_hash = pg_temp.h('waits')
$q$);

reset role;
insert into auth.users (id, email, raw_app_meta_data) values
    (pg_temp.u(8), 'gus@access-grants.test', '{}'::jsonb),
    (pg_temp.u(9), 'hal@access-grants.test', '{}'::jsonb),
    (pg_temp.u(10), 'ivy@access-grants.test', '{}'::jsonb),
    (pg_temp.u(11), 'jo@access-grants.test', '{}'::jsonb),
    (pg_temp.u(12), 'kit@access-grants.test', '{"user_type":"student"}'::jsonb);

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, price_id, current_period_end)
values ('sub_ac761_academy', pg_temp.u(8), 'live', 'academy', 'active', 'price_academy_monthly', now() + interval '30 days');

insert into public.studios (id, owner_id, name, seat_limit) values (pg_temp.u(20), pg_temp.u(8), 'Grant precedence studio', 3);
insert into public.studio_members (studio_id, user_id, created_at) values
    (pg_temp.u(20), pg_temp.u(9), now() - interval '2 minutes'),
    (pg_temp.u(20), pg_temp.u(10), now() - interval '1 minute');
update public.studios set seat_limit = 2 where id = pg_temp.u(20);

select pg_temp.as_service();
select public.create_access_grant(pg_temp.h('seated'), 'teacher', 30, 'Max');
select public.create_access_grant(pg_temp.h('read-only'), 'personal', 30, 'Max');
select public.create_access_grant(pg_temp.h('personal-120'), 'personal', 120, 'Max');
select public.create_access_grant(pg_temp.h('teacher-30'), 'teacher', 30, 'Max');
select public.create_access_grant(pg_temp.h('teacher-90'), 'teacher', 90, 'Max');
select public.create_access_grant(pg_temp.h('student'), 'teacher', 30, 'Max');

select pg_temp.chk('42 the studio has one active seat and one read-only seat', $q$
    select public.studio_seat_is_active(pg_temp.u(20), pg_temp.u(9))
       and not public.studio_seat_is_active(pg_temp.u(20), pg_temp.u(10))
$q$);

select public.accept_access_grant(pg_temp.h('seated'), pg_temp.u(9));
select pg_temp.chk('43 an active Academy seat beats a live Teacher grant', $q$
    select e @> '{"tier":"academy","source":"studio_member","seat_read_only":false}'::jsonb
       and e -> 'limits' = public.tier_limits('academy')
    from (select public.resolve_entitlements(pg_temp.u(9)) as e) x
$q$);

select pg_temp.chk('44 a read-only seat without a grant is read-only Free', $q$
    select e @> '{"tier":"free","source":"studio_member","seat_read_only":true}'::jsonb
       and e -> 'limits' = public.tier_limits('student')
    from (select public.resolve_entitlements(pg_temp.u(10)) as e) x
$q$);

select public.accept_access_grant(pg_temp.h('read-only'), pg_temp.u(10));
select pg_temp.chk('45 a live grant beats a read-only seat', $q$
    select e @> '{"tier":"personal","source":"grant","status":"granted","seat_read_only":false}'::jsonb
       and e -> 'limits' = public.tier_limits('personal')
    from (select public.resolve_entitlements(pg_temp.u(10)) as e) x
$q$);

select public.accept_access_grant(pg_temp.h('personal-120'), pg_temp.u(11));
select public.accept_access_grant(pg_temp.h('teacher-30'), pg_temp.u(11));
select pg_temp.chk('46 overlapping grants pick the higher tier over the later end', $q$
    select public.resolve_entitlements(pg_temp.u(11)) @> jsonb_build_object(
        'tier', 'teacher', 'source', 'grant', 'current_period_end', g.ends_at)
    from public.access_grants g where g.token_hash = pg_temp.h('teacher-30')
$q$);

select public.accept_access_grant(pg_temp.h('teacher-90'), pg_temp.u(11));
select pg_temp.chk('47 overlapping grants of one tier pick the later end', $q$
    select public.resolve_entitlements(pg_temp.u(11)) @> jsonb_build_object(
        'tier', 'teacher', 'source', 'grant', 'current_period_end', g.ends_at)
    from public.access_grants g where g.token_hash = pg_temp.h('teacher-90')
$q$);

select public.accept_access_grant(pg_temp.h('student'), pg_temp.u(12));
select pg_temp.chk('48 a student with an accepted grant stays a managed student', $q$
    select g.user_id = pg_temp.u(12) and g.starts_at <= now() and now() < g.ends_at
       and public.resolve_entitlements(pg_temp.u(12)) = jsonb_build_object(
           'user_id', pg_temp.u(12),
           'tier', 'student',
           'status', null::text,
           'source', 'managed',
           'current_period_end', null::timestamptz,
           'cancel_at_period_end', false,
           'seat_read_only', false,
           'limits', public.tier_limits('student')
       )
    from public.access_grants g where g.token_hash = pg_temp.h('student')
$q$);

select pg_temp.as_user(12);
select pg_temp.chk('49 authenticated get_entitlements keeps the student tier', $q$
    select public.get_entitlements() @> '{"tier":"student","source":"managed"}'::jsonb
$q$);

reset role;
select pg_temp.as_service();
select public.create_access_grant(pg_temp.h('pending-ana'), 'teacher', 30, 'Max', 'ana@access-grants.test');
select pg_temp.chk('50 user with no accepted grant (even with a matching pending invite) is trial_eligible with null access_grant', $q$
    with ent as (select public.get_entitlements(pg_temp.u(1)) as e)
    select e ->> 'tier' = 'free'
       and (e ->> 'trial_eligible')::boolean is true
       and e ? 'access_grant'
       and jsonb_typeof(e -> 'access_grant') = 'null'
       and public.trial_eligible(pg_temp.u(1), array['live']) is true
       and public.trial_eligible(pg_temp.u(1), array['test']) is true
    from ent
$q$);

select public.create_access_grant(pg_temp.h('future-cy'), 'teacher', 90, 'Max');
select public.accept_access_grant(pg_temp.h('future-cy'), pg_temp.u(3));
reset role;
update public.access_grants
set starts_at = now() + interval '10 days', ends_at = now() + interval '100 days'
where token_hash = pg_temp.h('future-cy');

select pg_temp.as_service();
select pg_temp.chk('51 waiting grant reports state waiting and trial_eligible false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(3)) as e)
    select ent.e ->> 'tier' = 'free'
       and ent.e ->> 'source' = 'none'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e -> 'access_grant' = jsonb_build_object(
           'tier', 'teacher',
           'starts_at', g.starts_at,
           'ends_at', g.ends_at,
           'state', 'waiting'
       )
       and public.trial_eligible(pg_temp.u(3), array['live']) is false
       and public.trial_eligible(pg_temp.u(3), array['test']) is false
    from ent, public.access_grants g
    where g.token_hash = pg_temp.h('future-cy')
$q$);

select pg_temp.chk('52 active grant reports state active and trial_eligible false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(4)) as e)
    select ent.e ->> 'tier' = 'teacher'
       and ent.e ->> 'source' = 'grant'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e -> 'access_grant' = jsonb_build_object(
           'tier', 'teacher',
           'starts_at', g.starts_at,
           'ends_at', g.ends_at,
           'state', 'active'
       )
       and public.trial_eligible(pg_temp.u(4), array['live']) is false
       and public.trial_eligible(pg_temp.u(4), array['test']) is false
    from ent, public.access_grants g
    where g.token_hash = pg_temp.h('bound')
$q$);

reset role;
select pg_temp.as_user(4);
select pg_temp.chk('52a library_bootstrap entitlements matches get_entitlements for an active grant', $q$
    with b as (select public.library_bootstrap() -> 'entitlements' as be, public.get_entitlements() as ge)
    select be = ge
       and be ->> 'tier' = 'teacher'
       and be ->> 'source' = 'grant'
       and (be ->> 'trial_eligible')::boolean is false
       and be -> 'access_grant' ->> 'state' = 'active'
    from b
$q$);

reset role;
update public.access_grants
set starts_at = now() - interval '30 days', ends_at = now()
where token_hash = pg_temp.h('bound');

select pg_temp.as_service();
select pg_temp.chk('53 at exact ends_at the same user resolves to free with access_grant state ended and trial_eligible false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(4)) as e)
    select ent.e ->> 'tier' = 'free'
       and ent.e ->> 'source' = 'none'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e -> 'access_grant' = jsonb_build_object(
           'tier', 'teacher',
           'starts_at', g.starts_at,
           'ends_at', g.ends_at,
           'state', 'ended'
       )
       and public.trial_eligible(pg_temp.u(4), array['live']) is false
       and public.trial_eligible(pg_temp.u(4), array['test']) is false
    from ent, public.access_grants g
    where g.token_hash = pg_temp.h('bound')
$q$);

reset role;
update public.access_grants
set starts_at = now() - interval '59 days', ends_at = now() - interval '29 days'
where token_hash = pg_temp.h('bound');

select pg_temp.as_service();
select pg_temp.chk('54 within 30 days after ends_at the user stays free with access_grant state ended and trial_eligible false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(4)) as e)
    select ent.e ->> 'tier' = 'free'
       and ent.e ->> 'source' = 'none'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e -> 'access_grant' = jsonb_build_object(
           'tier', 'teacher',
           'starts_at', g.starts_at,
           'ends_at', g.ends_at,
           'state', 'ended'
       )
       and public.trial_eligible(pg_temp.u(4), array['live']) is false
       and public.trial_eligible(pg_temp.u(4), array['test']) is false
    from ent, public.access_grants g
    where g.token_hash = pg_temp.h('bound')
$q$);

reset role;
update public.access_grants
set starts_at = now() - interval '60 days', ends_at = now() - interval '30 days'
where token_hash = pg_temp.h('bound');

select pg_temp.as_service();
select pg_temp.chk('55 at 30 days after ends_at access_grant becomes null while trial_eligible stays false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(4)) as e)
    select ent.e ->> 'tier' = 'free'
       and ent.e ->> 'source' = 'none'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e ? 'access_grant'
       and jsonb_typeof(ent.e -> 'access_grant') = 'null'
       and public.trial_eligible(pg_temp.u(4), array['live']) is false
       and public.trial_eligible(pg_temp.u(4), array['test']) is false
    from ent
$q$);

select pg_temp.chk('56 revoked accepted grant yields free, null access_grant, and trial_eligible false', $q$
    with ent as (select public.get_entitlements(pg_temp.u(2)) as e)
    select ent.e ->> 'tier' = 'free'
       and ent.e ->> 'source' = 'none'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e ? 'access_grant'
       and jsonb_typeof(ent.e -> 'access_grant') = 'null'
       and public.trial_eligible(pg_temp.u(2), array['live']) is false
       and public.trial_eligible(pg_temp.u(2), array['test']) is false
    from ent
$q$);

select public.create_access_grant(pg_temp.h('expired-recent'), 'personal', 30, 'Max');
select public.accept_access_grant(pg_temp.h('expired-recent'), pg_temp.u(11));

reset role;
update public.access_grants set accepted_at = now() - interval '10 days'
where token_hash = pg_temp.h('personal-120');
update public.access_grants set accepted_at = now() - interval '5 days'
where token_hash = pg_temp.h('teacher-30');
update public.access_grants set accepted_at = now() - interval '1 day', revoked_at = now()
where token_hash = pg_temp.h('teacher-90');
update public.access_grants
set starts_at = now() - interval '60 days', ends_at = now() - interval '31 days'
where token_hash = pg_temp.h('expired-recent');

select pg_temp.as_service();
select pg_temp.chk('57 multiple grants select the most recent non-revoked grant within 30 days of ending', $q$
    with ent as (select public.get_entitlements(pg_temp.u(11)) as e)
    select (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e -> 'access_grant' = jsonb_build_object(
           'tier', 'teacher',
           'starts_at', g.starts_at,
           'ends_at', g.ends_at,
           'state', 'active'
       )
    from ent, public.access_grants g
    where g.token_hash = pg_temp.h('teacher-30')
$q$);

reset role;
select pg_temp.as_user(12);
select pg_temp.chk('58 provisioned student with an accepted grant keeps student tier, null access_grant, and trial_eligible false', $q$
    with ent as (select public.get_entitlements() as e)
    select ent.e ->> 'tier' = 'student'
       and ent.e ->> 'source' = 'managed'
       and (ent.e ->> 'trial_eligible')::boolean is false
       and ent.e ? 'access_grant'
       and jsonb_typeof(ent.e -> 'access_grant') = 'null'
    from ent
$q$);

reset role;
select pg_temp.as_service();
select pg_temp.chk('58a student trial_eligible is false and entitlements_with_trial fails closed without tier', $q$
    with no_tier as (select public.entitlements_with_trial(jsonb_build_object('user_id', pg_temp.u(11))) as e)
    select public.trial_eligible(pg_temp.u(12), array['live']) is false
       and public.trial_eligible(pg_temp.u(12), array['test']) is false
       and (no_tier.e ->> 'trial_eligible')::boolean is false
       and no_tier.e ? 'access_grant'
       and jsonb_typeof(no_tier.e -> 'access_grant') = 'null'
    from no_tier
$q$);

select pg_temp.chk('59 resolve_entitlements does not emit access_grant', $q$
    select not (public.resolve_entitlements(pg_temp.u(3)) ? 'access_grant')
       and not (public.resolve_entitlements(pg_temp.u(11)) ? 'access_grant')
       and not (public.resolve_entitlements(pg_temp.u(12)) ? 'access_grant')
$q$);

reset role;
insert into auth.users (id, email) values
    (pg_temp.u(64), 'qa-gift-invite@cleffy.test'),
    (pg_temp.u(65), 'not-the-gift@access-grants.test');

select pg_temp.as_service();
do $$ begin
    perform public.create_access_grant(
        pg_temp.h('qa-gift-expired'), 'teacher', 180, 'qa-seed', 'qa-gift-invite@cleffy.test'
    );
end $$;
update public.access_grants set token_expires_at = now() - interval '1 second'
where token_hash = pg_temp.h('qa-gift-expired');

select pg_temp.refused_code('64 another account is refused the seeded invite with grant_email_mismatch', $q$
    select public.accept_access_grant(pg_temp.h('qa-free-access-invite'), pg_temp.u(65))
$q$, 'grant_email_mismatch');
select pg_temp.refused_code('65 the recipient is refused an expired copy of the seeded invite with grant_expired', $q$
    select public.accept_access_grant(pg_temp.h('qa-gift-expired'), pg_temp.u(64))
$q$, 'grant_expired');

select pg_temp.chk('66 after both refusals no grant is accepted and both accounts resolve to free', $q$
    select (select count(*) = 2 from public.access_grants
            where token_hash in (pg_temp.h('qa-free-access-invite'), pg_temp.h('qa-gift-expired'))
              and accepted_at is null and user_id is null)
       and public.resolve_entitlements(pg_temp.u(64)) ->> 'tier' = 'free'
       and public.resolve_entitlements(pg_temp.u(65)) ->> 'tier' = 'free'
$q$);

create temp table gift_first_accept as
select public.accept_access_grant(pg_temp.h('qa-free-access-invite'), pg_temp.u(64)) as r;
create temp table gift_reminders_before as
select id, next_attempt_at from public.billing_mail_outbox
where kind = 'access_ending_reminder' and payload ->> 'grantId' = 'c0000000-0000-4000-8000-000000000013';
create temp table gift_second_accept as
select public.accept_access_grant(pg_temp.h('qa-free-access-invite'), pg_temp.u(64)) as r;

select pg_temp.chk('67 the recipient accepts the seeded invite and resolves to a 180-day Teacher grant', $q$
    select g.id = 'c0000000-0000-4000-8000-000000000013'
       and g.user_id = pg_temp.u(64)
       and g.ends_at = g.starts_at + interval '180 days'
       and (select r ->> 'tier' = 'teacher' from gift_first_accept)
       and public.resolve_entitlements(pg_temp.u(64)) @> jsonb_build_object(
           'tier', 'teacher', 'source', 'grant', 'current_period_end', g.ends_at)
    from public.access_grants g where g.token_hash = pg_temp.h('qa-free-access-invite')
$q$);

select pg_temp.chk('68 accepting again returns the same grant, one grant row and the same two reminders', $q$
    select (select r from gift_first_accept) = (select r from gift_second_accept)
       and (select count(*) = 1 from public.access_grants where user_id = pg_temp.u(64))
       and (select count(*) = 2 from gift_reminders_before)
       and (select array_agg((id, next_attempt_at, status) order by id) from public.billing_mail_outbox
            where kind = 'access_ending_reminder'
              and payload ->> 'grantId' = 'c0000000-0000-4000-8000-000000000013')
         = (select array_agg((id, next_attempt_at, 'pending'::text) order by id) from gift_reminders_before)
$q$);

select pg_temp.refused_code('69 another account is refused the accepted seeded invite with grant_already_used', $q$
    select public.accept_access_grant(pg_temp.h('qa-free-access-invite'), pg_temp.u(65))
$q$, 'grant_already_used');

select pg_temp.chk('70 acceptance writes no subscription, checkout consent or invite mail and the other account stays free', $q$
    select not exists (select from public.subscriptions where user_id in (pg_temp.u(64), pg_temp.u(65)))
       and not exists (select from public.checkout_consents where user_id in (pg_temp.u(64), pg_temp.u(65)))
       and not exists (
           select from public.billing_mail_outbox o join public.access_grants g on o.dedupe_key = g.id::text
           where o.kind = 'access_grant_invite'
             and g.token_hash in (pg_temp.h('qa-free-access-invite'), pg_temp.h('qa-gift-expired')))
       and not exists (select from public.access_grants where user_id = pg_temp.u(65))
       and public.resolve_entitlements(pg_temp.u(65)) ->> 'tier' = 'free'
$q$);

reset role;
set local "request.jwt.claims" = '';
set local client_min_messages = warning;
\ir ../../supabase/migrations/20261222120000_access_grant_trial_summary.sql
reset client_min_messages;

select pg_temp.chk('59a replaying 20261222120000 preserves security definer, stable, empty search_path, and service-only grants', $q$
    select count(*) = 2 and bool_and(
        p.prosecdef
        and p.provolatile = 's'
        and p.proconfig @> array['search_path=""']
        and has_function_privilege('service_role', p.oid, 'EXECUTE')
        and not has_function_privilege('public', p.oid, 'EXECUTE')
        and not has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
    )
    from pg_proc p
    where p.oid in (
        'public.trial_eligible(uuid, text[])'::regprocedure,
        'public.entitlements_with_trial(jsonb)'::regprocedure
    )
$q$);

reset role;
select pg_temp.as_service();
create temp table issued_named as
select public.create_access_grant(
    pg_temp.h('named-grant'), 'teacher', 180, 'Max', 'named@access-grants.test', 'Note', '  Ana  '
) as id;
create temp table issued_blank_first as
select public.create_access_grant(
    pg_temp.h('blank-first'), 'personal', 30, 'Max', null, null, '   '
) as id;

select pg_temp.chk('60 create_access_grant trims and stores first_name and defaults blank to null', $q$
    select (select first_name = 'Ana' from public.access_grants join issued_named using (id))
       and (select first_name is null from public.access_grants join issued_blank_first using (id))
$q$);

select pg_temp.refused('61 first_name over 80 chars is refused', $q$
    select public.create_access_grant(pg_temp.h('long-first'), 'teacher', 30, 'Max', null, null, repeat('a', 81))
$q$, '23514');

create temp table invite_mail_first as
select public.enqueue_billing_mail('access_grant_invite', g.id::text, 'test', '{"grantId":"x"}'::jsonb) as id
from issued_named g;

create temp table invite_mail_second as
select public.enqueue_billing_mail('access_grant_invite', g.id::text, 'test', '{"grantId":"x"}'::jsonb) as id
from issued_named g;

select pg_temp.chk('62 billing_mail_outbox accepts access_grant_invite once per grant id', $q$
    select (select id from invite_mail_first) is not null
       and (select id from invite_mail_first) = (select id from invite_mail_second)
       and (select count(*) = 1 from public.billing_mail_outbox o join issued_named g on o.dedupe_key = g.id::text
            where o.kind = 'access_grant_invite')
$q$);

reset role;
set local "request.jwt.claims" = '';
set local client_min_messages = warning;
\ir ../../supabase/migrations/20261223120000_access_grant_admin.sql
reset client_min_messages;

select pg_temp.chk('63 replaying 20261223120000 preserves 7-arg service-only create_access_grant and single outbox kind check', $q$
    select count(*) = 1 and bool_and(
        p.prosecdef
        and p.proconfig @> array['search_path=""']
        and has_function_privilege('service_role', p.oid, 'EXECUTE')
        and not has_function_privilege('public', p.oid, 'EXECUTE')
        and not has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
    )
    and (select count(*) = 1 from pg_constraint
         where conrelid = 'public.billing_mail_outbox'::regclass and contype = 'c'
           and pg_get_constraintdef(oid) like '%access_grant_invite%')
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname = 'create_access_grant'
$q$);

reset role;
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
