create or replace function public.realtime_lesson_topic (topic text) returns uuid language plpgsql stable security definer
set search_path = public as $$
declare
    v_parts text[];
begin
    v_parts := regexp_match(
        topic,
        '^lesson:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
    );
    if v_parts is null then
        return null;
    end if;
    begin
        return v_parts[1]::uuid;
    exception when invalid_text_representation then
        return null;
    end;
end;
$$;

revoke all on function public.realtime_lesson_topic (text) from public;
revoke all on function public.realtime_lesson_topic (text) from anon;
revoke all on function public.realtime_lesson_topic (text) from authenticated;

create or replace function public.lesson_topic_allowed (topic text) returns boolean language sql stable security definer
set search_path = public as $$
    select coalesce(
        (
            select ms.archived_at is null
                and (
                    ms.teacher_id = auth.uid ()
                    or (ms.student_user_id = auth.uid () and not public.student_access_revoked ())
                )
            from public.managed_students ms
            where ms.id = public.realtime_lesson_topic (topic)
        ),
        false
    );
$$;

revoke all on function public.lesson_topic_allowed (text) from public;
revoke all on function public.lesson_topic_allowed (text) from anon;
grant execute on function public.lesson_topic_allowed (text) to authenticated;

drop policy if exists lesson_topic_receive on realtime.messages;
create policy lesson_topic_receive on realtime.messages for select to authenticated
using (
    realtime.messages.extension in ('broadcast', 'presence')
    and realtime.topic () like 'lesson:%'
    and public.lesson_topic_allowed (realtime.topic ())
);

drop policy if exists lesson_topic_send on realtime.messages;
create policy lesson_topic_send on realtime.messages for insert to authenticated
with check (
    realtime.messages.extension in ('broadcast', 'presence')
    and realtime.topic () like 'lesson:%'
    and public.lesson_topic_allowed (realtime.topic ())
);
