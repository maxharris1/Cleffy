# Score download timing

Adding a score from IMSLP runs from the **Add** click in the IMSLP browser to
page 1 painted in the viewer. Three signals time that path:

- a `Server-Timing` response header on the `imslp-work` and `imslp-download`
  Edge Functions;
- one JSON log line per request from the same two functions;
- `cleffy:*` User Timing marks in the browser.

These signals only measure. They change no behavior and make nothing faster.
This doc says how to read each signal and how to run the measurement matrix.

## Read the `Server-Timing` header

`supabase/functions/_shared/serverTiming.ts` adds the header. `withServerTiming`
wraps each function's `Deno.serve` handler, so every response carries it,
including an `OPTIONS` answer, an early `429` and a refusal.

To see it in Chrome, open DevTools, select the **Network** panel and click the
`imslp-download` or `imslp-work` request. The **Timing** tab shows each span as
a bar under **Server Timing**. The raw value is under **Headers** >
**Response Headers** > `Server-Timing`.

`_shared/cors.ts` sends `Access-Control-Expose-Headers: Server-Timing`, so app
code can also read it with `response.headers.get('Server-Timing')`.

The value is a comma-separated list of `name;dur=<ms>` entries, in the order
each span first ran, with `total` last:

```
rl_ip;dur=3.1, auth;dur=28.4, elig_rl_del;dur=41.0, cache_read_claim;dur=12.2, ..., total;dur=812.5
```

Four rules apply to every entry:

- Durations are milliseconds with one decimal place.
- Only spans that ran appear. A cache hit has no `imslp_cdn`. A request
  refused at the per-address limit has only `rl_ip` and `total`. One refused
  at the per-user limit (`caller_rate_limited`) has `rl_ip`, `auth`,
  `elig_rl_del` and `total`.
- A span name that runs more than once shows the sum of its runs. For example,
  `precheck_pace_quota` covers three calls.
- `total` is the time from the start of the handler until it returned its
  `Response`. Spans that did not run, and gaps between spans (body parsing, JSON
  encoding), are inside `total` but in no span. The time to send the response
  body to the browser is not in `total`.

### `imslp-download` spans

The span names live in `supabase/functions/imslp-download/timing.ts`
(`ImslpDownloadSpan`). The table is in the order a cache miss runs them.

| Span                  | What it covers                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rl_ip`               | The per-address rate-limit check (`checkRateLimit` on `download:<client key>`).                                                                                                                                 |
| `auth`                | `requireUser`, the round trip to the Auth server that identifies the caller.                                                                                                                                    |
| `elig_rl_del`         | Sum of three checks: the `can_import_imslp` RPC, the per-user rate limit and `accountDeletionPending`.                                                                                                          |
| `cache_read_claim`    | Shared PDF cache `read` and `claim` calls in `withImslpPdfCache`. A miss reads, claims and reads again.                                                                                                         |
| `lic_cache`           | `cachedClearance`, the `imslp_file_licenses` row lookup.                                                                                                                                                        |
| `precheck_pace_quota` | Sum of `precheckCreate` (entitlements and score cap), `pace` (the deployment-wide IMSLP pacing gate) and `enforceQuota` (the `smart_imports` quota). `pace` skips the gate on a cache hit with a fresh license. |
| `lic_live`            | `liveLicense`, a live parse of the IMSLP work page. Runs only when `lic_cache` found no fresh row.                                                                                                              |
| `imslp_wait`          | The fetch of IMSLP's wait page (`ImagefromIndex`).                                                                                                                                                              |
| `imslp_cdn`           | The PDF fetch from the CDN URL on the wait page. If that path fails, it also sums the MediaWiki `imageinfo` fallback call and the fallback PDF fetches.                                                         |
| `imslp_credits`       | `fetchFileCredits`, the IMSLP lookup for the file's credits that go into provenance.                                                                                                                            |
| `hash_upload_pub`     | `cache.store`, which hashes the PDF with SHA-256, uploads it to Storage and publishes the shared cache entry.                                                                                                   |
| `db_doc_write`        | Sum of `createDocument` (the `documents` insert) and `recordProvenance`.                                                                                                                                        |
| `cache_release`       | Release of the shared cache claim. Runs whenever this request claimed the file. Another producer can publish between the two reads, so it can appear with `cacheHit: true`.                                     |
| `total`               | The whole handler, as above.                                                                                                                                                                                    |

`imslp_wait` and `imslp_cdn` come from the `onPhase` hook on `DownloadDeps` in
`_shared/imslpDownload.ts` and time the PDF fetch. Two other spans also wait on
IMSLP: `lic_live` fetches the IMSLP work page, and `imslp_credits` calls the
IMSLP API.

### `imslp-work` spans

| Span           | What it covers                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `rl`           | The per-address rate-limit check (`work:<client key>`).                                                                               |
| `mw_page`      | `fetchWorkPageOrImages`, the MediaWiki call for the work page's image list and wikitext.                                              |
| `lic_db`       | The `imslp_file_licenses` lookup for every PDF on the work (`_shared/imslpWorkLicenses.ts`). Skipped when there is no service client. |
| `lic_parse`    | Fetch and parse of the rendered work page for licenses. Runs only when the cache rows do not cover every file.                        |
| `lic_upsert`   | Write-back of the freshly parsed licenses. Runs only after `lic_parse` found at least one license.                                    |
| `mw_imageinfo` | MediaWiki `imageinfo` calls for size and MIME type, one per batch of 40 files, summed.                                                |
| `total`        | The whole handler.                                                                                                                    |

## Read the JSON log line

`withServerTiming` writes exactly one `console.log` line per request, in a
`finally` block, so early returns and refusals log too. A handler that throws
logs `status: 500` and sends no header.

Find the line in these places:

- With `npm run functions:serve` (`supabase functions serve`), it prints in that
  terminal.
- With `npm run qa:boot`, it goes to the functions server log at
  `${CLEFFY_QA_LANE_DIR:-/tmp/cleffy-qa-lane}/logs/functions-server.log`. See
  [QA lane](../qa-lane.md).
- On hosted Supabase, open the dashboard, then **Edge Functions** > the
  function > **Logs**.

Both functions log these fields:

| Field       | Meaning                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `fn`        | `imslp-download` or `imslp-work`.                                                               |
| `status`    | The HTTP status sent.                                                                           |
| `totalMs`   | Handler time in ms. It is read a moment after the header's `total`, so it can be 0.1 ms higher. |
| `spans`     | The same spans as the header, as an object of name to ms.                                       |
| `coldStart` | `true` on the first request this module instance served, `false` after.                         |

`coldStart` comes from the `firstInvocation` flag in
`_shared/serverTiming.ts`. It is `true` on the first request the process or
isolate serves through `withServerTiming`, whichever function and method that
request is for. Two things take the flag before a download `POST` can:

- Under `npm run qa:boot`, `scripts/qa/functions-server.ts` imports every
  function into one Deno process. `imslp-work` and `imslp-download` share
  `_shared/serverTiming.ts`, so they share one flag. Opening a work in the
  browser takes it, and every later `imslp-download` line reads `false`.
- An `OPTIONS` preflight goes through `withServerTiming` too. The app calls
  `imslp-download` from another origin with an `Authorization` header, and the
  CORS headers set no `Access-Control-Max-Age`, so the browser sends a
  preflight before each download `POST`. When nothing else took the flag
  first, the preflight takes it, and the `POST` after it reads `false`.

With `npm run functions:serve` and on hosted Supabase, each function runs in
its own isolate, so opening a work does not take the download flag, but the
preflight still does. [The cold cell](#the-cold-cell) says how to get a cold
`POST`. Read the field rather than assuming the state.

`imslp-download` adds these fields. Each is `null` when the request stopped
before the step that sets it.

| Field        | Meaning                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `cacheHit`   | `true` when the shared PDF cache already had the file at the start of the session. `false` on a miss.                   |
| `licenseHit` | `true` when `cachedClearance` found a fresh license row, so `lic_live` did not run.                                     |
| `tier`       | The plan tier from `get_entitlements` in `precheckCreate`, or from the quota gate on a legacy (`create: false`) import. |
| `byteLength` | Size in bytes of the PDF the import delivered. On a hit, the cached entry's size.                                       |

`imslp-work` adds these fields:

| Field              | Meaning                                                                         |
| ------------------ | ------------------------------------------------------------------------------- |
| `licenseSource`    | `cache`, `live` or `unavailable`, from `resolveLicenses`. `null` before it ran. |
| `imageinfoBatches` | How many `mw_imageinfo` batches ran.                                            |
| `pdfTitles`        | How many PDF files the work page lists.                                         |

The line carries no user id, access token, email, filename, document id or PDF
bytes. `imslp-download/timing_test.ts` and `_shared/serverTiming_test.ts` send a
bearer token, an email and PDF bytes, and assert that none of them reach the
line or the header.

## Read the `cleffy:*` marks

`src/lib/perf.ts` records each mark with `performance.mark('cleffy:<name>')`.
The marks record in production builds too. Read them in three ways:

- In the DevTools **Performance** panel, record a profile. The marks show in
  the **Timings** track.
- In the console, run
  `performance.getEntriesByType('mark').filter((m) => m.name.startsWith('cleffy:'))`.
  Each entry's `startTime` is ms since navigation start.
- In dev only (`import.meta.env.DEV`), `perfImportSummaryIfDev` prints a
  `console.table` when `pdf-page1-painted` fires.

The table starts at the latest `imslp-add-click` and lists every `cleffy:*`
mark from there on. Its columns are `mark`, `ms` (since navigation start,
rounded) and `deltaMs` (ms since that add-click). It prints nothing when no
add-click mark exists in the page. It prints again each time page 1 repaints,
for example after a zoom. Other `cleffy:*` marks, such as `viewer-cache-paint`
and `viewer-confirmed`, appear in the table between the import marks.

`IMSLP_IMPORT_MARKS` lists the import marks in their expected order. The delta
column below is the time from the previous mark in this table.

| Mark                       | Fires in                                     | Delta from the previous mark                                                                                               |
| -------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `imslp-work-click`         | `ImslpBrowser.tsx`, before `fetchImslpWork`  | Start of a work load (a click or a `?work=` deep link). Not in the summary table, which starts at the add-click.           |
| `imslp-work-ready`         | `ImslpBrowser.tsx`, when the work resolves   | The `imslp-work` round trip plus parsing.                                                                                  |
| `imslp-add-click`          | `ImslpBrowser.tsx`, on the primary **Add**   | Time the person spent choosing an edition. The summary's zero point.                                                       |
| `imslp-edge-start`         | `imslpApi.ts`, before each `fetch`           | Session lookup and request setup.                                                                                          |
| `imslp-edge-done`          | `imslpApi.ts`, after each `fetch` resolves   | The `imslp-download` round trip. Compare it with that request's `Server-Timing` `total`. The rest is network and queueing. |
| `imslp-fetch-doc-done`     | `documentsService.ts`, after `fetchDocument` | Reading the new `documents` row.                                                                                           |
| `imslp-storage-dl-done`    | `documentsService.ts`, `onDownloadPhase`     | Download of the PDF from Storage. This is where PDF size meets the browser's network.                                      |
| `imslp-dexie-put-done`     | `documentsService.ts`, `onDownloadPhase`     | Writing the PDF to the offline cache (Dexie).                                                                              |
| `imslp-page-count-done`    | `documentsService.ts`, after `countPdfPages` | Counting pages with pdf.js.                                                                                                |
| `imslp-page-count-db-done` | `documentsService.ts`, after the update      | Writing `page_count`. Fires only when a page count was written.                                                            |
| `imslp-navigate`           | `LibraryShell.tsx`, before `navigate`        | The progress bar's finishing hold before the route change.                                                                 |
| `viewer-mount`             | `ViewerPage.tsx`, mount effect               | Route change, plus loading the viewer chunk if it is not loaded yet.                                                       |
| `pdf-doc-open`             | `PdfProvider.tsx`, before pdf.js opens       | Viewer data load up to opening the document.                                                                               |
| `pdf-sizes-ready`          | `PdfProvider.tsx`, when sizes are set        | pdf.js open plus page sizes. A streamed open waits for page 1's size only. A full open waits for every page's size.        |
| `pdf-page1-painted`        | `PageView.tsx`, next frame after render      | Rendering page 1 to its canvas, up to the next animation frame.                                                            |

Some marks can be missing or repeat:

- When the import queues, `imslpApi.ts` retries the request. Each retry adds
  another `imslp-edge-start` and `imslp-edge-done` pair, and each retry is its
  own `imslp-download` request with its own header and log line. The gap
  between pairs is the queue wait.
- `imslp-storage-dl-done` and `imslp-dexie-put-done` do not fire when
  `loadDocumentBytes` finds the bytes locally.
- When pdf.js cannot count the pages, `countPdfPages` returns `null`.
  `imslp-page-count-done` still fires, and only `imslp-page-count-db-done` is
  missing.
- When loading the bytes fails, the marks after `imslp-fetch-doc-done` in
  `documentsService.ts` do not fire. The import still succeeds.

## Run the matrix

The matrix has 4 cells. Run each cell on 2 networks with 2 PDF sizes, which
gives 16 rows.

### Produce each cell

| Cell                      | How to produce it                                                                                                                                                                                                                                      | Check in the log                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| Cold isolate, cache miss  | Restart the function server, then add an edition the shared PDF cache does not hold yet. In the browser the cold state lands on the preflight, not the `POST`. See [the cold cell](#the-cold-cell).                                                    | See [the cold cell](#the-cold-cell)   |
| Warm, cache miss          | Send one request to `imslp-download` first, for example by adding a different edition. Then add an edition the cache does not hold.                                                                                                                    | `coldStart: false`, `cacheHit: false` |
| Warm, cache hit           | Add an edition that was already imported on this stack, by any account.                                                                                                                                                                                | `coldStart: false`, `cacheHit: true`  |
| Hard refresh of `/search` | In DevTools **Network**, turn on **Disable cache**. Reload `/search` (Ctrl+Shift+R, or Cmd+Shift+R on macOS). Then add an edition the cache already holds. The edge side matches the warm hit, so the difference is the browser loading its code cold. | `coldStart: false`, `cacheHit: true`  |

### The cold cell

A browser add never logs `coldStart: true` on the download `POST`, because the
preflight comes first (see [Read the JSON log line](#read-the-json-log-line)).
Pick one of these two setups and record which one each row used.

**Browser, cold preflight.** Use this for rows 1 to 4.

1. Restart the function server: `npm run qa:recover`, or stop and start
   `npm run functions:serve`. Send no other request to the functions.
2. Open the work and add an edition the cache does not hold.
3. In the log, the first `imslp-download` line is the preflight
   (`status: 200`, spans `total` only). Under `npm run functions:serve` it
   reads `coldStart: true`. Under `npm run qa:boot` it reads `false`, because
   `imslp-work` took the flag. Either way it is the first `imslp-download`
   request since the restart. The `POST` line after it reads
   `coldStart: false`, `cacheHit: false`.

The function's module loads on its first request, so the cold load lands on
the preflight. Record the preflight's own round trip from the DevTools
**Network** panel (the `OPTIONS` row for `imslp-download`) with the row. The
`POST`'s `Server-Timing` then shows a just-loaded module, not a cold one.

**curl, cold `POST`.** Use this only to time the handler cold. It gives no
browser marks and no throttling, so it fills only the `Server-Timing` columns
of a broadband row. Fast 3G rows cannot have a cold `POST`.

1. While the stack is up, add any edition in the browser. In the DevTools
   **Network** panel, right-click the `imslp-download` `POST` and choose
   **Copy** > **Copy as cURL**. Edit the body's file to an edition the cache
   does not hold.
2. Restart the function server as above. Do not open the app.
3. Run the copied command, with `-D -` added to print the response headers,
   as the first request to the functions. curl sends no preflight.
4. The `imslp-download` line reads `coldStart: true`, `cacheHit: false`, and
   it is the first timing line in the log since the restart. If any timing
   line comes before it, restart and run it again.

On hosted Supabase you cannot force a fresh isolate, and a preflight may or
may not reach the same isolate as its `POST`. Do not run the cold cell there.
Treat `coldStart` on a hosted line as a fact about that line only.

A fresh license row also changes the numbers. When `licenseHit` is `true`,
`lic_live` does not run. On a hit with a fresh license, `pace` skips the IMSLP
pacing gate. Record `licenseHit` with each row.

### Set the network

- Broadband means no throttling. In the **Network** panel, set throttling to
  **No throttling**.
- For the slow rows, set **Network** throttling to **Fast 3G**. In the
  **Performance** panel settings, set **CPU** to **4x slowdown**.

Browser throttling slows only the browser's own requests. The edge function's
fetches to IMSLP are not throttled, so `imslp_wait` and `imslp_cdn` do not
change between the two networks. The throttle shows up in `imslp-edge-done`
(request and response over the slow link), `imslp-storage-dl-done` (the PDF
itself), and in the pdf.js marks (the CPU slowdown).

### Pick the PDFs

Pick one edition of about 2 MB and one of 15 to 25 MB. No PDF fixture in this
repo has a known size, so look one up. The `imslp-work` response lists each
edition's `size` in bytes (**Network** > `imslp-work` > **Response** >
`editions[].size`). After the import, `byteLength` in the `imslp-download` log
line confirms the size. A miss row needs an edition the cache does not hold,
so pick a fresh edition of the same size class for each miss row.

### Record the results

Run each row at least 3 times. Record the median and the spread. A difference
smaller than the spread between runs is noise.

Fill one row per run of the matrix. Take "Top spans" from the header, the 2 or
3 largest. Take "Add to page 1" from the `pdf-page1-painted` row of the dev
table (`deltaMs`), or as the difference of the two marks' `startTime`.

| #   | Cell         | Network         | PDF      | `byteLength` | `coldStart` | `cacheHit` | `licenseHit` | `Server-Timing` `total` (ms) | Top spans (ms) | `imslp-edge-start` to `imslp-edge-done` (ms) | Add to page 1 (ms) |
| --- | ------------ | --------------- | -------- | ------------ | ----------- | ---------- | ------------ | ---------------------------- | -------------- | -------------------------------------------- | ------------------ |
| 1   | Cold, miss   | Broadband       | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 2   | Cold, miss   | Broadband       | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 3   | Cold, miss   | Fast 3G, 4x CPU | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 4   | Cold, miss   | Fast 3G, 4x CPU | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 5   | Warm, miss   | Broadband       | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 6   | Warm, miss   | Broadband       | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 7   | Warm, miss   | Fast 3G, 4x CPU | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 8   | Warm, miss   | Fast 3G, 4x CPU | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 9   | Warm, hit    | Broadband       | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 10  | Warm, hit    | Broadband       | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 11  | Warm, hit    | Fast 3G, 4x CPU | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 12  | Warm, hit    | Fast 3G, 4x CPU | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 13  | Hard refresh | Broadband       | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 14  | Hard refresh | Broadband       | 15-25 MB |              |             |            |              |                              |                |                                              |                    |
| 15  | Hard refresh | Fast 3G, 4x CPU | ~2 MB    |              |             |            |              |                              |                |                                              |                    |
| 16  | Hard refresh | Fast 3G, 4x CPU | 15-25 MB |              |             |            |              |                              |                |                                              |                    |

The dev server (`npm run dev`, or Vite under `npm run qa:boot`) serves source
modules one by one. That inflates the hard refresh rows compared with a
production build. In a production build, read the marks with
`performance.getEntriesByType('mark')`, because the table prints only in dev.

## Example run (mocked, not a measurement)

This run comes from stubbed dependencies, not from a real stack or IMSLP. Every
database call, Storage call and IMSLP fetch is an in-memory stub. Durations near
zero mean nothing. The run shows only the shape of the header and the log
line on a cache miss and a cache hit.

The CI job `edge-functions-deno` in `.github/workflows/ci.yml` runs the tests
that pin this shape:

```
deno test --config supabase/functions/deno.json supabase/functions/_shared/serverTiming_test.ts
deno test --config supabase/functions/deno.json --allow-read=tests/imslp/fixtures supabase/functions/_shared/imslpWorkLicenses_test.ts
deno test --config supabase/functions/deno.json --allow-env=SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY supabase/functions/imslp-work/index_test.ts
deno test --config supabase/functions/deno.json supabase/functions/imslp-download/timing_test.ts
```

The tests assert on the header and the log line but do not print them. To
print them, a throwaway script outside the repo was built from
`imslp-download/timing_test.ts` itself, so it uses the same `timedCacheDeps`
and `timedImportDeps` wrappers and the same stubs. The script rewrites the
test's relative imports to absolute paths, then runs the test's `handlerFor`
once with an empty cache (miss) and once with the test's `cachedEntry` (hit).
From the repo root:

```
T="$(mktemp -d)"
R="$PWD/supabase/functions"
sed -e "s#'\.\./_shared/#'$R/_shared/#g" \
    -e "s#'\./timing\.ts'#'$R/imslp-download/timing.ts'#" \
    -e "s#'\./index\.ts'#'$R/imslp-download/index.ts'#" \
    "$R/imslp-download/timing_test.ts" > "$T/mocked_run.ts"
cat >> "$T/mocked_run.ts" <<'EOF'

for (const [label, initial] of [['miss', null], ['hit', cachedEntry]] as const) {
    const { res, header, lines } = await run(handlerFor(initial));
    console.log(`--- ${label} (status ${res.status})`);
    console.log(`Server-Timing: ${header}`);
    console.log(lines[0]);
}
EOF
deno run --config "$R/deno.json" --no-prompt "$T/mocked_run.ts"
```

Output with Deno 2.5.4. The durations differ slightly on each run.

```
--- miss (status 200)
Server-Timing: rl_ip;dur=0.0, auth;dur=0.0, elig_rl_del;dur=0.0, cache_read_claim;dur=0.0, lic_cache;dur=0.0, precheck_pace_quota;dur=0.0, lic_live;dur=0.0, imslp_wait;dur=1.3, imslp_cdn;dur=0.2, imslp_credits;dur=0.0, hash_upload_pub;dur=1.2, db_doc_write;dur=0.0, cache_release;dur=0.0, total;dur=4.1
{"cacheHit":false,"licenseHit":false,"tier":"pro","byteLength":2080,"fn":"imslp-download","status":200,"totalMs":4.2,"spans":{"rl_ip":0,"auth":0,"elig_rl_del":0,"cache_read_claim":0,"lic_cache":0,"precheck_pace_quota":0,"lic_live":0,"imslp_wait":1.3,"imslp_cdn":0.2,"imslp_credits":0,"hash_upload_pub":1.2,"db_doc_write":0,"cache_release":0},"coldStart":true}
--- hit (status 200)
Server-Timing: rl_ip;dur=0.0, auth;dur=0.0, elig_rl_del;dur=0.0, cache_read_claim;dur=0.0, lic_cache;dur=0.0, precheck_pace_quota;dur=0.0, db_doc_write;dur=0.0, total;dur=0.2
{"cacheHit":true,"licenseHit":true,"tier":"pro","byteLength":734003,"fn":"imslp-download","status":200,"totalMs":0.2,"spans":{"rl_ip":0,"auth":0,"elig_rl_del":0,"cache_read_claim":0,"lic_cache":0,"precheck_pace_quota":0,"db_doc_write":0},"coldStart":false}
```

What the mocked run does show:

- The miss runs `lic_live`, `imslp_wait`, `imslp_cdn`, `imslp_credits`,
  `hash_upload_pub` and `cache_release`. The hit runs none of them.
- `coldStart` is `true` on the first request in the process and `false` on the
  second.
- `byteLength` on the miss is the stub PDF's 2,080 bytes. On the hit it is the
  stub cache entry's `size` of 734,003, not a real file.
- In the stubs, `rl_ip`, `auth` and `elig_rl_del` wrap no-op functions, so
  their zeros say nothing about the real checks.
