-- Filter-only chip browsing. Reuse the live category GIN index, including
-- for a generic plan with bound arguments. No new index or snapshot to sync.
create or replace function public.imslp_browse_works (
    groups jsonb,
    sort text,
    lim int,
    off int,
    popular_titles text[] default '{}'::text[],
    title_filters text[] default '{}'::text[]
)
returns table (
    page_title text,
    page_id int,
    touched timestamptz,
    total bigint
)
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
    with bounds as (
        select
            case
                when sort in ('title', 'recent', 'relevance') then sort
                else 'relevance'
            end as sort_key,
            least(greatest(coalesce(lim, 50), 1), 300) as page_lim,
            greatest(coalesce(off, 0), 0) as page_off,
            coalesce(title_filters, '{}'::text[]) as filters
    ),
    group_arrays as (
        -- Prefer short lists of alternatives for the two index probes.
        select array_agg(cat.value) as cats,
               row_number() over (order by count(*), g.ordinality) as pos
        from jsonb_array_elements(coalesce(groups, '[]'::jsonb)) with ordinality as g (value, ordinality)
        cross join lateral jsonb_array_elements_text(g.value) as cat (value)
        where jsonb_typeof(g.value) = 'array'
        group by g.ordinality
    ),
    matched as (
        select w.page_title, w.page_id, w.touched
        from public.imslp_works w
        cross join bounds b
        -- Most requests use Piano plus one filter. Expose both overlaps to
        -- GIN so it can intersect their bitmaps before visiting heap rows.
        -- One group reuses the same probe. No groups yield NULL and no hits.
        where w.categories && (select cats from group_arrays where pos = 1)
          and w.categories && (select cats from group_arrays where pos <= 2 order by pos desc limit 1)
          and not exists (
              select 1
              from group_arrays ga
              where ga.pos > 2 and not (w.categories && ga.cats)
          )
          and (
              cardinality(b.filters) = 0
              or exists (
                  select 1
                  from unnest(b.filters) as f (pattern)
                  where w.page_title ~* f.pattern
              )
          )
    ),
    ordered as (
        select
            m.page_title,
            m.page_id,
            m.touched,
            count(*) over () as total,
            -- Build membership once instead of walking the list per work.
            m.page_title in (select unnest(popular_titles)) as is_popular
        from matched m
    )
    select
        o.page_title,
        o.page_id,
        o.touched,
        o.total
    from ordered o
    cross join bounds b
    order by
        case when b.sort_key = 'recent' then o.touched end desc nulls last,
        case when b.sort_key = 'relevance' then o.is_popular end desc,
        case when b.sort_key = 'relevance' then char_length(o.page_title) end asc,
        o.page_title asc
    limit (select page_lim from bounds)
    offset (select page_off from bounds);
$$;


revoke all on function public.imslp_browse_works (jsonb, text, int, int, text[], text[]) from public, anon, authenticated;
grant execute on function public.imslp_browse_works (jsonb, text, int, int, text[], text[]) to service_role;
