\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean not null, detail text);
grant insert on t_results to authenticated, service_role, anon;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac832000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

create function pg_temp.as_user(n int) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
end $$;

create function pg_temp.refused(
    label text, statement text, expected_state text, expected_constraint text default null, expected_message text default null
)
returns void language plpgsql as $$
declare failed_constraint text;
begin
    execute statement;
    insert into t_results values (label, false, 'expected ' || expected_state);
exception when others then
    get stacked diagnostics failed_constraint = constraint_name;
    insert into t_results values (
        label, sqlstate = expected_state and (expected_constraint is null or failed_constraint = expected_constraint)
            and (expected_message is null or sqlerrm like expected_message),
        sqlstate || ' ' || coalesce(nullif(failed_constraint, ''), sqlerrm)
    );
end $$;

create function pg_temp.stroke(n int, page int default 0) returns jsonb language sql stable as $$
    select jsonb_build_object(
        'id', pg_temp.u(n), 'document_id', pg_temp.u(10), 'page', page, 'kind', 'stroke',
        'color', '#112233', 'payload', '{"pts":[0,0,1],"w":0.01}'::jsonb, 'created_by', auth.uid()
    )
$$;

create function pg_temp.check_fixed_links(check_number int, actor text) returns void language plpgsql as $$
declare message_pattern text := '%lesson_page_id cannot be changed%';
begin
    perform pg_temp.refused(check_number || 'a ' || actor || ' cannot attach a score stroke',
        'update public.annotations set lesson_page_id = pg_temp.u(20) where id = pg_temp.u(42)',
        '42501', expected_message => message_pattern);
    perform pg_temp.refused(check_number || 'b ' || actor || ' cannot move a stroke between pages on the same document',
        'update public.annotations set lesson_page_id = pg_temp.u(22) where id = pg_temp.u(30)',
        '42501', expected_message => message_pattern);
    perform pg_temp.refused(check_number || 'c ' || actor || ' cannot detach a page stroke',
        'update public.annotations set lesson_page_id = null where id = pg_temp.u(30)',
        '42501', expected_message => message_pattern);
end $$;

grant execute on all functions in schema pg_temp to authenticated, service_role, anon;

\ir ../../supabase/migrations/20261227120001_lesson_page_strokes.sql
\ir ../../supabase/migrations/20261227120001_lesson_page_strokes.sql
\ir ../../supabase/migrations/20261227120100_lesson_page_strokes_batch.sql
\ir ../../supabase/migrations/20261227120100_lesson_page_strokes_batch.sql

insert into t_results
select '01 nullable lesson page UUID', count(*) = 1 from information_schema.columns
where table_schema = 'public' and table_name = 'annotations' and column_name = 'lesson_page_id'
  and data_type = 'uuid' and is_nullable = 'YES';

insert into t_results
select '02 unique page and document pair', count(*) = 1 from pg_constraint
where conrelid = 'public.lesson_pages'::regclass and conname = 'lesson_pages_id_document_key'
  and pg_get_constraintdef(oid) = 'UNIQUE (id, document_id)';

insert into t_results
select '03 validated composite foreign key with cascade', count(*) = 1 from pg_constraint
where conrelid = 'public.annotations'::regclass and conname = 'annotations_lesson_page_fk'
  and confrelid = 'public.lesson_pages'::regclass and confdeltype = 'c' and convalidated
  and pg_get_constraintdef(oid) like 'FOREIGN KEY (lesson_page_id, document_id) REFERENCES %lesson_pages(id, document_id) ON DELETE CASCADE';

insert into t_results
select '04 validated page zero check', count(*) = 1 from pg_constraint
where conrelid = 'public.annotations'::regclass and conname = 'annotations_lesson_page_on_page_zero'
  and contype = 'c' and convalidated;

insert into t_results
select '05 page strokes indexed by sequence', count(*) = 1 from pg_index
where indrelid = 'public.annotations'::regclass and indexrelid = 'public.annotations_lesson_page_seq'::regclass
  and indisvalid and pg_get_indexdef(indexrelid) like '%(lesson_page_id, seq) WHERE (lesson_page_id IS NOT NULL)';

insert into t_results
select '06 restrictive page policies after two applications',
       array_agg(cmd order by cmd) is not distinct from array['INSERT', 'SELECT', 'UPDATE']
from pg_policies where schemaname = 'public' and tablename = 'annotations' and permissive = 'RESTRICTIVE'
  and roles = array['authenticated']::name[] and policyname = 'annotations_lesson_page_owner_' || lower(cmd);

insert into auth.users (id, aud, role, email) values
    (pg_temp.u(1), 'authenticated', 'authenticated', 'owner@page-strokes.test'),
    (pg_temp.u(2), 'authenticated', 'authenticated', 'editor@page-strokes.test');

insert into public.documents (id, owner_id, title, storage_path)
select pg_temp.u(n), pg_temp.u(1), 'Score ' || n, pg_temp.u(n)::text || '/original.pdf'
from generate_series(10, 11) n;

insert into public.document_members (document_id, user_id, role) values (pg_temp.u(10), pg_temp.u(2), 'editor');

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, author_id, position) values
    (pg_temp.u(20), pg_temp.u(10), auth.uid(), 1),
    (pg_temp.u(21), pg_temp.u(11), auth.uid(), 1),
    (pg_temp.u(22), pg_temp.u(10), auth.uid(), 2);

insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
values (pg_temp.u(30), pg_temp.u(10), pg_temp.u(20), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid());
insert into t_results
select '07 owner reads the page stroke', count(*) = 1 from public.annotations
where id = pg_temp.u(30) and document_id = pg_temp.u(10) and lesson_page_id = pg_temp.u(20) and page = 0;

update public.annotations set color = '#445566' where id = pg_temp.u(30);
insert into t_results
select '08 owner recolors the page stroke', count(*) = 1 from public.annotations
where id = pg_temp.u(30) and color = '#445566';

select pg_temp.refused('09 page strokes must use page zero', $$
    insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
    values (pg_temp.u(31), pg_temp.u(10), pg_temp.u(20), 1, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid())
$$, '23514', 'annotations_lesson_page_on_page_zero');

select $$
    insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
    values (pg_temp.u(32), pg_temp.u(10), pg_temp.u(21), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(1))
$$ as cross_document_insert \gset
select pg_temp.refused('10 owner cannot link across documents', :'cross_document_insert', '23503', 'annotations_lesson_page_fk');
reset role;

set local role service_role;
select pg_temp.refused('11 service role cannot link across documents', :'cross_document_insert', '23503', 'annotations_lesson_page_fk');
reset role;

select pg_temp.as_user(2);
select pg_temp.refused('12 editor cannot insert a page stroke', $$
    insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
    values (pg_temp.u(33), pg_temp.u(10), pg_temp.u(20), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid())
$$, '42501');

insert into t_results
select '13 editor cannot read the page stroke', count(*) = 0 from public.annotations where id = pg_temp.u(30);
with changed as (
    update public.annotations set deleted_at = now() where id = pg_temp.u(30) returning id
)
insert into t_results select '14 editor cannot erase the page stroke', count(*) = 0 from changed;

insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
select pg_temp.u(40 + n), pg_temp.u(10), n, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}'::jsonb, auth.uid()
from generate_series(0, 1) n;
update public.annotations set color = '#445566' where id = pg_temp.u(40);
insert into t_results
select '15 editor inserts, reads and updates score strokes',
       array_agg(page order by page) = array[0, 1] and count(*) filter (where id = pg_temp.u(40) and color = '#445566') = 1
from public.annotations where document_id = pg_temp.u(10) and lesson_page_id is null;

select pg_temp.refused('16 editor cannot move a score stroke onto a lesson page', $$
    update public.annotations set lesson_page_id = pg_temp.u(20) where id = pg_temp.u(40)
$$, '42501');
reset role;

insert into t_results
select '18 one fixed-link trigger with no client execute grants', count(*) = 1
from pg_trigger where tgrelid = 'public.annotations'::regclass and tgname = 'annotations_lesson_page_fixed'
  and tgfoid = to_regprocedure('public.annotations_lesson_page_fixed()')
  and not has_function_privilege('public', tgfoid, 'execute')
  and not has_function_privilege('anon', tgfoid, 'execute')
  and not has_function_privilege('authenticated', tgfoid, 'execute');

insert into t_results
select '19 only authenticated clients can execute the batch RPC',
       has_function_privilege('authenticated', rpc, 'execute')
       and not has_function_privilege('public', rpc, 'execute')
       and not has_function_privilege('anon', rpc, 'execute')
from (select 'public.insert_annotations_batch(jsonb)'::regprocedure as rpc) f;

select pg_temp.as_user(1);
select public.insert_annotations_batch(jsonb_build_array(
    pg_temp.stroke(34) || jsonb_build_object('lesson_page_id', pg_temp.u(20)),
    pg_temp.stroke(42),
    pg_temp.stroke(43, 1) || '{"lesson_page_id":null}'::jsonb
));
insert into t_results
select '20 owner reads the batch page stroke', count(*) = 1 from public.annotations
where id = pg_temp.u(34) and document_id = pg_temp.u(10) and lesson_page_id = pg_temp.u(20) and page = 0;
insert into t_results
select '21 omitted and null batch links remain score strokes', count(*) = 2 from public.annotations
where id in (pg_temp.u(42), pg_temp.u(43)) and lesson_page_id is null;

select pg_temp.refused('22 owner cannot batch link across documents', $$
    select public.insert_annotations_batch(jsonb_build_array(
        pg_temp.stroke(35) || jsonb_build_object('lesson_page_id', pg_temp.u(21))))
$$, '23503', 'annotations_lesson_page_fk');
select pg_temp.refused('23 batch page strokes must use page zero', $$
    select public.insert_annotations_batch(jsonb_build_array(
        pg_temp.stroke(36, 1) || jsonb_build_object('lesson_page_id', pg_temp.u(20))))
$$, '23514', 'annotations_lesson_page_on_page_zero');

with changed as (
    update public.annotations set lesson_page_id = lesson_page_id where id = pg_temp.u(30) returning lesson_page_id
)
insert into t_results select '24 owner can keep the same link', count(*) = 1 from changed where lesson_page_id = pg_temp.u(20);
select pg_temp.check_fixed_links(25, 'owner');
reset role;

set local role service_role;
select pg_temp.check_fixed_links(26, 'service role');
reset role;

select pg_temp.as_user(2);
select pg_temp.refused('27 editor cannot batch insert a page stroke', $$
    select public.insert_annotations_batch(jsonb_build_array(
        pg_temp.stroke(37) || jsonb_build_object('lesson_page_id', pg_temp.u(20))))
$$, '42501');
select public.insert_annotations_batch(jsonb_build_array(pg_temp.stroke(44, 1)));
insert into t_results
select '28 editor can batch insert a score stroke', count(*) = 1 from public.annotations
where id = pg_temp.u(44) and page = 1 and lesson_page_id is null;
reset role;

set local role anon;
select pg_temp.refused('29 anonymous client cannot execute batch RPC', $$
    select public.insert_annotations_batch('[]'::jsonb)
$$, '42501');
reset role;

select pg_temp.as_user(1);
delete from public.lesson_pages where id = pg_temp.u(20);
reset role;

insert into t_results
select '17 deleting the page removes direct and batch strokes and preserves score strokes',
       not exists (select 1 from public.lesson_pages where id = pg_temp.u(20))
       and array_agg(id order by id) = array[pg_temp.u(40), pg_temp.u(41), pg_temp.u(42), pg_temp.u(43), pg_temp.u(44)]
from public.annotations where document_id = pg_temp.u(10);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
