-- storage_owner_bytes() (20270109120000): one index probe a folder and bucket,
-- and the same total as before. LOCAL STACK or CI only. One transaction,
-- ROLLED BACK; the last line is `failures | total`.
--
-- The totals are checked against figures written out here and against a count
-- that groups storage.objects by its folder text, which shares no range or
-- index with the function. The plan check explains the function's own body,
-- because EXPLAIN of a definer call shows only a Result.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('5a110000-0c11-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;

-- 1 owns 10 (live), 11 (archived), 12 (no files) and 13 (deleted below, files
-- left behind); 2 owns 20; 3 owns nothing. The triggers are off while the
-- fixtures go in: some of these rows no client can write.
insert into auth.users (id, email)
select pg_temp.u(n), 'owner-bytes-' || n || '@storage.test' from generate_series(1, 3) n;
set local session_replication_role = replica;
insert into public.documents (id, owner_id, title, storage_path, archived_at, archived_reason)
select pg_temp.u(d), pg_temp.u(o), 'S' || d, pg_temp.u(d)::text || '/original.pdf', a, case when a is not null then 'owner' end
from (values (10, 1, null), (11, 1, now()), (12, 1, null), (20, 2, null)) v (d, o, a);
insert into public.document_storage_cleanup (document_id, owner_id, storage_path) values
(pg_temp.u(13), pg_temp.u(1), pg_temp.u(13)::text || '/original.pdf'),
-- A tombstone for a score that still lives counts for its owner, once.
(pg_temp.u(10), pg_temp.u(1), pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(20), pg_temp.u(1), pg_temp.u(20)::text || '/original.pdf');

insert into storage.objects (bucket_id, name, metadata)
select b, pg_temp.u(d)::text || f, m::jsonb from (values
    ('scores', 10, '/original.pdf', '{"size": 1}'),
    ('scores', 10, '/pre-import-original.pdf', '{"size": 20}'),
    ('thumbnails', 10, '/0.jpg', '{"size": 300}'),
    ('thumbnails', 10, '/1.jpg', '{"size": 4000}'),
    ('scores', 11, '/original.pdf', '{"size": 50000}'),
    ('scores', 13, '/original.pdf', '{"size": 600000}'),
    ('thumbnails', 13, '/0.jpg', '{"size": 7000000}'),
    -- Counted, at 0.
    ('scores', 10, '/zero.pdf', '{"size": 0}'),
    ('scores', 10, '/none.pdf', null),
    ('scores', 10, '/unsized.pdf', '{"mimetype": "application/pdf"}'),
    ('scores', 10, '/junk.pdf', '{"size": "junk"}'),
    -- Not in the folder, or not in a counted bucket.
    ('scores', 10, '', '{"size": 80000000}'),
    ('scores', 10, '.pdf', '{"size": 80000000}'),
    ('scores', 10, '0', '{"size": 80000000}'),
    ('scores', 10, '0/original.pdf', '{"size": 80000000}'),
    ('owner-bytes-other', 10, '/original.pdf', '{"size": 80000000}'),
    ('scores', 20, '/original.pdf', '{"size": 9}')
) v (b, d, f, m);

select pg_temp.chk('01 both buckets, archived and awaiting-cleanup scores, and every object of a folder count once', $q$
    select public.storage_owner_bytes (pg_temp.u(1)) = 7654321$q$);
select pg_temp.chk('02 a score with no files adds nothing, and one with only a PDF counts it', $q$
    select public.storage_owner_bytes (pg_temp.u(2)) = 9$q$);
select pg_temp.chk('03 an owner with nothing, an unknown one and no one have 0, not null', $q$
    select public.storage_owner_bytes (pg_temp.u(3)) = 0
       and public.storage_owner_bytes (pg_temp.u(99)) = 0
       and public.storage_owner_bytes (null) = 0$q$);
select pg_temp.chk('04 every owner here agrees with a count by folder text', $q$
    with folders as (
        select d.id, d.owner_id from public.documents d
        union
        select c.document_id, c.owner_id from public.document_storage_cleanup c
        where not exists (select 1 from public.documents d where d.id = c.document_id)
    ), bytes as (
        select split_part(o.name, '/', 1) as folder, sum(public.storage_object_size (o.metadata)) as n
        from storage.objects o
        where o.bucket_id in ('scores', 'thumbnails') and strpos(o.name, '/') > 0
        group by 1
    ), owners as (
        select f.owner_id, coalesce(sum(b.n), 0) as n
        from folders f left join bytes b on b.folder = f.id::text
        where f.owner_id in (pg_temp.u(1), pg_temp.u(2))
        group by 1
    )
    select count(*) = 2 and bool_and(public.storage_owner_bytes (owner_id) = n) from owners$q$);

-- Other people's files. With only the few above, reading a whole bucket costs
-- the planner as little as finding a folder in it, and it may pick either.
insert into storage.objects (bucket_id, name, metadata)
select b, gen_random_uuid()::text || '/original.pdf', '{"size": 1}'
from generate_series(1, 2000), unnest(array['scores', 'thumbnails']) b;

-- No time limit: with sequential scans discouraged, the old join still read
-- storage.objects with no constant bucket in the index condition.
set local enable_seqscan = off;
set local enable_bitmapscan = off;
set local plan_cache_mode = force_generic_plan;
create temp table t_conds (cond text);
do $proof$
declare
    v_body text;
    v_plan jsonb;
begin
    select replace(rtrim(prosrc, E' \r\n\t;'), 'p_owner', '$1') into strict v_body
    from pg_proc where oid = 'public.storage_owner_bytes(uuid)'::regprocedure;
    execute 'prepare owner_bytes_probe (uuid) as ' || v_body;
    execute format('explain (format json) execute owner_bytes_probe (%L)', pg_temp.u(1)) into v_plan;
    insert into t_conds
    select n ->> 'Index Cond' from jsonb_path_query(v_plan, 'strict $.**{0 to last} ? (@."Relation Name" == "objects")') n;
end
$proof$;
select pg_temp.chk('05 each bucket''s read of storage.objects is bound by the bucket and the folder', $q$
    select count(*) = 2
       and count(*) filter (where cond like '%bucket_id = ''scores''%') = 1
       and count(*) filter (where cond like '%bucket_id = ''thumbnails''%') = 1
       and bool_and(cond like '%name%>=%' and cond like '%name%<%')
    from t_conds$q$);
select pg_temp.chk('06 it is still a stable definer function on the public path, for the service role only', $q$
    select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public']
       and p.proowner = 'postgres'::regrole and p.prorettype = 'bigint'::regtype
       and has_function_privilege('service_role', p.oid, 'execute')
       and not has_function_privilege('authenticated', p.oid, 'execute')
       and not has_function_privilege('anon', p.oid, 'execute')
    from pg_proc p where p.oid = 'public.storage_owner_bytes(uuid)'::regprocedure$q$);

select name, ok, coalesce(detail, '') from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
