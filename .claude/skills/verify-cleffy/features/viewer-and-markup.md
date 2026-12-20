# Viewer and markup

Open an uploaded score, inspect its page layout options, save a practice note, start a handwritten page and export a PDF.

## Sub-features

- `src/features/viewer` displays score pages, layout controls, ink tools and save notices.
- `src/features/notes` provides the practice journal for the open score.
- `src/features/export` offers a whole-score PDF, a single-page PDF and a page image.

## How to get to it (user POV)

Sign in, choose **Upload score** in the library and select a PDF. In the viewer, **Page layout** is beside the zoom controls. The header offers **Notes** for the journal and **Export** for downloads.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use the [skill’s sign-in steps](../SKILL.md#drive) at `http://127.0.0.1:5173` in a fresh desktop Chromium context (1280 × 800). Sign in as `qa-new@cleffy.test` and wait for `/library`.

### Playwright steps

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

Use the [skill’s evidence convention](../SKILL.md#evidence). Settle the target before capturing `before.png` and `after.png`. For note persistence, capture the saved entry and the entry after reload. Record the multistep drive on video and close the context to flush it. Write the observed document URL, pager text, layout options, note text after reload, the opened page's `lessonPage` URL parameter and download filename to `result.json`.

## Gotchas

The `qa-one-score` seed has only a library row for its score. Use the uploaded four-page fixture at desktop width for the rendering and layout checks. The layout control is hidden on phones and for single-page scores. **Text note** marks the page itself. **Notes** opens the journal used for the persistence check; from `sm` up it is a panel beside the score, not a dialog, so close it with **Close** (×) rather than Escape.
