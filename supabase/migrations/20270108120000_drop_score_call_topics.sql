drop policy if exists call_topic_receive on realtime.messages;
drop policy if exists call_topic_send on realtime.messages;
drop function if exists public.call_topic_allowed (text);
drop function if exists public.realtime_call_topic (text);
