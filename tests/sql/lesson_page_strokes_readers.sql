\set ON_ERROR_STOP on
\o /dev/null
begin;

\ir ../../supabase/migrations/20261227120200_lesson_page_strokes_readers.sql
\ir ../../supabase/migrations/20261227120200_lesson_page_strokes_readers.sql

create temp table t_results (name text, ok boolean not null);
grant insert on t_results to anon;

insert into t_results
select '00 today''s realtime.messages partition exists',
       to_regclass('realtime.messages_' || to_char(now(), 'YYYY_MM_DD')) is not null;

insert into t_results
select '01 one score-only broadcast trigger after replay',
       count(*) = 1 and bool_and(pg_get_triggerdef(oid) like '%WHEN ((new.lesson_page_id IS NULL))%')
from pg_trigger where tgrelid = 'public.annotations'::regclass and tgname = 'annotations_broadcast';

select gen_random_uuid() as owner_id, gen_random_uuid() as editor_id, gen_random_uuid() as doc,
       gen_random_uuid() as lesson, gen_random_uuid() as score_stroke, gen_random_uuid() as page_stroke \gset

insert into auth.users (id, aud, role, email) values
    (:'owner_id', 'authenticated', 'authenticated', 'owner@page-readers.test'),
    (:'editor_id', 'authenticated', 'authenticated', 'editor@page-readers.test');
insert into public.documents (id, owner_id, title, storage_path)
values (:'doc', :'owner_id', 'Score', :'doc' || '/original.pdf');
insert into public.document_members (document_id, user_id, role) values (:'doc', :'editor_id', 'editor');

select json_build_object('sub', :'owner_id', 'role', 'authenticated') as owner_claims \gset
set local request.jwt.claims = :'owner_claims';
set local role authenticated;
insert into public.lesson_pages (id, document_id, author_id, position) values (:'lesson', :'doc', auth.uid(), 1);
select * from public.set_general_access(:'doc', 'anyone', 'viewer');
reset role;
set constraints public.document_realtime_rotation_queue_rotate immediate;
set constraints public.document_realtime_rotation_queue_rotate deferred;

select json_build_object('iss', 'cleffy-share', 'role', 'anon',
           'cleffy_link', json_build_object('doc', :'doc', 'link', id, 'v', 1)) as viewer_claims
from public.share_links where document_id = :'doc' and general and revoked_at is null \gset

set local role authenticated;
insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
values (:'score_stroke', :'doc', 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid())
returning seq as score_seq \gset
reset role;

insert into t_results
select '02a score insert reaches doc-db once', count(*) = 1
from realtime.messages where topic = public.document_db_topic(:'doc') and event = 'INSERT'
    and payload #>> '{record,id}' = :'score_stroke';
insert into t_results
select '02b score insert reaches doc-view once', count(*) = 1
from realtime.messages where topic = public.document_view_topic(:'doc') and event = 'mark'
    and payload ->> 'id' = :'score_stroke';

create temp view score_messages as
select count(*) filter (where topic like 'doc-db:%') as db_count,
       count(*) filter (where topic like 'doc-view:%') as view_count,
       count(*) filter (where position(:'page_stroke' in payload::text) > 0) as leaks
from realtime.messages where topic like 'doc-db:' || :'doc' || '%' or topic like 'doc-view:' || :'doc' || '%';
select db_count, view_count from score_messages \gset before_

set local role authenticated;
insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
values (:'page_stroke', :'doc', :'lesson', 0, 'stroke', '#445566', '{"pts":[1,1,1],"w":0.01}', auth.uid());
reset role;
insert into t_results
select '03 page insert sends nothing on doc-db or doc-view',
       db_count = :before_db_count and view_count = :before_view_count and leaks = 0 from score_messages;

set local request.jwt.claims = :'viewer_claims';
set local role anon;
insert into t_results
select '05a viewer sees only the live score stroke', jsonb_array_length(body -> 'marks') = 1
       and body #>> '{marks,0,id}' = :'score_stroke' and position(:'page_stroke' in body::text) = 0
from public.link_view_snapshot(0, 500) body;
insert into t_results
select '06a trailing page ink does not advance max_seq or set more', body #>> '{marks,0,id}' = :'score_stroke'
       and (body ->> 'max_seq')::bigint = :score_seq and body -> 'more' = 'false'::jsonb
from public.link_view_snapshot(0, 1) body;
insert into t_results
select '06b polling past the score stroke skips page ink', body -> 'marks' = '[]'::jsonb
       and (body ->> 'max_seq')::bigint = :score_seq and body -> 'more' = 'false'::jsonb
from public.link_view_snapshot(:score_seq, 1) body;
reset role;

set local request.jwt.claims = :'owner_claims';
set local role authenticated;
update public.annotations set color = '#778899' where id = :'page_stroke' returning seq as recolored_seq \gset
update public.annotations set deleted_at = now() where id = :'page_stroke' returning seq as erased_seq \gset
reset role;
insert into t_results
select '04a page recolor and tombstone send nothing on doc-db or doc-view',
       :recolored_seq > :score_seq and :erased_seq > :recolored_seq and
       db_count = :before_db_count and view_count = :before_view_count and leaks = 0 from score_messages;

set local role authenticated;
update public.annotations set deleted_at = now() where id = :'score_stroke' returning seq as deleted_seq \gset
reset role;
select jsonb_build_object('id', :'score_stroke', 'seq', :deleted_seq, 'deleted', true) as tombstone \gset
insert into t_results
select '04b score tombstone reaches doc-db once', count(*) = 1
from realtime.messages where topic = public.document_db_topic(:'doc') and event = 'UPDATE'
    and payload #>> '{record,id}' = :'score_stroke' and payload #>> '{record,deleted_at}' is not null;
insert into t_results
select '04c score tombstone reaches doc-view once', count(*) = 1
from realtime.messages where topic = public.document_view_topic(:'doc') and event = 'mark'
    and payload = :'tombstone'::jsonb;

set local request.jwt.claims = :'viewer_claims';
set local role anon;
insert into t_results
select '05b viewer sees only the score tombstone',
       body -> 'marks' = jsonb_build_array(:'tombstone'::jsonb) and position(:'page_stroke' in body::text) = 0
from public.link_view_snapshot(0, 500) body;
reset role;

\o
select name, ok from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
