-- Student copies, part 4 (#344, from the #178 plan): a student is never
-- assigned the teacher's original.
--
--  * assignments_only_on_copies refuses any assignments row whose document is
--    an original (copy_kind is null). assign_copies is now the only way in.
--  * assign_score is dropped: the Assign dialog calls assign_copies, and its
--    other caller, the access toggle on a student's page, moves to
--    set_assignment_access, which changes access on an existing assignment and
--    leaves its note and due date alone.
--  * Assignments assign_score wrote onto an original after the #343 backfill
--    ran are moved onto group copies by running that backfill again, under a
--    lock that holds off new assignments until the guard is on. The lock, the
--    backfill and the trigger share one do block: migrations run outside a
--    transaction block, where a bare lock table is refused.
--
-- Rerunnable: the backfill skips scores it already moved, the function and
-- trigger are replaced, the drop is if exists.

create or replace function public.assignments_only_on_copies () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if not exists (
        select 1 from public.documents d where d.id = new.document_id and d.copy_kind is not null
    ) then
        raise exception 'assign a copy of the score, never the original' using errcode = '42501';
    end if;
    return new;
end;
$$;

revoke all on function public.assignments_only_on_copies () from public, anon, authenticated;

do $$
begin
    lock table public.assignments in share row exclusive mode;
    perform public.backfill_assignment_copies ();
    drop trigger if exists assignments_only_on_copies on public.assignments;
    create trigger assignments_only_on_copies before insert or update of document_id on public.assignments
    for each row execute function public.assignments_only_on_copies ();
end;
$$;

create or replace function public.set_assignment_access (p_document uuid, p_student uuid, p_access text) returns void language plpgsql security definer
set search_path = public as $$
declare
    v_caller uuid := auth.uid();
begin
    if v_caller is null then
        raise exception 'not authenticated' using errcode = '28000';
    end if;
    if public.account_deletion_pending (v_caller) or public.caller_seat_read_only () then
        raise exception 'this account cannot assign scores' using errcode = '42501';
    end if;
    if public.document_role (p_document) is distinct from 'owner' then
        raise exception 'only the score owner can assign it' using errcode = '42501';
    end if;
    if p_access is null or p_access not in ('edit', 'view') then
        raise exception 'access must be edit or view' using errcode = '22023';
    end if;
    if not exists (
        select 1
        from public.managed_students ms
        where ms.teacher_id = v_caller
          and ms.student_user_id = p_student
          and ms.archived_at is null
    ) then
        raise exception 'not on your roster' using errcode = 'P0002';
    end if;

    update public.assignments
    set access = p_access, updated_at = now()
    where document_id = p_document and student_user_id = p_student;
    if not found then
        raise exception 'that score is not assigned to this student' using errcode = 'P0002';
    end if;

    update public.document_members
    set role = case when p_access = 'view' then 'viewer' else 'editor' end
    where document_id = p_document and user_id = p_student and role <> 'owner';
end;
$$;

revoke all on function public.set_assignment_access (uuid, uuid, text) from public, anon;
grant execute on function public.set_assignment_access (uuid, uuid, text) to authenticated;

drop function if exists public.assign_score (uuid, uuid, text, text, timestamptz);
