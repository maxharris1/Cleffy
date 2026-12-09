-- IMSLP performance layer:
-- 1. Accent-folded simple-FTS GIN index + RPC on public.imslp_works so typed
--    searches answer from the 244k-work local mirror in ~15 ms instead of
--    fanning out 2–14 live MediaWiki requests to imslp.org on every query.
-- 2. Server-side cache of parsed work-page editions and #fte:imslpfile credits
--    (public.imslp_work_editions_cache) so imslp-work avoids repeated wikitext
--    + imageinfo round-trips and imslp-download skips redundant credit scrapes.
--
-- Re-runnable (IF NOT EXISTS / CREATE OR REPLACE) and strictly service_role.

create index if not exists imslp_works_fts_gin
    on public.imslp_works
    using gin (
        to_tsvector(
            'simple',
            regexp_replace(
                translate(
                    lower(page_title),
                    'áàâäãåāéèêëēíìîïīóòôöõøōúùûüūñçýÿžšřčďťňłźż',
                    'aaaaaaaeeeeeiiiiiooooooouuuuuncyyzsrcdtnlzz'
                ),
                '[^a-z0-9]+',
                ' ',
                'g'
            )
        )
    );

create or replace function public.imslp_search_works (
    p_tokens text[],
    p_alias_titles text[] default '{}'::text[],
    p_limit int default 150
)
returns table (
    page_title text,
    page_id int,
    categories text[],
    touched timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_limit int := least(greatest(coalesce(p_limit, 150), 1), 300);
    v_aliases text[] := coalesce(p_alias_titles, '{}'::text[]);
    v_terms text[];
    v_tsquery tsquery;
begin
    select coalesce(array_agg(part || ':*'), '{}'::text[])
    into v_terms
    from (
        select distinct part
        from unnest(coalesce(p_tokens, '{}'::text[])) as tok,
             lateral regexp_split_to_table(
                 translate(
                     lower(coalesce(tok, '')),
                     'áàâäãåāéèêëēíìîïīóòôöõøōúùûüūñçýÿžšřčďťňłźż',
                     'aaaaaaaeeeeeiiiiiooooooouuuuuncyyzsrcdtnlzz'
                 ),
                 '[^a-z0-9]+'
             ) as part
        where char_length(part) > 0
    ) cleaned;

    if cardinality(v_terms) > 0 then
        v_tsquery := to_tsquery('simple', array_to_string(v_terms, ' & '));
    end if;

    if v_tsquery is null and cardinality(v_aliases) = 0 then
        return;
    end if;

    return query
    with fts_matches as (
        select
            w.page_title,
            w.page_id,
            w.categories,
            w.touched,
            ts_rank_cd(
                to_tsvector(
                    'simple',
                    regexp_replace(
                        translate(
                            lower(w.page_title),
                            'áàâäãåāéèêëēíìîïīóòôöõøōúùûüūñçýÿžšřčďťňłźż',
                            'aaaaaaaeeeeeiiiiiooooooouuuuuncyyzsrcdtnlzz'
                        ),
                        '[^a-z0-9]+',
                        ' ',
                        'g'
                    )
                ),
                v_tsquery
            ) as rank_score,
            0 as source_priority
        from public.imslp_works w
        where v_tsquery is not null
          and to_tsvector(
              'simple',
              regexp_replace(
                  translate(
                      lower(w.page_title),
                      'áàâäãåāéèêëēíìîïīóòôöõøōúùûüūñçýÿžšřčďťňłźż',
                      'aaaaaaaeeeeeiiiiiooooooouuuuuncyyzsrcdtnlzz'
                  ),
                  '[^a-z0-9]+',
                  ' ',
                  'g'
              )
          ) @@ v_tsquery
        order by rank_score desc, char_length(w.page_title) asc
        limit v_limit
    ),
    alias_matches as (
        select
            w.page_title,
            w.page_id,
            w.categories,
            w.touched,
            100.0::real as rank_score,
            1 as source_priority
        from public.imslp_works w
        where cardinality(v_aliases) > 0
          and w.page_title = any (v_aliases)
    ),
    combined as (
        select distinct on (c.page_title)
            c.page_title,
            c.page_id,
            c.categories,
            c.touched,
            c.rank_score,
            c.source_priority
        from (
            select * from alias_matches
            union all
            select * from fts_matches
        ) c
        order by c.page_title, c.source_priority desc, c.rank_score desc
    )
    select
        c.page_title,
        c.page_id,
        c.categories,
        c.touched
    from combined c
    order by c.source_priority desc, c.rank_score desc, char_length(c.page_title) asc
    limit v_limit;
end;
$$;

revoke all on function public.imslp_search_works (text[], text[], int) from public, anon, authenticated;
grant execute on function public.imslp_search_works (text[], text[], int) to service_role;

create table if not exists public.imslp_work_editions_cache (
    cache_key text primary key check (char_length(cache_key) between 1 and 600),
    canonical_title text not null check (char_length(canonical_title) between 1 and 600),
    editions jsonb not null check (jsonb_typeof(editions) = 'array'),
    credits jsonb not null default '{}'::jsonb check (jsonb_typeof(credits) = 'object'),
    fetched_at timestamptz not null default now()
);

create index if not exists imslp_work_editions_cache_canonical
    on public.imslp_work_editions_cache (canonical_title);

alter table public.imslp_work_editions_cache enable row level security;
revoke all on table public.imslp_work_editions_cache from public, anon, authenticated;
grant all on table public.imslp_work_editions_cache to service_role;
