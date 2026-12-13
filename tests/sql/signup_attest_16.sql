-- Behaviour proof for 20261202120000_signup_attest_16.sql and
-- 20261217120000_email_signup_without_age_gate.sql: attest_16 and legacy gates
-- still pass, an email sign-up with no age_gate object is allowed, and a
-- present but invalid gate is still refused. Also covers OAuth sign-up, the
-- auth.users INSERT trigger, and the is_anonymous guard.
--
-- The hook is called directly. The trigger fires only for
-- supabase_auth_admin, so those inserts go over dblink as that login, the
-- same way tests/sql/age_gate_admin_backstop.sql does. The dblink session is
-- its own transaction and is rolled back; so is this file's.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/signup_attest_16.sql
--
-- Pass -v peer_password=... for a stack whose supabase_auth_admin password is
-- not the local default. Every row reads `t`; the last line is
-- `failures | total`.
\set ON_ERROR_STOP on
\if :{?peer_password}
\else
\set peer_password postgres
\endif
\o /dev/null
begin;
create temp table t_results (name text, ok boolean, detail text);

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;

create function pg_temp.refused(p_name text, p_sql text, p_state text, p_like text) returns void language plpgsql as $f$
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'not refused');
exception when others then
    insert into t_results values (p_name, sqlstate = p_state and sqlerrm like p_like, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.hook(p_user jsonb) returns jsonb language sql as $f$
    select public.hook_before_user_created (jsonb_build_object('metadata', '{}'::jsonb, 'user', p_user))
$f$;

create extension if not exists dblink with schema extensions;
select set_config('ag.peer_password', :'peer_password', true);
create function pg_temp.gotrue_conn() returns text language sql as $f$
    select format('host=%s port=%s dbname=%s user=supabase_auth_admin password=%s',
        coalesce(nullif(host(inet_server_addr()), '127.0.0.1'), 'supabase_db_cleffy'),
        coalesce(inet_server_port(), 5432),
        current_database(),
        current_setting('ag.peer_password'))
$f$;

create function pg_temp.gotrue_insert(p_name text, p_id int, p_app jsonb, p_user jsonb, p_anon boolean, p_like text)
returns void language plpgsql as $f$
declare
    v text;
begin
    perform extensions.dblink_exec('gotrue', 'savepoint ag', false);
    v := extensions.dblink_exec('gotrue', format(
        'insert into auth.users (id, aud, role, email, is_anonymous, raw_app_meta_data, raw_user_meta_data) '
        'values (%L, ''authenticated'', ''authenticated'', %L, %L, %L, %L)',
        ('a1600000-0000-4000-8000-0000000000' || lpad(p_id::text, 2, '0'))::uuid,
        case when p_anon then null else 'attest16-' || p_id || '@example.invalid' end,
        p_anon, p_app, p_user), false);
    if v like 'ERROR%' then
        v := v || ' ' || coalesce(extensions.dblink_error_message('gotrue'), '');
        perform extensions.dblink_exec('gotrue', 'rollback to savepoint ag', false);
    else
        perform extensions.dblink_exec('gotrue', 'release savepoint ag', false);
    end if;
    insert into t_results values (p_name, v like p_like, v);
end $f$;

select extensions.dblink_connect('gotrue', pg_temp.gotrue_conn());
select extensions.dblink_exec('gotrue', 'begin');

select pg_temp.chk('01 attest_16 with an ISO timestamp passes age_gate_problem', $q$
    select public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}') is null
$q$);
select pg_temp.chk('02 attest_16 without a timestamp, or with a bad one, is missing', $q$
    select public.age_gate_problem ('{"age_gate":{"method":"attest_16","v":1}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"yesterday","v":1}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":20261202,"v":1}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_13","at":"2026-12-02T17:20:00Z","v":1}}') = 'age_check_missing'
$q$);
select pg_temp.chk('02b attest_16 is version 1 as a number, nothing else', $q$
    select public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z"}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":2}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":"1"}}') = 'age_check_missing'
       and public.age_gate_problem ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":null}}') = 'age_check_missing'
       and public.age_gate_problem_for ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":2}}', false) = 'age_check_missing'
$q$);
select pg_temp.chk('03 legacy country/min_age gates answer as before', $q$
    select public.age_gate_problem ('{"age_gate":{"country":"US","min_age":13,"source":"self","v":1}}') is null
       and public.age_gate_problem ('{"age_gate":{"country":"DE","min_age":16,"source":"teacher","v":1}}') is null
       and public.age_gate_problem ('{"age_gate":{"country":"DE","min_age":13,"source":"self","v":1}}') = 'below_consent_age'
       and public.age_gate_problem ('{"age_gate":{"country":"DE"}}') = 'age_check_missing'
       and public.age_gate_problem ('{}') = 'age_check_missing'
$q$);
select pg_temp.chk('04 age_gate_problem_for keeps the 2-argument signature the Edge Functions call', $q$
    select public.age_gate_problem_for ('{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":1}}', false) is null
       and public.age_gate_problem_for ('{"age_gate":{"source":"link_guest","v":2}}', true) is null
       and public.age_gate_problem_for ('{"age_gate":{"source":"link_guest","v":2}}', false) = 'age_check_missing'
$q$);
select pg_temp.chk('05 age_gate_problem_on_create is for the auth roles only', $q$
    select has_function_privilege('supabase_auth_admin', 'public.age_gate_problem_on_create(jsonb, jsonb, boolean)', 'execute')
       and not has_function_privilege('anon', 'public.age_gate_problem_on_create(jsonb, jsonb, boolean)', 'execute')
       and not has_function_privilege('authenticated', 'public.age_gate_problem_on_create(jsonb, jsonb, boolean)', 'execute')
$q$);

select pg_temp.chk('10 hook accepts an email sign-up with attest_16', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email","providers":["email"]},"is_anonymous":false,
        "user_metadata":{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}}') = '{}'::jsonb
$q$);
select pg_temp.chk('11 hook accepts a legacy country/min_age gate', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"country":"US","min_age":13,"source":"self","v":1}}}') = '{}'::jsonb
$q$);
select pg_temp.chk('12 hook accepts an anonymous link guest', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"anonymous"},"is_anonymous":true,
        "user_metadata":{"display_name":"Ada","age_gate":{"source":"link_guest","v":2}}}') = '{}'::jsonb
$q$);
select pg_temp.chk('13 hook accepts a google sign-up with no age_gate', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"google","providers":["google"]},"is_anonymous":false,
        "user_metadata":{"full_name":"Ada Lovelace","email":"ada@example.invalid"}}') = '{}'::jsonb
$q$);
select pg_temp.chk('14 hook accepts an azure sign-up with no age_gate', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"azure","providers":["azure"]},"is_anonymous":false,
        "user_metadata":{}}') = '{}'::jsonb
$q$);
select pg_temp.chk('15 hook accepts an email sign-up with no age_gate', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email","providers":["email"]},"is_anonymous":false,
        "user_metadata":{}}') = '{}'::jsonb
$q$);
select pg_temp.chk('15b hook still refuses an email sign-up whose age_gate is an empty object (400)', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email","providers":["email"]},"is_anonymous":false,
        "user_metadata":{"age_gate":{}}}') -> 'error' ->> 'http_code' = '400'
$q$);
select pg_temp.chk('16 hook refuses a sign-up with no app_metadata and no age_gate (400)', $q$
    select pg_temp.hook ('{"is_anonymous":false,"user_metadata":{}}') -> 'error' ->> 'http_code' = '400'
$q$);
select pg_temp.chk('17 hook refuses a non-anonymous link_guest gate (400)', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"source":"link_guest","v":2}}}') -> 'error' ->> 'http_code' = '400'
$q$);
select pg_temp.chk('18 hook still refuses an under-age legacy gate (403), OAuth or not', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"country":"DE","min_age":13,"source":"self","v":1}}}') -> 'error' ->> 'http_code' = '403'
       and pg_temp.hook ('{"app_metadata":{"provider":"google"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"country":"DE","min_age":13,"source":"self","v":1}}}') -> 'error' ->> 'http_code' = '403'
$q$);
select pg_temp.chk('19 hook refuses another provider, or an anonymous user, with no age_gate', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"github"},"is_anonymous":false,"user_metadata":{}}') -> 'error' ->> 'http_code' = '400'
       and pg_temp.hook ('{"app_metadata":{"provider":"google"},"is_anonymous":true,"user_metadata":{}}') -> 'error' ->> 'http_code' = '400'
$q$);
select pg_temp.chk('19b hook refuses an attest_16 gate that is not version 1 (400)', $q$
    select pg_temp.hook ('{"app_metadata":{"provider":"email"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":2}}}') -> 'error' ->> 'http_code' = '400'
       and pg_temp.hook ('{"app_metadata":{"provider":"email"},"is_anonymous":false,
        "user_metadata":{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":"1"}}}') -> 'error' ->> 'http_code' = '400'
$q$);

select pg_temp.gotrue_insert('20 trigger accepts an email user with attest_16', 20,
    '{"provider":"email","providers":["email"]}',
    '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00.000Z","v":1}}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('21 trigger accepts a legacy self gate (regression)', 21,
    '{"provider":"email","providers":["email"]}',
    '{"age_gate":{"country":"US","min_age":13,"source":"self","v":1}}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('22 trigger accepts a legacy teacher gate (student-provision)', 22,
    '{"provider":"email","user_type":"student"}',
    '{"display_name":"Sam","age_gate":{"country":"DE","min_age":16,"source":"teacher","v":1}}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('23 trigger accepts an anonymous link guest', 23,
    '{"provider":"anonymous","providers":["anonymous"]}',
    '{"display_name":"Ada","age_gate":{"source":"link_guest","v":2}}', true, 'INSERT 0 1');
select pg_temp.gotrue_insert('24 trigger accepts a google user with no age_gate', 24,
    '{"provider":"google","providers":["google"]}', '{"full_name":"Ada Lovelace"}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('25 trigger accepts an azure user with no age_gate', 25,
    '{"provider":"azure","providers":["azure"]}', '{}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('26 trigger accepts an email user with no age_gate', 26,
    '{"provider":"email","providers":["email"]}', '{}', false, 'INSERT 0 1');
select pg_temp.gotrue_insert('27 trigger refuses an attest_16 gate with no timestamp', 27,
    '{"provider":"email","providers":["email"]}', '{"age_gate":{"method":"attest_16","v":1}}', false,
    '%Sign-up needs the age check first%');
select pg_temp.gotrue_insert('28 trigger refuses a registered account with the link guest gate', 28,
    '{"provider":"email"}', '{"age_gate":{"source":"link_guest","v":2}}', false,
    '%Sign-up needs the age check first%');
select pg_temp.gotrue_insert('29 trigger refuses an anonymous user with no age_gate', 29,
    '{"provider":"anonymous"}', '{}', true, '%Sign-up needs the age check first%');
select pg_temp.gotrue_insert('30 trigger refuses an under-age legacy gate on a google user', 30,
    '{"provider":"google"}', '{"age_gate":{"country":"DE","min_age":13,"source":"self","v":1}}', false,
    '%Sorry, you % create a Cleffy account.%');
select pg_temp.gotrue_insert('31 trigger refuses another OAuth provider with no age_gate', 31,
    '{"provider":"github"}', '{}', false, '%Sign-up needs the age check first%');
select pg_temp.gotrue_insert('32 trigger refuses an attest_16 gate that is not version 1', 32,
    '{"provider":"email","providers":["email"]}',
    '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":"1"}}', false,
    '%Sign-up needs the age check first%');

select extensions.dblink_exec('gotrue', 'rollback');
select extensions.dblink_disconnect('gotrue');

insert into auth.users (id, aud, role, email, is_anonymous, raw_app_meta_data, raw_user_meta_data)
select ('a1600000-0000-4000-8000-0000000000' || n)::uuid, 'authenticated', 'authenticated', null, true,
       case when n = 45 then '{"provider":"google","providers":["anonymous","google"]}'::jsonb
            else '{"provider":"anonymous","providers":["anonymous"]}'::jsonb end,
       case n
           when 40 then '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":1}}'
           when 41 then '{"age_gate":{"country":"US","min_age":13,"source":"self","v":1}}'
           when 42 then '{"age_gate":{"source":"link_guest","v":2}}'
           when 43 then '{}'
           when 44 then '{"age_gate":{"method":"attest_16","v":1}}'
           when 45 then '{"age_gate":{"source":"link_guest","v":2}}'
           when 46 then '{"age_gate":{"method":"attest_16","at":"2026-12-02T17:20:00Z","v":2}}'
       end::jsonb
from generate_series(40, 46) n;
insert into public.guest_email_verifications (user_id, email, code_hash, expires_at, verified_email, verified_at)
select ('a1600000-0000-4000-8000-0000000000' || n)::uuid, 'guest' || n || '@attest16.test', 'h', now() + interval '10 minutes',
       'guest' || n || '@attest16.test', clock_timestamp()
from generate_series(40, 46) n;

select pg_temp.chk('40 a guest with attest_16 becomes a registered account', $q$
    with u as (
        update auth.users set is_anonymous = false, email = 'guest40@attest16.test'
        where id = 'a1600000-0000-4000-8000-000000000040' returning is_anonymous
    ) select bool_and(not is_anonymous) from u
$q$);
select pg_temp.chk('41 a guest with a legacy passing gate becomes a registered account', $q$
    with u as (
        update auth.users set is_anonymous = false, email = 'guest41@attest16.test'
        where id = 'a1600000-0000-4000-8000-000000000041' returning is_anonymous
    ) select bool_and(not is_anonymous) from u
$q$);
select pg_temp.refused('42 a link guest cannot leave anonymity on the link_guest gate', $q$
    update auth.users set is_anonymous = false, email = 'guest42@attest16.test'
    where id = 'a1600000-0000-4000-8000-000000000042'
$q$, '42501', 'a guest takes the age check before getting an account');
select pg_temp.refused('43 a guest with no age_gate cannot leave anonymity', $q$
    update auth.users set is_anonymous = false where id = 'a1600000-0000-4000-8000-000000000043'
$q$, '42501', 'a guest takes the age check before getting an account');
select pg_temp.refused('44 a guest with a malformed attest_16 cannot leave anonymity', $q$
    update auth.users set is_anonymous = false where id = 'a1600000-0000-4000-8000-000000000044'
$q$, '42501', 'a guest takes the age check before getting an account');
select pg_temp.refused('45 a link guest who linked google still needs the age_gate to leave anonymity', $q$
    update auth.users set is_anonymous = false where id = 'a1600000-0000-4000-8000-000000000045'
$q$, '42501', 'a guest takes the age check before getting an account');
select pg_temp.refused('46 a guest with an attest_16 gate that is not version 1 cannot leave anonymity', $q$
    update auth.users set is_anonymous = false where id = 'a1600000-0000-4000-8000-000000000046'
$q$, '42501', 'a guest takes the age check before getting an account');
select pg_temp.chk('47 every refused guest is still anonymous', $q$
    select bool_and(is_anonymous) and count(*) = 5 from auth.users
    where id in ('a1600000-0000-4000-8000-000000000042', 'a1600000-0000-4000-8000-000000000043',
                 'a1600000-0000-4000-8000-000000000044', 'a1600000-0000-4000-8000-000000000045',
                 'a1600000-0000-4000-8000-000000000046')
$q$);

\o
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
