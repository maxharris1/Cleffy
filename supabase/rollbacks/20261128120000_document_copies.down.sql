-- Down script for supabase/migrations/20261128120000_document_copies.sql.
-- Restores scores_read (20260801160754), thumbnails_read (20260902130000),
-- finish_document_storage_cleanup (20261022100900) and
-- documents_storage_path_derived (20261028120000), then drops the rest.
-- Refused while any copy exists: its shared storage_path would break the
-- restored check. One statement, so a refusal changes nothing even under
-- psql's autocommit with ON_ERROR_STOP off. tests/sql/document_copies.sql
-- runs it and compares catalogs.
do $down$
declare
    v_copies boolean := false;
begin
    if exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'documents' and column_name = 'copy_kind'
    ) then
        execute 'select exists (select 1 from public.documents where copy_kind is not null)' into v_copies;
    end if;
    if v_copies then
        raise exception 'copies exist: remove them before rolling back the copy model' using errcode = '55000';
    end if;

    drop policy if exists scores_read on storage.objects;
    create policy scores_read on storage.objects for select to authenticated
    using (
        bucket_id = 'scores'
        and public.document_role (((storage.foldername (name))[1])::uuid) is not null
    );

    drop policy if exists thumbnails_read on storage.objects;
    create policy thumbnails_read on storage.objects for select to authenticated
    using (
        bucket_id = 'thumbnails'
        and public.document_role (((storage.foldername (name))[1])::uuid) is not null
    );

    create or replace function public.finish_document_storage_cleanup (p_document_id uuid) returns boolean
    language plpgsql security definer
    set search_path = public as $fn$
    declare
        v_owner uuid := (select auth.uid ());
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

        if not exists (select 1 from public.documents d where d.id = p_document_id)
           and exists (
               select 1
               from storage.objects o
               where o.bucket_id in ('scores', 'thumbnails')
                 and o.name collate "C" >= (p_document_id::text || '/') collate "C"
                 and o.name collate "C" < (p_document_id::text || '0') collate "C"
           ) then
            return false;
        end if;

        delete from public.document_storage_cleanup c
        where c.document_id = p_document_id and c.owner_id = v_owner;
        return true;
    end;
    $fn$;

    drop trigger if exists document_storage_cleanup_hold_shared_pdf on public.document_storage_cleanup;
    drop function if exists public.document_storage_cleanup_hold_shared_pdf ();
    alter table public.document_storage_cleanup drop column if exists held_by_copies;
    drop trigger if exists documents_queue_shared_pdf_cleanup on public.documents;
    drop function if exists public.documents_queue_shared_pdf_cleanup ();
    drop trigger if exists scores_keep_shared_pdf on storage.objects;
    drop function if exists public.scores_keep_shared_pdf ();
    drop function if exists public.can_read_through_copy (text, text);
    drop trigger if exists documents_guard_copy_columns on public.documents;
    drop function if exists public.documents_guard_copy_columns ();
    drop trigger if exists documents_copy_takes_source_pdf on public.documents;
    drop function if exists public.documents_copy_takes_source_pdf ();
    drop policy if exists documents_copy_insert on public.documents;

    alter table public.documents drop constraint if exists documents_storage_path_derived;
    alter table public.documents add constraint documents_storage_path_derived check (
        storage_path = id::text || '/original.pdf'
        or storage_path ~ '^00000000-0000-0000-0000-000000000000/[a-f0-9]{64}\.pdf$'
    );

    drop index if exists public.documents_copy_storage_path;
    drop index if exists public.documents_copy_of;
    alter table public.documents drop constraint if exists documents_copy_of_needs_kind;
    alter table public.documents drop constraint if exists documents_copy_kind_known;
    alter table public.documents drop column if exists copy_kind;
    alter table public.documents drop column if exists copy_of;
end;
$down$;
