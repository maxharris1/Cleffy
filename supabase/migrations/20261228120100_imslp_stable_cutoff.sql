-- A parallel scan can return equal ranks and lengths in any order. Break
-- ties with the immutable primary key both before truncation and after the
-- alias union. Keep the original scores, category data, limits and grants.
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
        order by rank_score desc, char_length(w.page_title) asc, w.page_id asc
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
    order by c.source_priority desc, c.rank_score desc, char_length(c.page_title) asc, c.page_id asc
    limit v_limit;
end;
$$;

revoke all on function public.imslp_search_works (text[], text[], int) from public, anon, authenticated;
grant execute on function public.imslp_search_works (text[], text[], int) to service_role;
