-- Behaviour proof for 20261217183000_library_starter.sql.
--
-- An empty library is offered one owned Für Elise. Finishing the upload
-- records a grant that survives deleting the score, so it is not created
-- again. An account that already has a score, or that cannot hold a cloud
-- score, is skipped instead. Re-running the migration is a no-op.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/library_starter.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;

\ir ../../supabase/migrations/20261217183000_library_starter.sql

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('c1ef5700-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.refused(p_name text, p_sql text, p_state text, p_like text) returns void language plpgsql as $f$
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'not refused');
exception when others then
    insert into t_results values (p_name, sqlstate = p_state and sqlerrm like p_like, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
    perform set_config(
        'request.jwt.claims',
        json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text,
        true
    );
    perform set_config('role', 'authenticated', true);
end $f$;

create function pg_temp.as_anonymous(n int) returns void language plpgsql as $f$
begin
    perform set_config(
        'request.jwt.claims',
        json_build_object('sub', pg_temp.u(n), 'role', 'authenticated', 'is_anonymous', true)::text,
        true
    );
    perform set_config('role', 'authenticated', true);
end $f$;

create function pg_temp.as_server() returns void language plpgsql as $f$
begin
    perform set_config('role', 'postgres', true);
    perform set_config('request.jwt.claims', '', true);
end $f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

create temp table t_claim (payload jsonb);
grant all on t_claim to anon, authenticated, service_role;
create temp table t_ids (name text primary key, id uuid);
grant all on t_ids to anon, authenticated, service_role;
insert into t_ids values ('u5', public.library_starter_document_id(pg_temp.u(5)));

insert into auth.users (id, email) values
    (pg_temp.u(1), 'starter-empty@library.test'),
    (pg_temp.u(2), 'starter-has-score@library.test'),
    (pg_temp.u(4), 'starter-guest@library.test'),
    (pg_temp.u(5), 'starter-early-finish@library.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data)
values (
    pg_temp.u(3),
    'authenticated',
    'authenticated',
    'starter-student@library.test',
    '{"user_type":"student"}'::jsonb
);

insert into public.documents (id, owner_id, title, storage_path)
values (
    'c1ef5700-0000-4000-8000-000000000010',
    pg_temp.u(2),
    'Minuet',
    'c1ef5700-0000-4000-8000-000000000010/original.pdf'
);

select pg_temp.as_server();
select pg_temp.chk('00 the starter id is stable per account and differs across accounts', $q$
    select public.library_starter_document_id(pg_temp.u(1)) = public.library_starter_document_id(pg_temp.u(1))
       and public.library_starter_document_id(pg_temp.u(1)) <> public.library_starter_document_id(pg_temp.u(2))
$q$);
select pg_temp.chk('00b clients cannot read or write the grant, and cannot mint the id', $q$
    select not has_table_privilege('authenticated', 'public.library_starter_grants', 'SELECT')
       and not has_table_privilege('authenticated', 'public.library_starter_grants', 'INSERT')
       and not has_table_privilege('authenticated', 'public.library_starter_grants', 'UPDATE')
       and not has_table_privilege('authenticated', 'public.library_starter_grants', 'DELETE')
       and not has_table_privilege('anon', 'public.library_starter_grants', 'SELECT')
       and has_table_privilege('service_role', 'public.library_starter_grants', 'SELECT, INSERT, UPDATE, DELETE')
       and has_function_privilege('authenticated', 'public.claim_library_starter()', 'execute')
       and has_function_privilege('authenticated', 'public.finish_library_starter(uuid)', 'execute')
       and not has_function_privilege('authenticated', 'public.library_starter_document_id(uuid)', 'execute')
$q$);

select pg_temp.as_user(1);
insert into t_claim select public.claim_library_starter();

select pg_temp.as_server();
select pg_temp.chk('01 an empty library is offered one Für Elise row the teacher owns', $q$
    select (select payload ->> 'action' from t_claim) = 'seed'
       and (select (payload -> 'document' ->> 'id')::uuid from t_claim)
           = public.library_starter_document_id(pg_temp.u(1))
       and (select payload -> 'document' ->> 'title' from t_claim) = 'Für Elise (Beethoven, Ludwig van)'
       and (select count(*) from public.documents where owner_id = pg_temp.u(1)) = 1
       and not exists (select 1 from public.library_starter_grants where user_id = pg_temp.u(1))
$q$);
select pg_temp.chk('02 the row records the public-domain Wier edition', $q$
    select d.source_license = 'Public Domain'
       and d.source_url = 'https://imslp.org/wiki/F%C3%BCr_Elise,_WoO_59_(Beethoven,_Ludwig_van)'
       and d.source_attribution ->> 'source' = 'imslp'
       and d.source_attribution ->> 'editor' = 'Albert Ernest Wier'
       and d.source_attribution ->> 'composer' = 'Ludwig van Beethoven'
       and d.source_attribution ->> 'work' = 'Für Elise, WoO 59 (Beethoven, Ludwig van)'
       and d.storage_path = d.id::text || '/original.pdf'
       and exists (
           select 1 from public.document_members m
           where m.document_id = d.id and m.user_id = d.owner_id and m.role = 'owner'
       )
    from public.documents d
    where d.id = public.library_starter_document_id(pg_temp.u(1))
$q$);

select pg_temp.as_user(1);
select pg_temp.chk('03 claiming again still offers the same score', $q$
    select public.claim_library_starter() ->> 'action' = 'seed'
       and (public.claim_library_starter() -> 'document' ->> 'id')
           = (select payload -> 'document' ->> 'id' from t_claim)
$q$);
select pg_temp.as_server();
select pg_temp.chk('03b and does not create a second row', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(1)) = 1
$q$);
select pg_temp.as_user(1);
select pg_temp.refused(
    '04 the teacher cannot rewrite the starter provenance',
    $q$update public.documents
        set source_license = 'All rights reserved'
        where id = (select (payload -> 'document' ->> 'id')::uuid from t_claim)$q$,
    '42501',
    '%provenance%'
);
select pg_temp.chk('05 finishing the upload records a grant that names the score', $q$
    select public.finish_library_starter((select (payload -> 'document' ->> 'id')::uuid from t_claim))
$q$);

select pg_temp.as_server();
select pg_temp.chk('06 the grant says seeded', $q$
    select outcome = 'seeded'
       and document_id = public.library_starter_document_id(pg_temp.u(1))
    from public.library_starter_grants
    where user_id = pg_temp.u(1)
$q$);

select pg_temp.as_user(1);
delete from public.documents where id = (select (payload -> 'document' ->> 'id')::uuid from t_claim);
select pg_temp.chk('07 after the teacher deletes it, claim does not create another', $q$
    select public.claim_library_starter() ->> 'action' = 'noop'
$q$);

select pg_temp.as_server();
select pg_temp.chk('07b the score is gone and the grant remains', $q$
    select not exists (select 1 from public.documents where owner_id = pg_temp.u(1))
       and exists (
           select 1 from public.library_starter_grants
           where user_id = pg_temp.u(1) and outcome = 'seeded'
       )
$q$);

select pg_temp.as_user(2);
select pg_temp.chk('08 a library that already has a score is not offered another', $q$
    select public.claim_library_starter() ->> 'action' = 'noop'
$q$);
delete from public.documents where owner_id = pg_temp.u(2);
select pg_temp.chk('09 emptying that library later still does not add the starter', $q$
    select public.claim_library_starter() ->> 'action' = 'noop'
$q$);

select pg_temp.as_server();
select pg_temp.chk('09b that account was skipped and has no starter row', $q$
    select exists (
           select 1 from public.library_starter_grants
           where user_id = pg_temp.u(2) and outcome = 'skipped' and document_id is null
       )
       and not exists (
           select 1 from public.documents where id = public.library_starter_document_id(pg_temp.u(2))
       )
$q$);

select pg_temp.as_user(3);
select pg_temp.chk('10 a student account, which cannot hold a cloud score, is skipped', $q$
    select public.claim_library_starter() ->> 'action' = 'noop'
$q$);

select pg_temp.as_server();
select pg_temp.chk('10b the student has no score and a skipped grant', $q$
    select not exists (select 1 from public.documents where owner_id = pg_temp.u(3))
       and exists (
           select 1 from public.library_starter_grants
           where user_id = pg_temp.u(3) and outcome = 'skipped'
       )
$q$);

select pg_temp.as_anonymous(4);
select pg_temp.chk('11 an anonymous session is left undecided', $q$
    select public.claim_library_starter() ->> 'action' = 'noop'
$q$);

select pg_temp.as_server();
select pg_temp.chk('11b no grant was written for the anonymous session', $q$
    select not exists (select 1 from public.library_starter_grants where user_id = pg_temp.u(4))
$q$);

select pg_temp.as_user(5);
select pg_temp.chk('12 finish before the score exists does not lock the account out', $q$
    select public.finish_library_starter((select id from t_ids where name = 'u5')) = false
$q$);

select pg_temp.as_server();
select pg_temp.chk('12b that account can still be offered the starter', $q$
    select not exists (select 1 from public.library_starter_grants where user_id = pg_temp.u(5))
$q$);

select pg_temp.as_user(5);
select pg_temp.chk('12c claim still offers it', $q$
    select public.claim_library_starter() ->> 'action' = 'seed'
$q$);
select pg_temp.as_server();
select pg_temp.chk('12d that offer created one score', $q$
    select (select count(*) from public.documents where owner_id = pg_temp.u(5)) = 1
$q$);

select pg_temp.as_user(1);
select pg_temp.refused(
    '13 finish refuses an id that is not this account''s starter',
    $q$select public.finish_library_starter('00000000-0000-4000-8000-000000000099')$q$,
    '42501',
    '%not the library starter%'
);

select pg_temp.as_server();
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
