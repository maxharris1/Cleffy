-- Run with psql -XqAt -v ON_ERROR_STOP=1 on the disposable loopback DB only.
-- Two alternate definitions are exercised in the same transaction, then rolled back.
select :'HOST' = '127.0.0.1' and :'PORT' = '54422' and current_database() = 'postgres'
  and (select count(*) from public.documents where id::text like 'bb328f00-0000-4000-8000-%') = 100
  as local_fixture \gset
\if :local_fixture
\else
  \echo 'Refusing to run outside the local performance fixture.'
  \quit
\endif
begin;
set local lock_timeout = '1s';
set local statement_timeout = '45s';
create temporary table trials (
  variant text, run int, query text, ms numeric, n int, fingerprint text, piano int, sampled timestamptz
);
create function pg_temp.benchmark(label text, repetitions int) returns void language plpgsql as $bench$
declare
 q text;
 t timestamptz;
 ids integer[];
 keyboards int;
 v_categories text[] := array['For piano','For piano (arr)','For keyboard','For keyboard (arr)','For harpsichord','For harpsichord (arr)','For clavichord'];
begin
 for i in 1..repetitions loop
  foreach q in array array['bach','sonata','piano','nocturne','moonlight','fur elise','bwv 846','liszt transcendental'] loop
   t := clock_timestamp();
   if label = 'snapshot' then
    select array_agg((h->>'page_id')::integer), count(*) filter (where h->'categories' ?| v_categories)
    into ids,keyboards from jsonb_array_elements(public.imslp_search_snapshot(v_categories,string_to_array(q,' '),'{}',200)->'hits') h;
   else
    select array_agg(w.page_id), count(*) filter (where w.categories && v_categories)
    into ids,keyboards from public.imslp_search_works(string_to_array(q,' '),'{}',200) w;
   end if;
   insert into trials values(label,i,q,round(extract(epoch from clock_timestamp()-t)*1000,2),cardinality(ids),md5(ids::text),keyboards,t);
  end loop;
 end loop;
end;
$bench$;
select pg_temp.benchmark('original',10);
select pg_temp.benchmark('snapshot',10);
-- Isolate tie-breaking from the vector change. Reuse the existing body so
-- normalization and category semantics cannot accidentally diverge.
do $tie$
declare body text := pg_get_functiondef('public.imslp_search_works(text[],text[],integer)'::regprocedure);
begin
 execute replace(replace(body,'char_length(w.page_title) asc','char_length(w.page_title) asc, w.page_id asc'),
                    'char_length(c.page_title) asc','char_length(c.page_title) asc, c.page_id asc');
end;
$tie$;
select pg_temp.benchmark('tie',10);
create temporary table sizes as select pg_total_relation_size('public.imslp_works') as bytes, clock_timestamp() as started;
-- Trial only. Supplied 20261217001105_imslp_stored_search_terms.sql.
-- Ranking used to rebuild tsvectors for every prefix match, even with the
-- GIN expression index. Store exactly that vector and reuse it for ranking.
-- One table rewrite on first install. Schedule off-peak and fail promptly
-- if a sync is using the mirror. The old index stays intact on failure.
do $migration$
begin
    if not exists (
        select from pg_attribute where attrelid = 'public.imslp_works'::regclass
            and attname = 'search_terms' and not attisdropped
    ) then
        lock table public.imslp_works in access exclusive mode nowait;
        drop index if exists public.imslp_works_fts_gin;
        alter table public.imslp_works add column search_terms tsvector generated always as (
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
        ) stored;
        create index if not exists imslp_works_fts_gin on public.imslp_works using gin (search_terms);
        analyze public.imslp_works;
    end if;
end;
$migration$;

-- Same aliases, tokenization, accent folding and limits. Break equal
-- rank/length ties before LIMIT so repeated broad queries stay stable.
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
security invoker
set search_path = ''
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
            ts_rank_cd(w.search_terms, v_tsquery) as rank_score,
            0 as source_priority
        from public.imslp_works w
        where v_tsquery is not null
          and w.search_terms @@ v_tsquery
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
select json_build_object('oldBytes',bytes,'newBytes',pg_total_relation_size('public.imslp_works'),
          'rewriteMs',round(extract(epoch from clock_timestamp()-started)*1000,2)) from sizes;
select pg_temp.benchmark('stored',10);
select row_to_json(t) from trials t order by sampled;
rollback;
