# Library and IMSLP

Add a PDF to a library that holds the Für Elise starter, then find a public-domain edition on IMSLP and check that the new scores appear beside it.

## Sub-features

- `src/features/library` provides score cards, row menus, uploads, the drop zone and the score limit.
- `src/features/imslp` provides search, work details, edition selection and import at `/search`.
- `supabase/functions/imslp-search` finds works matching a search.
- `supabase/functions/imslp-work` loads the selected work’s file list.
- `supabase/functions/imslp-download` imports an edition into the library.
- `supabase/functions/imslp-sync` refreshes the IMSLP catalog in the background.

## How to get to it (user POV)

Sign in to reach the library. Choose **Upload score** to add your own PDF. Choose **Find a score** to search IMSLP, open a matching work and choose an edition to add.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. The doctor’s `OK function` checks that `OPTIONS /functions/v1/imslp-search` returns 2xx. Drive `http://127.0.0.1:5173` in a fresh Chromium context per scenario. Use the [skill’s sign-in steps](../SKILL.md#drive) as `qa-new@cleffy.test`. The seed has no scores; opening the library adds the Für Elise starter.

### Playwright steps

1. At `/library`, the starter link's accessible name is **Für Elise (Beethoven, Ludwig van)**. The cover also shows **Für Elise**, so an unscoped text query matches both. Call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')`. Wait for `/doc/<id>` and the rendered page. Return to the library, reload and find the uploaded score by title. The Für Elise link is still listed.
2. As `qa-new`, choose **Find a score**. At `/search`, fill **Search scores by composer or piece** with `Satie`. Wait for matching works or a clear search error. Record a result title or the exact error message.
3. When results are available, open a matching work with a downloadable PDF. Read the selected edition. If the work offers **Choose a different edition (N)** — the button’s accessible name includes the count of other editions — expand it to inspect the file list. With a downloadable edition selected, click **Add to my library**. Wait for the imported score to open, then return to `/library`, reload and check that the imported title is listed.

For catalog sync, run the local preflight below and check for a 2xx status.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
curl -sS --max-time 10 -o /dev/null -w 'imslp-sync %{http_code}\n' -X OPTIONS "$functions_url/functions/v1/imslp-sync"
```

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before saving `before.png` and `after.png`. Capture the starter library and uploaded card for the upload scenario, and the selected edition and imported card for the search scenario. Record multistep drives on video and close the context to finish recording. Save the observed titles, edition, library entries, search error or probe status in the relevant scenario’s `result.json`.

## Gotchas

The lane reaches the real IMSLP. If the network blocks search or download, report the block and identify the steps it prevented. Exclude those steps from the failure count. A full catalog sync needs a human check. The local sync probe only checks the handler’s availability.

`qa-new`’s free plan holds 3 cloud scores. After three uploads on one lane, another upload is refused with **You have reached your 3 free cloud scores**. Open a score already in the library, or reboot for a fresh seed, before a later journey uploads again.
