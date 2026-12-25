-- can_read_through_copy() finds the copies that read a file by index.
--
-- scores_read and thumbnails_read ask this function about every object that is
-- not in one of the caller's own score folders: a student opening an assigned
-- copy, and a stranger being refused. The version from 20261201120000 chose
-- its match with one CASE over the bucket, which no index can serve, so each
-- call read all of public.documents.
--
-- Here each way a score can read a file is its own branch:
--
--   scores      the score's PDF is this object        (storage_path)
--   thumbnails  the score's PDF is in this folder     (storage_path)
--   thumbnails  the score was copied from this folder (copy_source)
--
-- and every branch goes through the same three checks as before: the score is
-- a copy or a backfilled original, the caller has a role on it, and neither
-- its source nor this folder is taken down. Any other bucket, or none, has no
-- branch and is refused.
--
-- copy_source::text used to be compared with the folder as text, which only a
-- lowercase UUID could equal. The folder is now cast to a UUID instead, and
-- only when it is written that way, so an uppercase or malformed folder still
-- matches nothing and raises nothing.
--
-- Both index builds block writes to public.documents while they run (reads go
-- on). Nothing else changes: same signature, privileges and policies.
-- Rerunnable: the indexes if not exists, the function replaced.

create index if not exists documents_storage_path on public.documents (storage_path);

create index if not exists documents_copy_source on public.documents (copy_source) where copy_source is not null;

create or replace function public.can_read_through_copy (p_bucket text, p_name text) returns boolean
language sql stable security definer
set search_path = public as $$
    select exists (
        select 1
        from (
            select d.id, d.copy_kind, d.copy_of, d.copy_takedown
            from public.documents d
            where p_bucket = 'scores'
              and d.storage_path = p_name
            union all
            select d.id, d.copy_kind, d.copy_of, d.copy_takedown
            from public.documents d
            where p_bucket = 'thumbnails'
              and d.storage_path = split_part(p_name, '/', 1) || '/original.pdf'
            union all
            select d.id, d.copy_kind, d.copy_of, d.copy_takedown
            from public.documents d
            where p_bucket = 'thumbnails'
              and d.copy_source = case
                  when split_part(p_name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      then split_part(p_name, '/', 1)::uuid
              end
        ) d
        where (
              d.copy_kind is not null
              or exists (select 1 from public.student_copy_backfill b where b.original_id = d.id)
          )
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
