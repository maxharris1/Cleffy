drop policy if exists lesson_pages_select on public.lesson_pages;
create policy lesson_pages_select on public.lesson_pages for select to authenticated
using (
    public.document_role (document_id) = 'owner'
    or (
        shared
        and student_user_id = (select auth.uid ())
        and public.document_role (document_id) is not null
        and not (select public.student_access_revoked ())
    )
);

drop policy if exists lesson_pages_insert on public.lesson_pages;
create policy lesson_pages_insert on public.lesson_pages for insert to authenticated
with check (
    author_id = (select auth.uid ())
    and public.document_role (document_id) = 'owner'
    and (
        student_user_id is null
        or exists (
            select 1 from public.assignments a
            where a.document_id = lesson_pages.document_id
              and a.student_user_id = lesson_pages.student_user_id
        )
    )
);

drop policy if exists lesson_pages_update on public.lesson_pages;
create policy lesson_pages_update on public.lesson_pages for update to authenticated
using (public.document_role (document_id) = 'owner')
with check (public.document_role (document_id) = 'owner');

drop policy if exists lesson_pages_delete on public.lesson_pages;
create policy lesson_pages_delete on public.lesson_pages for delete to authenticated
using (public.document_role (document_id) = 'owner');

revoke all on table public.lesson_pages from public, anon, authenticated;
grant select, delete on table public.lesson_pages to authenticated;
grant insert (id, document_id, student_user_id, author_id, noted_on, position, paper, student_can_draw, shared, title)
    on table public.lesson_pages to authenticated;
grant update (paper, student_can_draw, shared, title, position) on table public.lesson_pages to authenticated;
grant select, insert, update, delete on table public.lesson_pages to service_role;
