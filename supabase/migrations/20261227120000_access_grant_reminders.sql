-- Free-access ending reminders: two outbox rows per accepted grant, sent
-- 14 and 3 days before ends_at, written at accept and backfilled here for
-- grants already accepted. A send time already past, or before a deferred
-- grant starts, is skipped rather than clamped to now() by
-- schedule_billing_mail, so no reminder goes out late or early.
-- Safe to run twice: schedule_billing_mail does nothing on a repeat
-- (kind, dedupe_key).
--
-- The kind check is added not valid, as 20261219120000 and 20261223120000
-- now add theirs: a recovery replays those over an outbox that already holds
-- reminders, and a validating check would refuse them. New rows are checked.

alter table public.billing_mail_outbox drop constraint if exists billing_mail_outbox_kind_check;
alter table public.billing_mail_outbox add constraint billing_mail_outbox_kind_check check (
    kind in (
        'purchase_confirmation',
        'cancellation_confirmation',
        'cancel_link',
        'trial_started',
        'trial_ending_reminder',
        'access_grant_invite',
        'access_ending_reminder'
    )
) not valid;

-- SQL has no app URL to read the mode from, so it follows the deployment:
-- production entitles only live subscriptions (20261022100200).
create or replace function public.schedule_access_grant_reminders (p_grant uuid) returns int
language plpgsql security definer
set search_path = ''
as $$
declare
    v_grant public.access_grants;
    v_mode text;
    v_days int;
    v_scheduled int := 0;
begin
    select * into v_grant from public.access_grants g
    where g.id = p_grant
      and g.accepted_at is not null
      and g.revoked_at is null
      and g.ended_processed_at is null;
    if not found then
        return 0;
    end if;

    v_mode := case when public.entitling_billing_modes() = array['live'] then 'live' else 'test' end;

    foreach v_days in array array[14, 3] loop
        if v_grant.ends_at - make_interval(days => v_days) > greatest(now(), v_grant.starts_at) then
            perform public.schedule_billing_mail(
                'access_ending_reminder',
                v_grant.id || ':' || v_days,
                v_mode,
                jsonb_build_object('grantId', v_grant.id, 'daysBefore', v_days),
                v_grant.ends_at - make_interval(days => v_days)
            );
            v_scheduled := v_scheduled + 1;
        end if;
    end loop;
    return v_scheduled;
end;
$$;

revoke all on function public.schedule_access_grant_reminders (uuid) from public, anon, authenticated;
grant execute on function public.schedule_access_grant_reminders (uuid) to service_role;

create or replace function public.accept_access_grant (p_token_hash text, p_user uuid) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_grant public.access_grants;
    v_user_email text;
    v_sub_end timestamptz;
    v_starts_at timestamptz;
    v_ends_at timestamptz;
begin
    select * into v_grant from public.access_grants g
    where g.token_hash = lower(p_token_hash)
    for update;

    if not found then
        raise exception 'grant_not_found'
            using errcode = 'P0002', detail = json_build_object('code', 'grant_not_found')::text;
    end if;

    if v_grant.revoked_at is not null then
        raise exception 'grant_revoked'
            using errcode = 'P0001', detail = json_build_object('code', 'grant_revoked')::text;
    end if;

    if v_grant.accepted_at is not null then
        if v_grant.user_id is distinct from p_user then
            raise exception 'grant_already_used'
                using errcode = 'P0001', detail = json_build_object('code', 'grant_already_used')::text;
        end if;
        return jsonb_build_object('id', v_grant.id, 'tier', v_grant.tier,
                                  'starts_at', v_grant.starts_at, 'ends_at', v_grant.ends_at);
    end if;

    if v_grant.token_expires_at <= v_now then
        raise exception 'grant_expired'
            using errcode = 'P0001', detail = json_build_object('code', 'grant_expired')::text;
    end if;

    select u.email into v_user_email from auth.users u where u.id = p_user;
    if not found then
        raise exception 'user_not_found'
            using errcode = 'P0002', detail = json_build_object('code', 'user_not_found')::text;
    end if;

    if v_grant.email is not null and lower(btrim(v_user_email)) is distinct from v_grant.email then
        raise exception 'grant_email_mismatch'
            using errcode = '42501', detail = json_build_object('code', 'grant_email_mismatch')::text;
    end if;

    select max(s.current_period_end) into v_sub_end
    from public.subscriptions s
    where s.user_id = p_user and public.subscription_is_live(s);

    v_starts_at := greatest(v_now, coalesce(v_sub_end, v_now));
    v_ends_at := v_starts_at + make_interval(days => v_grant.duration_days);

    update public.access_grants
    set accepted_at = v_now, user_id = p_user, starts_at = v_starts_at, ends_at = v_ends_at
    where id = v_grant.id;

    perform public.schedule_access_grant_reminders(v_grant.id);

    return jsonb_build_object('id', v_grant.id, 'tier', v_grant.tier,
                              'starts_at', v_starts_at, 'ends_at', v_ends_at);
end;
$$;

revoke all on function public.accept_access_grant (text, uuid) from public, anon, authenticated;
grant execute on function public.accept_access_grant (text, uuid) to service_role;

do $$
begin
    perform public.schedule_access_grant_reminders(g.id)
    from public.access_grants g
    where g.accepted_at is not null and g.revoked_at is null and g.ended_processed_at is null and g.ends_at > now();
end;
$$;
