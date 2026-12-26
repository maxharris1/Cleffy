# Sharing and moderation

Create a join link for an uploaded score, join it signed out by entering a name, and submit the public report form.

## Sub-features

- `src/features/share` creates share links, the join page at `/join/:token`, live sessions at `/s` and invites at `/invite`.
- `src/features/moderation` shows the report form at `/report` and the admin queue at `/admin/reports`.
- `supabase/functions/share-invite` invites someone to a score by email.
- `supabase/functions/share-invite-accept` accepts an invite at `/invite`.
- `supabase/functions/share-session` serves Share v2 links at `/s`.
- `supabase/functions/content-report` accepts the form submitted at `/report`.
- `supabase/functions/content-moderation` lets a moderator restrict or remove a score, lift a takedown, or reject a report.
- `supabase/functions/content-notices` sends notices to the owner of reported content.

## How to get to it (user POV)

Sign in, upload a score and open it. **Share** on the viewer opens **Share this score**. Creating a link gives a `/join/:token` address. A signed-out visitor enters **Your name**, clicks **Join**, and reaches the score. `/report` is public. With Share v2 off, `/s` and `/invite` render the unavailable link.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173`. Sign in as `qa-new@cleffy.test` with the seed password from **Seeded states** in `docs/qa-lane.md`. The lane leaves Share v2 off.

### Playwright steps

1. As `qa-new`, upload a score with `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')`. Wait for `/doc/<id>`. Click **Share**, then **Create link & copy** in **Share this score**. The dialog shows the URL and copies it. Open that URL in a second, signed-out context. Wait for `input#name`, fill **Your name**, click **Join**, and wait for `/doc/<id>`. Check that the score renders.
2. This step drives `content-report`. In a signed-out context, open `/report` and check the **Report content** heading. Leave **Copyright infringement** selected. Fill **Link to the score** with the join link, **The copyrighted work**, **How the score infringes it**, **Your name**, **Your email**, **Postal address** and **Phone**. Tick both statements, type a signature in **Signature: type your full name** and click **Send report**. The page shows **Report received**.
3. Signed out, `/invite` shows `This link isn't available.`

For `share-invite`, `share-invite-accept` and `share-session`, `GET` on the function answers `404`. Run this probe and check that each printed status is 404.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
for name in share-invite share-invite-accept share-session; do
    curl -sS --max-time 10 -o /dev/null -w "$name %{http_code}\n" -X GET "$functions_url/functions/v1/$name"
done
```

For `content-notices`, `GET` on the function answers `405`, which shows it loaded. It takes only a POST that carries its secret.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'content-notices %{http_code}\n' -X GET "$functions_url/functions/v1/content-notices"
```

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before capturing `before.png` and `after.png`. Record the share and report drives on video and close each context to finish recording. Save the join URL, whether the signed-out score rendered, the report heading, the `/invite` text and the probe statuses in the relevant scenario’s `result.json`.

## Gotchas

`qa-new` holds 3 cloud scores. If this journey’s upload is refused with **You have reached your 3 free cloud scores**, open one of those scores and continue from **Share**.

Email invites, `/s` and `/invite` on a build with Share v2 on need a human check. The lane’s `/invite` check is the unavailable page, not a real invite. `/admin/reports` needs a human check because no seeded account is an admin. Moderator actions through `content-moderation` need a human check, because no seeded account is a moderator. The public report form is `content-report` coverage. Moderation mail needs a human check.
