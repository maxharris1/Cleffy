-- Read-only. Verify the full published mirror against the checked-in snapshot.
with lists as (
  select category, count(*) as n, md5(string_agg(w.page_id::text,',' order by w.page_id)) as digest
    from public.imslp_works w cross join lateral unnest(w.categories) c(category)
    group by category
)
select s.category as cat, s.state, s.pages_done as pages, s.completed_at, coalesce(l.n,0) as n, l.digest
from public.imslp_category_sync s full join lists l using(category) order by cat;
