create or replace function public.lesson_page_drawable (p_page uuid) returns boolean
language sql stable security definer
set search_path = '' as $$
    select exists (
        select 1 from public.lesson_pages lp
        where lp.id = p_page
          and (
              public.document_role (lp.document_id) = 'owner'
              or (
                  lp.shared and lp.student_can_draw
                  and lp.student_user_id = auth.uid()
                  and public.document_role (lp.document_id) is not null
                  and not public.student_access_revoked ()
              )
          )
    );
$$;

revoke all on function public.lesson_page_drawable (uuid) from public, anon;
grant execute on function public.lesson_page_drawable (uuid) to authenticated;

drop policy if exists annotations_lesson_page_owner_select on public.annotations;
drop policy if exists annotations_lesson_page_owner_insert on public.annotations;
drop policy if exists annotations_lesson_page_owner_update on public.annotations;

drop policy if exists annotations_lesson_page_select on public.annotations;
create policy annotations_lesson_page_select on public.annotations as restrictive for select to authenticated
using (
    lesson_page_id is null
    or exists (select 1 from public.lesson_pages lp where lp.id = annotations.lesson_page_id)
);

drop policy if exists annotations_lesson_page_insert on public.annotations;
create policy annotations_lesson_page_insert on public.annotations as restrictive for insert to authenticated
with check (lesson_page_id is null or public.lesson_page_drawable (lesson_page_id));

drop policy if exists annotations_lesson_page_update on public.annotations;
create policy annotations_lesson_page_update on public.annotations as restrictive for update to authenticated
using (lesson_page_id is null or public.lesson_page_drawable (lesson_page_id))
with check (lesson_page_id is null or public.lesson_page_drawable (lesson_page_id));

drop policy if exists annotations_insert on public.annotations;
create policy annotations_insert on public.annotations for insert to authenticated
with check (
    (
        public.document_role (document_id) in ('owner', 'editor')
        or (lesson_page_id is not null and public.lesson_page_drawable (lesson_page_id))
    )
    and created_by = (select auth.uid())
    and not public.document_is_archived (document_id)
);

drop policy if exists annotations_update on public.annotations;
create policy annotations_update on public.annotations for update to authenticated
using (
    public.document_role (document_id) in ('owner', 'editor')
    or (lesson_page_id is not null and public.lesson_page_drawable (lesson_page_id))
)
with check (
    (
        public.document_role (document_id) in ('owner', 'editor')
        or (lesson_page_id is not null and public.lesson_page_drawable (lesson_page_id))
    )
    and not public.document_is_archived (document_id)
);
