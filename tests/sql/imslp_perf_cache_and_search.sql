-- IMSLP performance layer proof (20261207120000_imslp_perf_cache_and_search.sql).
-- LOCAL STACK only. One transaction, ROLLED BACK; last line is `failures | total`.
\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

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

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

-- 1. Schema, index, RLS and grants
select pg_temp.chk('01 imslp_works_fts_gin GIN index exists on public.imslp_works', $q$
    select exists (
        select 1
        from pg_indexes
        where schemaname = 'public'
          and tablename = 'imslp_works'
          and indexname = 'imslp_works_fts_gin'
          and indexdef ilike '%using gin%'
    )$q$);

select pg_temp.chk('02 imslp_work_editions_cache ACL names postgres and service_role only', $q$
    select (
        select array_agg(distinct g order by g)
        from (
            select (aclexplode(c.relacl)).grantee::regrole::text as g
            from pg_class c
            where c.oid = 'public.imslp_work_editions_cache'::regclass
        ) a
    ) = array['postgres', 'service_role']$q$);

select pg_temp.chk('03 imslp_work_editions_cache has RLS enabled and no client policies', $q$
    select (select relrowsecurity from pg_class where oid = 'public.imslp_work_editions_cache'::regclass)
       and not exists (select 1 from pg_policy where polrelid = 'public.imslp_work_editions_cache'::regclass)$q$);

select pg_temp.chk('04 imslp_search_works is executable by service_role only', $q$
    select has_function_privilege('service_role', 'public.imslp_search_works(text[], text[], integer)', 'execute')
       and not has_function_privilege('anon', 'public.imslp_search_works(text[], text[], integer)', 'execute')
       and not has_function_privilege('authenticated', 'public.imslp_search_works(text[], text[], integer)', 'execute')
       and not has_function_privilege('public', 'public.imslp_search_works(text[], text[], integer)', 'execute')$q$);

-- 2. Client roles are refused
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
select pg_temp.refused('05 authenticated cannot read imslp_work_editions_cache', $q$
    select count(*) from public.imslp_work_editions_cache$q$, '42501');
select pg_temp.refused('06 authenticated cannot execute imslp_search_works', $q$
    select count(*) from public.imslp_search_works(array['chopin'], '{}'::text[], 10)$q$, '42501');
reset role;

set local role anon;
select pg_temp.refused('07 anon cannot read imslp_work_editions_cache', $q$
    select count(*) from public.imslp_work_editions_cache$q$, '42501');
select pg_temp.refused('08 anon cannot execute imslp_search_works', $q$
    select count(*) from public.imslp_search_works(array['chopin'], '{}'::text[], 10)$q$, '42501');
reset role;

-- 3. Functional behavior as service_role
insert into public.imslp_works (page_title, page_id, categories, touched)
values
    ('__perf_Nocturnes,_Op.9_(Chopin,_Frédéric)', 9900001, array['Scores', 'For piano', 'Nocturnes'], now()),
    ('__perf_Nocturnes,_Op.27_(Chopin,_Frédéric)', 9900002, array['Scores', 'For piano', 'Nocturnes'], now()),
    ('__perf_Suite_bergamasque_(Debussy,_Claude)', 9900003, array['Scores', 'For piano'], now()),
    ('__perf_Symphony_No.9_(Dvořák,_Antonín)', 9900004, array['Scores', 'For orchestra'], now())
on conflict (page_id) do update set page_title = excluded.page_title, categories = excluded.categories;

set local role service_role;

select pg_temp.chk('09 service_role accent-folded FTS matches Frédéric (Op.9) and Dvořák (No.9) without accents', $q$
    select exists (
        select 1 from public.imslp_search_works(array['chopin', 'frederic', 'op.9'], '{}'::text[], 20)
        where page_title = '__perf_Nocturnes,_Op.9_(Chopin,_Frédéric)'
    ) and exists (
        select 1 from public.imslp_search_works(array['dvorak', 'antonin', 'symphony', '9'], '{}'::text[], 20)
        where page_title = '__perf_Symphony_No.9_(Dvořák,_Antonín)'
    )$q$);

select pg_temp.chk('10 prefix matching finds partial tokens (noct + chopi)', $q$
    select count(*) >= 2
    from public.imslp_search_works(array['noct', 'chopi'], '{}'::text[], 20)
    where page_title like '__perf_Nocturnes%'$q$);

select pg_temp.chk('11 alias titles rank first and deduplicate with FTS matches', $q$
    with rows as (
        select page_title, row_number() over () as rn
        from public.imslp_search_works(
            array['chopin', 'nocturne'],
            array['__perf_Suite_bergamasque_(Debussy,_Claude)', '__perf_Nocturnes,_Op.9_(Chopin,_Frédéric)'],
            20
        )
    )
    select (select count(*) from rows where page_title = '__perf_Nocturnes,_Op.9_(Chopin,_Frédéric)') = 1
       and (select min(rn) from rows where page_title = '__perf_Suite_bergamasque_(Debussy,_Claude)') <= 2$q$);

select pg_temp.chk('12 empty or punctuation-only tokens return 0 rows cleanly without error', $q$
    select (select count(*) from public.imslp_search_works(array['', '---', '!!!'], '{}'::text[], 10)) = 0$q$);

select pg_temp.chk('13 service_role can upsert and read imslp_work_editions_cache', $q$
    with ins as (
        insert into public.imslp_work_editions_cache (cache_key, canonical_title, editions, credits)
        values (
            '__perf_work_key',
            '__perf_Nocturnes,_Op.9_(Chopin,_Frédéric)',
            '[{"fileName":"PMLP02312-Chopin.pdf","size":12345}]'::jsonb,
            '{"PMLP02312-Chopin.pdf":{"editor":"Mikuli"}}'::jsonb
        )
        on conflict (cache_key) do update
            set editions = excluded.editions,
                credits = excluded.credits,
                fetched_at = now()
        returning cache_key, jsonb_array_length(editions) as n, credits->'PMLP02312-Chopin.pdf'->>'editor' as ed
    )
    select n = 1 and ed = 'Mikuli' from ins$q$);

select pg_temp.refused('14 editions check constraint rejects non-array jsonb', $q$
    insert into public.imslp_work_editions_cache (cache_key, canonical_title, editions)
    values ('__perf_bad', '__perf_bad', '{}'::jsonb)$q$, '23514');

reset role;

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
