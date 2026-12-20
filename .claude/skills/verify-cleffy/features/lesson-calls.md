# Lesson calls

Check **Lesson call** on a Teacher-plan owner’s score and its absence for Free owners and members. Check that a member sees no invitation while the teacher is not calling.

## Sub-features

- `src/features/call` holds the header entry point (`LessonCallButton.tsx`): **Lesson call** for a score's owner on the Teacher or Academy plan, **Join call** and its notice for the picked student while the teacher's call to them runs. It also holds the call presence and call hooks behind it.
- `src/features/viewer` renders the button in the score header and the student's notice over the score.
- Everything is behind the `lessonCall` build flag (`VITE_FEATURE_LESSON_CALL`). With it off the header has no call button and no call channel opens.

## How to get to it (user POV)

A teacher on the Teacher or Academy plan opens a score they own. **Lesson call**, with a video icon, sits in the score header's action row beside **Full screen**. Pressing it opens the **Lesson call** sheet, which offers **Call <student>** on a student's copy. Only the student being called sees **Join call** in the header and a notice such as **Ana started a lesson call** over the score. Both disappear when the student joins or the teacher ends the call. Free and Personal owners, other members and link guests see no call button.

## Driving it with verify-cleffy

### Preconditions

The lane builds with lesson calls off. Before `npm run qa:boot`, turn the build flag on for the dev server from the repo root: `printf 'VITE_FEATURE_LESSON_CALL=1\n' >> .env.development.local` (git ignores the file). If the lane is already up, run `npm run qa:boot` again so Vite restarts with it. Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use the [skill’s sign-in steps](../SKILL.md#drive) at `http://127.0.0.1:5173` with the seed password from **Seeded states** in `docs/qa-lane.md`, in a fresh desktop Chromium context (1280 × 800) per account. `qa-gift@cleffy.test` has Teacher access; `qa-new@cleffy.test` is on the Free plan.

### Playwright steps

1. Sign in as `qa-gift@cleffy.test` and wait for `/library`. Call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')` and wait for `/doc/<id>`. Wait for **Share** in the header, then check `page.getByRole('button', { name: 'Lesson call' })` is visible. Press it: the **Lesson call** dialog opens and reads **Open a student’s copy of this score to call them.** Press Escape and the dialog closes. Save this score’s URL. Without starting a call, follow the [sharing and moderation](sharing-and-moderation.md#playwright-steps) invite steps. Click **Share**, then **Create link & copy** in **Share this score**. Save the teacher’s `/join/<token>` link from the dialog.
2. In a new context, sign in as `qa-new@cleffy.test`, upload `e2e-fixtures/test-score.pdf` the same way and wait for **Share**. Check the header has no button named `Lesson call`. Click **Share**, then **Create link & copy** in **Share this score**, and read the link from the dialog.
3. In the `qa-gift` context, open the link from step 2. A signed-in account joins without a name; wait for `/doc/<id>` and the score title in the header. Check the header has no button named `Lesson call` and none named `Join call`.
4. In the signed-in `qa-new` context, open the teacher’s link from step 1. Wait for the teacher’s exact `/doc/<id>` URL, the score title and **Sharing** in the header to confirm membership. With no call running, check that `page.getByRole('button', { name: 'Join call' })` and `page.getByText(/started a lesson call/)` both have a count of zero.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the header before each screenshot: capture `before.png` after step 2's upload (`qa-new`, no button) and `after.png` after step 1 (`qa-gift`, **Lesson call** showing). Record the document URLs and `Lesson call` visibility for steps 1–3 in `result.json` (expected `true`, `false`, `false`). For step 4, save the settled member view as `member.png` and record `memberScoreUrl`, `joinCallCount` and `callStartedNoticeCount`. The URL must match step 1 and both counts must be zero.

## Gotchas

Without the build flag no account sees **Lesson call**, so a missing button on step 1 first means checking `.env.development.local` and that Vite was restarted. The seed has no provisioned student, so **Call <student>**, **Join call**, the student's notice and a connected call (`In call · 2`) need a human check on a build with lesson calls on and `LESSON_CALL_ENABLED=1` for the Edge Functions. `qa-new` holds 3 cloud scores at most; if its upload is refused with **You have reached your 3 free cloud scores**, open one of its scores instead. Remove the `VITE_FEATURE_LESSON_CALL=1` line from `.env.development.local` when done.
