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

-- Equal text ranks and lengths in reverse insertion order force both LIMITs
-- to make a deterministic choice. The alias must still beat all FTS rows.
insert into public.imslp_works(page_id, page_title, categories, touched)
select 9910000+i, 'cleffytie ' || lpad((40-i)::text,2,'0'), array['For piano'], now()
from generate_series(40,1,-1) i;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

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

-- Batched reads must preserve the visibility boundary and license checks.
select pg_temp.chk('15 snapshots are service-only invokers', $q$
    select count(*) = 6 and bool_and(not p.prosecdef
        and has_function_privilege('service_role', p.oid, 'execute')
        and not has_function_privilege('authenticated', p.oid, 'execute')
        and not has_function_privilege('anon', p.oid, 'execute'))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and
        p.proname in ('imslp_search_snapshot','imslp_work_snapshot','imslp_import_snapshot','imslp_import_preflight','imslp_search_preflight','imslp_import_admission')$q$);

select pg_temp.chk('16 no search candidates when any required category is missing', $q$
    select public.imslp_search_snapshot(array['__perf_missing'],array['perf'], '{}', 20)
        = '{"missing":["__perf_missing"],"hits":[]}'::jsonb$q$);
select pg_temp.chk('17 bundled candidates preserve original order and properties', $q$
    select public.imslp_search_snapshot('{}', array['perf','nocturnes'], '{}', 20)->'hits'
        = (select jsonb_agg(to_jsonb(w)) from public.imslp_search_works(array['perf','nocturnes'],'{}',20) w)$q$);

update public.imslp_work_editions_cache
set editions = '[{"filename":"__perf_test.pdf"},{"filename":"__perf_other.pdf"}]'::jsonb
where cache_key = '__perf_work_key';
insert into public.imslp_file_licenses (filename, work_title, license, license_label, downloadable)
values ('__perf_test.pdf', '__perf_work_key', 'pd', 'Public Domain', true);
select pg_temp.chk('18 metadata is independent of license coverage and omits credits', $q$
    select jsonb_array_length(s->'editions') = 2 and jsonb_array_length(s->'licenses') = 1
        and s #>> '{licenses,0,filename}' = '__perf_test.pdf' and not (s ? 'credits')
    from public.imslp_work_snapshot('__perf_work_key') s$q$);

insert into public.imslp_pdf_cache (imslp_file_id, filename, sha256, storage_path, size, work_title, provenance)
values ('__perf_id', '__perf_test.pdf', repeat('e',64), '00000000-0000-0000-0000-000000000000/' || repeat('e',64) || '.pdf', 256, '__perf_work_key', '{}');
select pg_temp.chk('19 lookup by edition ID joins the actual file license', $q$
    select s->>'available' = 'true' and s #>> '{license,filename}' = '__perf_test.pdf'
        and s #>> '{license,downloadable}' = 'true' and s->>'taken' = 'false'
    from public.imslp_import_snapshot('__perf_id', gen_random_uuid(), gen_random_uuid()) s$q$);
update public.imslp_file_licenses set downloadable = false where filename = '__perf_test.pdf';
insert into public.imslp_pdf_cache (imslp_file_id, filename, sha256, storage_path, size, work_title, provenance, blocked_at)
select '__perf_sibling','__perf_other.pdf',sha256,storage_path,size,work_title,provenance,now()
from public.imslp_pdf_cache where imslp_file_id = '__perf_id';
select pg_temp.chk('20 sibling blocks and license changes take effect on the next read', $q$
    select s->>'available' = 'false' and s #>> '{license,downloadable}' = 'false'
    from public.imslp_import_snapshot('__perf_id', gen_random_uuid(), gen_random_uuid()) s$q$);
select pg_temp.chk('21 misses stay distinct from blocked hits', $q$
    select public.imslp_import_snapshot('__perf_absent', gen_random_uuid(), gen_random_uuid()) is null
        and public.imslp_work_snapshot('__perf_absent') is null$q$);

select pg_temp.chk('22 tied candidates keep ascending IDs across the cutoff', $q$
    select array_agg(page_id order by ordinality) = array[9910001,9910002,9910003]
    from public.imslp_search_works(array['cleffytie'], '{}', 3) with ordinality$q$);
select pg_temp.chk('23 aliases outrank ties without appearing twice', $q$
    select array_agg((item->>'page_id')::int order by ordinality) = array[9910040,9910001,9910002]
    from jsonb_array_elements(public.imslp_search_snapshot('{}', array['cleffytie'], array['cleffytie 00'],3)->'hits')
    with ordinality as t(item, ordinality)$q$);
-- Service-role invocation against a blocked hit, a legacy reservation and
-- an account whose deletion is underway. Every fixture is rolled back.
select pg_temp.chk('24 preflight keeps the shared takedown and license lookup', $q$
    select s #>> '{rate,ok}' = 'true' and s->>'pending' = 'false'
        and s #>> '{snapshot,available}' = 'false' and s #>> '{snapshot,license,downloadable}' = 'false'
    from public.imslp_import_preflight('bb328f70-0000-4000-8000-000000000001',1,'__perf_id',gen_random_uuid()) s$q$);
select pg_temp.chk('25 legacy path sees the same caller reservation', $q$
    select public.check_edge_rate_limit('download:user:bb328f70-0000-4000-8000-000000000001',1,60000)->>'ok' = 'false'$q$);
select pg_temp.chk('26 caller limit denies before reading deletion or cache', $q$
    select s #>> '{rate,ok}' = 'false' and (s #>> '{rate,retryAfterSec}')::int > 0
        and not (s ? 'pending') and not (s ? 'snapshot')
    from public.imslp_import_preflight('bb328f70-0000-4000-8000-000000000001',1,'__perf_id',gen_random_uuid()) s$q$);
select pg_temp.chk('27 empty cache has an explicit null snapshot', $q$
    select s #>> '{rate,ok}' = 'true' and s->>'pending' = 'false' and s->'snapshot' = 'null'::jsonb
    from public.imslp_import_preflight(gen_random_uuid(),1,'__perf_absent',gen_random_uuid()) s$q$);
reset role;
insert into auth.users (id, email) values ('bb328f70-0000-4000-8000-000000000002','perf-deletion@example.invalid');
insert into public.account_deletions(user_id,started_at,destructive_started_at)
values ('bb328f70-0000-4000-8000-000000000002',now(),now());
set local role service_role;
select pg_temp.chk('28 pending deletion consumes the request and stops before snapshot', $q$
    select s #>> '{rate,ok}' = 'true' and s->>'pending' = 'true' and not (s ? 'snapshot')
    from public.imslp_import_preflight('bb328f70-0000-4000-8000-000000000002',1,'__perf_id',gen_random_uuid()) s$q$);
reset role;

select pg_temp.chk('29 search preflight preserves the ordered snapshot including alias tie breaks', $q$
    select s #>> '{rate,ok}' = 'true' and s->'snapshot'
        = public.imslp_search_snapshot('{}', array['cleffytie'], array['cleffytie 00'], 3)
    from public.imslp_search_preflight('__perf_search', '{}', array['cleffytie'], array['cleffytie 00'], 3) s$q$);
select pg_temp.chk('30 legacy gate observes exactly one search reservation', $q$
    select (public.check_edge_rate_limit('search:__perf_search', 1, 60000)->>'ok') = 'false'$q$);
select pg_temp.chk('31 incomplete coverage is a successful read with no hits', $q$
    select s->'snapshot' = '{"missing":["__perf_missing"],"hits":[]}'::jsonb
    from public.imslp_search_preflight('__perf_search', array['__perf_missing'], array['cleffytie'], '{}', 3) s$q$);
-- Two reservations above. Fill the remaining 38 slots using the legacy path.
select pg_temp.chk('32 old and new callers share the 40 request window', $q$
    select bool_and((public.check_edge_rate_limit('search:__perf_search',40,60000)->>'ok')::boolean)
    from generate_series(1,38)$q$);
select pg_temp.chk('33 a full search bucket returns retry time and no catalog', $q$
    select s #>> '{rate,ok}' = 'false' and (s #>> '{rate,retryAfterSec}')::int between 1 and 60
        and not (s ? 'snapshot')
    from public.imslp_search_preflight('__perf_search', '{}', array['cleffytie'], '{}', 3) s$q$);

set local role service_role;
select pg_temp.chk('34 missing identity denied before reservation', $q$
    select public.imslp_import_admission(null,1,'__perf_id',gen_random_uuid()) = '{"eligible":false}'::jsonb$q$);
select pg_temp.chk('35 admission preserves a blocked original', $q$
    select s->>'eligible' = 'true' and s #>> '{preflight,rate,ok}' = 'true'
        and s #>> '{preflight,snapshot,available}' = 'false'
    from public.imslp_import_admission('bb328f70-0000-4000-8000-000000000003',1,'__perf_id',gen_random_uuid()) s$q$);
select pg_temp.chk('36 admission shares exactly the legacy bucket', $q$
    select s #>> '{rate,ok}' = 'false' and not (s ? 'snapshot')
    from public.imslp_import_preflight('bb328f70-0000-4000-8000-000000000003',1,'__perf_id',gen_random_uuid()) s$q$);
reset role;

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
