-- Self sign-up confirms 16 or older with one line under the submit button
-- (#382, #385). The client writes user_metadata.age_gate as
-- {"method":"attest_16","at":"<ISO timestamp>","v":1} in place of the
-- country and birth month/year gate.
--
-- age_gate_problem accepts that shape and keeps accepting every legacy gate:
-- {country, min_age, source: "self"|"teacher", v: 1}. Existing metadata is
-- not touched. age_gate_problem_for (the anonymous link guest's
-- {"source":"link_guest","v":2}) is unchanged and inherits the new shape.
--
-- OAuth sign-up (google, azure) never passes through our form, so it carries
-- no age_gate. The hook and the auth.users INSERT trigger let a new
-- registered user through when GoTrue set app_metadata.provider to one of
-- those and the only problem is a missing gate. app_metadata is GoTrue's to
-- write: an email/password sign-up has provider "email" and is still refused
-- without a gate.
--
-- guard_guest_email (20261113120300) is unchanged: clearing is_anonymous still
-- needs age_gate_problem to pass, now attest_16 or a legacy gate. Linking an
-- OAuth identity to a guest does not skip it.
--
-- Safe to run twice.

create or replace function public.age_gate_problem (p_user_metadata jsonb) returns text
language plpgsql immutable
set search_path = '' as $$
declare
    gate jsonb := p_user_metadata -> 'age_gate';
    country text;
begin
    if jsonb_typeof(gate) is distinct from 'object' then
        return 'age_check_missing';
    end if;
    if gate ->> 'method' = 'attest_16'
        and jsonb_typeof(gate -> 'at') = 'string'
        and gate ->> 'at' ~ '^\d{4}-\d{2}-\d{2}T'
        and gate -> 'v' = '1'::jsonb then
        return null;
    end if;
    country := gate ->> 'country';
    if jsonb_typeof(gate -> 'country') is distinct from 'string'
        or country !~ '^[A-Za-z]{2}$' then
        return 'age_check_missing';
    end if;
    if jsonb_typeof(gate -> 'min_age') is distinct from 'number' then
        return 'age_check_missing';
    end if;
    if (gate ->> 'min_age')::numeric < public.consent_age (country) then
        return 'below_consent_age';
    end if;
    return null;
end;
$$;

revoke all on function public.age_gate_problem (jsonb) from public, anon, authenticated;
grant execute on function public.age_gate_problem (jsonb) to service_role, supabase_auth_admin;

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
        and p_app_metadata ->> 'provider' in ('google', 'azure') then
        return null;
    end if;
    return problem;
end;
$$;

revoke all on function public.age_gate_problem_on_create (jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.age_gate_problem_on_create (jsonb, jsonb, boolean) to service_role, supabase_auth_admin;

create or replace function public.hook_before_user_created (event jsonb) returns jsonb language plpgsql stable
set search_path = '' as $$
declare
    problem text := public.age_gate_problem_on_create (
        coalesce(event -> 'user' -> 'user_metadata', '{}'::jsonb),
        coalesce(event -> 'user' -> 'app_metadata', '{}'::jsonb),
        coalesce(event -> 'user' -> 'is_anonymous', 'false'::jsonb) = 'true'::jsonb
    );
begin
    if problem is null then
        return '{}'::jsonb;
    end if;
    if problem = 'age_check_missing' then
        return jsonb_build_object(
            'error',
            jsonb_build_object(
                'http_code', 400,
                'message', 'Sign-up needs the age check first. Reload the page and try again.'
            )
        );
    end if;
    return jsonb_build_object(
        'error',
        jsonb_build_object('http_code', 403, 'message', 'Sorry, you can’t create a Cleffy account.')
    );
end;
$$;

revoke all on function public.hook_before_user_created (jsonb) from public, anon, authenticated;
grant execute on function public.hook_before_user_created (jsonb) to supabase_auth_admin;

create or replace function public.enforce_age_gate_on_user () returns trigger language plpgsql
set search_path = '' as $$
declare
    problem text;
begin
    if current_user is distinct from 'supabase_auth_admin' then
        return new;
    end if;
    problem := public.age_gate_problem_on_create (
        coalesce(new.raw_user_meta_data, '{}'::jsonb),
        coalesce(new.raw_app_meta_data, '{}'::jsonb),
        new.is_anonymous
    );
    if problem is null then
        return new;
    end if;
    if problem = 'age_check_missing' then
        raise exception 'Sign-up needs the age check first. Reload the page and try again.'
            using errcode = '22023';
    end if;
    raise exception 'Sorry, you can’t create a Cleffy account.'
        using errcode = '42501';
end;
$$;

revoke all on function public.enforce_age_gate_on_user () from public, anon, authenticated, service_role;
grant execute on function public.enforce_age_gate_on_user () to supabase_auth_admin;
