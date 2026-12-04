# Deploying Cleffy — cleffy.io (main) and dev.cleffy.io (dev)

`main` builds to **cleffy.io**, `dev` builds to **dev.cleffy.io**, both served by
one Vercel project over two Supabase projects. **The live flip is done:**
cleffy.io sells from the real Stripe account and dev.cleffy.io from the sandbox,
each against its own database.

Everything in this file that could be automated **has been**. What remains are
the steps that need a human because no API exposes them — each one says why.

---

## Status

Production Supabase project `jibgwgosihadbjgxdsfe` serves cleffy.io. Dev
Supabase project `qdbnlrgylelelvwbkvnm` serves dev.cleffy.io. The live flip
finished on 2026-11-11. cleffy.io sells on the live Stripe account, and
dev.cleffy.io sells on the sandbox.

The go-live sitting and the launch-fix checklist record a finished release.
Use the standing sections for a step that is still live.

- [The live flip](#0-the-live-flip--cleffyio-on-the-real-stripe-account) and [STRIPE_MODES](#stripe_modes) cover the live account, origins, and `STRIPE_MODES`.
- [Stripe Customer portal](#1-stripe-customer-portal--configured-in-both-modes) covers the Customer portal.
- [Edge Function secrets](#2-edge-function-secrets) covers Edge Function secrets.
- [Vercel project](#3-vercel-project) and [Environment variables on Vercel](#4-environment-variables-on-vercel) cover Vercel, domains, and environment variables.
- [A separate dev Supabase backend](#5-a-separate-dev-supabase-backend--done) covers the dev database.
- [Smoke test](#6-smoke-test) covers smoke-row cleanup.
- [Inbound support mail](#7-inbound-support-mail-resend--live) covers support mail.
- [Auth password policy](#8-auth-password-policy--must-be-set-on-both-projects) covers the password policy.
- [Student sign-in limiter](#9-student-sign-in-limiter--migration-before-the-functions) covers the student sign-in limiter.
- [Realtime capacity](#10-realtime-capacity) covers Realtime limits.
- [Share v2](#share-v2--off-until-max-turns-it-on) covers Share v2.
- [Migration history](#migration-history--reconciled-2026-08-27) covers migration-history traps.
- [Recovery and disaster recovery](#recovery-and-disaster-recovery--four-things-that-do-not-work-today), [Recovery runbooks](#recovery-runbooks-provisioning-deletion-inbound-mail-p3), [Refunds](#refunds--a-manual-step), and [PITR](#pitr) cover recovery, refunds, and PITR.
- [Stripe webhook events](#stripe-webhook-events) covers the webhook event list.
- [Before scheduling `retention-district`](#before-scheduling-retention-district) covers district retention scheduling.
- [Retention jobs](#retention-jobs) covers the six purge jobs and the dry-run counts read before resuming them.
- [Content moderators](#content-moderators) covers who can open `/admin/reports`.

---

## Before scheduling `retention-district`

It stays unscheduled at launch: no migration schedules it, and
`retention_district_run()` does not run until Max has reviewed the dry-run
counts (item 3). Schedule it only when all of these hold:

1. **P5's four migrations are applied** (there is no `20261022130200`):
    - `20261022130000_district_retention_reattribution`. With it,
      `admin_set_student_district()` takes a re-attributed student off every
      other district's purge list. The hard delete also re-checks that the
      roster row still names the district being purged; a student that fails
      the check is skipped and logged as `skipped_reattributed`.
    - `20261022130100_content_strikes_survive_deletion` keeps copyright
      strikes after the account is deleted.
    - `20261022130300_district_retention_late_students` (decision 67). Once a
      district is soft deleted, nothing provisions into it or attributes a
      student to it (`district_provisionable()`, and `student-provision`'s
      `409 district_deletion_pending`). Every run lists again, archives and
      signs out a student attributed to it late (logged as
      `late_students_listed`), and the hard delete lists again under the
      same lock right before it deletes.
    - `20261022130400_district_retention_moveout_locks`: the run and every
      correction lock in one order. While a run holds a district, a raw admin
      `UPDATE` of a student's district fails at once with `55P03`
      `district_busy`, and a correction that raced another is refused with
      `40001`. Both are retried, and roster corrections go through
      `admin_set_student_district()` (decision 69).

    And the launch-fix follow-ups' three, after them, in order:
    - `20261022140000_district_retention_restore_hand_on` (decision 47's
      residual): when one district's purge ends while another district's
      purge lists a student it archived, the restore is handed on to that
      purge (logged as `restore_handed_on`) instead of being lost.
    - `20261022140100_district_retention_detach_kept` (decision 68(2)): the
      hard delete clears `district_studio_id` on the students it keeps (a
      teacher's restore during the purge week), logged as `detached_kept`.
      Nothing is deleted.
    - `20261022140200_district_barrier_lifts_on_renewal` (decision 68(3)): a
      renewal lifts the provisioning barrier at once; the run's cancel is
      unchanged.

2. `district-retention-notices` is deployed with `DISTRICT_NOTICE_SECRET`, and
   the Vault pair `district_notice_url` / `district_notice_secret` exists.
   Create the pair in the SQL editor. Each secret must equal the matching Edge
   secret:

    ```sql
    select vault.create_secret('https://jibgwgosihadbjgxdsfe.supabase.co/functions/v1/district-retention-notices', 'district_notice_url');
    select vault.create_secret('<same value as DISTRICT_NOTICE_SECRET>', 'district_notice_secret');
    ```

    `20261022130100_content_strikes_survive_deletion` keys strikes when an
    account is deleted. The Vault secret `content_strike_pepper` is required
    whether or not this job is scheduled. Set it under
    [Account deletion](#account-deletion--delete-account). This schedule does
    not create it.

3. **Max has reviewed the dry-run counts**, and they are expected:
   `select public.retention_district_dry_run();` on production. On a fresh
   production it is empty until a district has a `contract_ends_at`.
4. **The hourly notice-sender cron** from decision 11 is scheduled. Its job
   name and schedule are not on `dev` at `d387b69f` either: no migration
   schedules it yet. Without it, a notice deferred by the
   mail budget (`20261021120900`) waits for the next daily purge run, and
   nothing is purged before its notice is sent.

Then schedule it:
`select cron.schedule('retention-district', '57 3 * * *', $$select public.retention_district_run()$$);`
After that, `select jobname, active from cron.job where jobname = 'retention-district';`
returns one row with `active` true.

Decisions 68 and 69 accept these, once it runs:

- the barrier starts at the soft delete, not at the 14-day notice. During the
  notice the district is still live and may renew;
- a teacher's restore during the purge still wins (`20261021120700`); the
  hard delete then detaches that student from the district
  (`20261022140100`);
- a renewal lifts the barrier at once (`20261022140200`); the district's
  students the purge archived stay archived until the next run's cancel;
- a correction in flight can make that day's run pass the district over,
  even a soft or hard delete that is due. The next run picks it up.

Both follow-ups decision 68 named (the hard delete detaching restored
students, and lifting the barrier at once on a renewal) are done by the
launch-fix follow-ups' migrations above.

## Retention jobs

Migrations schedule six purge jobs, and a re-apply schedules them **active**.
Before resuming any that were paused, read these counts in production's SQL
editor. Each count uses the same rule as its job. A count you cannot explain
keeps that job paused. Name every job you resume. Never resume by a pattern,
or a job added later turns on without its own count.

```sql
select
  (select count(*) from public.managed_students m join auth.users u on u.id = m.student_user_id
    where m.archived_at < now() - interval '12 months' and u.raw_app_meta_data ->> 'user_type' = 'student') as archived_students,
  (select count(*) from auth.users u where u.is_anonymous
    and public.retention_guest_last_active(u.id) < now() - public.retention_guest_idle_window(u.id, interval '90 days')) as stale_guests,
  (select count(*) from public.edge_rate_buckets where reset_at < now() - interval '1 day')
  + (select count(*) from public.edge_login_attempts
     where greatest(last_attempt_at, coalesce(locked_until, last_attempt_at), coalesce(window_ends_at, last_attempt_at))
           < now() - interval '1 day') as rate_limit_rows,
  (select count(*) from public.support_messages where received_at < now() - interval '24 months') as support_messages,
  (select count(*) from public.annotations where deleted_at < now() - interval '90 days') as tombstones,
  (select count(*) from public.content_strikes s
    where s.user_id is null and s.created_at < now() - interval '12 months'
      and (s.subject_key is null
           or not exists (select 1 from public.content_strikes n
                          where n.user_id is null and n.subject_key = s.subject_key
                            and n.subject_key_version is not distinct from s.subject_key_version
                            and n.created_at >= now() - interval '12 months'))) as content_strikes;
```

`stale_guests` is what `retention_purge_stale_guests()` would delete. The count
calls `retention_guest_idle_window` for each guest. `content_strikes` is what
`retention_purge_content_strikes()` would delete.
Then resume only the jobs whose count was read and expected:

```sql
select jobname, cron.alter_job(jobid, active := true) from cron.job
where jobname in ('retention-archived-students', 'retention-stale-guests', 'retention-rate-limits',
                  'retention-support-messages', 'retention-compact-tombstones',
                  'retention-content-strikes');
```

Drop any name whose count was not explained. `retention-district` is still not
one of these. It stays unscheduled until [Before scheduling `retention-district`](#before-scheduling-retention-district).

## Content moderators

Moderators are granted by hand. The table is not seeded. Create the auth user
first (Authentication → Users → Add user, with Auto Confirm) when sign-ups are
closed, then:

```sql
insert into public.content_moderators (user_id, note)
select id, 'Max' from auth.users where email = '<max-address>';
```

If the address matches nobody, the insert adds no row.
`select user_id, note from public.content_moderators` returns that user.
As that user, `/admin/reports` opens. The page calls `is_content_moderator`.

## Recovery runbooks: provisioning, deletion, inbound mail (P3)

Run these three in production's SQL editor, as `postgres`. On a fresh
production each query returns no rows.

**Stale `code_reset_worker` markers.** After a code student's reset,
`app_metadata.code_reset_worker` (an opaque UUID) stays in the student's
`app_metadata`, and so in their JWT. It is harmless, admin-only, and fenced by
the reset's epoch and quarantine (`20261022110700`, `20261022110800`), and it
matters only while a reset holds the student. To clear the stale ones, run, as
`postgres` or the service role, at any time and as often as wanted:

```sql
select public.clear_stale_code_reset_markers();
```

It removes the key (nothing else of `app_metadata`) only from accounts that no
live reservation holds, under the reset's own locks, skips a student someone is
working on (or whose account Auth is updating or deleting: never waited for, so
it cannot deadlock with an account deletion), and returns how many it cleared; a second run clears nothing
(`20261022140700`). Nothing schedules it. Never edit `app_metadata` by hand
instead.

**Orphaned student provisioning accounts.** When a teacher adds a student,
`student-provision` first records an intent (`public.student_provision_intents`),
then creates the student's Auth account, then inserts the roster row, and the
roster insert clears the intent. If a request dies between creating the Auth
account and the roster insert, and its own undo also fails, an Auth account
exists with no roster row. Account deletion cleans these up automatically only
when the account is flagged as that teacher's student. It leaves two cases for
a person: an account whose student flag never landed (an email invite whose
`app_metadata` update failed), and a provisioning that was still running when
the teacher's deletion swept. Expired intents also remain for teachers who
were never deleted. Find them:

```sql
select i.roster_id, i.teacher_id, i.auth_email, i.created_at, i.expires_at,
       exists (select 1 from auth.users t where t.id = i.teacher_id) as teacher_exists,
       i.student_user_id as recorded_user_id,
       r.id is not null as recorded_account_exists,
       r.created_at between i.created_at - interval '1 minute' and i.expires_at as recorded_in_window,
       -- Email candidate columns: information only, never enough to delete.
       c.id as email_candidate_id,
       c.created_at as email_candidate_created_at,
       c.created_at between i.created_at - interval '1 minute' and i.expires_at as email_candidate_in_window
from public.student_provision_intents i
left join auth.users r on r.id = i.student_user_id
left join lateral (
    select u.id, u.created_at
    from auth.users u
    where lower(u.email) = i.auth_email
      and u.id is distinct from i.student_user_id
) c on true
where i.expires_at < now()
order by i.created_at, c.created_at;
```

Only rows with `expires_at` in the past are orphans. A live intent belongs to
a request that may still be running.

The two account columns are kept apart on purpose:

- `recorded_user_id` is the account `student-provision` wrote on the intent
  (`attach_student_provision`) the moment it had created it.
- `email_candidate_id` is any other account at the intent's address. It can be
  a separate signup at the same address, or the account of another
  provisioning intent for the same address. It is shown for information only
  and is never enough to delete anything, whatever its window, flag or sign-in
  fields show. An intent shows on more than one row when several accounts
  match. Account deletion follows the same rule on its own: it names an address
  match only inside the intent's window and never another intent's recorded
  account (`20261022140300`), and it deletes an account only when
  `student_provision_intents_proven()` says `proven`, proof (A) below
  (`20261022140400`). An account named by address alone is left, with its
  intent, for this runbook. So is an intent that names nothing while an
  account with no roster row sits at its address (outside the window, or
  another intent's): its `status` reads `unproven_match` (case 5), and the
  deletion logs it rather than read it as "nothing was created" and clear it.
  It clears an expired intent that names nothing only when its `status` is
  `none` (case 1, or only rostered accounts at the address).
- The window runs from one minute before the intent's `created_at` (the
  fallback's own allowance) to its `expires_at`, after which the request that
  wrote the intent can no longer be running.

Look at each account the row names (recorded or candidate) with:

```sql
select u.id, u.email, u.created_at, u.email_confirmed_at, u.last_sign_in_at,
       u.raw_app_meta_data ->> 'user_type'  as user_type,
       u.raw_app_meta_data ->> 'teacher_id' as flagged_teacher,
       exists (select 1 from public.managed_students m where m.student_user_id = u.id) as has_roster_row
from auth.users u
where u.id = '<user_id>';
```

**Proof that this provisioning created the account.** There is one proof,
**(A) recorded:** the account is the intent's `recorded_user_id`
(`recorded_account_exists` is true) and it was created inside the window
(`recorded_in_window` is true). It is the only proof that permits any
deletion.

An email candidate is never proof. Its address, `email_candidate_in_window`,
a student flag naming this teacher (`user_type = 'student'` and
`flagged_teacher` equal to the intent's `teacher_id`), or null
`email_confirmed_at`/`last_sign_in_at` each also fit a separate signup at the
same address, or another intent's account: a later request for the same
teacher and address creates, attaches and flags its own account before its
roster insert, so that account can sit unrostered inside this intent's window
while that request is still live. There is no other provisioning marker
(`code_reset_worker` belongs to the code reset). Without proof (A), nothing is
deleted.

Resolve each row first, then finish each intent (below) only once **every**
row it shows on is resolved. An intent shows on one row per email candidate
(and on one row when there is none), and the cases below are decided per row,
so one intent can have a row in case 2 and another in case 5: the open row
keeps the whole intent open. When `recorded_user_id` is set, the intent is
decided by its recorded account alone; each of its email-candidate rows is not
this provisioning's and is resolved with no action (leave the account alone).

1. **No account to resolve:** `recorded_user_id` and `email_candidate_id` are
   both null (no account was created), or `recorded_user_id` is set and
   `recorded_account_exists` is false (the account this provisioning made is
   already deleted). The row is resolved; delete nothing.
2. **Valid roster row confirmed:** the recorded account (or, when nothing was
   recorded, this row's email candidate) has `has_roster_row` true. It is a
   rostered student, not an orphan; delete nothing. The row is resolved. On an
   unrecorded intent this resolves only this row: another email candidate of
   the same intent can still be case 5.
3. **Proven (A), flagged as this teacher's student, no roster row:** the
   account belongs to nobody. Delete it, its Storage first, as account deletion
   does (`supabase/functions/_shared/accountDeletion.ts`, `purgeOwnedDocuments`):
    1. List the score folders it owns or still has pending. Storage keeps each
       score under its document id: `scores/<document_id>/original.pdf` and
       `thumbnails/<document_id>/<rev>.jpg`. This lists every object in them:

        ```sql
        with docs as (
            select d.id as document_id, 'document' as source
            from public.documents d
            where d.owner_id = '<user_id>'
            union
            select c.document_id, 'pending cleanup'
            from public.document_storage_cleanup c
            where c.owner_id = '<user_id>'
              and not exists (select 1 from public.documents d where d.id = c.document_id)
        )
        select docs.document_id, docs.source, o.bucket_id, o.name
        from docs
        left join storage.objects o
          on o.bucket_id in ('scores', 'thumbnails')
         and o.name like docs.document_id::text || '/%'
        order by docs.document_id, o.bucket_id, o.name;
        ```

    2. Delete every listed object (rows with a non-null `name`) in both
       buckets: Dashboard → Storage → `scores` (then `thumbnails`) → the
       `<document_id>` folder → select all → Delete, or the Storage API with the
       service-role key, `DELETE /storage/v1/object/<bucket>` with
       `{"prefixes": ["<name>", ...]}`. SQL cannot delete Storage objects
       (`storage.protect_delete`).
    3. Run the query again. Every row must have a null `name` (or there are no
       rows). Until then, repeat step 2; go no further.
    4. Delete the Auth user (Dashboard → Authentication → Users → the user →
       Delete, or the admin API `DELETE /auth/v1/admin/users/<user_id>` with
       the service-role key). Its scores go with it, and each writes a pending
       cleanup record for its (now empty) folders.
    5. Run the query again; every `name` must still be null. Then clear those
       records:

        ```sql
        delete from public.document_storage_cleanup c
        where c.owner_id = '<user_id>'
          and not exists (select 1 from public.documents d where d.id = c.document_id);
        ```

    6. The row is resolved.
4. **Proven (A), not flagged** (`user_type` and `flagged_teacher` null): an
   email invite whose student flag never landed. It is an ordinary account at
   a real address. Proof (A) shows provisioning made it; the sign-in fields
   only show whether anyone has used it since.
    - If `last_sign_in_at` and `email_confirmed_at` are both null (the invite
      was never accepted), delete it as in case 3, steps 1 to 6.
    - If the person has signed in, they now hold an ordinary (non-student)
      account. Contact the address, or the teacher if `teacher_exists` is
      true, before deleting anything. If they agree to its deletion, delete it
      as in case 3. If they keep it, leave the account: the row is resolved.
5. **No proof:** any other account with no roster row: every email candidate
   on an unrecorded intent (flagged as this teacher's student or not, inside
   the window or not), a recorded account created outside the window, or one
   flagged for another teacher. It may be a separate person's signup or
   another provisioning intent's account that is still live. Delete nothing.
   The row stays unresolved, and so its intent stays open, whatever its other
   rows say. Resolve it by hand and escalate to Max with the row and the
   account's details.
6. **`teacher_exists` is false** (the teacher's account was deleted while this
   provisioning was live or unflagged): handle it as in cases 1 to 5. The
   intent outlives the teacher on purpose (it has no foreign key), so that
   this case stays findable.

**Finishing an intent.** A row is resolved when there is no account to resolve
(case 1), its account is confirmed on a valid roster row (case 2), its account
and Storage are deleted (cases 3 and 4), the person has agreed to keep the
ordinary account (case 4), or it is an email candidate of an intent with a
recorded account (above). An intent is resolved only when every row it shows
on is resolved; run the query again first and check every row of the intent
(a recorded account deleted in case 3 or 4 now reads as case 1; a deleted
email candidate's row is gone). Then, and only then, run
`select public.finish_student_provision('<roster_id>');` once for the intent,
including when its accounts stay (cases 2 and 4). Never clear an intent with an
unresolved row, by `finish_student_provision` or by deleting its
`student_provision_intents` row by hand; an intent with a case 5 row stays open
until Max resolves that row. Later, a scheduled sweep could take over cases 1 to 3
(decision 49(6) follow-up). Cases 4 and 5 stay manual.

**Half-deleted accounts** (a deletion's destructive cleanup started and never
finished). Find them:

```sql
select d.user_id, d.started_at, d.destructive_started_at, d.updated_at, d.attempts, d.last_error
from public.account_deletions d
where d.destructive_started_at is not null
  and not exists (select 1 from public.account_deletion_attempts a
                  where a.user_id = d.user_id and a.ended_at is null and a.lease_until > now())
order by d.destructive_started_at;
```

The account refuses new scores, students, uploads, joins and checkouts until a
deletion completes. Check `last_error` (billing, storage, auth) and fix the
cause. Then ask the person to retry Delete account (it needs their session and
password). If they cannot be reached, escalate to Max for a service-role
completion. Never clear the row by hand while data is half-deleted. Mind the
clock (decision 71(4)): while the account is pending, `stripe-webhook` answers
its events 503 and Stripe retries a failed event for about 3 days, then stops.
An account left half-deleted longer than that never receives those mirror
events (subscription changes, invoices, checkouts), so `subscriptions` and
`billing_customers` stay as they were when it stopped. That is safe for the
money: the completing deletion's step 7 (`accountDeletion.ts`) sweeps Stripe
again and cancels anything that can still bill, whatever the mirror says. But
do not read the mirror as current for such an account; check Stripe itself.
Untouched markers (no `destructive_started_at`, no live attempt) restrict
nothing.
`select public.sweep_stale_account_deletions();` (`20261022141000`, decision
49(6)) removes them, closes attempts whose lease ran out, never touches a
half-deleted row, and reports how many half-deleted rows wait for this runbook
(`half_deleted`, `oldest_half_deleted`). Its limit (500 a run) counts only rows
it has something to do for, so half-deleted rows waiting here never hold back
newer abandoned ones. It is safe to run at any time; nothing
schedules it. To run it daily:
`select cron.schedule('account-deletions-sweep', '41 4 * * *', $$select public.sweep_stale_account_deletions()$$);`
(`select jobname, active from cron.job where jobname = 'account-deletions-sweep';`
returns one active row).

The inbound-mail retry tick posts to `resend-inbound`. The Vault pair must
exist, and each secret must equal the matching Edge secret:

```sql
select vault.create_secret('https://jibgwgosihadbjgxdsfe.supabase.co/functions/v1/resend-inbound', 'support_inbound_url');
select vault.create_secret('<same value as SUPPORT_RETRY_SECRET>', 'support_inbound_secret');
```

**Inbound support mail marked `failed`.** Find it:

```sql
select id, resend_email_id, from_address, subject, attempts, first_send_attempt_at, forward_error, completed_at
from public.support_messages
where status = 'failed'
order by completed_at desc;
```

These were not forwarded, or may not have been, and are not retried
automatically: the 23-hour retry window has passed, or the attempts ran out.
Read the stored body in the table, and forward it by hand or reply directly.
Do not requeue a row whose `first_send_attempt_at` is older than 24 hours,
unless a duplicate in the team inbox is acceptable.

## Stripe webhook events

`stripe-webhook` handles nine subscription and invoice event types, plus
`charge.refunded` (`dispatchStripeEvent` in
`supabase/functions/_shared/stripeEvents.ts`). **Subscribe both endpoints to
all nine events in _Stripe webhook events_, and to `charge.refunded`**, the live one
(`we_1U9V8T4eZ6RX0W0glk3BZIOi`, production) and the sandbox one
(`we_1U9fnx9EqxUjgZtnXnAvtJH3`, `dev` branch):

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `customer.subscription.paused`
- `customer.subscription.resumed`
- `invoice.paid`
- `invoice.payment_succeeded`
- `invoice.payment_failed`
- `charge.refunded`

Each missing event has a cost:

- Without `paused` / `resumed`, a paused subscription keeps entitling.
- Without `invoice.paid` / `invoice.payment_succeeded`, a renewal leaves the
  old period end in place. The teacher then drops to free limits until some
  other event arrives (QA round 4, D6).
- Without `charge.refunded`, a refund leaves the subscription active,
  entitled and renewing, so it has to be cancelled by hand (_Refunds_).

Anything else is acknowledged and ignored. To redeliver one event:
`stripe events resend <evt_…> --webhook-endpoint we_1U9V8T4eZ6RX0W0glk3BZIOi --live`.
Use the sandbox endpoint id for a sandbox event.

## Refunds — a manual step

The Refund Policy (`/refunds`, `src/features/legal/refundPolicy.ts`) promises a
full refund on request within 14 days of the first purchase of a paid plan.
After the refund, the subscription is cancelled and the account returns to free.
Requests arrive at support@. The `/cancel` page's "request my 14-day refund"
emails support@ with Reply-To set to the buyer.

The refund is the one manual step. Cancellation follows by itself: a full
refund sends `charge.refunded`, and `stripe-webhook` cancels the subscription
the refunded charge paid for, immediately and in the same mode (live or
sandbox) as the event. Stripe then sends `customer.subscription.deleted`,
which sets the row `canceled`, and the account drops to free limits. Its
scores past those limits become read-only; nothing is deleted.

**This needs `charge.refunded` on both endpoints**, the live one
(`we_1U9V8T4eZ6RX0W0glk3BZIOi`) and the sandbox one
(`we_1U9fnx9EqxUjgZtnXnAvtJH3`). Subscribing them is a Stripe dashboard step
for Max: Developers → Webhooks → the endpoint → edit its events → add
`charge.refunded`. **Until both are subscribed, also cancel by hand** (step 3).

The webhook acts only on a **full** refund of a charge that paid a
subscription's invoice, while that subscription has not ended (any status
but `canceled` or `incomplete_expired`). It cancels on any such invoice, not
only the first one, so a goodwill full refund of a later month also ends the
subscription. To
compensate a customer without cancelling, refund part of the charge. It
logs one line and cancels nothing for a partial refund, a charge that paid
no invoice or no subscription's invoice, a subscription already ended
(Stripe's "cancel and refund" dialog lands here), and a refund that the
duplicate-subscription undo issued itself (`duplicate_refunds`). A
redelivered or second refund event for the same subscription cancels at most
once.

Every refund is one Stripe action, a check and a log line:

1. **Check eligibility.** It must be the customer's first paid subscription,
   and the request must come within 14 days of it. Check the subscription's
   `created` date in Stripe, or `checkout_consents.created_at` for the user.
   Counsel still has to settle a re-subscription, a plan change within the 14
   days, and Academy (placeholder in the policy).
2. **Refund the full amount**, tax included. Stripe → Payments → the charge →
   Refund → full amount.
3. **Only if an endpoint is not yet subscribed to `charge.refunded`**, cancel
   the subscription immediately, not at period end. Stripe → Subscriptions →
   Cancel → Immediately. Once both endpoints are subscribed, skip this step:
   the webhook does it.
4. **Verify.** In Stripe the charge shows Refunded and the subscription shows
   Canceled. In the database:
   `select status from public.subscriptions where stripe_subscription_id = '<sub_…>'`
   returns `canceled`. If the subscription is still active a minute after the
   refund, read the `charge.refunded` delivery's response body (Webhooks →
   the endpoint → the delivery). `applied: subscription_cancelled` means it
   worked; any `ignored: …` names why it did nothing. Then cancel by hand as
   in step 3.
5. **Log it.** Write a line in the refunds log:
    - date;
    - customer email;
    - the Stripe customer, charge and subscription ids;
    - amount and currency, tax included;
    - the request date;
    - "within 14 days: yes";
    - who did it.

    The log lives in Max's private ops log, outside the repository (Max,
    2026-10-21). Never commit it.

6. Reply to the customer, within 14 days of the request.

## PITR

`GET /v1/projects/jibgwgosihadbjgxdsfe/database/backups` reported
`walg_enabled: true` and **`pitr_enabled: false`** as of 2026-10-12. That means
seven daily physical backups and nothing finer (_Recovery and disaster
recovery_). Whether to buy PITR (a paid add-on on the Pro plan) is **Max's
decision before launch**.

**Until PITR is on, take a logical dump before every release** that runs
migrations against production. Keep the dump until the next release is known
good. Nothing in this file rehearses a restore. For a later release that might
need one, rehearse it on a local stack first.

The CLI's default schema dump covers `public` and the other user schemas, and
leaves out `auth`, `storage` and `realtime`, so those schemas are named here.
The dump does not hold Storage object bytes. Record the object list beside it.
`PROD_DB_URL` is the production connection string. Change `<date>` in the
filenames. Each `db dump` must exit 0.

Record the source counts **before** the dump, including `public.pd_pdf_store`
and `public.playalong_corpus_seed`. No migration recreates those two (R2), so
a dump that omits them is incomplete.

The check below refuses the backup when a `COPY` count is not that source
count, or when the object list's rows per bucket are not the source per-bucket
counts. Do not run migrations against production on a failed check. The backup
holds personal data, so encrypt it and keep it off any shared drive.

```bash
test "$(cat supabase/.temp/project-ref)" = jibgwgosihadbjgxdsfe || exit 1
psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -At -F ' ' <<'SQL' > prod-<date>-source-counts.txt
select '"auth"."users"', count(*) from auth.users
union all select '"auth"."identities"', count(*) from auth.identities
union all select '"public"."documents"', count(*) from public.documents
union all select '"public"."annotations"', count(*) from public.annotations
union all select '"public"."support_messages"', count(*) from public.support_messages
union all select '"public"."pd_pdf_store"', count(*) from public.pd_pdf_store
union all select '"public"."playalong_corpus_seed"', count(*) from public.playalong_corpus_seed
union all select '"storage"."objects"', count(*) from storage.objects;
SQL
psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -At -F ' ' -c "select bucket_id, count(*) from storage.objects group by 1 order by 1" > prod-<date>-source-buckets.txt
supabase db dump --linked --role-only -f prod-<date>-roles.sql
supabase db dump --linked -f prod-<date>-schema.sql
supabase db dump --linked --schema auth,storage,realtime -f prod-<date>-schema-managed.sql
supabase db dump --linked --data-only --use-copy --schema public,auth,storage -f prod-<date>-data.sql
supabase db dump --linked --data-only --schema supabase_migrations -f prod-<date>-history.sql
psql "$PROD_DB_URL" -c "\copy (select bucket_id, name, owner, (metadata->>'size')::bigint as bytes, created_at from storage.objects order by 1, 2) to 'prod-<date>-objects.csv' csv header"
```

Count the rows in each `COPY` block and compare them to the source snapshot.
`prod-<date>-source-counts.txt` is one line per table: the quoted name, then
the count, in the same shape the `COPY` counter prints.
`prod-<date>-source-buckets.txt` is one `bucket N` line per bucket.
A missing source file, a short `COPY`, or an object list that disagrees is an
incomplete backup: the check exits non-zero and writes no checksum.

```bash
awk '/^COPY /{t=$2; n=0; next} /^\\\.$/{if (t != "") print t, n; t=""; next} t != ""{n++}' \
  prod-<date>-data.sql > prod-<date>-data-counts.txt
grep -E '^"(auth|public|storage)"\."(users|identities|documents|annotations|support_messages|pd_pdf_store|playalong_corpus_seed|objects)" ' \
  prod-<date>-data-counts.txt || true
src=prod-<date>-source-counts.txt
[ -s "$src" ] || { echo "incomplete backup: missing source counts $src" >&2; exit 1; }
fail=0
while read -r table expected; do
  [ -n "$table" ] || continue
  got=$(awk -v t="$table" '$1 == t { print $2 }' prod-<date>-data-counts.txt)
  if [ "$got" != "$expected" ]; then
    echo "incomplete backup: $table dump ${got:-missing} source $expected" >&2
    fail=1
  fi
done < "$src"
[ "$fail" -eq 0 ] || exit 1
buckets=prod-<date>-source-buckets.txt
[ -f "$buckets" ] || { echo "incomplete backup: missing source bucket counts $buckets" >&2; exit 1; }
[ -f prod-<date>-objects.csv ] || { echo "incomplete backup: missing object list" >&2; exit 1; }
awk -F, 'NR > 1 && $1 != "" { c[$1]++ } END { for (b in c) print b, c[b] }' prod-<date>-objects.csv | sort > prod-<date>-object-counts.txt
fail=0
while read -r bucket expected; do
  [ -n "$bucket" ] || continue
  got=$(awk -v b="$bucket" '$1 == b { print $2 }' prod-<date>-object-counts.txt)
  if [ "${got:-0}" != "$expected" ]; then
    echo "incomplete backup: $bucket list ${got:-0} source $expected" >&2
    fail=1
  fi
done < "$buckets"
list_rows=$(awk -F, 'NR > 1 && $1 != "" { n++ } END { print n+0 }' prod-<date>-objects.csv)
source_rows=$(awk '{ s += $2 } END { print s+0 }' "$buckets")
if [ "$list_rows" != "$source_rows" ]; then
  echo "incomplete backup: object list $list_rows rows, source $source_rows" >&2
  exit 1
fi
[ "$fail" -eq 0 ] || exit 1
shasum -a 256 prod-<date>-* > prod-<date>.sha256
```

Any restore must follow **R3**'s `omr_jobs` note (and the
same for `web_events`): `id` is `generated always as identity`. A copy written
as `insert … select` needs `overriding system value`, and then the `setval`. The CLI's `COPY` dump
carries both, but run the `setval` check after any restore anyway.

## STRIPE_MODES

**What it does.** `servedModes()` in `supabase/functions/_shared/stripeMode.ts`
reads `STRIPE_MODES` and returns which Stripe accounts this backend will serve.
`live`, `test` or `live,test`; unset means both.

- Checkout, the portal and `/cancel` first map the request's Origin to a mode
  (§0). A mode the backend does not serve is answered `400 unknown_origin`.
  Production therefore never writes a test-mode row.
- `stripe-webhook` (`supabase/functions/stripe-webhook/index.ts`, the
  `servedModes()` loop before signature verification) tries only the served
  modes' signing secrets. A sandbox event that reaches production verifies
  against nothing and is refused. With no served secret set, it answers
  `500 Server misconfigured`.
- It is the backstop for a wrong build or a wrong DNS entry (§0, §5).
  `entitling_billing_modes()` (P1's config row) is the database-side half.

**Value per project.**

| Project                                 | `STRIPE_MODES` |
| --------------------------------------- | -------------- |
| production `jibgwgosihadbjgxdsfe`       | `live`         |
| `dev` branch `qdbnlrgylelelvwbkvnm`     | `test`         |
| local stack (`supabase/functions/.env`) | unset (both)   |

**How to verify.**

1. **Digest.** `supabase secrets list --project-ref <ref>` shows the SHA-256 of
   each value. Compare it with `printf %s live | sha256sum` (`247610f4…e9e4ed`)
   or `printf %s test | sha256sum` (`9f86d081…f00a08`).
2. **Behaviour.** With a signed-in teacher's JWT, POST to production's
   `stripe-checkout` with `Origin: https://dev.cleffy.io`. It must answer
   `400 {"code":"unknown_origin"}`. The same request with
   `Origin: https://cleffy.io` returns a live `checkout.stripe.com` URL (§0,
   _Verifying_). Mirror both on the `dev` branch: there, `https://cleffy.io` is
   refused.
3. **Database.** A missing `deployment_config` row leaves
   `entitling_billing_modes()` at `{live,test}`
   (`20261022100200_deployment_config.sql`), so a fresh replay entitles
   test-mode subscriptions on production. Run this upsert after any re-apply.
   It is idempotent. `select public.entitling_billing_modes();` must then
   return `{live}` on production.

    ```sql
    insert into public.deployment_config (id, entitling_billing_modes, updated_by)
    values (true, array['live'], 'Max')
    on conflict (id) do update
    set entitling_billing_modes = excluded.entitling_billing_modes,
        updated_by = excluded.updated_by,
        updated_at = now();
    ```

**Stripe Tax.** Confirm the product tax codes in
`scripts/stripe/configure-tax.mjs`. Set the origin address, turn Stripe Tax on,
and add the registrations your accountant advises. Run the catalogue script and
read each dry run before you apply it:

```bash
STRIPE_SECRET_KEY=sk_test_… node --experimental-strip-types scripts/stripe/configure-tax.mjs
STRIPE_SECRET_KEY=sk_test_… node --experimental-strip-types scripts/stripe/configure-tax.mjs --apply
STRIPE_SECRET_KEY=sk_live_… node --experimental-strip-types scripts/stripe/configure-tax.mjs --live
STRIPE_SECRET_KEY=sk_live_… node --experimental-strip-types scripts/stripe/configure-tax.mjs --live --apply
```

`stripe-checkout` sends `automatic_tax` and a `currency`. Stripe refuses the
session until Stripe Tax is on and every price has a `tax_behavior` and
EUR/GBP `currency_options`.

---

## Release checklist — launch fixes (20261007\*)

> **Superseded for the fresh-production path.** The 2026-10 go-live wiped
> production and is finished. This checklist assumed pending migrations pushed
> onto production's existing data. Its reference detail still holds: the
> per-migration order constraints, the QA-round smoke steps, and the
> bundle/function race at the merge. Its data-preserving steps do not apply:
> step 1's history repairs and the rehearsal against production's data.

One ordered list for the integrated `fix/*` branches (integrity, sharing, sync,
billing, library, security, compliance, scope-imslp), the pre-launch QA
round on top of them (`qa/sync`, `qa/billing`, `qa/sharing`, `qa/polish`,
integrated on `qa-integrate`) and QA round 3 (`qa3/sync`, `qa3/realtime`,
`qa3/shell-auth`, `qa3/roster-data`, `qa3/perf`, `qa3/imslp`, integrated on
`qa3-integrate`) shipping on one `dev` → `main` merge. Steps are in the order
to do them; each says what breaks if it is skipped or reordered. Reference
detail stays in the sections it links to.

**What ships.** Twenty migrations, applied in filename order by the Supabase
GitHub integration on the merge (migrations before functions):

| Migration                                                | Branch           | Order constraint                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `20261007120000_sharing_access_control`                  | sharing          | Before the bundle: the new Share dialog, member roles, revoke-with-removal and Leave call its RPCs. Old bundles are unaffected (links still default to the role they send).                                                                                                                                                                            |
| `20261007120100_column_integrity`                        | integrity        | Any order. Holds only for client roles; service role, definer functions and FK actions pass.                                                                                                                                                                                                                                                           |
| `20261007120101_realtime_db_topic`                       | integrity        | Either order is safe but not seamless — step 9.                                                                                                                                                                                                                                                                                                        |
| `20261007120200_patch_annotations_batch_returns_ids`     | sync             | Any order: the client treats the old void answer as "applied".                                                                                                                                                                                                                                                                                         |
| `20261007120300_billing_correctness`                     | billing          | Any order: the export claim falls back to `consume_pdf_export` until it exists. Backfills `archived_reason` (production holds 0 archived scores) and restores already-entitled owners.                                                                                                                                                                 |
| `20261007120400_library_pagination`                      | library          | Before the bundle for search / tag / A–Z paging; without it only the plain recent list pages (REST fallback).                                                                                                                                                                                                                                          |
| `20261007120401_document_storage_cleanup`                | library          | **Before the bundle**: the new delete removes the row first and purges Storage through these tombstone policies; without them the purge is refused and the bytes are orphaned.                                                                                                                                                                         |
| `20261007120500_function_search_path_and_execute_grants` | security         | Any order. Restates `guard_score_analyses_client_write` with the 120100 body (role-keyed) — do not "restore" the 20260803 body, it breaks account deletion.                                                                                                                                                                                            |
| `20261007120501_student_login_throttle`                  | security         | **Before** `student-login` / `student-claim` / `student-provision`: the limiter fails closed (§9).                                                                                                                                                                                                                                                     |
| `20261007120600_account_deletion`                        | compliance       | **Before** `delete-account`, with the updated `stripe-webhook` (§2, _Account deletion_).                                                                                                                                                                                                                                                               |
| `20261007120700_document_provenance`                     | scope-imslp      | **Before** `imslp-download` / `imslp-work`: imports fail at the provenance write without it (and are refunded).                                                                                                                                                                                                                                        |
| `20261009120100_pdf_export_claim_ids`                    | qa/billing       | Any order: without it the client repeats the claim without its id (PGRST202 fallback), so a lost answer or a dismissed share sheet can count an export twice, as before.                                                                                                                                                                               |
| `20261009120101_entitlements_cancel_at_period_end`       | qa/billing       | Any order: a missing `cancel_at_period_end` reads as false ("Renews" for a cancelled plan, as before).                                                                                                                                                                                                                                                 |
| `20261009120200_share_link_errors_and_peek`              | qa/sharing       | Any order: the client still reads the old P0002 refusal; without `peek_share_link` it carries on as before (redeem refuses a dead link, but leaves an orphan guest).                                                                                                                                                                                   |
| `20261010120200_guest_email_verification`                | qa3/shell-auth   | **Before** `guest-email-start` / `guest-email-confirm` (start answers `503 email_unavailable` without it), and they before the bundle. Until it is applied a guest can attach any address through `PUT /auth/v1/user` (QA round 3 below).                                                                                                              |
| `20261010120300_student_access_revocation`               | qa3/roster-data  | **Before** `student-provision`: a reset calls its `end_student_sessions()` and, without it, fails with a 502 after scrambling the password. Before the bundle too, or a student's refused change is retried, not rolled back. Old bundles are unaffected.                                                                                              |
| `20261010120301_annotation_payload_shape`                | qa3/roster-data  | **With the bundle**: the new client keeps text notes and imported marks inside the checked bounds; an old bundle's over-long note or far-off-page imported mark is refused (`23514`) and rolled back to server truth. VALIDATE fails the migration if a stored row breaks the rules (production's and dev's rows were checked read-only and all pass). |
| `20261010120302_library_hides_revoked_student_scores`    | qa3/roster-data  | After `20261010120300` (it calls `student_access_revoked()`); any order against the bundle.                                                                                                                                                                                                                                                            |
| `20261011120100_archived_student_password_check`         | qa4/roster-shell | Any order: until it is in, `student-login`'s call to `archived_student_password_matches()` fails, which it reads as "no", so an archived student gets the generic refusal as before.                                                                                                                                                                   |
| `20261011120101_refund_edge_rate_limit`                  | qa4/roster-shell | Any order: until it is in, `guest-email-start`'s refund fails (logged) and an unsent code keeps its mailbox and project counts, as before.                                                                                                                                                                                                             |

Functions changed: `delete-account`, `guest-email-start` and
`guest-email-confirm` (new), `imslp-download`, `imslp-work`, `imslp-sync`,
`imslp-search`, `stripe-webhook`, `stripe-checkout`, `stripe-portal`,
`student-login`, `student-claim`, `student-provision`, `resend-inbound`,
`analyze-annotations`, and `_shared/` (so redeploy every function that imports
it — the merge deploys all of them).

**QA round (20261009\*).** What each function change needs:

- `stripe-checkout` refuses a second subscription in the same mode
  (`409 already_subscribed`); plan changes then go through the Customer portal
  only. Check Switch plans in **both** modes' portal first (§1, _Checkout
  depends on it_; step 2) — the sandbox one has never been verified.
- `stripe-webhook` / `stripe-checkout` (`_shared/stripeEvents.ts`): a
  `cancel_at` inside the period now reads as cancelling. Rows already scheduled
  that way pick it up on their next subscription event.
- `delete-account` (`_shared/accountDeletion.ts`) now deletes share-link
  guests (no password, no Stripe call) instead of refusing them with
  `403 anonymous_session`. The new bundle's "Delete my guest profile" and the
  join page's dead-link cleanup need it; until it is deployed they get that
  403 and delete nothing.
- `imslp-search` (`_shared/search.ts`, `searchFacetData.ts`, `popularWorks.ts`)
  and `imslp-sync` (`_shared/categorySync.ts`): ranking and the Piano chip's
  keyboard categories — step 16.
- The bundle also emits a same-origin `/supabase-preconnect.js` (CSP
  `script-src 'self'`); it is in `dist/` and needs nothing else.

**QA round 3 — shell and auth (`qa3/shell-auth`, 20261010120200).**

- **Guest "add your email" is now verified** (two new functions,
  `guest-email-start` and `guest-email-confirm`, declared in `config.toml`
  with `verify_jwt = true`, plus migration
  `20261010120200_guest_email_verification`). The banner used to call
  `updateUser` with the address from the browser, and with
  `mailer_autoconfirm` on (both projects) GoTrue confirmed it on the spot with
  no mail sent: a guest could attach anybody's address, the real owner then
  got "an account with this email already exists", and a reset to that
  address would hand over the guest's account. Now `guest-email-start` mails
  a six-digit code (Resend, 15 minutes, HMAC'd at rest) and
  `guest-email-confirm` checks it — 5 tries — before attaching the email
  (confirmed) and a password with the admin API, which keeps the guest's user
  id. That admin call also deletes all the user's sessions, the guest's
  own included (GoTrue logs a user out everywhere when an admin sets the
  password), so the banner then signs in with the new email and password —
  a fresh, registered session for the same id — and says "Saved" only once
  that works; if it does not, it says the email is saved and links to sign
  in. An address that already has an account is answered "sign in instead",
  nothing more (asked again at confirm, for an address registered in the
  meantime). Limits (edge_rate_buckets): start 5/h per guest, 20/h per IP,
  per recipient mailbox 3/h and 10/day (an address's `+tag` counts as the
  same mailbox), and for the whole project 60/h and 300/day, all spent only
  when a code is actually mailed (reserved just before the send and refunded
  through `refund_edge_rate_limit`, migration `20261011120101`, when the code
  could not be stored or the mail failed or is not configured — so a Resend
  outage or a deploy without `RESEND_API_KEY` uses none of them up; the
  per-guest and per-IP attempt limits stay spent); confirm 10 per 15 min per
  guest, 30 per IP.
  The project ceiling exists because the other limits move with things an
  attacker rotates for free (IPs, anonymous sign-ins, addresses) while every
  code goes out on the Resend key and domain that carry password resets and
  sign-ups: **check it against the Resend plan's daily quota** (past it, start
  answers `503 email_unavailable` to everyone until the window moves on, and
  `guest-email-start:global…` is logged). An address is checked against the
  rule GoTrue itself applies at the attach (badoux/checkmail: ASCII local
  part, letter-digit-hyphen labels, plus a dot in the domain) before anything
  is mailed, so `Name <a@b.com>`, quoted or trailing-dot forms and non-ASCII
  addresses are refused up front instead of mailed a code that can never
  attach; confirm withdraws the code if GoTrue still refuses one
  (`validation_failed` → `422 invalid_email`). Flow and reasons:
  `supabase/functions/_shared/guestEmail.ts`.
- **The old path is closed on the server, not just in the app.** Removing the
  `updateUser({ email })` call from the banner does not stop a guest making
  it: GoTrue's `PUT /auth/v1/user` takes it from anyone with their own guest
  JWT and the public anon key, and with `mailer_autoconfirm` on it confirms
  an anonymous user's new address in the same request, mailing nobody
  (GoTrue `api/user.go`, "anonymous users can add an email with automatic
  confirmation"). The same migration adds `guard_guest_email`, a BEFORE
  UPDATE trigger on `auth.users`: a guest's row cannot leave anonymity, nor
  gain or change its email, unless `guest-email-confirm` checked a code for
  exactly that address in the last 10 minutes. GoTrue gets a 500 and rolls
  the whole update back. **Until this migration is applied, that endpoint is
  open on any project with "Confirm email" off** (both, today) — the app
  change alone does not close B4. Side effects: an anonymous user can no
  longer be upgraded any other way (dashboard edits of a guest's email
  included; ask the guest to use the banner), and nothing else is touched —
  registered accounts, soft deletes and the `student-*` functions never
  update a guest row.
    - **Order:** the migration **before** the functions (without it start
      answers `503 email_unavailable`), the functions **before** the bundle
      (the new banner gets a 404 from a missing function). Once the
      migration is in, an old bundle's banner still calls `updateUser` and
      now gets an error from the trigger — so ship the functions and the
      bundle right after it; do not hold either back.
    - **Secrets, on both projects** (they do not inherit, §5):
      `RESEND_API_KEY` (production has it for `resend-inbound`; **the `dev`
      branch needs it too**, or the banner says email is unavailable there).
      Optional: `GUEST_EMAIL_FROM` (default `Cleffy <noreply@cleffy.io>`, the
      sender auth mail already uses — it must be on a Resend-verified domain,
      §7), `GUEST_EMAIL_SECRET` (HMAC key for the codes; unset falls back to
      the service-role key, like `LOGIN_THROTTLE_SECRET`).
    - **Smoke:** join a score by link as a guest, "Add your email to keep
      it" with a throwaway address you can read: the code arrives from
      `noreply@cleffy.io`; a wrong code is refused; the right one says
      "Saved"; reload, and the banner is gone and a checkout from the
      pricing dialog reaches Stripe (`stripe-checkout` checks the session:
      on the old guest one it would answer `session_not_found`); the
      address signs in with the password
      on another browser and sees the score. Repeat with an address that has
      an account: "sign in instead", no mail sent. Then the closed door: as
      a fresh guest, call `supabase.auth.updateUser({ email: '<another
throwaway>' })` from the console — it must fail (500), and the guest
      must still be anonymous with no email. Finally the race: send a code
      to a throwaway address, register that address in another browser,
      then enter the code — "sign in instead", not "couldn't save" (GoTrue's
      admin update has no duplicate check of its own; confirm asks again).
    - Accounts already upgraded the old way keep working; they have an
      email and may have no password (the reset flow sets one).
- **Owner decision, recommended (not changed here): turn on "Confirm email"**
  on both projects (Authentication → Sign In / Providers → Email;
  `mailer_autoconfirm: false` via the Management API). It is not only sign-up
  hygiene. With it off, (1) sign-up has the same hole the guest banner had —
  anyone can register an address they do not own and block its owner — and
  (2) GoTrue confirms a guest's `PUT /auth/v1/user` email change instantly;
  only the `guard_guest_email` trigger above stands between that and B4. With
  it on, GoTrue mails a confirmation to the new address instead, so the
  direct endpoint needs the mailbox too (a second, independent lock; the
  trigger still refuses the confirmation link for a guest, since the app's
  only upgrade path is the code). The app already handles sign-up
  confirmation (`RegisterPage` shows "check your email", `/auth/callback`
  finishes it); what changes is that every new teacher must click a link
  before using the account, and sign-up then depends on the Resend domain
  staying verified (§7).
- Front-end only, nothing to deploy beyond the bundle: a tab left open across
  a deploy now reloads once when it asks for a chunk that no longer exists
  (`src/lib/staleChunk.ts`; it used to go blank), and the crash screen no
  longer needs the router; an expired or used reset link explains itself
  instead of landing silently on the sign-in page; browser zoom works
  everywhere except over the score viewer (WCAG 1.4.4); "Two months free"
  meets AA contrast.

**QA round 3 — roster, sync, realtime, perf, IMSLP (`qa3/*`, 20261010120300–302).**

- **Archiving or resetting a student ends their open sessions** (roster-data:
  `20261010120300`, `20261010120302`, `student-provision` with
  `_shared/studentSessions.ts`). `document_role()` — so every policy, storage
  rule and realtime topic check built on it — and the library RPCs refuse a
  roster student whose row is archived, or whose access token was issued
  (`iat`) before `managed_students.access_revoked_at`.
  `end_student_sessions()` (service role only) stamps that column, deletes
  the student's sessions and refresh tokens (so nothing can mint a newer
  token) and sends the membership hint; `student-provision` calls it on
  reset (a failure stops the reset) and on archive (a failure is logged, the
  archive stands). **Only the teacher's action revokes.** A first version
  refused any student token whose session row was gone, and GoTrue deletes
  every session of an account on a global sign-out (supabase-js's default,
  which the app uses) and on any admin password change: a student signing
  out on a school iPad would have had their phone's marks refused and rolled
  back. Now the student's own sign-out elsewhere leaves their other devices
  working until those tokens expire, as before this release
  (`tests/sql/student_access_revocation.sql` proves both). The migration
  owner must be able to delete from `auth.sessions` /
  `auth.refresh_tokens`, which hosted Supabase allows. Known limit: a
  realtime channel the student had already joined stays authorized until
  the socket's token expires (Realtime authorizes at join); the hint makes
  the app leave the score, so only a tampered client keeps receiving
  broadcasts. Nothing changes for accounts that are not roster students —
  including a guest whose sessions `guest-email-confirm` just ended
  (`tests/sql/qa3_cross_branch.sql`).
- **A student signed out by their teacher keeps their unsynced marks** (client).
  When the server says the sign-in was ended (an archive or a reset), the
  student app signs out locally and keeps the device's queued changes and
  mirror, every op stamped with the student's account, instead of the usual
  sign-out's clear: no other account on the device sends or draws them, and
  they upload when the same student signs in there again (after a reset with
  the new code; after an archive once restored). The sign-in page says how
  many were kept. The sync engine likewise holds, rather than rolls back, a
  change refused under an ended sign-in, and the open viewer signs out the
  same way instead of purging the score. Only a student whose account is gone
  altogether (deleted with their teacher) is cleared as before. This makes
  the roster's "annotations … all stay" true for marks still on the device.
- **The server checks mark payloads and colours** (`20261010120301`): CHECK
  constraints `annotations_payload_shape` and `annotations_color_hex` on every
  write path (plain writes and both batch RPCs). Ship it with the bundle (table
  above).
- **Offline changes belong to the account that queued them** (sync, client
  only). Production never recorded who queued an offline change or which
  account cached a score, so for changes still queued on a device when this
  ships, the first account to open that score online is treated as their
  author and uploads them under its name — right on a single-user device,
  possibly wrong on a shared one, and nothing on the device can tell. From
  this build on every change records its account, and a score's cache
  changing hands no longer passes old changes to the next account.
- **Realtime** (client only): channels the server closes are re-joined with
  backoff, the 15 s pull keeps running meanwhile, and the client slows live
  ink and presence on rate-limit notices — §10, which also recommends moving
  the org to **Pro before launch**.
- **First opens stream** (perf, client only): page 1 of a score not yet on the
  device renders while the PDF downloads from a signed Storage URL, and the
  finished file becomes the offline copy. It needs Storage to answer a signed
  URL with a readable `Content-Length` and Range with `206` — checked in step
  2; without them the open waits for the whole file as before, and the
  console says so. Pen-up no longer repaints every mark on the page. An export
  started while a first open is still streaming downloads the file itself
  (it is not in the cache yet) and now stores the viewer's role with it, and
  a stream that finishes after such an export fills in a missing role rather
  than skipping the row: before, closing the viewer then left an offline copy
  that opened view-only. (The export still downloads the file a second time
  meanwhile; waiting for the stream instead is a follow-up.)
- **IMSLP display** (imslp): search snippets decode doubly escaped entities,
  and `{{Flat}}` / `{{Sharp}}` / `{{Natural}}` render as ♭ ♯ ♮ in snippets and
  edition part names. The code is in `_shared/search.ts` and
  `_shared/imslpFileBlocks.ts`, so it reaches users only once `imslp-search`,
  `imslp-work` and `imslp-download` are redeployed (the merge deploys every
  function). Scores imported earlier keep the provenance text stored then.

**QA round 4 — roster and shell (`qa4/roster-shell`, 20261011120100–101).**

- **A student deleted with their teacher is told the truth** (client). The
  viewer used to keep such a student's queued changes and promise they
  "are saved when you sign in here again" — an account that can never sign in
  again. It now asks the server first (`fetchAccountDeleted`: the token is
  refused as a student's _and_ no roster row answers it; anything unanswered
  counts as "not deleted", which keeps the changes), as /assignments already
  did from its roster read. A deleted account's own queued changes are
  discarded and the sign-in page says so; another account's kept changes on
  the same device stay for that account. Exporting them is not offered: the
  scores they were drawn on were deleted with the account.
- **An archived student who signs in is told they were archived** (migration
  `20261011120100`, `student-login`, client). GoTrue refuses a banned
  (archived) account before it checks the password, so `student-login`
  checks it itself, with pgcrypto against the stored bcrypt hash
  (`archived_student_password_matches`, service role only), and answers
  `403 student_archived` only to the right password — anyone else still gets
  the one floored refusal, so usernames stay unconfirmable. An email-method
  student meets GoTrue's own `user_banned` (which GoTrue returns without a
  password check anyway) and gets the same message. The sign-in page keeps
  its "your teacher changed your access / N changes kept" notice up after a
  failed attempt. Needs hosted `postgres` to read `auth.users`
  (`guest_email_taken` already does) and pgcrypto in `extensions` (Supabase
  default).
- **The crash screen can recover from a bad cache** (client). A cached
  assignment list that does not parse is dropped instead of painted (it threw
  on every load before the fresh list could replace it), and the crash screen
  has "Clear cached data and reload", which empties the list snapshots
  (library, roster, assignments, entitlements, thumbnails, analyses) — never
  the outbox, annotation mirror, day snapshots or cached PDFs.
- **Contrast**: `--color-danger` is red-700 (was red-600: 3.79:1 behind the
  viewer's error, 4.37:1 on paper); danger buttons darken on hover.

**QA round 4 — sync (`qa4/sync`), client only.**

- **An edit made after Undo of an erase survives a collaborator's erase**
  (C1, was B5; QA lost it 9 times in 10). Reconcile now takes its verdict
  inside the transaction that rewrites the outbox, over the mark's ops as
  they are then, not as they were when its server read left (a read sent
  offline is out for ~7 s while postgrest-js retries it). It also waits for
  an edit that has begun but is not in the outbox yet (`hasUnsavedEdit` /
  `whenSaved` in `annotationStore.ts`), and a verdict to send nothing adopts
  the server row in the same transaction and tells other tabs at once.
- **The library says "Offline" at load** when the browser already knows it
  is (C6), instead of after ~7 s of retries, and reloads on reconnect.

**QA round 4 — first page (`qa4/perf`), client only.** A cold open of a
150-page, 16.5 MB scan under Fast 3G + 4× CPU shows page 1 in ~10 s (was
15.7 s; 12.3 s with 1.2 s to first byte), from the local benchmark
(`scripts/bench-first-page.mjs`): the file's tail is fetched as soon as its
length is known, Range requests are small and grow as pdf.js reads on, extra
bytes are kept, a refused Range request no longer stalls page 1, and the
pdf.js worker starts while the score is looked up. Range bytes never enter
the offline copy. Missed only where something caps parallel Range requests at
about six (HTTP/1.1, or a proxy): ~35 s. QA's ~50 s on dev.cleffy.io is
unexplained — re-measure there (step 2) before deciding anything about
rewriting PDFs at upload.

**QA round 4 — integration review (`qa4-integrate`), client only.**

- **A pull that crosses this device's own push no longer takes it back.**
  Found by a new randomized test (`src/sync/reconcileInterleaving.test.ts`,
  150 random runs of erase / Undo / Redo / edit over two notes across a
  dropped connection, against a collaborator's erase or edit). On reconnect
  the 'online' pull runs beside the drain resuming from offline. A server
  patch answers with no seq, so the store kept the pre-push seq, and a row
  the pull had read before the push landed won under seq LWW: an erase came
  back on this device, or an Undo vanished, until the push's echo or the next
  pull — and an edit made meanwhile went onto the tombstone and was lost.
  The engine now records when each mark's push landed (`landed`), and a row
  read before that is not applied unless it is that push's own echo (same
  delete instant, or same content); the server is asked again for it
  (`askAgain`, one GET, only when a read crossed a push of the same mark).
  Pulled rows held for a queued op are dated by when the pull left.
- **Edit, erase, Undo keeps the edit** (same test). Reconcile folded an edit
  and a later erase into one delete; an Undo queued before that delete was
  sent then met a delete + restore pair over the unedited server row, sent
  nothing, and the note came back without the edit. The edit now goes out
  ahead of the delete (one more patch in the same batch).
- **Library reconnect race**: an 'online' event between the offline notice's
  paint and the effect that listens for it was missed; both offline states
  now reload when they find the browser already back. (Found as a test that
  failed only under full-suite load.)
- **Still open, by design for now:** when one engine's reconcile adopts a
  collaborator's erase, another engine on the same score — a second tab, or
  this tab's viewer while a background drain that started before the score
  was reopened is still running — keeps drawing the mark until it hears (a
  BroadcastChannel hop and one IndexedDB read), and the reconcile does not
  wait for an edit that engine has begun but not yet queued. An edit there in
  that window can still land on the tombstone (qa4/sync's "Two tabs" note).
  A realtime row that predates a push but arrives after its ack is still
  applied; the push's echo, behind it on the same channel, corrects it. And
  a store op is built from the mark as it is when the action starts, so an
  erase begun within the few milliseconds of an edit's commit would carry
  the pre-edit content into its Undo — not reachable from the UI, where the
  eraser cannot reach a note whose editor is open.

`stripe-webhook` now applies `customer.subscription.created` / `.updated` from
the subscription as Stripe holds it **now** (`subscriptions.retrieve`), not from
the copy embedded in the event: Stripe does not deliver in order, and a retried
older event (every transient failure here is a 500 that Stripe retries) would
otherwise overwrite a newer state — a late `unpaid` after the customer paid
archived their scores, a late `active` after `unpaid` restored them unpaid.
`.deleted` still applies as `canceled` without a read. One Stripe API call per
subscription event; a failed read is a released claim and a 500, which Stripe
retries.

The smart-import refund ledger that fix/billing first proposed
(`smart_import_charges`, `refund_smart_import`) was dropped in integration and
never applied anywhere: `imslp-download` now creates the score itself and
refunds every failure before it answers, so there is no client rollback left
to refund (comment at the end of `20261007120300`).

### Before the merge

1. **Production is further behind than this release.** Its migration history
   ends at `20260830101624` (checked 2026-10-08): the merge also applies
   `20260830120000` … `20260910160001` (library bootstrap, thumbnails, the IMSLP
   works mirror and its two catalog data files, ~48 MB). Those two catalog
   files are not in `scripts/apply-migrations.sql`; only `db push` / the
   integration applies them. Expect the migration step to take minutes, and
   confirm the Supabase check on the merge commit is green before announcing.
   **Migration-history repairs, 2026-10-08.** Both projects carried history
   rows the repo has no file for, which made `db push` and the integration
   refuse. Only the history rows were removed; no schema changed.
    - Production: `20260918042925_tmp_ledger_cleanup`, a hand-run statement
      whose only effect was to delete other history rows. Newer than every
      pending `dev` migration, it made all ten "out of order".
    - `dev` branch: the five `20260921141103` … `20260921141127`
      `playalong_corpus*` rows, applied by hand from
      `mh/playalong-on-dev-ab47`, which made Supabase Preview fail with
      "Remote migration versions not found in local migrations directory".

    The `playalong_corpus*` tables, the `pd_pdf_store` table and the `pd-pdfs`
    bucket remain on both projects without history rows; no fix here touches
    them, and that branch's migrations guard their creates so they re-apply
    over the existing objects when it merges.

    **Two recovery-path gaps to settle before trusting any rebuilt
    environment**, both measured on 2026-10-12 and written up under _Recovery
    and disaster recovery_: production's history row for `20260828180000` has
    `statements = NULL`, so replaying production's history builds a database
    that **fails** on migration 15 — which is why branch-based QA has been
    standing in for production only after manual remediation (R1, and read its
    landmine note before repairing it); and the 10,618 rows in the corpus
    tables above are recreatable by no migration on `main` until PR #52 merges
    (R2). Neither blocks this push.

2. **Verify the SQL proofs in CI before testing the dev app.** The
   `db-proofs` job runs each proof on the runner's local Supabase stack.
   See the [SQL proof guide](tests/sql/README.md) for the runner and result formats.
   On 2026-10-08 the column integrity, cross-branch integration, and sharing
   proofs reported 113/113, 37/37, and 89/94. The five failed realtime checks
   (80–82, 85, and 87) needed that day's `realtime.messages` partition.
   The four QA round 3 proofs cover the 20261010 migrations. They are
   `tests/sql/guest_email_verification.sql`,
   `tests/sql/student_access_revocation.sql`,
   `tests/sql/annotation_payload_shape.sql` and
   `tests/sql/qa3_cross_branch.sql`. On 2026-10-10 every file passed on a
   local Postgres 16 with all 55 migrations replayed (catalogs included) and
   GoTrue's `supabase_auth_admin` role present: 53/53, 44/44, 57/57 and 12/12,
   and the earlier files 113/113, 37/37, 35/35, 26/26 and 94/94.
   QA round 4 added `tests/sql/archived_student_password.sql` and
   `tests/sql/edge_rate_limit_refund.sql` for the 20261011 migrations.
   On 2026-10-11 the integrated set (`qa4-integrate`, 57 migrations replayed with catalogs, local
   Postgres 16) passed every file: 13/13 and 10/10 for the new two, and
   57/57, 35/35, 113/113, 37/37, 53/53, 12/12, 26/26, 44/44 and 94/94 for
   the rest. Then, on dev, archive a code student and sign in as them with
   the right password: the page must say the account is archived
   (`403 student_archived`); a wrong password must get the ordinary refusal.
   And re-measure qa4/perf's first page against real Storage: a large score
   not yet on the device, DevTools Fast 3G, no proxy — page 1 well inside
   20 s.
   Then the out-of-order webhook check, in the Stripe sandbox against the dev
   endpoint (Workbench → Events): make any two `customer.subscription.updated`
   events on a test subscription (e.g. turn cancel-at-period-end on, then
   off), then **Resend** the older one. The `subscriptions` row must keep the
   newer state (there: `cancel_at_period_end = false`), and the function log
   must show the resent event applied, not refused and not a 500.
   While in the sandbox dashboard, check its Customer portal has Switch plans
   on with the six plan prices and without Founding (§1, _Checkout depends on
   it_) — subscribers can change plan nowhere else once `stripe-checkout`
   refuses them a second subscription.
   Then score streaming against real Storage (qa3/perf: a first open shows
   page 1 while the PDF downloads, `progressiveDownload.ts`). It needs three
   things of a signed `scores` URL, and silently falls back to the old
   whole-file wait without them. On dev.cleffy.io, in a private window (so no
   score is cached), open one of your scores with DevTools open and copy the
   `…/storage/v1/object/sign/scores/…` URL from the Network tab; in the
   console, with `u` set to it,
   `const r = await fetch(u); [r.headers.get('content-length'), r.headers.get('content-encoding')]`
   must give the file size and `null`, and
   `(await fetch(u, { headers: { Range: 'bytes=0-99' } })).status` must be
   `206`. (The CORS side was checked on 2026-10-10: a preflight for
   `Range` to dev Storage answers `access-control-allow-headers: range`.) Then
   open a large score not yet on the device with Fast 3G throttling: page 1
   appears before the Network tab's full GET finishes.
3. **Auth password policy on both projects** — 8+ characters, letters and
   digits, via the Management API (§8). `config.toml` only covers the local
   stack. Existing passwords keep working.
4. **Edge secrets.**
    - `STRIPE_SECRET_KEY_LIVE` must be set on production (it is, since
      2026-08-28): `delete-account` refuses with `503 billing_unavailable` and
      deletes nothing for any live customer it cannot reach (§2), and
      `stripe-webhook` reads every subscription event back from Stripe, so
      without the key each one is a 500 until it is set (Stripe keeps retrying
      for three days; nothing is lost if it is set within that window). The
      dev branch needs its sandbox key the same way (`STRIPE_SECRET_KEY_TEST`,
      or the older `STRIPE_SECRET_KEY`; set 2026-08-29).
    - `LOGIN_THROTTLE_SECRET` (recommended, optional): HMAC key for the
      student-login limiter (§9); unset falls back to the service-role key.
    - `RESEND_API_KEY` on the **`dev` branch** too (production has it for
      `resend-inbound`): `guest-email-start` mails the guest's code with it,
      and without it the banner says email is unavailable. Optional
      `GUEST_EMAIL_FROM` and `GUEST_EMAIL_SECRET` (QA round 3, shell and auth).
    - Optional: `SENTRY_DSN` (+ `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE`) for edge
      error reports (§2, _Error monitoring_).
    - Optional tuning: `IMSLP_DOWNLOAD_GLOBAL_MAX` / `IMSLP_DOWNLOAD_GLOBAL_SPACING_MS`
      (deployment-wide IMSLP pacing, defaults 2 per 1000 ms — SETUP_SUPABASE.md).
5. **Vercel env (build time).** Leave `VITE_FEATURE_PLAYALONG`,
   `VITE_FEATURE_FINGERING`, `VITE_FEATURE_PRINT_HANDWRITING` and
   `VITE_FEATURE_SMART_IMPORT` unset (or `0`): play-along, fingering and smart
   import are not part of this release and the pricing copy no longer sells
   them. Optional `VITE_SENTRY_DSN` / `VITE_SENTRY_RELEASE` (§4).
   The `vercel.json` security headers (CSP, HSTS, frame, referrer, permissions)
   ship with the bundle; the CSP already allows both Supabase projects and
   `*.ingest.sentry.io`, `*.ingest.us.sentry.io`, `*.ingest.de.sentry.io`.
6. **Legal.** `/privacy` and `/terms` go live with this merge. Settle every open
   item in `docs/LEGAL_REVIEW.md` (operator entity, hosting region, refunds,
   governing law, processors including Sentry) with counsel first. Two
   statements changed on 2026-10-08 to match the integrated code, flagged for
   counsel in §7 and §15: the Terms now say scores past a smaller plan's limits
   stay read-only "until you upgrade again" (there is no owner unarchive), and
   the Privacy Policy now says sign-out uploads pending changes, warns about
   any it could not upload, then removes the account's markings from the
   device (it used to say unsynced markings were kept).
7. **CI is green**, including the new `npm audit --omit=dev --audit-level=high`
   step (pdf.js 6.4.299 fixes GHSA-hq66-cqwq-w95j).

### The merge

8. Merge `dev` → `main` outside lesson hours. The integration applies the
   migrations, then deploys the functions; Vercel builds the bundle in parallel.
   For the minutes in between:
    - a new bundle against the old `imslp-download` gets 403 on IMSLP imports
      (it no longer creates the row first) — the function must win this race,
      so if the function deploy fails, redeploy it before anything else;
    - old bundles against the new `imslp-download` are still served (they
      create the row themselves), but show a busy queue as an error;
    - an old bundle's guest banner calls `updateUser({ email })`, which
      `guard_guest_email` now refuses, and a new bundle's banner gets a 404
      until `guest-email-start` is deployed — so do not hold the functions or
      the bundle back once `20261010120200` is in.

    **Deactivate `imslp-sync` the moment migration 3 (`20260902120000`)
    commits**, and re-enable it only after migration 10 (`20260910160001`):
    that migration schedules the job 27 migrations early, and on the rehearsal
    it fired 9 times mid-push, including inside migration 9's 102-second
    exclusive lock on `imslp_works`. Statements and the reason are under
    _Recovery and disaster recovery_, R4 — which also says to leave
    `omr-sweep` running.

9. **Realtime topic split** (`20261007120101`). Committed annotation rows, PDF
   replacement and play-along status move from `doc:{id}` to the receive-only
   `doc-db:{id}`; presence, live ink and the sharing `membership` event stay on
   `doc:{id}`. _Bundle first_: the new client cannot join `doc-db:{id}` yet;
   after 4 s it pulls every 15 s (and 1.5 s after a peer's stroke) and once more
   when the join succeeds — late, never lost. _Migration first_: tabs on the old
   bundle stop receiving committed rows live; a peer's live preview fades after
   10 s and the mark appears on the next pull (reconnect, `online`, reload).
   Expect open tabs to need one reload.
10. **Clients upgrade their local database** on first load (Dexie v8 removes
    duplicate lesson snapshots, v9 makes one per score-day unique) — nothing to
    do, but a device that cannot open IndexedDB keeps working without it.

### After the merge

11. Supabase check on the merge commit green; `list_migrations` on production
    ends at `20261011120101`; security advisor: no new
    `function_search_path_mutable` / `anon_security_definer_function_executable`
    except `peek_share_link`, which is anon-callable on purpose (the join page
    checks a link before anyone signs in) and answers only `{valid, role}`.
    (In the local replay every public definer function pins `search_path`,
    and `peek_share_link` is the only one anon may execute.)
12. Run the CSP smoke against the production build
    (`npm run build && node scripts/csp-smoke.mjs`; with a Sentry DSN build also
    `CSP_SMOKE_SENTRY=1`; with a Turnstile build — `VITE_TURNSTILE_SITE_KEY` set,
    or Cloudflare's test key `1x00000000000000000000AA` — also
    `CSP_SMOKE_TURNSTILE=1`) — zero violations, legal pages, Account page, Source
    dialog, both exports and the Turnstile challenge included. Then open cleffy.io with the console open:
    no CSP or header errors.
13. Smoke on production with throwaway accounts: share a score, change a
    member's role and watch the other tab follow live, revoke a link with
    removal, leave a score; draw offline and come back online; export a PDF on
    a free account twice (the second is refused and nothing is saved or
    shared; the PDF is built before the claim, so a failed build spends
    nothing); import from IMSLP and open its Source dialog; delete a score and
    check the library and Storage; delete a throwaway account from the Account
    page (needs the live key) and confirm it is gone from Auth, Storage and
    Stripe. QA round: open a revoked share link (the join page says so before
    asking a name, and no guest appears in Auth); join as a guest and use
    "Delete my guest profile" (gone from Auth and from the owner's member
    list); cancel a plan in the portal and see "Ends <date>" with Resume on the
    Account page. As an editor, draw offline, have the owner make you a viewer,
    reconnect on the library: the marks stay until you open the score, which
    then undoes them and says why. On a free account, dismiss the share sheet
    of "Save page 1 as PDF", then "Export whole score as PDF": it goes through,
    not refused.
    QA round 3 (the guest-email smoke is in its own section above):
    - Roster: open an assigned score as a student, then archive the student
      from the teacher's roster — without a reload the open score signs the
      student out and the sign-in page says why; the assignment list does the
      same (at once on focus, else within a minute). Restore, sign in again
      on two devices, reset the code: both lose access the same way. Then
      the other direction: sign in on two devices, draw a mark offline on
      device B, sign out on device A, reconnect B — the mark uploads and B
      keeps working (until its token expires). And a reset with a mark
      queued offline on B: B's sign-in page says one change is kept; after
      claiming the new code and signing in on B, the mark is on the score.
    - Two tabs of one account on one score: recolour a mark offline in tab
      1, have a collaborator recolour it meanwhile, reconnect tab 1. Tab 2
      goes straight to tab 1's colour and never shows the collaborator's.
    - Shared browser: account A draws offline and its session ends without a
      sign-out; account C signs in and exports that score as PDF and as a
      page photo — neither contains A's unsynced marks.
    - Import marks from the same annotated PDF twice: the second review says
      the marks are already imported. Paste more than 10,000 characters into
      a text note: the editor stops at the limit.
    - IMSLP: search results show no `&quot;` / `&amp;` and part names show ♭
      where IMSLP has `{{Flat}}`; on a 390×667 phone the edition picker's Add
      button and its disclaimer are on screen without scrolling.
      QA round 4:
    - C1, five times over: A has a synced text note; A goes offline, erases
      it, presses Undo, edits its text; B erases it (reaches the server); A
      reconnects. Every time, both A and B show the note with A's text, and
      A's dot reads Synced. Control: the same without A's edit — B's erase
      stands on both.
    - Open the library offline (cached): "Offline — showing scores cached on
      this device" at once; reconnect: the notice goes without a reload.
    - Students: delete a teacher whose student has the score open with a
      mark queued offline — the sign-in page says the account was deleted and
      the change discarded, not that it will be saved. An archived student
      signing in with the right password is told they were archived.
14. **Leftover Storage of accounts deleted any other way.** `delete-account`
    empties both buckets for every `document_storage_cleanup` tombstone the
    account owns before it deletes the auth user. An account removed from the
    dashboard skips that and leaves tombstones whose owner no longer exists;
    list them with
    `select c.* from public.document_storage_cleanup c left join auth.users u on u.id = c.owner_id where u.id is null`
    and remove `{document_id}/` from the `scores` and `thumbnails` buckets
    (Storage API, service key), then the rows.
15. If monitoring is on: trigger a test error on dev.cleffy.io and confirm it
    arrives in Sentry scrubbed (no emails, tokens or annotation content).
16. **IMSLP Piano chip now covers keyboard works** (qa/polish). Five new
    taxonomy categories — `For keyboard`, `For keyboard (arr)`,
    `For harpsichord`, `For harpsichord (arr)`, `For clavichord` — have no
    `imslp_category_sync` row on either project, so the `imslp-sync` cron
    (every 2 min) walks them next, one per tick, about 10 minutes in all; no
    migration. Until then typed search checks them live, but browsing by
    chip with no query is affected: Piano alone (or with chips whose
    categories aren't walked yet either) shows "IMSLP index is still being
    built for Piano", and Piano with another walked chip (e.g. Baroque) lists
    only the `For piano` side, missing keyboard- and harpsichord-only works.
    Check:
    `select category, state, pages_done from imslp_category_sync where category ~ 'keyboard|harpsichord|clavichord'`
    shows five `ok` rows. Then search "BWV 846" on cleffy.io: "Prelude and
    Fugue in C major, BWV 846" first.

---

## 0. The live flip — cleffy.io on the real Stripe account

cleffy.io transacts against Stripe account **Cleffy** (`acct_1U35FW4eZ6RX0W0g`,
live). dev.cleffy.io and localhost stay on **Cleffy sandbox**
(`acct_1U35Fc9EqxUjgZtn`).

Which account a checkout reaches is decided by `STRIPE_SECRET_KEY` — an Edge
Function secret. The two deploys have separate Supabase projects (§5), so in
principle that is one live key on production, one test key on the `dev` branch,
and nothing else to say.

It is not enough on its own, because "which project a deploy talks to" is itself
just configuration, and §5 records what happened the last time that was the only
safeguard: dev.cleffy.io was believed to be on the branch project and was in fact
on production for its entire existence. A live key alone would have meant real
cards behind dev's buttons for exactly as long as nobody checked.

So the account is chosen per request, from the **Origin** header
(`supabase/functions/_shared/stripeMode.ts`), and `STRIPE_MODES` lets each
backend refuse the origins that are not its own:

| Origin                                       | Account                        |
| -------------------------------------------- | ------------------------------ |
| `https://cleffy.io`, `https://www.cleffy.io` | live                           |
| `https://dev.cleffy.io`                      | sandbox                        |
| any plain-`http://` origin                   | sandbox                        |
| anything else                                | refused — `400 unknown_origin` |

Development is matched by scheme rather than hostname because `dev:local` binds
every interface for iPad testing, so its origin is as often a LAN address as
localhost. Both storefronts are https and Vercel serves them no other way, so
nothing reachable over http can be the live shop.

Nothing in a request body influences that choice, so no crafted payload moves a
caller between accounts, and an origin we do not publish from is refused rather
than guessed. `STRIPE_LIVE_ORIGINS` / `STRIPE_TEST_ORIGINS` (comma-separated)
extend the lists without a deploy.

`STRIPE_MODES` then narrows it per backend: production serves `live` only, so a
sandbox caller reaching it — dev, a preview, a laptop with the wrong `.env` —
gets `400 unknown_origin` rather than a test-mode row in the production
database. The `dev` branch serves `test` only, the mirror of it. Unset means
both, which is what a single-project setup wants.

The webhook has no Origin to sort by — both accounts POST to one URL per project
— so it verifies the signature against each account's secret in turn, and
whichever secret verifies _is_ the account. Mode is a result of authentication
there, never an input to it.

### Done — production is on the live account (2026-08-28)

| Step                                                            | State                                                                  |
| --------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY_LIVE` on `jibgwgosihadbjgxdsfe`              | ✅ set; Stripe accepts it and it returns the live catalogue            |
| `20260828180000_billing_stripe_mode.sql` applied                | ✅ `mode` on both tables, `billing_customers` PK now `(user_id, mode)` |
| `entitling_billing_modes()` narrowed on production              | ✅ returns `{live}`                                                    |
| `stripe-checkout` / `stripe-portal` / `stripe-webhook` deployed | ✅ ACTIVE at v7, `verify_jwt` preserved (webhook `false`)              |

Verified after deploying: the deployed bundles carry `modeForRequest`,
`servedModes`, `resolvePrice`, both price catalogues and the dual webhook
secrets; `stripe-checkout` answers `401` without a JWT; the webhook answers
`400 {"code":"missing_header"}` to an unsigned POST, which is the signal that it
booted and read a secret.

**Not exercised: a signed-in checkout against the live account.** That needs a
real user, and creating one on production was out of scope for the flip. Do it
once from cleffy.io after §0's remaining work — buy Personal, confirm the
Checkout page carries no test-mode banner, and confirm the webhook writes a
`subscriptions` row with `mode = 'live'`.

### What is left

**1. Merge `dev` → `main`** for the frontend — but see the blocker below first.
Until it merges, cleffy.io still ships the old bundle naming sandbox price ids;
checkout re-prices those into live mode, so it sells correctly either way.

**2. ~~Give the `dev` branch project its sandbox secrets.~~ Done 2026-08-29.**
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `APP_URL=https://dev.cleffy.io`
are set on `qdbnlrgylelelvwbkvnm`, alongside the `STRIPE_MODES=test` that was
already there. Verified: the branch webhook answers `400 missing_header` to an
unsigned POST rather than `500 Server misconfigured`, and `stripe-checkout`
answers `401` without a JWT.

`STRIPE_MODES=test` is the mirror of production's: the branch refuses a
cleffy.io caller, so the two backends cannot serve each other's storefront even
if a build or a DNS entry is wrong.

**Loose end — two sandbox webhook endpoints now point at the branch.** The
original (`we_1U8njJ9EqxUjgZtnfBK3y0XH`) only reveals its signing secret at
creation, so a replacement (`we_1U9fnx9EqxUjgZtnXnAvtJH3`) was created to obtain
one. Only the replacement's secret is configured, so the original's deliveries
fail signature verification and Stripe will eventually disable it and email about
it. **Delete `we_1U8njJ9EqxUjgZtnfBK3y0XH`** in the sandbox dashboard. Nothing is
double-processed meanwhile: both deliveries carry the same event id and
`stripe_events` drops the replay.

**3. Create the live Customer portal configuration.** Live dashboard → Settings →
Billing → **Customer portal** → Save. `stripe-portal` 500s for every live caller
until a default configuration exists, exactly as it did in the sandbox (§1).
There is still no API for it.

**4. Rotate `sk_live_…`** if it has been pasted anywhere it should not persist.

### ~~Blocker for merging `dev` → `main`~~ — cleared 2026-08-29

Two migrations `dev` carried were missing from production. Both are now applied,
and `supabase/migrations/` and production's history match exactly — no version in
the repo is missing from `schema_migrations`.

**A trap worth knowing.** These went in through the Supabase MCP's
`apply_migration`, which records the migration under a **fresh timestamp of its
own** rather than the repo filename's version. Left alone that reads as two
unapplied migrations, and the next `db push` would try to re-run them and fail on
a duplicate column. The history rows were renamed to `20260827150000` and
`20260828120000` afterwards to match the repo. Check `schema_migrations` after
any `apply_migration`, not just that the DDL succeeded.

What each one did:

| Migration                                  | What breaks without it                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `20260827150000_student_credentials.sql`   | Student sign-in. `mark_student_claimed()` and the `managed_students` credential columns do not exist on production — verified, not assumed. |
| `20260828120000_free_tier_no_students.sql` | Free-tier roster gating. Production's `tier_limits('free')` still reports `students: 3` while the merged client hides the roster.           |

Neither touched the Stripe flip; they were the rest of the release.

### Webhook endpoints — already retargeted

| Endpoint                      | Account | Posts to                            |
| ----------------------------- | ------- | ----------------------------------- |
| `we_1U9V8T4eZ6RX0W0glk3BZIOi` | live    | `jibgwgosihadbjgxdsfe` (production) |
| `we_1U9fnx9EqxUjgZtnXnAvtJH3` | sandbox | `qdbnlrgylelelvwbkvnm` (dev branch) |

The sandbox endpoint posted to production until 2026-08-28, from when dev shared
that backend — so a purchase on dev.cleffy.io wrote its subscription row into
production. It now posts to the branch.

The sandbox row is a **replacement**. Stripe reveals a signing secret only at
creation and the original (`we_1U8njJ9EqxUjgZtnfBK3y0XH`) predated this work, so
a new endpoint was created to obtain one. The original is now **disabled** and
labelled `SUPERSEDED` — disabled rather than deleted because no DELETE is exposed
through the connector; remove it from the sandbox dashboard whenever convenient.
While it was enabled nothing was double-processed: both deliveries carried the
same event id and `stripe_events` dropped the replay.

One consequence to expect: the branch is paused most of the time and Stripe gives
up after retrying a dead endpoint, so sandbox events raised while it is paused
are dropped. That is the cost of a paused dev backend, and it is the right side
of the trade — a lost test event beats a real one in the wrong database.

### Verifying

```bash
# Live mode: cleffy.io must reach the live account.
curl -sS -X POST https://jibgwgosihadbjgxdsfe.supabase.co/functions/v1/stripe-checkout \
  -H 'Origin: https://cleffy.io' -H "Authorization: Bearer $JWT" \
  -H 'Content-Type: application/json' -d '{"priceId":"price_1U9V7M4eZ6RX0W0glzzjnokr"}'
# -> a checkout.stripe.com URL, live mode, no test-mode banner

# An origin we do not publish from buys nothing at all.
curl -sS -X POST … -H 'Origin: https://example.com' …
# -> 400 {"error":"Unrecognised origin","code":"unknown_origin"}
```

Note that a `curl` with no `Origin` header gets `400 unknown_origin`.

The Personal subscription bought in the sandbox on 2026-08-28
(`sub_1U9SxH9EqxUjgZtnJvCo0viW`, in production's database) keeps entitling until
step 3, then stops. Re-buy it on the live account and cancel the sandbox one so
it does not keep renewing in test mode.

---

## 1. Stripe Customer portal — configured in both modes

`stripe-portal` returns 500 for every caller until a **default portal
configuration** exists for that mode. Both modes now have one; live is
`bpc_1U9juu4eZ6RX0W0gPrUkrH6S` (default, active), verified by creating a real
live portal session against a throwaway customer and then deleting it.

Intended shape, live and sandbox alike:

| Feature                              | Setting                                                              |
| ------------------------------------ | -------------------------------------------------------------------- |
| Cancel subscription                  | on                                                                   |
| Update payment method                | on                                                                   |
| Invoice history                      | on                                                                   |
| Switch plans (`subscription_update`) | on, `default_allowed_updates: ['price']`                             |
| Proration                            | `always_invoice` — charge the difference at the moment of the switch |
| Switchable products                  | Personal, Teacher, Academy — monthly and annual each                 |
| **Excluded**                         | **the $99 Founding Teacher annual price**                            |

`always_invoice` is what makes an upgrade bill correctly mid-cycle: Stripe
credits the unused remainder of the old plan and charges the new one only from
the switch forward, then invoices the net difference immediately. Nobody pays the
upgraded rate for days already elapsed. Its cost is that a failing card surfaces
as a failed invoice during the upgrade rather than quietly on the next cycle.

Two things the UI does not warn about:

- **Founding Teacher is a second annual price on the Teacher product**, so it sits
  next to the $190 one in the product picker. Listing it would let anyone switch
  _into_ a grandfathered launch price and keep it indefinitely.
- **The portal has no direction control.** Listing the products enables downgrades
  as well as upgrades; under `always_invoice` a downgrade yields a credit balance
  against future invoices, not a refund.

### Checkout depends on it — verify both modes before deploying

`stripe-checkout` answers **409 `already_subscribed`** to anyone who already
holds a running subscription in that mode (active or trialing inside its
period — cancelling included — or past_due), and the pricing dialog sends
subscribers to the portal instead of Checkout. Checkout always creates a new
subscription, so before this guard a Personal subscriber who chose Teacher
there was billed for both. The cost is that the **portal is now the only way a
subscriber changes plan**: in a mode whose portal has Switch plans off, its
subscribers cannot change plan at all.

Live was verified with switching on (2026-08-29, above). **The sandbox
configuration never was.** dev.cleffy.io sells from the sandbox. Before
deploying `stripe-checkout` with the guard, open **Settings → Billing →
Customer portal** in **each** mode and confirm the table above: Switch plans
on, the six Personal / Teacher / Academy prices listed, the Founding price
**not** listed. Then, on dev.cleffy.io with a test subscription, Account →
Manage subscription must offer the other plans.

### This is dashboard-only — the API cannot do it

There is no create endpoint exposed here, and **`features[subscription_update][products]`
is silently ignored on write and absent on read**, at every API version this
account accepts (2020-08-27 through 2025-03-31.basil were all tried). A write can
therefore turn `subscription_update` _on_ while leaving the product list null —
switching enabled with an unverifiable scope, which is worse than off. Do it in
**Settings → Billing → Customer portal**, in each mode, and treat the dashboard as
the only source of truth for which prices are switchable.

## 2. Edge Function secrets

Production's Stripe values are the live pair, `STRIPE_MODES=live`, and
`APP_URL`. None of them can be committed. Do not set the sandbox pair here.

```bash
npx supabase secrets set \
  --project-ref jibgwgosihadbjgxdsfe \
  STRIPE_SECRET_KEY_LIVE='sk_live_…' \
  STRIPE_WEBHOOK_SECRET_LIVE='whsec_…' \
  STRIPE_MODES='live' \
  APP_URL='https://cleffy.io'
```

With `STRIPE_MODES=live`, nothing on production reads the sandbox pair. Unset
the sandbox pair and the legacy aliases so a wrong `STRIPE_MODES` fails closed
instead of serving the sandbox from production. Leave the AI and OMR names
unset too: `analyze-annotations` and `analyze-notes` answer `503`
`ai_unavailable` only when `ANTHROPIC_API_KEY` is absent, and a key left in
place keeps recognition callable. Unset only names that `secrets list` shows,
and add any `STRIPE_PRICE_*` it shows.

```bash
supabase secrets unset --project-ref jibgwgosihadbjgxdsfe \
  STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_SECRET_KEY_TEST STRIPE_WEBHOOK_SECRET_TEST \
  ANTHROPIC_API_KEY ANALYZE_NOTES_MODEL \
  OMR_SERVICE_URL OMR_SERVICE_SECRET OMR_QUEUE_MODE
```

`supabase secrets list --project-ref jibgwgosihadbjgxdsfe` shows names and
SHA-256 digests, never values. Confirm no price override is set. A failed
list is not an empty list: the check exits non-zero and does not print
`no price overrides`.

```bash
list=$(supabase secrets list --project-ref jibgwgosihadbjgxdsfe) || exit $?
printf '%s\n' "$list" | grep -E 'STRIPE_PRICE_' || echo "no price overrides"
```

Typecheck the functions with
`deno check --config supabase/functions/deno.json supabase/functions/*/index.ts`.
Deno reads that config from the working directory, not from the entry file.

Each mode reads its own pair, most specific name first:

| Mode | Secret key                                         | Webhook secret                                             | Stripe account                           |
| ---- | -------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------- |
| live | `STRIPE_SECRET_KEY_LIVE`                           | `STRIPE_WEBHOOK_SECRET_LIVE`                               | Cleffy (`acct_1U35FW4eZ6RX0W0g`)         |
| test | `STRIPE_SECRET_KEY_TEST`, else `STRIPE_SECRET_KEY` | `STRIPE_WEBHOOK_SECRET_TEST`, else `STRIPE_WEBHOOK_SECRET` | Cleffy sandbox (`acct_1U35Fc9EqxUjgZtn`) |

- Set them **per project**. The table above is production's; the `dev` branch
  project (`qdbnlrgylelelvwbkvnm`) needs only the sandbox pair, since no
  cleffy.io origin ever reaches it.
- The pre-split names fall through to test mode on purpose: they held the sandbox
  key before there were two accounts. On production they stay unset. The `dev`
  branch sets that sandbox pair for itself. Production does not keep
  `STRIPE_SECRET_KEY` for local development. A localhost origin is test mode,
  and production's `STRIPE_MODES=live` does not serve it.
- A key is rejected if its own mode infix (`sk_live_` / `sk_test_`, `rk_` too)
  contradicts the variable holding it. That one paste is what charges a real card
  from a test button, so it fails closed instead. A key shape Stripe has not
  shipped yet is passed through — this is a swap check, not an allowlist.
- Webhook secrets: `we_1U8njJ9EqxUjgZtnfBK3y0XH` is the sandbox endpoint,
  `we_1U9V8T4eZ6RX0W0glk3BZIOi` the live one, and both currently post to
  production. A receiver tries each secret it has and the one that verifies names
  the account — see §0 on whether the sandbox endpoint should move to the branch.
- `APP_URL` — where Checkout and the Portal return to when a caller sent no
  `Origin` at all. A recognised `Origin` now wins over it, so a dev.cleffy.io
  tester is returned to dev.cleffy.io instead of being handed to production.

To confirm the secrets landed, POST an unsigned body to the webhook:

```bash
curl -i -X POST https://jibgwgosihadbjgxdsfe.supabase.co/functions/v1/stripe-webhook \
  -H 'Content-Type: application/json' -d '{"id":"evt_probe","type":"ping","data":{"object":{}}}'
```

`500 {"error":"Server misconfigured"}` means no webhook secret is set for a
served mode. On production, with `STRIPE_MODES=live`, that secret is
`STRIPE_WEBHOOK_SECRET_LIVE`. Once it is set, the same call returns
`400 {"error":"Invalid signature","code":"missing_header"}`, which is the
success signal: the function booted, read the secret, and rejected an unsigned
request exactly as it should.

**No `STRIPE_PRICE_*` variable is needed.** Both catalogues are committed in
`supabase/functions/_shared/stripeMode.ts` as `PUBLISHED_PRICES`, because a price
id is configuration rather than a secret — the same fourteen values already ship
in `.env.production` and therefore in every browser bundle.
`tests/billing/priceCatalogInSync.test.ts` fails the build if the copies ever
disagree, or if an id ever appears in both catalogues at once.

Overrides are per mode — `STRIPE_PRICE_*` for test, `STRIPE_PRICE_LIVE_*` for
live — and **all-or-nothing within a mode**: one override replaces that whole
catalogue. That is deliberate. A per-key merge would let a half-finished
catalogue change serve two vintages of price from one account, which looks fine
until someone is billed the wrong amount.

### Account deletion — `delete-account`

Self-serve deletion (Account page → Delete account) is a new function,
declared in `supabase/config.toml` with `verify_jwt = true`, so the Supabase
GitHub integration deploys it on the `dev` → `main` merge like every other
function (§5) — no manual `functions deploy`, no second `db push`. The same
merge must carry migration `20261007120600_account_deletion.sql` and the updated
`stripe-webhook`; they ship together on that merge. Without the migration,
deleting someone who drew on another person's score would cascade-delete those
marks from the owner's copy; without the webhook change, a Checkout completed in
another tab during a deletion could keep billing an account that is gone.

It needs no new Edge secret. It depends on the Stripe ones above, and on the Vault pepper below:

- **`STRIPE_SECRET_KEY_LIVE` must be set wherever a live `billing_customers`
  row can exist.** Deletion cancels every subscription before it deletes
  anything, and refuses with `503 billing_unavailable` — deleting nothing — for
  any user with a live customer when it cannot reach the live account. That is
  the intended fail-closed behaviour, but it means a missing live key blocks
  every paying customer from deleting their account.
- A missing **test** key is skipped with a log line: sandbox subscriptions never
  charge a card, so they are no reason to keep someone's data.
- It also uses `SUPABASE_URL`, `SUPABASE_ANON_KEY` (to re-check the password)
  and `SUPABASE_SERVICE_ROLE_KEY`, which every project has already.

**Copyright-strike pepper.** `20261022130100_content_strikes_survive_deletion`
keys strikes when an account is deleted, and counts keyed strikes, with the
Vault secret `content_strike_pepper`. The function raises when the pepper is
missing. This pepper is required on its own, whether or not `retention-district`
is scheduled. Scheduling district retention does not create it. Generate a new
value inside the database for this project. Never copy it from local, CI, or
another project. Never change or delete it while keyed strikes exist
(`select count(*) from public.content_strikes where subject_key is not null`
is not 0). The name query returns one row of length 64, and `pepper_ok` is true:

```sql
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'content_strike_pepper',
                           'Keys copyright strikes after account deletion');
select name, length(decrypted_secret) as length from vault.decrypted_secrets
where name = 'content_strike_pepper';
select public.content_strike_pepper(1::smallint) is not null as pepper_ok;
```

What it deletes and in which order is documented at the top of
`supabase/functions/_shared/accountDeletion.ts` — including the
`document_storage_cleanup` tombstones (`20261007120401`): before the auth user
goes, it empties both buckets' `{document_id}/` folders for every tombstone the
account owns (its own score deletes, and library deletes whose Storage purge
never finished) and drops the rows, failing the request if it cannot.

### Error monitoring — optional

All of it is off until a DSN is set, and costs nothing while off.

| Where                   | Variable              | What it does                                                                                                                       |
| ----------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Edge Function secret    | `SENTRY_DSN`          | Also post every `logError` record (`_shared/errorLog.ts`) to Sentry. Unset: the JSON line in the function logs is the only record. |
| Edge Function secret    | `SENTRY_ENVIRONMENT`  | Optional. Defaults from the project ref: `production` for `jibgwgosihadbjgxdsfe`, `development` for `qdbnlrgylelelvwbkvnm`.        |
| Edge Function secret    | `SENTRY_RELEASE`      | Optional release tag for edge events.                                                                                              |
| Vercel env (build time) | `VITE_SENTRY_DSN`     | DSN of a Sentry **browser** project. Unset: the SDK is not even emitted into the bundle. Environment comes from the hostname.      |
| Vercel env (build time) | `VITE_SENTRY_RELEASE` | Optional. Defaults to `cleffy@<VERCEL_GIT_COMMIT_SHA>`; set it only to match a release that source maps were uploaded under.       |

```bash
npx supabase secrets set --project-ref jibgwgosihadbjgxdsfe SENTRY_DSN='https://<key>@<org>.ingest.sentry.io/<project>'
```

- Use one Sentry project for the browser and one for the functions, or one for
  both; the environment tag keeps production and dev apart either way.
- Both sides scrub before sending: no annotation contents, no emails, no tokens,
  no URL query strings (`src/lib/monitoring/scrub.ts`, `_shared/errorLog.ts`).
  Keep it that way — the privacy policy promises it.
- `vercel.json`'s Content-Security-Policy already allows the ingest hosts
  (`https://*.ingest.sentry.io`, `*.ingest.us.sentry.io`, `*.ingest.de.sentry.io`);
  a DSN on any other host needs adding to `connect-src`, or browser reports are
  silently blocked (`tests/security/securityHeaders.test.ts` pins these).
- `VITE_SENTRY_DSN` is read at build time: redeploy after setting it.
- Sentry is a new processor of personal data (account ids, IP addresses at
  ingest); `docs/LEGAL_REVIEW.md` lists it.

## 3. Vercel project

### 3a. Add a GitHub Login Connection (human only)

Creating a git-linked project fails at the API with:

> Failed to link maxharris1/sheet_music_scribbler. You need to add a Login
> Connection to your GitHub account first.

Fix it once at **vercel.com/account/login-connections** → connect GitHub. This
is an account-level auth setting; no token or API call can substitute for it.

### 3b. Create the project

Team `maxharris1's projects` (`team_Ucc421wJMOxuAagxXETuQp13`), repo
`maxharris1/sheet_music_scribbler`, project name **cleffy**. Vercel
auto-detects Vite; `vercel.json` already supplies the SPA rewrite.

Production branch must be **main**.

To put cleffy.io back on an earlier deployment, use Deployments → Instant
Rollback. `vercel promote` assigns the deployment you want when you undo that
rollback.

### 3c. Domains — the only step left

The project exists: **cleffy** (`prj_aKb8bhLYHDA6P7DFb8F7bENTHUT8`), production
branch `main`, linked to the repo, building on every push. `cleffy.vercel.app`
is live and verified.

`cleffy.io` is already registered to the Vercel account **and already using
Vercel nameservers** (`ns1/ns2.vercel-dns.com`), and `dev.cleffy.io` already
resolves to Vercel's edge. **No registrar or DNS work is required.** What is
missing is only the project assignment — both hostnames currently answer:

```
HTTP 404  The deployment could not be found on Vercel.  DEPLOYMENT_NOT_FOUND
```

and HTTPS fails outright, because Vercel issues a certificate only once a
domain belongs to a project.

In **Project cleffy → Settings → Domains**, add:

| Domain          | Assign to                                                |
| --------------- | -------------------------------------------------------- |
| `cleffy.io`     | production (`main`)                                      |
| `www.cleffy.io` | redirect to `cleffy.io` (Vercel offers this when adding) |
| `dev.cleffy.io` | git branch **`dev`**                                     |

**The redirect runs the other way in practice.** `https://cleffy.io/` answers
`308` to `https://www.cleffy.io/`, so **www is the canonical production origin**,
not the apex. Both are in the live-origin list in
`supabase/functions/_shared/stripeMode.ts` and in `PRODUCTION_HOSTS` in
`src/lib/supabase.ts`, so billing and the backend choice are correct either way —
but anything that assumes the apex is what a buyer's browser sends is wrong.

Because the nameservers are already Vercel's, the records are created
automatically and certificates issue within a minute or two.

There is no API for this: the Vercel connector exposes domain _purchase_ tools
only (`buy_domain`, `check_domain_availability_and_price`, `get_domain_order`),
with nothing to attach an existing domain to a project.

## 3e. The `dev` branch — fixed

`dev` could not have served dev.cleffy.io usefully: built the way Vercel builds
it, the bundle contained no Supabase URL (no `.env.production` on that branch),
and with no `vercel.json` every deep link would have 404d, because Vercel's Vite
preset documents the catch-all rewrite as a step you perform rather than
supplying it.

Commit `710bd73` on `dev` adds both, plus the `!.env.production` exception its
`.gitignore` was missing — the blanket `.env.*` rule had been swallowing the
file. Typecheck and all 466 tests pass on that branch.

dev.cleffy.io shares the production Supabase project for now. To point it at a
separate backend later, override `VITE_SUPABASE_URL` and
`VITE_SUPABASE_ANON_KEY` for the Vercel **Preview** environment rather than
editing the committed file — a real environment variable wins under Vite 8,
which was verified rather than assumed.

## 4. Environment variables on Vercel

**Production needs none.** `.env.production` is committed and client-safe by
design, so the production build is self-configuring. Confirm with
`vercel env ls production` and `vercel env ls preview`: a variable set there
wins over the committed file.

Preview/dev only needs variables once `dev.cleffy.io` points at a different
Supabase backend (§5). This was verified empirically rather than assumed: a real
environment variable **does** beat `.env.production` under Vite 8, so setting
these for the _Preview_ environment is enough to repoint the dev deploy.

```
VITE_SUPABASE_URL       = https://<dev-ref>.supabase.co
VITE_SUPABASE_ANON_KEY  = sb_publishable_…
```

Optional on either environment: `VITE_SENTRY_DSN` (and `VITE_SENTRY_RELEASE`)
to turn on browser error monitoring — see §2, _Error monitoring_.

## 5. A separate dev Supabase backend — done

`dev.cleffy.io` runs on its own Supabase project: the persistent branch **`dev`**
(`qdbnlrgylelelvwbkvnm`), a child of `jibgwgosihadbjgxdsfe`.

### It was not actually pointed there until 2026-08-28

This section previously said dev testing no longer wrote production rows. It
did. The repoint was supposed to come from `VITE_SUPABASE_*` overrides in the
Vercel **Preview** environment (§4), and those were never set — every
dev.cleffy.io deploy, up to and including the one built minutes before this was
written, shipped `https://jibgwgosihadbjgxdsfe.supabase.co` in its bundle.
Verify the claim rather than trusting it:

```bash
curl -s https://dev.cleffy.io/ | grep -o '/assets/index-[A-Za-z0-9_-]*\.js'
curl -s "https://dev.cleffy.io/assets/index-<hash>.js" | grep -o 'https://[a-z]\{20\}\.supabase\.co' | sort -u
```

Nothing failed while it was wrong, which is the point: a rule kept in a
dashboard is invisible to review, to CI, and to the repo. So the choice now
lives in the bundle — `supabaseConfig()` in `src/lib/supabase.ts` picks the
project from the hostname, cleffy.io and www.cleffy.io get production and every
other host gets the branch, with `src/lib/supabaseConfig.test.ts` holding it
there. An explicit `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY` still wins,
which is what a local `.env` and the local stack set — and what a Vercel
environment variable would set if one is ever added.

The Edge Functions enforce the same rule independently, so it does not rest on
the client being right: production sets `STRIPE_MODES=live`, and its billing
functions refuse a sandbox caller outright (§0).

|                    |                                                         |
| ------------------ | ------------------------------------------------------- |
| Branch project ref | `qdbnlrgylelelvwbkvnm`                                  |
| URL                | `https://qdbnlrgylelelvwbkvnm.supabase.co`              |
| Git branch         | `dev`                                                   |
| Persistent         | yes — not auto-paused, not deleted when a PR closes     |
| Data               | none cloned from production; **not seeded** (see below) |
| Cost               | $0.01344/hr while running (~$9.80/mo), $0 while paused  |

Branch compute is **not covered by the Spend Cap**, so a branch left running
bills silently. Pausing is a deliberate act — see the release loop below.

### Configuration lives in `config.toml`

The branch deploy applies `config.toml` to the branch, so the `[remotes.dev]`
block at the bottom of that file is load-bearing: without it the branch would
inherit `auth.site_url = http://localhost:5173` and every auth redirect on
dev.cleffy.io would land on localhost.

Seeding is **off** for the branch. `seed.sql` creates local test accounts
with a shared password. Sign up a real account on dev.cleffy.io.

Because the branch is unseeded, the `scores` bucket can no longer come from
`seed.sql`; it is declared in `[storage.buckets.scores]` in `config.toml`, which
creates it on any environment built from that config.

### The release-test loop

The branch is tied to git `dev`, so a push to `dev` triggers a branch deploy.
That deploy's health step waits for branch services, so **a push while the
branch is paused will fail** — cosmetic, but expect it. Unpausing does not
retroactively apply migrations that landed while paused; a deploy has to run
after it is up.

```bash
supabase branches unpause dev --project-ref jibgwgosihadbjgxdsfe   # ~1 min
git push origin dev            # or re-run the deploy from the dashboard
# ...test dev.cleffy.io...
supabase branches pause dev --project-ref jibgwgosihadbjgxdsfe
```

### Edge Function secrets do not inherit

Production does not copy its Edge secrets onto the branch. Production keeps
the live Stripe pair and leaves the sandbox pair unset (§2), so set the
sandbox pair on the branch itself. Until it is set, billing on dev.cleffy.io
fails:

```bash
supabase secrets set --project-ref qdbnlrgylelelvwbkvnm STRIPE_SECRET_KEY=... STRIPE_WEBHOOK_SECRET=... APP_URL=https://dev.cleffy.io
```

### GitHub integration

GitHub App `supabase` is installed on **`maxharris1/Cleffy`** (working
directory `.`). The dashboard still used the pre-rename repo name in older
notes; the App follows the repo id, and checks/`supabase[bot]` comments land
on Cleffy.

**Deploy to production is ON.** Verified 2026-09-10 via
`GET /v1/projects/jibgwgosihadbjgxdsfe/branches`: the default branch
(`is_default`, project `jibgwgosihadbjgxdsfe`) has `git_branch: "main"`. That
field _is_ the dashboard **Deploy to production** switch (empty string = off).
There is no public Management API field named `deploy_to_production`; the
Studio form PATCHes `/v1/branches/{id}` with `git_branch`. Do not also add a
GitHub Action `db push` — two appliers would fight.

On merge to `main` the integration applies: pending SQL migrations, Edge
Functions declared in `config.toml` (including `imslp-sync` with
`verify_jwt = false`), and storage buckets from `config.toml`. Auth/API/seed
are ignored.

The 2026-10 go-live turned Deploy to production off and back on when that
sitting finished. The gate below describes normal releases.

**Gate:** open a PR `dev` → `main`, approve it, merge with a **merge commit**
(not squash). That merge is the full deploy: Vercel already auto-deploys
`main` → cleffy.io; Supabase applies backend on the same merge. Do not merge
that PR until you intend to ship production.

The October launch-fix release has its own ordered checklist — see
[Release checklist](#release-checklist--launch-fixes-20261007) above.

**Automatic branching must stay OFF** (`new_branch_per_pr`). Confirm at
[Project Settings → Integrations](https://supabase.com/dashboard/project/jibgwgosihadbjgxdsfe/settings/integrations)
— toggle **Automatic branching**. The public API can _list_ GitHub connections
(`GET /v2/organizations/{slug}/integrations/github/connections`) but cannot
update them; Studio uses `/platform/integrations/github/connections/{id}`.
PR #32 spawned preview `cwxkhoqeqbhgakfafthd` (deleted after merge). If that
toggle is on, turn it off so feature branches do not bill.

**Still human:**

1. **Automatic branching** — confirm OFF on the Integrations page (above).
2. **Require a PR into `main`** — this sandbox cannot write rulesets
   (`403 Resource not accessible by integration`). From a PAT with
   `administration:write`:
   `GH_TOKEN=ghp_… bash scripts/protect-main.sh --require-pr --require-ci`
3. Vault `imslp_sync_url` / `imslp_sync_secret` are **not** created by GitHub.
   Chip browse works without them; cron refresh is a silent no-op until they
   exist (see SETUP_SUPABASE.md).

## 6. Smoke test

Remove smoke-test users in the SQL editor. Their emails match `cleffy-smoke-%`.

```sql
delete from subscriptions      where user_id in (select id from auth.users where email like 'cleffy-smoke-%');
delete from billing_customers  where user_id in (select id from auth.users where email like 'cleffy-smoke-%');
delete from stripe_events      where type like 'customer.subscription.%';
delete from auth.users         where email like 'cleffy-smoke-%';
```

The sandbox Stripe customer and its cancelled subscription can stay. They are
test-mode records.

### Still worth doing

~~Enable "Switch plans" in the portal~~ — done for live on 2026-08-29; the
sandbox is still to be checked, and `stripe-checkout` now relies on it in both
modes (§1, _Checkout depends on it_).

## 7. Inbound support mail (Resend) — live

`support@cleffy.io` is meant to reach a human and, later, feed agentic triage.
Resend can receive on a custom domain, but **it cannot forward** — its own
[forwarding guide](https://resend.com/docs/knowledge-base/forward-emails-with-resend-inbound)
is webhook-plus-code, because the `email.received` webhook carries metadata only
and the body must be fetched from the Received Emails API. So forwarding is ours
to write, which is fine: the same endpoint is the triage entry point later.

Live as of 2026-08-29 and proven end to end: an email to `support@cleffy.io` is
received by Resend, signed with Svix, verified here, stored in
`support_messages` with its body, and forwarded to the mailbox in
`SUPPORT_FORWARD_TO`. Verified by sending a real message through it and reading
the resulting row (`has_body: true, forwarded: true, forward_error: null`); the
test rows were then deleted.

What exists:

| Piece                                 | What it does                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_shared/svixSignature.ts`            | Svix HMAC verification, import-free like `stripeSignature.ts` so vitest and Deno load the same file. Resend signs with Svix: `svix-id` / `svix-timestamp` / `svix-signature`, signed content `id.timestamp.body`, base64 digests, and the secret is the **base64-decoded** body of `whsec_…` — not its ASCII. |
| `resend-inbound/index.ts`             | Verifies, claims by `resend_email_id`, fetches the body, stores, then forwards. `verify_jwt = false`, like `stripe-webhook`.                                                                                                                                                                                  |
| `20260829130000_support_messages.sql` | The durable record. RLS on with no policy and every grant revoked — support mail is stranger-written and never belongs in a browser.                                                                                                                                                                          |
| `tests/support/svixSignature.test.ts` | 18 cases: round-trip, rotation, replay window, tampered body, wrong secret, wrong id.                                                                                                                                                                                                                         |

Order inside the handler is deliberate: **persist, then forward.** A forward that
fails leaves `forwarded_at` null — visible and replayable. Forwarding first and
failing to store would lose the message on the retry that then no-ops.

### ⚠️ Never call `POST /domains/{id}/verify` on a working domain

This cost a live outage on 2026-08-29. Enabling receiving adds a required MX
record, which moves the domain to `pending`; calling `/verify` then reset
**DKIM and SPF to pending as well**, and those had been verified for months.
Resend refuses to send from a domain that is not `verified`, so:

```
The cleffy.io domain is not verified.
```

**Supabase Auth sends through `smtp.resend.com` as `noreply@cleffy.io`** — check
`GET /v1/projects/{ref}/config/auth` before touching this domain. Password resets
and student email invites stop working while it is pending. Signups survive only
because `mailer_autoconfirm` is on.

Every DNS record was verified byte-for-byte against Resend's expected values
throughout; nothing in DNS was wrong, and no pre-existing record was altered.
Recovery is Resend's async re-check, which the dashboard's **Verify DNS Records**
button drives harder than the API does. Receiving was rolled back to `disabled`
to return the required set to its original three records.

The apex `MX inbound-smtp.us-east-1.amazonaws.com` (priority 10) is still in
Vercel DNS and inert while receiving is off. Re-enabling receiving is what makes
it live — and note Resend requires it to be the **lowest-priority** MX on the
domain.

### Two API traps this cost, both worth remembering

**The receive endpoint is `GET /emails/receiving/{id}`, not `/emails/received/{id}`.**
The wrong spelling returns `405`, not `404`, so it reads like a method problem
rather than a wrong path. With no body fetched, the forward then fails
`422 Missing \`html\` or \`text\` field` — a message that blames the send when the
fault is upstream. The handler now records the fetch failure on the row and
refuses to attempt a bodyless forward, so the row names the real cause.

**`support_email` cannot be set through the Stripe API.** `POST /v1/accounts/{id}`
answers _"You cannot use this method on your own account: you may only use it on
connected accounts."_ It is a dashboard field, like the portal configuration —
live dashboard → Settings → Business → Public business information.

### State

| Piece                     | Where                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| Resend domain `cleffy.io` | verified, sending **and** receiving enabled                                               |
| Inbound MX (apex)         | `inbound-smtp.us-east-1.amazonaws.com` priority 10, in Vercel DNS                         |
| Webhook                   | `ea73d8be-19ec-45f9-9cd8-ebf4a2ff681f` → `/functions/v1/resend-inbound`, `email.received` |
| Edge secrets              | `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `SUPPORT_FORWARD_TO`, `SUPPORT_FORWARD_FROM`   |
| `resend-inbound`          | ACTIVE on production, `verify_jwt = false`                                                |
| `support_messages`        | applied to production and the `dev` branch                                                |

The signature gate was checked against the deployed endpoint, not only in tests:
unsigned → `missing_header`, forged → `signature_mismatch`, stale timestamp →
`timestamp_out_of_tolerance`, and no row was written by any of them.

## 8. Auth password policy — must be set on both projects

Every new password is checked in the browser (and in `student-claim`) against
`supabase/functions/_shared/passwordPolicy.ts`: at least 8 characters, at least
one ASCII letter and one digit, at most 72 bytes. GoTrue is the authority, and
`config.toml` only configures the local stack (and the `dev` branch, if its
deploy applies config). Set the hosted projects explicitly, production AND the
`dev` branch, with a Management API token:

```bash
for ref in jibgwgosihadbjgxdsfe qdbnlrgylelelvwbkvnm; do
  curl -sS -X PATCH "https://api.supabase.com/v1/projects/$ref/config/auth" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
    -H 'Content-Type: application/json' \
    -d '{"password_min_length": 8, "password_required_characters": "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789"}'
done
```

`password_required_characters` takes the character SETS, colon-separated: the
string above is the API's enum value for "letters and digits" (one set of
letters, one of digits) — the same value the CLI writes for
`password_requirements = "letters_digits"`. Check it with a `GET` on the same
path before and after; the dashboard (Authentication → Policies → Password
strength) shows it as "Letters and digits". Existing accounts keep working:
GoTrue checks strength only where a password is set, never at sign-in, and the
app does the same.

Leaked-password protection (`"password_hibp_enabled": true` in the same
payload) is flagged by the security advisor on both projects. It needs a paid
plan; when it is on, a breached password is refused with
`weak_password`/`reasons: ["pwned"]`, which `mapAuthError` already words.

## 9. Student sign-in limiter — migration BEFORE the functions

`student-login` now limits attempts per username
(`supabase/functions/_shared/loginThrottle.ts`) through the
`begin_login_attempt` / `clear_login_attempts` / `clear_login_account` RPCs
created by `20261007120501_student_login_throttle.sql`. Two limits:

- **Per username + address**: 5 tries, then locks of 30 s doubling to 15 min
  for that address only. Someone hammering a classmate's username locks out
  their own address, not the classmate signing in from elsewhere.
- **Per username, all addresses**: 30 attempts per hour, to cap guessing from
  many addresses. No real student gets near it.

The limiter fails CLOSED: if the RPCs are missing, every username sign-in is
refused with "Too many sign-in attempts". So on each project, apply the
migration first, then deploy all three functions that use it
(`student-provision` and `student-claim` clear a username's limits on a
teacher's reset and on a successful claim):

```bash
supabase functions deploy student-login --no-verify-jwt
supabase functions deploy student-claim --no-verify-jwt
supabase functions deploy student-provision
```

Keys are HMAC-SHA-256 of the username (and of the client address) under
`LOGIN_THROTTLE_SECRET` if that function secret is set, otherwise under the
service-role key, so the table holds neither names nor addresses. A dedicated
secret is optional and recommended
(`supabase secrets set LOGIN_THROTTLE_SECRET=$(openssl rand -hex 32)`); setting
or rotating it, or rotating the service-role key while it is unset, simply
resets all counters.

A student locked out at the account ceiling waits for the hour to end, or the
teacher issues a fresh setup card ('reset'), which clears every limit on that
username; claiming the card clears them again for the name the student picks.
Because the keys are HMAC'd, a lock cannot be lifted by hand from the table
without the secret; use the reset.

## 10. Realtime capacity

**The Supabase organisation "Cleffy" (`hgiyoueenqqdfhqgilsp`), which holds
"Cleffy Main" (`jibgwgosihadbjgxdsfe`) and its `dev` branch, is on the Pro
plan** (`get_organization` → `plan: pro`, checked 2026-10-10). An earlier note
here said Free; that read the wrong organisation. Pro gives, per organisation:

| Pro plan               | Limit                                                                      |
| ---------------------- | -------------------------------------------------------------------------- |
| Realtime messages      | **5 M / month** included, then $2.50 per million; shared by prod and `dev` |
| Concurrent connections | **500** (one per open score tab; both topics share it)                     |
| Messages per second    | **500/s** (2,500/s with the Spend Cap off)                                 |
| Inactive projects      | never paused                                                               |

Current figures: <https://supabase.com/docs/guides/realtime/limits>,
<https://supabase.com/docs/guides/realtime/quotas>. The per-second limit is
what the 25-person load test hit on `dev`; see below for how the client now
copes.

### How Cleffy spends messages

Realtime bills each broadcast once as sent and once per member it reaches, so
every message below costs about N for a room of N people:

- **Live ink** (`ink:progress` on `doc:{id}`, only while someone else is there):
  one batch per 10 ms × N, kept between 80 ms and 250 ms, plus one at pen-up
  (`src/sync/realtimeChannel.ts`). A one-second stroke is ~13 batches one-to-one
  and 4 at 25 people (c08a922 sent ~10 at any size).
- **Committed rows** (`doc-db:{id}`, database trigger): one per saved stroke,
  recolour or erase.
- **Presence**: one per join and per page change, at most one per user every
  2 s.

Per one-second stroke that is about N × (batches + 1): **~28 messages** in a
one-to-one lesson, ~110 at 10 people, **~125 at 25** (it was ~250 at c08a922,
measured in the load test).

| Lesson-hour (estimate, not measured)                              | Messages   |
| ----------------------------------------------------------------- | ---------- |
| One-to-one, ~400 strokes, page turns                              | **~12 k**  |
| Group of 10: teacher every 10 s, students 30 strokes each         | ~75 k      |
| Group of 25: same pattern, plus everyone's page turns             | **~175 k** |
| Stress pattern: all 25 drawing a stroke every 2 s, the whole hour | ~5–6 M     |

So the 5 M included each month is ~415 one-to-one lesson-hours or ~28
large-group ones, across the whole org including dev testing; beyond that the
overage is about $0.03 per one-to-one lesson-hour and $0.45 per 25-person one.

The stress pattern also exceeds Pro's 500 messages/s (~1,500/s). The client now
copes rather than breaking — see below — but sessions where everyone draws at
once at that size need the Spend Cap off (2,500/s), a Supabase limit increase,
or a product decision such as streaming live ink from the teacher only.

### What the client does when Realtime pushes back

Fixed after the 2026-10 load test (QA B3/B11):

- The server's "Too many messages per second" (a `system` error, then it closes
  the channel) used to leave a viewer with no live updates until reload:
  realtime-js never re-joins a channel the server closed, and the 15 s pull
  stopped too. Now every drop re-joins with jittered exponential backoff (1 s
  to 30 s, at least 2.5 s after a rate-limit notice), the pull keeps running
  whenever `doc-db:{id}` is not joined, and a gap-fill pull follows the re-join.
- Each rate-limit notice (or join refused for the same reason) doubles the
  ink cadence and presence gap; after three, mid-stroke previews stop and a
  stroke streams once, whole, at pen-up. A level wears off every 30 s without a
  new notice. Committed strokes never depend on this channel: they go through
  the outbox and the database.

Watch Organization → Usage → Realtime messages for the first weeks after
launch and compare it with the table above.

### Measured on `dev`, 2026-10-12 (a81eaae, the app's own sync code)

N Node clients ran the real `SyncEngine`, `AnnotationStore` and
`DocRealtimeChannel`; each drew a 1 s stroke every 2 s for 2 minutes. A
headless Chromium viewer watched the 25-person run. "Billed" counts each send
plus each delivery, plus the trigger's row broadcast.

|                                    | N=5        | N=10        | N=25                    |
| ---------------------------------- | ---------- | ----------- | ----------------------- |
| Billed messages per stroke         | 71         | 99          | 95 (previews throttled) |
| Messages/s mean / peak             | 175 / 237  | 489 / 698   | 1,084 / 2,612           |
| Saved stroke reaches others p50/95 | 174/364 ms | 190/411 ms  | 224/755 ms              |
| Live ink p50 / p95                 | 46 / 61 ms | 49 / 90 ms  | 60 / 262 ms             |
| "Too many messages" closes         | 0          | 7           | 211 (18 of 25 clients)  |
| Re-joined / recovery p95           | —          | all / 5.0 s | all / 24.7 s            |
| Everyone ends with the same marks  | ✅         | ✅          | ❌ before the fix below |

One-to-one measured 29 messages per stroke. Every re-join honoured
the backoff bounds and the polling fallback kept marks flowing while up to 18
of 25 clients had `doc-db` down; the viewer stayed responsive (p95 timer lag
≤ 260 ms). The test used ~225 k messages.

The ❌: a gap-fill pull asked for while another pull was in flight was
dropped, so rows committed while `doc-db` was down could be skipped for good
once live rows carried the watermark past them. `SyncEngine.pullSince` now
runs one more pull after the in-flight one instead (regression test in
`syncEngine.test.ts`, "while a pull is in flight").

At ~500 msg/s, one 10-person lesson where everyone draws at once already
reaches Pro's limit; the realistic patterns in the table above fit ~20 such
lessons at once.

## Share v2 — off until Max turns it on

Google-Docs-style sharing (#104 backend; the UI and the privacy docs follow in
their own PRs). Everything ships inert: the four migrations
(`20261113120000`-`20261113120300`) only add tables, columns, functions,
policies and two retention jobs, and the three Edge Functions answer 404 until
`SHARE_V2_ENABLED=1`. `VITE_FEATURE_SHARE_V2` replaces the retired
`VITE_FEATURE_VIEW_LINKS` (PR #98 is not merged; its view links never existed
on any project).

**Switches.** Both default off; turn on the backend first.

| Where                       | Name                    | Value                                                                       |
| --------------------------- | ----------------------- | --------------------------------------------------------------------------- |
| Edge secret                 | `SHARE_V2_ENABLED`      | `1` turns on `share-session`, `share-invite` and `share-invite-accept`      |
| Vercel (Production/Preview) | `VITE_FEATURE_SHARE_V2` | `1` shows the new Share dialog (UI PR); also drives the legal text's switch |

**Secrets** (`supabase secrets set …`, per project; never in the repo):

- **The viewer token's signing key (D9), one of:**
    - `SHARE_JWT_SECRET`: the project's legacy HS256 JWT secret (Dashboard →
      Project Settings → JWT Keys → "Legacy JWT secret"). Use this while the
      project still verifies with the shared secret.
    - `SHARE_JWT_PRIVATE_JWK`: if the project has moved to asymmetric JWT
      signing keys, create a standby ES256 (or RS256) key in Dashboard → JWT
      Keys, import it so Supabase trusts it, and set its private JWK here
      (with its `kid`). Only `share-session` reads it (R1).
    - Check which one applies in Dashboard → JWT Keys before prod; the local
      stack and today's projects are HS256.
- `SHARE_VIEWER_CAP` (optional, default `40`): new signed-out viewers a link
  admits per 10 minutes (D10). A viewer renewing its own token is not counted
  again. Above the cap the page shows "busy, retry".
- `SHARE_INVITE_SECRET` (optional): HMAC key for the per-recipient invite
  limit; falls back to the service-role key.
- `SHARE_INVITE_FROM` (optional, default `Cleffy <noreply@cleffy.io>`) and the
  existing `APP_URL` (links in invite mail) and `RESEND_API_KEY`.

**Mail budget.** `share-invite` takes 10/hour and 50/day out of
`LAUNCH_MAIL_SPLIT` (guest codes 9/60, content-report acks 6/25, support
inbound 6/25, student account mail 5/25); the total stays 60/300.

**Cron jobs** (scheduled by `20261113120200`, nothing to do by hand):

- `retention-share-links` at 03:53 UTC: links revoked or expired more than
  30 days ago (their redemptions cascade; members keep the score).
- `retention-share-invites` at 04:03 UTC: invites 30 days after they were
  accepted, cancelled or expired.
- `retention-stale-guests` (unchanged schedule) now deletes idle editor-link
  guests after their score owners' window (D8: 1-90 days, default 30); every
  other guest stays at 90 days.

**Functions.** `share-session` and `share-invite-accept` take no JWT
(`verify_jwt = false` in `supabase/config.toml`); `share-invite` does:

```bash
supabase functions deploy share-session --no-verify-jwt
supabase functions deploy share-invite-accept --no-verify-jwt
supabase functions deploy share-invite
supabase functions deploy guest-email-confirm   # link-guest age step
```

**Rollout, by Max:**

1. Merge `dev` → `main`. The migrations go out with the GitHub integration,
   inert.
2. Check Dashboard → JWT Keys and set the signing secret above, then
   `SHARE_V2_ENABLED=1` on the `dev` project first.
3. Deploy the four functions. Smoke-test on dev: open a viewer link signed out
   (the score and live ink appear), restrict it (the page is cut off within
   seconds), invite an address, accept the invite.
4. When the UI PR has landed and counsel has answered (D11), set
   `VITE_FEATURE_SHARE_V2=1` on Vercel and bump the Privacy Policy and
   Children's Notice versions (D12).

**Rollback.** Unset `VITE_FEATURE_SHARE_V2` and `SHARE_V2_ENABLED`. Optionally
rotate the signing secret; outstanding viewer tokens die within 10 minutes
anyway. The migrations can stay: with no general links, nothing reads them.

## Migration history — reconciled 2026-08-27

Production and the `dev` branch were both hard-reset and rebuilt from
`supabase/migrations/`. They now carry the **same 22 migrations** — verified by
identical fingerprints (`md5` over the ordered version list):

|                                     | migrations | tables | users | storage objects | fingerprint |
| ----------------------------------- | ---------- | ------ | ----- | --------------- | ----------- |
| production `jibgwgosihadbjgxdsfe`   | 22         | 22     | 0     | 0               | `4f0bca6b…` |
| `dev` branch `qdbnlrgylelelvwbkvnm` | 22         | 22     | 0     | 0               | `4f0bca6b…` |

The previous divergence (25 applied in production, 4 at versions in no branch, 8
under different timestamps) is gone. Deploy-to-production is on (§5); apply
production by merging `dev` → `main`, not a second `db push`.

Regenerate `scripts/apply-migrations.sql` with `npm run migrations:mirror`
after each merge. Never hand-merge it.

All prior data was intentionally discarded in the reset: 40 users, 46 documents,
1,063 annotations and 47 uploaded PDFs. The Stripe sandbox subscription that
existed was **not** cancelled — it lives in Stripe, and the database row backing
it is gone, so clean it up in the Stripe dashboard if it still matters.

### Resetting a remote database — two traps

`supabase link --project-ref <ref>`, a check that
`supabase/.temp/project-ref` names that ref, then `supabase db reset --linked`
is the tool. Pass the ref to `link` only, never to `db reset` or `db push`.
If a push fails, `supabase migration list --linked` shows which versions were
recorded. Fix the cause and push that batch again.

Before a rebuild, check `postgres` on `storage.objects`. P1 creates triggers
there (`20261022100800`) and locks rows in the quota function
(`20261022101000`); `20261022140500` locks a row in thumbnail publish. If
either result is `f`, stop and resolve the hosted privilege before applying
migrations. Both must be `t`.

```sql
select has_table_privilege('postgres', 'storage.objects', 'TRIGGER') as can_create_storage_triggers;
select has_table_privilege('postgres', 'storage.objects', 'UPDATE') as can_lock_storage_objects;
```

After a reset of production, run the live-only `deployment_config` upsert in
[STRIPE_MODES](#stripe_modes) before the project serves traffic. A replay
leaves `entitling_billing_modes()` at `{live,test}` when that row is missing.

As of CLI 2.115.0:

1. **It drops tables but not sequences**, so the re-apply dies on
   `relation "annotations_seq" already exists (SQLSTATE 42P07)` — leaving the
   database empty and half-built. Drop the leftovers first, then re-run:

    ```sql
    do $$ declare r record; begin
      for r in select sequencename from pg_sequences where schemaname='public' loop
        execute format('drop sequence if exists public.%I cascade', r.sequencename);
      end loop;
    end $$;
    ```

2. **`supabase storage rm` silently no-ops** — it returns `{"deleted":[]}` and
   removes nothing, for a bucket path or a single explicit object. Use the
   Storage API instead:

    ```bash
    curl -X DELETE "$URL/storage/v1/object/scores" -H "Authorization: Bearer $SERVICE_KEY" \
         -H 'Content-Type: application/json' -d '{"prefixes":["<path>","<path>"]}'
    ```

Note `db reset --linked` **does** clear `auth.users`, but does **not** touch
storage. Pass `--no-seed` against any hosted environment: `seed.sql` creates
local test accounts with a shared password.

### Why `core_table_grants` exists

On the **local** Docker Postgres image, the default ACL depends on who creates
the object: tables created by `supabase_admin` grant `arwdDxtm` to
anon/authenticated, tables created by `postgres` grant only `Dxtm`. Migrations
run as `postgres`, so every table `schema.sql` created was unreadable and
PostgREST answered `42501 permission denied for table documents` before RLS was
ever consulted.

The hosted images do **not** behave that way — a rebuilt branch shows
`authenticated=arwdDxtm` on every table from the default ACL alone. So
`20260827140000_core_table_grants.sql` is load-bearing locally and a no-op
hosted, which the rebuild confirmed. Keep it: it makes the grant explicit rather
than dependent on which image an environment happens to run, and any new table
should grant explicitly for the same reason.

---

## Recovery and disaster recovery — four things that do not work today

> **Historical once production was rebuilt** in the 2026-10 go-live. The reset
> and the batched push write every migration's body, which retires **R1**'s NULL
> row. Its landmine is then closed by P1's live-only config row, not by
> production's hand-applied narrowing.
>
> **R2**'s tables are dropped from production by the wipe. The go-live dump
> and the `dev` branch project then hold the only copies, until PR #52 lands
> their migrations.
>
> **R3**'s two statements stay correct for any logical restore (_PITR_).
> **R4** applied only during that go-live merge.
>
> The findings below are as measured on 2026-10-12, against the old
> production.

The 2026-10-12 rehearsal replayed all 30 pending migrations against a copy of
production's data and **passed**: 30/30 clean, no table rewrite, no dropped
column, not one of production's 10,931 rows altered. The push is safe.

What is not safe is the recovery path. Four separate findings, none of which
blocks the push and all of which make "we can roll back" or "we can restore"
untrue as written. **Nothing below has been applied to any database** — the
observations are read-only reads of production, and the repairs are for a human
to run deliberately, not steps the deploy performs.

The one constraint that shapes all of it: `GET /v1/projects/{ref}/database/backups`
reports `walg_enabled: true` and **`pitr_enabled: false`**. There are seven daily
physical backups and nothing finer. A physical restore is therefore not a
rollback — it is a jump back to that morning's snapshot that discards every user
write since, and it cannot be aimed at "the moment before the push". Treat it as
a disaster option. The real rollback is forward-only SQL, and the real backup is
a logical dump taken immediately before the push (which is where R3 bites).

### R1. Production's migration history cannot rebuild production

```sql
select version, name, statements is null
from supabase_migrations.schema_migrations
where version = '20260828180000';
-- 20260828180000 | billing_stripe_mode | t
```

`20260828180000_billing_stripe_mode` is recorded on production with
**`statements = NULL`**, and it is the only row in the table that is (re-checked
read-only 2026-10-12; 27 rows, head `20260830101624`). The migration _is_ applied
to the live schema — the `mode` columns are there — but its body was never
recorded, so the history is a list of names with one hole in it.

Anything built by replaying that history — a preview branch, a staging
environment, a `supabase db reset`, a DR rebuild — comes up **without**
`billing_customers.mode`, `subscriptions.mode`, the
`billing_customers_pkey (user_id, mode)` composite primary key, the
`subscriptions_user_mode` index and `entitling_billing_modes()`, and with the
pre-mode body of `get_entitlements()`. Migration 15,
`20261007120300_billing_correctness.sql`, then **fails** there: it references
`s.mode` and `public.entitling_billing_modes()`. This is why the rehearsal's
clean preview branch had to be remediated by hand before it could stand in for
production at all, and it is why branch-based QA cannot currently be trusted to
have tested what production will run.

#### The landmine — read this before repairing anything

The single migration whose body was never recorded is _exactly_ the one whose
shipped body would re-open test-mode billing.

`20260828180000_billing_stripe_mode.sql` ships
`select array['live', 'test']::text[]`. Production's live
`entitling_billing_modes()` is the hand-applied `select array['live']::text[]`
from §0's live-flip step — which exists in this repository **only as the comment
at lines 46-56 of that migration**, in no migration anyone can run (verified
read-only 2026-10-12: production's body is the narrowed one). So a
rebuild-from-migrations, or any future `create or replace` of that function,
silently re-enables **test-mode subscriptions entitling in production**: Stripe's
published test card buying a real plan. And because `statements` is NULL, no
drift check that reads the recorded history can see the difference.

Two things follow.

- **The 1.0 push itself is safe.** None of the 30 pending migrations re-creates
  `entitling_billing_modes()` — they only call it — so the push preserves
  production's narrowing. `tests/migrationRecoverability.test.ts` now asserts
  that the function is redefined in exactly one migration, so a second
  definition cannot arrive unnoticed.
- **Repairing R1 makes the landmine reachable.** Today the NULL row hides it by
  accident: a rebuild from production's history has no
  `entitling_billing_modes()` at all and dies at migration 15. Once `statements`
  carries the shipped body, a rebuild succeeds and comes up entitling **both**
  modes. For a preview or staging environment that is the correct answer and what
  the migration's comment intends. For a DR rebuild **of production** it is
  wrong, and re-narrowing it is a mandatory step of that rebuild. That
  re-narrowing is the live-only `deployment_config` upsert in
  [STRIPE_MODES](#stripe_modes), run after any re-apply. A missing row leaves
  `{live,test}`. Folding the narrowed body into a ref-guarded migration
  (Phase 1 finding F3) is the real fix; until that exists, the repair below
  has to be paired with that upsert.

#### The repair

Neither option touches the live schema. `statements` is metadata consumed when an
environment is rebuilt from history, so repairing it is safe for a running
production — and it does **not** mean re-running the migration, which is already
applied.

**Option A, preferred — let the CLI write the row.**

```sh
supabase link --project-ref jibgwgosihadbjgxdsfe
supabase migration repair --status reverted 20260828180000 --linked
supabase migration repair --status applied  20260828180000 --linked
```

Reverted-then-applied rather than `applied` alone, because `applied` on a version
that is already present depends on the CLI's `ON CONFLICT` clause, which the
shipped binary does not expose: CLI 2.103.0's `migration repair` is a thin
wrapper that shells out to the legacy Go CLI (`legacy.migration.repair`), so the
SQL is not readable from the installed artifact and whether it overwrites a
non-NULL-to-NULL `statements` cannot be established without running it. Deleting
the row first removes the question: the insert path is the same one `db push`
uses to record every migration, and that path demonstrably writes `statements`.
The history is one row short between the two commands, which is harmless because
nothing replays in between — but do not stop halfway.

`migration repair` requires a **direct Postgres connection and the project
password**.

**Option B, fallback — write the row by hand.** Use this only if the CLI cannot
reach the database, or if Option A is observed to leave `statements` NULL.

```sql
update supabase_migrations.schema_migrations
set name = 'billing_stripe_mode',
    statements = array[$mig$ -- paste supabase/migrations/20260828180000_billing_stripe_mode.sql verbatim
$mig$]
where version = '20260828180000';
```

`$mig$` is safe as the quote tag: the file's own dollar quoting is `$$`. The
one-element array is not a guess — it is a shape production already carries.
`20260830101624` has `array_length(statements, 1) = 1` with a 862-character
element against an 865-byte file, i.e. the whole file in one element, while
`20260827140000` has 10 elements whose `array_to_string(statements, ';')` is 2,410
characters against a 2,426-byte file, i.e. split on statement boundaries with the
separators dropped. Both shapes replay, so there is no canonical decomposition to
reproduce and the whole-file element is the one a human can get right.

Confirm either way, and expect `f`:

```sql
select version, statements is null, array_length(statements, 1),
       length(array_to_string(statements, ';'))
from supabase_migrations.schema_migrations
where version = '20260828180000';
```

### R2. Four production tables and three functions exist in no migration on `main`

`pd_pdf_store` (2,402 rows), `playalong_corpus_seed` (8,215), `playalong_corpus`
(0) and `playalong_corpus_control` (1) — 10,618 rows, including the two largest
tables in production — plus `playalong_corpus_get_by_hash()`,
`playalong_corpus_put()` and `playalong_corpus_get_by_layout()` exist on
production and on the `dev` branch project, created out of band (see _Before the
merge_ step 1, which records the five history rows that were removed in the
2026-10-08 repair). No migration on `main` or on `dev` creates them, so nothing
in the repository can recreate them: a `supabase db diff`-generated migration, a
branch merge or a schema reset can drop all 10,618 rows and the only copy is
production itself.

**What closes this is merging PR #52** (`dev` ← `mh/playalong-on-dev-ab47`), which
carries six migrations that create and then evolve every one of the seven objects
— `20260916140000_playalong_corpus.sql`, `…150000_playalong_corpus_seed_bucket.sql`,
`…160000_…edition_signals.sql`, `…180000_…imslp_origin.sql`,
`…190000_…imslp_pause.sql` and `20260924120000_…hash_prefers_symbolic.sql` — every
statement guarded (`if not exists`, `drop constraint if exists`,
`create or replace`, `on conflict do nothing`) precisely so they replay over the
objects production already has.

Their cumulative end state was diffed against production's live DDL read
read-only on 2026-10-12, and it is faithful: all 60 columns of the four tables
match on name, `attnum` order, type, NOT NULL and default (including the columns
the later files add — `playalong_corpus_seed`'s `us_pd`, `attempts`,
`candidate_url`, `edition` and `playalong_corpus_control`'s `imslp_paused_until`,
`imslp_pause_reason`); all 10 constraints match, including the three-column
`playalong_corpus_pkey`, `playalong_corpus_seed_pkey (work_title, origin, filename)`,
`playalong_corpus_control`'s `singleton` primary key with its `CHECK (singleton)`,
and `pd_pdf_store_origin_check` after `…180000` drops and re-adds it to admit
`imslp`; both non-primary-key indexes match; RLS is enabled with zero policies on
all four, as on production, with `grant all … to service_role` and EXECUTE
revoked from public/anon/authenticated and granted to `service_role` alone, which
is production's ACL (`{postgres=X/postgres,service_role=X/postgres}`).

One difference, and it runs the safe way. Production's
`playalong_corpus_get_by_hash()` is the body from `20260916140000`;
`20260924120000` adds `(c.symbolic_source is distinct from 'omr') desc` to its
`order by` so a symbolic row outranks an OMR row for the same bytes, and
production never received that file. So merging #52 **advances** production by
that one function body, which is the intent of the file. Nothing production has
is lost, and the other two function bodies are byte-identical after whitespace
normalisation.

**If #52 stalls, the exposure stays open**, and it is the largest irreplaceable
data risk in the project: 10,618 rows that no migration can rebuild, on a project
with no PITR. Either merge it or lift its corpus migrations onto `dev`
separately — and that means **all six**, not the first two. Which file supplies
what:

| File                                        | What only it carries                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `20260916140000_playalong_corpus.sql`       | `playalong_corpus`, `playalong_corpus_seed`, `playalong_corpus_control` and all three functions |
| `…150000_playalong_corpus_seed_bucket.sql`  | `pd_pdf_store`; the seed's `us_pd`, `attempts`, `candidate_url`                                 |
| `…160000_…edition_signals.sql`              | `edition jsonb` on `pd_pdf_store` **and** on `playalong_corpus_seed`                            |
| `…180000_…imslp_origin.sql`                 | `pd_pdf_store_origin_check` re-added to admit `imslp`                                           |
| `…190000_…imslp_pause.sql`                  | `playalong_corpus_control.imslp_paused_until`, `imslp_pause_reason`                             |
| `20260924120000_…hash_prefers_symbolic.sql` | `playalong_corpus_get_by_hash()` preferring a symbolic row over an OMR one                      |

The first two alone do close this finding's own exposure — every one of the seven
objects becomes recreatable from the repository — but they do **not** reproduce
production's schema, and the gap is the quiet kind. A database built from them
has no `edition` column for the importer's signals to land in and an
`origin` CHECK that refuses `imslp`, so the failure does not arrive as a
migration that fails: it arrives later, as rows the app cannot store, in whatever
environment was rebuilt. If the first two are lifted on their own to stop the
data risk, the other four are not optional follow-up — they are the rest of the
same schema, and nothing may write an IMSLP-sourced row or an edition signal in
that environment until they are in.

`tests/migrationRecoverability.test.ts` fails on exactly that partial state: once
any migration creates these tables, it requires the two `edition` columns, the
`imslp`-admitting CHECK and the pause columns to be somewhere in the tree.

Do not write a second capture of the same seven objects — two sources of truth
for the same DDL is how they drift.

### R3. A naive logical restore of production is broken today

`public.omr_jobs.id` is `bigint generated always as identity`
(`20260806120000_omr_jobs.sql`, and it is the only such column in the schema —
`pg_attribute.attidentity = 'a'`, sequence `public.omr_jobs_id_seq`, confirmed
read-only 2026-10-12). A production-to-environment copy written the obvious way
is **rejected outright**:

```
ERROR: cannot insert a non-DEFAULT value into column "id"
DETAIL: Column "id" is an identity column defined as GENERATED ALWAYS.
```

It needs the override, and then the sequence has to be moved past the restored
rows or the first insert after the restore dies on a duplicate key:

```sql
-- inside the restore transaction, with session_replication_role = replica
insert into public.omr_jobs overriding system value
select * from <source>;

-- and afterwards, or the next enqueue collides on omr_jobs_pkey
select setval(
    pg_get_serial_sequence('public.omr_jobs', 'id'),
    coalesce((select max(id) from public.omr_jobs), 0) + 1,
    false
);
```

`select *` relies on the source and target having identical column order, which a
same-version copy does; `session_replication_role = replica` is what the rehearsal
used to load all 28 public tables in one 10.6-second transaction without firing
triggers or ordering around foreign keys.

Both statements are only right while the column is still `generated always`, and
one `alter table public.omr_jobs alter column id set generated by default` in any
later migration would make them wrong quietly: `OVERRIDING SYSTEM VALUE` on a
by-default column is accepted and ignored, so the copy would succeed and the
skipped `setval` would surface as a primary-key collision on the next enqueue.
`tests/migrationRecoverability.test.ts` pins both halves — that the column is
defined `generated always` in exactly one migration, and that no migration
relaxes or drops that identity afterwards.

**`public.web_events.id` is the second such column** (`20261112120000_web_events.sql`,
first-party web events). A restore of it needs the same two statements with
`public.web_events` in place of `public.omr_jobs`; the test pins it the same way.

This is the step that makes "we can restore production" false rather than slow.
Combined with **R2** (the largest tables are not in any migration, so a rebuilt
schema has nowhere to restore them _to_) and `pitr_enabled: false`, the honest
statement today is: the migration is safe to run, and the plan for what to do if
it is not would not work. Both must be fixed before the push, and the pre-flight
logical dump has to be taken with the two statements above in it — a backup that
silently skips `omr_jobs` is discovered at the worst possible moment.

### R4. Pause `imslp-sync` across the push

`20260902120000_imslp_category_index.sql` ends with

```sql
select cron.schedule ('imslp-sync', '*/2 * * * *', $$select public.imslp_sync_tick ()$$);
```

That is **migration 3 of the 30**, so the job goes live 27 migrations early.
Measured on the rehearsal: it began firing immediately after migration 3 committed
and ran 9 times during the push, including ticks inside migration 9's 102-second
`AccessExclusiveLock` on `imslp_works`. All 9 runs succeeded in under 62 ms and
nothing broke — but that is partly luck. For migrations 3-10 the job calls an
`imslp_sync_tick()` that later migrations redefine, against tables migration 10
drops, and it issues outbound `pg_net` HTTP to IMSLP from production from
migration 3 onward.

So, as part of the serial push:

```sql
-- immediately after migration 3 (20260902120000) commits
select cron.alter_job(jobid, active := false) from cron.job where jobname = 'imslp-sync';

-- only after migration 10 (20260910160001) commits
select cron.alter_job(jobid, active := true) from cron.job where jobname = 'imslp-sync';
```

Use `cron.alter_job`: on the local stack, `update cron.job` as `postgres` is
refused with `permission denied for table job`. During the 2026-10 go-live the
pause sat on a batch boundary, Vault was empty while it ran, and the job
resumed only after the functions and Vault were checked.

**Leave `omr-sweep` alone.** Production already runs it every minute
(`20260806140000_omr_cron.sql`, scheduled long ago; read-only check on 2026-10-12
shows exactly one job, `omr-sweep`, active, and no `imslp-sync` yet). It reaps
expired OMR leases and purges the score cache; deactivating it stalls OMR for the
duration, and no migration in the pending set re-schedules it, which
`tests/migrationRecoverability.test.ts` pins.
