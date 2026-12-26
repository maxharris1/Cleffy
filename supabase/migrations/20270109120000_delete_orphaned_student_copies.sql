-- A student copy is a documents row the teacher owns. Deleting the student
-- cascades their assignment and membership, and the library hides every copy
-- that teacher owns, but the row stayed. Deleting the original afterwards
-- only set copy_of null (so a living student's copy can keep its PDF), which
-- left the hidden row in place. A copy on the original's file kept that file
-- out of the sweep; a copy moved onto its own file was never queued, because
-- the row was never deleted.
--
-- The row goes when the user who still holds it is deleted, and only when
-- nobody else does. A group copy stays while another student is assigned or
-- is a non-owner member. A copy a living student still holds stays when the
-- original is deleted. Unassign still leaves the withdrawn copy while that
-- original exists. Archiving does not delete the user, so it does not delete
-- the copy. Deleting the original drops copies that nobody holds (no
-- assignment and no non-owner member): a withdrawn copy, or a copy whose
-- student was already deleted. Those rows are hidden and would keep the PDF.
--
-- GoTrue deletes the auth user as supabase_auth_admin. The retention purge
-- deletes it as the owner of this function. Both fire the trigger. The
-- function is security definer so the delete of the teacher's row is not
-- subject to the deleting role's RLS, and search_path is empty.
--
-- Already-orphaned copies: the original is gone (copy_of is null) and no
-- student holds the row (no assignment, no non-owner member). Those are the
-- rows this bug left behind, including a withdrawn copy whose original was
-- later deleted. Deleting the row is what queues its own file, or releases
-- the shared PDF, through the triggers from 20261128120000. Storage bytes
-- are not removed here; storage.protect_delete refuses that, and the existing
-- sweep removes a folder once nothing holds it. A copy whose original still
-- exists is left alone, and so is a copy a student can still open.
--
-- Rerunnable: the function is replaced, the trigger dropped before it is
-- created, and the cleanup deletes only rows that still match.

create or replace function public.delete_copies_held_only_by_user () returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    delete from public.documents d
    where d.copy_kind is not null
      and (
          exists (
              select 1
              from public.assignments a
              where a.document_id = d.id
                and a.student_user_id = old.id
          )
          or exists (
              select 1
              from public.document_members m
              where m.document_id = d.id
                and m.user_id = old.id
                and m.role <> 'owner'
          )
      )
      and not exists (
          select 1
          from public.assignments a
          where a.document_id = d.id
            and a.student_user_id <> old.id
      )
      and not exists (
          select 1
          from public.document_members m
          where m.document_id = d.id
            and m.user_id <> old.id
            and m.role <> 'owner'
      );
    return old;
end;
$$;

revoke all on function public.delete_copies_held_only_by_user () from public, anon, authenticated, service_role;

grant execute on function public.delete_copies_held_only_by_user () to supabase_auth_admin;

drop trigger if exists users_delete_orphan_copies on auth.users;

create trigger users_delete_orphan_copies
before delete on auth.users
for each row execute function public.delete_copies_held_only_by_user ();

-- Fires for the teacher's own delete of a score, before copy_of is nulled.
-- Copies a student still holds are left for the foreign key to detach.
--
-- The child delete cannot run in this before-row trigger. Account deletion
-- cascades every document the teacher owns in one command, and a withdrawn
-- copy is in that same command. Deleting it here raises "tuple to be updated
-- was already modified by an operation triggered by the current command"
-- (27000) and the account delete aborts. The row trigger only records ids,
-- while copy_of still points at the original. The statement trigger deletes
-- them after the command, as a new statement.
create or replace function public.delete_unheld_copies_of_original () returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_ids uuid[];
begin
    if tg_level = 'ROW' then
        if old.copy_kind is not null then
            return old;
        end if;
        if to_regclass('pg_temp.unheld_copies_to_drop') is null then
            execute 'create temporary table unheld_copies_to_drop (id uuid primary key) on commit delete rows';
        end if;
        execute
            'insert into pg_temp.unheld_copies_to_drop (id)
             select d.id
             from public.documents d
             where d.copy_of = $1
               and not exists (
                   select 1 from public.assignments a where a.document_id = d.id
               )
               and not exists (
                   select 1
                   from public.document_members m
                   where m.document_id = d.id
                     and m.role <> ''owner''
               )
             on conflict (id) do nothing'
        using old.id;
        return old;
    end if;

    if to_regclass('pg_temp.unheld_copies_to_drop') is null then
        return null;
    end if;
    execute 'select coalesce(array_agg(id), array[]::uuid[]) from pg_temp.unheld_copies_to_drop' into v_ids;
    -- safeupdate, loaded for API sessions, refuses a DELETE with no WHERE.
    execute 'delete from pg_temp.unheld_copies_to_drop where id is not null';
    if v_ids is null or cardinality(v_ids) = 0 then
        return null;
    end if;
    delete from public.documents d where d.id = any (v_ids);
    return null;
end;
$$;

revoke all on function public.delete_unheld_copies_of_original () from public, anon, authenticated, service_role;

drop trigger if exists documents_delete_unheld_copies on public.documents;
drop trigger if exists documents_note_unheld_copies on public.documents;

create trigger documents_note_unheld_copies
before delete on public.documents
for each row execute function public.delete_unheld_copies_of_original ();

create trigger documents_delete_unheld_copies
after delete on public.documents
for each statement execute function public.delete_unheld_copies_of_original ();

-- Copies already stranded: original gone, and no student can open them.
delete from public.documents d
where d.copy_kind is not null
  and d.copy_of is null
  and not exists (
      select 1 from public.assignments a where a.document_id = d.id
  )
  and not exists (
      select 1
      from public.document_members m
      where m.document_id = d.id
        and m.role <> 'owner'
  );
