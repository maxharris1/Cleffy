# App shell

Check how visitors reach the library, how musicians return to a score, and whether their ink survives a reload.

## Sub-features

- `src/app` handles routing, route guards, the error boundary and background sync.
- `src/assets` supplies fonts used across the app.
- `src/features` groups the feature folders. Drive the most specific [feature-map row](../feature-map.md) for **each** changed feature folder as well as the journey the PR describes.
- `src/lib` supplies shared helpers for the Supabase client, uploads, the service worker, motion and media queries.
- `src/state` holds library and viewer state across navigation.
- `src/sync` saves ink and annotations, queues offline changes and caches PDFs.
- `src/test` supplies test helpers. Run `npm run test` and check for exit 0.
- `src/types` supplies shared types. Run `npm run typecheck` and check for exit 0.
- `src/ui` supplies buttons, dialogs, menus, toasts and empty states.
- `src/features/install` provides the Home Screen prompt and its dismissal preference.

## How to get to it (user POV)

Open the home page while signed out. Visit `/library` and log in. From the library, open the account menu, choose a score card or upload a PDF to mark up. On a phone, the library may also offer to add Cleffy to the Home Screen.

## Driving it with verify-cleffy

### Preconditions

Run `npm run qa:boot`, wait for `READY`, then run `npm run qa:doctor` and check that every line says `OK`. Use a fresh Chromium context per scenario at `http://127.0.0.1:5173`. Use the [skill's sign-in steps](../SKILL.md#drive) with the local seed accounts. Start with an empty `qa-new` library and check it before uploading.

### Playwright steps

1. Signed out, open `/` and check that the landing hero shows **Try it now**. For the fonts check, run `npm run build`, wait for `document.fonts.ready` in the browser and inspect the settled landing screenshot. Check that the headline uses Bodoni Moda, the body uses Instrument Sans and the handwritten **your turn** caption uses Caveat. Visit `/no-such-page` and find the **Tacet.** heading. Visit `/library` and wait for the redirect to `/login`.
2. Sign in as `qa-new@cleffy.test`. At `/library`, check for **No scores yet**. Open **Account menu (qa-new@cleffy.test)** and read the email inside the menu. Press Escape and check that the menu closes.
3. Sign in as `qa-one-score@cleffy.test`. Open the card for **Satie — Gymnopédie No. 1 (seed)**, go back to the library and verify the same title is still listed.
4. As `qa-new`, call `page.locator('input[type=file]').first().setInputFiles('e2e-fixtures/test-score.pdf')` in the library. Wait for `/doc/<id>` and a rendered first page. Choose **Pen**, draw a check mark on the page and release. Wait for the mark to appear, then reload. Check that the same stroke appears on the rendered page.
5. At a **390 × 844** viewport, sign in as `qa-new` and verify the library loads. If the Home Screen banner appears, choose **Not now** and verify the banner disappears.

### Proof

For each scenario, use the skill's `settle(locator)` before capturing `before.png` and `after.png`. For ink, pair the page before drawing with the same page after reload. Record video for multistep drives and close the context to save it. In `result.json`, record the observed routes, email, card title, stroke or banner state for that scenario. Keep the build, test and typecheck exit statuses with their runs.

## Gotchas

The Satie seed supplies a library row without PDF bytes. Use it for navigation and the uploaded fixture for rendering. The banner only appears on eligible iOS Safari devices and respects prior dismissal. Record whether it appeared in Chromium. Real Home Screen installation needs a human check.
