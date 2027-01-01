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

#### Local practice fixture

`/tests/ui/fixtures/scorePractice.html` puts the real PDF viewer, playback engine and transport bar over a two-page synthetic score with a fixed analysis. It needs no sign-in or upload. Only the Vite dev server serves it, and it makes no hosted calls. It covers the player's controls, not recognition.

| URL | State |
| --- | --- |
| `/tests/ui/fixtures/scorePractice.html` or `?state=ready` | A ready analysis: 15 printed bars (`m. 0` to `m. 14`), both hands, 96 BPM. Page 1 holds `m. 0` to `m. 7` and page 2 holds `m. 8` to `m. 14`. `m. 14` is performed twice, so the last two labels read `m. 14 (1st) / 14` and `m. 14 (2nd) / 14`. No notice shows above the transport. |
| `?state=meter_suspect` | The same score with a suspect meter. Above the transport, a review notice explains `Some bars don't match their time signature. Rhythms in that section may be off.`, disables `Play`, and offers `Preview anyway` while keeping `1 thing to know about this play-along` collapsed below it. |
| `?state=check_pickup` | The same score, still at 96 BPM, with a possibly misread metronome mark. The review notice explains `The metronome mark may have been read as a note. Check the pickup and tempo against the score.` and holds `Play` the way `meter_suspect` does. |
| `?state=missing_anchor` | The same score with no bar tied to a page position. It plays without a review, and no playhead shows on the page or the Studio strip. |

Any other `state` value opens the ready state.

Steps 7 and 10 count engines, sounds and PDF opens. Before `goto`, add this init script to the page:

```js
await page.addInitScript(() => {
    const log = (window.__audioLog = { destinationConnects: 0, starts: [] });
    const buffers = new Map();
    const { connect } = AudioNode.prototype;
    AudioNode.prototype.connect = function (...args) {
        log.destinationConnects += args[0] === this.context.destination ? 1 : 0;
        return connect.apply(this, args);
    };
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function (...args) {
        buffers.set(this.buffer, buffers.get(this.buffer) ?? buffers.size);
        log.starts.push({ buffer: buffers.get(this.buffer), rate: this.playbackRate.value, at: args[0] });
        return start.apply(this, args);
    };
});
```

Read `window.__audioLog` with `page.evaluate`. Each playback engine connects to the audio destination once, on its first `Play`, so `destinationConnects` is the engine count. Two `starts` with the same `buffer` and `rate` less than 0.1 s apart in `at` are one note sounding twice. `performance.getEntriesByName('cleffy:pdf-doc-open').length` is the number of times the page opened the PDF.

1. In a new context with a 1280x800 viewport, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html`. Wait for the first page's notation to render and for `m. 0 / 14`. Check that `Tempo in beats per minute` reads `96` and `Mute left hand` has `aria-pressed="false"`. Capture `before.png`.
2. Click `Mute left hand`. Fill `Tempo in beats per minute` with `108` and press Enter.
3. Click `Next measure` eight times. The label reads `m. 8 / 14`, and the view follows the playhead to the first bar of page 2. Capture `stepped.png`.
4. Click `Rewind to start`. The label reads `m. 0 / 14`. `Mute left hand` still has `aria-pressed="true"` and the tempo still reads `108`. Capture `after.png`.
5. Click `Next measure` through to the end. The label reads `m. 1 / 14` to `m. 13 / 14` in turn, then `m. 14 (1st) / 14`, then `m. 14 (2nd) / 14`. Capture `repeated.png`.
6. In a new context with a 390x844 phone viewport, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html?state=meter_suspect`. Wait for the first page's notation to render (`canvas[data-page-index="0"]`) and for `m. 0 / 14`. Check that the PDF remains visible, the reason (`Some bars don't match their time signature.`) is readable, `Play` is disabled (cannot sound), `Preview anyway` is visible, and `document.documentElement.scrollWidth <= window.innerWidth`. Capture `review-before.png`. Click `Preview anyway`, check that the review notice disappears, `Play` becomes enabled and can start playback, `1 thing to know about this play-along` remains discoverable, and `document.documentElement.scrollWidth <= window.innerWidth`. Capture `review-after.png`.
7. In a new 1280x800 context with the init script, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html`. Wait for `m. 0 / 14` and page 1 notation. Click `Next measure` seven times, then `Play`. Once `Play` has `aria-pressed="true"`, open `Studio`.
   - Check that the `Studio` region covers the score, the heading reads `Practice study` and `Back to score` has focus. Check for notation in `canvas[data-strip-page="0"]`, the label `m. 7 / 14` and a pressed `Pause` button. In `[data-studio-guide]`, `Left hand guide` reads `C2` or `G2` after `Now`. Capture `strip-page-1.png`.
   - Let playback advance to `m. 8 / 14` and visible notation in `canvas[data-strip-page="1"]`. `Left hand guide` now reads `C3` after `Now`. Click `Pause`. Check that `[data-strip-playhead]` and `[data-strip-highlight]` sit on the first bar of page 2 inside `[data-strip-frame]`, and that the frame fits inside the region. Once the seek rail stops moving, record the paused measure and the value of `Seek position`, which is at least `12000` and below `13440`. Capture `strip-page-2.png`.
   - Press Escape. Check that the region closes, `Studio` has focus and the score shows the same measure and playhead position. Check that `Play` has `aria-pressed="false"` and `Pause` has `aria-pressed="true"`. Check that `destinationConnects` and the PDF open count are both `1`, and that `starts` does not grow over 500 ms.
   - Reopen `Studio` and confirm the same paused measure and seek value on page 2. Click `Next measure` once and `Previous measure` twice. The label reads `m. 7 / 14`, `Seek position` reads `10560`, `Play` still has `aria-pressed="false"`, and both marks sit on the last bar of page 1 in `canvas[data-strip-page="0"]`. Capture `strip-page-back.png`.
   - Click `Back to score` and repeat the return checks, now for `m. 7 / 14` on page 1. Click `Play`, wait through the count-in for `starts` to grow, then click `Pause`. `destinationConnects` is still `1` and no note sounded twice.
8. In a new context, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html?state=missing_anchor` and click `Studio`. Click `Next measure` eight times to `m. 8 / 14`, then `Previous measure` once to `m. 7 / 14`. After each click the strip still shows the first system, and neither `[data-strip-playhead]` nor `[data-strip-highlight]` exists. Capture `strip-missing-anchor.png`. Press Escape. The label still reads `m. 7 / 14`, no playhead shows on the score and the PDF open count is `1`.
9. In a new context with a 390x844 phone viewport, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html?state=check_pickup`. Wait for the first page's notation and for `m. 0 / 14`. Check that the notice reads `The metronome mark may have been read as a note. Check the pickup and tempo against the score.`, `Play` is disabled and `document.documentElement.scrollWidth <= window.innerWidth`. Capture `pickup-before.png`. Click `Preview anyway`, then open `1 thing to know about this play-along`. Check that the list holds the same text, `Play` is enabled and `document.documentElement.scrollWidth <= window.innerWidth`. Capture `pickup-after.png`.
10. In a new 390x844 context with the init script, open `http://127.0.0.1:5173/tests/ui/fixtures/scorePractice.html`. Wait for `m. 0 / 14` and page 1 notation, then open `Studio`.
   - Click `Play`, wait through the count-in for `starts` to grow, then click `Pause` and `Rewind to start`.
   - Click `Next measure`, then `Mute left hand`. Set `Right hand volume` to `40`. Fill `Tempo in beats per minute` with `72` and press Enter. Click `Loop a few bars`, then `Move loop end back one bar`. Record the two bar labels beside `Looping bars`.
   - Check that `Left hand guide` shows `Muted` and still reads `C3` after `Now`, and that `Right hand guide` reads `E5 G5`. Check that the strip, the guide and every control sit inside the viewport and `document.documentElement.scrollWidth <= window.innerWidth`. Capture `studio-phone.png`.
   - Click `Back to score`. `Looping bars` shows the same two labels. Click `Show playback options`. `Mute left hand` has `aria-pressed="true"`, the tempo reads `72` and `document.documentElement.scrollWidth <= window.innerWidth`. The hidden `right hand volume` slider's `inputValue()` is `40`. Capture `studio-phone-return.png`.
   - Reopen `Studio`. `Left hand guide` still shows `Muted` and `C3` after `Now`, `Right hand volume` still reads `40`, and the mute, tempo and loop labels are unchanged. Capture `studio-phone-reopened.png`. Press Escape, then click `Play`, wait for `starts` to grow and click `Pause`. `destinationConnects` and the PDF open count are both `1`.

In this scenario's `result.json`, save the hand's `aria-pressed` and the tempo before the change and after the rewind, the stepped and rewound measure labels, the phone review checks (`Play` disabled/enabled before and after `Preview anyway`, `scrollWidth <= innerWidth` before and after), the same checks and the advice text before and after preview for `check_pickup`, the strip's page and mark positions on `m. 8`, `pausedLabel`, `pausedTick`, `tickAfterReopen`, `labelAfterEscape`, `labelAfterBack`, the pressed states and focused button after each return, `labelAfterPageBack`, `tickAfterPageBack`, `docOpens`, `destinationConnects`, `duplicateStarts`, `startsWhilePaused`, the mark count in `missing_anchor`, the left hand's `Now` pitch on `m. 7` and `m. 8`, the phone Studio's guide text, mute, tempo, loop labels and `scrollWidth <= innerWidth` before and after the return, `rightLevelAfterReturn`, `guideAfterReopen`, and any page errors. The same path runs in `tests/ui/scorePractice.test.ts` when `CLEFFY_UI_CHROMIUM` names a Chromium binary.

### Proof

Use the [skill’s evidence convention](../SKILL.md#evidence). For the upload, settle the viewer before capturing `before.png` and `after.png`. Record the upload on video and close the context to finish recording. Save the document URL, whether the page rendered, and the three probe statuses in `result.json`.

## Gotchas

The lane build leaves smart import, fingering and play-along off, and it runs no OMR service, so the app offers no scan. Scanning, fingering suggestions and playback that read scanned notes need a human check on `dev.cleffy.io`. The practice fixture's analysis is fixed data, so it proves nothing about a scan. `analyze-annotations` calls Anthropic on a scanned page, and `analyze-notes` needs a scanned score. Those calls need a human check. The probes only show that each handler answers preflight.
