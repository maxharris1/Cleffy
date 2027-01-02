create or replace function public.annotations_lesson_page_fixed () returns trigger language plpgsql
set search_path = '' as $$
begin
    raise exception 'annotations.lesson_page_id cannot be changed' using errcode = '42501';
end;
$$;

revoke all on function public.annotations_lesson_page_fixed () from public, anon, authenticated;

drop trigger if exists annotations_lesson_page_fixed on public.annotations;

create trigger annotations_lesson_page_fixed before update on public.annotations
for each row when (new.lesson_page_id is distinct from old.lesson_page_id)
execute function public.annotations_lesson_page_fixed ();

create or replace function public.insert_annotations_batch (p_rows jsonb) returns void language plpgsql security invoker
set search_path = public as $$
begin
    if jsonb_typeof(p_rows) is distinct from 'array' then
        raise exception 'p_rows must be a JSON array';
    end if;

    insert into public.annotations (
        id,
        document_id,
        lesson_page_id,
        page,
        kind,
        color,
        payload,
        created_by,
        created_at,
        deleted_at
    )
    select
        (elem ->> 'id')::uuid,
        (elem ->> 'document_id')::uuid,
        (elem ->> 'lesson_page_id')::uuid,
        (elem ->> 'page')::int,
        elem ->> 'kind',
        elem ->> 'color',
        elem -> 'payload',
        (elem ->> 'created_by')::uuid,
        coalesce((elem ->> 'created_at')::timestamptz, now()),
        (elem ->> 'deleted_at')::timestamptz
    from jsonb_array_elements(p_rows) as elem
    on conflict (id) do nothing;
end;
$$;

revoke all on function public.insert_annotations_batch (jsonb) from public;
revoke all on function public.insert_annotations_batch (jsonb) from anon;
grant execute on function public.insert_annotations_batch (jsonb) to authenticated;
