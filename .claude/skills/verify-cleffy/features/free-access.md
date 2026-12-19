# Free access

Open a teacher’s free-access invite, check the invalid-link screen, the signed-out valid invite view, the 16-or-older note and password check, the wrong-account screen, and the return to `/gift` after **Sign in**, then create an account from the seeded invite as the last step and check the account keeps Teacher after a reload.

## Sub-features

- `src/features/billing/GiftPage.tsx` is the public page at `/gift`.
- `src/features/billing/giftApi.ts` exports `previewGift` and `acceptGift`.
- `src/features/billing/giftPending.ts` keeps the pending invite token in `sessionStorage` (`cleffy:gift-pending`) through sign-in, for 30 minutes.
- `supabase/functions/access-grant-accept` handles invite previews and acceptances.

## How to get to it (user POV)

Max sends the teacher a link to `/gift#<token>`. The teacher can open it while signed out. Keep the token in the URL fragment, never in the query string.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh signed-out Chromium context for each scenario at `http://127.0.0.1:5173`.

### Playwright steps

1. Open `/gift#not-a-real-token` at 390x844 and again at 1280x800. At each viewport, wait for the heading and check all of the following.
   - The heading is visible via `page.getByRole('heading', { name: 'This invite is no longer active.', exact: true })`.
   - The **Sign in** button is visible via `page.getByRole('button', { name: 'Sign in', exact: true })`.
   - The note is visible via `page.getByText('Not you? Ask Max for a new link by replying to his message.', { exact: true })`.
   - No price appears. The visible body text has zero matches for `/[$€£]\s*\d|\/month|per month/gi`.
   - No card field or Stripe frame appears. Require zero matches for `iframe[src*="stripe"]`, `input[autocomplete^="cc-"]` and `page.getByLabel(/card/i)`.
   - The page has no horizontal scroll. After fonts load, check `document.documentElement.scrollWidth <= document.documentElement.clientWidth` in `page.evaluate`.
2. Signed out, open `/gift#qa-free-access-invite` (the seeded invite for `qa-gift-invite@cleffy.test`) at 390x844 and again at 1280x800. Leave the invite unaccepted. At each viewport, wait for the heading and check all of the following.
   - `page.getByText('From Max', { exact: true })` is visible.
   - The heading is visible via `page.getByRole('heading', { level: 1, name: '6 months of Teacher, free', exact: true })`.
   - `page.getByText('Unlimited scores, a student roster, and live marking. No card needed.', { exact: true })` is visible.
   - `page.getByRole('button', { name: 'Continue with Google', exact: true })` is visible above the `or` divider.
   - The **Email** field (`page.getByLabel('Email', { exact: true })`) has value `qa-gift-invite@cleffy.test`, has the `readonly` attribute (not disabled), and `page.getByText('This invite is for this address.', { exact: true })` is visible.
   - The **Choose a password** field (`page.getByLabel('Choose a password', { exact: true })`) and **Create account** button (`page.getByRole('button', { name: 'Create account', exact: true })`) are visible.
   - The footer line `Already have an account? Sign in and the gift is added.` is visible, with **Sign in** as a link to `/login?next=%2Fgift`.
   - The note starting `By continuing you confirm you're 16 or older` (`page.getByText(/^By continuing you confirm you're 16 or older/)`) is visible. Its bounding box is below **Create account** and above the line starting `Your free time starts now`. Inside it, `getByRole('link', { name: 'Terms of Service' })` has `href="/terms"` and `getByRole('link', { name: 'Privacy Policy' })` has `href="/privacy"`.
   - No price appears (`/[$€£]\s*\d|\/month|per month/gi` has zero matches in visible body text), and no card field or Stripe frame appears (`iframe[src*="stripe"]`, `input[autocomplete^="cc-"]`, `page.getByLabel(/card/i)` all have zero matches).
   - No horizontal scroll: after fonts load, `document.documentElement.scrollWidth <= document.documentElement.clientWidth`.
3. In a fresh context at 390x844, sign in at `/login` as `qa-new@cleffy.test` with the seeded QA password, then open `/gift#qa-free-access-invite`. Leave the invite unaccepted (do not click **Sign out and switch account** unless verifying sign-out). Wait for the heading and check all of the following.
   - The **From Max** header card (`From Max` and `6 months of Teacher, free`) is visible.
   - `page.getByText('This invite is for q•••@cleffy.test.', { exact: true })` is visible.
   - `page.getByRole('button', { name: 'Sign out and switch account', exact: true })` is visible.
   - `page.getByRole('button', { name: 'Start my free Teacher' })` has count `0`.
   - No price appears, no card field or Stripe frame appears, and `document.documentElement.scrollWidth <= document.documentElement.clientWidth`.
4. In a fresh signed-out context at 390x844, open `/gift#qa-free-access-invite`. Wait for **Create account**, then check all of the following.
   - The 16-or-older note (`page.getByText(/^By continuing you confirm you're 16 or older/)`) is visible, and its bounding box top is at or below the bottom of the **Create account** button.
   - Fill `page.getByLabel('Choose a password', { exact: true })` with `short` and click **Create account**. `page.getByText('Password must be at least 8 characters.', { exact: true })` becomes visible.
   - `page.evaluate(() => location.pathname)` is `/gift`.
   - No price appears and no card field or Stripe frame appears (the same checks as step 1).
5. Probe `access-grant-accept` with `OPTIONS` and check that the printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'access-grant-accept %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/access-grant-accept"
```

6. In a fresh signed-out context at 390x844, open `/gift#qa-free-access-invite` and click the footer link `page.getByRole('link', { name: 'Sign in', exact: true })`. Leave the invite unaccepted. Check all of the following.
   - After the click, `page.evaluate(() => location.pathname + location.search)` is `/login?next=%2Fgift`.
   - `page.evaluate(() => JSON.parse(sessionStorage.getItem('cleffy:gift-pending')).token)` is `qa-free-access-invite`.
   - Sign in as `qa-new@cleffy.test` with the seeded QA password and wait for pathname `/gift` (`page.waitForURL(/\/gift(#|$)/)`).
   - `page.getByText('This invite is for q•••@cleffy.test.', { exact: true })` and `page.getByRole('button', { name: 'Sign out and switch account', exact: true })` are visible.
   - `page.getByRole('button', { name: 'Start my free Teacher' })` has count `0`.
   - `page.evaluate(() => location.search)` is `''`: the token is never in a query string.
7. In a fresh signed-out context at 390x844, open `/gift#qa-free-access-invite`, click the footer link **Sign in**, then click `page.getByRole('link', { name: 'Create one', exact: true })`. Do not finish the sign-up, so the invite stays unaccepted. Check all of the following.
   - `page.evaluate(() => location.pathname + location.search)` is `/register?next=%2Fgift`.
   - `page.evaluate(() => JSON.parse(sessionStorage.getItem('cleffy:gift-pending')).token)` is `qa-free-access-invite`.
   - `page.getByRole('link', { name: 'Log in', exact: true })` has `href="/login?next=%2Fgift"`.
8. Run this step last: it accepts the seeded invite. In a fresh signed-out context at 390x844, open `/gift#qa-free-access-invite`, fill **Choose a password** with `Gift2026pass` and click **Create account**. Wait for `/library`, then check all of the following.
   - `page.getByText('Teacher is on. Enjoy!', { exact: true })` is visible.
   - No price appears and no card field or Stripe frame appears (the same checks as step 1).
   - Reload with `page.reload()` and wait for pathname `/library`. Open the account menu via `page.getByRole('button', { name: /^Account menu \(/ })`. Inside `page.getByRole('menu')`, `getByText('Teacher', { exact: true })` is visible, and `getByText(/· trial$|^Free$/)` has count `0`.
   - After the reload, no price appears and no card field or Stripe frame appears (the same checks as step 1).
   - Capture `after-reload.png` with the account menu open.
   - Redact identity in every frame this step saves. Open its context without `recordVideo`: a recording cannot be masked, so this step saves no video. Pass Playwright `mask` to every screenshot it takes, `before.png`, `after.png`, `after-reload.png` and any `failure.png`. On `/gift`, mask the **Email** field and `This invite is for this address.`. On `/library`, mask the account menu trigger and, while the menu is open, its name and email lines.
   - If the Turnstile widget asks for a human check on the lane, stop and report this step as blocked: "needs a human check".
   - If the preview shows `This invite is no longer active.` or `npm run qa:doctor` fails, report this step as blocked: seed, not as a failure. Only a lane reset restores the invite.

### Proof

Follow the [skill’s evidence convention](../SKILL.md#evidence). Capture `before.png` before opening each link and `after.png` once the screen settles at each viewport. Save the viewport and probe status in each scenario’s `result.json`. For invalid links, include the observed heading, button name, note, price and card counts, Stripe frame count, `scrollWidth` and `clientWidth`. For the seeded signed-out preview, wrong-account and sign-in return scenarios, save the observed header, email/masked-email state, button presence/absence, price and card counts, Stripe frame count, `scrollWidth` and `clientWidth`.
For step 8, save the plan badge text after the reload and the price, card and Stripe frame counts before and after the reload. Leave the email, masked email, initials and invite token out of its `result.json`. Step 8 saves only the masked screenshots and `result.json`, with no video, in place of the convention's multi-step recording.

## Gotchas

Accepting the seeded invite consumes it. Only a lane reset restores it, so step 8 runs last. Steps 2, 4 and 7 never accept it: the `short` password fails in the browser before any request, and step 7 stops before sign-up. Never click **Keep Teacher** or start checkout.
