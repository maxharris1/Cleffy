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

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173` and the seed password from **Seeded states** in `docs/qa-lane.md`. Start with the empty `qa-new` account for the login example. Reserve deletion for the end of a disposable lane run that will be rebooted with a fresh seed.

### Playwright steps

1. Set `CLEFFY_QA_EVIDENCE_DIR` to the sign-in scenario folder. Copy `scripts/qa/drive-example.mjs` into `scripts/qa/scratch/` and settle `getByRole('link', { name: 'Für Elise (Beethoven, Ludwig van)' })` instead of `getByText('Für Elise')`. The committed script matches the cover and the link and exits 1. The copy logs in as `qa-new@cleffy.test`, waits for `/library`, and checks **Account menu (qa-new@cleffy.test)** and that link. **No scores yet** is what that library shows after the starter is deleted, including after a reload.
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

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before capturing `before.png` and `after.png`. Record multistep drives on video and close each context to finish recording. Save the observed routes, email, plan, deletion heading, rejected login message and probe statuses in the relevant scenario’s `result.json`.

## Gotchas

- Signup confirmation and password-reset emails need a human check, including following the delivered links. For guest email, a human must complete Turnstile, receive the code and enter it. Inbound delivery through Resend also needs a human check. The local probes establish that each handler answers preflight.
- A new browser context preserves server-side account deletion. Reboot with a fresh seed before the next drive that needs `qa-new`.
