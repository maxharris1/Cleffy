-- Student copies, part 2 (#342, from the #178 plan): assigning makes copies,
-- and copies leave the cloud-score cap.
--
--  * assign_copies makes one 'student' copy per student ("A copy each") or one
--    'group' copy for all of them ("One shared copy") from an original the
--    caller owns. A copy starts clean; with p_include_marks it takes the
--    original's live marks at that moment, under new ids, so later marks on
--    the original never reach it. A student who already holds a copy of the
--    original is skipped. Each student gets an assignments row and the
--    document_members row it grants, exactly as assign_score gives them.
--  * unassign_score is unchanged: called with a copy's id, it withdraws that
--    student's assignment and membership and leaves the copy and its marks.
--  * The cap counts originals only: documents_enforce_score_cap, the lapse
--    (apply_free_tier_archival) and the restore
--    (restore_user_plan_archived_scores) skip copies, and library_documents
--    returns copy_kind so the client's cloudScoreCapReached can skip them too.
--  * Replacing an original overwrites {id}/original.pdf, which its copies
--    share. The client first copies that file to {copyId}/original.pdf, then
--    repoint_copy_pdf moves the copy onto it, so a copy keeps the PDF its
--    marks were drawn on. repoint_copy_pdf bumps the copy's content_rev, so
--    a reader holding the copy's old row cannot keep the replacement as the
--    copy's current revision. scores_keep_copied_pdf refuses any overwrite
--    of a PDF a copy still reads, whoever persists it: Storage writes the
--    object on its own connection after the caller's probe rolls back, so
--    the guard cannot lean on auth.uid(). It row-locks the original, which
--    assign_copies share-locks, so an assign either lands before the
--    overwrite and blocks it, or runs after it and copies the new file.
--
-- Rerunnable: every function is replaced.

create or replace function public.assign_copies (
    p_document uuid,
    p_students uuid[],
    p_kind text default 'student',
    p_access text default 'edit',
    p_note text default null,
    p_due_at timestamptz default null,
    p_include_marks boolean default false
) returns setof uuid language plpgsql security definer
set search_path = public as $$
declare
    v_caller uuid := auth.uid();
    v_source public.documents;
    v_students uuid[];
    v_members uuid[];
    v_copy uuid;
    v_role text;
begin
    if v_caller is null then
        raise exception 'not authenticated' using errcode = '28000';
    end if;
    if public.account_deletion_pending (v_caller) or public.caller_seat_read_only () then
        raise exception 'this account cannot assign scores' using errcode = '42501';
    end if;
    if p_kind is null or p_kind not in ('student', 'group') then
        raise exception 'kind must be student or group' using errcode = '22023';
    end if;
    if p_access is null or p_access not in ('edit', 'view') then
        raise exception 'access must be edit or view' using errcode = '22023';
    end if;

    select * into v_source from public.documents d where d.id = p_document for share;
    if not found or v_source.owner_id is distinct from v_caller
       or public.document_role (p_document) is distinct from 'owner' then
        raise exception 'only the score owner can assign it' using errcode = '42501';
    end if;
    if v_source.copy_kind is not null then
        raise exception 'assign the original score, not a copy' using errcode = '22023';
    end if;
    if v_source.archived_at is not null then
        raise exception 'an archived score cannot be assigned' using errcode = '42501';
    end if;

    v_students := array(select distinct s from unnest(p_students) s where s is not null order by s);
    if coalesce(cardinality(v_students), 0) = 0 then
        raise exception 'name at least one student' using errcode = '22023';
    end if;
    if exists (
        select 1
        from unnest(v_students) s
        where not exists (
            select 1
            from public.managed_students ms
            where ms.teacher_id = v_caller
              and ms.student_user_id = s
              and ms.archived_at is null
        )
    ) then
        raise exception 'not on your roster' using errcode = 'P0002';
    end if;

    -- Two assigns of one score at once would both find a student without a copy.
    perform pg_advisory_xact_lock (hashtext('cleffy.assign_copies'), hashtext(p_document::text));

    v_students := array(
        select s
        from unnest(v_students) s
        where not exists (
            select 1
            from public.assignments a
            join public.documents d on d.id = a.document_id
            where a.student_user_id = s
              and d.copy_of = p_document
        )
        order by s
    );
    if cardinality(v_students) = 0 then
        return;
    end if;

    v_role := case when p_access = 'view' then 'viewer' else 'editor' end;

    for v_members in
        select array[s] from unnest(v_students) s where p_kind = 'student'
        union all
        select v_students where p_kind = 'group'
    loop
        v_copy := gen_random_uuid();

        insert into public.documents (
            id, owner_id, title, storage_path, page_count, content_rev, thumb_rev,
            source_url, source_filename, source_license, source_attribution, copy_of, copy_kind
        ) values (
            v_copy, v_caller, v_source.title, v_source.storage_path, v_source.page_count,
            v_source.content_rev, v_source.thumb_rev, v_source.source_url, v_source.source_filename,
            v_source.source_license, v_source.source_attribution, p_document, p_kind
        );

        insert into public.assignments (id, document_id, student_user_id, assigned_by, note, due_at, access)
        select gen_random_uuid(), v_copy, m, v_caller, p_note, p_due_at, p_access
        from unnest(v_members) m;

        insert into public.document_members (document_id, user_id, role)
        select v_copy, m, v_role
        from unnest(v_members) m
        on conflict (document_id, user_id) do update
            set role = case
                when public.document_members.role = 'owner' then 'owner'
                else excluded.role
            end;

        if coalesce(p_include_marks, false) then
            insert into public.annotations (id, document_id, page, kind, color, payload, created_by, created_at)
            select gen_random_uuid(), v_copy, a.page, a.kind, a.color, a.payload, a.created_by, a.created_at
            from public.annotations a
            where a.document_id = p_document
              and a.deleted_at is null;
        end if;

        return next v_copy;
    end loop;
end;
$$;

revoke all on function public.assign_copies (uuid, uuid[], text, text, text, timestamptz, boolean) from public, anon;
grant execute on function public.assign_copies (uuid, uuid[], text, text, text, timestamptz, boolean) to authenticated;

-- Only while the original lives: then the shared file is its folder's live
-- PDF, never a held cleanup row that the copy leaving it would have to release.
create or replace function public.repoint_copy_pdf (p_copy uuid) returns public.documents language plpgsql security definer
set search_path = public as $$
declare
    v_doc public.documents;
    v_path text := p_copy::text || '/original.pdf';
begin
    if auth.uid () is null or public.account_deletion_pending (auth.uid ()) then
        raise exception 'This account cannot move a copy''s PDF' using errcode = '42501';
    end if;
    select * into v_doc from public.documents where id = p_copy for update;
    if not found or v_doc.copy_kind is null or v_doc.owner_id is distinct from auth.uid ()
       or public.document_role (v_doc.id) is distinct from 'owner' then
        raise exception 'Only the owner of a copy can move its PDF' using errcode = '42501';
    end if;
    if v_doc.storage_path = v_path then
        return v_doc;
    end if;
    if v_doc.copy_of is null then
        raise exception 'The copy''s original is gone' using errcode = '22023';
    end if;
    if not exists (select 1 from storage.objects where bucket_id = 'scores' and name = v_path) then
        raise exception 'The copy''s own PDF is missing' using errcode = '22023';
    end if;
    update public.documents set storage_path = v_path, content_rev = content_rev + 1
    where id = p_copy returning * into v_doc;
    return v_doc;
end;
$$;

revoke all on function public.repoint_copy_pdf (uuid) from public, anon;
grant execute on function public.repoint_copy_pdf (uuid) to authenticated;

create or replace function public.scores_keep_copied_pdf () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_folder text := split_part(old.name, '/', 1);
begin
    if old.bucket_id is distinct from 'scores' then
        return new;
    end if;
    if v_folder ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        perform 1 from public.documents d where d.id = v_folder::uuid for no key update;
    end if;
    if exists (
        select 1
        from public.documents d
        where d.copy_kind is not null
          and d.storage_path = old.name
          and d.id::text <> v_folder
    ) then
        raise exception 'A copy still reads this PDF: move it onto its own file first' using errcode = '55006';
    end if;
    return new;
end;
$$;

revoke all on function public.scores_keep_copied_pdf () from public, anon, authenticated;

drop trigger if exists scores_keep_copied_pdf on storage.objects;
create trigger scores_keep_copied_pdf before update on storage.objects
for each row execute function public.scores_keep_copied_pdf ();

-- Redefined from 20261007120300_billing_correctness.sql: a copy claims no
-- slot, and only originals are counted.
create or replace function public.documents_enforce_score_cap () returns trigger language plpgsql security definer
set search_path = public as $$
declare
    v_ent jsonb;
    v_tier text;
    v_limit int;
    v_count int;
begin
    if new.archived_at is not null or new.copy_kind is not null then
        return null;
    end if;
    if tg_op = 'UPDATE' and old.archived_at is null then
        return null;
    end if;

    v_ent := public.resolve_entitlements (new.owner_id);
    v_tier := v_ent ->> 'tier';
    v_limit := (v_ent -> 'limits' ->> 'cloud_scores')::int;

    if v_limit < 0 then
        return null;
    end if;

    perform pg_advisory_xact_lock (hashtext('cleffy.documents_score_cap'), hashtext(new.owner_id::text));

    select count(*)::int into v_count
    from public.documents d
    where d.owner_id = new.owner_id
      and d.archived_at is null
      and d.copy_kind is null;

    if v_count > v_limit then
        raise exception 'limit_reached'
            using errcode = 'P0001',
                  detail = json_build_object(
                      'code', 'limit_reached',
                      'metric', 'cloud_scores',
                      'limit', v_limit,
                      'tier', v_tier
                  )::text,
                  hint = 'Upgrade for unlimited cloud scores.';
    end if;

    return null;
end;
$$;

-- Redefined from 20261007120300_billing_correctness.sql: a lapse keeps the
-- newest originals up to the cap and archives no copy.
create or replace function public.apply_free_tier_archival (p_user uuid) returns int language plpgsql security definer
set search_path = public as $$
declare
    v_limit int;
    v_archived int;
begin
    if p_user is null then
        raise exception 'apply_free_tier_archival requires p_user' using errcode = '22023';
    end if;

    perform 1
    from public.documents d
    where d.owner_id = p_user and d.archived_at is null
    for update;

    perform pg_advisory_xact_lock (hashtext('cleffy.documents_score_cap'), hashtext(p_user::text));

    v_limit := (public.resolve_entitlements (p_user) -> 'limits' ->> 'cloud_scores')::int;
    if v_limit < 0 then
        return 0;
    end if;

    with keep as (
        select d.id
        from public.documents d
        where d.owner_id = p_user and d.archived_at is null and d.copy_kind is null
        order by d.updated_at desc, d.id
        limit v_limit
    )
    update public.documents d
    set archived_at = now(),
        archived_reason = 'plan_lapse'
    where d.owner_id = p_user
      and d.archived_at is null
      and d.copy_kind is null
      and not exists (select 1 from keep k where k.id = d.id);

    get diagnostics v_archived = row_count;
    return v_archived;
end;
$$;

revoke all on function public.apply_free_tier_archival (uuid) from public;
revoke all on function public.apply_free_tier_archival (uuid) from anon;
revoke all on function public.apply_free_tier_archival (uuid) from authenticated;
grant execute on function public.apply_free_tier_archival (uuid) to service_role;

-- Redefined from 20261007120300_billing_correctness.sql: free slots are
-- counted over originals, and a lapse-archived copy comes back without one.
create or replace function public.restore_user_plan_archived_scores (p_user uuid) returns int language plpgsql security definer
set search_path = public as $$
declare
    v_limit int;
    v_active int;
    v_slots int;
    v_restored int;
begin
    if p_user is null then
        raise exception 'restore_user_plan_archived_scores requires p_user' using errcode = '22023';
    end if;

    perform 1
    from public.documents d
    where d.owner_id = p_user and d.archived_reason = 'plan_lapse'
    for update;

    if not found then
        return 0;
    end if;

    perform pg_advisory_xact_lock (hashtext('cleffy.documents_score_cap'), hashtext(p_user::text));

    v_limit := (public.resolve_entitlements (p_user) -> 'limits' ->> 'cloud_scores')::int;
    if v_limit < 0 then
        v_slots := null;
    else
        select count(*)::int into v_active
        from public.documents d
        where d.owner_id = p_user and d.archived_at is null and d.copy_kind is null;

        v_slots := greatest(0, v_limit - v_active);
    end if;

    with restore as (
        select d.id
        from public.documents d
        where d.owner_id = p_user and d.archived_reason = 'plan_lapse' and d.copy_kind is null
        order by d.updated_at desc, d.id
        limit v_slots
    )
    update public.documents d
    set archived_at = null
    where d.owner_id = p_user
      and d.archived_reason = 'plan_lapse'
      and (d.copy_kind is not null or d.id in (select r.id from restore r));

    get diagnostics v_restored = row_count;
    return v_restored;
end;
$$;

revoke all on function public.restore_user_plan_archived_scores (uuid) from public;
revoke all on function public.restore_user_plan_archived_scores (uuid) from anon;
revoke all on function public.restore_user_plan_archived_scores (uuid) from authenticated;
grant execute on function public.restore_user_plan_archived_scores (uuid) to service_role;

-- Redefined from 20261020150000_content_moderation.sql with copy_kind on each
-- row, so the client's cap check can skip copies.
create or replace function public.library_documents (
    p_sort text default 'recent',
    p_after_updated_at timestamptz default null,
    p_after_title text default null,
    p_after_id uuid default null,
    p_query text default null,
    p_tag_id uuid default null,
    p_favorites_only boolean default false,
    p_limit integer default 100
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    v_uid uuid := (select auth.uid());
    v_sort text := coalesce(p_sort, 'recent');
    v_limit int := least(greatest(coalesce(p_limit, 100), 1), 200);
    v_query text := nullif(btrim(coalesce(p_query, '')), '');
    v_pattern text;
    v_rows jsonb;
    v_count int;
    -- Once per call, not per row: about the caller only.
    v_revoked boolean := public.student_access_revoked ();
begin
    if v_uid is null then
        raise exception 'not authenticated' using errcode = '42501';
    end if;
    if v_sort not in ('recent', 'title') then
        raise exception 'unknown library sort: %', v_sort using errcode = '22023';
    end if;
    -- A half cursor would compare against null and silently return nothing.
    if p_after_id is not null
       and ((v_sort = 'recent' and p_after_updated_at is null)
            or (v_sort = 'title' and p_after_title is null)) then
        raise exception 'library cursor is incomplete' using errcode = '22023';
    end if;

    if v_query is not null then
        -- Titles are short; a pasted paragraph is not a search worth running.
        -- Escape ilike's own wildcards so "50%" or "op_1" match literally.
        v_pattern := '%'
            || replace(replace(replace(left(v_query, 200), '\', '\\'), '%', '\%'), '_', '\_')
            || '%';
    end if;

    with visible as (
        select
            d.id,
            d.owner_id,
            d.title,
            d.storage_path,
            d.page_count,
            d.content_rev,
            d.thumb_rev,
            d.created_at,
            d.updated_at,
            d.archived_at,
            d.copy_kind
        from public.documents d
        -- The caller's own scores (documents_owner_id_idx) and memberships
        -- (document_members_user), collected first and then looked up by
        -- primary key. Written as `= any (array(...))` rather than a join so
        -- the planner cannot turn it back into a scan: on a join it hashed the
        -- candidates and still read every row of documents to apply a title
        -- search, 31 ms where this takes 2.
        where d.id = any (array(
                select o.id
                from public.documents o
                where o.owner_id = v_uid
                union
                select m.document_id
                from public.document_members m
                where m.user_id = v_uid
                  and not v_revoked
            ))
          and (v_pattern is null or d.title ilike v_pattern)
          -- Taken down (20261020150000): a restricted score lists for its owner
          -- only, a removed one for nobody — the same answer document_role() gives.
          and not exists (
                select 1
                from public.content_takedowns ct
                where ct.document_id = d.id
                  and ct.lifted_at is null
                  and (ct.action = 'remove' or d.owner_id <> v_uid)
            )
          and (
                p_tag_id is null
                or exists (
                    select 1
                    from public.document_tags dt
                    join public.library_tags t on t.id = dt.tag_id
                    where dt.document_id = d.id
                      and dt.tag_id = p_tag_id
                      and t.user_id = v_uid
                )
            )
          and (
                not coalesce(p_favorites_only, false)
                or exists (
                    select 1
                    from public.document_favorites f
                    where f.document_id = d.id
                      and f.user_id = v_uid
                )
            )
          and (
                p_after_id is null
                or (v_sort = 'recent' and (d.updated_at, d.id) < (p_after_updated_at, p_after_id))
                or (v_sort = 'title' and (lower(d.title), d.id) > (lower(p_after_title), p_after_id))
            )
    ),
    ordered as (
        select
            v.*,
            row_number() over (
                order by
                    case when v_sort = 'title' then lower(v.title) end asc,
                    case when v_sort = 'title' then v.id end asc,
                    case when v_sort = 'recent' then v.updated_at end desc,
                    case when v_sort = 'recent' then v.id end desc
            ) as rn
        from visible v
    ),
    page as (
        select * from ordered where rn <= v_limit + 1
    )
    select
        coalesce(
            (select jsonb_agg(to_jsonb(p) - 'rn' order by p.rn) from page p where p.rn <= v_limit),
            '[]'::jsonb
        ),
        (select count(*)::int from page)
    into v_rows, v_count;

    return jsonb_build_object(
        'documents', v_rows,
        'has_more', v_count > v_limit
    );
end;
$$;

revoke all on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) from public;
revoke all on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) from anon;
grant execute on function public.library_documents (text, timestamptz, text, uuid, text, uuid, boolean, integer) to authenticated;
