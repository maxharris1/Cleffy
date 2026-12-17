# Free access

Open a teacher’s free-access invite, check the invalid-link screen, the signed-out valid invite view, and the wrong-account screen without accepting the seeded invite.

## Sub-features

- `src/features/billing/GiftPage.tsx` is the public page at `/gift`.
- `src/features/billing/giftApi.ts` exports `previewGift` and `acceptGift`.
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
   - The footer line `Already have an account? Sign in and the gift is added.` is visible, with **Sign in** as a link to `/login`.
   - No price appears (`/[$€£]\s*\d|\/month|per month/gi` has zero matches in visible body text), and no card field or Stripe frame appears (`iframe[src*="stripe"]`, `input[autocomplete^="cc-"]`, `page.getByLabel(/card/i)` all have zero matches).
   - No horizontal scroll: after fonts load, `document.documentElement.scrollWidth <= document.documentElement.clientWidth`.
3. In a fresh context at 390x844, sign in at `/login` as `qa-new@cleffy.test` with the seeded QA password, then open `/gift#qa-free-access-invite`. Leave the invite unaccepted (do not click **Sign out and switch account** unless verifying sign-out). Wait for the heading and check all of the following.
   - The **From Max** header card (`From Max` and `6 months of Teacher, free`) is visible.
   - `page.getByText('This invite is for q•••@cleffy.test.', { exact: true })` is visible.
   - `page.getByRole('button', { name: 'Sign out and switch account', exact: true })` is visible.
   - `page.getByRole('button', { name: 'Start my free Teacher' })` has count `0`.
   - No price appears, no card field or Stripe frame appears, and `document.documentElement.scrollWidth <= document.documentElement.clientWidth`.
4. Probe `access-grant-accept` with `OPTIONS` and check that the printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'access-grant-accept %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/access-grant-accept"
```

### Proof

Follow the [skill’s evidence convention](../SKILL.md#evidence). Capture `before.png` before opening each link and `after.png` once the screen settles at each viewport. Save the viewport and probe status in each scenario’s `result.json`. For invalid links, include the observed heading, button name, note, price and card counts, Stripe frame count, `scrollWidth` and `clientWidth`. For the seeded signed-out preview and wrong-account scenarios, save the observed header, email/masked-email state, button presence/absence, price and card counts, Stripe frame count, `scrollWidth` and `clientWidth`.

## Gotchas

Accepting the seeded invite consumes it. Only a lane reset restores it. Never click **Keep Teacher** or start checkout.
