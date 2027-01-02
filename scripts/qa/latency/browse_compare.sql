-- Run only via browse_local.sh. Compare ordered rows, timestamps and totals,
-- retaining genuine empty pages in the comparison.
select md5(prosrc) from pg_proc where proname='imslp_browse_works';
with cases(key,g) as (
    values
        ('piano', '[["For piano","For piano (arr)","For keyboard","For keyboard (arr)","For harpsichord","For harpsichord (arr)","For clavichord"]]'::jsonb),
        ('era', '[["Romantic"]]'),
        ('modern', '[["Modern"]]'),
        ('chopin', '[["Chopin, Frédéric"]]'),
        ('instruments', '[["For cello","For violin","For violin (arr)"]]'),
        ('empty', '[]'),
        ('or', '[["For violin","For piano"],["Baroque","Classical"]]'),
        ('miss', '[["No such category"]]'),
        ('three', '[["For piano"],["Sonatas"],["Romantic"]]')
),
groups as (
    select key, g from cases
    union all
    select 'piano+' || c.key, p.g || c.g
    from cases p, cases c
    where p.key = 'piano' and c.key in ('chopin','era','modern')
),
runs as (
    select key, g, s, o, array(select jsonb_array_elements_text(:'popular'::jsonb)) as pop
    from groups
    cross join unnest(array['relevance','title','recent']) s
    cross join unnest(array[0,100]) o
)
select key, s, o,
    (select jsonb_agg(to_jsonb(a) order by ordinality)
     from public.original_browse(g,s,100,o,pop) with ordinality a)
    is not distinct from
    (select jsonb_agg(to_jsonb(b) order by ordinality)
     from public.imslp_browse_works(g,s,100,o,pop) with ordinality b)
from runs order by key, s, o;
