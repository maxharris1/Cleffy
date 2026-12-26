-- Read-only comparison of the deployed candidate order and the snapshot wrapper.
-- Include the complete Piano filter after restoring coverage.
with terms as (
    select unnest(array['sonata','bach','beethoven','nocturne','piano']) as term
), candidates as (
    select term, 'direct' as source, h.page_id, h.ordinality
    from terms cross join lateral public.imslp_search_works(array[term],'{}',200) with ordinality h
    union all
    select term, 'snapshot', (v->>'page_id')::bigint, t.ordinality
    from terms cross join lateral jsonb_array_elements(
        public.imslp_search_snapshot(array['For piano','For piano (arr)']||array['For clavichord','For harpsichord','For harpsichord (arr)','For keyboard','For keyboard (arr)'],array[term],'{}',200)->'hits'
    ) with ordinality t(v,ordinality)
)
select term, source, count(*) as n, count(distinct page_id) as unique_count,
    md5(string_agg(page_id::text,',' order by ordinality)) as id_digest
from candidates group by term, source order by term, source;
