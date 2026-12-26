-- storage_owner_bytes() reads each score folder with one index probe a bucket.
--
-- The version from 20261022100800 joined the owner's folders to a two-row list
-- of buckets. The planner joined the buckets last, so the read of
-- storage.objects had a range on name and nothing on bucket_id, the leading
-- column of Storage's (bucket_id, name COLLATE "C") index: every folder walked
-- that whole index, once per score the owner has. Each upload runs this
-- function twice (storage_objects_enforce_quota and
-- storage_objects_charge_insert) under the owner's quota lock.
--
-- Here each bucket is a literal in its own correlated subquery, so bucket_id
-- and the name range are both index conditions whatever the join order.
--
-- The answer is the same: every object in either bucket under a score the
-- owner has, archived or not, or under a deleted score of theirs still
-- awaiting cleanup. An object with no recorded size counts 0, and so does an
-- owner with nothing. '/' sorts right before '0', so [id/, id0) is the folder.
--
-- No index, table, trigger or policy changes. Rerunnable: the function is
-- replaced with the same signature and its privileges reset.
create or replace function public.storage_owner_bytes (p_owner uuid) returns bigint language sql stable security definer
set search_path = public as $$
    select coalesce(sum(
        coalesce((
            select sum(public.storage_object_size (o.metadata))
            from storage.objects o
            where o.bucket_id = 'scores'
              and o.name collate "C" >= (f.id::text || '/') collate "C"
              and o.name collate "C" < (f.id::text || '0') collate "C"
        ), 0)
        + coalesce((
            select sum(public.storage_object_size (o.metadata))
            from storage.objects o
            where o.bucket_id = 'thumbnails'
              and o.name collate "C" >= (f.id::text || '/') collate "C"
              and o.name collate "C" < (f.id::text || '0') collate "C"
        ), 0)
    ), 0)::bigint
    from (
        select d.id from public.documents d where d.owner_id = p_owner
        union
        select c.document_id from public.document_storage_cleanup c
        where c.owner_id = p_owner
          and not exists (select 1 from public.documents d where d.id = c.document_id)
    ) f;
$$;

revoke all on function public.storage_owner_bytes (uuid) from public, anon, authenticated;
grant execute on function public.storage_owner_bytes (uuid) to service_role;
