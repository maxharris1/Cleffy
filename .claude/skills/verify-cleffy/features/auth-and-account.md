# Authentication and account

Check registration and login, read the plan on a lapsed account, and verify that a deleted account can no longer sign in.

## Sub-features

- `src/features/auth` covers registration, age checks, login, password recovery and update, and auth callbacks.
- `src/features/account` shows the profile, plan, offline storage and account deletion controls.
- `supabase/functions/delete-account` handles confirmed account deletion.
- `supabase/functions/guest-email-start` checks Turnstile and sends a guest an email verification code.
- `supabase/functions/guest-email-confirm` verifies the code so the guest can keep their work.
- `supabase/functions/resend-inbound` handles inbound email from Resend.
- `supabase/functions/admin-alerts` emails the operator when a demo is tried or a teacher account is created.

## How to get to it (user POV)

Choose **Log in** or **Start free** on the home page. After login, open the account menu and choose **Account** to see the signed-in email, plan and deletion controls.

## Driving it with verify-cleffy

### Preconditions

Use Factory’s assigned `CLEFFY_QA_MODE` for [boot, doctor and recovery](../SKILL.md#launch). Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor` before any drive, including the phone check. Never switch modes on failure.

For the seeded steps, use a fresh Chromium context per scenario at `http://127.0.0.1:5173` and the seed password from **Seeded states** in `docs/qa-lane.md`. Start with the empty `qa-new` account for the login example. Reserve deletion for the end of a disposable lane run that will be rebooted with a fresh seed.

### Playwright steps

1. Set `CLEFFY_QA_EVIDENCE_DIR` to the sign-in scenario folder and run `node scripts/qa/drive-example.mjs`. It logs in as `qa-new@cleffy.test`, waits for `/library` and checks **Account menu (qa-new@cleffy.test)** and **Für Elise**. **No scores yet** is what that library shows after the starter is deleted, including after a reload.
2. In a signed-out context visit `/register`. Check **Create account** for the email field, **Email me a code**, and **Continue with Google**. After a code is sent, check the code field. **Use a password instead** shows the password field and a control to reveal it, and does not ask for the password a second time. Read the 6-digit code from the local mail catcher (Mailpit) and enter it. The message is the magic-link template, which includes `{{ .Token }}`.
3. Sign in as `qa-lapsed@cleffy.test`, open the account menu and choose **Account**. At `/account`, read the displayed email and verify the current plan is **Free**.
4. On the disposable lane only, sign in as `qa-new`, open `/account` and click **Delete account…**. In **Delete your account?**, type `DELETE` in **Type DELETE to confirm**, fill **Your password** and click **Delete my account**. Wait for `/account-deleted` and **Your account is deleted**. In a fresh signed-out context, try the same credentials at `/login`. Verify the browser stays on `/login` and the form shows **Email or password is incorrect.**

For the three mail functions, run this local probe from the QA lane. Check that each printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
for name in guest-email-start guest-email-confirm resend-inbound; do
    curl -sS --max-time 10 -o /dev/null -w "$name %{http_code}\n" -X OPTIONS "$functions_url/functions/v1/$name"
done
```

#### Late sign-in on a phone

The script builds the real app and drives its callback and router in a separate loopback preview. Playwright controls the clock and supplies a synthetic session, delayed user lookup and Library responses. This checks browser timing only. Email delivery, live identity providers and backend behavior remain unverified.

After boot, run from the test checkout root. Use the mode in Factory’s assigned commands (`non-ai` in this example). The script uses the lane’s Chromium and a fresh, empty private directory for each run.

```sh
(
    set -e
    export CLEFFY_QA_MODE=non-ai
    npm run qa:doctor
    browser=${CLEFFY_UI_CHROMIUM:-$(node -p "require('playwright').chromium.executablePath()")}
    test -x "$browser" || { echo "BLOCKED. Missing lane Chromium"; exit 1; }
    umask 077
    root=${CLEFFY_QA_EVIDENCE_DIR:-/tmp/cleffy-qa-evidence}
    mkdir -p "$root"
    dir=$(mktemp -d "$root/late-signin.XXXXXX")
    CLEFFY_UI_CHROMIUM="$browser" CLEFFY_QA_EVIDENCE_DIR="$dir" node scripts/qa/check-late-signin.mjs
)
```

Inspect both 390×844 cases in the printed directory. Leave **Back to log in** untouched.

- **Late (`late/`)** — At 8000 ms, `/auth/callback` shows **Sign-in didn't complete** and **Back to log in** points to `/login`. Check `recoveryMs` is `8000`. At 8100 ms, the session arrives and the app opens `/library` without a click.
- **Early control (`early/`)** — At 7990 ms, **Signing you in…** goes straight to Library when the session arrives. Check `recoveryMs` is `null` so even a flash of recovery would fail.

In both cases, check **Library**, **No scores yet** and an actionable account menu on arrival and 15 seconds later. Only the early pending screen should show a spinner. Check `documentWidth` equals `width` (390) throughout.

### Proof

For the phone check, keep each case’s masked `before.png`, `after.png`, `later.png` and `result.json` with timings, dimensions, loading state and paths only. Never include email, credentials or raw callback URLs. Missing setup or evidence is **BLOCKED**. After a failure follow [Doctor](../SKILL.md#doctor) in the assigned mode and report product defects separately.

For the automated control, run `npm run test -- --maxWorkers=2 tests/qa/lateSigninBrowser.test.ts` with the same mode and Chromium. It deletes its temporary evidence. A pass or skip cannot replace the QA capture.

For the seeded steps, use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before capturing `before.png` and `after.png`. Record multistep drives on video and close each context to finish recording. Save the observed routes, email, plan, deletion heading, rejected login message and probe statuses in the relevant scenario’s `result.json`.

## Gotchas

- Signup confirmation and password-reset emails need a human check, including following the delivered links. For guest email, a human must complete Turnstile, receive the code and enter it. Inbound delivery through Resend also needs a human check. The local probes establish that each handler answers preflight.
- A new browser context preserves server-side account deletion. Reboot with a fresh seed before the next drive that needs `qa-new`.
