-- Collapse sequential PostgREST reads. Only the Edge functions may call these.
-- No new grants on the underlying tables, no cached authorization decisions.
create or replace function public.imslp_work_snapshot(p_key text)
returns jsonb language sql stable security invoker set search_path = '' as $$
    select jsonb_build_object(
        'canonical_title', w.canonical_title, 'fetched_at', w.fetched_at, 'editions', w.editions,
        'licenses', coalesce((
            select jsonb_agg(jsonb_build_object(
                'filename', l.filename, 'license_label', l.license_label,
                'restriction', l.restriction, 'eu_hosted', l.eu_hosted, 'fetched_at', l.fetched_at
            ))
            from public.imslp_file_licenses l
            where l.filename in (select e->>'filename' from jsonb_array_elements(w.editions) e)
        ), '[]'::jsonb)
    )
    from public.imslp_work_editions_cache w where w.cache_key = p_key;
$$;

-- Use the canonical name from the immutable cache, never the file name
-- supplied by the client. A sibling edition can have blocked the same hash.
-- This is a read-only precheck. The caller still inserts under RLS, the cap
-- trigger still applies, and the user client still signs the Storage URL.
create or replace function public.imslp_import_snapshot(p_file_id text, p_user uuid, p_document uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
    select jsonb_build_object(
        'entry', to_jsonb(c),
        'available', public.is_shared_imslp_pdf(c.storage_path),
        'license', to_jsonb(l),
        'taken', exists(select 1 from public.documents where id = p_document),
        'entitlements', public.get_entitlements(p_user)
    )
    from public.imslp_pdf_cache c
    left join public.imslp_file_licenses l on l.filename = c.filename
    where c.imslp_file_id = p_file_id;
$$;

revoke all on function public.imslp_work_snapshot(text),
    public.imslp_import_snapshot(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.imslp_work_snapshot(text),
    public.imslp_import_snapshot(text, uuid, uuid) to service_role;

-- Check category coverage and search the same MVCC snapshot. Never treat
-- missing category data as a negative match or run FTS for an incomplete index.
create or replace function public.imslp_search_snapshot(
    p_categories text[], p_tokens text[], p_alias_titles text[], p_limit int
)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
    missing text[] := public.imslp_index_ready(p_categories);
    hits jsonb := '[]'::jsonb;
begin
    if cardinality(missing) = 0 then
        select coalesce(jsonb_agg(to_jsonb(w) - 'ordinality' order by w.ordinality), '[]'::jsonb)
        into hits from public.imslp_search_works(p_tokens, p_alias_titles, p_limit) with ordinality w;
    end if;
    return jsonb_build_object('missing', missing, 'hits', hits);
end;
$$;
revoke all on function public.imslp_search_snapshot(text[], text[], text[], int) from public, anon, authenticated;
grant execute on function public.imslp_search_snapshot(text[], text[], text[], int) to service_role;
