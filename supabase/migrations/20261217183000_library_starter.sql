-- Empty-library starter.
--
-- A teacher whose library has nothing in it gets one score they own: Für Elise,
-- the Albert Ernest Wier edition already shipped at public/demo/fur-elise.pdf
-- (IMSLP #05929, Public Domain). The browser uploads those bytes into the
-- scores bucket after claim_library_starter inserts the row. Deleting the
-- score does not delete the grant, so the same account is not given it again.
--
-- Hosted projects: this file is the migration. Do not apply it to a hosted
-- database from an agent or CI. Max applies hosted migrations.
--
-- Provenance, recorded here because documents_guard_provenance refuses it from
-- a signed-in browser. IMSLP file #05929, scanned by Kdkeller (2007-05-13):
--   Work: Für Elise, WoO 59 (Beethoven, Ludwig van)
--   Editor: Albert Ernest Wier (1879–1945)
--   Publication: Masterpieces of Piano Music, pp. 48–50. New York: Albert E. Wier, n.d. Plate 1918.
--   License: Public Domain (IMSLP's tag; the file is hosted on IMSLP's main servers)
--   Work page: https://imslp.org/wiki/Für_Elise,_WoO_59_(Beethoven,_Ludwig_van)
-- The bytes are the copy already in this repo, not a fresh download.
--
-- Safe to run twice.

create table if not exists public.library_starter_grants (
    user_id uuid primary key references auth.users (id) on delete cascade,
    -- seeded: the starter row was created (it may since have been deleted).
    -- skipped: the library was already in use, or this account cannot hold a cloud score.
    outcome text not null check (outcome in ('seeded', 'skipped')),
    -- No foreign key: deleting the score must keep the grant.
    document_id uuid,
    decided_at timestamptz not null default now(),
    constraint library_starter_grants_outcome_document check (
        (outcome = 'seeded' and document_id is not null)
        or (outcome = 'skipped' and document_id is null)
    )
);

comment on table public.library_starter_grants is
    'One library-starter decision per account. Survives deletion of the score so it is not re-added.';

alter table public.library_starter_grants enable row level security;

-- No policies and no client grants. The decision is written only by the
-- functions below, which run as the owner. A teacher cannot clear the grant.
revoke all on table public.library_starter_grants from public, anon, authenticated;
grant select, insert, update, delete on table public.library_starter_grants to service_role;

-- Stable id per account so two devices racing the first open share one row.
create or replace function public.library_starter_document_id (p_user uuid) returns uuid
language sql immutable strict
set search_path = ''
as $$
    select (
        substr(h, 1, 8) || '-' ||
        substr(h, 9, 4) || '-' ||
        '5' || substr(h, 14, 3) || '-' ||
        '8' || substr(h, 18, 3) || '-' ||
        substr(h, 21, 12)
    )::uuid
    from (select md5('cleffy.library-starter.v1:' || p_user::text) as h) s
$$;

create or replace function public.library_starter_document_json (p_doc public.documents) returns jsonb
language sql stable
set search_path = ''
as $$
    select jsonb_build_object(
        'id', p_doc.id,
        'owner_id', p_doc.owner_id,
        'title', p_doc.title,
        'storage_path', p_doc.storage_path,
        'page_count', p_doc.page_count,
        'content_rev', p_doc.content_rev,
        'thumb_rev', p_doc.thumb_rev,
        'created_at', p_doc.created_at,
        'updated_at', p_doc.updated_at,
        'archived_at', p_doc.archived_at,
        'copy_kind', p_doc.copy_kind
    )
$$;

-- What the signed-in account should do with the starter.
--   {"action":"noop"} — already decided, or this account should not receive one.
--   {"action":"seed","document":{...}} — upload the bundled PDF to document.storage_path,
--     then call finish_library_starter. The grant is written only after that,
--     so a failed upload can try again.
create or replace function public.claim_library_starter () returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
    v_user uuid := auth.uid();
    v_starter uuid;
    v_limit int;
    v_doc public.documents%rowtype;
begin
    if v_user is null then
        raise exception 'not authenticated' using errcode = '42501';
    end if;
    -- A link guest has no library of their own. Leave the decision unset so a
    -- later non-guest session on this user, if one ever exists, can still claim.
    if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
        return jsonb_build_object('action', 'noop');
    end if;

    perform pg_advisory_xact_lock(hashtext('cleffy.library_starter'), hashtext(v_user::text));

    if exists (select 1 from public.library_starter_grants g where g.user_id = v_user) then
        return jsonb_build_object('action', 'noop');
    end if;

    v_starter := public.library_starter_document_id(v_user);

    -- Anything the library would list, other than a starter row left from an
    -- upload that has not been finished yet. Own student copies are hidden
    -- from this list and do not count as "already has scores".
    if exists (
        select 1
        from jsonb_array_elements(
            coalesce(public.library_documents(p_limit => 20) -> 'documents', '[]'::jsonb)
        ) as listed (item)
        where (listed.item ->> 'id')::uuid is distinct from v_starter
    ) then
        insert into public.library_starter_grants (user_id, outcome)
        values (v_user, 'skipped');
        return jsonb_build_object('action', 'noop');
    end if;

    v_limit := (public.resolve_entitlements(v_user) -> 'limits' ->> 'cloud_scores')::int;
    -- A provisioned student (limit 0) cannot own a cloud score. Remember that
    -- so every library open does not retry the insert.
    if v_limit = 0 then
        insert into public.library_starter_grants (user_id, outcome)
        values (v_user, 'skipped');
        return jsonb_build_object('action', 'noop');
    end if;

    select * into v_doc from public.documents d where d.id = v_starter;
    if not found then
        begin
            insert into public.documents (
                id,
                owner_id,
                title,
                storage_path,
                source_url,
                source_license,
                source_attribution
            )
            values (
                v_starter,
                v_user,
                'Für Elise (Beethoven, Ludwig van)',
                v_starter::text || '/original.pdf',
                'https://imslp.org/wiki/F%C3%BCr_Elise,_WoO_59_(Beethoven,_Ludwig_van)',
                'Public Domain',
                jsonb_build_object(
                    'source', 'imslp',
                    'work', 'Für Elise, WoO 59 (Beethoven, Ludwig van)',
                    'composer', 'Ludwig van Beethoven',
                    'editor', 'Albert Ernest Wier',
                    'arranger', null,
                    'publisher', 'Albert E. Wier',
                    'year', null
                )
            )
            returning * into v_doc;
        exception
            when sqlstate 'P0001' then
                if sqlerrm is distinct from 'limit_reached' then
                    raise;
                end if;
                -- Cap full (archived scores still count) but nothing to show.
                -- Leave the grant unset so a later free slot can try again.
                return jsonb_build_object('action', 'noop');
        end;
    elsif v_doc.owner_id is distinct from v_user then
        raise exception 'library starter id is owned by someone else' using errcode = '42501';
    end if;

    return jsonb_build_object('action', 'seed', 'document', public.library_starter_document_json(v_doc));
end;
$$;

-- Record that the upload finished. False when the row is already gone, and
-- the grant is then left unset so the next claim can create it again.
create or replace function public.finish_library_starter (p_document_id uuid) returns boolean
language plpgsql security definer
set search_path = public
as $$
declare
    v_user uuid := auth.uid();
begin
    if v_user is null then
        raise exception 'not authenticated' using errcode = '42501';
    end if;
    if p_document_id is distinct from public.library_starter_document_id(v_user) then
        raise exception 'not the library starter' using errcode = '42501';
    end if;
    if not exists (
        select 1 from public.documents d
        where d.id = p_document_id and d.owner_id = v_user
    ) then
        return false;
    end if;
    insert into public.library_starter_grants (user_id, outcome, document_id)
    values (v_user, 'seeded', p_document_id)
    on conflict (user_id) do nothing;
    return true;
end;
$$;

revoke all on function public.library_starter_document_id (uuid) from public, anon, authenticated;
revoke all on function public.library_starter_document_json (public.documents) from public, anon, authenticated;
revoke all on function public.claim_library_starter () from public, anon;
revoke all on function public.finish_library_starter (uuid) from public, anon;
grant execute on function public.claim_library_starter () to authenticated;
grant execute on function public.finish_library_starter (uuid) to authenticated;
