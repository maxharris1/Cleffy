-- FOR UPDATE on the original: a cancel waits for an in-flight upload (which
-- holds it FOR SHARE), then sees its object.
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

-- FOR SHARE on the original, held until the upload commits, so a cancel cannot
-- delete the pair under an in-flight upload.
create or replace function public.student_can_upload_added_score (p_name text) returns boolean language plpgsql volatile
security definer
set search_path = public as $$
declare
    v_folder text := split_part(p_name, '/', 1);
    v_owner uuid;
begin
    if v_folder !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        return false;
    end if;

    select d.owner_id into v_owner
    from public.documents d
    where d.id = v_folder::uuid
      and d.storage_path = p_name
      and d.added_by_student = auth.uid ()
      and d.copy_kind is null
      and d.archived_at is null
    for share;

    if v_owner is null
       or not exists (
           select 1 from public.managed_students ms
           where ms.student_user_id = auth.uid ()
             and ms.teacher_id = v_owner
             and ms.archived_at is null
       ) then
        return false;
    end if;

    if not public.student_write_allowed ()
       or public.account_deletion_pending (v_owner)
       or public.seat_read_only (v_owner) then
        return false;
    end if;

    return not exists (
        select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = p_name
    );
end;
$$;

revoke all on function public.student_can_upload_added_score (text) from public, anon, authenticated;
grant execute on function public.student_can_upload_added_score (text) to authenticated, service_role;
