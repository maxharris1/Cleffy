-- Independently reconstruct the two sort keys for the changed 29-character
-- candidates using the installed full-text index expression.
begin read only;
set local statement_timeout = '10s';
select :'HOST' = '127.0.0.1' and :'PORT' = '54422' and current_database() = 'postgres'
  and (select count(*) from public.documents where id::text like 'bb328f00-0000-4000-8000-%') = 100
  and (select count(*) from public.imslp_works) = 244670
  as local_fixture \gset
\if :local_fixture
\else
  \echo 'Refusing to run outside the local performance fixture.'
  \quit
\endif
with terms as (
 select page_id, char_length(page_title) as len, to_tsvector(
  'simple', regexp_replace(translate(lower(page_title),
    'áàâäãåāéèêëēíìîïīóòôöõøōúùûüūñçýÿžšřčďťňłźż',
    'aaaaaaaeeeeeiiiiiooooooouuuuuncyyzsrcdtnlzz'), '[^a-z0-9]+', ' ', 'g')
 ) as vec
 from public.imslp_works where char_length(page_title)=29
), scores as (
 select term, page_id, len, ts_rank_cd(vec, to_tsquery('simple',term || ':*')) as rank_score
 from terms cross join unnest(array['sonata','piano']) term
 where vec @@ to_tsquery('simple', term || ':*')
)
select json_build_object('query', term, 'length', len, 'rank', rank_score, 'ids', array_agg(page_id order by page_id))
from scores group by term, len, rank_score order by term, len, rank_score;
rollback;
