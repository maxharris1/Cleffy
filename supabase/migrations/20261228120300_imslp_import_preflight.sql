-- Only the download function, after Auth and caller-scoped can_import_imslp.
-- Keep the exact rate bucket shared with legacy clients. A refusal short-circuits
-- before the cache read. No claim, quota debit or document write happens here.
create or replace function public.imslp_import_preflight(
    p_user uuid, p_limit integer, p_file_id text, p_document uuid
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare
    gate jsonb;
    snapshot jsonb;
begin
    gate := public.check_edge_rate_limit('download:user:' || p_user::text, p_limit, 60000);
    if (gate -> 'ok') is distinct from 'true'::jsonb then
        return jsonb_build_object('rate', gate);
    end if;
    -- Keep the rate reservation even if a subsequent read fails.
    begin
        if public.account_deletion_pending(p_user) is not false then
            return jsonb_build_object('rate', gate, 'pending', true);
        end if;
    exception when others then
        return jsonb_build_object('rate', gate, 'pending', null);
    end;
    begin
        snapshot := public.imslp_import_snapshot(p_file_id, p_user, p_document);
    exception when others then
        -- No snapshot key means fall back to individual reads. An explicit
        -- null snapshot, on the other hand, means a confirmed cache miss.
        return jsonb_build_object('rate', gate, 'pending', false);
    end;
    return jsonb_build_object('rate', gate, 'pending', false, 'snapshot', snapshot);
end;
$$;

revoke all on function public.imslp_import_preflight(uuid, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.imslp_import_preflight(uuid, integer, text, uuid) to service_role;
