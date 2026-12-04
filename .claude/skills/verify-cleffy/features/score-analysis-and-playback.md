# Score analysis and playback

Open an uploaded score and confirm the viewer still loads when scanning, fingering and playback are off.

## Sub-features

- `src/features/fingering` suggests fingerings for the notes on an open score.
- `src/features/import` scans a score’s marks and shows the import review panel.
- `src/features/playback` plays a score from the transport bar.
- `supabase/functions/analyze-annotations` reads the marks on a scanned page for the import flow.
- `supabase/functions/analyze-notes` reads the notes a fingering suggestion needs.
- `supabase/functions/score-analyze` scans a score with optical music recognition.

## How to get to it (user POV)

Sign in, upload a PDF from the library and wait for the viewer at `/doc/:documentId`. Fingering, import and playback have no routes of their own. On a build that turns them on, they sit on that same viewer.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173`. Sign in as `qa-new@cleffy.test` with the seed password from **Seeded states** in `docs/qa-lane.md`.

### Playwright steps

1. As `qa-new`, call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')` in the library. Wait for `/doc/<id>` and a rendered first page. Check that the viewer opens without an error. That open is the check for fingering, import and playback.

For `analyze-annotations`, `analyze-notes` and `score-analyze`, `OPTIONS` on the function answers 2xx. Run this local probe and check that each printed status is 2xx.

```sh
functions_url=$(cat "${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/functions.url")
for name in analyze-annotations analyze-notes score-analyze; do
    curl -sS --max-time 10 -o /dev/null -w "$name %{http_code}\n" -X OPTIONS "$functions_url/functions/v1/$name"
done
```

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the viewer before capturing `before.png` and `after.png`. Record the upload on video and close the context to finish recording. Save the document URL, whether the page rendered, and the three probe statuses in `result.json`.

## Gotchas

The lane build leaves smart import, fingering and play-along off, and it runs no OMR service, so the app offers no scan. Scanning, fingering suggestions and playback that read scanned notes need a human check on `dev.cleffy.io`. `analyze-annotations` calls Anthropic on a scanned page, and `analyze-notes` needs a scanned score. Those calls need a human check. The probes only show that each handler answers preflight.
