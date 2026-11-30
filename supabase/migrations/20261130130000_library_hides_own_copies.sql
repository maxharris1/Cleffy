-- The teacher's library hides the copies they own (#345, part 5 of the #178
-- plan). assign_copies gives the teacher every copy it makes, as owner and
-- owner member, so without this each assignment would add a tile beside the
-- original until the next part brings a filter for them. A student still
-- lists the copy they were given: they are its member, not its owner.
--
-- Redefined from 20261130120000_assign_copies.sql with one more clause in
-- `visible`. Rerunnable.

create or replace function public.library_documents (
    p_sort text default 'recent',
    p_after_updated_at timestamptz default null,
    p_after_title text default null,
    p_after_id uuid default null,
    p_query text default null,
    p_tag_id uuid default null,
    p_favorites_only boolean default false,
    p_limit integer default 100
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_uid uuid := (select auth.uid());
    v_sort text := coalesce(p_sort, 'recent');
    v_limit int := least(greatest(coalesce(p_limit, 100), 1), 200);
    v_query text := nullif(btrim(coalesce(p_query, '')), '');
    v_pattern text;
    v_rows jsonb;
    v_count int;
    -- Once per call, not per row: about the caller only.
    v_revoked boolean := public.student_access_revoked ();
begin
    if v_uid is null then
        raise exception 'not authenticated' using errcode = '42501';
    end if;
    if v_sort not in ('recent', 'title') then
        raise exception 'unknown library sort: %', v_sort using errcode = '22023';
    end if;
    -- A half cursor would compare against null and silently return nothing.
    if p_after_id is not null
       and ((v_sort = 'recent' and p_after_updated_at is null)
            or (v_sort = 'title' and p_after_title is null)) then
        raise exception 'library cursor is incomplete' using errcode = '22023';
    end if;

    if v_query is not null then
        -- Titles are short; a pasted paragraph is not a search worth running.
        -- Escape ilike's own wildcards so "50%" or "op_1" match literally.
        v_pattern := '%'
            || replace(replace(replace(left(v_query, 200), '\', '\\'), '%', '\%'), '_', '\_')
            || '%';
    end if;

    with visible as (
        select
            d.id,
            d.owner_id,
            d.title,
            d.storage_path,
            d.page_count,
            d.content_rev,
            d.thumb_rev,
            d.created_at,
            d.updated_at,
            d.archived_at,
            d.copy_kind
        from public.documents d
        -- The caller's own scores (documents_owner_id_idx) and memberships
        -- (document_members_user), collected first and then looked up by
        -- primary key. Written as `= any (array(...))` rather than a join so
        -- the planner cannot turn it back into a scan: on a join it hashed the
        -- candidates and still read every row of documents to apply a title
        -- search, 31 ms where this takes 2.
        where d.id = any (array(
                select o.id
                from public.documents o
                where o.owner_id = v_uid
                union
                select m.document_id
                from public.document_members m
                where m.user_id = v_uid
                  and not v_revoked
            ))
          and (d.copy_kind is null or d.owner_id <> v_uid)
          and (v_pattern is null or d.title ilike v_pattern)
          -- Taken down (20261020150000): a restricted score lists for its owner
          -- only, a removed one for nobody — the same answer document_role() gives.
          and not exists (
                select 1
                from public.content_takedowns ct
                where ct.document_id = d.id
                  and ct.lifted_at is null
                  and (ct.action = 'remove' or d.owner_id <> v_uid)
            )
          and (
                p_tag_id is null
                or exists (
                    select 1
                    from public.document_tags dt
                    join public.library_tags t on t.id = dt.tag_id
                    where dt.document_id = d.id
                      and dt.tag_id = p_tag_id
                      and t.user_id = v_uid
                )
            )
          and (
                not coalesce(p_favorites_only, false)
                or exists (
                    select 1
                    from public.document_favorites f
                    where f.document_id = d.id
                      and f.user_id = v_uid
                )
            )
          and (
                p_after_id is null
                or (v_sort = 'recent' and (d.updated_at, d.id) < (p_after_updated_at, p_after_id))
                or (v_sort = 'title' and (lower(d.title), d.id) > (lower(p_after_title), p_after_id))
            )
    ),
    ordered as (
        select
            v.*,
            row_number() over (
                order by
                    case when v_sort = 'title' then lower(v.title) end asc,
                    case when v_sort = 'title' then v.id end asc,
                    case when v_sort = 'recent' then v.updated_at end desc,
                    case when v_sort = 'recent' then v.id end desc
            ) as rn
        from visible v
    ),
    page as (
        select * from ordered where rn <= v_limit + 1
    )
    select
        coalesce(
            (select jsonb_agg(to_jsonb(p) - 'rn' order by p.rn) from page p where p.rn <= v_limit),
            '[]'::jsonb
        ),
        (select count(*)::int from page)
    into v_rows, v_count;

    return jsonb_build_object(
        'documents', v_rows,
        'has_more', v_count > v_limit
    );
end;
$$;

revoke all on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) from public;
revoke all on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) from anon;
grant execute on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) to authenticated;
