# Reproducing the Chrome measurements

Use a clean local checkout of `31103b38a9b17b09af59ea8dae5d9e5238483867` for the baseline and this branch for the candidate. Keep this directory available outside the baseline build. The raw files are append-only during a run. Use fresh output paths each time.

1. Follow [the local QA guide](../../../docs/qa-lane.md). Use Node 22 for CI, Docker, psql and the repository Supabase CLI. Install with `npm ci`. For these captures both Vite builds used Node 26.7. Reserve ports 54421, 54422 and 5173. If occupied, stop here and choose an unused local setup. Never repoint these scripts at a hosted project.
2. Start a **disposable** copy of the local stack under project ID `cleffy328f`. In this run I exported the baseline with `git archive`, changed only the project ID in its supabase/config.toml, ran `npm run local:up -- --no-omr` there, and used its loopback .env.local for both builds. Remove provider API keys from the process environment. Verify the frontend Supabase URL resolves to http://127.0.0.1:54421. Keep local keys out of version control.
3. Run `env -u SUPABASE_URL -u SUPABASE_SERVICE_ROLE_KEY npm run imslp:seed` in the configured frontend checkout. Use the same catalog export, 244,670 rows. Then from that checkout run `bash scripts/qa/latency/fixture.sh` **once**, only on a new database. It adds 100 generated IDs, catalog titles and repeated demo cover images to the existing seeded QA subscriber. No real PDFs exist for these 100 cards. Use only imported scores for viewer tests.
4. In the local stack run `npm run functions:serve` with stdout and stderr redirected to a private local log. Start with the baseline functions. For the candidate apply only `20261228120000_imslp_lookup_batch.sql` via psql on 127.0.0.1 port 54422 and replace the changed function files in the local stack. Confirm hot reload or restart the local function server. The optional SQL experiment below is separate.
5. For each version, run `npm run build`, preserve dist in a separate directory and run `python3 scripts/qa/latency/preview.py /absolute/path/to/dist /absolute/path/to/run.ndjson`. Use the same **connected Chrome** window at http://127.0.0.1:5173/library. Check the asset inventory, QA account, dimensions, and the boot event. Reject a controlling service worker or any nonlocal backend. The preview serves an instrumented index without registering a worker. Leave it in front. Log in through the UI using the documented local seed.
6. Use [chrome.mjs](chrome.mjs) with the connected Chrome tool. It exports a factory for an existing tab, with no process creation or remote debugging. In the computer-use REPL, define the factory from its source without the export keyword. Check selectors against the current snapshot. Keep the returned driver alive between calls. Begin with Library open. Use `roundTrips(10)`, `idleRuns(10)`, `startSearch()`, `localSeries(popularQs,500)`, `repeatSuite()` then `keyLib(local)`. Each function is asynchronous. After waiting for quota headroom, use `freshWorks(2)` twice for independent metadata loads. Count all tabs and speculative lookups toward the existing limits of 40 searches and 20 work requests per minute. Stop on errors and honor retry times. Save failed rows and partial inputs.
7. For controls reload Library, run `libraryReady()` and `libraryTests(10)`. Press End from Recent once to load page two, confirm the new count, then use `finishJump()`, `measuredJumps(5)`, and `facets()`. Wait until scrolling stops between jumps. First-page counts change after imports. A jump to the previous end can miss the newly appended last card.
8. On the seeded **loopback** account only, review the work, publisher, eligibility, selected radio and Add state. `quietBatch()` runs the three selections in order and checks the new ID in Library before and after reload. Honor upstream pacing. Keep `ledger` after each document. Query the disposable database for the exact IDs and join documents.storage_path and source_filename to imslp_pdf_cache.storage_path and filename. Save the columns in [the reference ledger](../../../docs/performance/raw/local-ledger.csv). Verify IDs, owner, filenames, hashes, sizes, publisher and page counts. Delete only the newly created IDs, restricted to the seeded owner and recorded filenames, and verify zero matches on a fresh connection. Never delete shared cache objects. Stop only the test project.
9. For hosted reads, use the correct signed-in tab, check its visible identity and bundle, and start on Find with a settled Popular shelf. Use `run(tab,q1)`, `run(tab,q2)`, `run(tab,popularQs,true)`, `warm(tab,10)`. Navigate to Library before `navigate(tab,10)`. Save `data` as JSON and note which actions were served stale results. Polling yields bounds only. Export gateway request duration, method, function, status, region, version and UTC timestamp from the same observation window. Exclude secrets, IPs, individual user details and private titles. This driver has no hosted import path.
10. Export local logs with `python3 scripts/qa/latency/edge.py /path/to/private.log > local-edge.ndjson`. Keep all runs. To recompute the included tables run `python3 scripts/qa/latency/report.py` from repo root. The recorded baseline and v3 have paired main runs. Intermediate builds are exploratory. If using a new capture, update run metadata and ledger before comparing.

## Run order and reporting

To rebuild the checked-in report without a browser, use Python 3.11+ and the repository Prettier installation after `npm ci`. Run `python3 scripts/qa/latency/report.py` twice and check `git diff -- docs/performance`. It reads the frozen records, checks the import and work joins and updates the tables and embedded dashboard data. It assumes the archived block order, viewport, four filenames and recorded clocks. For new trials keep a separate directory, update those checks and the hosted action indices to match the actual run, and retain every partial session.

With the factory defined and the connected tab bound to `tab`, start a local trial with the following calls in the computer-use REPL. Split longer loops between calls as needed.

```js
const trials = chromeTrials(tab, (value) => nodeRepl.write(value));
await trials.libraryReady();
await trials.roundTrips(10);
await trials.idleRuns(10);
await trials.startSearch();
await trials.localSeries(trials.popularQs, 500);
await trials.repeatSuite();
await trials.keyLib(tab);
```

The repeat suite includes ten Moonlight fills, four sequential typing trials and the 17 mixed fills. Run the controls with more than 100 rows so the pagination labels match. The three PDFs were imported once each on cold shared storage, then three times each on warm storage per main build. Keep the shared PDF cache across runs. The first pass needs the local disclaimer acknowledged in the UI. If execution stops after Add, read the viewer ID or reconcile against the seeded owner's new rows before any further imports. Keep an interrupted run in the ledger.

For the matched follow-up after cleanup, sign out of the local QA account and sign back in for each build. Reload Library once, wait for the 100 fixtures, press End, run `finishJump()`, allow 500 ms for scrolling to settle and run `measuredJumps(10)`. Next perform ten cycles of `await tab.reload()` and `await trials.libraryReady()`. In that tenth page run `await trials.roundTrips(10)`. Preserve the last login as the marker for this block. Keep the tab visible until pending beacons flush.

For the regression suite use `npm run typecheck`, `npm run lint:check`, `npm run build`, and under Node 22 use `npm test -- --maxWorkers=5 --sequence.seed=1797482225781`. Run the repository Deno checks with its pinned version. In the local test database run `tests/sql/imslp_perf_cache_and_search.sql` with psql and inspect the boolean results.

## Database-only experiment

The [catalog script](catalog.sql) is **only** for a disposable isolated local database with the batch RPC installed. It takes an exclusive lock and rewrites the table inside a transaction, including a copy of the proposed stored-vector change. It rolls back. Run with `psql -XqAt -h 127.0.0.1 -p 54422 -U postgres -d postgres -v ON_ERROR_STOP=1 -f scripts/qa/latency/catalog.sql | grep '^{' > catalog.ndjson`. Verify search_terms is absent afterward. This test uses token arrays without frontend aliases or MediaWiki. Fingerprints cover ordered candidate IDs. It cannot validate final application ranking alone.

## Matched hosted follow-up

The original production run in step 9 is separate. For the paired windows, verify the signed-in account, project, deployed script asset and Library contents in connected Chrome. Check both original links privately. Use the same visible window and dimensions, here 2056 × 1142. Create a new driver for each tab. Recheck visible selectors before running each block and allow time for the rate limits. These blocks make no imports.

```js
const matched = chromeTrials(tab, (value) => nodeRepl.write(value));
await matched.hostedPicks();
await matched.hostedQueries();
await matched.hostedRepeats();
await matched.hostedIdle();
nodeRepl.write(matched.data.length);
```

Run the blocks individually. They consolidate the actions used during manual measurement. There should be 13, 55, 107 and 137 cumulative observations. The first dev pick had a longer operator pause of 3,819 ms. The helper standardizes the reading pause at 500 ms. Clear to the visible Popular shelf between searches. For facets require a busy transition and the new status. If the transition is missed, keep the failure. The idle block ends on Find. Leave the tab in Library. Do not save private account, document or session information from snapshots.

For a local export, start `python3 scripts/qa/latency/collect.py /private/tmp/new-observations.json` with an unused path. In connected Chrome open http://127.0.0.1:58129/trials, fill the Trial rows field with the reviewed JSON array, then click Save local copy. Check the count, stop the server and close that tab. Export only sanitized rows. Capture authorized gateway logs for the same UTC window, plus work and download handler fields. Retain preflights. Normalize time to UTC and verify function, method and timestamps before attributing an event. Record category readiness with the read-only query in [environments.json](../../../docs/performance/raw/environments.json).

### Manual dev imports

Only on an authorized dev account, confirm the project, owner and pre-test document links. Search, open and verify each public-domain selection separately. These trials used Ullstein 1918 for Moonlight, Bessel for Für Elise and the explicitly selected E. Fromont 1905 SheetMusic 29267 radio for Clair de lune. Recheck eligibility and the enabled Add button. Record the activation start and end. Poll for Back to library and the first visible `canvas[data-page-index="0"]` over 300 × 150 pixels. Record screenshot sample times and whether page content is visible. Keep blank samples. A sized canvas is insufficient.

Record the new ID from the viewer immediately. Measure Back to library through the exact link and verify it again after reload. Match only the newly logged IDs to the authenticated owner, source filename, license, PDF hash, bytes, pages, timestamp and annotation count. Verify HTTP 201 and storage status. Do not retry an ambiguous Add. Reconcile it first. Remove only the verified new, unannotated IDs through the UI. Verify on a fresh database read that none remain and that the original links are unchanged. Use the fields in [the import log](../../../docs/performance/raw/development-imports.json) and [the ledger](../../../docs/performance/raw/development-ledger.json).

## Isolating the ranking cutoff

The local disposable database must contain the original search function, the batched RPC and the same seeded mirror and 100 fixtures. Use Node 26.7 with the installed dependencies. Run from the repository root with the local psql connection configured. Both SQL scripts use read-only transactions. Use a new output directory for each run.

```sh
run_dir=$(mktemp -d)
psql -XqAt -h 127.0.0.1 -p 54422 -U postgres -d postgres -v ON_ERROR_STOP=1 -f scripts/qa/latency/cutoff.sql > "$run_dir/candidates.ndjson"
psql -XqAt -h 127.0.0.1 -p 54422 -U postgres -d postgres -v ON_ERROR_STOP=1 -f scripts/qa/latency/cutoff-ties.sql > "$run_dir/cutoff-ties.ndjson"
node_modules/.bin/rolldown scripts/qa/latency/cutoff.mjs --platform node -f esm -o "$run_dir/replay.mjs"
node "$run_dir/replay.mjs" < "$run_dir/candidates.ndjson" > "$run_dir/cutoff.ndjson"
```

The compact output stores each unique ordered candidate array and ranked first-page ID array once, followed by timestamped references. The five terms have no aliases or extracted periods, resolve locally and use the default Piano group. The replay calls the application's ranking and facet functions. The reconstructed text hash is a diagnostic. The comparison uses IDs. The second SQL script independently checks the 29-character title group identified by comparing the ID sets. If new differences arise, inspect their lengths and rank scores afresh. Query plan choice and worker scheduling can change the number of distinct results. The report verifies all observed candidate membership differences against the tie group.

## Dev release replay

The earlier blocks above describe the historical comparison. For the follow-up, compare the application code at `988b7d90` and `8a9f476d` with the recording scripts in this checkout. All raw inputs and scripts are local to the performance branch. To validate the saved observations without network or browser access, run these from the root with Python 3.11+ and the checked-in project's installed dependencies.

```sh
python3 scripts/qa/latency/report.py
python3 scripts/qa/latency/dev_report.py
npx prettier --write docs/performance/dev-release.md docs/performance/dashboard.html
git diff -- docs/performance
```

1. On a fresh isolated loopback stack use `bash scripts/qa/latency/fixture.sh 112` instead of the 100-row run. This is a one-time setup. Keep the same cached cover revisions and account for both builds. Install the two application migrations ending in `imslp_lookup_batch.sql` and `imslp_stable_cutoff.sql` locally, in timestamp order. Repeat the cutoff script and Rolldown replay with the latter applied. The stored-vector trial is independent and unnecessary here.
2. Build the two frontend versions with identical local Supabase settings. Run `python3 scripts/qa/latency/preview.py /absolute/before/dist /private/tmp/paired.ndjson /absolute/after/dist`. The server alternates the entry document in ABBA order. Keep one visible, authenticated connected Chrome tab at the loopback Library and run `await trials.alternatingLibrary(40)` in blocks. The first page includes 100 links. Search for Beethoven should return 38. Stop and record the state if paging, authorization, or navigation breaks that assumption. After paging to 112, time ten pairs of End and Home. The observer joins events to boots by time origin even when beacons are recorded out of sequence.
3. For an authorized hosted run, confirm the origin, Supabase preconnect, entry script, viewer role, initial two links and viewport. Use the four matched blocks above from Library, then return to Library. Capture the 137 rows before any supplemental actions. Use `await matched.hostedRank(5)` for the additional five fresh pages. Respect the search limit. In this capture the visible result checks were identical on all repeats.
4. For early selection, return to Library, navigate to Find, wait for Popular, fill one of the four named queries and poll `searchProbe` for `target`. Inspect the enabled exact visible title while `aria-busy` is true. Press Enter on that title, time `edProbe` through `add`, compare heading, edition count and publisher with the settled selection and return to Library without activating Add. Only the separate manual dev import procedure above creates any document.
5. Compare the two read-only SQL paths using [dev-cutoff.sql](dev-cutoff.sql). These queries cover the same tokens. The snapshot uses the ready Piano category to exercise the index, while browser traffic uses the full seven-category group. Log only timing, function, status, cache, version and region fields. UTC windows for the two matrices were 14:40:28–14:43:52 and 14:46:42–14:48:11. Additional windows were 14:48:12–14:48:47, 14:49:05–14:51:40 and 14:57:09–14:57:25.
6. The follow-up script asserts this capture's row counts, file hashes, signal names and layout. Keep new captures separate. Update the build names, page sizes and assertions for a new run and keep the previous evidence intact.

## Catalog and PDF follow-up

Run `python3 scripts/qa/latency/catalog_pdf_report.py` from the repository root with Python 3.11+. It uses only checked-in inputs. It validates the full snapshot, ordered ID and text comparisons, all 49 local test IDs, handler timings, page marks, cleanup and alternating build order. It prints comparison rows and rewrites three derived CSVs under docs/performance/raw. The report uses medians, nearest-rank p75 at ten observations and p95 at twenty. Compare the printed values with [the December follow-up](../../../docs/performance/catalog-pdf.md).

### Dev checks

Use the dev-only project in the report. [catalog-audit.sql](catalog-audit.sql) and [catalog-cutoff.sql](catalog-cutoff.sql) are read-only. Save sanitized row arrays in a new run directory. Compare membership digests, completed generations and readiness with the snapshot before drawing conclusions about ranking. The captured pre-backfill state is historical. Do not remove live categories to create a control.

Use the same Chrome driver and authenticated session as the dev release. Start at Library with the catalog server, origin, shell and original link count verified. On a fresh page call `hostedPicks()` then `hostedQueries()`. Compare the 53 actions following the Find navigation. New results may have different live snippets, so match work headings, publishers and enabled Add. Include `hostedRepeats()` and `hostedIdle()` for the longer series. Respect per-minute limits before running `hostedRank`. The recorded additional ranking run uses three fresh pages of sonata, Bach, Beethoven, nocturne and piano. Keep full ordered text hashes and counts. Save the matching sanitized gateway and handler log windows, including live lookups and catalog coverage. Close the temporary tab afterward.

### Loopback only

1. Use the isolated QA project and production preview described above with Node 22.24, 112 fixtures, the existing seeded subscriber, and already cached public-domain scans. Use b75da005 as the control and 86551578 for the combined local candidate. The control application tree matches 4c8a0409. Preserve both dist directories. Confirm loopback endpoints before starting the driver. No deployment is required.
2. Use the baseline functions first. For the candidate, on the **local disposable** database only, apply `supabase/migrations/20261228120300_imslp_import_preflight.sql` after the two earlier IMSLP migrations. Refresh the local PostgREST schema cache, run `tests/sql/imslp_perf_cache_and_search.sql` with psql and check zero failures. Use the candidate download function in the local project. Confirm the import_preflight span. Run the repository Deno checks and include `supabase/functions/imslp-download/preflight_test.ts`.
3. Construct `chromeTrials` as above. The new methods only run on the seeded local account. Index 0 selects Ullstein Moonlight, 1 selects Bessel Für Elise, 2 explicitly selects E. Fromont SheetMusic 29267. Verify edition choices and eligibility on screen before the series. Use `await trials.pdfImport(i)` per entry in `[0,1,2,0,2,0,1,0,1,2]` per build. The first trial measures startup separately. Review and retain each emitted ID immediately. Respect the 10/min caller budget and upstream pacing, including any other tabs. Thumbnails and the exact new link must be checked independently. For each return, the origin observer records the first five titles and covers.
4. For identical saved files pass the original three IDs in edition order to `await trials.pdfReopen(ids, order)`. Start preview.py with control dist, fresh output, candidate dist. The first full page request must start the ABBA sequence. Use four consecutive page requests for each order in `[[1,0,2],[2,1,0],[0,2,1]]`. If the tab opened on the first sample, pass false for the third argument of pdfReopen on that sample. Check every bundle in the boot rows. For the additional import/cover comparison use the same candidate server and an initially clean fixture. Repeat four imports per edition, control then candidate twice then control. Pass false for the second argument to pdfImport on the first already-loaded sample. Leave 600 ms for the Library observation after each return.
5. Extract only download timings with edge.py from timestamped local logs. Match each UI ID to the QA owner, active row, source license, filename, page count, verified shared hash and size, time, revisions and absence of annotations. Verify after reload. Use the exact matching card's Score actions menu to remove only the newly verified copies. Confirm zero matching documents and thumbnail objects in a fresh local database connection and retain the shared PDFs. Stop the preview and only the disposable stack.

## Dev release 896

Run `python3 scripts/qa/latency/dev_imports.py` from the repository root to recalculate [the comparison](../../../docs/performance/dev-imports.md) with no network, credential or browser access. It rewrites only [the import CSV](../../../docs/performance/raw/release-comparison.csv). The before and after blocks each contain 94 initial rows and 92 repeat rows. All timestamps use UTC and all durations use milliseconds. The first record identifies the web bundle and viewport. Subsequent rows use the DOM signals described above. A lower bound of zero means the first probe already saw the signal.

For a new authorized dev comparison, use the same connected Chrome profile, account, backend, viewport and the manual dev procedure above. Capture the fresh baseline before merging. Verify the deployed module, database history, service grants, Edge version and the active account after rollout. Follow the recorded tags and query order in [the baseline](../../../docs/performance/raw/release-before.json) and [its repeat](../../../docs/performance/raw/release-before-repeat.json). Use exact edition selectors and compare the live eligibility and selected radio to the ledger. The Fromont default is a different scan. Keep original links private. Stop and reconcile uncertain actions before proceeding.

For each Add, observe Back to library, the first visible page-zero canvas above 300 × 150 and a 320 × 130 crop centered horizontally at 28% of the canvas height. Take samples 0, 230, 520, 960, 1700 and 2800 ms after the first sized canvas. Keep the actual bounds of each sample and mark content only once the crop shows notation, a title or a contents table. Store the new ID immediately. Verify the new link via Back and again via reload. Export timing records through the write-once local form. Match the exact IDs against confirmed new dev rows, check the PDF metadata and absence of annotations, and remove only those verified copies via their own cards. Allow normal Library cleanup to finish before rechecking database and thumbnail counts.

Record the three IMSLP endpoints' Edge and handler timings and the corresponding API origin durations in the [manifest windows](../../../docs/performance/raw/release-manifest.json). Save methods, statuses, versions, durations and endpoint names without private paths, queries, URLs or headers. The SQL execution comparison uses cumulative aggregates for the three public RPC names only. No statement text or caller identifiers belong in the report.

### Local search comparison

1. Use the `cleffy328f` disposable stack with 244,670 works, the local ports above and the repository Deno version with dependencies cached. Replay the ordered migrations through `20261229120100_imslp_search_preflight.sql` on the local stack only. Run the IMSLP SQL proof and the ordered replay proof with psql. Verify the local PostgREST schema has reloaded.
2. Run `bash scripts/qa/latency/search-roundtrips.sh /path/to/local/cleffy328f-project > /private/tmp/new-pairs.ndjson` from the candidate checkout. The script uses the CLI status of the local fixture, checks its project and API URL, and runs Deno with a loopback-only network allowlist. It needs the dev merge commit available in Git. No hosted account or browser is involved.
3. Each block uses one full local 40-request window. Start with an empty or expired local search bucket. Allow it to expire between blocks. This is a handler comparison against the local catalog. A live MediaWiki fallback stops the run. Keep any partial file with the stopping reason, as in [the exploratory block](../../../docs/performance/raw/local-search-partial.ndjson). Use new paths for further runs.

## Dev release 897

Run `python3 scripts/qa/latency/search_release.py` from the repository root with Python 3.11 or newer. It needs no network access. It validates [the release record](../../../docs/performance/raw/search-release.json), the signed-in comparisons, SQL deltas, two regional pairs per query across versions, local build order and all 21 cleanup records. It prints milliseconds and regenerates search-mixed.csv, search-adds.csv, canvas-opens.csv and canvas-imports.csv in docs/performance/raw. The files containing raw observations are inputs. Use new filenames for new trials.

### Signed-in runs

Use the connected Chrome tab and the helpers in chrome.mjs above. Restrict these trials to dev.cleffy.io, its dev preconnect and the designated Teacher. Confirm the current live function versions, bundle, viewport and original link set on each side. Do not restore or redeploy an old dev build for reproduction. The preserved before data is the historical control.

1. From Library use hostedPicks and hostedQueries. Run five keyboard and five click round trips between Library and Find, ending in Library. Use the actual card image check in libraryProbe. Retain each result in action order, including failures. The reference trace is [search-before.json](../../../docs/performance/raw/search-before.json). Its array offsets below include the initial build record.
2. Rows 76–84 cover three imports. Follow the dev import protocol above with the same public-domain editions, in order. On dev, use the signed-in UI, never the local QA helper. Record ID immediately, verify it after Back and reload and check ownership and file identity before cleanup. Crop page zero horizontally centered, 320 × 130 CSS pixels at 28% of height. Sample at offsets 0, 170, 350, 540, 740, 960, 1200, 1460, 1740, 2050, 2400, 2800 and 3400 ms after sized canvas detection. Use actual sample times. Inspect image content manually, compare the first positive crop bytes across arms, and preserve any later blank samples. No account identifiers, original Library links or signed URLs in exports.
3. Rows 85–146 cover five cycles of the four popularQs, opening each top result. Alternate immediate and 650 ms selection with the same schedule as the reference thinkMs values. Use measure with edProbe until enabled Add, then Back and clear. Return to Library. Rows 147–176 repeat reload, idle Find and Library ten times. Remove only verified trial IDs. Recheck the original link set and database counts.
4. Record dev pg_stat_statements calls and total_exec_time for the rate, snapshot, search preflight and import preflight RPCs before and after the final block. Never reset shared counters. Rows 177–212 repeat q1 and q2 without picks, clearing between fills, and finish in Library. Compare counts against the independent PostgREST trace and narrow gateway window. Wait for log ingestion and preserve early exports. Reject contaminated windows for SQL attribution. Use the same quota spacing and stop on any unexpected account, limit or handler error.
5. Separately, when authorized for remote dev reads, pipe only the public dev anon key through stdin to dev_placement.py. The script refuses redirects, pins the dev endpoint, waits 1.4 s between requests and stops on HTTP errors or different paired results. It never imports. Run outside the browser and SQL windows with at least 20 calls remaining in the current search budget. Do not supply an authenticated session or privileged key.

```sh
awk -F= '$1=="VITE_SUPABASE_DEV_ANON_KEY" {print $2}' .env.production | python3 scripts/qa/latency/dev_placement.py
```

### Local viewer trials

Use the seeded loopback stack described above. The local controls used the viewer from ebb7d4e5. Build the candidate by applying only the PdfProvider change in 187ad738. Trial 14 instead used the discarded patch in docs/performance/raw/worker-experiment.json, stored only for reproducibility. Never combine those two experiments. Serve each pair with preview.py and a fresh log.

- Trial 14 used three local pdfImport calls in edition order, one reload to verify, then the saved-score sequence. Keep the three new IDs for both arms of both experiments. Trial 15 started directly on the saved-score sequence. Each full navigation advances control, candidate, candidate, control. Pass false on the first call if the first document is already open.
- For each order in `[[1,0,2],[2,1,0],[0,2,1],[2,0,1]]`, call pdfReopen four times. This run used 1,250 ms reading time on Bessel and 750 ms on the others. The timing endpoint is the first page paint mark, independent of dwell. Check the boot bundle and viewport on every page.
- In trial 15, run four fresh imports of Bessel then four Ullstein. Make a separate visual pass in order 0, 1, 2 on the last control. Reload twice for the same pass on candidate, then twice more to realign the alternating builds. Run four Fromont imports. Observe the 10/minute user limit, return and reload each new ID, then apply the exact-ID cleanup protocol. The analysis excludes extra visual reopens from the timed blocks and keeps their raw marks.

## Dev releases 905 and 908

From the repository root, run the following offline with Python 3.11 or newer, with assertions enabled. [Release notes](../../../docs/performance/regional-viewer.md) describe the live checks. The replay needs no browser, credentials or connection.

```sh
python3 scripts/qa/latency/regional_viewer.py
git diff -- docs/performance/raw/live-*.csv
```

The script reads the archived JSON, validates the cohorts, matches each import by ID, timestamp window and scan, verifies region, function version, request counts and cleanup, and writes four CSVs. The `east`, `west` and `viewer` names mean fresh pre-release dev, #905, and #905 plus #908. Each recorded action has the same position across builds. `live-pairs.csv` compares like positions. The lower bound on time saved is the earlier run's lower endpoint minus the later run's upper endpoint. Reverse the endpoints for the upper bound. Intervals touching zero count as overlapping. These are observation bounds, not statistical confidence intervals.

### Repeating the signed-in sequence

Use the connected Chrome tab and the read helpers from [chrome.mjs](chrome.mjs) in a separate recording directory. For authorized dev trials, follow [the manual import safeguards](#manual-dev-imports). Keep local fixture and local PDF helpers on loopback. Preserve all partial runs and any stale bundle observations separately.

1. Start in Library on dev.cleffy.io. Check the visible Teacher account, original cards, dev preconnect and frontend asset filenames against the intended deployment. Confirm function version and execution region from dev request logs. Record UTC time, width, height and pixel ratio. Keep the native viewport fixed and check page geometry. If the entry is stale, open a new tab in the same signed-in Chrome. The archived runs use row zero for metadata.
2. Rows 1–55 follow `hostedPicks` and `hostedQueries`. Open Find, search for the four Popular targets, allow 500 ms to read, use Enter on the exact title, check the edition count, publisher and Add state, return and clear. Fill each query in `q1` and `q2`, clearing between them. Type the first two Popular queries key by key. Search Bach, apply Baroque then Violin and return to Library. Use `measure` and `searchProbe` for completion. Record count, first title and ordered label hash.
3. Rows 56–85 repeat reload, 1,450 ms dwell, Find and Library ten times. Check loaded images on the actual cards as well as titles. Rows 86–121 open Find, repeat the 17 mixed fills and clears, then return to Library. Allow quota headroom before each block and include prefetches in the counts. Respect retry instructions.
4. Rows 122–142 contain seven sets of search, pick after 500 ms and Add. Record one Ullstein setup with a single reference crop. Then run Ullstein, Bessel, E. Fromont (1905) twice in that order. Verify the selections against [the reference files](../../../docs/performance/raw/search-before-ledger.json) using the public-domain editions. Immediately ledger each new ID. Check viewer controls, first sized page-zero canvas, visible page content, Back to the correct card and persistence on reload.
5. For timed Adds take a 320 × 130 CSS pixel crop from the canvas at `round(left + width / 2 - 160)`, `round(top + height * 0.28)`. Target offsets from canvas detection are 0, 115, 245, 380, 540, 720, 920, 1,170, 1,450, 1,800, 2,200, 2,690 and 3,200 ms. Record the actual start relative to input completion and finish relative to input start for every capture. Compare the crop bytes with the inspected reference for each scan. Keep sizes, content checks, equality flags and further blank observations. The replay validates recorded comparisons. It does not reprocess screenshots.
6. Rows 143–154 open only the six new timed IDs. Use Enter from Library and return after each. Number the three scans 0, 1, 2 in import order and alternate the two sets by group in `[[1,0,2],[2,1,0],[0,2,1],[2,0,1]]`. Sample at 0, 70, 140, 220, 320, 460, 650, 870, 1,160 and 1,520 ms.
7. Collect the matching dev window of gateway requests (`-edge`), timed function spans (`-handler`), sanitized HTTP origin records (`-path` and `-api`) and test-only database rows (`-ledger`). Omit account details, IPs, signed URLs, auth material and unrelated documents. Confirm owner, hash, size, pages, source license, new IDs, zero revisions and no annotations before removing only those test copies through the UI. Check the original cards again. Verify zero remaining matching document and temporary object rows including thumbnails after cleanup (`-cleanup`). Preserve shared scores and caches.

## Dev score trials 910 through 937

Run `python3 scripts/qa/latency/score_trials.py` with Python 3.11+ from the repository root. It uses only the standard library and the [saved local evidence](../../../docs/performance/raw/score-trials). It validates both ledgers, dimensions, sampled frame matches, backend versions, grouped counts and cleanup before regenerating `pdf.csv`, `summary.csv` and `comparisons.csv`. Assertions are required. This replay has no network or write access to the service. Re-running the browser portion creates real copies, so use the designated authenticated dev Teacher account with permission and an independent new ledger.

### Capture protocol

1. Use the connected Chrome session on the same machine. Confirm the account, HTTPS dev origin, project `qdbnlrgylelelvwbkvnm`, active entry script against the release record, viewport and device pixel ratio. A service worker may still serve the preceding shell after deployment. Start at `https://dev.cleffy.io/library?scoreTrial=control`. A full navigation selects exactly one setting. In-app navigation retains it until the next full navigation. Leave normal visits free of the parameter.
2. Preserve console messages filtered to `score-trial`. Each line has the setting, milestone and integer milliseconds from the page time origin. With the connected tab, use `await tab.dev.logs({filter:'score-trial',limit:1000})`. Split at the latest session-known, then at the current imslp-add-click or viewer-mount. Save ordered pairs including repeated marks through the final frame, before navigating back. Log the UTC action start, command completion and return separately. The replay takes the first occurrence of each mark. Compare the paired paint and confirmation on that action before taking medians. Never export request credentials or signed paths.
3. For the small Library, alternate control and `library` in forward and reverse blocks. Record time to the first observed real titles and loaded covers on reload and on return from Find a score. Also capture cache and network marks. For the populated Library, keep exactly the same links before and after, poll the rendered document links on reload, and record changes as [elapsed ms, total, original count, new count, previously removed count]. Stop only when the expected IDs are present. Record the first refresh separately. Blocks 21 and 23 each contain eight reloads. Block 22 primes the new snapshot. This observation includes browser command scheduling.
4. Search moonlight, fur elise and clair de lune. Match the edition by publisher, filename, page count, bytes and digest in the [first ledger](../../../docs/performance/raw/score-trials/ledger.json), rows 2–4. Select only an eligible edition in the normal flow. Record each new ID immediately from the resulting document link. Keep at most nine Adds per rolling minute and respect stricter server responses. Return to Library, check persistence after reload, then open only the recorded copies. Before leaving the viewer require both pdf-page1-painted and viewer-confirmed. Compare the same page-one region with the seed image for that scan and record backing size, on-screen dimensions and equality. Use `canvas[data-page-index="0"]` for the base layer. Record detach events before requesting navigation back. A canvas alone cannot establish a usable page.
5. For #910 use control, transfer, raster, join, then reverse. Use the three scores in forward order, reversed in the second half. Keep one setup Add and the first uncached Fromont Add separate. The warm replacement was captured after the first transfer block. For #913 use blocks 10 (three seeds), 11–14 (control, bytes, bytes, control), and 15–18 (page, control, control, page with two consecutive opens of each seed). Consult the UTC rows for the interleaved order. Compare the same #913 browser control with blocks 19–20 after the v170 function deployment. After the snapshot fix repeat the byte trial in blocks 24–27. For #937 compare four blocks of six reopens per build, 28–31 and 32–35. Reverse the scan order on alternating blocks.
6. Correlate dev gateway requests and function spans by UTC windows from action to return. Require a unique download POST, handler, matching size and region per import. Distinguish authorization and signing from transfer, credential-free Storage GET status from browser ranges, and insert from background cover updates. Verify database creation time, original owner, public-domain source, file digest, page count, content revision and lack of annotations. Delete only matching new IDs through their own Library cards after checking the confirmation title. Keep the app open to finish its normal cleanup. Verify zero documents and per-ID objects in both buckets. Retain the shared originals.

[Interpretation and deployment record](../../../docs/performance/score-trials.md)

## Mobile reuse and preview trials

[Report](../../../docs/performance/mobile.md) · [Release and CI record](../../../docs/performance/raw/mobile/release.json) · [Per-action data](../../../docs/performance/raw/mobile/measurements.csv)

From the repository root, use Python 3.11 or newer with assertions enabled. This replay has no network dependencies and performs no account operations.

```sh
python3 scripts/qa/latency/mobile_trials.py
```

The replay checks the captured dev build, sample membership, ledger, hashes, access and paint markers, memory decisions, page geometry, reference crop checks, matched Storage requests, handler spans and cleanup. It regenerates `measurements.csv`, `summary.csv` and `comparisons.csv` under `docs/performance/raw/mobile`. Positive saved time is faster. Ratios divide baseline by candidate. Reopens pair by viewport and document ID. `medianPairedSaved` and `fasterPairs` use those pairs. The nearest-rank p75 and p95 require at least 10 and 20 observations respectively. `firstImage` uses the first qualifying preview frame or full paint, whichever comes first. `ready` requires both full paint and confirmation. `command` tracks UI driver time separately. All durations are milliseconds.

### Capture another signed-in dev sample

1. Use a temporary tab in the existing connected Chrome session. Verify the intended test account in the UI, dev origin, project preconnect, deployed script and digests in the release record. Use the current approved dev build for a new sample and store it separately. The historical script checks the exact builds and counts in this capture. Never switch backend, clear site data or launch an isolated browser.
2. Use [mobile_capture.mjs](mobile_capture.mjs) with the connected tab and viewport capability. It contains the reusable capture steps. Supply the verified entry path including `/assets/` to `mobileCapture(tab, viewport, expectedEntry)`. Call `start(arm, mem, block, width, expectedLinks)` for each block and save its return value. Use original Library paths observed at setup to check the reload. Width 390 selects 390 × 844, width 768 selects 768 × 1,024. Expect pixel ratio 1. The dev-only URL is `/library?scoreTrial=control` with the single arm substituted. For competing and zero headroom append `&scoreMemory=pressure` and `&scoreMemory=exhausted` respectively. Omit the parameter in regular conditions.
3. Use the exact public-domain editions and user-visible controls from the preceding protocol. Preserve the rate limits. For each action call `measure(block, kind, i, pass, action, recordId, reference)` with the start result, kind `add` or `reopen`, scan index, pass number, a callback clicking the verified Add button or test-copy link, and an immediate ID ledger callback. For Add, refuse any pre-existing ID. On reopen require an ID from the new ledger. Use null for the initial reference and keep the returned screenshot bytes in memory per scan and viewport. Retain the returned row, including all failed comparisons. Record failures and recover the new ID from the Library if navigation fails. Return via Back to library after each capture. Record return timing separately. Use a finally block to call `reset()`, then return to dev with trial parameters removed. Do not persist account identifiers, cookies, signed URLs, or images.
4. In setup block 0, Add one copy each of Ullstein, Bessel and Fromont on the phone and reopen them on the tablet. Exclude those six setup actions. Use these IDs for the page comparisons. Blocks 1–10 use the phone and 11–20 use the tablet. For each size use the control and bytes arms for duplicate Adds. Separately compare control and page for two consecutive opens per scan. Repeat both comparisons under pressure, then run each candidate with no headroom. The exact scan order, settings, action timestamps and pass numbers are in [reuse-browser.json](../../../docs/performance/raw/mobile/reuse-browser.json). Keep the first and second opens separate.
5. On the preview build, compare three control and three draft Adds on the phone (21–22), then reverse the order on the tablet (29–30). These are 12 new copies. Verify that each has a published thumbnail with matching content revision before the next comparisons. Within each size, compare `remote` against `cover` on the same IDs. For first private reads use blocks 23/24 and 27/28 on the phone, 31/32 and 33/34 on the tablet. Reverse the arm order on the second group at each size. Keep 25/26 and 35/36 as separate repeat-image comparisons. Both arms skip local viewer copies. Only the candidate requests the private thumbnail. See [preview-browser.json](../../../docs/performance/raw/mobile/preview-browser.json).
6. Match dev telemetry by UTC windows, with unique assignment and 20 ms clock tolerance for metadata GETs only. Keep gateway method, route without identifiers, timestamp, duration, status, region and function version. Retain handler phase durations, cache and license outcomes and byte counts. Compare completed PDF GETs and private thumbnail GETs separately. Use the preceding ledger and cleanup protocol on the new copies only, including verification of both storage buckets and a fresh signed-in Library load. Do not reuse historical IDs for live testing.

## Filter-only browsing

[Archive report](../../../docs/performance/browse.md) · [Paired observations](../../../docs/performance/raw/browse/pairs.csv) · [Dev server queries](../../../docs/performance/raw/browse/server-queries.json)

### Offline replay

Use Python 3.11+ from the repository root. The command validates the captured data, writes the three CSVs in `docs/performance/raw/browse` and updates the self-contained browse chart in the dashboard. No live account or network is needed.

```sh
python3 scripts/qa/latency/browse_report.py
```

With the repository's Node dependencies installed, check the dashboard controls, table values and local links offline.

```sh
node scripts/qa/latency/check_dashboard.mjs
```

The separate [local comparison](browse_local.sh) requires Node 22 with TypeScript stripping, Docker and the preloaded `public.ecr.aws/supabase/postgres:17.6.1.167` image. It creates a temporary network-isolated container with no published ports. Run from the repository root.

```sh
bash scripts/qa/latency/browse_local.sh > /tmp/cleffy-browse-comparison.txt
diff -u docs/performance/raw/browse/local-equivalence.txt /tmp/cleffy-browse-comparison.txt
```

The script checks the local catalog size, tests both versions, reapplies the migration and compares the first two 100-row pages of 12 cases in each of three sorts. It reads the same Popular titles as the Edge Function. It checks every ordered row, total, ID, title and timestamp, including empty pages. [The CI proof](../../../tests/sql/imslp_filter_browse.sql) runs in a rolled-back transaction and also checks access rules, regex matching, duplicate groups and pages. Its EXPLAIN check discourages sequential scans to test whether the index is usable without a machine-dependent timing threshold.

### Recapturing on authorized dev

1. Keep baseline and candidate recordings separate. Use the same connected local Chrome session, normal zoom, foreground window, account, build, catalog and network. Use the dedicated tab group named `🎼 Catalog browsing comparison`. Verify the account in the UI, the `https://dev.cleffy.io` origin and dev project preconnect. Do not store the account or credentials. Open Library, then Find a score. Require an empty input, List view and the initial Piano and Popular selection. Record the actual module entry and dimensions. Capture the dev function body digest and project migration version separately to identify which version ran.
2. [The capture helper](browse_capture.mjs) contains the steps for the connected macOS Chrome accessibility API. Supply the existing Chrome app and tab handles, the expected signed-in account label and observed entry path to `browseCapture`. Pass each exported block to the returned function with a callback that records its rows. The helper never launches a browser or signs in. Run the blocks in order. Reset returns to the default Piano state between independent selections. For the candidate, reload the same build to clear its in-memory search cache. Keep a separate warm-up selection of Chopin and reset it before timing. Leave enough time for the initial session to settle and observe the normal 40/minute search limit. Stop on a focus change, timeout or server error and record what happened. Never replay an incomplete action silently.
3. The timer starts just before the filter click. Completion requires a changed ordered result list, the labeled total and the expected number of rows. It checks the first 100, all remaining rows if fewer, or 200 after Show more. The last negative sample is bounded using the preceding probe time, which gives a conservative lower bound. The first positive probe gives the upper bound. The capture keeps command time separately. Compare the ordered accessibility-label checksum, total, visible row count and Show more state. The short checksum is a diagnostic. The SQL test independently compares complete ordered rows.
4. Save each row under the column names in [before.json](../../../docs/performance/raw/browse/before.json). Use the exact UTC capture windows with [these three read-only log queries](../../../docs/performance/raw/browse/server-queries.json) on dev only. Keep gateway, handler and per-RPC times separate. Do not export authorization headers, actor identifiers or raw log bodies. Match events by timestamp between actions, require one successful POST and one browse span each and review any unmatched RPCs. Normalize all UTC timestamps to the recorded date. Re-run the offline replay on a separate copy if collecting new data. Keep old results as historical evidence.
