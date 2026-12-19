-- Lesson call signalling topics: `call:{scoreId}:{n}:{studentId}`, where {n}
-- is the score's current realtime generation in canonical decimal (`0` too,
-- unlike `doc:`). Only the score's owner and the named student may send or
-- receive. Plan checks live in the call-ice function and the UI, not here.
--
-- document_members does not record whether a member joined through an edit
-- link, so any non-owner member may be the named student; the picker filters
-- link joiners. Naming yourself grants nothing: the owner joins only the topic
-- of the student they picked.

-- Nulls for any topic that is not current-generation; never throws on a
-- foreign topic.
create or replace function public.realtime_call_topic (topic text, out score_id uuid, out student_id uuid) returns record language plpgsql stable security definer
set search_path = public as $$
declare
    v_parts text[];
    v_score uuid;
    v_student uuid;
begin
    v_parts := regexp_match(
        topic,
        '^call:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(0|[1-9][0-9]{0,8}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
    );
    if v_parts is null then
        return;
    end if;
    begin
        v_score := v_parts[1]::uuid;
        v_student := v_parts[3]::uuid;
        if v_parts[2]::integer <> public.document_realtime_epoch (v_score) then
            return;
        end if;
    exception when invalid_text_representation or numeric_value_out_of_range then
        return;
    end;
    score_id := v_score;
    student_id := v_student;
end;
$$;

revoke all on function public.realtime_call_topic (text) from public;
revoke all on function public.realtime_call_topic (text) from anon;
revoke all on function public.realtime_call_topic (text) from authenticated;

-- Owner, or the named student while they still hold a role.
create or replace function public.call_topic_allowed (topic text) returns boolean language sql stable security definer
set search_path = public as $$
    select coalesce(
        (
            select not public.document_is_archived (t.score_id)
                and (
                    public.document_role (t.score_id) = 'owner'
                    or (t.student_id = auth.uid () and public.document_role (t.score_id) is not null)
                )
            from public.realtime_call_topic (topic) t
            where t.score_id is not null
        ),
        false
    );
$$;

revoke all on function public.call_topic_allowed (text) from public;
revoke all on function public.call_topic_allowed (text) from anon;
grant execute on function public.call_topic_allowed (text) to authenticated;

drop policy if exists call_topic_receive on realtime.messages;
create policy call_topic_receive on realtime.messages for select to authenticated
using (
    realtime.messages.extension in ('broadcast', 'presence')
    and realtime.topic () like 'call:%'
    and public.call_topic_allowed (realtime.topic ())
);

drop policy if exists call_topic_send on realtime.messages;
create policy call_topic_send on realtime.messages for insert to authenticated
with check (
    realtime.messages.extension in ('broadcast', 'presence')
    and realtime.topic () like 'call:%'
    and public.call_topic_allowed (realtime.topic ())
);
