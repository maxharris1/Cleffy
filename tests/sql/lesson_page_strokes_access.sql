\set ON_ERROR_STOP on
\o /dev/null
begin;

\ir ../../supabase/migrations/20261227120400_lesson_page_strokes_access.sql
\ir ../../supabase/migrations/20261227120400_lesson_page_strokes_access.sql

create temp table t_results (name text, ok boolean not null, detail text);
grant insert on t_results to authenticated;

insert into t_results
select 'drawable helper restricted to authenticated clients',
       has_function_privilege('authenticated', helper, 'execute')
       and not has_function_privilege('anon', helper, 'execute')
       and not has_function_privilege('public', helper, 'execute')
from (select 'public.lesson_page_drawable(uuid)'::regprocedure as helper) f;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac827000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

create function pg_temp.as_user(n int) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object(
        'sub', pg_temp.u(n), 'role', 'authenticated', 'iat', extract(epoch from now() - interval '1 minute')
    )::text, true);
    perform set_config('role', 'authenticated', true);
end $$;

create function pg_temp.check_inserts(label text, lesson int, allowed boolean, author uuid default auth.uid())
returns void language plpgsql as $$
declare
    path text;
    stroke uuid;
    points jsonb := '{"pts":[0,0,1],"w":0.01}';
begin
    foreach path in array array['direct', 'batch'] loop
        stroke := gen_random_uuid();
        begin
            if path = 'direct' then
                insert into public.annotations (id, document_id, lesson_page_id, page, kind, color, payload, created_by)
                values (stroke, pg_temp.u(11), pg_temp.u(lesson), 0, 'stroke', '#112233', points, author);
            else
                perform public.insert_annotations_batch(jsonb_build_array(jsonb_build_object(
                    'id', stroke, 'document_id', pg_temp.u(11), 'lesson_page_id', pg_temp.u(lesson),
                    'page', 0, 'kind', 'stroke', 'color', '#112233', 'payload', points, 'created_by', author
                )));
            end if;
        exception when insufficient_privilege then
            insert into t_results values (label || ' ' || path, not allowed, sqlstate || ' ' || sqlerrm);
            continue;
        end;
        insert into t_results
        select label || ' ' || path, allowed and count(*) = 1, 'read back ' || count(*)
        from public.annotations where id = stroke and created_by = author
          and lesson_page_id is not distinct from pg_temp.u(lesson);
    end loop;
end $$;

create function pg_temp.check_edits(label text, lesson int, author uuid, allowed boolean)
returns void language plpgsql as $$
declare
    target uuid;
    changed int;
    patched uuid[];
begin
    select id into target from public.annotations
    where lesson_page_id = pg_temp.u(lesson) and created_by = author limit 1;
    insert into t_results values (label || ' reads shared ink', target is not null);
    update public.annotations set color = '#445566' where id = target;
    get diagnostics changed = row_count;
    insert into t_results values (label || ' direct edit', changed = allowed::int);
    patched := public.patch_annotations_batch(jsonb_build_array(jsonb_build_object(
        'id', target, 'document_id', pg_temp.u(11), 'color', '#778899'
    )));
    insert into t_results values (label || ' batch edit',
        patched = case when allowed then array[target] else '{}'::uuid[] end and exists (
            select 1 from public.annotations where id = target
              and color = case when allowed then '#778899' else '#112233' end
        ));
end $$;

create function pg_temp.check_student(actor text, drawable int, locked int, private_page int, other_student int)
returns void language plpgsql as $$
begin
    perform pg_temp.check_inserts(actor || ' drawing off', locked, false);
    perform pg_temp.check_edits(actor || ' drawing off', locked, pg_temp.u(1), false);
    perform pg_temp.check_inserts(actor || ' drawing on', drawable, true);
    perform pg_temp.check_edits(actor || ' drawing on', drawable, auth.uid(), true);

    insert into t_results select actor || ' cannot read private ink', count(*) = 0
    from public.annotations where lesson_page_id = pg_temp.u(private_page);
    insert into t_results select actor || ' cannot read another student''s shared ink', count(*) = 0
    from public.annotations where lesson_page_id = pg_temp.u(other_student);
    perform pg_temp.check_inserts(actor || ' private page', private_page, false);
    perform pg_temp.check_inserts(actor || ' another student''s drawable page', other_student, false);
end $$;

grant execute on all functions in schema pg_temp to authenticated;

insert into auth.users (id, aud, role, email, raw_app_meta_data)
select pg_temp.u(n), 'authenticated', 'authenticated', 'user' || n || '@stroke-access.test',
       case when n in (2, 3) then '{"user_type":"student"}'::jsonb else '{}'::jsonb end
from generate_series(1, 4) n;

insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at)
select pg_temp.u(100 + n), pg_temp.u(1), pg_temp.u(n), 'Student ' || n, 'code', 'stroke_student_' || n, now()
from generate_series(2, 3) n;

insert into public.documents (id, owner_id, title, storage_path)
values (pg_temp.u(10), pg_temp.u(1), 'Etude', pg_temp.u(10)::text || '/original.pdf');
insert into public.documents (id, owner_id, title, copy_of, copy_kind)
values (pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(10), 'group');
insert into public.assignments (id, document_id, student_user_id, assigned_by, access) values
    (pg_temp.u(12), pg_temp.u(11), pg_temp.u(2), pg_temp.u(1), 'view'),
    (pg_temp.u(13), pg_temp.u(11), pg_temp.u(3), pg_temp.u(1), 'edit');
insert into public.document_members (document_id, user_id, role) values
    (pg_temp.u(11), pg_temp.u(2), 'viewer'), (pg_temp.u(11), pg_temp.u(3), 'editor');

select pg_temp.as_user(1);
insert into public.lesson_pages (id, document_id, student_user_id, author_id, position, shared, student_can_draw)
select pg_temp.u(page_id), pg_temp.u(11), pg_temp.u(student), auth.uid(), page_id, shared, draw
from (values (20, 2, true, true), (21, 2, true, false), (22, 2, false, false),
             (30, 3, true, true), (31, 3, true, false), (32, 3, false, false)) pages(page_id, student, shared, draw);

select pg_temp.check_inserts('owner page ' || n, n, true) from unnest(array[20, 21, 22, 30, 31, 32]) n;
reset role;

select pg_temp.as_user(2);
select pg_temp.check_student('viewer', 20, 21, 22, 30);
select pg_temp.check_inserts('viewer cannot sign as owner', 20, false, pg_temp.u(1));
select pg_temp.check_inserts('viewer score ink', null, false);
reset role;

select pg_temp.as_user(3);
select pg_temp.check_student('editor', 30, 31, 32, 20);
select pg_temp.check_inserts('editor score ink', null, true);
reset role;

update public.managed_students set access_revoked_at = now() where student_user_id = pg_temp.u(3);
select pg_temp.as_user(3);
insert into t_results select 'revoked editor cannot read shared ink', count(*) = 0
from public.annotations where lesson_page_id = pg_temp.u(30);
select pg_temp.check_inserts('revoked editor', 30, false);
reset role;

update public.documents set archived_at = now(), archived_reason = 'plan_lapse' where id = pg_temp.u(11);
select pg_temp.as_user(2);
select pg_temp.check_inserts('viewer archived copy', 20, false);
reset role;
update public.documents set archived_at = null, archived_reason = null where id = pg_temp.u(11);

select pg_temp.as_user(1);
update public.lesson_pages set shared = false where id = pg_temp.u(20);
insert into t_results select 'owner still reads student ink after making the page private', count(*) = 2
from public.annotations where lesson_page_id = pg_temp.u(20) and created_by = pg_temp.u(2);
reset role;

select pg_temp.as_user(2);
insert into t_results select 'viewer loses access to their own ink when sharing ends', count(*) = 0
from public.annotations where lesson_page_id = pg_temp.u(20);
reset role;

insert into public.studios (id, owner_id, name) values (pg_temp.u(40), pg_temp.u(4), 'District');
insert into public.studio_members (studio_id, user_id) values (pg_temp.u(40), pg_temp.u(1));
update public.studios set seat_limit = 1 where id = pg_temp.u(40);

select pg_temp.as_user(1);
insert into t_results select 'owner seat read-only on active copy',
    public.caller_seat_read_only() and not public.document_is_archived(pg_temp.u(11));
select pg_temp.check_inserts('read-only owner', 20, false);
reset role;

\o
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
