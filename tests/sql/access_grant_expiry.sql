\set ON_ERROR_STOP on
begin;

create temp table t_results (name text, ok boolean not null);
grant insert on t_results to anon, authenticated, service_role;

create function pg_temp.u(n int) returns uuid language sql immutable as $$
    select ('ac789000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

insert into auth.users (id, email)
select pg_temp.u(n), 'expiry-' || n || '@grants.test' from generate_series(1, 4) n;
insert into auth.users (id, email, raw_app_meta_data)
values (pg_temp.u(5), 'expiry-student@students.cleffy.app', '{"user_type":"student"}');
insert into public.managed_students (id, teacher_id, student_user_id, display_name, auth_method, username, claimed_at)
values (pg_temp.u(6), pg_temp.u(1), pg_temp.u(5), 'Student', 'code', 'expiry_student', now());
create temp table roster as select * from public.managed_students where teacher_id = pg_temp.u(1);

insert into public.access_grants (id, tier, duration_days, granted_by, token_hash, token_expires_at,
                                  user_id, accepted_at, starts_at, ends_at)
select pg_temp.u(id), 'teacher', 30, 'Max', lpad(id::text, 64, '0'), now() + interval '1 day',
       pg_temp.u(teacher), now() - interval '30 days', now() - interval '1 day', now() + interval '29 days'
from (values (11, 1), (12, 2), (13, 3), (14, 4), (15, 3)) grants(id, teacher);
insert into public.access_grants (id, tier, duration_days, granted_by, token_hash, token_expires_at)
values (pg_temp.u(16), 'teacher', 30, 'Max', repeat('a', 64), now() + interval '1 day');

insert into public.documents (id, owner_id, title, storage_path, updated_at)
select pg_temp.u(100 * t + n), pg_temp.u(t), 'Score ' || n, pg_temp.u(100 * t + n) || '/original.pdf',
       now() - n * interval '1 minute'
from generate_series(1, 4) t cross join generate_series(1, 5) n;
insert into public.documents (id, owner_id, title, copy_of, copy_kind)
values (pg_temp.u(107), pg_temp.u(1), 'Student copy', pg_temp.u(101), 'student');

insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, price_id, current_period_end)
values ('sub_expiry_live', pg_temp.u(2), 'test', 'teacher', 'active', 'price_teacher', now() + interval '1 month');
update public.access_grants set starts_at = now() - interval '30 days', ends_at = now()
where id in (pg_temp.u(11), pg_temp.u(12), pg_temp.u(13));

set local role service_role;
update public.access_grants set revoked_at = now() where id in (pg_temp.u(14), pg_temp.u(16));
reset role;
insert into t_results
select '01 revoke immediately stamps the grant and archives two originals',
       (select ended_processed_at is not null from public.access_grants where id = pg_temp.u(14))
       and count(*) filter (where archived_at is null) = 3
       and count(*) filter (where archived_at is not null and archived_reason = 'plan_lapse') = 2
from public.documents where owner_id = pg_temp.u(4);

set local role service_role;
insert into t_results values ('02 sweep processes three ended grants', public.process_ended_access_grants() = 3);
reset role;
insert into t_results
select '03 Free keeps the newest three originals and archives the other two',
       array_agg(id order by id) filter (where archived_at is null) = array[pg_temp.u(101), pg_temp.u(102), pg_temp.u(103)]
       and count(*) filter (where archived_at is not null and archived_reason = 'plan_lapse') = 2
from public.documents where owner_id = pg_temp.u(1) and copy_kind is null;
insert into t_results
select '04 student copy stays active', count(*) = 1 from public.documents
where owner_id = pg_temp.u(1) and copy_kind = 'student' and archived_at is null;
insert into t_results
select '05 live own subscription keeps all five scores', count(*) = 5
from public.documents where owner_id = pg_temp.u(2) and archived_at is null;
insert into t_results
select '06 another live grant keeps all five scores', count(*) = 5
from public.documents where owner_id = pg_temp.u(3) and archived_at is null;
insert into t_results
select '07 all three ended grants are stamped', count(*) = 3 from public.access_grants
where id in (pg_temp.u(11), pg_temp.u(12), pg_temp.u(13)) and ended_processed_at is not null;
insert into t_results
select '08 live and unaccepted revoked grants remain unstamped', count(*) = 2 from public.access_grants
where id in (pg_temp.u(15), pg_temp.u(16)) and ended_processed_at is null;
insert into t_results
select '09 teacher roster is unchanged',
       (select array_agg(to_jsonb(r)) from roster r) =
       (select array_agg(to_jsonb(s)) from public.managed_students s where teacher_id = pg_temp.u(1));

update public.access_grants set ended_processed_at = now() - interval '1 hour' where id = pg_temp.u(11);
insert into public.subscriptions (stripe_subscription_id, user_id, mode, tier, status, price_id, current_period_end)
values ('sub_expiry_lapsed', pg_temp.u(1), 'test', 'teacher', 'active', 'price_teacher', now() + interval '1 month');
insert into public.documents (id, owner_id, title, storage_path)
values (pg_temp.u(106), pg_temp.u(1), 'Extra', pg_temp.u(106) || '/original.pdf');
update public.subscriptions set status = 'canceled' where stripe_subscription_id = 'sub_expiry_lapsed';

set local role service_role;
insert into t_results values ('10 second sweep processes nothing', public.process_ended_access_grants() = 0);
update public.access_grants set revoked_at = now() where id = pg_temp.u(11);
insert into t_results values ('11 cannot end a live grant', not public.end_access_grant(pg_temp.u(15)));
reset role;
insert into t_results
select '12 rerun and later revoke preserve the stamp and four active originals',
       (select ended_processed_at = now() - interval '1 hour' from public.access_grants where id = pg_temp.u(11))
       and count(*) = 4 and bool_or(id = pg_temp.u(106))
from public.documents where owner_id = pg_temp.u(1) and copy_kind is null and archived_at is null;

insert into public.access_grants (tier, duration_days, granted_by, token_hash, token_expires_at,
                                  user_id, accepted_at, starts_at, ends_at, revoked_at)
values ('teacher', 30, 'Max', repeat('b', 64), now(), pg_temp.u(1), now() - interval '1 day',
        now() - interval '1 day', now() + interval '29 days', now());
insert into t_results values ('12a sweep picks up an earlier revocation', public.process_ended_access_grants() = 1);
insert into t_results
select '12b earlier revocation brings the lapsed teacher back to three originals', count(*) = 3
from public.documents where owner_id = pg_temp.u(1) and copy_kind is null and archived_at is null;

insert into t_results
select '13 one hourly cron job runs the sweep', count(*) = 1
       and bool_and(active and schedule = '23 * * * *' and command = 'select public.process_ended_access_grants ()')
from cron.job where jobname = 'access-grant-expiry';

create function pg_temp.refused(sql text) returns boolean language plpgsql as $$
begin
    execute sql;
    return false;
exception when insufficient_privilege then
    return true;
end;
$$;
grant execute on function pg_temp.refused(text) to anon, authenticated;
set local role anon;
insert into t_results values
    ('14 anon cannot sweep', pg_temp.refused('select public.process_ended_access_grants()')),
    ('15 anon cannot end a grant', pg_temp.refused('select public.end_access_grant(null)'));
set local role authenticated;
insert into t_results values
    ('16 authenticated cannot sweep', pg_temp.refused('select public.process_ended_access_grants()')),
    ('17 authenticated cannot end a grant', pg_temp.refused('select public.end_access_grant(null)'));
reset role;

select * from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
