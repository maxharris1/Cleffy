-- A student may have at most 20 active originals they added. The teacher's own
-- score cap (documents_enforce_score_cap) still counts each one, unchanged.
create or replace function public.documents_enforce_student_add_cap () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_count int;
begin
    if new.added_by_student is null or new.copy_kind is not null or new.archived_at is not null then
        return new;
    end if;

    perform pg_advisory_xact_lock (hashtext('cleffy.student_add_cap'), hashtext(new.added_by_student::text));

    select count(*)::int into v_count
    from public.documents d
    where d.added_by_student = new.added_by_student
      and d.copy_kind is null
      and d.archived_at is null;

    if v_count >= 20 then
        raise exception 'student_add_limit_reached'
            using errcode = 'P0001',
                  detail = json_build_object('code', 'student_add_limit_reached', 'limit', 20)::text;
    end if;

    return new;
end;
$$;

revoke all on function public.documents_enforce_student_add_cap () from public, anon, authenticated;

-- Named to fire after documents_guard_added_by_student (same-event triggers run
-- in name order), so a client's forged added_by_student is refused before the
-- cap could answer about another student's count.
drop trigger if exists documents_student_add_cap on public.documents;
create trigger documents_student_add_cap before insert on public.documents
for each row execute function public.documents_enforce_student_add_cap ();

-- The one upload a student makes for a score they added: the PDF at the
-- original's own path, while nothing is stored there yet. Without update and
-- delete policies of their own, that first write is also their last.
-- VOLATILE, because student_write_allowed() locks the roster row.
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
      and d.archived_at is null;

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

drop policy if exists scores_student_added_insert on storage.objects;
create policy scores_student_added_insert on storage.objects for insert to authenticated
with check (bucket_id = 'scores' and public.student_can_upload_added_score (name));
