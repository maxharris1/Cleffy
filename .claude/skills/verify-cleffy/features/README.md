# Verify-cleffy journeys

Eleven journeys cover the directories under `src/`, `src/features/` and `supabase/functions/`.

## Baseline

Follow [Launch](../SKILL.md#launch) and [Doctor](../SKILL.md#doctor) before any journey. The app is `http://127.0.0.1:5173`. Seeded accounts are in **Seeded states** in `docs/qa-lane.md`. Wait for `READY` from `npm run qa:boot` and `OK` from `npm run qa:doctor`. Use a fresh Chromium context per scenario.

## Journeys

1. [app-shell](./app-shell.md)
2. [landing-and-demo](./landing-and-demo.md)
3. [auth-and-account](./auth-and-account.md)
4. [library-and-imslp](./library-and-imslp.md)
5. [viewer-and-markup](./viewer-and-markup.md)
6. [score-analysis-and-playback](./score-analysis-and-playback.md)
7. [sharing-and-moderation](./sharing-and-moderation.md)
8. [billing-and-subscriptions](./billing-and-subscriptions.md)
9. [classroom-and-students](./classroom-and-students.md)
10. [free-access](./free-access.md)
11. [lesson-calls](./lesson-calls.md)

## Area map

Each row is one immediate child directory of `src/`, `src/features/` or `supabase/functions/`. `supabase/functions/_shared` is not a row.

| Area | Journey | Smoke check |
| --- | --- | --- |
| `src/app` | [app-shell](./app-shell.md) | Signed out, `/` shows the landing page. In a browser tab, `/library` redirects to `/`. In an installed Home Screen app, `/library` redirects to `/login?next=%2Flibrary`. Signed in as `qa-new`, `/library` shows `Für Elise`. An unknown path such as `/no-such-page` shows the not-found page. |
| `src/assets` | [app-shell](./app-shell.md) | `npm run build` passes. The after screenshot of any journey shows the app's fonts, not a fallback serif. |
| `src/features` | [app-shell](./app-shell.md) | Drive the row of each changed `src/features/<name>` folder. |
| `src/lib` | [app-shell](./app-shell.md) | Signed in as `qa-new`, upload a score; it opens at `/doc/<id>` and its page renders. |
| `src/state` | [app-shell](./app-shell.md) | Signed in as `qa-one-score`, the library lists `Satie — Gymnopédie No. 1`; open it and go back, and the library still lists it. |
| `src/sync` | [app-shell](./app-shell.md) | Signed in as `qa-new`, upload a score, draw one stroke on its page, reload; the stroke is still there. |
| `src/test` | [app-shell](./app-shell.md) | `npm run test` passes. |
| `src/types` | [app-shell](./app-shell.md) | `npm run typecheck` passes. |
| `src/ui` | [app-shell](./app-shell.md) | Signed in as `qa-new`, the library shows `Für Elise`; open `Account menu (qa-new@cleffy.test)` and the menu lists the email; press Escape and it closes. |
| `src/features/account` | [auth-and-account](./auth-and-account.md) | Signed in as `qa-lapsed`, open `/account`; it shows the email and the Free plan. Deleting the account is driven only with `qa-new` on a lane you will reboot. |
| `src/features/auth` | [auth-and-account](./auth-and-account.md) | Log in as `qa-new` with `node scripts/qa/drive-example.mjs`. `/register` shows its form. Needs a human check for the confirmation and reset emails. |
| `src/features/billing` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Signed in as `qa-subscribed`, the account menu shows `Personal`; signed in as `qa-lapsed`, it shows `Free`. Needs a human check for Stripe checkout and the Stripe portal. |
| `src/features/call` | [lesson-calls](./lesson-calls.md) | Run `npm run test -- --maxWorkers=2 src/features/call` to check the call hooks and the header button. On a lane booted with `VITE_FEATURE_LESSON_CALL=1`, signed in as `qa-gift`, upload a score; its header shows `Lesson call`. Signed in as `qa-new`, an uploaded score's header shows none. With `LESSON_CALL_ENABLED=1` too, `qa-gift` presses `Start call` on a student's page, that student presses `Join call` on `/assignments`, and both windows show the other's video. |
| `src/features/demo` | [landing-and-demo](./landing-and-demo.md) | Signed out, open `/try`; the demo score renders and the page can be marked up. |
| `src/features/export` | [viewer-and-markup](./viewer-and-markup.md) | Signed in as `qa-new`, upload a score, open the Export menu and export a PDF; the download event fires with a `.pdf` file. |
| `src/features/fingering` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: suggestions read the scanned notes, and a lane cannot scan a score (see What cannot be driven). In a lane, signed in as `qa-new` with an uploaded score, the viewer opens without an error. |
| `src/features/import` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: the lane build leaves smart import off, so the viewer offers no scan (see What cannot be driven). In a lane, signed in as `qa-new` with an uploaded score, the viewer opens without an error. |
| `src/features/imslp` | [library-and-imslp](./library-and-imslp.md) | Signed in as `qa-new`, open `/search` and search `Satie`; results or a clear error message appear. The lane reaches the real IMSLP, so a network block is reported, not counted as a failure. |
| `src/features/install` | [app-shell](./app-shell.md) | Signed in as `qa-new` at a phone viewport (390x844), the library loads and any home-screen banner can be dismissed. Real installation needs a human check. |
| `src/features/legal` | [landing-and-demo](./landing-and-demo.md) | Signed out, open `/privacy`, `/terms` and `/copyright`; each shows its heading. |
| `src/features/library` | [library-and-imslp](./library-and-imslp.md) | Signed in as `qa-new`, the library shows `Für Elise`; upload a score and it appears in the library beside it. |
| `src/features/marketing` | [landing-and-demo](./landing-and-demo.md) | Signed out, `/` shows the hero with the `Try it now` button; `/no-such-page` shows the not-found page. |
| `src/features/moderation` | [sharing-and-moderation](./sharing-and-moderation.md) | Signed out, `/report` shows the report form. No seeded account is an admin, so `/admin/reports` needs a human check. |
| `src/features/notes` | [viewer-and-markup](./viewer-and-markup.md) | Signed in as `qa-new`, upload a score, open the notes panel, type a note, click **Save**, reload; the note is still there. |
| `src/features/playback` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: playback reads the scanned notes. In a lane, signed in as `qa-new` with an uploaded score, the viewer opens without an error. |
| `src/features/roster` | [classroom-and-students](./classroom-and-students.md) | Signed in as `qa-subscribed`, open `/students`; the page loads or names the plan it needs. |
| `src/features/share` | [sharing-and-moderation](./sharing-and-moderation.md) | Signed in as `qa-new`, upload a score, open the share dialog and create a link; open the link in a second, signed-out context, fill `input#name`, click **Join**, and wait for `/doc/<id>` so the score renders. |
| `src/features/student` | [classroom-and-students](./classroom-and-students.md) | Signed out, `/student` shows the student sign-in form. A full student journey needs a teacher with a provisioned student, which the seed does not create. |
| `src/features/viewer` | [viewer-and-markup](./viewer-and-markup.md) | Signed in as `qa-new`, upload a score; `/doc/<id>` renders page 1 and the layout menu opens. |
| `supabase/functions/access-grant` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: it is called by the CRM with its secret and queues invite mail through Resend. In a lane, `DELETE` on the function answers `405`, which shows it loaded; it takes only a GET or POST that carries its secret. |
| `supabase/functions/access-grant-accept` | [free-access](./free-access.md) | Needs a human check until the /gift page lands. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/admin-alerts` | [auth-and-account](./auth-and-account.md) | Needs a human check: it sends the operator's alert mail through Resend. In a lane, `GET` on the function answers `405`, which shows it loaded; it takes only a POST that carries its secret. |
| `supabase/functions/analyze-annotations` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: it calls Anthropic on a scanned page. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/analyze-notes` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: it needs a scanned score. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/billing-cancel` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: the cancel link arrives by email and cancelling calls Stripe. In a lane, signed out, `/cancel` shows `Cancel your subscription` and the `Email me a cancel link` button, and `OPTIONS` on the function answers 2xx. |
| `supabase/functions/billing-mail-outbox` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: it sends mail through Resend. In a lane, `GET` on the function answers `405`, which shows it loaded; it takes only a POST that carries its secret. |
| `supabase/functions/call-ice` | [classroom-and-students](./classroom-and-students.md) | Needs a human check on a build with lesson calls on: a teacher's call gets TURN servers. In a lane `LESSON_CALL_ENABLED` is unset, so `GET` on the function answers `404`. |
| `supabase/functions/content-moderation` | [sharing-and-moderation](./sharing-and-moderation.md) | Needs a human check: a moderator restricts or removes a score, lifts a takedown, or rejects a report, and no seeded account is a moderator. |
| `supabase/functions/content-notices` | [sharing-and-moderation](./sharing-and-moderation.md) | Needs a human check: it sends mail. In a lane, `GET` on the function answers `405`, which shows it loaded; it takes only a POST that carries its secret. |
| `supabase/functions/content-report` | [sharing-and-moderation](./sharing-and-moderation.md) | Signed out, fill and submit the report form; it shows its confirmation. |
| `supabase/functions/delete-account` | [auth-and-account](./auth-and-account.md) | Signed in as `qa-new` on a lane you will reboot, delete the account; the app lands on `/account-deleted` and logging in again fails. |
| `supabase/functions/district-retention-notices` | [classroom-and-students](./classroom-and-students.md) | Needs a human check: a scheduled job that sends mail. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/guest-email-confirm` | [auth-and-account](./auth-and-account.md) | Needs a human check: the link arrives by real email. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/guest-email-start` | [auth-and-account](./auth-and-account.md) | Needs a human check: it sends mail and checks Turnstile. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/imslp-download` | [library-and-imslp](./library-and-imslp.md) | Signed in as `qa-new`, add a result from `/search`; the score appears in the library. A network block to IMSLP is reported, not counted as a failure. |
| `supabase/functions/imslp-search` | [library-and-imslp](./library-and-imslp.md) | `npm run qa:doctor` checks that `OPTIONS` on the function answers 2xx. Signed in as `qa-new`, search `Satie` at `/search`; results or a clear error appear. |
| `supabase/functions/imslp-sync` | [library-and-imslp](./library-and-imslp.md) | In a lane, `OPTIONS` on the function answers 2xx. Its full sync needs a human check. |
| `supabase/functions/imslp-work` | [library-and-imslp](./library-and-imslp.md) | Signed in as `qa-new`, open a work from `/search` results; its files list appears. |
| `supabase/functions/resend-inbound` | [auth-and-account](./auth-and-account.md) | Needs a human check: it receives real email. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/score-analyze` | [score-analysis-and-playback](./score-analysis-and-playback.md) | Needs a human check: a lane runs no OMR service and its build leaves play-along off, so the app offers no scan. In a lane, `OPTIONS` on the function answers 2xx. |
| `supabase/functions/share-invite` | [sharing-and-moderation](./sharing-and-moderation.md) | Needs a human check on a build with Share v2 on: the invite arrives by email. In a lane Share v2 is off, so `GET` on the function answers `404`. |
| `supabase/functions/share-invite-accept` | [sharing-and-moderation](./sharing-and-moderation.md) | Needs a human check on a build with Share v2 on: the invite link arrives by email. In a lane Share v2 is off, so `/invite` shows `This link isn't available.`, and `GET` on the function answers `404`. |
| `supabase/functions/share-session` | [sharing-and-moderation](./sharing-and-moderation.md) | Needs a human check on a build with Share v2 on. In a lane Share v2 is off, so `GET` on the function answers `404`; the `src/features/share` row drives the `/join/<token>` links the lane uses. |
| `supabase/functions/stripe-checkout` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: it opens Stripe checkout. In a lane, signed in as `qa-new`, the pricing dialog opens and lists the plans. |
| `supabase/functions/stripe-portal` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: it opens the Stripe portal. In a lane, signed in as `qa-subscribed`, `/account` shows the Personal plan. |
| `supabase/functions/stripe-webhook` | [billing-and-subscriptions](./billing-and-subscriptions.md) | Needs a human check: only Stripe sends its events. In a lane, signed in as `qa-subscribed` and `qa-lapsed`, the account menu shows `Personal` and `Free`. |
| `supabase/functions/student-claim` | [classroom-and-students](./classroom-and-students.md) | Signed out, `/student/claim` shows its form. A full claim needs a provisioned student, which the seed does not create. |
| `supabase/functions/student-login` | [classroom-and-students](./classroom-and-students.md) | Signed out, submit `/student` with a made-up username and password; it shows a sign-in error, not a crash. |
| `supabase/functions/student-provision` | [classroom-and-students](./classroom-and-students.md) | Signed in as `qa-subscribed`, open `/students`; adding a student works or names the plan it needs. |
