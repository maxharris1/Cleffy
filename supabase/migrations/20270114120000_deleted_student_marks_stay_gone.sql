-- Once Delete student has emptied a mark, nothing can put its content back.
--
-- scrub_student_markings (20261021120200) erases and empties a student's marks
-- on the server, but devices still hold them: in their own copy, in their
-- outbox and in the lesson history they saved. Restoring such a day, or an
-- edit queued offline, wrote the content back into the emptied row. Once
-- compaction (20261021120600) had removed the row, it came back as a new mark
-- under the name of whoever restored it. A day saved offline before the device
-- heard of the deletion carried the marks into annotation_snapshots.
--
-- So the scrub now lists the id of every mark it empties, and:
--
--  1. an update of a listed mark leaves it erased and emptied;
--  2. an insert under a listed id goes in erased and emptied;
--  3. a lesson history day is stored without listed marks.
--
-- None of them raises. A refused write would be repaired or retried by the
-- client one mark at a time, and would fail the other marks in its batch.
-- Instead the write lands, annotations_stamp gives the row a new seq and
-- annotations_broadcast sends it, so the device that wrote it, whatever version
-- it runs, takes the erased mark from its next live message or pull, as it does
-- for a mark a collaborator erased.
--
-- The rule goes by id only. A mark that merely looks emptied is not touched.
-- No existing row is read or changed here: marks of students deleted before
-- this migration are not listed.
--
-- Locks. The scrub takes its scores' documents rows FOR NO KEY UPDATE, in id
-- order, after the student's managed_students row (taken by its callers) and
-- before any mark or history row. A history day takes its score's row FOR SHARE
-- before it reads the list, so it is either committed before the scrub looks,
-- or waits for the scrub and reads the finished list. assign_copies already
-- takes the same row FOR SHARE before it copies marks. Inserts and edits of
-- marks take no lock they did not take before: an edit in flight holds the
-- mark's own row, which the scrub waits for, and an edit that waited for the
-- scrub runs its trigger afterwards, on the emptied row. (The foreign keys' FOR
-- KEY SHARE does not conflict with FOR NO KEY UPDATE.)
--
-- Rerunnable.

-- Kept for good: a device can come back with an old copy at any time. No
-- score, author or date, so nothing here says whose mark it was.
create table if not exists public.deleted_student_mark_ids (
    id uuid primary key
);

comment on table public.deleted_student_mark_ids is
'Ids of marks Delete student has emptied. Their content is never stored again (20270114120000). Ids only, kept for good.';

alter table public.deleted_student_mark_ids enable row level security;

revoke all on table public.deleted_student_mark_ids from public, anon, authenticated;

grant all on table public.deleted_student_mark_ids to service_role;

-- What is left of an emptied mark: the smallest payload annotation_payload_valid
-- admits, as 20261021120200 wrote it.
create or replace function public.emptied_mark_payload (p_kind text) returns jsonb language sql immutable
set search_path = '' as $$
    select case
        when p_kind = 'text' then '{"x":0,"y":0,"size":0.01,"text":""}'::jsonb
        else '{"pts":[0,0,0],"w":0.001}'::jsonb
    end;
$$;

revoke all on function public.emptied_mark_payload (text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1 and 2. Marks
-- ---------------------------------------------------------------------------
create or replace function public.annotations_keep_emptied () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if not exists (select 1 from public.deleted_student_mark_ids d where d.id = new.id) then
        return new;
    end if;

    if tg_op = 'UPDATE' then
        new.deleted_at := old.deleted_at;
    else
        -- Clients insert ON CONFLICT DO NOTHING. If the row is still there the
        -- insert changes nothing, so stamp it: the device is sent it again.
        update public.annotations a
        set deleted_at = coalesce(a.deleted_at, now()),
            payload = public.emptied_mark_payload (a.kind)
        where a.id = new.id and a.document_id = new.document_id;
        new.deleted_at := now();
    end if;
    new.payload := public.emptied_mark_payload (new.kind);
    return new;
end;
$$;

revoke all on function public.annotations_keep_emptied () from public, anon, authenticated;

-- Every listed mark is erased, so an edit of a live one pays nothing.
drop trigger if exists annotations_keep_emptied_update on public.annotations;

create trigger annotations_keep_emptied_update before update on public.annotations
for each row when (old.deleted_at is not null)
execute function public.annotations_keep_emptied ();

-- Client inserts only, like annotations_guard_columns: assign_copies, the one
-- server writer of new marks, gives each a new id.
drop trigger if exists annotations_keep_emptied_insert on public.annotations;

create trigger annotations_keep_emptied_insert before insert on public.annotations
for each row when (current_user in ('authenticated', 'anon'))
execute function public.annotations_keep_emptied ();

-- ---------------------------------------------------------------------------
-- 3. Lesson history
-- ---------------------------------------------------------------------------
-- p_payload without its listed marks. The payload is the client's, so an id is
-- cast only when it reads as one, and createdBy is not consulted.
create or replace function public.without_deleted_student_marks (p_payload jsonb) returns jsonb language plpgsql
volatile security definer
set search_path = public as $$
declare
    v_uuid constant text := '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
    v_listed uuid[];
begin
    if jsonb_typeof(p_payload) is distinct from 'array' then
        return p_payload;
    end if;

    select array_agg(d.id) into v_listed
    from jsonb_array_elements(p_payload) e
    join public.deleted_student_mark_ids d
      on d.id = case when e ->> 'id' ~ v_uuid then (e ->> 'id')::uuid end;

    if v_listed is null then
        return p_payload;
    end if;

    return coalesce(
        (
            select jsonb_agg(t.e order by t.ord)
            from jsonb_array_elements(p_payload) with ordinality as t (e, ord)
            where (case when t.e ->> 'id' ~ v_uuid then (t.e ->> 'id')::uuid end = any (v_listed)) is not true
        ),
        '[]'::jsonb
    );
end;
$$;

revoke all on function public.without_deleted_student_marks (jsonb) from public, anon, authenticated;

create or replace function public.annotation_snapshots_drop_deleted () returns trigger language plpgsql
security definer
set search_path = public as $$
begin
    if tg_op = 'INSERT' then
        perform 1 from public.documents d where d.id = new.document_id for share;
    end if;
    new.payload := public.without_deleted_student_marks (new.payload);
    return new;
end;
$$;

revoke all on function public.annotation_snapshots_drop_deleted () from public, anon, authenticated;

drop trigger if exists annotation_snapshots_drop_deleted on public.annotation_snapshots;

-- Not on created_by, which the foreign key clears when any account is deleted.
create trigger annotation_snapshots_drop_deleted before insert or update of payload on public.annotation_snapshots
for each row execute function public.annotation_snapshots_drop_deleted ();

-- ---------------------------------------------------------------------------
-- The scrub lists what it empties
-- ---------------------------------------------------------------------------
-- 20261021120200's definition, with the locks, the list, and two more sources
-- of ids and history marks:
--
--  * a mark erased and compacted before the deletion has no row left, but a
--    history day may still name it as the student's. It is listed too, unless
--    a mark by anyone else has that id, since a history payload is only what a
--    client said;
--  * a history day may hold one of the student's marks with no author on it
--    (saved before the mark was uploaded). In the scores the student drew on,
--    those go by id.
create or replace function public.scrub_student_markings (p_student uuid) returns jsonb
language plpgsql security definer
set search_path = public as $$
declare
    v_uuid constant text := '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
    v_docs uuid[];
    v_naming uuid[];
    marks int;
    snapshots int;
begin
    if not exists (
        select 1 from auth.users u
        where u.id = p_student and u.raw_app_meta_data ->> 'user_type' = 'student'
    ) then
        raise exception 'scrub_student_markings: % is not a provisioned student', p_student
            using errcode = '22023';
    end if;

    v_docs := array(select distinct a.document_id from public.annotations a where a.created_by = p_student);
    perform 1 from public.documents d where d.id = any (v_docs) order by d.id for no key update;

    -- Before the update: compaction may be removing an old tombstone now, and
    -- the update would then pass it over.
    insert into public.deleted_student_mark_ids (id)
    select a.id from public.annotations a where a.created_by = p_student
    on conflict (id) do nothing;

    with named as materialized (
        select s.id as snapshot_id, case when e ->> 'id' ~ v_uuid then (e ->> 'id')::uuid end as mark_id
        from public.annotation_snapshots s
        cross join lateral jsonb_array_elements(
            case when jsonb_typeof(s.payload) = 'array' then s.payload else '[]'::jsonb end
        ) e
        where e ->> 'createdBy' = p_student::text
    ),
    listed as (
        insert into public.deleted_student_mark_ids (id)
        select distinct n.mark_id
        from named n
        where n.mark_id is not null
          and not exists (
              select 1 from public.annotations a
              where a.id = n.mark_id and a.created_by is distinct from p_student
          )
        on conflict (id) do nothing
    )
    select array_agg(distinct n.snapshot_id) into v_naming from named n;

    update public.annotations a
    set deleted_at = coalesce(a.deleted_at, now()),
        payload = public.emptied_mark_payload (a.kind)
    where a.created_by = p_student;
    get diagnostics marks = row_count;

    update public.annotation_snapshots s
    set payload = coalesce(
            (
                select jsonb_agg(e order by ord)
                from jsonb_array_elements(s.payload) with ordinality as t (e, ord)
                where e ->> 'createdBy' is distinct from p_student::text
            ),
            '[]'::jsonb
        ),
        created_by = case when s.created_by = p_student then null else s.created_by end
    where jsonb_typeof(s.payload) = 'array'
      and (
          s.created_by = p_student
          or s.id = any (v_naming)
          or (
              s.document_id = any (v_docs)
              and public.without_deleted_student_marks (s.payload) is distinct from s.payload
          )
      );
    get diagnostics snapshots = row_count;

    return jsonb_build_object('annotations', marks, 'snapshots', snapshots);
end;
$$;

revoke all on function public.scrub_student_markings (uuid) from public, anon, authenticated;
grant execute on function public.scrub_student_markings (uuid) to service_role;
