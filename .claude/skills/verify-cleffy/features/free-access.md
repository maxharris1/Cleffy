# Free access

Open a teacher’s free-access invite, check the invalid-link screen and preview the seeded invite without accepting it.

## Sub-features

- `src/features/billing/GiftPage.tsx` is the planned public page at `/gift`.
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
2. Open `/gift#qa-free-access-invite`, the seeded invite for `qa-gift-invite@cleffy.test`. Check only that the header reads `From Max` until the invite form ships. Leave the invite unaccepted.
3. Probe `access-grant-accept` with `OPTIONS` and check that the printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'access-grant-accept %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/access-grant-accept"
```

### Proof

Follow the [skill’s evidence convention](../SKILL.md#evidence). Capture `before.png` before opening each link and `after.png` once the screen settles at each viewport. Save the viewport and probe status in each scenario’s `result.json`. For invalid links, include the observed heading, button name, note, price and card counts, Stripe frame count, `scrollWidth` and `clientWidth`. For the seeded preview, save the header text.

## Gotchas

Until the public `/gift` page ships, both links reach the not-found page and the screen checks fail.

Accepting the seeded invite consumes it. Only a lane reset restores it. Never click **Keep Teacher** or start checkout.
