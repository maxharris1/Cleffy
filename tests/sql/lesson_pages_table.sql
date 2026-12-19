-- SQL proof for 20261221120000_lesson_pages.sql (#763). Applies the migration
-- twice and rolls back. psql only (it `\ir`s the migration):
--   bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/lesson_pages_table.sql
\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $f$
    select ('ac763000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;

create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin
    execute p_sql into v;
    insert into t_results values (p_name, coalesce(v, false), null);
exception when others then
    insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm);
end $f$;

create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
    execute p_sql;
    insert into t_results values (p_name, false, 'no error raised');
exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;

create function pg_temp.same(p_name text, p_actual text, p_expected text) returns void language plpgsql as $f$
declare v_extra text; v_missing text;
begin
    execute format('select string_agg(x::text, E''\n'') from ((%s) except (%s)) x', p_actual, p_expected) into v_extra;
    execute format('select string_agg(x::text, E''\n'') from ((%s) except (%s)) x', p_expected, p_actual) into v_missing;
    insert into t_results values (p_name, v_extra is null and v_missing is null,
        nullif(concat_ws(' ', 'unexpected: ' || v_extra, 'missing: ' || v_missing), ''));
end $f$;

create function pg_temp.as_role(p_role text) returns void language plpgsql as $f$
begin
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', p_role)::text, true);
    perform set_config('role', p_role, true);
end $f$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

\ir ../../supabase/migrations/20261221120000_lesson_pages.sql
\ir ../../supabase/migrations/20261221120000_lesson_pages.sql

insert into auth.users (id, aud, role, email) values
    (pg_temp.u(1), 'authenticated', 'authenticated', 'teacher@lesson-pages.test');

insert into public.documents (id, owner_id, title, storage_path)
values (pg_temp.u(10), pg_temp.u(1), 'Lesson pages proof', pg_temp.u(10)::text || '/original.pdf');

insert into public.lesson_pages (id, document_id, author_id, position)
values (pg_temp.u(20), pg_temp.u(10), pg_temp.u(1), 1);

select pg_temp.same('01 the columns, types, nullability and defaults are the pinned list', $q$
    select column_name::text, data_type::text, is_nullable::text, column_default::text
    from information_schema.columns
    where table_schema = 'public' and table_name = 'lesson_pages'$q$, $q$
    values ('id', 'uuid', 'NO', null),
           ('document_id', 'uuid', 'NO', null),
           ('student_user_id', 'uuid', 'YES', null),
           ('author_id', 'uuid', 'NO', null),
           ('noted_on', 'date', 'NO', 'CURRENT_DATE'),
           ('position', 'integer', 'NO', null),
           ('paper', 'text', 'NO', '''blank''::text'),
           ('student_can_draw', 'boolean', 'NO', 'false'),
           ('shared', 'boolean', 'NO', 'true'),
           ('title', 'text', 'YES', null),
           ('last_written_at', 'timestamp with time zone', 'YES', null),
           ('created_at', 'timestamp with time zone', 'NO', 'now()'),
           ('updated_at', 'timestamp with time zone', 'NO', 'now()')$q$);

select pg_temp.chk('02 a minimal insert reads back blank paper, shared, no student drawing, today', $q$
    select paper = 'blank' and shared and not student_can_draw and noted_on = current_date
       and student_user_id is null and title is null and last_written_at is null
    from public.lesson_pages where id = pg_temp.u(20)$q$);

select pg_temp.refused('03 paper must be blank or staff', $q$
    insert into public.lesson_pages (id, document_id, author_id, position, paper)
    values (pg_temp.u(21), pg_temp.u(10), pg_temp.u(1), 1, 'lined')$q$, '23514');

select pg_temp.refused('04 position starts at 1', $q$
    insert into public.lesson_pages (id, document_id, author_id, position)
    values (pg_temp.u(22), pg_temp.u(10), pg_temp.u(1), 0)$q$, '23514');

select pg_temp.chk('05 the table check backs up the rule that a private page has no student drawing', $q$
    select exists (select 1 from pg_constraint
                   where conrelid = 'public.lesson_pages'::regclass and contype = 'c'
                     and conname = 'lesson_pages_private_no_drawing')$q$);

select pg_temp.chk('06 document_id, student_user_id and author_id cascade on delete', $q$
    select count(*) = 3 from pg_constraint
    where conrelid = 'public.lesson_pages'::regclass and contype = 'f' and confdeltype = 'c'$q$);

select pg_temp.chk('07 the touch and guard triggers exist once each after two applies', $q$
    select array_agg(tgname::text order by tgname) = array['lesson_pages_guard_columns', 'lesson_pages_touch']
    from pg_trigger where tgrelid = 'public.lesson_pages'::regclass and not tgisinternal$q$);

select pg_temp.chk('08 row level security is on', $q$
    select relrowsecurity from pg_class where oid = 'public.lesson_pages'::regclass$q$);

select pg_temp.chk('10 anon holds no table or column privilege', $q$
    select not has_table_privilege('anon', 'public.lesson_pages', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
       and not has_any_column_privilege('anon', 'public.lesson_pages', 'SELECT, INSERT, UPDATE, REFERENCES')$q$);

select pg_temp.chk('11 authenticated holds no table or column privilege in this part', $q$
    select not has_table_privilege('authenticated', 'public.lesson_pages', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
       and not has_any_column_privilege('authenticated', 'public.lesson_pages', 'SELECT, INSERT, UPDATE, REFERENCES')$q$);

select pg_temp.chk('12 service_role holds select, insert, update and delete', $q$
    select has_table_privilege('service_role', 'public.lesson_pages', 'SELECT')
       and has_table_privilege('service_role', 'public.lesson_pages', 'INSERT')
       and has_table_privilege('service_role', 'public.lesson_pages', 'UPDATE')
       and has_table_privilege('service_role', 'public.lesson_pages', 'DELETE')$q$);

select pg_temp.chk('13 clients cannot call the guard function', $q$
    select not has_function_privilege('anon', 'public.lesson_pages_guard_columns()', 'EXECUTE')
       and not has_function_privilege('authenticated', 'public.lesson_pages_guard_columns()', 'EXECUTE')$q$);

select pg_temp.as_role('anon');
select pg_temp.refused('20 anon cannot select', $q$select count(*) from public.lesson_pages$q$, '42501');
select pg_temp.refused('21 anon cannot insert', $q$
    insert into public.lesson_pages (id, document_id, author_id, position)
    values (pg_temp.u(23), pg_temp.u(10), pg_temp.u(1), 2)$q$, '42501');
select pg_temp.refused('22 anon cannot update', $q$update public.lesson_pages set title = 'x'$q$, '42501');
select pg_temp.refused('23 anon cannot delete', $q$delete from public.lesson_pages$q$, '42501');
reset role;

select pg_temp.as_role('authenticated');
select pg_temp.refused('30 authenticated cannot select', $q$select count(*) from public.lesson_pages$q$, '42501');
select pg_temp.refused('31 authenticated cannot insert', $q$
    insert into public.lesson_pages (id, document_id, author_id, position)
    values (pg_temp.u(24), pg_temp.u(10), pg_temp.u(1), 2)$q$, '42501');
select pg_temp.refused('32 authenticated cannot update', $q$update public.lesson_pages set title = 'x'$q$, '42501');
select pg_temp.refused('33 authenticated cannot delete', $q$delete from public.lesson_pages$q$, '42501');
reset role;

select pg_temp.as_role('service_role');
select pg_temp.chk('40 service_role reads, inserts and updates a page', $q$
    with ins as (
        insert into public.lesson_pages (id, document_id, author_id, position)
        values (pg_temp.u(25), pg_temp.u(10), pg_temp.u(1), 2) returning id
    ), upd as (
        update public.lesson_pages set title = 'Scales' where id = pg_temp.u(20) returning id
    )
    select (select count(*) from ins) = 1 and (select count(*) from upd) = 1
       and (select count(*) from public.lesson_pages where id = pg_temp.u(20)) = 1$q$);
select pg_temp.chk('41 service_role deletes a page', $q$
    with del as (delete from public.lesson_pages where id = pg_temp.u(25) returning id)
    select count(*) = 1 from del$q$);
reset role;

select name, ok, detail from t_results order by name;

select count(*) filter (where not ok) as failures, count(*) as total from t_results;

rollback;
