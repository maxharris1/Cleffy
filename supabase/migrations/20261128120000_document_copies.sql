-- Student copies, part 1 (#341, from the #178 plan): the copy model.
--
-- A copy is a documents row taken from an original. copy_of names the
-- original (null once it is deleted), and copy_kind says who it is for:
-- 'student' (one student) or 'group' (several). A null copy_kind is an
-- original. A copy shares its original's PDF: its storage_path is the
-- original's, pinned at insert, so no bytes are uploaded twice.
--
--  * Clients never insert a copy, nor change copy_of or copy_kind. Copies
--    come from a security definer RPC (part 2).
--  * A copy's members read the shared PDF and the original's thumbnails
--    through scores_read and thumbnails_read (and an IMSLP PDF through
--    scores_shared_imslp_read), unless the original is taken down. Deleting
--    an original under a live takedown records that takedown on its copies
--    (copy_takedown) before copy_of goes null, so it still blocks them until
--    it is lifted. copy_source keeps the original's id after copy_of goes
--    null, so its thumbnails stay readable until they are purged.
--  * Deleting the original sets copy_of null on its copies. The shared PDF
--    stays while a copy points at it: a client's removal of it is skipped,
--    as thumbnails_keep_published_cover skips a published cover. The
--    original's other files are purged as usual. Once its folder holds only
--    the shared PDF, finish_document_storage_cleanup holds its
--    document_storage_cleanup row (held_by_copies) instead of clearing it, so
--    the sweep skips it and reaches folders it can empty. When the last copy
--    goes, the row is released, or queued if it is not queued already.
--
-- Rerunnable: columns and indexes if not exists, constraints, policies and
-- triggers dropped before they are created, functions replaced. The down
-- script is supabase/rollbacks/20261128120000_document_copies.down.sql.

alter table public.documents
    add column if not exists copy_of uuid references public.documents (id) on delete set null,
    add column if not exists copy_kind text,
    add column if not exists copy_takedown uuid references public.content_takedowns (id) on delete set null,
    add column if not exists copy_source uuid;

update public.documents set copy_source = copy_of
where copy_kind is not null and copy_source is null and copy_of is not null;

alter table public.documents drop constraint if exists documents_copy_kind_known;
alter table public.documents add constraint documents_copy_kind_known
    check (copy_kind in ('student', 'group'));

alter table public.documents drop constraint if exists documents_copy_of_needs_kind;
alter table public.documents add constraint documents_copy_of_needs_kind
    check (copy_of is null or (copy_kind is not null and copy_of <> id));

create index if not exists documents_copy_of on public.documents (copy_of) where copy_of is not null;
create index if not exists documents_copy_storage_path on public.documents (storage_path)
where copy_kind is not null;

-- Once 20261201120000 has backfilled an original it owns this check: that
-- original holds the assigned score's path, which this narrower check would
-- refuse on a replay.
do $$
declare
    v_backfilled boolean := false;
begin
    if to_regclass('public.student_copy_backfill') is not null then
        execute 'select exists (select 1 from public.student_copy_backfill)' into v_backfilled;
    end if;
    if not v_backfilled then
        alter table public.documents drop constraint if exists documents_storage_path_derived;
        alter table public.documents add constraint documents_storage_path_derived check (
            storage_path = id::text || '/original.pdf'
            or storage_path ~ '^00000000-0000-0000-0000-000000000000/[a-f0-9]{64}\.pdf$'
            or (
                copy_kind is not null
                and storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/original\.pdf$'
            )
        );
    end if;
end;
$$;

drop policy if exists documents_copy_insert on public.documents;
create policy documents_copy_insert on public.documents as restrictive for insert to authenticated
with check (copy_of is null and copy_kind is null and copy_takedown is null);

create or replace function public.documents_copy_takes_source_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_path text;
begin
    new.copy_source := new.copy_of;
    if new.copy_kind is null then
        return new;
    end if;
    if new.copy_of is null then
        raise exception 'a copy names the score it was taken from' using errcode = '23514';
    end if;
    select d.storage_path into v_path from public.documents d where d.id = new.copy_of;
    if not found then
        raise exception 'the score this copy is taken from does not exist' using errcode = '23503';
    end if;
    new.storage_path := v_path;
    return new;
end;
$$;

revoke all on function public.documents_copy_takes_source_pdf () from public, anon, authenticated;

drop trigger if exists documents_copy_takes_source_pdf on public.documents;
create trigger documents_copy_takes_source_pdf before insert on public.documents
for each row execute function public.documents_copy_takes_source_pdf ();

-- The foreign key's on delete set null runs as the table owner, so it passes.
create or replace function public.documents_guard_copy_columns () returns trigger language plpgsql
set search_path = public as $$
begin
    if current_user not in ('authenticated', 'anon') then
        return new;
    end if;
    if new.copy_of is distinct from old.copy_of then
        raise exception 'documents.copy_of cannot be changed' using errcode = '42501';
    end if;
    if new.copy_kind is distinct from old.copy_kind then
        raise exception 'documents.copy_kind cannot be changed' using errcode = '42501';
    end if;
    if new.copy_takedown is distinct from old.copy_takedown then
        raise exception 'documents.copy_takedown cannot be changed' using errcode = '42501';
    end if;
    if new.copy_source is distinct from old.copy_source then
        raise exception 'documents.copy_source cannot be changed' using errcode = '42501';
    end if;
    return new;
end;
$$;

revoke all on function public.documents_guard_copy_columns () from public, anon, authenticated;

drop trigger if exists documents_guard_copy_columns on public.documents;
create trigger documents_guard_copy_columns before update of copy_of, copy_kind, copy_takedown, copy_source on public.documents
for each row execute function public.documents_guard_copy_columns ();

-- Runs before the foreign keys set copy_of and content_takedowns.document_id
-- null, while the takedown can still be found by the original's id.
create or replace function public.documents_copy_keeps_takedown () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    update public.documents d
    set copy_takedown = ct.id
    from public.content_takedowns ct
    where d.copy_of = old.id
      and ct.document_id = old.id
      and ct.lifted_at is null;
    return old;
end;
$$;

revoke all on function public.documents_copy_keeps_takedown () from public, anon, authenticated;

drop trigger if exists documents_copy_keeps_takedown on public.documents;
create trigger documents_copy_keeps_takedown before delete on public.documents
for each row execute function public.documents_copy_keeps_takedown ();

create or replace function public.copy_source_taken_down (p_copy_of uuid, p_copy_takedown uuid) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1
        from public.content_takedowns ct
        where ct.lifted_at is null
          and (ct.document_id = p_copy_of or ct.id = p_copy_takedown)
    );
$$;

revoke all on function public.copy_source_taken_down (uuid, uuid) from public, anon, authenticated;

create or replace function public.can_read_through_copy (p_bucket text, p_name text) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1
        from public.documents d
        where d.copy_kind is not null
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

create or replace function imslp_private.can_read_pdf (p_path text) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1 from public.imslp_pdf_cache c
        where c.storage_path = p_path and c.blocked_at is null
    ) and not exists (
        select 1 from public.imslp_pdf_cache c
        left join public.imslp_file_licenses l on l.filename = c.filename
        where c.storage_path = p_path and (c.blocked_at is not null or l.downloadable = false)
    ) and exists (
        select 1 from public.documents d where d.storage_path = p_path
          and d.storage_path like '00000000-0000-0000-0000-000000000000/%'
          and public.document_role (d.id) is not null
          and (d.copy_kind is null or not public.copy_source_taken_down (d.copy_of, d.copy_takedown))
    );
$$;

revoke all on function imslp_private.can_read_pdf (text) from public, anon, authenticated;
grant execute on function imslp_private.can_read_pdf (text) to authenticated;

drop policy if exists scores_read on storage.objects;
create policy scores_read on storage.objects for select to authenticated
using (
    bucket_id = 'scores'
    and (
        public.document_role (((storage.foldername (name))[1])::uuid) is not null
        or public.can_read_through_copy (bucket_id, name)
    )
);

drop policy if exists thumbnails_read on storage.objects;
create policy thumbnails_read on storage.objects for select to authenticated
using (
    bucket_id = 'thumbnails'
    and (
        public.document_role (((storage.foldername (name))[1])::uuid) is not null
        or public.can_read_through_copy (bucket_id, name)
    )
);

create or replace function public.scores_keep_shared_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if old.bucket_id is distinct from 'scores' or (select auth.uid ()) is null then
        return old;
    end if;
    if exists (
        select 1
        from public.documents d
        where d.copy_kind is not null
          and d.storage_path = old.name
          and d.id::text <> split_part(old.name, '/', 1)
    ) then
        return null;
    end if;
    return old;
end;
$$;

revoke all on function public.scores_keep_shared_pdf () from public, anon, authenticated;

drop trigger if exists scores_keep_shared_pdf on storage.objects;
create trigger scores_keep_shared_pdf before delete on storage.objects
for each row execute function public.scores_keep_shared_pdf ();

create or replace function public.documents_queue_shared_pdf_cleanup () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_folder text := split_part(old.storage_path, '/', 1);
begin
    if old.copy_kind is null or v_folder = old.id::text
       or old.storage_path like '00000000-0000-0000-0000-000000000000/%' then
        return old;
    end if;
    perform pg_advisory_xact_lock (hashtext('cleffy.shared_pdf_last_copy'), hashtext(old.storage_path));
    if exists (select 1 from public.documents d where d.storage_path = old.storage_path)
       or exists (select 1 from public.documents d where d.id::text = v_folder) then
        return old;
    end if;
    insert into public.document_storage_cleanup (document_id, owner_id, storage_path, thumb_rev)
    values (v_folder::uuid, old.owner_id, old.storage_path, null)
    on conflict (document_id) do update set held_by_copies = false;
    return old;
end;
$$;

revoke all on function public.documents_queue_shared_pdf_cleanup () from public, anon, authenticated;

drop trigger if exists documents_queue_shared_pdf_cleanup on public.documents;
create trigger documents_queue_shared_pdf_cleanup after delete on public.documents
for each row execute function public.documents_queue_shared_pdf_cleanup ();

alter table public.document_storage_cleanup
    add column if not exists held_by_copies boolean not null default false;

create or replace function public.document_storage_cleanup_hold_shared_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
begin
    if new.held_by_copies and not exists (
        select 1
        from public.documents d
        where d.copy_kind is not null
          and d.storage_path = new.document_id::text || '/original.pdf'
    ) then
        new.held_by_copies := false;
    end if;
    return new;
end;
$$;

revoke all on function public.document_storage_cleanup_hold_shared_pdf () from public, anon, authenticated;

drop trigger if exists document_storage_cleanup_hold_shared_pdf on public.document_storage_cleanup;
create trigger document_storage_cleanup_hold_shared_pdf before insert or update on public.document_storage_cleanup
for each row execute function public.document_storage_cleanup_hold_shared_pdf ();

update public.document_storage_cleanup c
set held_by_copies = false
where c.held_by_copies
  and not exists (
      select 1
      from public.documents d
      where d.id <> c.document_id
        and d.storage_path = c.document_id::text || '/original.pdf'
  );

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
            where d.copy_kind is not null and d.storage_path = v_shared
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
