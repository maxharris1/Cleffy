-- assignments_select works out the caller's own scores once, not per row.
--
-- The policy from 20261010120300 let a row through when the caller is its
-- student, or when document_role(document_id) is 'owner'. The second half is a
-- function of the row, so a read with no filter (the student app's list, the
-- teacher's roster) called it for nearly every assignment on the platform.
--
-- owned_document_ids() answers the same question for all of the caller's
-- scores at once, and the policy compares document_id with that list. Both
-- halves can then use the indexes on student_user_id and document_id, so a
-- read costs what the caller has, not what the platform has.
--
-- The list must stay exactly the scores for which document_role() says
-- 'owner'. That is, from 20261020150000: an owner membership, unless the
-- caller is a roster student whose access was withdrawn, or the score is taken
-- down with action 'remove' (a 'restrict' takedown leaves the owner their
-- score). Change the two together; tests/sql/assignments_select_owned_set.sql
-- fails when they disagree.
--
-- The function takes no argument and reads auth.uid(), so a caller learns only
-- which scores are their own.
--
-- The policy is altered, not dropped, so there is no moment without it.
-- Rerunnable: the function is replaced, the policy set to the same rule.
create or replace function public.owned_document_ids () returns uuid[] language sql stable security definer
set search_path = public as $$
    select coalesce(array_agg(dm.document_id), '{}')
    from public.document_members dm
    where dm.user_id = (select auth.uid())
      and dm.role = 'owner'
      and not (
          exists (select 1 from public.managed_students ms where ms.student_user_id = (select auth.uid()))
          and (select public.student_access_revoked ())
      )
      and not exists (
          select 1
          from public.content_takedowns ct
          where ct.document_id = dm.document_id
            and ct.lifted_at is null
            and ct.action = 'remove'
      );
$$;

revoke all on function public.owned_document_ids () from public, anon;
grant execute on function public.owned_document_ids () to authenticated;

alter policy assignments_select on public.assignments
using (
    (
        student_user_id = (select auth.uid())
        and not (select public.student_access_revoked ())
    )
    or document_id = any ((select public.owned_document_ids ())::uuid[])
);
