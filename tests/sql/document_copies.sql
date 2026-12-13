-- Behaviour proof for 20261128120000_document_copies.sql
-- (#341, part 1 of the #178 plan): the copy columns and their guards, reads of
-- a shared PDF through a copy, a takedown of the original refusing them for
-- uploaded and IMSLP PDFs even after the original is deleted, the shared PDF
-- outliving its original, and the down script.
--
-- Runs in one transaction and ROLLS BACK. psql only: it `\ir`s the migration
-- and the down script.
--
--     psql "$DATABASE_URL" -q -t -A -F ' | ' -f tests/sql/document_copies.sql
--
-- Every row should read `t`; the last line is `failures | total`.
\set ON_ERROR_STOP on
begin;
create temp table t_results (name text, ok boolean, detail text);
grant all on t_results to anon, authenticated, service_role;
create function pg_temp.u(n int) returns uuid language sql immutable as $f$ select ('c0b10000-0c0b-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.chk(p_name text, p_sql text) returns void language plpgsql as $f$
declare v boolean;
begin execute p_sql into v; insert into t_results values (p_name, coalesce(v, false), null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.allowed(p_name text, p_sql text) returns void language plpgsql as $f$
begin execute p_sql; insert into t_results values (p_name, true, null);
exception when others then insert into t_results values (p_name, false, sqlstate || ' ' || sqlerrm); end $f$;
create function pg_temp.refused(p_name text, p_sql text, p_state text) returns void language plpgsql as $f$
declare v_state text; v_message text;
begin
execute p_sql;
insert into t_results values (p_name, false, 'no error raised');
exception when others then
get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
insert into t_results values (p_name, v_state = p_state, v_state || ' ' || v_message);
end $f$;
create function pg_temp.as_user(n int) returns void language plpgsql as $f$
begin
perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true);
perform set_config('role', 'authenticated', true);
end $f$;
create function pg_temp.as_server() returns void language plpgsql as $f$
begin
perform set_config('role', 'postgres', true);
perform set_config('request.jwt.claims', '', true);
end $f$;
create function pg_temp.sees(p_bucket text, p_name text) returns boolean language sql as $f$
select exists (select 1 from storage.objects o where o.bucket_id = p_bucket and o.name = p_name) $f$;
create function pg_temp.catalog() returns setof text language sql as $f$
select 'col ' || attname || ' ' || format_type(atttypid, atttypmod) from pg_attribute
where attrelid = 'public.documents'::regclass and attnum > 0 and not attisdropped
union all
select 'con ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.documents'::regclass
union all
select 'trg ' || tgrelid::regclass || ' ' || pg_get_triggerdef(oid) from pg_trigger
where tgrelid in ('public.documents'::regclass, 'storage.objects'::regclass) and not tgisinternal
union all
select 'pol ' || schemaname || '.' || tablename || ' ' || policyname || ' ' || permissive || ' ' || cmd || ' '
    || coalesce(qual, '') || ' ' || coalesce(with_check, '') from pg_policies
where (schemaname, tablename) in (('public', 'documents'), ('storage', 'objects'))
union all
select 'idx ' || indexdef from pg_indexes where schemaname = 'public' and tablename = 'documents'
union all
select 'fn ' || p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'public'::regnamespace $f$;
grant execute on all functions in schema pg_temp to anon, authenticated, service_role;
select set_config('storage.allow_delete_query', 'true', true);

insert into auth.users (id, email)
select pg_temp.u(n), 'copies-' || n || '@copies.test' from generate_series(1, 8) n;
insert into public.subscriptions (stripe_subscription_id, user_id, tier, status, current_period_end, mode, collection_method)
values ('sub_copies_1', pg_temp.u(1), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically'),
('sub_copies_7', pg_temp.u(7), 'teacher', 'active', now() + interval '30 days', 'live', 'charge_automatically');

\ir ../../supabase/migrations/20261128120000_document_copies.sql

create temp table t_catalog_up as select * from pg_temp.catalog();

insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(10), pg_temp.u(1), 'Sonata', pg_temp.u(10)::text || '/original.pdf'),
(pg_temp.u(20), pg_temp.u(2), 'Elsewhere', pg_temp.u(20)::text || '/original.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(11), pg_temp.u(1), 'Sonata', pg_temp.u(11)::text || '/original.pdf', pg_temp.u(10), 'student'),
(pg_temp.u(12), pg_temp.u(1), 'Sonata', 'ignored', pg_temp.u(10), 'group');
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(14), pg_temp.u(1), 'Imported', '00000000-0000-0000-0000-000000000000/' || repeat('a', 64) || '.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(13), pg_temp.u(1), 'Imported', 'ignored', pg_temp.u(14), 'student');
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(11), pg_temp.u(3), 'editor'),
(pg_temp.u(13), pg_temp.u(3), 'viewer'),
(pg_temp.u(12), pg_temp.u(4), 'viewer'),
(pg_temp.u(12), pg_temp.u(5), 'editor');
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(10)::text || '/original.pdf', pg_temp.u(1), '{"size": 100, "mimetype": "application/pdf"}'),
('scores', pg_temp.u(20)::text || '/original.pdf', pg_temp.u(2), '{"size": 100, "mimetype": "application/pdf"}'),
('thumbnails', pg_temp.u(10)::text || '/1.jpg', pg_temp.u(1), '{"size": 10, "mimetype": "image/jpeg"}'),
('thumbnails', pg_temp.u(14)::text || '/1.jpg', pg_temp.u(1), '{"size": 10, "mimetype": "image/jpeg"}');

select pg_temp.chk('01 a rerun leaves the columns, and each copy trigger once', $q$
    select (select count(*) from information_schema.columns where table_schema = 'public'
            and table_name = 'documents' and column_name in ('copy_of', 'copy_kind', 'copy_takedown', 'copy_source')) = 4
       and (select count(*) from pg_trigger where not tgisinternal and tgname in (
            'documents_copy_takes_source_pdf', 'documents_guard_copy_columns', 'documents_copy_keeps_takedown',
            'documents_queue_shared_pdf_cleanup', 'scores_keep_shared_pdf')) = 5$q$);

select pg_temp.chk('02 a copy holds its source''s PDF path, whatever path it was given', $q$
    select count(*) = 2 from public.documents
    where id in (pg_temp.u(11), pg_temp.u(12)) and storage_path = pg_temp.u(10)::text || '/original.pdf'$q$);

select pg_temp.refused('03 an unknown copy_kind is refused', $q$
    insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind)
    values (pg_temp.u(30), pg_temp.u(2), 'x', 'x', pg_temp.u(20), 'class')$q$, '23514');

select pg_temp.refused('04 a copy with no source is refused', $q$
    insert into public.documents (id, owner_id, title, storage_path, copy_kind)
    values (pg_temp.u(30), pg_temp.u(2), 'x', pg_temp.u(30)::text || '/original.pdf', 'student')$q$, '23514');

select pg_temp.refused('05 copy_of without a copy_kind is refused', $q$
    insert into public.documents (id, owner_id, title, storage_path, copy_of)
    values (pg_temp.u(30), pg_temp.u(2), 'x', pg_temp.u(30)::text || '/original.pdf', pg_temp.u(20))$q$, '23514');

select pg_temp.as_user(2);
select pg_temp.refused('06 a client cannot insert a copy', $q$
    insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind)
    values (pg_temp.u(30), pg_temp.u(2), 'x', 'x', pg_temp.u(20), 'student')$q$, '42501');
select pg_temp.allowed('07 a client still inserts an original', $q$
    insert into public.documents (id, owner_id, title, storage_path)
    values (pg_temp.u(31), pg_temp.u(2), 'Mine', pg_temp.u(31)::text || '/original.pdf')$q$);

select pg_temp.as_user(1);
select pg_temp.refused('08 the owner cannot repoint copy_of', $q$
    update public.documents set copy_of = null where id = pg_temp.u(11)$q$, '42501');
select pg_temp.refused('09 the owner cannot change copy_kind', $q$
    update public.documents set copy_kind = 'group' where id = pg_temp.u(11)$q$, '42501');
select pg_temp.refused('10 the owner cannot turn an original into a copy', $q$
    update public.documents set copy_kind = 'student', copy_of = pg_temp.u(11) where id = pg_temp.u(10)$q$, '42501');
select pg_temp.refused('11 the owner cannot repoint a copy''s storage_path', $q$
    update public.documents set storage_path = pg_temp.u(11)::text || '/original.pdf' where id = pg_temp.u(11)$q$, '42501');
select pg_temp.allowed('12 the owner still renames a copy', $q$
    update public.documents set title = 'Sonata (Chloe)' where id = pg_temp.u(11)$q$);

select pg_temp.as_user(3);
select pg_temp.chk('13 an editor member reads their copy', $q$
    select exists (select 1 from public.documents where id = pg_temp.u(11))$q$);
select pg_temp.allowed('14 an editor member marks their copy', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    values (pg_temp.u(40), pg_temp.u(11), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(3))$q$);
select pg_temp.chk('15 a copy member is refused the original', $q$
    select public.document_role(pg_temp.u(10)) is null
       and not exists (select 1 from public.documents where id = pg_temp.u(10))$q$);
select pg_temp.chk('16 a copy member reads the shared PDF', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.chk('17 a copy member reads the original''s thumbnail', $q$
    select pg_temp.sees('thumbnails', pg_temp.u(10)::text || '/1.jpg')$q$);
select pg_temp.chk('17b a copy member reads the thumbnail of an original imported from IMSLP', $q$
    select pg_temp.sees('thumbnails', pg_temp.u(14)::text || '/1.jpg')$q$);
select pg_temp.chk('18 a copy member reads no other score''s PDF', $q$
    select not pg_temp.sees('scores', pg_temp.u(20)::text || '/original.pdf')$q$);
select pg_temp.chk('19 a member of one copy is refused another copy', $q$
    select not exists (select 1 from public.documents where id = pg_temp.u(12))$q$);

select pg_temp.as_user(4);
select pg_temp.chk('20 a viewer of the group copy reads it and the shared PDF', $q$
    select exists (select 1 from public.documents where id = pg_temp.u(12))
       and pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.refused('21 a viewer of the group copy cannot mark it', $q$
    insert into public.annotations (id, document_id, page, kind, color, payload, created_by)
    values (pg_temp.u(41), pg_temp.u(12), 0, 'stroke', '#000', '{"pts":[0,0,1],"w":0.01}', pg_temp.u(4))$q$, '42501');

select pg_temp.as_user(5);
select pg_temp.chk('22 every member of the group copy reads the shared PDF', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);

select pg_temp.as_user(6);
select pg_temp.chk('23 a non-member is refused the copies and the shared files', $q$
    select not exists (select 1 from public.documents where id in (pg_temp.u(11), pg_temp.u(12)))
       and not pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')
       and not pg_temp.sees('thumbnails', pg_temp.u(10)::text || '/1.jpg')$q$);

select pg_temp.as_server();
insert into public.content_takedowns (id, document_id, uploader_id, document_title, action, ground, legal_basis, facts)
values (pg_temp.u(50), pg_temp.u(10), pg_temp.u(1), 'Sonata', 'restrict', 'terms', 'Terms 4.2', 'Reported.');
select pg_temp.as_user(3);
select pg_temp.chk('24 a takedown of the original refuses the shared PDF and thumbnail through a copy', $q$
    select not pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')
       and not pg_temp.sees('thumbnails', pg_temp.u(10)::text || '/1.jpg')$q$);
select pg_temp.as_user(1);
select pg_temp.chk('25 a restricted original still answers its owner', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.as_server();
update public.content_takedowns set lifted_at = now() where id = pg_temp.u(50);
select pg_temp.as_user(3);
select pg_temp.chk('26 lifting the takedown restores the read', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);

select pg_temp.as_server();
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(70), pg_temp.u(7), 'Uploaded', pg_temp.u(70)::text || '/original.pdf'),
(pg_temp.u(72), pg_temp.u(7), 'From IMSLP', '00000000-0000-0000-0000-000000000000/' || repeat('b', 64) || '.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(71), pg_temp.u(7), 'Uploaded', 'ignored', pg_temp.u(70), 'student'),
(pg_temp.u(73), pg_temp.u(7), 'From IMSLP', 'ignored', pg_temp.u(72), 'student');
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(71), pg_temp.u(8), 'viewer'),
(pg_temp.u(73), pg_temp.u(8), 'viewer');
insert into public.imslp_pdf_cache (imslp_file_id, filename, sha256, storage_path, size, work_title, provenance) values
('copies-b', 'copies-b.pdf', repeat('b', 64), '00000000-0000-0000-0000-000000000000/' || repeat('b', 64) || '.pdf', 100, 'Etude', '{}');
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(70)::text || '/original.pdf', pg_temp.u(7), '{"size": 100, "mimetype": "application/pdf"}'),
('scores', '00000000-0000-0000-0000-000000000000/' || repeat('b', 64) || '.pdf', null, '{"size": 100, "mimetype": "application/pdf"}'),
('thumbnails', pg_temp.u(70)::text || '/1.jpg', pg_temp.u(7), '{"size": 10, "mimetype": "image/jpeg"}'),
('thumbnails', pg_temp.u(72)::text || '/1.jpg', pg_temp.u(7), '{"size": 10, "mimetype": "image/jpeg"}');
create function pg_temp.sees_imslp() returns boolean language sql as $f$
select pg_temp.sees('scores', '00000000-0000-0000-0000-000000000000/' || repeat('b', 64) || '.pdf') $f$;
grant execute on function pg_temp.sees_imslp() to authenticated;

select pg_temp.as_user(8);
select pg_temp.chk('26b with no takedown a copy member reads an uploaded PDF and its thumbnail', $q$
    select pg_temp.sees('scores', pg_temp.u(70)::text || '/original.pdf')
       and pg_temp.sees('thumbnails', pg_temp.u(70)::text || '/1.jpg')$q$);
select pg_temp.chk('26c with no takedown a copy member reads an IMSLP PDF and its original''s thumbnail', $q$
    select pg_temp.sees_imslp() and pg_temp.sees('thumbnails', pg_temp.u(72)::text || '/1.jpg')$q$);

select pg_temp.as_server();
insert into public.content_takedowns (id, document_id, uploader_id, document_title, action, ground, legal_basis, facts) values
(pg_temp.u(51), pg_temp.u(70), pg_temp.u(7), 'Uploaded', 'restrict', 'terms', 'Terms 4.2', 'Reported.'),
(pg_temp.u(52), pg_temp.u(72), pg_temp.u(7), 'From IMSLP', 'restrict', 'terms', 'Terms 4.2', 'Reported.');
select pg_temp.as_user(8);
select pg_temp.chk('26d a takedown of an uploaded original refuses its PDF and thumbnail through a copy', $q$
    select not pg_temp.sees('scores', pg_temp.u(70)::text || '/original.pdf')
       and not pg_temp.sees('thumbnails', pg_temp.u(70)::text || '/1.jpg')$q$);
select pg_temp.chk('26e a takedown of an IMSLP original refuses the shared PDF and thumbnail through a copy', $q$
    select not pg_temp.sees_imslp() and not pg_temp.sees('thumbnails', pg_temp.u(72)::text || '/1.jpg')$q$);

select pg_temp.as_user(7);
select pg_temp.allowed('26f the owner deletes both taken-down originals', $q$
    delete from public.documents where id in (pg_temp.u(70), pg_temp.u(72))$q$);
select pg_temp.refused('26g the owner cannot clear the takedown a copy carries', $q$
    update public.documents set copy_takedown = null where id = pg_temp.u(71)$q$, '42501');
select pg_temp.refused('26h a client cannot insert a score carrying a takedown', $q$
    insert into public.documents (id, owner_id, title, storage_path, copy_takedown)
    values (pg_temp.u(74), pg_temp.u(7), 'x', pg_temp.u(74)::text || '/original.pdf', pg_temp.u(51))$q$, '42501');
select pg_temp.as_user(8);
select pg_temp.chk('26i after the uploaded original is deleted its takedown still refuses the copy member', $q$
    select not pg_temp.sees('scores', pg_temp.u(70)::text || '/original.pdf')
       and not pg_temp.sees('thumbnails', pg_temp.u(70)::text || '/1.jpg')$q$);
select pg_temp.chk('26j after the IMSLP original is deleted its takedown still refuses the copy member', $q$
    select not pg_temp.sees_imslp() and not pg_temp.sees('thumbnails', pg_temp.u(72)::text || '/1.jpg')$q$);

select pg_temp.as_server();
update public.content_takedowns set lifted_at = now() where id in (pg_temp.u(51), pg_temp.u(52));
select pg_temp.as_user(8);
select pg_temp.chk('26k lifting the deleted uploaded original''s takedown restores the copy member''s reads', $q$
    select pg_temp.sees('scores', pg_temp.u(70)::text || '/original.pdf')
       and pg_temp.sees('thumbnails', pg_temp.u(70)::text || '/1.jpg')$q$);
select pg_temp.chk('26l lifting the deleted IMSLP original''s takedown restores the copy member''s reads', $q$
    select pg_temp.sees_imslp() and pg_temp.sees('thumbnails', pg_temp.u(72)::text || '/1.jpg')$q$);
select pg_temp.as_user(7);
select pg_temp.refused('26m the owner cannot repoint the source a copy keeps', $q$
    update public.documents set copy_source = pg_temp.u(20) where id = pg_temp.u(73)$q$, '42501');
insert into public.documents (id, owner_id, title, storage_path, copy_source)
values (pg_temp.u(74), pg_temp.u(7), 'x', pg_temp.u(74)::text || '/original.pdf', pg_temp.u(72));
select pg_temp.chk('26n a client''s score never names a source, so it reads no deleted original''s thumbnail', $q$
    select (select copy_source is null from public.documents where id = pg_temp.u(74))$q$);
select pg_temp.as_server();
delete from public.documents where id = pg_temp.u(74);

select pg_temp.as_server();
delete from public.documents where id in (pg_temp.u(71), pg_temp.u(73));

select pg_temp.as_server();
create temp table t_catalog_copies as select * from pg_temp.catalog();
\set ON_ERROR_STOP off
\set ON_ERROR_ROLLBACK on
\ir ../../supabase/rollbacks/20261128120000_document_copies.down.sql
\set ON_ERROR_ROLLBACK off
\set ON_ERROR_STOP on
select pg_temp.chk('26a a down refused because copies exist changes nothing, even statement by statement', $q$
    select not exists ((select * from t_catalog_copies) except (select * from pg_temp.catalog()))
       and not exists ((select * from pg_temp.catalog()) except (select * from t_catalog_copies))
       and (select count(*) = 3 from public.documents where copy_kind is not null)$q$);

select pg_temp.as_user(1);
select pg_temp.allowed('27 the owner deletes the original', $q$
    delete from public.documents where id = pg_temp.u(10)$q$);
select pg_temp.chk('28 its copies stay, with copy_of null and their kind kept', $q$
    select count(*) = 2 from public.documents
    where id in (pg_temp.u(11), pg_temp.u(12)) and copy_of is null and copy_kind is not null$q$);

select pg_temp.as_user(3);
select pg_temp.chk('29 a copy member still reads the shared PDF after the original is gone', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);

select pg_temp.as_user(1);
delete from storage.objects where bucket_id in ('scores', 'thumbnails') and name like pg_temp.u(10)::text || '/%';
select pg_temp.as_server();
select pg_temp.chk('30 the owner''s purge of the original''s folder keeps the shared PDF only', $q$
    select pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')
       and not pg_temp.sees('thumbnails', pg_temp.u(10)::text || '/1.jpg')$q$);
select pg_temp.as_user(1);
select pg_temp.chk('31 a folder left with only the shared PDF is done for now, its marker kept', $q$
    select public.finish_document_storage_cleanup(pg_temp.u(10))
       and exists (select 1 from public.document_storage_cleanup where document_id = pg_temp.u(10))$q$);

select pg_temp.chk('31b and is held, so the sweep passes it over', $q$
    select held_by_copies from public.document_storage_cleanup where document_id = pg_temp.u(10)$q$);
select pg_temp.as_server();
delete from public.documents where id in (pg_temp.u(13), pg_temp.u(14));
select pg_temp.chk('31c the owner''s sweep query still reaches the folders it can empty', $q$
    select array_agg(document_id order by document_id) = array[pg_temp.u(13), pg_temp.u(14)]
    from public.document_storage_cleanup where owner_id = pg_temp.u(1) and not held_by_copies$q$);

select pg_temp.as_user(1);
delete from public.documents where id = pg_temp.u(11);
select pg_temp.as_server();
select pg_temp.chk('32 deleting one of two copies keeps the original''s folder held', $q$
    select held_by_copies from public.document_storage_cleanup where document_id = pg_temp.u(10)$q$);
select pg_temp.as_user(1);
delete from public.documents where id = pg_temp.u(12);
select pg_temp.as_server();
select pg_temp.chk('33 deleting the last copy releases the original''s folder to the sweep', $q$
    select exists (select 1 from public.document_storage_cleanup where document_id = pg_temp.u(10)
        and owner_id = pg_temp.u(1) and storage_path = pg_temp.u(10)::text || '/original.pdf'
        and not held_by_copies)$q$);
select pg_temp.as_user(1);
delete from storage.objects where bucket_id = 'scores' and name = pg_temp.u(10)::text || '/original.pdf';
select pg_temp.as_server();
select pg_temp.chk('34 with no copy left, the owner''s purge removes the PDF', $q$
    select not pg_temp.sees('scores', pg_temp.u(10)::text || '/original.pdf')$q$);
select pg_temp.as_user(1);
select pg_temp.chk('35 and the queued folder clears', $q$
    select public.finish_document_storage_cleanup(pg_temp.u(10))$q$);

select pg_temp.as_server();
insert into public.documents (id, owner_id, title, storage_path) values
(pg_temp.u(60), pg_temp.u(6), 'Etude', pg_temp.u(60)::text || '/original.pdf');
insert into public.documents (id, owner_id, title, storage_path, copy_of, copy_kind) values
(pg_temp.u(61), pg_temp.u(6), 'Etude', 'ignored', pg_temp.u(60), 'student');
-- A holder keeps the copy, and the shared PDF, when the original is deleted.
-- A copy nobody holds is removed with the original (20261217120000).
insert into public.document_members (document_id, user_id, role) values
(pg_temp.u(61), pg_temp.u(3), 'editor');
insert into storage.objects (bucket_id, name, owner, metadata) values
('scores', pg_temp.u(60)::text || '/original.pdf', pg_temp.u(6), '{"size": 5000, "mimetype": "application/pdf"}'),
('scores', pg_temp.u(60)::text || '/pre-import-original.pdf', pg_temp.u(6), '{"size": 8000, "mimetype": "application/pdf"}');
select pg_temp.as_user(6);
delete from public.documents where id = pg_temp.u(60);
select pg_temp.as_server();
select pg_temp.chk('41 an original deleted with a copy left is queued for the sweep, not held', $q$
    select array_agg(document_id) = array[pg_temp.u(60)] and public.storage_owner_bytes(pg_temp.u(6)) = 13000
    from public.document_storage_cleanup where owner_id = pg_temp.u(6) and not held_by_copies$q$);
select pg_temp.as_user(6);
delete from storage.objects where bucket_id in ('scores', 'thumbnails') and name like pg_temp.u(60)::text || '/%';
select pg_temp.chk('42 the sweep''s purge finishes once only the shared PDF is left', $q$
    select public.finish_document_storage_cleanup(pg_temp.u(60))$q$);
select pg_temp.as_server();
select pg_temp.chk('43 the backup is reclaimed and only the shared PDF still counts', $q$
    select pg_temp.sees('scores', pg_temp.u(60)::text || '/original.pdf')
       and not pg_temp.sees('scores', pg_temp.u(60)::text || '/pre-import-original.pdf')
       and public.storage_owner_bytes(pg_temp.u(6)) = 5000$q$);
select pg_temp.chk('44 the held folder leaves the sweep query', $q$
    select not exists (select 1 from public.document_storage_cleanup where owner_id = pg_temp.u(6) and not held_by_copies)
       and exists (select 1 from public.document_storage_cleanup where document_id = pg_temp.u(60) and held_by_copies)$q$);
select pg_temp.as_user(6);
delete from public.documents where id = pg_temp.u(61);
select pg_temp.as_server();
select pg_temp.chk('45 the last copy going returns the folder to the sweep', $q$
    select exists (select 1 from public.document_storage_cleanup where document_id = pg_temp.u(60) and not held_by_copies)$q$);
select pg_temp.as_user(6);
delete from storage.objects where bucket_id in ('scores', 'thumbnails') and name like pg_temp.u(60)::text || '/%';
select pg_temp.chk('46 the next purge removes the PDF and clears the folder', $q$
    select public.finish_document_storage_cleanup(pg_temp.u(60))$q$);
select pg_temp.as_server();
select pg_temp.chk('47 and the owner is charged nothing for it', $q$
    select not pg_temp.sees('scores', pg_temp.u(60)::text || '/original.pdf')
       and not exists (select 1 from public.document_storage_cleanup where document_id = pg_temp.u(60))
       and public.storage_owner_bytes(pg_temp.u(6)) = 0$q$);

select pg_temp.as_server();
\ir ../../supabase/rollbacks/20261128120000_document_copies.down.sql
create temp table t_catalog_down as select * from pg_temp.catalog();

select pg_temp.chk('36 down removes every copy column, constraint, index, trigger, policy and function', $q$
    select not exists (select 1 from t_catalog_down where catalog ~
        'copy_of|copy_kind|copy_takedown|copy_source|documents_copy_|documents_guard_copy|keep_shared_pdf|queue_shared_pdf|hold_shared_pdf|can_read_through_copy')
       and not exists (select 1 from information_schema.columns where table_schema = 'public'
            and table_name = 'document_storage_cleanup' and column_name = 'held_by_copies')$q$);
select pg_temp.chk('36b down restores finish_document_storage_cleanup without the hold', $q$
    select prosrc not like '%held_by_copies%' and prosrc like '%storage.objects%'
    from pg_proc where oid = 'public.finish_document_storage_cleanup(uuid)'::regprocedure$q$);
select pg_temp.chk('36c down restores imslp_private.can_read_pdf without the copy takedown check', $q$
    select prosrc not like '%copy%' and prosrc like '%document_role%'
    from pg_proc where oid = 'imslp_private.can_read_pdf(text)'::regprocedure$q$);
select pg_temp.chk('37 down restores scores_read and thumbnails_read to a role on the folder''s score', $q$
    select (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects'
            and policyname in ('scores_read', 'thumbnails_read')
            and qual like '%document_role%' and qual not like '%copy%') = 2$q$);
select pg_temp.chk('38 down restores documents_storage_path_derived to derived or IMSLP shared', $q$
    select pg_get_constraintdef(oid) not like '%copy_kind%' and pg_get_constraintdef(oid) like '%original\.pdf%'
    from pg_constraint where conrelid = 'public.documents'::regclass and conname = 'documents_storage_path_derived'$q$);

\ir ../../supabase/migrations/20261128120000_document_copies.sql
select pg_temp.chk('39 up after down rebuilds the same catalog', $q$
    select not exists ((select * from t_catalog_up) except (select * from pg_temp.catalog()))
       and not exists ((select * from pg_temp.catalog()) except (select * from t_catalog_up))$q$);

\ir ../../supabase/rollbacks/20261128120000_document_copies.down.sql
select pg_temp.chk('40 down again lands on the same pre-migration catalog', $q$
    select not exists ((select * from t_catalog_down) except (select * from pg_temp.catalog()))
       and not exists ((select * from pg_temp.catalog()) except (select * from t_catalog_down))$q$);

select name, ok, detail from t_results order by name;
select count(*) filter (where not ok) as failures, count(*) as total from t_results;
rollback;
