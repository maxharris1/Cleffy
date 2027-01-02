create or replace function public.annotations_stamp_lesson_page () returns trigger language plpgsql security definer
set search_path = '' as $$
begin
    update public.lesson_pages
    set last_written_at = now()
    where id = new.lesson_page_id and last_written_at is distinct from now();
    return null;
end;
$$;

revoke all on function public.annotations_stamp_lesson_page () from public, anon, authenticated;

drop trigger if exists annotations_stamp_lesson_page on public.annotations;

create trigger annotations_stamp_lesson_page after insert or update on public.annotations
for each row when (new.lesson_page_id is not null)
execute function public.annotations_stamp_lesson_page ();
