-- A student adds a score into their teacher's studio: a clean original owned by
-- the teacher and marked added_by_student, plus the student's own edit copy, as
-- assign_copies makes it. The client then uploads the PDF to storage_path.
create or replace function public.student_add_score (p_title text) returns table (
    original_id uuid,
    copy_id uuid,
    storage_path text
) language plpgsql security definer
set search_path = public as $$
declare
    v_student uuid := auth.uid();
    v_teacher uuid;
    v_title text := btrim(p_title);
    v_original uuid := gen_random_uuid();
    v_copy uuid := gen_random_uuid();
    v_path text := v_original::text || '/original.pdf';
begin
    -- auth.users, not auth.jwt(): the server record, not a possibly stale token.
    select ms.teacher_id into v_teacher
    from public.managed_students ms
    join auth.users u on u.id = ms.student_user_id
    where ms.student_user_id = v_student
      and ms.archived_at is null
      and coalesce(u.raw_app_meta_data ->> 'user_type', '') = 'student';
    if v_teacher is null then
        raise exception 'only a student on a roster can add a score' using errcode = '42501';
    end if;
    -- Refuses a token issued before the teacher ended this student's sessions,
    -- and holds the roster row FOR SHARE against end_student_sessions() and
    -- revoke_and_scrub_student() until the add commits.
    if not public.student_write_allowed () then
        raise exception 'this student''s access has been withdrawn' using errcode = '42501';
    end if;
    if public.account_deletion_pending (v_student) or public.account_deletion_pending (v_teacher)
       or public.seat_read_only (v_student) or public.seat_read_only (v_teacher) then
        raise exception 'this account cannot add scores' using errcode = '42501';
    end if;
    if v_title is null or v_title = '' then
        raise exception 'a score needs a title' using errcode = '22023';
    end if;

    insert into public.documents (id, owner_id, title, storage_path, added_by_student)
    values (v_original, v_teacher, v_title, v_path, v_student);

    insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind)
    values (v_copy, v_teacher, v_title, v_path, v_original, 'student');

    insert into public.assignments (id, document_id, student_user_id, assigned_by, access)
    values (gen_random_uuid(), v_copy, v_student, v_teacher, 'edit');

    insert into public.document_members (document_id, user_id, role)
    values (v_copy, v_student, 'editor');

    return query select v_original, v_copy, v_path;
end;
$$;

revoke all on function public.student_add_score (text) from public, anon, authenticated;
grant execute on function public.student_add_score (text) to authenticated, service_role;
