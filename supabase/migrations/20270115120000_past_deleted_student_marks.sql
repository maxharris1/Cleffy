-- The students deleted before 20270114120000 get its protection too.
--
-- That migration keeps a mark gone once its id is in deleted_student_mark_ids,
-- and the scrub lists every mark it empties from then on. Marks it emptied
-- earlier are not listed. This lists them. It only adds ids: no mark, history
-- day or account is changed.
--
-- An earlier scrub left this on a mark, and nothing else in the app does:
--
--  * it is erased (deleted_at is set);
--  * it has no author: the student's account was deleted after the scrub, and
--    the foreign key cleared created_by. Clients cannot write such a mark;
--  * its payload is the one the scrub writes for its kind, the only one it has
--    ever written (20261021120200). jsonb compares numbers by value, so how a
--    number is written does not matter.
--
-- Not found: marks compaction has removed already (90 days after they were
-- erased), marks a device has written content back into, and marks of accounts
-- deleted without a scrub. Marks of a student whose account still exists are
-- not listed either: Delete student lists them when it is run again.
--
-- One statement, so it lists all of them or none. It locks no mark and holds up
-- no writer. annotations_created_by_idx finds the marks without an author.
-- Without 20270114120000 it fails on the missing table.
--
-- Rerunnable.

insert into public.deleted_student_mark_ids (id)
select a.id
from public.annotations a
where a.created_by is null
  and a.deleted_at is not null
  and a.payload = public.emptied_mark_payload (a.kind)
on conflict (id) do nothing;
