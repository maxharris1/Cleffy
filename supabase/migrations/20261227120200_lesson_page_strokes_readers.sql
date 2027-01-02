drop trigger if exists annotations_broadcast on public.annotations;

create trigger annotations_broadcast after insert or update on public.annotations
for each row when (new.lesson_page_id is null)
execute function public.broadcast_annotation_changes ();

create or replace function public.link_view_snapshot (p_since bigint default 0, p_limit integer default 500) returns jsonb language plpgsql stable security definer
set search_path = '' as $$
declare
    v_access jsonb := public.link_view_access ();
    v_doc uuid := public.link_view_document ();
    v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 1000);
    v_since bigint := greatest(coalesce(p_since, 0), 0);
    v_marks jsonb;
    v_count integer;
    v_max bigint;
    v_more boolean;
    v_meta jsonb;
begin
    if v_doc is null then
        raise exception 'this link does not open the score'
            using errcode = 'PT403',
                  detail = json_build_object('code', coalesce(v_access ->> 'status', 'invalid'))::text;
    end if;

    select
        coalesce(jsonb_agg(public.link_view_mark (
            a.id, a.page, a.kind, a.color, a.payload, a.seq, a.deleted_at
        ) order by a.seq), '[]'::jsonb),
        count(*),
        max(a.seq)
    into v_marks, v_count, v_max
    from (
        select an.id, an.page, an.kind, an.color, an.payload, an.seq, an.deleted_at
        from public.annotations an
        where an.document_id = v_doc
          and an.lesson_page_id is null
          and an.seq > v_since
        order by an.seq
        limit v_limit
    ) a;

    v_more := v_count = v_limit and exists (
        select 1 from public.annotations an
        where an.document_id = v_doc
          and an.lesson_page_id is null
          and an.seq > coalesce(v_max, v_since)
    );

    select jsonb_build_object('title', d.title, 'page_count', d.page_count, 'content_rev', d.content_rev)
    into v_meta
    from public.documents d
    where d.id = v_doc;

    return jsonb_build_object(
        'doc', v_meta,
        'marks', v_marks,
        'max_seq', coalesce(v_max, v_since),
        'more', v_more
    );
end;
$$;

revoke all on function public.link_view_snapshot (bigint, integer) from public, authenticated;
grant execute on function public.link_view_snapshot (bigint, integer) to anon;
