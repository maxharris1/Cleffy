# Viewer and markup

Check that a practice note survives reload on the assigned score. Use a four-page upload to inspect layouts, start a handwritten page and export a PDF.

## Sub-features

- `src/features/viewer` displays score pages, layout controls, ink tools and save notices.
- `src/features/notes` provides the practice journal for the open score.
- `src/features/export` offers a whole-score PDF, a single-page PDF and a page image.

## How to get to it (user POV)

Sign in and open the assigned score in the library, or choose **Upload score** and select a PDF for an upload scenario. In the viewer, **Page layout** is beside the zoom controls. The header offers **Notes** for the journal and **Export** for downloads.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use the [skill’s sign-in steps](../SKILL.md#drive) at `http://127.0.0.1:5173` in a fresh desktop Chromium context (1280 × 800).

**Seeded score path**

Use this path whenever the assigned criterion names `qa-one-score` or **Satie — Gymnopédie No. 1 (seed)**. The library row alone supplies no PDF bytes. Before driving, set `CLEFFY_LOCAL_SUPABASE_URL` and `CLEFFY_LOCAL_ANON_KEY` from the local Supabase `API_URL` and `ANON_KEY` (`npx supabase status -o env`). Use only the local stack. Export both variables to the helper without logging their values.

```sh
node scripts/qa/prepare-seeded-score.mjs &&
    node scripts/qa/prepare-seeded-score.mjs --verify
```

Require exit 0 from both commands. Preparation reports `provisioned` or `already_prepared`. Only drive after `--verify` reports `"status":"verified"`. Otherwise stop and use the verdict table below. Sign in as `qa-one-score@cleffy.test` and confirm **1 score** and the button label `Account menu (qa-one-score@cleffy.test)` at `/library`.

**Generic upload path**

For general rendering, page-count, layout, journal and export scenarios that call for an upload, sign in as `qa-new@cleffy.test` and wait for `/library`.

### Playwright steps

**Seeded score path**

1. Open the **Satie — Gymnopédie No. 1 (seed)** link in the library without uploading anything. Wait for `/doc/<id>` and the `cleffy:pdf-page1-painted` performance entry.
2. Read the viewer title and pager (**p. 1 / 3**). Compare the route's document id locally with `FIXTURE.documentId` from the preparation script. Record only the boolean `documentIsSeed`. Read the account menu label from a fresh visit to `/library` in a second tab in the same context. Keep the viewer tab open. Check all four values against the assigned fixture before writing.
3. Open **Notes** and find the `Practice notes` landmark. Choose **Type a note**, enter a unique, non-sensitive phrase in **New note** and press **Save**. Wait for it in Today and record the four observations as `before`.
4. Reload the viewer tab. Wait for paint again, repeat the route, title, pager and library account checks, and record fresh values as `after`. Reopen **Notes** and check Today for the exact phrase. Require the same account, title, pager and `documentIsSeed: true` on both sides of reload.

**Generic upload path**

1. Call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')`. Wait for `/doc/<id>` and the first page to finish painting (`await page.waitForFunction(() => performance.getEntriesByName('cleffy:pdf-page1-painted').length > 0)`). Read **Test Score - Page 1** on the canvas in the settled screenshot. The pager reads **p. 1 / 4**. Open the button whose name starts with **Page layout**. Check that the menu offers **Single page** and **Two pages**, then press Escape.
2. Open **Notes**. At desktop width the panel docks right of the score as the `Practice notes` landmark (an `aside`), with the line **Only you can see these. They stay with this score.**, a Today card with **Type a note** and **New page**, and no **Visible to** badge. Press **Type a note**, fill **New note** with a phrase unique to this run, and click **Save**. Wait for the phrase to appear in the Today card. Reload the viewer, reopen **Notes**, and check for that exact entry. Press **New page**, then **Create page**: Notes closes and the new page opens beside the score. Close the page, reopen **Notes**, and check the Today card lists the page (**Practice page**) with **Keep writing**; press it and check the page opens again. Close it.
3. Open **Export**. Start listening for a download before choosing the PDF, so the click cannot race the listener.

   ```js
   const pending = page.waitForEvent('download');
   await page.getByRole('menuitem', { name: 'Export whole score as PDF' }).click();
   const download = await pending;
   const filename = download.suggestedFilename();
   ```

   Check that the filename ends in `.pdf` and that `await download.failure()` returns `null`.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before capturing `before.png` and `after.png`. For note persistence, capture the saved entry and the entry after reload. Record the multistep drive on video and close the context to flush it.

**Seeded score path**

Write the assigned criterion id and observed values to `result.json`. Use the account menu button's accessible label for `account`. This example shows a successful run.

```json
{
    "criterion": "ac-1",
    "fixture": "seeded",
    "precondition": { "helper": "verified" },
    "before": {
        "account": "Account menu (qa-one-score@cleffy.test)",
        "title": "Satie — Gymnopédie No. 1 (seed)",
        "pager": "p. 1 / 3",
        "documentIsSeed": true
    },
    "after": {
        "account": "Account menu (qa-one-score@cleffy.test)",
        "title": "Satie — Gymnopédie No. 1 (seed)",
        "pager": "p. 1 / 3",
        "documentIsSeed": true,
        "note": "Rehearse bar eight take 27"
    },
    "verdict": "credit"
}
```

If the helper fails, put its short failure code in `precondition.helper`. Use `null` for an unavailable snapshot or missing note. Omit raw helper output and errors. Never include URLs (`http://`, `https://`, `ws://`, `wss://`), UUIDs (including document, owner and `lessonPage` ids), JWTs or Supabase keys anywhere in a seeded report.

Apply the first matching row. Substitution takes precedence even if preparation failed or the note persisted.

| Case | Verdict | Observation |
| --- | --- | --- |
| `different_account` | `no_credit` | A different account, such as `qa-new@cleffy.test`, ran the check. |
| `substitute_upload` | `no_credit` | Another document was used (`documentIsSeed: false`), or the helper refused (exit 2), including `wrong_identity` or `unrelated_existing_object`. |
| `reload_drift` | `no_credit` | The account, title, pager or document identity changed on reload or differs from the assigned fixture. |
| `library_row_only` | `setup_failure` | On the assigned account without substitution, the helper reports a missing precondition (exit 1). Verification can report `missing`, `inaccessible`, `corrupt` or `wrong_page_count`. |
| `verified_seed_product_error` | `product_failure` | Verification succeeded on the assigned seed but the viewer failed to load or the note failed to save or persist. |
| `prepared_seed_pass` | `credit` | The helper verified the seed, both snapshots match the assigned three-page score and account, and the exact note survived reload. |

**Generic upload path**

Write the observed document URL, pager text, layout options, note text after reload, the opened page's `lessonPage` URL parameter and download filename to `result.json`.

## Gotchas

Never substitute an upload or a different account for a named seed, even if the titles match. Use the uploaded four-page fixture at desktop width for generic rendering and layout checks. The layout control is hidden on phones and for single-page scores. **Text note** marks the page itself. **Notes** opens the journal used for the persistence check. From `sm` up it is a panel beside the score, so close it with **Close** (×).
