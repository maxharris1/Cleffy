-- Only the download service, after Auth verifies the caller and both the
-- account and signed claims pass the non-student, non-anonymous checks.
-- caller_seat_read_only() delegates to seat_read_only(auth.uid()). A service
-- call must instead supply the identity returned by Auth. No policy changes.
create or replace function public.imslp_import_admission(
    p_user uuid, p_limit integer, p_file_id text, p_document uuid
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
begin
    if p_user is null or public.seat_read_only(p_user) is not false then
        return jsonb_build_object('eligible', false);
    end if;
    -- Preserve the original bucket, deletion checks and cache snapshot.
    return jsonb_build_object('eligible', true, 'preflight',
        public.imslp_import_preflight(p_user, p_limit, p_file_id, p_document));
end;
$$;

revoke all on function public.imslp_import_admission(uuid, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.imslp_import_admission(uuid, integer, text, uuid) to service_role;
