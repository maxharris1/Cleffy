\set ON_ERROR_STOP on
begin;

create temp table t_results (name text primary key, ok boolean not null, detail text);
grant insert on t_results to authenticated;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac826000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

create function pg_temp.as_user(n int) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
    perform set_config('role', 'authenticated', true);
end $$;

create function pg_temp.stroke(n int, lesson int) returns jsonb language sql stable as $$
    select jsonb_build_object(
        'id', pg_temp.u(n), 'document_id', pg_temp.u(10), 'lesson_page_id', pg_temp.u(lesson),
        'page', 0, 'kind', 'stroke', 'color', '#112233', 'payload', '{"pts":[0,0,1],"w":0.01}'::jsonb,
        'created_by', auth.uid()
    )
$$;

create function pg_temp.refused(label text, statement text, expected_state text, expected_constraint text default null)
returns void language plpgsql as $$
declare failed_constraint text;
begin
    execute statement;
    insert into t_results values (label, false, 'expected ' || expected_state);
exception when others then
    get stacked diagnostics failed_constraint = constraint_name;
    insert into t_results values (
        label, sqlstate = expected_state and (expected_constraint is null or failed_constraint = expected_constraint),
        sqlstate || ' ' || coalesce(nullif(failed_constraint, ''), sqlerrm)
    );
end $$;

create function pg_temp.check_stamps(label text, stamped_page int default null) returns void language sql as $$
    insert into t_results
    select label, count(*) = 3 and bool_and(
        last_written_at is not distinct from case when id = pg_temp.u(stamped_page) then now() end
    ), string_agg(id::text, ', ') filter (where last_written_at is not null)
    from public.lesson_pages where id in (pg_temp.u(20), pg_temp.u(21), pg_temp.u(22))
$$;

grant execute on all functions in schema pg_temp to authenticated;

\ir ../../supabase/migrations/20261227120300_lesson_page_last_written.sql
\ir ../../supabase/migrations/20261227120300_lesson_page_last_written.sql

insert into t_results
select '01 guarded row trigger runs as definer without client execute grants', count(*) = 1
from pg_trigger t join pg_proc p on p.oid = t.tgfoid
where t.tgrelid = 'public.annotations'::regclass and t.tgname = 'annotations_stamp_lesson_page'
  and pg_get_triggerdef(t.oid) like '%AFTER INSERT OR UPDATE ON % FOR EACH ROW WHEN (%new.lesson_page_id IS NOT NULL%)%'
  and p.prosecdef
  and not has_function_privilege('public', p.oid, 'execute')
  and not has_function_privilege('anon', p.oid, 'execute')
  and not has_function_privilege('authenticated', p.oid, 'execute');

insert into auth.users (id, aud, role, email) values
    (pg_temp.u(1), 'authenticated', 'authenticated', 'owner@last-written.test'),
    (pg_temp.u(2), 'authenticated', 'authenticated', 'editor@last-written.test');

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
select pg_temp.check_stamps('02 owner insert stamps only its page', 20);
reset role;

update public.lesson_pages set last_written_at = null where id = pg_temp.u(20);
select pg_temp.as_user(1);
select public.insert_annotations_batch(jsonb_build_array(pg_temp.stroke(31, 22)));
select pg_temp.check_stamps('03 batch insert stamps only its page', 22);
reset role;

update public.lesson_pages set last_written_at = null where id = pg_temp.u(22);
update public.lesson_pages set last_written_at = now() - interval '1 day' where id = pg_temp.u(20);
select pg_temp.as_user(1);
update public.annotations set color = '#445566' where id = pg_temp.u(30);
select pg_temp.check_stamps('04 recoloring replaces the previous stamp', 20);
reset role;

update public.lesson_pages set last_written_at = null where id = pg_temp.u(20);
select pg_temp.as_user(1);
update public.annotations set deleted_at = now() where id = pg_temp.u(30);
select pg_temp.check_stamps('05 tombstone stamps its page', 20);
reset role;

update public.lesson_pages set last_written_at = null where id = pg_temp.u(20);
select pg_temp.as_user(1);
insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
values (pg_temp.u(32), pg_temp.u(10), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid());
update public.annotations set color = '#445566' where id = pg_temp.u(32);
select pg_temp.check_stamps('06 score insert and update leave all pages unstamped');
reset role;

select pg_temp.as_user(2);
select pg_temp.refused('07a editor insert denied', $$
    insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
    values (pg_temp.u(33), pg_temp.u(10), pg_temp.u(20), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid())
$$, '42501');
with changed as (
    update public.annotations set color = '#778899' where id = pg_temp.u(31) returning id
)
insert into t_results select '07b editor update changes no rows', count(*) = 0 from changed;
reset role;
select pg_temp.check_stamps('07c denied editor writes leave all pages unstamped');

select pg_temp.as_user(1);
select pg_temp.refused('08a cross-document insert denied', $$
    insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
    values (pg_temp.u(34), pg_temp.u(10), pg_temp.u(21), 0, 'stroke', '#112233', '{"pts":[0,0,1],"w":0.01}', auth.uid())
$$, '23503', 'annotations_lesson_page_fk');
select pg_temp.check_stamps('08b cross-document insert leaves all pages unstamped');

select pg_temp.refused('09a cross-document batch denied', $$
    select public.insert_annotations_batch(jsonb_build_array(pg_temp.stroke(35, 20), pg_temp.stroke(36, 21)))
$$, '23503', 'annotations_lesson_page_fk');
select pg_temp.check_stamps('09b failed batch leaves even the valid page unstamped');

select public.insert_annotations_batch(jsonb_build_array(pg_temp.stroke(31, 22)));
select pg_temp.check_stamps('10 duplicate batch stroke leaves all pages unstamped');
reset role;

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
