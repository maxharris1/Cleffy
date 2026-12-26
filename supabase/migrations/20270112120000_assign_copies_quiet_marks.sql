-- Assigning a marked score no longer sends a live message for every copied mark.
--
-- assign_copies with p_include_marks inserts the original's marks once per
-- copy, and annotations_broadcast sent each of them to the copy's live topics
-- through realtime.messages. That was more than half the time of the call, so
-- a class of 20 with 2,000 marks came close to the 8 s statement timeout and
-- a class of 30 went over it, with nothing assigned.
--
-- No one could use those messages. The copy's id is made in the same
-- transaction, so until it commits no client knows the id and no channel for
-- it can be joined; whoever opens the copy afterwards reads its marks from the
-- table. A new copy has no share links either, so doc-view had no readers.
--
-- assign_copies now names the copy it is filling in cleffy.new_copy, for that
-- one insert and that transaction only, and the trigger skips marks of that
-- score. Every other insert or update of a mark is sent as before.
--
-- The function is otherwise 20261227120250's, word for word. Rerunnable.

create or replace function public.assign_copies (
    p_document uuid,
    p_students uuid[],
    p_kind text default 'student',
    p_access text default 'edit',
    p_note text default null,
    p_due_at timestamptz default null,
    p_include_marks boolean default false
) returns setof uuid language plpgsql security definer
set search_path = public as $$
declare
    v_caller uuid := auth.uid();
    v_source public.documents;
    v_students uuid[];
    v_members uuid[];
    v_copy uuid;
    v_role text;
begin
    if v_caller is null then
        raise exception 'not authenticated' using errcode = '28000';
    end if;
    if public.account_deletion_pending (v_caller) or public.caller_seat_read_only () then
        raise exception 'this account cannot assign scores' using errcode = '42501';
    end if;
    if p_kind is null or p_kind not in ('student', 'group') then
        raise exception 'kind must be student or group' using errcode = '22023';
    end if;
    if p_access is null or p_access not in ('edit', 'view') then
        raise exception 'access must be edit or view' using errcode = '22023';
    end if;

    select * into v_source from public.documents d where d.id = p_document for share;
    if not found or v_source.owner_id is distinct from v_caller
       or public.document_role (p_document) is distinct from 'owner' then
        raise exception 'only the score owner can assign it' using errcode = '42501';
    end if;
    if v_source.copy_kind is not null then
        raise exception 'assign the original score, not a copy' using errcode = '22023';
    end if;
    if v_source.archived_at is not null then
        raise exception 'an archived score cannot be assigned' using errcode = '42501';
    end if;

    v_students := array(select distinct s from unnest(p_students) s where s is not null order by s);
    if coalesce(cardinality(v_students), 0) = 0 then
        raise exception 'name at least one student' using errcode = '22023';
    end if;
    if exists (
        select 1
        from unnest(v_students) s
        where not exists (
            select 1
            from public.managed_students ms
            where ms.teacher_id = v_caller
              and ms.student_user_id = s
              and ms.archived_at is null
        )
    ) then
        raise exception 'not on your roster' using errcode = 'P0002';
    end if;

    -- Two assigns of one score at once would both find a student without a copy.
    perform pg_advisory_xact_lock (hashtext('cleffy.assign_copies'), hashtext(p_document::text));

    v_students := array(
        select s
        from unnest(v_students) s
        where not exists (
            select 1
            from public.assignments a
            join public.documents d on d.id = a.document_id
            where a.student_user_id = s
              and d.copy_of = p_document
        )
        order by s
    );
    if cardinality(v_students) = 0 then
        return;
    end if;

    v_role := case when p_access = 'view' then 'viewer' else 'editor' end;

    for v_members in
        select array[s] from unnest(v_students) s where p_kind = 'student'
        union all
        select v_students where p_kind = 'group'
    loop
        v_copy := gen_random_uuid();

        insert into public.documents (
            id, owner_id, title, storage_path, page_count, content_rev, thumb_rev,
            source_url, source_filename, source_license, source_attribution, copy_of, copy_kind
        ) values (
            v_copy, v_caller, v_source.title, v_source.storage_path, v_source.page_count,
            v_source.content_rev, v_source.thumb_rev, v_source.source_url, v_source.source_filename,
            v_source.source_license, v_source.source_attribution, p_document, p_kind
        );

        insert into public.assignments (id, document_id, student_user_id, assigned_by, note, due_at, access)
        select gen_random_uuid(), v_copy, m, v_caller, p_note, p_due_at, p_access
        from unnest(v_members) m;

        insert into public.document_members (document_id, user_id, role)
        select v_copy, m, v_role
        from unnest(v_members) m
        on conflict (document_id, user_id) do update
            set role = case
                when public.document_members.role = 'owner' then 'owner'
                else excluded.role
            end;

        if coalesce(p_include_marks, false) then
            -- Nobody can be listening to a score that is not committed yet.
            perform set_config('cleffy.new_copy', v_copy::text, true);
            insert into public.annotations (id, document_id, page, kind, color, payload, created_by, created_at)
            select gen_random_uuid(), v_copy, a.page, a.kind, a.color, a.payload, a.created_by, a.created_at
            from public.annotations a
            where a.document_id = p_document
              and a.lesson_page_id is null
              and a.deleted_at is null;
            perform set_config('cleffy.new_copy', '', true);
        end if;

        return next v_copy;
    end loop;
end;
$$;

revoke all on function public.assign_copies (uuid, uuid[], text, text, text, timestamptz, boolean) from public, anon;
grant execute on function public.assign_copies (uuid, uuid[], text, text, text, timestamptz, boolean) to authenticated;

create or replace trigger annotations_broadcast after insert or update on public.annotations
for each row when (
    new.lesson_page_id is null
    and current_setting('cleffy.new_copy', true) is distinct from new.document_id::text
)
execute function public.broadcast_annotation_changes ();
