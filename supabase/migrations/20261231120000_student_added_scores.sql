-- The student's copies of the scores they added. student_add_score marks only
-- the original, which the student cannot read, so their copy carries no sign of it.
create or replace function public.student_added_scores () returns table (copy_id uuid, added_at timestamptz)
language sql stable security definer
set search_path = public as $$
    select c.id, o.created_at
    from public.assignments a
    join public.documents c on c.id = a.document_id and c.copy_kind = 'student'
    join public.documents o on o.id = c.copy_of
    where a.student_user_id = auth.uid ()
      and o.added_by_student = auth.uid ()
      and o.copy_kind is null
      and o.archived_at is null;
$$;

revoke all on function public.student_added_scores () from public, anon, authenticated;
grant execute on function public.student_added_scores () to authenticated, service_role;
