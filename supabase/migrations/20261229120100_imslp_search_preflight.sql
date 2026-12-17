-- Preserve the existing caller bucket and candidate order in one PostgREST call.
-- Run the catalog read only after admission. A failed read must not undo the
-- reservation or require the caller to repeat it when using the old read path.
create or replace function public.imslp_search_preflight(
    p_client text, p_categories text[], p_tokens text[], p_alias_titles text[], p_limit integer
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare
    gate jsonb;
    snapshot jsonb;
begin
    gate := public.check_edge_rate_limit('search:' || p_client, 40, 60000);
    if (gate -> 'ok') is distinct from 'true'::jsonb then
        return jsonb_build_object('rate', gate);
    end if;
    begin
        snapshot := public.imslp_search_snapshot(p_categories, p_tokens, p_alias_titles, p_limit);
    exception when others then
        return jsonb_build_object('rate', gate);
    end;
    return jsonb_build_object('rate', gate, 'snapshot', snapshot);
end;
$$;

revoke all on function public.imslp_search_preflight(text, text[], text[], text[], integer) from public, anon, authenticated;
grant execute on function public.imslp_search_preflight(text, text[], text[], text[], integer) to service_role;
