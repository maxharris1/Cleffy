# Classroom and students

Open a teacher’s roster, then the signed-out student sign-in and claim forms.

## Sub-features

- `src/features/roster` lists a teacher’s students at `/students` and assigns scores.
- `src/features/student` covers student sign-in at `/student`, claim, welcome and assignments.
- `supabase/functions/student-provision` creates student accounts from `/students`.
- `supabase/functions/student-login` signs a student in at `/student`.
- `supabase/functions/student-claim` claims an account at `/student/claim`.
- `supabase/functions/call-ice` gives a lesson call's owner or named student short-lived ICE servers.
- `supabase/functions/district-retention-notices` sends scheduled data-retention notices to districts.

## How to get to it (user POV)

A teacher opens **Students**, or goes straight to `/students`, to see the roster and add a student. A student opens `/student` to sign in. **Have a setup code from your teacher?** goes to `/student/claim`. A finished sign-in or claim opens `/assignments`. An email invite lands on `/student/welcome`, which continues to `/assignments`. Those routes are not extra area-map rows.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173` and the seed password from **Seeded states** in `docs/qa-lane.md`. The seed has no provisioned student.

### Playwright steps

1. Sign in as `qa-subscribed@cleffy.test` and open `/students`. The page loads, with the **Students** heading, or it names the plan it needs. On the Personal seed that name is **Your plan doesn’t include students**. Adding a student works, or the same page names that plan.
2. In a signed-out context, open `/student` and check the student sign-in form: **Username or email**, **Password** and **Open my music**. Submit a made-up username and password. The page shows a sign-in error, not a crash.
3. Signed out, open `/student/claim` and check that the form is there (**Set up your account**). Stop there. The seed cannot complete a claim, so do not expect `/student/welcome` or `/assignments`.

For `district-retention-notices`, `OPTIONS` on the function answers 2xx. Run this probe and check that the printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'district-retention-notices %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/district-retention-notices"
```

For `call-ice`, `GET` on the function answers `404` while `LESSON_CALL_ENABLED` is unset. Run this probe and check that the printed status is 404.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'call-ice %{http_code}\n' -X GET "$functions_url/functions/v1/call-ice"
```

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle each page before capturing `before.png` and `after.png`. Record the sign-in attempt on video and close the context to finish recording. Save the roster heading or plan notice, the sign-in error text, whether the claim form rendered, and the probe status in the relevant scenario’s `result.json`.

## Gotchas

The scheduled retention mail needs a human check. A real `call-ice` answer needs lesson calls switched on and a Teacher or Academy owner, which the lane does not have. The probe only shows that the handler answers preflight. A full claim, welcome and assignments path needs a teacher with a provisioned student, which the seed does not create. `qa-subscribed` is the Personal plan, so the roster names the plan instead of adding a student.
