-- Same transaction, same mirror, same limit. No changes to the functions.
begin isolation level repeatable read read only;
set local statement_timeout = '20s';
select :'HOST' = '127.0.0.1' and :'PORT' = '54422' and current_database() = 'postgres'
  and (select count(*) from public.documents where id::text like 'bb328f00-0000-4000-8000-%') = 100
  and (select count(*) from public.imslp_works) = 244670
  as local_fixture \gset
\if :local_fixture
\else
  \echo 'Refusing to run outside the local performance fixture.'
  \quit
\endif
select current_setting('max_parallel_workers_per_gather') as workers \gset
-- One statement per path and query so PL/pgSQL can choose a plan as in
-- repeated requests. Alternate which path goes first within each pair.
with runs as (
  select method, cfg, ordinal, trial, term, pos, plan, workers
  from (values ('default', 1, 'auto', :'workers'), ('custom', 2, 'force_custom_plan', :'workers'),
       ('generic', 3, 'force_generic_plan', :'workers'), ('serial', 4, 'force_custom_plan', '0'))
       as scenario(cfg, ordinal, plan, workers)
  cross join generate_series(1,4) trial
  cross join unnest(array['sonata','Bach','Beethoven','nocturne','piano']) with ordinality as q(term,pos)
  cross join unnest(array['original','snapshot']) method
)
select format('set local plan_cache_mode = %L; set local max_parallel_workers_per_gather = %L;',plan,workers),
 format($body$
 select json_build_object('cfg',%L,'workers',%L,'trial',%s,'term',%L,'method',%L,'at',clock_timestamp(),'hits',%s)
 $body$, cfg, workers, trial, term, method,
 case when method = 'original' then
   format($sql$(select jsonb_agg(to_jsonb(h) - 'ordinality' order by h.ordinality)
    from public.imslp_search_works(array[%L],'{}',200) with ordinality h)$sql$,lower(term))
 else
   format($sql$public.imslp_search_snapshot(array['For piano','For piano (arr)','For keyboard',
    'For keyboard (arr)','For harpsichord','For harpsichord (arr)','For clavichord'],array[%L],'{}',200)->'hits'$sql$,lower(term))
 end)
from runs order by ordinal, trial, pos, case when method='snapshot' then trial%2 else 1-trial%2 end
\gexec
rollback;
