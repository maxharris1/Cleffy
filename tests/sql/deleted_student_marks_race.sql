-- Behaviour proof for 20270114120000_deleted_student_marks_stay_gone.sql: the
-- races between Delete student and a write that a single-transaction proof
-- (tests/sql/deleted_student_marks_stay_gone.sql) cannot show, each between
-- two real sessions.
--
-- NOT RUN YET as a race: written without a database it may commit to. Only its
-- statements were tried, one after the other in one rolled-back session. Drop
-- this note once it has passed.
--
--   R1 an edit of the student's mark, then the deletion: the deletion waits
--      for the edit and empties what it wrote;
--   R2 the deletion, then the edit: the edit waits, is answered as done and
--      leaves the mark emptied;
--   R3 a lesson history day naming the student's marks, then the deletion: it
--      waits for the day and cleans it (without the scores' lock it would miss
--      a day that was not committed yet);
--   R4 the deletion, then the day: it waits and is stored without the marks;
--   R5 an assignment copying the marks, then the deletion: it waits, and
--      empties the copies too (without the scores' lock the copies kept the
--      ink);
--   R6 the deletion, then the assignment: it waits and copies none of them;
--   R7 the clean-up removing an old erased mark, then the deletion: the mark's
--      id is still listed, and an insert under it goes in emptied;
--   R8 two students of the same two scores deleted at once: no deadlock.
--
-- What a failure looks like: an `a` check that reads `f` means a session did
-- not wait, so the lock it names is not taken. A `b` or `c` check that reads
-- `f` with `ink left` means the content survived the race. `deadlock` in a
-- detail means two sessions took their locks in opposite orders.
--
-- The sessions are dblink connections as postgres that COMMIT their own rows
-- (random ids per run), deleted again at the start and the end. Run it on the
-- local CI stack or a throwaway database only, with the migration applied and
-- Realtime started:
--
--     bash scripts/ci/sql-proof.sh "$DB_URL" tests/sql/deleted_student_marks_race.sql
--
-- The dblink sessions log in with the local stack's password; pass
-- -v peer_password=... to psql for any other. Every row should read `t`; the
-- last line is `failures | total`.
\set ON_ERROR_STOP on
\if :{?peer_password}
\else
\set peer_password postgres
\endif
\o /dev/null
begin;
create temp table t_results (name text, ok boolean, detail text);
create temp table t_out (label text primary key, answer text);
create function pg_temp.note(p_name text, p_ok boolean, p_detail text default null) returns void language sql as $f$
    insert into t_results values (p_name, coalesce(p_ok, false), p_detail)
$f$;
select set_config('race.run', substr(md5(random()::text || clock_timestamp()::text), 1, 8), false);
create function pg_temp.x(n int) returns uuid language sql stable as $f$
    select (current_setting('race.run') || '-0114-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$f$;

-- >>> sessions
create extension if not exists dblink with schema extensions;
select set_config('race.peer_password', :'peer_password', false);
create function pg_temp.peer() returns text language sql as $f$
    select format('host=%s port=%s dbname=%s user=postgres password=%s',
        host(inet_server_addr()), inet_server_port(), current_database(), current_setting('race.peer_password'))
$f$;
select extensions.dblink_connect('a', pg_temp.peer());
select extensions.dblink_connect('b', pg_temp.peer());
create temp table t_pid (conn text primary key, pid int);
insert into t_pid select c, r.pid from unnest(array['a', 'b']) c,
    lateral extensions.dblink(c, 'select pg_backend_pid()') as r(pid int);
create function pg_temp.on(p_conn text, p_sql text) returns text language sql as $f$ select extensions.dblink_exec(p_conn, p_sql) $f$;
-- The value of expression p_expr in session p_conn, waiting for it.
create function pg_temp.q(p_conn text, p_expr text) returns text language sql as $f$
    select r.v from extensions.dblink(p_conn, 'select (' || p_expr || ')::text') as r(v text)
$f$;
-- Sends p_sql (one statement, one text column or a command) without waiting.
create function pg_temp.send(p_conn text, p_sql text) returns int language sql as $f$ select extensions.dblink_send_query(p_conn, p_sql) $f$;
-- Whether session p_conn is (or within 10 s comes to be) waiting on a lock.
create function pg_temp.waits(p_conn text) returns boolean language plpgsql as $f$
begin
    for i in 1 .. 200 loop
        if exists (select 1 from pg_locks l join t_pid p on p.pid = l.pid where p.conn = p_conn and not l.granted) then
            return true;
        end if;
        perform pg_sleep(0.05);
    end loop;
    return false;
end $f$;
-- The answer to what p_conn was sent: its value, a command's status, or
-- 'ERROR: ' and the message.
create function pg_temp.answer(p_conn text) returns text language plpgsql as $f$
declare v text;
begin
    select r.v into v from extensions.dblink_get_result(p_conn, false) as r(v text);
    if v is null then
        v := 'ERROR: ' || extensions.dblink_error_message(p_conn);
    end if;
    perform * from extensions.dblink_get_result(p_conn, false) as r(v text);
    return v;
end $f$;
-- <<< sessions
create function pg_temp.keep(p_label text, p_answer text) returns void language sql as $f$
    insert into t_out values (p_label, p_answer) on conflict (label) do update set answer = excluded.answer
$f$;
create function pg_temp.got(p_label text) returns text language sql as $f$ select answer from t_out where label = p_label $f$;
-- In session p_conn's open transaction: act as user n, or as student-provision.
create function pg_temp.as_user(p_conn text, n int) returns text language sql as $f$
    select pg_temp.on(p_conn, format($s$set local "request.jwt.claims" to %L; set local role authenticated$s$,
        json_build_object('sub', pg_temp.x(n), 'role', 'authenticated', 'iat', floor(extract(epoch from clock_timestamp())))::text))
$f$;
create function pg_temp.as_service(p_conn text) returns text language sql as $f$
    select pg_temp.on(p_conn, $s$set local "request.jwt.claims" to '{"role":"service_role"}'; set local role service_role$s$)
$f$;
create function pg_temp.deletion(n int) returns text language sql as $f$
    select format('select public.revoke_and_scrub_student(%L)::text', pg_temp.x(n))
$f$;
create function pg_temp.ink() returns jsonb language sql immutable as $f$ select '{"pts":[0.777,0.1,0.5],"w":0.005}'::jsonb $f$;
-- Whether mark n is there, erased and emptied; else what is wrong with it.
create function pg_temp.mark(n int) returns text language sql volatile as $f$
    select coalesce((select case when a.payload <> '{"pts":[0,0,0],"w":0.001}' then 'ink left' when a.deleted_at is null then 'live' else 'emptied' end
                     from public.annotations a where a.id = pg_temp.x(n)), 'missing')
$f$;
create function pg_temp.history(p_doc int) returns text language sql volatile as $f$
    select coalesce((select case when s.payload::text like '%0.777%' then 'ink left' else 'marks: ' || jsonb_array_length(s.payload) end
                     from public.annotation_snapshots s where s.document_id = pg_temp.x(p_doc)), 'missing')
$f$;
-- The insert of a history day on score p_doc naming mark n and one other.
create function pg_temp.save_day(p_doc int, n int, p_by int) returns text language sql as $f$
    select format($s$insert into public.annotation_snapshots (id, document_id, captured_on, payload) values (%L, %L, current_date, %L)$s$,
        pg_temp.x(p_doc + 200), pg_temp.x(p_doc), jsonb_build_array(
            jsonb_build_object('id', pg_temp.x(n), 'createdBy', pg_temp.x(p_by), 'payload', pg_temp.ink()),
            jsonb_build_object('id', pg_temp.x(999), 'createdBy', pg_temp.x(1), 'payload', '{}'::jsonb)))
$f$;
create function pg_temp.redraw(n int, p_doc int) returns text language sql as $f$
    select format('select public.patch_annotations_batch(%L::jsonb)::text', jsonb_build_array(jsonb_build_object(
        'id', pg_temp.x(n), 'document_id', pg_temp.x(p_doc), 'deleted_at', null, 'color', '#f00', 'payload', pg_temp.ink())))
$f$;

-- The copies assign_copies makes, and their marks, have ids of their own:
-- recorded before they go.
create function pg_temp.cleanup() returns void language plpgsql as $f$
begin
perform pg_temp.on('a', 'create temp table if not exists race_copies (id uuid primary key)');
perform pg_temp.on('a', $s$insert into race_copies select id from public.documents where title like 'Ink race %' and copy_kind is not null
    union select a.id from public.annotations a join public.documents d on d.id = a.document_id
    where d.title like 'Ink race %' and d.copy_kind is not null on conflict do nothing$s$);
perform pg_temp.on('a', $s$delete from public.documents where title like 'Ink race %' and copy_kind is not null$s$);
perform pg_temp.on('a', $s$delete from public.documents where title like 'Ink race %'$s$);
perform pg_temp.on('a', $s$delete from public.managed_students where username like 'inkrace_%'$s$);
perform pg_temp.on('a', $s$delete from auth.users where email like '%@ink-race.test'$s$);
perform pg_temp.on('a', $s$delete from public.deleted_student_mark_ids where id::text ~ '^[0-9a-f]{8}-0114-4000-8000-0000000003[0-9]{2}$'$s$);
perform pg_temp.on('a', $s$delete from public.document_storage_cleanup where document_id::text ~ '^[0-9a-f]{8}-0114-4000-8000-0000000001[0-9]{2}$'$s$);
perform pg_temp.on('a', $s$delete from realtime.messages where topic ~ '^doc(-db)?:[0-9a-f]{8}-0114-4000-8000-0000000001[0-9]{2}(:[0-9]+)?$'$s$);
perform pg_temp.on('a', 'delete from public.deleted_student_mark_ids where id in (select id from race_copies)');
perform pg_temp.on('a', 'delete from public.document_storage_cleanup where document_id in (select id from race_copies)');
perform pg_temp.on('a', $s$delete from realtime.messages m using race_copies c where m.topic ~ ('^doc(-db)?:' || c.id::text || '(:[0-9]+)?$')$s$);
end $f$;
select pg_temp.cleanup();

-- Teachers 1 to 4, two or three scores each (the free plan's cap); students
-- 11 to 19, student 10 + n for race n, 19 the second one of R8, and 20, who
-- drew nothing and gets the copies. Scores 101 to
-- 109, their marks 301 to 309 (R8: scores 108 and 109, 308 and 309 by student
-- 18, 318 and 319 by student 19).
select pg_temp.on('a', format($s$insert into auth.users (id, email, raw_app_meta_data)
    select (%1$L || '-0114-4000-8000-' || lpad(n::text, 12, '0'))::uuid, %1$L || '-' || n || '@ink-race.test',
           case when n > 10 then '{"user_type":"student"}'::jsonb else '{}'::jsonb end
    from unnest(array[1, 2, 3, 4, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) n$s$, current_setting('race.run')));
create function pg_temp.teacher(p_doc int) returns int language sql immutable as $f$
    select case when p_doc <= 102 then 1 when p_doc <= 104 then 2 when p_doc <= 106 then 3 else 4 end
$f$;
select pg_temp.on('a', format($s$insert into public.documents (id, owner_id, title, storage_path) values (%L, %L, %L, %L)$s$,
    pg_temp.x(d), pg_temp.x(pg_temp.teacher(d)), 'Ink race ' || d, pg_temp.x(d) || '/original.pdf')) from generate_series(101, 109) d;
select pg_temp.on('a', format($s$insert into public.managed_students (id, teacher_id, student_user_id, display_name, login_code_hash, auth_method, username, claimed_at)
    values (%L, %L, %L, 'x', null, 'code', %L, now())$s$,
    pg_temp.x(n + 400), pg_temp.x(case when n = 20 then 3 else pg_temp.teacher(least(n + 90, 108)) end), pg_temp.x(n), 'inkrace_' || current_setting('race.run') || '_' || n))
from generate_series(11, 20) n;
select pg_temp.on('a', format($s$insert into public.annotations (id, document_id, page, kind, color, payload, created_by) values (%L, %L, 0, 'stroke', '#000', %L, %L)$s$,
    pg_temp.x(m.id), pg_temp.x(m.doc), pg_temp.ink(), pg_temp.x(m.by)))
from (values (301, 101, 11), (302, 102, 12), (303, 103, 13), (304, 104, 14), (305, 105, 15), (306, 106, 16), (307, 107, 17),
             (308, 108, 18), (309, 109, 18), (318, 108, 19), (319, 109, 19)) m (id, doc, by);
select pg_temp.note('00 the fixtures are committed, content and all', (select count(*) = 11 and bool_and(a.payload = pg_temp.ink())
    from public.annotations a where a.document_id in (select pg_temp.x(d) from generate_series(101, 109) d)));

-- R1. An edit, then the deletion
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 1);
select pg_temp.q('b', '(' || pg_temp.redraw(301, 101) || ')');
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.send('a', pg_temp.deletion(11));
select pg_temp.note('R1a the deletion waits for the open edit', pg_temp.waits('a'));
select pg_temp.on('b', 'commit');
select pg_temp.keep('R1', pg_temp.answer('a'));
select pg_temp.on('a', 'commit');
select pg_temp.note('R1b and goes through', pg_temp.got('R1') not like 'ERROR%', pg_temp.got('R1'));
select pg_temp.note('R1c the mark is emptied, what the edit wrote included', pg_temp.mark(301) = 'emptied', pg_temp.mark(301));

-- R2. The deletion, then an edit
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.q('a', '(' || pg_temp.deletion(12) || ')');
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 1);
select pg_temp.send('b', pg_temp.redraw(302, 102));
select pg_temp.note('R2a the edit waits for the open deletion', pg_temp.waits('b'));
select pg_temp.on('a', 'commit');
select pg_temp.keep('R2', pg_temp.answer('b'));
select pg_temp.on('b', 'commit');
select pg_temp.note('R2b the edit is answered as done', pg_temp.got('R2') = '{' || pg_temp.x(302) || '}', pg_temp.got('R2'));
select pg_temp.note('R2c the mark stays emptied', pg_temp.mark(302) = 'emptied', pg_temp.mark(302));

-- R3. A history day, then the deletion
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 2);
select pg_temp.on('b', pg_temp.save_day(103, 303, 13));
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.send('a', pg_temp.deletion(13));
select pg_temp.note('R3a the deletion waits for the open history day', pg_temp.waits('a'));
select pg_temp.on('b', 'commit');
select pg_temp.keep('R3', pg_temp.answer('a'));
select pg_temp.on('a', 'commit');
select pg_temp.note('R3b and goes through, cleaning that day', pg_temp.got('R3')::jsonb ->> 'snapshots' = '1', pg_temp.got('R3'));
select pg_temp.note('R3c the day keeps only the other mark', pg_temp.history(103) = 'marks: 1', pg_temp.history(103));

-- R4. The deletion, then a history day
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.q('a', '(' || pg_temp.deletion(14) || ')');
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 2);
select pg_temp.send('b', pg_temp.save_day(104, 304, 14));
select pg_temp.note('R4a the history day waits for the open deletion', pg_temp.waits('b'));
select pg_temp.on('a', 'commit');
select pg_temp.keep('R4', pg_temp.answer('b'));
select pg_temp.on('b', 'commit');
select pg_temp.note('R4b the day is saved', pg_temp.got('R4') = 'INSERT 0 1', pg_temp.got('R4'));
select pg_temp.note('R4c without the student''s mark', pg_temp.history(104) = 'marks: 1', pg_temp.history(104));

-- R5. An assignment with marks, then the deletion. The copy goes to student 20.
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 3);
select pg_temp.keep('R5-copy', pg_temp.q('b', format('public.assign_copies(%L, array[%L]::uuid[], p_include_marks => true)', pg_temp.x(105), pg_temp.x(20))));
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.send('a', pg_temp.deletion(15));
select pg_temp.note('R5a the deletion waits for the open assignment', pg_temp.waits('a'));
select pg_temp.on('b', 'commit');
select pg_temp.keep('R5', pg_temp.answer('a'));
select pg_temp.on('a', 'commit');
select pg_temp.note('R5b and empties the mark and its copy', pg_temp.got('R5')::jsonb ->> 'annotations' = '2', pg_temp.got('R5'));
select pg_temp.note('R5c no ink is left in the copy', (select count(*) = 1 and bool_and(a.payload <> pg_temp.ink() and a.deleted_at is not null)
    from public.annotations a where a.document_id = pg_temp.got('R5-copy')::uuid));

-- R6. The deletion, then an assignment with marks, to student 20.
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.q('a', '(' || pg_temp.deletion(16) || ')');
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 3);
select pg_temp.send('b', format('select public.assign_copies(%L, array[%L]::uuid[], p_include_marks => true)::text', pg_temp.x(106), pg_temp.x(20)));
select pg_temp.note('R6a the assignment waits for the open deletion', pg_temp.waits('b'));
select pg_temp.on('a', 'commit');
select pg_temp.keep('R6', pg_temp.answer('b'));
select pg_temp.on('b', 'commit');
select pg_temp.note('R6b the assignment goes through', pg_temp.got('R6') not like 'ERROR%', pg_temp.got('R6'));
select pg_temp.note('R6c and copies none of the student''s marks', not exists (
    select 1 from public.annotations a join public.documents d on d.id = a.document_id where d.copy_of = pg_temp.x(106)));

-- R7. The clean-up of an old erased mark, then the deletion. Compaction works
-- on the whole table, so its delete of this one row stands in for it.
select pg_temp.on('a', format('update public.annotations set deleted_at = now() where id = %L', pg_temp.x(307)));
select pg_temp.on('b', 'begin');
select pg_temp.on('b', format('delete from public.annotations where id = %L', pg_temp.x(307)));
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.send('a', pg_temp.deletion(17));
select pg_temp.note('R7a the deletion waits for the open clean-up', pg_temp.waits('a'));
select pg_temp.on('b', 'commit');
select pg_temp.keep('R7', pg_temp.answer('a'));
select pg_temp.on('a', 'commit');
select pg_temp.note('R7b and goes through', pg_temp.got('R7') not like 'ERROR%', pg_temp.got('R7'));
select pg_temp.on('b', 'begin');
select pg_temp.as_user('b', 4);
select pg_temp.on('b', format($s$insert into public.annotations (id, document_id, page, kind, color, payload, created_by) values (%L, %L, 0, 'stroke', '#000', %L, %L) on conflict (id) do nothing$s$,
    pg_temp.x(307), pg_temp.x(107), pg_temp.ink(), pg_temp.x(4)));
select pg_temp.on('b', 'commit');
select pg_temp.note('R7c an insert under its id goes in emptied', pg_temp.mark(307) = 'emptied', pg_temp.mark(307));

-- R8. Two deletions on the same scores
select pg_temp.on('a', 'begin');
select pg_temp.as_service('a');
select pg_temp.q('a', '(' || pg_temp.deletion(18) || ')');
select pg_temp.on('b', 'begin');
select pg_temp.as_service('b');
select pg_temp.send('b', pg_temp.deletion(19));
select pg_temp.note('R8a the second deletion waits for the first', pg_temp.waits('b'));
select pg_temp.on('a', 'commit');
select pg_temp.keep('R8', pg_temp.answer('b'));
select pg_temp.on('b', 'commit');
select pg_temp.note('R8b and goes through, no deadlock', pg_temp.got('R8') not like 'ERROR%', pg_temp.got('R8'));
select pg_temp.note('R8c both students'' marks are emptied',
    array[pg_temp.mark(308), pg_temp.mark(309), pg_temp.mark(318), pg_temp.mark(319)] = array_fill('emptied'::text, array[4]));

select pg_temp.cleanup();
select pg_temp.note('Z the race''s accounts, scores, ids and messages are gone again',
    not exists (select 1 from auth.users where email like '%@ink-race.test')
    and not exists (select 1 from public.documents where title like 'Ink race %')
    and not exists (select 1 from public.deleted_student_mark_ids where id::text like current_setting('race.run') || '-%')
    and not exists (select 1 from realtime.messages where topic like '%:' || current_setting('race.run') || '-0114-%'));
-- >>> sessions
select extensions.dblink_disconnect('a');
select extensions.dblink_disconnect('b');
-- <<< sessions

\o
select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
