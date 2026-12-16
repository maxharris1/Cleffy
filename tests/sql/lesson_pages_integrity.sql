\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean not null, detail text);
grant insert on t_results to authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac765000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

create function pg_temp.as_user(n int) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object(
        'sub', pg_temp.u(n), 'role', 'authenticated', 'iat', extract(epoch from now() - interval '1 minute')
    )::text, true);
    perform set_config('role', 'authenticated', true);
end $$;

create function pg_temp.refused(
    label text,
    statement text,
    expected_state text,
    expected_pattern text default null
) returns void language plpgsql as $$
declare
    v_state text;
    v_message text;
begin
    execute statement;
    insert into t_results values (label, false, 'expected ' || expected_state);
exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    insert into t_results values (
        label,
        v_state = expected_state and (expected_pattern is null or v_message ilike expected_pattern),
        v_state || ' ' || v_message
    );
end $$;

grant execute on all functions in schema pg_temp to authenticated, service_role;

insert into auth.users (id, aud, role, email, raw_app_meta_data)
values (pg_temp.u(1), 'authenticated', 'authenticated', 'teacher@lesson-pages-integrity.test', '{}'::jsonb),
       (pg_temp.u(2), 'authenticated', 'authenticated', 'student@lesson-pages-integrity.test', '{"user_type":"student"}'::jsonb);

insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at)
values (pg_temp.u(102), pg_temp.u(1), pg_temp.u(2), 'Student 2', 'code', 'lesson_integrity_student_2', now());

insert into public.documents (id, owner_id, title, storage_path)
values (pg_temp.u(10), pg_temp.u(1), 'Prelude', pg_temp.u(10)::text || '/original.pdf');

insert into public.documents (id, owner_id, title, copy_of, copy_kind)
values (pg_temp.u(12), pg_temp.u(1), 'Prelude', pg_temp.u(10), 'student');

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, author_id, position)
values (pg_temp.u(20), pg_temp.u(12), pg_temp.u(1), 1);
reset role;

insert into public.assignments (id, document_id, student_user_id, assigned_by)
values (pg_temp.u(202), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1));

insert into public.document_members (document_id, user_id, role)
values (pg_temp.u(12), pg_temp.u(2), 'editor');

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, student_user_id, author_id, noted_on, position, shared, student_can_draw)
values (pg_temp.u(21), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1), date '2026-12-01', 2, true, true),
       (pg_temp.u(22), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1), date '2026-12-01', 3, true, true),
       (pg_temp.u(23), pg_temp.u(12), pg_temp.u(2), pg_temp.u(1), date '2026-12-01', 4, true, false);

update public.lesson_pages
set shared = false, student_can_draw = true
where id = pg_temp.u(21);

insert into t_results
select '01 setting shared false with student_can_draw true leaves both false',
       exists (
           select 1 from public.lesson_pages
           where id = pg_temp.u(21) and not shared and not student_can_draw
       );

update public.lesson_pages
set shared = false
where id = pg_temp.u(22);

insert into t_results
select '02 setting shared false on a drawing page clears student_can_draw',
       exists (
           select 1 from public.lesson_pages
           where id = pg_temp.u(22) and not shared and not student_can_draw
       );

select pg_temp.refused('03 owner cannot update student_user_id', $$
    update public.lesson_pages set student_user_id = null where id = pg_temp.u(21)$$,
    '42501', '%permission denied%');
select pg_temp.refused('04 owner cannot update noted_on', $$
    update public.lesson_pages set noted_on = date '2026-12-02' where id = pg_temp.u(21)$$,
    '42501', '%permission denied%');
select pg_temp.refused('05 owner cannot update author_id', $$
    update public.lesson_pages set author_id = pg_temp.u(2) where id = pg_temp.u(21)$$,
    '42501', '%permission denied%');
reset role;

set local role service_role;
select pg_temp.refused('06 service_role cannot update student_user_id', $$
    update public.lesson_pages set student_user_id = null where id = pg_temp.u(21)$$,
    '42501', '%fixed after insert%');
select pg_temp.refused('07 service_role cannot update noted_on', $$
    update public.lesson_pages set noted_on = date '2026-12-02' where id = pg_temp.u(21)$$,
    '42501', '%fixed after insert%');
select pg_temp.refused('08 service_role cannot update author_id', $$
    update public.lesson_pages set author_id = pg_temp.u(2) where id = pg_temp.u(21)$$,
    '42501', '%fixed after insert%');
reset role;

insert into t_results
select '09 fixed columns still match insert values',
       exists (
           select 1 from public.lesson_pages
           where id = pg_temp.u(21)
             and student_user_id = pg_temp.u(2)
             and noted_on = date '2026-12-01'
             and author_id = pg_temp.u(1)
       );

insert into t_results
select '20 solo page stays shared with null student_user_id after assignment',
       exists (
           select 1 from public.lesson_pages
           where id = pg_temp.u(20) and student_user_id is null and shared
       );

select pg_temp.as_user(2);
insert into t_results
select '21 solo page invisible to later-assigned student by id',
       count(*) = 0
from public.lesson_pages where id = pg_temp.u(20);
insert into t_results
select '22 solo page absent from list while targeted shared page is visible',
       array_agg(id order by id) is not distinct from array[pg_temp.u(23)]
from public.lesson_pages;
reset role;

select pg_temp.as_user(1);
select pg_temp.refused('23 solo page cannot be retargeted by owner', $$
    update public.lesson_pages set student_user_id = pg_temp.u(2) where id = pg_temp.u(20)$$,
    '42501', '%permission denied%');
reset role;

set local role service_role;
select pg_temp.refused('24 solo page cannot be retargeted by service_role', $$
    update public.lesson_pages set student_user_id = pg_temp.u(2) where id = pg_temp.u(20)$$,
    '42501', '%fixed after insert%');
reset role;

select pg_temp.as_user(2);
insert into t_results
select '25 solo page still invisible by id after retarget attempts',
       count(*) = 0
from public.lesson_pages where id = pg_temp.u(20);
reset role;

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;

rollback;
