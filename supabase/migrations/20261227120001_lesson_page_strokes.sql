alter table public.annotations add column if not exists lesson_page_id uuid;

do $$
begin
    if not exists (
        select 1 from pg_constraint
        where conrelid = 'public.lesson_pages'::regclass and conname = 'lesson_pages_id_document_key'
    ) then
        alter table public.lesson_pages add constraint lesson_pages_id_document_key unique (id, document_id);
    end if;

    if not exists (
        select 1 from pg_constraint
        where conrelid = 'public.annotations'::regclass and conname = 'annotations_lesson_page_fk'
    ) then
        alter table public.annotations add constraint annotations_lesson_page_fk
            foreign key (lesson_page_id, document_id) references public.lesson_pages (id, document_id) on delete cascade;
    end if;

    if not exists (
        select 1 from pg_constraint
        where conrelid = 'public.annotations'::regclass and conname = 'annotations_lesson_page_on_page_zero'
    ) then
        alter table public.annotations add constraint annotations_lesson_page_on_page_zero
            check (lesson_page_id is null or page = 0);
    end if;
end;
$$;

create index if not exists annotations_lesson_page_seq on public.annotations (lesson_page_id, seq)
where lesson_page_id is not null;

drop policy if exists annotations_lesson_page_owner_select on public.annotations;
create policy annotations_lesson_page_owner_select on public.annotations as restrictive for select to authenticated
using (lesson_page_id is null or public.document_role (document_id) = 'owner');

drop policy if exists annotations_lesson_page_owner_insert on public.annotations;
create policy annotations_lesson_page_owner_insert on public.annotations as restrictive for insert to authenticated
with check (lesson_page_id is null or public.document_role (document_id) = 'owner');

drop policy if exists annotations_lesson_page_owner_update on public.annotations;
create policy annotations_lesson_page_owner_update on public.annotations as restrictive for update to authenticated
using (lesson_page_id is null or public.document_role (document_id) = 'owner')
with check (lesson_page_id is null or public.document_role (document_id) = 'owner');
