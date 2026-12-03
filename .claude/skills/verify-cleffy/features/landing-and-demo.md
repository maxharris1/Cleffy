# Landing and demo

A signed-out visitor can try marking up Für Elise, read Cleffy’s policies or find the way home from an unknown address.

## Sub-features

- `src/features/marketing` provides the landing hero, demo link, footer and not-found page.
- `src/features/demo` provides the public score and drawing tools at `/try`.
- `src/features/legal` covers privacy, children’s privacy, terms, cancellation, refunds, copyright and the agreement note.

## How to get to it (user POV)

Open the home page and choose **Try it now** beneath **Draw on Für Elise.** to enter the demo. The landing footer links to the policies. An unknown address offers **Back to home**.

## Driving it with verify-cleffy

### Preconditions

Wait for `READY` from `npm run qa:boot` and all `OK` lines from `npm run qa:doctor`. Use a fresh signed-out Chromium context for each scenario at `http://127.0.0.1:5173`. The demo supplies its own PDF.

### Playwright steps

1. Open `/` and find the hero heading **Draw on Für Elise.**. Follow the hero’s filled **Try it now** link and wait for `/try`.
2. Wait for **Für Elise — demo** and the score’s first page to render. Check **Pen**. If it has `aria-pressed="true"`, leave it selected. Otherwise run `await page.locator('button[aria-label="Pen"][aria-pressed="false"]').click()`. Draw a short stroke across the music. Check that the stroke is visible on the page.
3. Open `/no-such-page`. Check the **Tacet.** heading and follow **Back to home** to `/`.
4. From the landing footer, follow **Privacy** to `/privacy`, **Terms** to `/terms` and **Copyright** to `/copyright`, returning home between visits. Match the exact link name to distinguish **Privacy** from **Children’s privacy**. Check the respective headings **Privacy Policy**, **Terms of Service** and **Copyright and Content Policy**.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence) for each scenario. Settle the target before saving `before.png` and `after.png`. For the demo, capture the rendered page just before drawing and again with the stroke visible. Save video of multistep drives and close the context to finish the recording. Write the observed URLs, headings and markup result to `result.json`.

## Gotchas

Both the hero and the closing band link to the demo. Use `page.getByRole('link', { name: 'Try it now', exact: true }).first()` for the hero. A signed-in visitor may land in the library, so use a signed-out context for the full journey.
