-- A student's one upload to the original they added. The check itself,
-- student_can_upload_added_score, landed in 20261230120200; this pins who may
-- call it and the scores-bucket insert policy that uses it. Reruns cleanly.
revoke all on function public.student_can_upload_added_score (text) from public, anon, authenticated;
grant execute on function public.student_can_upload_added_score (text) to authenticated, service_role;

drop policy if exists scores_student_added_insert on storage.objects;
create policy scores_student_added_insert on storage.objects for insert to authenticated
with check (bucket_id = 'scores' and public.student_can_upload_added_score (name));
