# Cleffy performance trials

**[Final dev comparison and archive decision](browse.md)** · [Interactive dashboard](dashboard.html) · [Raw observations](raw/browse/) · [Offline replay](../../scripts/qa/latency/README.md#filter-only-browsing)

On 21 December 2026, [PR #1358](https://github.com/maxharris1/Cleffy/pull/1358) fixed filter-only browsing on dev. Median server time fell from 699 to 443.5 ms across 20 signed-in actions. Piano and Romantic fell from 5,754 to 547 ms. Every pair matched on counts, order checksums and pagination. Two browser observations were slower despite faster requests. The [report](browse.md) includes these cases, the interrupted capture, release evidence and rollback instructions.

The reports below are dated experiments with different releases, fixtures and environments. Their ratios should not be multiplied. The broad 10× goal was reached for some actions only. The PDF experiments remain opt-in. The archive preserves the original production baseline and the dev and local trials separately. This final pass changed dev only.

## Follow-up experiments

**[Mobile layouts, memory limits and authorized first pages on dev](mobile.md)** · [Dashboard](dashboard.html) · [Comparisons](raw/mobile/comparisons.csv) · [Per action](raw/mobile/measurements.csv) · [Replay](../../scripts/qa/latency/README.md#mobile-reuse-and-preview-trials)

On phone and tablet layouts in signed-in desktop Chrome, verified PDF bytes avoided 12 duplicate downloads. Recent pages reached paint and confirmation in 130.5 ms versus 703 ms. All 18 attempts with no spare cache space fell back normally. A private thumbnail showed the first image sooner on an uncached viewer, but median full paint took 83.5 ms longer. New Add drafts showed no early frame. The trials remain opt-in on dev.

**[PDF, import and Library trials on signed-in dev](score-trials.md)** · [Dashboard](dashboard.html) · [Comparisons](raw/score-trials/comparisons.csv) · [Per action](raw/score-trials/pdf.csv) · [Reproduce](../../scripts/qa/latency/README.md#dev-score-trials-910-through-937)

On dev the Library stopped showing a stale two-title list in eight matched reloads. The new import path removes one database request. The opt-in repeat-import trial cut median Add to first paint from 2,494 to 1,039.5 ms. Immediate reopens reached both first paint and access confirmation in 134.5 ms versus 752.5 ms. Each PDF comparison has six runs per setting. These results cover three public-domain files on one desktop. Production was untouched.

**[Dev routing, storage signing and viewer releases](regional-viewer.md)** · [Dashboard](dashboard.html) · [Timings](raw/live-summary.csv) · [Paired observations](raw/live-pairs.csv) · [PR #905](https://github.com/maxharris1/Cleffy/pull/905) · [PR #908](https://github.com/maxharris1/Cleffy/pull/908)

On authenticated dev, routing cut the median import request from 1,572 to 606 ms. Complete search went from 537–605 to 344–373.5 ms. The separate viewer release showed a smaller and less certain improvement. All 25 dev test copies from these trials were removed. Production was untouched.

**[Earlier dev search release and local PDF trials](search-release.md)** · [Search measurements](raw/search-mixed.csv) · [PR #897](https://github.com/maxharris1/Cleffy/pull/897)

**[Earlier dev PDF release and database follow-up](dev-imports.md)** · [Before and after](raw/release-comparison.csv) · [PR #896](https://github.com/maxharris1/Cleffy/pull/896)

**[Earlier catalog and local PDF follow-up](catalog-pdf.md)** · [Query timings](raw/catalog-queries.csv) · [Local imports](raw/pdf-imports.csv) · [Saved PDF timings](raw/pdf-opens.csv)

**[Earlier dev deployment and comparison](dev-release.md)** · [PR #858](https://github.com/maxharris1/Cleffy/pull/858) · Dev only.

## Earlier performance trials

17 December 2026 UTC · Connected Chrome on macOS · Local branch `codex/cleffy-latency`

[Interactive dashboard](dashboard.html) · [Full tables and query comparisons](results.md) · [Raw observations](raw/) · [Reproduction guide](../../scripts/qa/latency/README.md) · [Implementation journal](#implementation-journal)

**Opening Find, locating a known Popular work and selecting it after a short pause each passed 10× locally. Complete search, immediate selection, Library loads and imports still have substantial waits.** Production and remote development ran their existing builds. These runs predate deployment. The 10× goal across workflows remains unmet. The follow-up covers ranking and authenticated dev performance. Mobile field testing remains open.

## What changed for a reader

Local medians in milliseconds compare the unmodified production build from `31103b38` with candidate 3. Each count is baseline / candidate. Savings and ratios use unrounded medians. Repetitions on this machine describe these trials. They do not estimate a population of customers.

| Milestone                                            | Runs    | Before | After | Saved | Speedup |
| ---------------------------------------------------- | ------- | -----: | ----: | ----: | ------: |
| First Find after idle, editable                      | 15 / 16 |  321.9 |  13.8 | 308.1 |  23.33× |
| Exact Popular target, excluding the parent suite     | 15 / 18 |  163.0 |   6.2 | 156.8 |  26.29× |
| Complete first ranked page, all four Popular queries | 20 / 24 |  162.8 |  34.5 | 128.2 |   4.71× |
| Complete first page or empty state, mixed queries    | 17 / 17 |  180.4 |  50.8 | 129.6 |   3.55× |
| Immediate selection to enabled Add                   | 8 / 12  |   52.8 |  20.4 |  32.4 |   2.59× |
| Selection after reading, verified warm metadata      | 9 / 12  |   54.7 |   4.5 |  50.2 |  12.16× |
| Sign-in to five titles                               | 2 / 2   |  211.2 | 117.3 |  93.9 |   1.80× |
| Return to five covers                                | 36 / 44 |   58.0 |  13.6 |  44.4 |   4.27× |
| Reload to five covers, mixed sessions                | 39 / 50 |  153.2 | 164.3 | −11.1 |   0.93× |
| Library search for Beethoven, single edit            | 10 / 10 |  400.9 |  24.0 | 376.9 |  16.70× |
| Add to confirmed save, shared PDF hit                | 9 / 9   |   76.9 |  64.6 |  12.3 |   1.19× |
| Add to first rendered page, shared PDF hit           | 9 / 9   |  707.7 | 369.4 | 338.3 |   1.92× |

[All iterations](results.md) include tail timings, regressions, per-document measurements, timeouts and sample sizes. The candidate eliminated most of the initial route wait. That saved about 308 ms entering Find and 310 ms mounting the viewer. It also made focus reliable in the measured desktop keyboard path, from 0 of 48 to 49 of 49 editable Find observations.

## Hosted baselines

### Production

The existing signed-in Teacher session showed two scores. I navigated between Library and Find before benchmarking. [Environment checks](raw/environments.json) associate bundle `index-BSuohGQm.js` with project `jibgwgosihadbjgxdsfe`. All seven tested keyboard categories were ready. There is no verified mapping from this bundle to a Git commit.

- [105 browser observations](raw/production.json) include 17 mixed fills. Median completion fell between **943 and 986 ms** and p75 between **1,172 and 1,234 ms**. Repeated Moonlight fills took 114–153 ms after the first. Median enabled Add for ten repeated selections fell between 0 and 44.5 ms. Mouse automation itself sometimes occupied 3.2 s. The five keyboard-only Find and Library return trials each yielded a median interval of 0–43 ms. These bounds cannot resolve small differences.
- [Gateway and handler records](raw/production-edge.json) cover the benchmark window. For 24 search POSTs the median was **801 ms** and p95 **1,110 ms**. Eleven preflights had a median of 97 ms. The first observed search OPTIONS and POST took 273 and 1,106 ms. Four work POSTs had a median of 1,060.5 ms. All four were metadata misses with live licenses. Window-level aggregates may include unrelated traffic.
- The first Moonlight work handler took 2,009.7 ms. It logged rate limiting at 461.6 ms, edition cache lookup at 429.4 ms, license read at 435.4 ms and license write at 440.7 ms. MediaWiki page fetch took 109.5 ms. Parallel spans can overlap. The preceding OPTIONS was marked cold and the POST was warm. The POSTs ran in us-east-1 while the database is in us-west-2. This supports a regional experiment. It does not establish a causal regional penalty.
- Automatic approval review rejected clicking Add for the E. Baudoux 1897 Satie arrangement. The reviewer required authorization specific to that persistent production score given the local alternative. I left the action blocked. Production still showed two scores. No production import, persistence, PDF or post-login cold-start speedup was measured.

### Remote development and matched production repeat

After the initial login attempt failed, the user signed in directly. The authenticated development bundle was `index-BvEeP5Is.js`, different from the earlier login bundle `index-JwSEb3Ou.js`. The frontend referenced the persistent development backend `qdbnlrgylelelvwbkvnm`. Production still served `index-BSuohGQm.js` against `jibgwgosihadbjgxdsfe`. Both Teacher Libraries held two original scores. The paired sessions ran in connected Chrome at 2056 × 1142. Each has 137 observations, starting at [13:06 UTC on dev](raw/development.json) and [13:21 UTC on production](raw/production-followup.json). Neither bundle has a confirmed Git revision. Starting signed in leaves the login-to-Library interval unmeasured.

- [Paired results](results.md#matched-production-and-remote-development-authenticated-chrome) put the median first Find after idle at **288–344.5 ms on production** and **283.5–353.5 ms on dev**. Each run saw 22 editable fields without automatic focus. Median completion across 17 single-edit queries was **1,112–1,149 ms on production** and **1,117–1,167 ms on dev**. The bounds overlap. The intervals reflect browser sampling. They do not measure statistical uncertainty.
- [Production gateway](raw/production-followup-edge.json) search POST median was **929 ms**, up from 801 ms earlier on the same build. [Dev](raw/development-edge.json) was **934.5 ms**. Median OPTIONS was 98 ms on production and 106 ms on dev. Dev Bach took 3,017–3,050 ms. The same window included a 1,855 ms OPTIONS followed by a 985 ms POST. All observed search POSTs ran in us-east-1. The dev database region is unconfirmed. A 10× production result would need the entire search to fit in roughly 115 ms. Eliminating only the 120 ms debounce would still leave a gateway median over eight times that budget.
- **Result counts differed on 12 of 17 queries.** Only four ordered text hashes matched across hosts, including the empty result. Snippets affect this hash. Production put Bach Album first for Bach while dev returned Beethoven’s Sonata No. 29 with a Well-Tempered Clavier snippet. Baroque plus Violin on Bach gave 10 rows on production and 35 on dev. Both dev catalog checks found five missing keyboard categories. Production had all seven. Missing categories can cause live fallback. Differences in code, data and caches prevent attribution to a single cause. On production alone, Bach changed from 49 to 50, Beethoven from 91 to 90, and nocturne and sonata changed text hashes at equal counts.
- On the first four selections, median time to enabled Add was **1,113–1,173 ms on production** and **1,923–1,988 ms on dev**. Production had four server metadata hits and dev had four misses. The same four edition counts appeared on both. Activation followed about 500 ms of reading, except the first dev pick at 3,819 ms. Even a cached production Moonlight handler took 1,529.1 ms, including 347.3 ms on rate checks, 387.5 ms on cache lookup and 791.2 ms on license reads. Nine in-page repeats after a fresh Moonlight selection gave median bounds of 0–46 ms on production and 0–34 ms on dev.

### Development imports

[Three public-domain editions](raw/development-imports.json) matched the local PDFs by byte count, page count and SHA-256. [Server spans](raw/development-edge.json) and [the import tables](results.md#development-imports) separate processing, database writes, storage and browser evidence. One trial per file cannot establish a percentile or a speedup.

| Edition                    | Shared PDF | Download POST | Document write | Add to viewer link | First visible page by |
| -------------------------- | ---------- | ------------: | -------------: | -----------------: | --------------------: |
| Ullstein, 1918 · 15 pages  | Hit        |      3,682 ms |       556.4 ms |     4,369–4,404 ms |             15,140 ms |
| Bessel · 4 pages           | Miss       |      5,764 ms |       474.4 ms |     6,396–6,431 ms |              8,771 ms |
| E. Fromont, 1905 · 8 pages | Miss       |      8,806 ms |       337.6 ms |     9,380–9,407 ms |             18,865 ms |

On the shared hit the handler still spent 3,601.7 ms, including 864.8 ms on eligibility, rate and deletion checks, 674.4 ms on cache read and claim, and 346.4 ms on license lookup. On the largest miss, hashing, uploading and publishing took 3,416.5 ms including a 2,925 ms storage origin POST. The upstream CDN took 311.6 ms. Reducing sequential backend calls and evaluating placement are priorities even on hits. The large miss also warrants a separate storage upload test. A 10× target on that POST would allow only 881 ms total.

The first sized canvas could still be blank. Bessel's canvas appeared by 7,144 ms and a sampled region was still blank around 8,100 ms. Page one was a printed catalog for Bessel and a title page for Fromont. Only Ullstein started with music. Visual checks included operator delay, especially on Ullstein and Fromont. These upper bounds cannot resolve actual first paint or first usable notation. Storage GET origin times exclude the remainder of the browser transfer.

[Database rows](raw/development-ledger.json) confirmed all three exact IDs, ownership, license and zero annotations. Each document returned HTTP 201, opened, appeared in Library and survived reload. I removed only those IDs through the UI. Chrome showed the same two original links afterward. [A fresh database check](raw/development-verification.json) found **zero** of the three remaining. Normal shared PDF cache entries, usage records and telemetry may persist. No hosted migrations, deployments, infrastructure, subscription or account setting changes were made.

### Local

Both sides used Vite production builds at 127.0.0.1 port 5173 against the isolated project `cleffy328f` on ports 54421 and 54422. The seeded QA subscriber had Personal access. No tier was changed. The catalog held 244,670 real works. The Library started with 100 generated IDs with catalog titles and repeated demo imagery. These fixtures have no score PDFs. They exercise mounting, sorting, paging and image delivery and underrepresent a diverse collection. Real imports were used for the viewer.

The four measured [bundle identifiers](raw/environments.json) and boot events identify the measured builds. Local viewport was 1869 × 1038. The hosted runs used a larger Chrome viewport. Candidate measurements never used the production database. Device, user role, catalog, network and library size differ across environments. Calculate speedups only within the local comparison.

## Where the time went

### Find and search

Library schedules the Find module after it has data. Ready modules render synchronously, with a lazy fallback chosen once per mount. The field mounts ahead of the full shelf. Following the focused Find link on a fine pointer moves focus to the field. Warm Find was already fast at 16.5 ms and reached 12.1 ms. Its p95 rose from 19.9 to 25.4 ms.

The page computes up to six openable Popular matches from existing titles, labels and aliases under the current shelf filters. A separate heading and busy state distinguish these from ranked results. The four monitored titles were Beethoven's Sonata No. 14, Für Elise, Debussy's Suite bergamasque and Satie's 3 Gymnopédies. The Debussy query names a movement, so the headline excludes the suite. Across all four the target median fell from 162.7 to 6.2 ms and p95 from 249.9 to 24.9 ms. The **complete** first page p95 only fell from 249.9 to 210.4 ms. This measures the first returned page, with Show more still available.

| Mixed search stage, 17 queries | Baseline median | Candidate median |
| ------------------------------ | --------------: | ---------------: |
| Input to resource start        |           122.0 |              7.1 |
| Browser request                |            36.1 |             30.8 |
| Response end to eligible frame |            20.7 |             11.8 |

Most of the benefit is from skipping the 120 ms typing delay on complete edits, including pastes and intentional facet selections. Single-character typing retains a debounce. Completed, index-ready searches use the existing 30-entry, five-minute cache keyed by query, filter, order and page. Repeating Moonlight improved from 139.8 to 17.6 ms. Clearing improved from 28.7 to 7.4 ms. A rapid sequence through Chopin, Bach, Beethoven and Moonlight finished with the expected 37 rows. Edits invalidate older requests and their responses. A duplicate Enter during an active search shares its result.

**Correctness gate.** Ordered visible text hashes and counts matched on 20 of the 21 main query pairs. “sonata” returned 48, 50 and 51 rows on baseline, v2 and v3 respectively. Repeating the original SQL also produced two orders near its limit for sonata and piano. This demonstrates existing instability. It does not explain every application-level difference. The new snapshot delegates to the original ranked function and preserves the order it receives. The [cutoff replay](results.md#cutoff-and-ranking-replay) below isolates this risk. Check ordered candidate IDs, aliases, overlap, facet results and pagination at the cutoff before any release. The two measured Bach filters each retained the same ten displayed rows across builds. The misspelling still took 229.8 ms and no-match rose from 161.8 to 170.6 ms. Two completed typed samples on v3 are insufficient for a typing claim.

A 10× mixed target requires about 18 ms end to end. The median local request alone took 30.8 ms. A worker with a compact versioned title and alias index could cover more exact selections. Matching complete results also needs category refresh, identical tokenization and ordering, live fallbacks and a way to invalidate stale snapshots. The existing Popular data avoids a full catalog transfer and persistent second index. Streaming approximate rows would leave the complete-results constraint in place.

### Editions and Add

A likely result can start a metadata lookup after 160 ms. Hover, focus and pointer-down also indicate intent. A tap joins any in-flight lookup. A settled work can render in the selection's own update. The speculative path limits starts to four per minute per page, skips hidden or data-saving sessions and waits if another lookup is active. Tabs do not coordinate this budget. No PDF is fetched speculatively. The import endpoint still checks permission, geography, license, current blocks, quota and ownership.

The four works showed **123 / 44 / 145 / 63** edition choices in Chrome. The handler observed **131 / 50 / 154 / 67** PDF titles upstream. Those totals measure different things. This verifies that the pickers opened, with publisher, recommendation and Add, plus selected real downloads. It does not audit every arrangement or establish that every file is eligible.

Reading trials waited about 500 ms **after ranked results** before activation. The wait is outside the click-to-Add metric. Three of twelve baseline reading trials missed the metadata cache. All-trial medians were 58.0 to 4.5 ms. Requiring a confirmed metadata hit still gave 54.7 to 4.5 ms. Immediate picks reached 20.4 ms. With identical warm metadata status across all matched work requests, the combined edition and license database reads fell from 8.0 to 3.2 ms and handler time from 12.3 to 7.0 ms. Resource p95 rose from 122.1 to 128.2 ms. Overlapping reads with actual reading time accounts for much more of the perceived improvement than batching alone. Embedding all licenses into broad result sets would increase fan-out and staleness risk.

### My Library

The first render builds 12 rows and continues in batches of 24. The list drops staggered entry delays. Score menus defer popup work until needed. The existing device cache and network refresh remain active. A capped set of 32 recent covers can supply a previously decoded URL when both the confirmed cover and published thumbnail match the content revision. Purge, identity changes and replacement invalidate pending cache fills. Loading an offscreen card does not trigger a PDF download for its cover.

- Sign-in improved for titles, but five covers rose from 243.9 to 251.1 ms. There were only two logins per build. Across all reloads titles rose from 45.3 to 46.8 ms and covers from 153.2 to 164.3 ms. Reload p95 for 100 mounted links rose from 235.1 to 346.5 ms.
- Returning within a page improved five titles from 15.4 to 13.1 ms. Five covers improved from 58.0 to 13.6 ms, with p95 falling from 157.2 to 25.6 ms. A 10× return would allow only 5.8 ms. Frame scheduling alone can exceed that budget.
- Pasted Library search skips the 300 ms typing delay and preserves server search for incomplete lists. Beethoven matched 45 of 110 documents in the earlier run and 49 of 116 later. A–Z improved from 57.4 to 35.6 ms. Reset slowed from 11.9 to 16.7 ms. These samples include different imported titles.
- End and Home slowed in the initial mixed trials from 151.4 to 225.8 ms and 126.7 to 181.9 ms. I repeated the comparison after cleanup with exactly the same 100 fixtures. End improved from 165.0 to 145.3 ms, Home from 134.6 to 126.6 ms. Reload covers were nearly flat at 148.3 to 145.9 ms. Return covers improved from 52.8 to 12.1 ms. The result depends on the workload. Keep testing pagination and larger, varied libraries before adopting virtualization, which also needs keyboard, focus and scroll restoration support.

### Import and PDF

[25 exact document IDs](raw/local-ledger.csv) link the three public-domain files to their creation time, filename, hash, bytes and page count. The test used Ullstein 1918 (15 pages, 1.79 MB), Bessel (4 pages, 1.09 MB) and E. Fromont 1905 (8 pages, 7.25 MB). The last was selected in the edition picker. Each main build imported each file three times on a shared PDF hit. Each nine-run group included one cold handler. All successful saves were checked against PostgreSQL and the exact document link in Library before and after reload.

- On cold shared storage the first three baseline saves took a median 764.7 ms and first pages 1,610.3 ms. Median upstream wait and CDN spans were 151.9 and 451.2 ms. I preserved the shared cache. There is no paired cold improvement estimate. Independent credit retrieval can overlap authorized download work on a miss. Busy claims now use the existing increasing client backoff starting at one second. The concurrent-user case has automated coverage only.
- On hits, authentication still took 27.8 ms, the handler 51.2 ms and the database write 5.8 ms. The new precheck groups the immutable file entry, current license, block status, document collision and entitlements. RLS and the cap trigger still apply to the write. A 10× save needs 7.7 ms, less than the measured authentication alone.
- Navigation to viewer mount fell from 319.8 to 9.6 ms. The existing signed stream returned HTTP 200. Median transfer duration changed from 36.3 to 31.6 ms. Page size discovery to first raster rose slightly from 245.7 to 250.6 ms. Avoiding raster restarts when only layout position changes is covered by a regression test. There is no demonstrated raster speedup here.
- The 10× target for Add through first page is 70.8 ms. A 64.6 ms median save would leave roughly 6 ms for all remaining work. The small Bessel scan sometimes took over a second to paint while the 7.25 MB edition often painted much sooner. Size alone is a poor predictor. Profile scan decoding and worker time next. Range requests need support from the signed storage path and useful PDF structure. A cached low-resolution preview could give earlier feedback but would still fail the usable-page criterion. Never count a cover or optimistic save toward that target.

[Cleanup verification](raw/cleanup.json) found **zero** of 25 IDs left on a fresh connection. The follow-up expanded the initial 100 generated fixtures to 112. The local stack was stopped with fixtures and shared cache retained. No existing account documents were removed.

## Database experiment and operating costs

The [batch lookup migration](../../supabase/migrations/20261228120000_imslp_lookup_batch.sql) adds three read-only, security-invoker functions restricted to the service role. Existing table policies remain intact. They group search readiness with candidate retrieval, work metadata with license rows, and cached import checks with entitlements. The old queries provide fallbacks. The snapshot reduces remote round trips. Its extra JSON conversion gave little direct SQL benefit locally.

[320 SQL observations](raw/catalog.ndjson) cover eight token sets, ten repetitions each and four variants in one rolled-back transaction. With the same explicit page-ID tie-breaker, storing the search vector changed median Bach from 43.6 to 4.2 ms, sonata from 130.8 to 13.8 ms, piano from 104.8 to 10.8 ms and nocturne from 11.4 to 2.2 ms. Ordered candidate fingerprints matched for all eight **between those two variants**. That tie-breaker itself can change the existing cutoff. These are SQL timings on one warmed catalog, without the browser, aliases or live upstream work.

**Follow-up on the cutoff.** I compared the original and batched functions in one read-only, repeatable-read transaction on the same 244,670 works. [160 calls](raw/cutoff.ndjson) cover five terms, four plan settings, both paths and four alternating pairs. Replaying the actual ranker with the Piano filter produced 11 distinct first pages for sonata (47–52 rows) and nine for piano (91–95). With custom plans allowing two workers, both functions varied across trials. In the serial and generic blocks all 40 pairs had identical ordered candidate IDs. Bach, Beethoven and nocturne also matched throughout this local test. The replay cannot explain all production differences.

Every ID entering or leaving the candidate set for sonata (92 IDs) and piano (67 IDs) had [the same two sort keys](raw/cutoff-ties.ndjson), rank 0.1 and title length 29. The database limits candidates before the application applies membership and a position bonus. With no final tie-breaker, equal candidates can displace one another and then change the visible order and count. This reproduces the range seen in Chrome, without recovering the exact historical pages. Forcing a serial plan would sacrifice parallelism and still leave ties unspecified. Test stable IDs as a third key on both sides of the cutoff and review the resulting repertoire before changing ranking policy.

The exclusive rewrite took 3,906 ms locally. Total relation size changed from 145,235,968 to 102,768,640 bytes inside the transaction. Rebuilding a populated table can compact it, and the handoff measured growth on a different initial table. Do not budget for a storage saving. **The stored-vector migration is held out of the migration chain.** Its only copy here is in the [disposable SQL trial](../../scripts/qa/latency/catalog.sql). Consider a separately populated shadow table and concurrent indexing with a reversible read switch if ranking, sync lag, disk headroom and WAL volume are acceptable. A direct rewrite would require a tested restore, maintenance window, short lock timeout and a rollback rehearsal.

The [build excerpts](raw/checks.txt) for candidate 3 show entry JavaScript gzip increasing by 0.08 kB and SearchPage by 1.43 kB. Idle preload shifts code transfer earlier, including for some people who never open Find. Metadata speculation can increase function invocations and upstream calls. Track prefetched-to-opened ratio, database CPU, upstream traffic and 429s. The 600-second preflight setting on the three functions caches browser permission for requests only. Each POST still authorizes independently. No added paid services or persistent catalog copies are required by this branch. Additional spending and regional benefit have yet to be measured.

## Measurement rules and limitations

- The provided handoff was read and its verification rerun on a copy. Its 163 observations and 402 upstream entries are historical context. No previous timings are pooled with this run. The initial detached checkout predated the handoff. The review branch starts at the exact handoff baseline, also the observed main head at setup. The original checkout and archive were preserved.
- All interactive runs used connected local Chrome. Hosted pages exposed the DOM through the browser tool. Per-action bounds use the last negative probe's start minus the action's end, or zero, through the first successful probe's end minus the action's start. Quantiles of both endpoints bracket the observation. Hosted tool durations, mouse overhead and gateway logs are separate. There was no direct hosted User Timing capture or DevTools trace.
- The [local observer](../../scripts/qa/latency/observe.js) records time origin plus relative milliseconds, Resource Timing, long tasks and [Cleffy marks](../../src/lib/perf.ts) in the preview HTML. No instrumentation ships in the frontend. It starts at captured DOM input, activation or submit and samples on animation frames. Most local activation used Enter producing a DOM click. A single fill simulates a complete edit. Sequential keystrokes exercise intermediate states without claiming human cadence. The frame measurement includes main-thread and layout delays and can itself add observer work. Hardware presentation, JavaScript, React commit, layout, image decode and compositor time cannot be individually recovered from it.
- First Find after idle uses the first activation 1.4–3.5 seconds into a full navigation. Within-first-second and subsequent visits have separate rows. A new document resets page memory. The Chrome disk cache, local IndexedDB and upstream caches were not forcibly cleared. Treat unspecified cache state as unknown. All measured local documents had no controlling service worker.
- Search targets require the canonical visible, enabled work button. Completion requires the settled ranked list or real no-match state. Counts and hashes cover ordered display text, not a collision-proof identity check. The edition panel needs a visible heading. Add needs a visible enabled action. “Immediate” has under 450 ms between complete results and activation, with no deliberate wait. Other paired selections had a planned 500 ms dwell. Warm comparisons match a unique work request to server completion within 20 ms.
- Library title and cover checks require in-viewport content with ancestor opacity at least 0.9. Covers must be loaded with positive natural width. The 100-link milestone measures mounted links only. End and Home include native scrolling and wait for the target link and image, without requiring every intermediate image. The main controls block uses ten sort pairs and the last five jumps each way following warm-up. The later matched block uses ten jump pairs, ten reloads and ten returns on the restored fixture.
- Local import timing begins at `imslp-add-click`. `imslp-fetch-doc-done` marks receipt of the saved row. Server write spans, database IDs and browser verification provide independent checks. `pdf-doc-open` marks the beginning of opening. `pdf-page1-painted` measures actual page rendering. The Library-link upper bound in the per-ID table includes deliberate viewer dwell, navigation and automation through the next reload start. It cannot give a precise Add-to-Library paint time.
- [Recalculation](../../scripts/qa/latency/report.py) uses medians, nearest-rank p75 from ten successes and p95 from twenty. Stage medians need not add to the total. Main query runs require the whole four-work block or the specified mixed sequence. Truncated blocks, discovery clicks, calibration, interrupted prefixes and timeouts remain in the raw captures. Earlier candidates are exploratory. Run order, network variation and shared caches confound comparisons. No significance tests or component-by-component causal effects are implied.

## Implementation journal

- **20:46–20:58 UTC** · Preserved the deployed entitlement migration, renumbered import preflight and captured the new authenticated baseline. Verified and removed six new IDs.
- **21:02–21:11 UTC** · Merged #896 to dev, verified the migration, grants, live bundle and function version, then repeated the 186 records. Confirmed all twelve test copies and their thumbnails were gone. [Comparison](dev-imports.md)
- **21:09–21:17 UTC** · Benchmarked the separate local search prototype. Forty paired full responses matched while RPCs fell from two to one. [Local results](dev-imports.md#next-database-change)

- **14:20–14:38 UTC** · Integrated current dev, replayed the stable tie order, then measured three more Library builds in connected Chrome. The final alternating test removed the reset and cover median regressions. [Local table and outliers](dev-release.md#112-synthetic-scores)
- **14:40–14:48 UTC** · Repeated the authenticated 137-action matrix before and after merging PR #858 to dev only. Confirmed two migrations, all three Edge versions, service grants and the new entry bundle. [Dev results](dev-release.md#authenticated-dev)
- **14:49–14:57 UTC** · Verified and removed the three exact test IDs. Rechecked both ranking paths, then opened all four Popular matches during reconciliation. [Cleanup and rollout notes](dev-release.md#three-authenticated-dev-imports)

Times are UTC. [Base](raw/base.ndjson), [v1](raw/v1.ndjson), [v2](raw/v2.ndjson), [v3](raw/v3.ndjson) and [local server spans](raw/local-edge.ndjson) retain individual events. The review commits group changes by feature. Intermediate bundle hashes identify experiments. Some combine changes from multiple review commits.

| Time        | Experiment and decision                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 04:02–04:10 | Verified local Chrome control, signed-in production identity and navigation. Captured production queries, picks, returns and gateway data. Checked remote development login, bundle identities and category readiness.                |
| 04:12–04:17 | Ran the original build, generated Library and real imports. Separated first-use and repeat work. Observed route stalls, delayed input dispatch and slow scan painting.                                                                |
| 04:19–04:25 | Tested selected handoff changes including ready routes, shelf matches, batched lookups, early edition requests and cover reuse. Candidate 1 made Find editable quickly but focus failed in 9 of 9 observations.                       |
| 04:26–04:29 | Candidate 2 addressed focus, animation, stale thumbnail work, unchanged PDF geometry and CORS preflights. Exercised the full query matrix. Ran and rolled back the separate vector and ordering trial.                                |
| 04:30–04:34 | Restored the original build for additional warm import pairs, immediate and delayed picks, Library controls and pagination.                                                                                                           |
| 04:35–04:40 | Candidate 3 skipped typing delays for deliberate facets and completed edits. Added account-generation and viewer-handoff checks. Repeated the matrix and warm imports. Reconciled all IDs, then cleaned up the 25 test documents.     |
| 04:40–04:45 | Reauthenticated and repeated both builds on identical 100-row data to investigate scroll and reload regressions. Rechecked the reading scenario. Stopped the isolated test stack with its backup.                                     |
| Review      | Split the code into `8c9fad89` for the database and functions, `5b94f384` for account memory and the viewer, `0ad997a8` for Find and routes, and `fc93a9a6` for Library. Replayed the report joins and compared matched warm subsets. |
| 13:06–13:10 | After manual sign-in, verified dev identity and captured the 137-action matrix and server windows. Checked the missing categories again.                                                                                              |
| 13:11–13:17 | Imported three public-domain PDFs on dev, checked content, IDs and reloads, removed the three copies and confirmed zero remaining.                                                                                                    |
| 13:18–13:20 | Built and tested opt-in dev region selection separately in `d6acbc2c`. Neither placement setting was enabled. The new local build was not rebenchmarked.                                                                              |
| 13:21–13:24 | Repeated the 137-action matrix on production and rechecked gateway timings, metadata hits and category readiness.                                                                                                                     |
| 13:31–13:34 | Reopened the isolated local database, compared original and batched candidates under four plan settings, checked tie keys, replayed rankings and stopped it with backup.                                                              |

### Failures and regression checks

- Two production fills saw previous rows and two activations followed those stale observations. They remain flagged. Later trials clear back to Popular first. Local baseline calibration missed the sort label once, a Violin transition once and End twice. Candidate 3 missed End once. Pagination can move the final target while scrolling.
- A rapid local sequence hit one search 429. After waiting, Try again restored the expected 23 results for Clair de lune. One local reload after import produced no session-known mark and timed out. A subsequent reload showed the same ID and the later matched reloads completed. Its cause is unresolved. Two final typed queries per later candidate were superseded before the observer captured completion. Their missing times are excluded from completed samples.
- [Regression excerpts](raw/checks.txt) record the successful build, bundle size gate, TypeScript and ESLint. Node 22.24 ran the full suite with 5,874 passed on the measured candidate. The follow-up added one regional isolation test and passed with **5,875 passed and 384 skipped**. The initial Node 26 run failed due to the test environment's localStorage behavior. A later shuffled test accessed signup before the guest gate resolved. I changed the test to await the field, then reran successfully including seed `1797482225781`.
- Deno 2.1.4 checked all 26 entry points and passed the 39 selected tests. Deno 2.7.14 passed those tests and three changed entry points. Its full type check failed at the unchanged `_shared/shareSession.ts:171` typed-array signature. All [21 targeted SQL checks](raw/db-checks.csv) passed, including service-only access, sibling blocks and missing categories.
- Chrome's requested 390 and 820 pixel viewport overrides left the actual DOM at 1869 pixels and were reset. Tablet, mobile, real offline/service-worker transitions, live cross-device annotation sync, teacher-only workflows, concurrent imports under real contention, OMR and adverse-network recovery need more coverage. The local role and synthetic covers limit inference. No broad correctness guarantee follows from this run.

## Original deployment and rollback plan

1. Obtain separate authorization for hosted changes. Use the authenticated dev baseline above and repeat the matrix if the build or catalog changes. Resolve the sonata ordering gate and verify result IDs, mobile focus, account switching, offline data, annotations, edition restrictions, retries and quotas. Confirm the three service-only RPC signatures and back up the target. Leave the vector trial out.
2. In approved development, add the lookup migration, verify service-only grants and run regression checks. Release the three functions next, then the frontend with automatic region selection. Test old clients, older function fallbacks, search tail behavior and a small ledger of specifically approved imports. Reconcile and remove only those new IDs.
3. After review and separate production approval, repeat that order in a limited rollout. Compare matching builds, regions, roles, cache states and library sizes. Monitor errors, 429s, upstream calls, incomplete rankings, blocked files, save confirmations, duplicate IDs, time to page one and reload p95. Halt on authorization, licensing, data or ranking discrepancies, or sustained latency or error regressions.
4. Evaluate [Supabase regional invocation](https://supabase.com/docs/guides/functions/regional-invocation) separately. The optional `VITE_IMSLP_DEV_REGION` and `VITE_IMSLP_PROD_REGION` settings are inactive by default. Each applies only to its corresponding configured project URL. Unknown or ambiguous URLs retain automatic routing. Verify the dev database region first. Compare automatic routing with an approved database-region cohort for both cache hits and misses. Collect timing headers and gateway region. Do not automatically replay ambiguous writes.
5. To roll back, restore the previous frontend and region setting, then the previous three function versions. Allow older clients and workers to drain. The additive RPCs may remain unused. If removal is required after verifying consumers, remove only `imslp_search_snapshot(text[],text[],text[],integer)`, `imslp_work_snapshot(text)` and `imslp_import_snapshot(text,uuid,uuid)` in a separately reviewed migration. Preserve underlying tables, shared PDFs, account data and RLS. Recheck signed-in and offline clients after rollback.
