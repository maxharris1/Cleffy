-- Student copies, part 3 (#343, from the #178 plan): existing assignments
-- become group copies in place.
--
-- Before #341 an assignment pointed at the teacher's own score, so every
-- assigned student shared it. Each such score L becomes a group copy where it
-- is: its id, assignments, members, marks, snapshots, practice notes and share
-- links do not move. The teacher gets a new original N with L's title, PDF and
-- provenance, their own tags and favourite, and a copy of their own live
-- marks. N keeps L's archive reason and timestamps, so a plan lapse ranks and
-- restores it as it did L. L.copy_of = N, copies assign_copies already took
-- from L point at N, and student_copy_backfill records (L, N). A teacher whose
-- account is being deleted is skipped: the deletion fence refuses N, and the
-- account's scores are on their way out.
--
-- SQL cannot copy Storage bytes, so N reads L's PDF at L/original.pdf. A copy
-- already reads a PDF outside its own folder; N is the one original that
-- does, so the shared-PDF guards from 20261128120000 and 20261130120000 now
-- count any row reading a PDF in another folder, not just a copy:
--
--  * scores_keep_shared_pdf skips a client's removal of L/original.pdf while
--    N reads it, and while L, a copy on its own file, still lives.
--  * scores_keep_copied_pdf refuses an overwrite of L/original.pdf while N
--    reads it.
--  * The cleanup hold and queue treat N like a copy, so L's folder is held
--    while N reads its PDF and queued when the last reader goes, by delete
--    or by moving onto its own PDF (commit_pdf_replacement).
--  * can_read_through_copy lets a backfilled original read its PDF after L is
--    deleted.
--
-- A client still inserts only a score on its own folder's PDF or the shared
-- IMSLP cache (documents_insert_own_pdf), so no one else can hold a path in a
-- folder they do not own. Replacing N's PDF uploads N/original.pdf and
-- commit_pdf_replacement moves N onto it.
--
-- Rerunnable: the table if not exists, constraint and policy dropped before
-- they are created, functions replaced, and the backfill skips any score
-- already recorded in student_copy_backfill or already a copy.

create table if not exists public.student_copy_backfill (
    legacy_id uuid primary key,
    original_id uuid not null,
    owner_id uuid not null,
    migrated_at timestamptz not null default now()
);

create index if not exists student_copy_backfill_original on public.student_copy_backfill (original_id);

alter table public.student_copy_backfill enable row level security;
revoke all on public.student_copy_backfill from public, anon, authenticated;
grant select, insert, update, delete on public.student_copy_backfill to service_role;

alter table public.documents drop constraint if exists documents_storage_path_derived;
alter table public.documents add constraint documents_storage_path_derived check (
    storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/original\.pdf$'
    or storage_path ~ '^00000000-0000-0000-0000-000000000000/[a-f0-9]{64}\.pdf$'
);

drop policy if exists documents_insert_own_pdf on public.documents;
create policy documents_insert_own_pdf on public.documents as restrictive for insert to authenticated
with check (
    storage_path = id::text || '/original.pdf'
    or storage_path ~ '^00000000-0000-0000-0000-000000000000/[a-f0-9]{64}\.pdf$'
);

create or replace function public.can_read_through_copy (p_bucket text, p_name text) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1
        from public.documents d
        where (
              d.copy_kind is not null
              or exists (select 1 from public.student_copy_backfill b where b.original_id = d.id)
          )
          and case p_bucket
              when 'scores' then d.storage_path = p_name
              when 'thumbnails' then d.copy_source::text = split_part(p_name, '/', 1)
                  or d.storage_path = split_part(p_name, '/', 1) || '/original.pdf'
              else false
          end
          and public.document_role (d.id) is not null
          and not public.copy_source_taken_down (d.copy_of, d.copy_takedown)
    ) and not exists (
        select 1
        from public.content_takedowns ct
        where ct.document_id::text = split_part(p_name, '/', 1)
          and ct.lifted_at is null
    );
$$;

revoke all on function public.can_read_through_copy (text, text) from public, anon;
grant execute on function public.can_read_through_copy (text, text) to authenticated;

create or replace function public.scores_keep_shared_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if old.bucket_id is distinct from 'scores' or (select auth.uid ()) is null then
        return old;
    end if;
    if exists (
        select 1
        from public.documents d
        where d.storage_path = old.name
          and (d.copy_kind is not null or d.id::text <> split_part(old.name, '/', 1))
    ) then
        return null;
    end if;
    return old;
end;
$$;

revoke all on function public.scores_keep_shared_pdf () from public, anon, authenticated;

create or replace function public.scores_keep_copied_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_folder text := split_part(old.name, '/', 1);
begin
    if old.bucket_id is distinct from 'scores' then
        return new;
    end if;
    if v_folder ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        perform 1 from public.documents d where d.id = v_folder::uuid for no key update;
    end if;
    if exists (
        select 1
        from public.documents d
        where d.storage_path = old.name
          and d.id::text <> v_folder
          and (d.copy_kind is not null or v_folder <> '00000000-0000-0000-0000-000000000000')
    ) then
        raise exception 'A copy still reads this PDF: move it onto its own file first' using errcode = '55006';
    end if;
    return new;
end;
$$;

revoke all on function public.scores_keep_copied_pdf () from public, anon, authenticated;

create or replace function public.documents_queue_shared_pdf_cleanup () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_folder text := split_part(old.storage_path, '/', 1);
begin
    if v_folder = old.id::text or old.storage_path like '00000000-0000-0000-0000-000000000000/%'
       or (tg_op = 'UPDATE' and new.storage_path is not distinct from old.storage_path) then
        return null;
    end if;
    perform pg_advisory_xact_lock (hashtext('cleffy.shared_pdf_last_copy'), hashtext(old.storage_path));
    if exists (select 1 from public.documents d where d.storage_path = old.storage_path)
       or exists (select 1 from public.documents d where d.id::text = v_folder) then
        return null;
    end if;
    insert into public.document_storage_cleanup (document_id, owner_id, storage_path, thumb_rev)
    values (v_folder::uuid, old.owner_id, old.storage_path, null)
    on conflict (document_id) do update set held_by_copies = false;
    return null;
end;
$$;

revoke all on function public.documents_queue_shared_pdf_cleanup () from public, anon, authenticated;

drop trigger if exists documents_queue_shared_pdf_cleanup on public.documents;
create trigger documents_queue_shared_pdf_cleanup after delete or update of storage_path on public.documents
for each row execute function public.documents_queue_shared_pdf_cleanup ();

create or replace function public.document_storage_cleanup_hold_shared_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if new.held_by_copies and not exists (
        select 1
        from public.documents d
        where d.storage_path = new.document_id::text || '/original.pdf'
          and d.id <> new.document_id
    ) then
        new.held_by_copies := false;
    end if;
    return new;
end;
$$;

revoke all on function public.document_storage_cleanup_hold_shared_pdf () from public, anon, authenticated;

create or replace function public.finish_document_storage_cleanup (p_document_id uuid) returns boolean
language plpgsql security definer
set search_path = public as $$
declare
    v_owner uuid := (select auth.uid ());
    v_shared text := p_document_id::text || '/original.pdf';
    v_held boolean;
begin
    if v_owner is null or p_document_id is null then
        return false;
    end if;
    if not exists (
        select 1 from public.document_storage_cleanup c
        where c.document_id = p_document_id and c.owner_id = v_owner
    ) then
        return true;
    end if;

    perform pg_advisory_xact_lock (hashtext('cleffy.storage_quota'), hashtext(v_owner::text));

    perform 1 from public.document_storage_cleanup c
    where c.document_id = p_document_id and c.owner_id = v_owner
    for update;
    if not found then
        return true;
    end if;

    if not exists (select 1 from public.documents d where d.id = p_document_id) then
        v_held := exists (
            select 1 from public.documents d
            where d.storage_path = v_shared
        );
        if exists (
            select 1
            from storage.objects o
            where o.bucket_id in ('scores', 'thumbnails')
              and o.name collate "C" >= (p_document_id::text || '/') collate "C"
              and o.name collate "C" < (p_document_id::text || '0') collate "C"
              and not (v_held and o.bucket_id = 'scores' and o.name = v_shared)
        ) then
            return false;
        end if;
        if v_held and exists (select 1 from storage.objects o where o.bucket_id = 'scores' and o.name = v_shared) then
            update public.document_storage_cleanup c set held_by_copies = true
            where c.document_id = p_document_id and c.owner_id = v_owner;
            return true;
        end if;
    end if;

    delete from public.document_storage_cleanup c
    where c.document_id = p_document_id and c.owner_id = v_owner;
    return true;
end;
$$;

revoke all on function public.finish_document_storage_cleanup (uuid) from public, anon;
grant execute on function public.finish_document_storage_cleanup (uuid) to authenticated, service_role;

-- L stops being an original before N is inserted, so the cloud-score cap
-- counts the same number of originals at every step.
create or replace function public.backfill_assignment_copies () returns int language plpgsql security definer
set search_path = public as $$
declare
    v_legacy public.documents;
    v_original uuid;
    v_done int := 0;
begin
    for v_legacy in
        select d.*
        from public.documents d
        where d.copy_kind is null
          and exists (select 1 from public.assignments a where a.document_id = d.id)
          and not exists (select 1 from public.student_copy_backfill b where b.legacy_id = d.id)
        order by d.id
        for update
    loop
        perform pg_advisory_xact_lock_shared (public.account_deletion_lock_key (v_legacy.owner_id));
        if exists (select 1 from public.account_deletions ad where ad.user_id = v_legacy.owner_id) then
            continue;
        end if;

        v_original := gen_random_uuid();

        update public.documents set copy_kind = 'group' where id = v_legacy.id;

        insert into public.documents (
            id, owner_id, title, storage_path, page_count, content_rev, thumb_rev,
            source_url, source_filename, source_license, source_attribution, archived_at, archived_reason,
            created_at, updated_at
        ) values (
            v_original, v_legacy.owner_id, v_legacy.title, v_legacy.storage_path, v_legacy.page_count,
            v_legacy.content_rev, null, v_legacy.source_url, v_legacy.source_filename,
            v_legacy.source_license, v_legacy.source_attribution, v_legacy.archived_at, v_legacy.archived_reason,
            v_legacy.created_at, v_legacy.updated_at
        );

        update public.documents set copy_of = v_original, copy_source = v_original where id = v_legacy.id;

        -- Copies assign_copies already took from L are copies of the teacher's
        -- score, so they follow it to N and a later assign finds them.
        update public.documents set copy_of = v_original
        where copy_of = v_legacy.id and id <> v_legacy.id;

        insert into public.document_tags (document_id, tag_id, created_at)
        select v_original, dt.tag_id, dt.created_at
        from public.document_tags dt
        join public.library_tags t on t.id = dt.tag_id
        where dt.document_id = v_legacy.id and t.user_id = v_legacy.owner_id;

        insert into public.document_favorites (document_id, user_id, created_at)
        select v_original, f.user_id, f.created_at
        from public.document_favorites f
        where f.document_id = v_legacy.id and f.user_id = v_legacy.owner_id;

        insert into public.annotations (id, document_id, page, kind, color, payload, created_by, created_at)
        select gen_random_uuid(), v_original, a.page, a.kind, a.color, a.payload, a.created_by, a.created_at
        from public.annotations a
        where a.document_id = v_legacy.id
          and a.created_by = v_legacy.owner_id
          and a.deleted_at is null;

        insert into public.student_copy_backfill (legacy_id, original_id, owner_id)
        values (v_legacy.id, v_original, v_legacy.owner_id);

        v_done := v_done + 1;
    end loop;
    return v_done;
end;
$$;

revoke all on function public.backfill_assignment_copies () from public, anon, authenticated;

select public.backfill_assignment_copies ();
