# Dev search release and local PDF trials

17 December 2026 UTC · [Dashboard](dashboard.html) · [Reproduction guide](../../scripts/qa/latency/README.md#dev-release-897) · [Query pairs](raw/search-mixed.csv) · [Imports](raw/search-adds.csv)

**The median signed-in search finished roughly a third of a second sooner.** The slowest browser trials still took over two seconds. The next dev test should place search and import handlers near the database. The regional results below are public read-only API measurements. The import routing and viewer candidates remain local.

## What shipped

[PR 897](https://github.com/maxharris1/Cleffy/pull/897) combined the existing search rate reservation and catalog lookup. The baseline started on [b46d1d5d](https://github.com/maxharris1/Cleffy/commit/b46d1d5d351d039a75df50faa9effb1e2f6195ef). [PR 894](https://github.com/maxharris1/Cleffy/pull/894) landed during that capture at 21:33:31, adding a student-document migration and types. The search handler stayed on v156. I merged that change into the feature branch, moved the pending search migration behind it to `20261229120100`, regenerated the mirror and updated ordered replay. The tested feature tree `373a1062` and [dev squash ebb7d4e5](https://github.com/maxharris1/Cleffy/commit/ebb7d4e5b064687dd830cb6c8f54a8d73404b0bd) matched.

- [Feature checks](https://github.com/maxharris1/Cleffy/actions/runs/50163619657) and [dev CI](https://github.com/maxharris1/Cleffy/actions/runs/50164613251) passed. [Vercel](https://vercel.com/maxs-projectsd/cleffy/4CQD5hHmRkC3CrSdm4eCwLsJx5ST) success came from GitHub deployment status. Direct team API access was unavailable.
- The [release record](raw/search-release.json) includes the remote dev head and the live migration, function-body digest and privileges. The digest matched local. Only the service role among the three checked roles could execute this invoker routine. The dev function logs show search **156 → 157**, work 160 and download 168. Both captures served `index-BfcUYozO.js`. The unchanged frontend bundle cannot establish a server deployment by itself.
- Connected Chrome on the same Mac, visible Teacher session on dev.cleffy.io, dev preconnect to `qdbnlrgylelelvwbkvnm`, 2056 × 1198. No production operations. Previous production trials are historical and excluded here.

## Authenticated dev

[Before](raw/search-before.json) 21:31:09–21:36:12 and [after](raw/search-after.json) 21:44:37–21:48:06. All 212 action labels matched in order. The 66 settled searches and filters matched on the captured result summary, including first result, count and ordered text fingerprint where available. All 27 picks agreed on the edition count and captured recommendation. A text fingerprint covers rendered results only. The two original Library links were unchanged.

Milliseconds. Intervals use the last negative observation and first positive observation. Other browser rows give upper bounds including input dispatch and observation overhead. No skeleton or incomplete query counts as a completed search. Per-build sample counts. Nearest-rank p75 at ten observations and p95 at twenty. Repetitions include cache effects and do not represent independent users.

| Milestone                                   |       n | Before median |  After median | Upper bound change |
| ------------------------------------------- | ------: | ------------: | ------------: | -----------------: |
| Find editable after idle                    |      10 |          61.5 |            61 |               −0.5 |
| Repeated popular target visible             |      20 |            29 |            35 |                 +6 |
| Repeated popular list complete              |      20 |          37.5 |          49.5 |                +12 |
| **Mixed list complete**                     |  **34** |   **879–931** |   **517–592** |   **−339 · 1.57×** |
| Mixed p75                                   |      34 |   1,113–1,155 |       678–990 |               −165 |
| Mixed p95                                   |      34 |   1,817–1,857 |   1,608–2,142 |               +285 |
| Sequential typing, including key dispatch   |       2 |           658 |         2,080 |             +1,422 |
| Baroque and Violin changes                  |       2 |           646 |           780 |               +134 |
| Clear to Popular                            |      60 |           283 |           292 |                 +9 |
| Edition panel and enabled Add               |      27 |            40 |            47 |                 +7 |
| Repeat selection immediately / after 650 ms | 10 each |     32 / 40.5 |     43.5 / 46 |       +11.5 / +5.5 |
| Return with two real covers                 |      10 |            38 |          41.5 |               +3.5 |
| Reload titles / covers                      |      10 |   123.5 / 134 | 122.5 / 136.5 |          −1 / +2.5 |

First observed Moonlight target was visible by 39 → 82 ms and complete by 1,455 → 634 ms. In the repeated popular block the completion p95 fell from 1,098 to 708 ms. Edition Add p95 rose from 66 to 174 ms. The mixed maximum rose from 2,056 to 2,487 ms on the upper bound. The after-build maximum was Liszt transcendental, with an 879 ms observation interval. Upper bounds are sensitive to missed probes. Even the most favorable new gateway median of 493 ms already exceeds a 93 ms end-to-end target for 10×.

**Keep the slow runs.** Clear p95 rose from 295 to 1,338 ms. Four post-release clears spent 1.3–2.5 s in the browser action itself. A partial run at 21:43:58 ended before a Clear command could dispatch. All five partial rows remain in the after file, flagged separately, alongside [gateway](raw/search-interrupted-edge.json) and [handler](raw/search-interrupted-handler.json) data. The repeated complete run took 2,355 ms just to dispatch sequential Moonlight keys. Three extra search handlers completed during that window, two taking over 1.4 s. They were absent from the completed gateway POSTs. This is consistent with superseded input, but these traces cannot identify which browser request was cancelled. The maximum recorded preflight statement rose to 1,567.6 ms before the isolated block. No attribution to a specific prefix is possible from aggregate statement statistics.

## Edge and database

| Timing in ms                         | Before median / p75 / p95 | After median / p75 / p95 |
| ------------------------------------ | ------------------------: | -----------------------: |
| Search POST through gateway, 46 each |       826.5 / 982 / 1,660 |        493 / 658 / 1,065 |
| Search handler, 46 then 49           |   683.2 / 789.7 / 1,216.2 |      400 / 513.1 / 938.5 |
| Isolated gateway, 17 each            |               891 / 1,095 |                503 / 622 |
| Isolated handler, 17 each            |             772.5 / 970.6 |              400 / 479.4 |

[Gateway before](raw/search-before-refreshed.json) · [after](raw/search-after-refreshed.json) · [handler before](raw/search-before-handler.json) · [after](raw/search-after-handler.json). The original early gateway export missed two control requests. The later full-window export reconciled with both isolated captures. The 12 upstream MediaWiki calls per arm and cold starts (three then two) are included. Each arm also had 18 work POSTs, 12 metadata hits. Search OPTIONS calls took 287 and 120 ms before, 108 and 107 ms after. None of these durations should be added to the browser measurements.

The second identical 17-query block in each build isolates database traffic. Dev statement totals come from differences of cumulative counters ([before start](raw/search-before-start-stats.json), [end](raw/search-before-end-stats.json), [after start](raw/search-after-start-stats.json), [end](raw/search-after-end-stats.json)). The [old](raw/search-before-path.json) and [new](raw/search-after-path.json) origin logs have exactly the expected RPCs in order. PostgreSQL counters are project-wide. Agreement with the observed calls makes other traffic unlikely in these two slices.

| Per mixed query                          |    Old |    New |     Saved |
| ---------------------------------------- | -----: | -----: | --------: |
| RPCs across 17 searches                  |     34 |     17 |        17 |
| Mean PostgreSQL statement execution      |  40.48 |  41.71 |  −1.23 ms |
| Mean sum of database HTTP origin timings | 615.47 | 264.71 | 350.76 ms |
| Mean handler time in database calls      | 665.68 | 289.49 | 376.19 ms |

The main saving came from removing a request. About **248 ms** per query still sits between the handler's database timer and measured SQL execution. That includes transit, routing, pool waits, PostgREST, serialization and other overhead. It is not a physical network latency measurement. [Dev service logs](raw/search-after-regions.json) place Auth, PostgreSQL and Storage in Oregon. The functions executed in Virginia. The gateway recorded EWR on browser traffic and IAD for calls from the functions.

### Paired regional check on dev

Ten Piano searches per route and version, alternating which route went first, public dev client, no user token. Times include connection setup, response transfer and JSON parsing. Each pair's complete normalized response matched by SHA-256. The responses also matched across versions. Logs and response headers verified actual function region. All 40 POSTs returned 200.

| Version and location | API median / p75 | Handler median / p75 | Slowest API |
| -------------------- | ---------------: | -------------------: | ----------: |
| 156 auto, Virginia   |      899 / 1,019 |            733 / 777 |       1,564 |
| 156 Oregon           |        451 / 708 |            233 / 263 |       1,608 |
| 157 auto, Virginia   |        528 / 557 |            279 / 362 |         826 |
| 157 Oregon           |        317 / 343 |            138 / 151 |       1,589 |

[Control pairs](raw/placement-control.ndjson) · [v157 pairs](raw/placement-new.ndjson) · [v157 region](raw/placement-new-edge.json) · [cold-start flags](raw/placement-new-handler.json). Switching placement saved 211 ms at the v157 median (1.67×). The first Oregon request was cold and took nearly twice as long as the first automatic one. These small backend samples do not establish signed-in browser speed or an import improvement.

## Imports and visible PDFs on dev

[Three matching scans per build](raw/search-adds.csv), one of each, all public domain. Every import hit both licensing and PDF caches, returned 200, inserted a document (201), persisted provenance and received a full storage GET (200). The first post-release download handler was cold. Each cache hit still used seven serial calls. Median per-step HTTP origin times after the release were 289 ms for IP throttling, 294 for Auth, 231 for eligibility, 285 for user admission and cache checks, 280 for insert, 285 for provenance and 204 for signing. Medians by stage need not add up to the median total.

| Milestone, median ms                              |          Before |           After |
| ------------------------------------------------- | --------------: | --------------: |
| Add to row timestamp, cross-clock estimate        |           1,710 |           1,571 |
| Download handler                                  |           1,918 |           1,901 |
| Add to viewer controls                            |     2,086–2,394 |     1,955–2,265 |
| PDF GET origin, excludes full transfer and decode |             651 |             521 |
| Add to sized canvas, upper bound                  |           3,572 |           3,854 |
| **Add to first visible score content**            | **3,358–4,040** | **3,583–4,081** |
| Back to exact Library link / reload to same link  |       254 / 232 |       251 / 251 |

The three first positive 320 × 130 page-zero crops matched their counterparts byte for byte. Samples started at the sized canvas, centered horizontally at 28% of page height. Visible by 4,040 → 4,573 ms on Ullstein, 4,795 → 3,730 on Bessel and 3,245 → 4,081 on Fromont. Two later samples on the new build went blank at the sampled position (last Ullstein capture and one Bessel capture). The next Bessel sample recovered. This does not establish a persistent blank page or continuous visibility. Recheck with a fixed viewport during the next dev run. A canvas and a row timestamp alone cannot establish readable content or durable persistence.

[Before IDs](raw/search-before-ledger.json) · [after IDs](raw/search-after-ledger.json) · [before cleanup](raw/search-before-cleanup.json) · [after cleanup](raw/search-after-cleanup.json). Each exact ID survived return and reload. A fresh database read verified ownership, content, page count, annotation count and provenance before UI deletion. No matching documents or storage objects remained. Original links and shared PDFs were preserved.

## Two local viewer experiments

Connected Chrome, 1869 × 1038, no controlling service worker, production-mode bundles with an isolated loopback backend. The seeded QA Library started at 112 entries. Each comparison alternated control, candidate, candidate, control on four orders of the same three saved scores. Each side had 24 opens, eight per scan. User Timing measures viewer mount to the frame callback after PDF.js finishes page one. It does not measure the screen compositor or hosted network.

| Viewer experiment               | Median / p75 / p95 in ms | Ullstein median | Bessel median | Fromont median |
| ------------------------------- | -----------------------: | --------------: | ------------: | -------------: |
| Control for worker reuse        |    196.9 / 300.3 / 396.6 |           111.7 |         312.2 |          196.9 |
| Reuse after teardown, rejected  |    196.9 / 295.8 / 580.3 |            88.5 |         433.7 |          196.9 |
| Control for canvas acceleration |    195.7 / 298.4 / 514.9 |           112.7 |         325.0 |          195.7 |
| Acceleration, local only        |    197.8 / 261.9 / 320.2 |           112.3 |         272.4 |          197.8 |

[All 96 opens](raw/canvas-opens.csv) · [worker trace](raw/paired14.ndjson) · [discarded patch](raw/worker-experiment.json) · [accelerated trace](raw/paired15.ndjson). Worker reuse worsened p95 by 184 ms, so the implementation was removed. Enabling PDF.js hardware acceleration for interactive display reduced p95 by 195 ms (1.61×) and p75 by 36.5 ms. The median rose 2.1 ms. Results depend on device, browser and PDF. Thumbnails, exports, worker isolation, page dimensions, ink and security settings stay unchanged. A separate visual pass matched all three corresponding crops exactly. Only the first post-raster frame counts, even if a later resize produced another mark.

[Fresh imports](raw/canvas-imports.csv) used identical server code and local storage for both arms. The three setup imports in trial 14 supplied the saved copies. Trial 15 added four per scan in the same alternating order, six per arm. Median Add to confirmed response was 66.6 → 62.6 ms. Viewer mount to paint was 240.5 → 219.6 ms. Add to paint was **335.5 → 322.2 ms**, a 13.3 ms gain (1.04×). The opening control took 889.6 ms including 229.7 ms to confirmation. Removing the first control and its paired candidate gives 330.3 → 312.3 ms. This is too small a sample for a tail estimate. No dev routing was involved.

[Local ledger](raw/canvas-ledger.json) and [cleanup](raw/canvas-cleanup.json) cover all 15 new IDs. After exact-ID removal, 112 original fixtures and three shared originals remained. The disposable project was stopped with its backup.

## Checks and release plan

On the merged search tree, 33 SQL checks and ordered migration replay passed locally on the 244,670-work fixture. The follow-up branch passed the production-mode build including TypeScript and bundle budget, lint, all Edge entry-point checks, 49 selected Deno tests and 6,714 Vitest tests with 411 skipped. No billing or infrastructure settings changed.

1. Keep the deployed search RPC under observation. If correctness or availability regresses, restore the former two-call search handler in a dev PR. Its underlying routines remain available. Leave the additive migration in history. Recheck ranking, rate buckets and the isolated block.
2. Next, test `cd88743f` with `49824cea` on dev only after authorization. They target the exact configured dev hostname for search and import and add a signing timer. Explicit regional settings still override the default. Work metadata retains automatic placement by default. [Supabase regional invocation](https://supabase.com/docs/guides/functions/regional-invocation) allows this query parameter but forced placement loses automatic regional failover. Roll back by reverting the routing commit or rebuilding with `VITE_IMSLP_DEV_REGION=auto`. Never replay an ambiguous import. Verify the Library and persisted row first.
3. Compare cold and warm authenticated sessions, repeat the balanced scans and include a genuine authorized cache miss before considering broader use. Splitting traffic across locations can increase cold starts. Fewer calls should reduce gateway and connection work. No measured dollar savings or reduction in stored originals follows from this experiment.
4. Test viewer-only commit `187ad738` separately, including Safari and iPad, low-memory devices, zoom, page turns, annotations, and the late blank captures. Revert that commit if memory, rendering fidelity or typical opens deteriorate. The remaining multi-second dev wait is much larger than the observed local graphics gain.

**Production remains untouched.** No new production measurements, routing settings or deployment claims are implied.
