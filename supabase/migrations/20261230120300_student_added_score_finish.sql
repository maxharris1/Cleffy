-- FOR UPDATE on the original: a cancel waits for an in-flight upload (whose
-- write row-locks it, see scores_require_live_document), then sees its
-- object.
create or replace function public.student_lock_added_score (p_original uuid) returns public.documents
language plpgsql security definer
set search_path = public as $$
declare
    v_student uuid := auth.uid();
    v_teacher uuid;
    v_doc public.documents;
begin
    select ms.teacher_id into v_teacher
    from public.managed_students ms
    join auth.users u on u.id = ms.student_user_id
    where ms.student_user_id = v_student
      and ms.archived_at is null
      and coalesce(u.raw_app_meta_data ->> 'user_type', '') = 'student';
    if v_teacher is null then
        raise exception 'only a student on a roster can change an added score' using errcode = '42501';
    end if;
    if not public.student_write_allowed () then
        raise exception 'this student''s access has been withdrawn' using errcode = '42501';
    end if;
    if public.account_deletion_pending (v_student) or public.account_deletion_pending (v_teacher)
       or public.seat_read_only (v_student) or public.seat_read_only (v_teacher) then
        raise exception 'this account cannot change added scores' using errcode = '42501';
    end if;

    select d.* into v_doc
    from public.documents d
    where d.id = p_original
      and d.added_by_student = v_student
      and d.owner_id = v_teacher
      and d.copy_kind is null
      and d.archived_at is null
    for update;
    if v_doc.id is null then
        raise exception 'no score added by this student' using errcode = '42501';
    end if;
    return v_doc;
end;
$$;

revoke all on function public.student_lock_added_score (uuid) from public, anon, authenticated;

create or replace function public.student_finish_added_score (p_original uuid, p_pages int) returns void
language plpgsql security definer
set search_path = public as $$
declare
    v_doc public.documents;
begin
    if p_pages is null or p_pages < 1 then
        raise exception 'a score needs at least one page' using errcode = '22023';
    end if;
    v_doc := public.student_lock_added_score (p_original);
    if v_doc.page_count is not null then
        raise exception 'this score is already finished' using errcode = '55000';
    end if;
    if not exists (
        select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = v_doc.storage_path
    ) then
        raise exception 'upload the score before finishing it' using errcode = '55000';
    end if;

    update public.documents set page_count = p_pages where id = p_original;

    update public.documents d set page_count = p_pages
    where d.copy_of = p_original
      and d.copy_kind = 'student'
      and exists (
          select 1 from public.assignments s
          where s.document_id = d.id and s.student_user_id = v_doc.added_by_student
      );
end;
$$;

revoke all on function public.student_finish_added_score (uuid, int) from public, anon, authenticated;
grant execute on function public.student_finish_added_score (uuid, int) to authenticated, service_role;

-- Every copy goes, not only the caller's: one the teacher assigned before the
-- upload failed shares the same bytes-less path. Copies are deleted first, since
-- copy_of is on delete set null.
create or replace function public.student_cancel_added_score (p_original uuid) returns void
language plpgsql security definer
set search_path = public as $$
declare
    v_doc public.documents;
begin
    v_doc := public.student_lock_added_score (p_original);
    if exists (
        select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = v_doc.storage_path
    ) then
        raise exception 'an uploaded score cannot be cancelled' using errcode = '55000';
    end if;

    delete from public.documents where copy_of = p_original;
    delete from public.documents where id = p_original;
end;
$$;

revoke all on function public.student_cancel_added_score (uuid) from public, anon, authenticated;
grant execute on function public.student_cancel_added_score (uuid) to authenticated, service_role;

-- Storage writes an upload's object on its own connection, with no caller and
-- no RLS, after the caller's policy probe has rolled back. So the guard that a
-- score PDF still has its score runs here, on the write itself. It row-locks
-- the document as scores_keep_copied_pdf does (an upsert's update takes the
-- same lock, so it never upgrades). A cancel holds it FOR UPDATE, so it either
-- sees the committed object and is refused, or deletes the score first and
-- this write is refused. Named to fire before storage_objects_enforce_quota, keeping
-- documents before the quota lock.
create or replace function public.scores_require_live_document () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_folder text := split_part(new.name, '/', 1);
begin
    if new.bucket_id is distinct from 'scores'
       or new.name !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/original\.pdf$'
       or v_folder = '00000000-0000-0000-0000-000000000000' then
        return new;
    end if;
    -- A caller's probe takes the locks its policy check will take, in
    -- student_lock_added_score's order: roster row, deletion locks, then the
    -- document.
    if auth.uid () is not null then
        perform public.student_write_allowed ();
        perform public.account_deletion_pending (auth.uid ());
        perform public.account_deletion_pending (
            (select d.owner_id from public.documents d where d.id = v_folder::uuid)
        );
    end if;
    perform 1 from public.documents d where d.id = v_folder::uuid for no key update;
    if not found then
        raise exception 'storage_folder_gone'
            using errcode = '42501',
                  detail = json_build_object('code', 'storage_folder_gone')::text,
                  hint = 'The score this file belongs to was deleted.';
    end if;
    return new;
end;
$$;

revoke all on function public.scores_require_live_document () from public, anon, authenticated;

drop trigger if exists scores_require_live_document on storage.objects;
create trigger scores_require_live_document before insert on storage.objects
for each row execute function public.scores_require_live_document ();
