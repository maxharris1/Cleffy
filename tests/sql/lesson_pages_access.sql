\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean not null, detail text);
grant insert on t_results to authenticated, anon;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac764000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

create function pg_temp.as_user(n int) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object(
        'sub', pg_temp.u(n), 'role', 'authenticated', 'iat', extract(epoch from now() - interval '1 minute')
    )::text, true);
    perform set_config('role', 'authenticated', true);
end $$;

create function pg_temp.denied(label text, statement text) returns void language plpgsql as $$
begin
    execute statement;
    insert into t_results values (label, false, 'expected 42501');
exception when insufficient_privilege then
    insert into t_results values (label, true, sqlstate || ' ' || sqlerrm);
end $$;

grant execute on all functions in schema pg_temp to authenticated, anon;

\ir ../../supabase/migrations/20261225120000_lesson_pages_access.sql
\ir ../../supabase/migrations/20261225120000_lesson_pages_access.sql

insert into t_results
select '01 exactly four policies after two applications',
       array_agg(polname::text order by polname) = array[
           'lesson_pages_delete', 'lesson_pages_insert', 'lesson_pages_select', 'lesson_pages_update'
       ]
from pg_policy where polrelid = 'public.lesson_pages'::regclass;

insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'user' || n || '@lesson-pages.test',
       case when n in (2, 3) then '{"user_type":"student"}'::jsonb else '{}'::jsonb end
from generate_series(1, 4) n;

insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, 'code', 'lesson_student_' || n, now()
from generate_series(2, 3) n;

insert into public.documents (id, owner_id, title, storage_path)
values (pg_temp.u(10), pg_temp.u(1), 'Etude', pg_temp.u(10)::text || '/original.pdf');

insert into public.documents (id, owner_id, title, copy_of, copy_kind)
select pg_temp.u(10 + n), pg_temp.u(1), 'Etude', pg_temp.u(10), 'student'
from generate_series(2, 3) n;

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, author_id, position)
values (pg_temp.u(20), pg_temp.u(12), pg_temp.u(1), 1);
reset role;

insert into public.assignments (id, document_id, student_user_id, assigned_by)
select pg_temp.u(200 + n), pg_temp.u(10 + n), pg_temp.u(n), pg_temp.u(1)
from generate_series(2, 3) n;
insert into public.document_members (document_id, user_id, role)
values (pg_temp.u(12), pg_temp.u(2), 'editor'), (pg_temp.u(13), pg_temp.u(3), 'editor'),
       (pg_temp.u(12), pg_temp.u(3), 'viewer');

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, student_user_id, author_id, position, shared, student_can_draw)
values (pg_temp.u(21), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1), 2, false, false),
       (pg_temp.u(22), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1), 3, true, true);

insert into t_results
select '02 owner inserts and reads all pages, including the original solo page',
       count(*) = 3 and count(*) filter (where id = pg_temp.u(20) and student_user_id is null) = 1
from public.lesson_pages where document_id = pg_temp.u(12);

select pg_temp.denied('03 owner cannot target a student assigned to another copy', $$
    insert into public.lesson_pages (id, document_id, student_user_id, author_id, position)
    values (pg_temp.u(23), pg_temp.u(12), pg_temp.u(3), pg_temp.u(1), 4)$$);
select pg_temp.denied('04 owner cannot name another author', $$
    insert into public.lesson_pages (id, document_id, author_id, position)
    values (pg_temp.u(24), pg_temp.u(12), pg_temp.u(4), 4)$$);
select pg_temp.denied('05 owner cannot supply the last write time', $$
    insert into public.lesson_pages (id, document_id, author_id, position, last_written_at)
    values (pg_temp.u(25), pg_temp.u(12), pg_temp.u(1), 4, now())$$);

update public.lesson_pages
set paper = 'staff', student_can_draw = true, shared = true, title = 'Scales', position = 4
where id = pg_temp.u(21);
insert into t_results
select '06a owner updates all five settings', exists (
    select 1 from public.lesson_pages where id = pg_temp.u(21) and paper = 'staff'
    and student_can_draw and shared and title = 'Scales' and position = 4
);
update public.lesson_pages set shared = false where id = pg_temp.u(22);
insert into t_results
select '06b making a page private also disables drawing', exists (
    select 1 from public.lesson_pages where id = pg_temp.u(22) and not shared and not student_can_draw
);
reset role;

select pg_temp.as_user(2);
insert into t_results
select '07 assigned student sees only the shared page', array_agg(id) is not distinct from array[pg_temp.u(21)]
from public.lesson_pages;
insert into t_results
select '08 shared page is visible by id', count(*) = 1 from public.lesson_pages where id = pg_temp.u(21);
insert into t_results
select '09 private page is invisible even by id', count(*) = 0 from public.lesson_pages where id = pg_temp.u(22);
select pg_temp.denied('10 student cannot insert', $$
    insert into public.lesson_pages (id, document_id, student_user_id, author_id, position)
    values (pg_temp.u(26), pg_temp.u(12), pg_temp.u(2), pg_temp.u(2), 5)$$);
with changed as (
    update public.lesson_pages set title = 'Changed' where id = pg_temp.u(21) returning id
)
insert into t_results select '11 student update affects zero rows', count(*) = 0 from changed;
with removed as (
    delete from public.lesson_pages where id = pg_temp.u(21) returning id
)
insert into t_results select '12 student delete affects zero rows', count(*) = 0 from removed;
reset role;

insert into t_results
select '13 shared page remains intact after student writes', count(*) = 1
from public.lesson_pages where id = pg_temp.u(21) and title = 'Scales';

select pg_temp.as_user(3);
insert into t_results select '14 another student with viewer access sees no pages', count(*) = 0 from public.lesson_pages;
reset role;
select pg_temp.as_user(4);
insert into t_results select '15 outsider sees no pages', count(*) = 0 from public.lesson_pages;
reset role;

update public.managed_students set access_revoked_at = now() where student_user_id = pg_temp.u(2);
select pg_temp.as_user(2);
insert into t_results select '16 revoked student sees no pages', count(*) = 0 from public.lesson_pages;
reset role;
update public.managed_students set access_revoked_at = null where student_user_id = pg_temp.u(2);

select pg_temp.as_user(1);
select public.unassign_score(pg_temp.u(12), pg_temp.u(2));
reset role;
select pg_temp.as_user(2);
insert into t_results select '17 unassigned student sees no pages', count(*) = 0 from public.lesson_pages;
reset role;

select pg_temp.as_user(1);
with removed as (
    delete from public.lesson_pages where id = pg_temp.u(21) returning id
)
insert into t_results select '18 owner deletes one page', count(*) = 1 from removed;
reset role;
insert into t_results select '19 deleted page is gone', count(*) = 0 from public.lesson_pages where id = pg_temp.u(21);

set local role anon;
select pg_temp.denied('20 anon cannot read', $$select id from public.lesson_pages$$);
select pg_temp.denied('21 anon cannot insert', $$
    insert into public.lesson_pages (id, document_id, author_id, position)
    values (pg_temp.u(27), pg_temp.u(12), pg_temp.u(1), 5)$$);
select pg_temp.denied('22 anon cannot update', $$update public.lesson_pages set shared = false$$);
select pg_temp.denied('23 anon cannot delete', $$delete from public.lesson_pages$$);
reset role;

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;

rollback;
