\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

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

insert into auth.users (id, email) values (pg_temp.u(1), 'ana@access-grants.test');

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

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
