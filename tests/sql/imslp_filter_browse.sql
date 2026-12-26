-- Local CI only. Exercise the actual definer function on disjoint fixture
-- categories, then explain its SQL body because EXPLAIN of a definer call
-- alone would show just a Function Scan.
\set ON_ERROR_STOP on
begin;
create temp table checks (name text primary key, ok boolean not null);
grant select, insert on checks to service_role;

insert into public.imslp_works(page_id, page_title, categories, touched) values
    (-79101, 'Alpha',   '{__test_piano,__test_form,__test_era}', '2024-01-01 00:00+00'),
    (-79102, 'Beta',    '{__test_keys,__test_form,__test_era}',  '2024-03-01 00:00+00'),
    (-79103, 'C',       '{__test_piano,__test_keys,__test_form}', null),
    (-79104, 'Delta',   '{__test_form,__test_era}',               '2024-02-01 00:00+00'),
    (-79105, 'Z popular','{__test_keys,__test_era}',              '2024-01-01 00:00+00');

insert into checks
select '01 only service role can browse among API roles',
    has_function_privilege('service_role', oid, 'execute')
    and not has_function_privilege('authenticated', oid, 'execute')
    and not has_function_privilege('anon', oid, 'execute')
from pg_proc
where oid = 'public.imslp_browse_works(jsonb,text,integer,integer,text[],text[])'::regprocedure;

set local role service_role;
insert into checks
select '02 alternatives and duplicates appear once, popular before length',
    array_agg(page_id order by ordinality) = array[-79105,-79103,-79102,-79101]
    and bool_and(total = 4)
from public.imslp_browse_works('[["__test_keys","__test_piano","__test_keys"]]', 'relevance', 10, 0,
                               array['Z popular','Z popular']) with ordinality
union all
select '03 two groups intersect, title order and total precede offset',
    count(*) = 1 and min(page_id) = -79102 and min(total) = 3
from public.imslp_browse_works('[["__test_piano","__test_keys"],["__test_form"]]', 'title', 1, 1)
union all
select '04 duplicate groups preserve matches and break date ties by title',
    array_agg(page_id order by ordinality) = array[-79102,-79101,-79105]
from public.imslp_browse_works('[["__test_keys","__test_piano"],["__test_era"],["__test_era"]]', 'recent', 10, 0) with ordinality
union all
select '05 empty groups do not broaden the browse',
    not exists (select from public.imslp_browse_works('[[],[]]', 'title', 10, 0))
    and not exists (select from public.imslp_browse_works(null, 'title', 10, 0))
    and not exists (select from public.imslp_browse_works('[["__test_piano"],["__no_category"]]', 'title', 10, 0))
union all
select '06 title regexes remain case insensitive alternatives, ignore empty group',
    array_agg(page_id order by ordinality) = array[-79101,-79104] and bool_and(total = 2)
from public.imslp_browse_works('[[],["__test_era"]]', 'title', 10, 0, null, array['^a','LTA$']) with ordinality
union all
select '07 clamp page bounds and fall back to relevance',
    count(*) = 1 and min(page_id) = -79103 and min(total) = 2
from public.imslp_browse_works('[["__test_piano"]]', 'unknown', 0, -2, null, null)
union all
select '08 recent excludes missing group members and sorts nulls last',
    array_agg(page_id order by ordinality) = array[-79102,-79101,-79103]
from public.imslp_browse_works('[["__test_form"],["__test_keys","__test_piano"]]', 'recent', 10, 0) with ordinality
union all
select '09 residual group can eliminate every candidate',
    not exists (select from public.imslp_browse_works(
        '[["__test_piano"],["__test_form"],["__no_category","__no_category_2"]]', 'title', 1, 0));
reset role;

-- Avoid machine-specific time limits. Even when a sequential scan is
-- discouraged, the old negative overlap cannot use the category index.
set local enable_seqscan = off;
do $proof$
declare
    body text;
    plan json;
begin
    select prosrc into strict body from pg_proc
    where oid = 'public.imslp_browse_works(jsonb,text,integer,integer,text[],text[])'::regprocedure;
    execute $explain$
        explain (format json)
        select hits.* from (values (
            '[["__test_piano","__test_keys"],["__test_form"]]'::jsonb,
            'relevance'::text, 100, 0, array['Z popular'], '{}'::text[]
        )) as args(groups, sort, lim, off, popular_titles, title_filters)
        cross join lateral (
    $explain$ || rtrim(body, E' \r\n\t;') || ') as hits' into plan;
    insert into checks values ('10 filter browse can probe the category index',
        plan::text like '%imslp_works_categories_gin%');
end
$proof$;

select name, ok, '' from checks order by name;
select count(*) filter (where not ok) as failures, count(*) as total from checks;
rollback;
