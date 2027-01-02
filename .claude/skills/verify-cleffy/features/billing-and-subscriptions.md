# Billing and subscriptions

Read the seeded plan badge, open the pricing dialog and check the public cancel page.

## Sub-features

- `src/features/billing` covers plans, the pricing dialog, checkout review, the plan badge, limits and cancel.
- `supabase/functions/access-grant` creates, lists, and revokes free-access grants for the CRM and queues invite emails.
- `supabase/functions/billing-cancel` emails a cancel link from the cancel page.
- `supabase/functions/billing-mail-outbox` sends billing emails from the outbox.
- `supabase/functions/stripe-checkout` starts a purchase from the pricing dialog.
- `supabase/functions/stripe-portal` opens subscription management in the Stripe portal.
- `supabase/functions/stripe-webhook` applies the plan changes Stripe reports.

## How to get to it (user POV)

After sign-in, the account menu shows the plan badge. **Account** opens `/account`, which shows the current plan and **Upgrade** or **Change plan**. `/settings` redirects to `/account` and keeps the query string Stripe used to send people back. Signed out, `/cancel` asks for the account email.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173` and the seed password from **Seeded states** in `docs/qa-lane.md`.

### Playwright steps

1. Sign in as `qa-subscribed@cleffy.test`. Open **Account menu (qa-subscribed@cleffy.test)** and check that the badge reads **Personal**.
2. Sign in as `qa-lapsed@cleffy.test`. Open the account menu and check that the badge reads **Free**.
3. Signed out, `/cancel` shows `Cancel your subscription` and the `Email me a cancel link` button.
4. Sign in as `qa-new@cleffy.test`, open **Account** and click **Upgrade**. The pricing dialog opens and lists the plans.
5. Sign in as `qa-subscribed@cleffy.test` and open `/account`. The plan reads **Personal**. Open `/settings` and check that the address becomes `/account`.
6. Sign in as `qa-gift@cleffy.test`. Open **Account menu (qa-gift@cleffy.test)** and check that the badge reads **Teacher**.
7. Sign in as `qa-gift-ending@cleffy.test`. In the banner, click **Keep Teacher**. A panel titled **Keep Teacher** opens with a **Monthly** / **Yearly** choice, a `Today` row showing `$0`, a row naming the end date and the monthly price, the line `Your free time runs to the end. No extra 14-day trial, since you've had the free months.` and a **Continue to payment** button. The panel has no card field. Do not click **Continue to payment**.

For `billing-cancel`, `OPTIONS` on the function answers 2xx. Run this probe and check that the printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'billing-cancel %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/billing-cancel"
```

For `billing-mail-outbox`, `GET` on the function answers `405`, which shows it loaded. It takes only a POST that carries its secret.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'billing-mail-outbox %{http_code}\n' -X GET "$functions_url/functions/v1/billing-mail-outbox"
```

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the menu, the cancel page and the pricing dialog before capturing `before.png` and `after.png`. Record multistep drives on video and close each context to finish recording. Save the badge text, the `/account` plan, the `/settings` redirect, the dialog plan names and the probe statuses in the relevant scenario’s `result.json`.

## Gotchas

Never click **Continue to payment** in this lane. Opening the **Keep Teacher** panel makes no network call. Skip the seeded invite preview until the `/gift` page ships.

Stripe checkout, the Stripe portal, cancellation through Stripe, webhook events and billing mail need a human check. The seeded plan badges, the pricing list and the cancel page are what the lane can check. Do not click **Email me a cancel link** on a lane run. That click asks the app to send mail. The button stays disabled, and so not fully opaque, until an email is typed. Settle the heading **Cancel your subscription**, not the button.
