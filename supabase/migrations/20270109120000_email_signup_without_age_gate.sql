-- Email sign-up no longer records a 16+ attestation.
--
-- age_gate_problem_on_create already lets google and azure through when the
-- only problem is a missing gate. /register now omits user_metadata.age_gate
-- on both the password and email-code paths, so an email provider with no
-- age_gate object takes the same path. A present gate is still checked: a
-- malformed attest_16, an empty object, a link_guest
-- gate on a registered user, and an under-age legacy gate are still refused.
-- Anonymous users, and clearing is_anonymous, are unchanged.
--
-- This replaces the function only. It does not read, update, null, or delete
-- any auth.users row or attestation column.
--
-- Safe to run twice.

create or replace function public.age_gate_problem_on_create (
    p_user_metadata jsonb,
    p_app_metadata jsonb,
    p_is_anonymous boolean
) returns text language plpgsql immutable
set search_path = '' as $$
declare
    problem text := public.age_gate_problem_for (p_user_metadata, p_is_anonymous);
begin
    if problem = 'age_check_missing'
        and not coalesce(p_is_anonymous, false)
        and (
            p_app_metadata ->> 'provider' in ('google', 'azure')
            or (
                p_app_metadata ->> 'provider' = 'email'
                and jsonb_typeof(p_user_metadata -> 'age_gate') is distinct from 'object'
            )
        ) then
        return null;
    end if;
    return problem;
end;
$$;

revoke all on function public.age_gate_problem_on_create (jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.age_gate_problem_on_create (jsonb, jsonb, boolean) to service_role, supabase_auth_admin;
