# Legal review before launch

There are five public documents, each its own versioned module in
`src/features/legal/`: the Privacy Policy (`privacyPolicy.ts`, `/privacy`), the
DRAFT Children's Privacy Notice (`childrenNotice.ts`, `/children-privacy`, see
§23), the
Terms of Service with the School Use Addendum (`termsOfService.ts`, `/terms`),
the Refund Policy with the model withdrawal form (`refundPolicy.ts`,
`/refunds`) and the Copyright and Content Policy (`copyrightPolicy.ts`,
`/copyright`). Business details are in `legalEntity.ts`; versions, dates and
paths in `legalVersions.ts` (`LEGAL_VERSIONS`, mirrored for the Edge Functions
in `supabase/functions/_shared/legalVersions.ts`). Comments next to each
privacy-policy statement name the code it describes. Sections for features
switched off in this build are omitted automatically — including every mention
of Anthropic while `VITE_FEATURE_SMART_IMPORT` is off.

**October 2026 launch decisions (Max), now in the text:** operator Cleffy LLC,
a New York LLC (being formed), 245 East 37th Street, Apt 3E, New York, NY
10016; legal@ / privacy@ / support@cleffy.io; hosting region United States (AWS
us-west-2, Oregon); ages 13+, up to 16 where a country requires (updated December
2026: 16+ clickwrap confirmation for self-registration, per-country 13–16
teacher attestation retained for teacher-provisioned students, see §9 and §23);
retention
(archived students 12 months, guests 90 days, support mail 24 months, district
data 30 days after contract end, with a 14-day export notice to the owner, and
never for a contract with no end date); a full refund within 14 days of first charge
(updated December 2026: a trial's $0 invoice does not start the window)
for everyone, no withdrawal waiver; schools buy by order form and invoice.

**Still drafts.** Every document's version ends `-draft`, each page shows a
draft banner, and wording counsel must settle is a `placeholder(...)` block,
rendered as a marked "Placeholder — awaiting legal review" callout: legal bases,
EU/UK representatives, transfer safeguards, governing law, the liability cap,
the rest of the School Use Addendum, refund edge cases, the DMCA agent
registration number, the strike threshold and the DSA legal representative.
When counsel's text lands: replace the placeholders, drop `-draft` from the
versions and set `LEGAL_DOCUMENTS_ARE_DRAFTS` to false.

The sections below are the original engineering review (October 2026, before
those decisions); where a decision above answers one, the decision wins.

Section numbers here are referenced from code comments (`LEGAL_REVIEW.md §n`).

---

## 1. Who the operator is

- **Assumed:** the operator is called "Cleffy". No legal entity name, company
  number, registered address or country appears anywhere in the repository (the
  live Stripe account is named "Cleffy", `acct_1U35FW4eZ6RX0W0g`).
- **Needed:** the registered legal entity name and address. Most privacy laws
  (GDPR Art. 13, UK GDPR, CCPA) require the controller's identity and contact
  details; consumer law in many places requires a geographic address in the
  terms. Set `LEGAL_ENTITY.name` and add the address to both documents.
- If the operator is an individual rather than a company, the documents and the
  liability position need rethinking.

## 2. Governing law, venue and disputes

- **Placeholder:** Terms §"Governing law" says "the laws of the place where
  Cleffy is established". Replace with the actual jurisdiction, courts and any
  dispute-resolution clause (arbitration, class-action waiver — enforceability
  varies, and is largely unavailable against EU/UK consumers).

## 3. Where data is hosted

- **Not in the repo:** the Supabase project region (production
  `jibgwgosihadbjgxdsfe`). Confirm it in the Supabase dashboard (Project Settings
  → General) and set `LEGAL_ENTITY.dataRegion`; the policy then names it.
- Known from DEPLOY.md: inbound support mail is received by Resend in AWS
  `us-east-1`; the web app is served by Vercel's global edge.
- If error monitoring is enabled, choose the Sentry data region (US or EU)
  deliberately and record it.

## 4. Sub-processors, DPAs and international transfers

The policy names these processors, because the code sends them personal data:

| Processor                                                   | What it receives                                                                                        | Confirm                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Supabase, Inc.                                              | everything stored: accounts, PDFs, markings, roster, billing status, support mail                       | DPA signed; region (§3)              |
| Vercel, Inc.                                                | web requests (IP, user agent) for the static app                                                        | DPA                                  |
| Stripe, Inc. (and Stripe Payments Europe for EEA customers) | checkout and payment data                                                                               | correct contracting entity; DPA      |
| Resend (believed to be Plus Five Five, Inc.)                | outgoing auth/invite email, including Share v2 invites to people with no account; inbound support email | **legal name**; DPA                  |
| Anthropic, PBC                                              | page images + detected marks for Smart import (owner-initiated)                                         | see §11                              |
| Functional Software, Inc. (Sentry)                          | scrubbed error reports, only when `VITE_SENTRY_DSN` / `SENTRY_DSN` are set                              | DPA; region; see §17                 |
| Google LLC (Cloud Run)                                      | score PDFs for play-along OMR — **only if `VITE_FEATURE_PLAYALONG` is turned on**                       | DPA if enabled                       |
| The mailbox behind `SUPPORT_FORWARD_TO`                     | full support emails are forwarded there by `resend-inbound`                                             | **unknown provider — must be named** |

- The policy's "International transfers" section is generic. Confirm the
  transfer mechanism (EU SCCs / UK IDTA / EU-US Data Privacy Framework) per
  processor.
- Google's Gemini API is not a listed processor, because no deployed function uses
  it today. If one ever does, the policy must be updated.

## 5. Legal basis (GDPR)

The policy does not state legal bases per purpose. If Cleffy targets EEA/UK
users, add them (contract for the service; legitimate interests for security,
abuse prevention and error monitoring; legal obligation for billing records).

## 6. Refunds and withdrawal rights

- **Placeholder:** Terms say payments are non-refundable "except where the law
  gives you a right to one", with an error-charge contact. The owner must decide
  the actual refund policy (the billing workstream is adding refund handling).
- **EU/UK consumers** have a 14-day right of withdrawal for digital services
  unless they expressly consent to immediate performance and acknowledge losing
  the right. The Stripe Checkout flow does not currently capture that consent.
  Decide whether to sell to EU/UK consumers and, if so, add the consent step or a
  pro-rata refund policy.

## 7. Cancellation behaviour

- Terms say a cancelled plan "stays active until the end of the period you have
  paid for". That depends on the **Stripe Customer Portal configuration**
  (cancel at period end vs immediately), not on code. Verify both portal configs
  (live `bpc_1U9juu4eZ6RX0W0gPrUkrH6S` and sandbox).
- Account deletion cancels immediately (by design — the account stops existing).
  The deletion dialog says so; confirm no pro-rata refund is owed.
- Downgrade: scores over the new plan's limit become read-only (archived), never
  deleted (`apply_free_tier_archival`), and come back only when the user is on a
  paid plan again (`restore_plan_archived_scores`, run by the Stripe webhook, or
  an Academy owner seating them). **Changed
  2026-10-08:** an earlier draft of the Terms said "until you upgrade again or
  remove others", but the app has no way to make an archived score editable
  short of upgrading — deleting other scores frees room for new uploads, not
  for the archived ones. The Terms now say "until you upgrade again" (and the
  in-app cap notice now says "delete one to make room" instead of suggesting an
  archive action that does not exist). If the business wants "remove others"
  to work, that is a product change (an owner "make editable" action; the
  database already refuses one past the cap), not a wording one. Confirm the
  wording.

## 8. Auto-renewal disclosures

The pricing dialog now says plans renew automatically until cancelled and links
the Terms. Check against automatic-renewal laws in target markets (e.g.
California ARL, FTC negative-option rule, EU/UK): clear pre-purchase disclosure,
affirmative consent, an online cancellation path (exists: Stripe portal), and
renewal reminders for annual plans (Stripe can send these — enable if required).

## 9. Minimum age for self-registration

- **Assumed:** the Terms require users to be "old enough to agree to these terms
  where they live"; there is **no age gate** in sign-up. Decide the threshold
  (13 under COPPA; 13–16 under GDPR Art. 8 depending on country) and whether the
  sign-up form needs an age confirmation.
- **December 2026 update (#382 / #385–#389):** Cleffy replaced the former
  country-and-birthday age screen with a 16+ clickwrap confirmation line
  (`AgreementNote` `attest16` variant) on self sign-up (`/register`),
  non-Share-v2 `/join`, invite acceptance, and guest email upgrade
  (`UpgradeBanner` / `guest-email-confirm`). A new confirmation stores
  `user_metadata.age_gate = { method: "attest_16", at, v: 1 }`; no country or
  birth date is collected at self-registration today. Accounts and guests that
  passed the former screen keep their legacy gate,
  `{ country, min_age, source: "self", v: 1 }`: it is not rewritten, the
  server still accepts it, and a guest upgrade keeps it and asks nothing. The
  Privacy Policy lists that retained country and minimum age separately from
  the 16+ confirmation. Initial account
  creation through OAuth (`google`, `azure`) is exempt from the server check
  (`public.age_gate_problem_on_create`, `20261202120000_signup_attest_16.sql`).
  Teacher-provisioned students (`student-provision`) remain per-country 13–16
  with teacher attestation. **Counsel review needed:** this 16+ clickwrap
  confirmation line (together with the OAuth exemption) is a weaker screen than
  the former screen and must be reviewed alongside R7 below; nothing here is a
  claim of compliance.
- **Share v2 (`VITE_FEATURE_SHARE_V2`, off in production).** The 16+
  confirmation line applies to account creation only: self sign-up, invite
  acceptance and guest upgrade. Link viewers and link guests do not see it. Max
  accepted the risk on 2026-11-13 on condition the documents are transparent
  (D8). **Counsel question (D11, risk R7):** an under-13 can become a link guest
  and type a name. Do the internal-operations exception and a "general audience
  with an optional nickname" reading hold? Mitigations: the name is optional and
  the notice suggests a first name or nickname; no email, contact, profile or
  tracking; owner-chosen idle deletion (7–90 days, default 30); parental
  deletion by email; a plain notice.

## 10. Student (minor) accounts provisioned by teachers

- Teachers create student accounts (`student-provision`): a display name, a
  username/password chosen by the student, or the student's email for an
  invitation, and optionally a **parent's email**. Students are likely children.
- The Terms make the teacher responsible for having authority/consent. Counsel
  must confirm this is sufficient: COPPA (school-authorisation exception — use
  only for the educational purpose, direct notice to schools, parental rights to
  review/delete), FERPA if US schools use it, UK Age Appropriate Design Code,
  GDPR for children.
- Students **cannot delete their own account** (`delete-account` refuses with
  `managed_student`; the UI says to ask the teacher or support). A parent or
  student may ask support directly — define the internal procedure and response
  time for those requests (manual deletion uses the same function logic under
  the teacher, or the admin API).
- When a teacher deletes their account, their provisioned students are deleted
  too (only accounts still flagged `user_type = student` with this
  `teacher_id`). Confirm that is acceptable versus, e.g., notifying parents. The
  markings those students made are emptied first, on every score, as when a
  teacher deletes a single student (see §14).

## 11. AI processing (Anthropic)

- Smart import (`analyze-annotations`) sends a page image plus detected mark
  positions to the Claude API; it is owner-initiated and metered.
- The policy states Anthropic "does not use our requests to train its models"
  under its commercial terms. **Confirm** against the current Anthropic
  commercial terms/DPA, and confirm Anthropic's retention period for API inputs;
  consider whether to state it.
- Scores may contain a student's handwriting; consider whether that changes the
  analysis for minors.

## 12. Retention periods

The policy uses general language ("as long as your account exists", "a limited
period"). Facts from the code, to decide whether to commit to numbers:

- **Support emails** (`support_messages`) are kept indefinitely; nothing deletes
  them. Decide a retention period (and whether account deletion should delete
  messages from that address — it does not today).
- **Rate-limit counters** (`edge_rate_buckets`) are keyed by IP address or
  account id and are never pruned. Recommend a scheduled purge.
- **Erased markings** are tombstoned and kept until the score is deleted
  (`compact_annotation_tombstones` exists but is not scheduled). The policy says
  so.
- **Anonymous guest accounts** are cleaned up by `retention-stale-guests`
  (`20261021120300_retention_jobs.sql`): 90 days without use. With Share v2,
  guests created through a share link follow the idle window each score owner
  chooses (7–90 days, default 30; the longest window across their owners, never
  over 90; `retention_guest_idle_window`), and other guests keep 90 days. The
  server accepts 1–90 days; the UI offers 7, 14, 30, 60 and 90.
- **Share links and invites (Share v2):** a link expires after a time the owner
  chooses (1 hour to 1 year, default 7 days, or never); revoked or expired links
  are deleted 30 days later. Invites expire after 14 days and are deleted 30
  days after they are accepted, cancelled or expire.
- **Backups and logs:** Supabase backup/PITR retention for the plan in use;
  Vercel and Supabase log retention; Sentry event retention. Confirm and
  optionally state.

## 13. Stripe data after account deletion

`delete-account` cancels every subscription and expires open Checkout sessions,
but **does not delete the Stripe Customer** (it keeps email, name, payment
method and invoice history). This was chosen conservatively so refunds,
disputes and tax records keep working. Decide whether deletion should also
delete the Customer or detach payment methods, and confirm the policy's
statement that "Stripe keeps payment and invoice records as the law requires".

## 14. What survives account deletion

- Markings a deleted user drew on **other people's** scores stay on those scores
  with the author cleared (`20261007120600_account_deletion.sql`). The policy and
  deletion dialog say so. Version-history snapshots on others' scores may still
  contain the deleted account's opaque id inside their stored payload.
- **Exception: student accounts.** When a teacher deletes a student, or their own
  account, the markings those students made are emptied on every score, other
  people's and lesson history included, before the student account is deleted. If
  that fails, the student account stays until a retry, and so does the teacher's
  if they were deleting their own.
- Share links a deleted owner created go with their scores.
- Confirm this is acceptable under erasure rights (the content is arguably the
  score owner's, and the id is unlinkable once the account is gone).

## 15. Cookies and device storage

Cleffy stores only what it needs to work: the Supabase session in localStorage,
one first-party cookie (`cleffy-auth-restore`, up to 60 days, refresh token
only) for iOS home-screen sign-in, IndexedDB for offline scores and markings,
preference keys, and the service-worker app cache. No analytics or advertising
cookies, fonts are self-hosted. **Assumed:** this is all "strictly necessary"
and needs no consent banner under ePrivacy/PECR. Confirm, including for Sentry
when enabled (the browser SDK sets no cookies).

**Share v2 (`VITE_FEATURE_SHARE_V2`, off in production).** A signed-out link
viewer stores nothing on the device: the score is held in memory only, with no
session, no service worker, and no attribution or web events. A link guest who
edits gets the normal app storage (session, IndexedDB caches, service worker).

**Sign-out — changed 2026-10-08.** An earlier draft of the Privacy Policy said
markings and changes not yet synced are kept on the device at sign-out. That
was the behaviour before the sync fixes and is no longer true: sign-out now
uploads pending changes first, warns the user about any it could not upload
("Signing out now deletes them from this device for good"), and then removes
the account's markings, unsynced changes, sync watermarks and lesson-history
copies from the device, so the next person on a shared device can neither see
nor upload them. Markings on files opened from the device without uploading
them, and display preferences, stay. The policy's "What Cleffy stores on your
device" section now says this; confirm the wording.

**Teacher-ended sign-in — added 2026-10-10.** When a teacher archives a student
or resets their access, the student's devices are signed out by the server,
not by the student. That sign-out keeps the student's unsynced markings on the
device (stamped with the student's account, so no other account on it can see
or upload them) and uploads them when the same student signs in there again;
clearing them would have deleted a student's practice work without warning,
against the roster's promise that archiving deletes nothing. The "Children and
student accounts" section of the Privacy Policy now says so; confirm the
wording.

## 16. Security and breach notification

The policy promises to notify users of a breach "as the law requires". Confirm
there is an incident-response process and who decides.

## 17. Error monitoring (Sentry), when enabled

- Off unless `VITE_SENTRY_DSN` (web) / `SENTRY_DSN` (Edge Functions) are set.
- Client-side scrubbing drops emails, tokens, URL query strings/fragments, share
  tokens, console breadcrumbs and annotation content; the user is reduced to the
  opaque account id; `sendDefaultPii: false`; no tracing or session replay.
- In the Sentry project settings, also enable **"Prevent Storing of IP
  Addresses"** and server-side data scrubbing, since Sentry can otherwise record
  the reporting client's IP from the connection.

## 18. Copyright, IMSLP and takedowns

- The Terms put responsibility for copyright status on the user and give a
  contact for infringement notices. For US safe harbour (DMCA §512), register a
  designated agent with the US Copyright Office and publish a formal
  notice-and-counter-notice procedure.
- IMSLP: Cleffy fetches IMSLP files server-side and caches public-domain PDFs in
  a shared bucket (`pd-pdfs`). Confirm IMSLP's terms permit this commercial use
  and caching, and the attribution/licence display (scope-imslp workstream).

## 19. Liability, warranties and consumer law

The disclaimers and the 12-months-of-fees liability cap are generic and include a
carve-out for non-excludable liability and consumer statutory rights. Confirm
they are enforceable and appropriately drafted for the target markets.

## 20. Data-subject requests and changes

- Self-serve: display name, password, account deletion (Account page). Everything
  else (access/export, email change, correction, objection) is by email to
  `support@cleffy.io`. Define the procedure and response times (GDPR: one month;
  CCPA: 45 days) and identity verification.
- The documents promise to notify users of significant changes "by email or in
  the app". There is no bulk-email or in-app notice mechanism today; one is needed
  before the first material change.

## 21. Tax

The Terms say price "and any tax" are shown before payment. Confirm Stripe Tax
(or equivalent) is configured for the markets sold into.

## 22. Before publishing

- [ ] Fill §1 entity/address and §2 governing law in `legalContent.ts`.
- [ ] Set `LEGAL_ENTITY.dataRegion` (§3).
- [ ] Name the support-mailbox provider (§4) and sign the DPAs.
- [ ] Decide refunds/withdrawal (§6), cancellation config (§7), age gate (§9).
- [ ] Update `LEGAL_LAST_UPDATED` to the publication date.

## 23. Children under 13 (DRAFT, November 2026)

Nothing here is a statement of compliance. Cleffy must not claim COPPA
compliance or certification anywhere; `src/features/legal/childrenNotice.test.ts`
fails if a legal document, any app source file or the two internal drafts
below make that claim.

What changed in the product copy:

- **December 2026 update (#382 / #385–#389):** Self sign-up (`/register`),
  non-Share-v2 `/join`, invite acceptance, and guest upgrade (`UpgradeBanner` /
  `guest-email-confirm`) use the 16+ confirmation line (`AgreementNote`
  `attest16` variant). A new confirmation stores
  `{ method: "attest_16", at, v: 1 }` with no country or birth date. A legacy
  gate from the former screen, `{ country, min_age, source: "self", v: 1 }`,
  stays on the account or guest as it is; a guest upgrade keeps it and asks
  nothing. The Privacy Policy discloses that retained country and minimum age
  for every account and guest that passed the former screen, whenever it was
  created, so sign-ups made before the 16+ line reaches production are
  covered. Browsers that were refused by the former screen may still hold the old
  `cleffy.ageCheck.refusedAt` marker (see `docs/CHILDREN_DATA_RETENTION.md`).
  OAuth (`google`, `azure`) initial account creation is
  exempt (`public.age_gate_problem_on_create`). Flagged for counsel alongside
  R7: this clickwrap line is a weaker screen than the former screen.
- Teachers see, under the age attestation and on an empty roster, that a
  student under the minimum age can't have an account but can be taught on the
  teacher's own screen.
- Share v2 (`VITE_FEATURE_SHARE_V2`, off) replaced the planned view links.
  While it is off no public page changes. With it on, the Privacy Policy and
  the Children's Privacy Notice describe three paths:
    - **Viewing by link:** no account, nothing asked, nothing stored about the
      viewer, nothing on the device. Vercel (about 1 h) and Supabase (about 7
      days) log the IP. Others see "Anonymous <animal>"; the owner sees a count.
    - **Editing by link:** optional name (the notice suggests a first name or
      nickname), no 16+ confirmation. The guest profile is deleted after the
      owner-chosen idle window (7–90 days, default 30); markings stay.
    - **Invites:** email and invitation kept until accepted or expired (14 days),
      deleted 30 days later. Accepting creates an account, with the 16+
      confirmation line.
    - Link expiry is the owner's choice (1 hour to 1 year, default 7 days, or
      never); revoked or expired links are deleted 30 days later.
- Risk R7: dropping the 16+ confirmation for link guests means an under-13 can
  be one, and the 16+ clickwrap line is a weaker screen for self-registration
  and guest upgrade. See §9 for the mitigations and the counsel question (D11).

New placeholders for counsel:

- Children's Privacy Notice: "DRAFT — awaiting legal review. Not in effect."
- Children's Privacy Notice: "Phone number — Max to supply".
- Children's Privacy Notice, "Opening a shared score by link" (only shown with
  Share v2 on): "Counsel: link guests skip the 16+ confirmation. Confirm the
  internal-operations exception and a general-audience reading with an
  optional nickname hold."
- Children's Privacy Notice, "Children under 13 don't have Cleffy accounts"
  (only shown with `VITE_FEATURE_LESSON_CALL` on): "Counsel to confirm the
  lesson-call wording …". The Privacy Policy's lesson-call text (collection,
  who can see, Cloudflare Realtime TURN, retention) is shown under the same
  flag and needs the same review.
- Children's Privacy Notice: "Counsel to confirm the internal-operations basis
  (16 CFR 312.5(c)(7)) and the notice contents (312.4(d))."
- Privacy Policy, "Children and student accounts": "DRAFT — under-13 wording
  awaiting legal review."
- Terms, "Teachers and student accounts": "DRAFT — teacher clause awaiting
  legal review."

Internal drafts for counsel (not published):

- `docs/CHILDREN_DATA_RETENTION.md` — written retention policy, in the shape of
  16 CFR 312.10.
- `docs/INFORMATION_SECURITY_PROGRAM.md` — written security program, in the
  shape of 16 CFR 312.8(b).

Versions (`LEGAL_DOCUMENTS_ARE_DRAFTS = false`, unsuffixed stamps): the Privacy
Policy and Terms of Service are `2026-12-26` (`26 December 2026`), the
Children's Privacy Notice is `2026-12-03` (`3 December 2026`), the Refund Policy
is `2026-12-15` (`15 December 2026`), and the Copyright and Content Policy stays
`2026-10-20` (`20 October 2026`).

The 26 December 2026 change to the Privacy Policy and the Terms: when a teacher
deletes a student, or their own account, the markings those students made are
removed from every score, not only from that teacher's.

Share v2 versions (D12): a build with `VITE_FEATURE_SHARE_V2` on shows the
Privacy Policy as `2026-12-26` (`26 December 2026`) and the Children's Privacy
Notice as `2026-12-03` (`3 December 2026`) (`SHARE_V2_LEGAL_VERSIONS` in
`src/features/legal/legalVersions.ts`, mirrored in
`supabase/functions/_shared/legalVersions.ts`). Nothing asks anyone to agree
again. The server records only the Terms and Refund Policy versions, which the
flag does not change.

Lesson call versions: a build with `VITE_FEATURE_LESSON_CALL` on shows the
Privacy Policy as `2026-12-26` (`26 December 2026`) and the Children's Privacy
Notice as `2026-12-21` (`21 December 2026`) (`LESSON_CALL_LEGAL_VERSIONS`), and
these win over the Share v2 stamps when both flags are on. The Edge Function
mirror is unchanged, for the same reason as Share v2.
