\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean, detail text);
create function pg_temp.chk(p_name text, p_ok boolean, p_detail text default null) returns void language sql as $$
    insert into t_results values (p_name, coalesce(p_ok, false), p_detail);
$$;
create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ad0b0898-11b0-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
$$;

select pg_temp.chk('00 documents_touch still uses the invoker function with a fixed search path', exists (
    select 1 from pg_trigger t join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.documents'::regclass and t.tgname = 'documents_touch'
      and p.oid = 'public.documents_touch_updated_at()'::regprocedure
      and not p.prosecdef and 'search_path=public' = any(p.proconfig)
      and not has_function_privilege('anon', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute')
));

insert into auth.users (id, email) values (pg_temp.u(1), 'touch@teachers.test');
insert into auth.users (id, aud, role, email, raw_app_meta_data) values
(pg_temp.u(2), 'authenticated', 'authenticated', 'touch@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
values (pg_temp.u(102), pg_temp.u(1), pg_temp.u(2), 'Student', null, 'code', 'touch_student', now());

insert into public.documents (id, owner_id, title, storage_path, updated_at, added_by_student, archived_at, archived_reason) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10) || '/original.pdf', now() - interval '180 days', pg_temp.u(2), null, null),
(pg_temp.u(11), pg_temp.u(1), 'Etude', pg_temp.u(11) || '/original.pdf', now() - interval '180 days', pg_temp.u(2), now() - interval '90 days', 'plan_lapse'),
(pg_temp.u(12), pg_temp.u(1), 'Waltz', pg_temp.u(12) || '/original.pdf', now() - interval '1 day', null, null, null);

delete from auth.users where id = pg_temp.u(2);

select pg_temp.chk(expected.name,
    d.owner_id = pg_temp.u(1) and d.added_by_student is null
    and (d.archived_at is null) = (expected.reason is null)
    and d.archived_reason is not distinct from expected.reason
    and d.updated_at = now() - interval '180 days',
    format('attribution cleared=%s, time since edit=%s', d.added_by_student is null, now() - d.updated_at))
from (values
    (10, '01 active original loses attribution and keeps its edit time', null),
    (11, '02 archived original loses attribution and keeps its edit time', 'plan_lapse')
) as expected(n, name, reason)
left join public.documents d on d.id = pg_temp.u(expected.n);

select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true) as claims \gset
set local role authenticated;
select public.library_documents('recent') -> 'documents' as recent \gset
reset role;
select pg_temp.chk('03 the newer score still leads the teacher''s Recent list',
    :'recent'::jsonb -> 0 ->> 'id' = pg_temp.u(12)::text
    and :'recent'::jsonb @> jsonb_build_array(jsonb_build_object('id', pg_temp.u(10))));

update public.documents set title = 'Sonata revised' where id = pg_temp.u(10);
select pg_temp.chk('04 a title edit advances the edit time', (
    select updated_at = now() from public.documents where id = pg_temp.u(10)
));

update public.documents set archived_at = now(), archived_reason = 'plan_lapse' where id = pg_temp.u(12);
select pg_temp.chk('05 archiving keeps the edit time', (
    select archived_reason = 'plan_lapse' and updated_at = now() - interval '1 day'
    from public.documents where id = pg_temp.u(12)
));

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
