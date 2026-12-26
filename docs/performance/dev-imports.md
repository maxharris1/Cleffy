# Dev release 896 and the next search experiment

17 December 2026 UTC · [Dashboard](dashboard.html) · [All 12 import observations](raw/release-comparison.csv) · [Reproduce](../../scripts/qa/latency/README.md#dev-release-896)

**The new import checks saved two database calls, but the user still waited about 4.6 seconds to see the first page.** Authentication, IP throttling and document writes took longer in the second block. The release passed the functional checks. Hold production rollout. The new search experiment is local only.

## What actually ran

| Evidence                              | Before                                                                                           | After                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Remote dev commit                     | [bff34964](https://github.com/maxharris1/Cleffy/commit/bff3496458164be7cdb4a2ce2ba33076c9773137) | [b46d1d5d](https://github.com/maxharris1/Cleffy/commit/b46d1d5d351d039a75df50faa9effb1e2f6195ef) |
| Live Chrome entry module              | index-B8X4H2uU.js                                                                                | index-B6dZLKo3.js                                                                                |
| Dev download / search / work versions | 167 / 156 / 160                                                                                  | 168 / 156 / 160                                                                                  |
| Latest dev migration                  | 20261228120200, recorded trials                                                                  | 20261228120300, import preflight                                                                 |
| Chrome observation window             | 20:50:41–20:57:55                                                                                | 21:04:28–21:08:29                                                                                |
| CI on dev                             | [passed](https://github.com/maxharris1/Cleffy/actions/runs/50153683675)                          | [passed](https://github.com/maxharris1/Cleffy/actions/runs/50156950039)                          |

[PR #896](https://github.com/maxharris1/Cleffy/pull/896) landed by squash into dev. The merged tree matched the tested feature head `43358556`. The deployed entitlement migration was preserved, the new migration renumbered, the mirror rebuilt and the replay list updated. [GitHub deployment statuses and versions](raw/release-manifest.json) record the two Vercel deployment IDs. The Vercel team API returned 403. GitHub reported success, and connected Chrome served different entry bundles from dev.cleffy.io. The signed-in Teacher account, preconnect to dev project `qdbnlrgylelelvwbkvnm`, viewport of 2056 × 1198, original two Library links and us-east-1 function region matched. No production operations.

## Import and PDF

Medians in milliseconds from six trials per build. Each block used the same three public-domain scans twice, in the same order. All twelve downloads hit the PDF and licensing caches. All saves returned 201 and all PDF reads returned 200. The first new handler invocation was cold. The old handler was warm. Run order, time-varying latency and the small sample limit causal conclusions.

| Milestone                                                |          Before |           After | Interpretation                                                 |
| -------------------------------------------------------- | --------------: | --------------: | -------------------------------------------------------------- |
| Eligibility, user rate limit, pending deletion and cache |           755.6 |           638.3 | Four database requests became two                              |
| IP rate limit                                            |           160.8 |           343.1 | Unchanged call                                                 |
| Authentication                                           |           132.8 |           305.9 | Unchanged call                                                 |
| Document write span                                      |           396.4 |           600.6 | Includes more than the insert                                  |
| Insert HTTP origin                                       |             124 |           264.5 | Six HTTP 201s per block                                        |
| Whole download handler                                   |         1,695.5 |         2,016.9 | 19% slower median                                              |
| Gateway POST                                             |         1,841.5 |           2,114 | Includes platform overhead                                     |
| Add to database creation timestamp                       |           1,465 |           1,732 | Cross-clock proxy for row creation, before commit confirmation |
| Add to viewer controls                                   |     1,644–1,941 |     2,031–2,318 | Conservative observation interval                              |
| PDF storage GET origin                                   |             435 |             449 | Excludes full browser transfer and decode                      |
| Add to sized first canvas, upper bound                   |           3,476 |           3,266 | Blank canvas possible                                          |
| **Add to first visible page content**                    | **3,743–4,591** | **3,826–4,601** | Intervals overlap                                              |
| Back to exact Library link, upper bound                  |             239 |             248 | Timed separately after sampling                                |
| Reload to same link, upper bound                         |             300 |             246 | Confirmed by later database read                               |

Each interval uses the median lower and upper observation bounds. The first-page interval runs from the start of the last blank capture, adjusted for the action duration, to the end of the first positive capture. A page-zero crop measuring 320 × 130 CSS pixels was sampled at approximately 0, 230, 520, 960, 1,700 and 2,800 ms after observing the sized canvas. The final crop matched byte for byte across each corresponding pair. These observations establish visible content at the sampled location. They cannot resolve the precise paint time or full-page interactivity. Do not compare them directly to the earlier loopback User Timing marks.

| Selected scan                                 | Pages |     Bytes | Before, visible by (ms) | After, visible by (ms) |
| --------------------------------------------- | ----: | --------: | ----------------------- | ---------------------- |
| Moonlight, Ullstein 1918                      |    15 | 1,790,109 | 4,805 / 4,377           | 4,978 / 4,223          |
| Für Elise, Bessel                             |     4 | 1,091,745 | 6,991 / 5,402           | 5,818 / 5,466          |
| Clair de lune, Fromont 1905, SheetMusic 29267 |     8 | 7,245,648 | 3,199 / 4,032           | 4,159 / 3,646          |

**Cleanup verified.** Every new ID matched the signed-in owner, expected PDF hash, file size, page count, public-domain license and zero annotation rows or revisions. Only those exact cards were removed through Cleffy. The normal Library cleanup took additional time for thumbnails. Fresh reads found zero matching documents and zero storage objects in both groups. Original links matched after reload. No shared PDF was removed. [Before ledger](raw/release-before-ledger.json) · [After ledger](raw/release-after-ledger.json) · [Before cleanup](raw/release-before-cleanup.json) · [After cleanup](raw/release-after-cleanup.json)

## Search, editions and Library

Each block contains one environment record and 185 actions. All **52 search or filter observations** per side agreed on count, first title, ordered displayed-label fingerprint and status. All **30 selection observations** matched on edition count, recommended publisher and enabled Add state. A displayed-label fingerprint can miss differences in hidden metadata. The local comparison below checks every response byte.

| Signed-in milestone                                          | n per build | Before (ms) | After (ms) |
| ------------------------------------------------------------ | ----------: | ----------: | ---------: |
| Mixed queries to settled results                             |          17 |   983–1,147 |    792–840 |
| Search POST at gateway                                       |          32 |         881 |      741.5 |
| Edition POST at gateway                                      |          15 |         453 |        473 |
| Repeated Popular target, upper bound                         |          20 |        30.5 |       31.5 |
| Repeated Popular complete, upper bound                       |          20 |          42 |       42.5 |
| Immediate selection to Add, upper bound                      |          10 |          33 |         38 |
| After 650 ms reading to Add, upper bound                     |          10 |        43.5 |         42 |
| Idle Find to editable, upper bound                           |          10 |        62.5 |         59 |
| Reload to actual Library covers, upper bound                 |          10 |         137 |      138.5 |
| Idle return to covers, upper bound                           |          10 |          51 |       46.5 |
| Alternating mouse and keyboard return to covers, upper bound |          10 |       211.5 |         41 |

All intervals include browser automation overhead. The slowest baseline Library action alone took 917 ms, with real covers observed by 1,315 ms. The unchanged Library and search code, variable action times and six live MediaWiki fallbacks in each block argue against crediting these changes to the viewer PR.

[Before actions](raw/release-before.json) · [Repeated actions](raw/release-before-repeat.json) · [After actions](raw/release-after.json) · [Repeated actions](raw/release-after-repeat.json) · [Before API](raw/release-before-api.json) · [After API](raw/release-after-api.json) · [Before handler](raw/release-before-handler.json) · [After handler](raw/release-after-handler.json) · [Before gateway](raw/release-before-edge.json) · [After gateway](raw/release-after-edge.json)

## Next database change

The [six dev preflight statements](raw/release-sql-aggregate.json) averaged 6.00 ms of database execution, with an 8.38 ms maximum. The matching six handler spans averaged 320.75 ms. Time outside SQL can include gateways, connection setup, scheduling and transport. This evidence does not identify a particular network hop. The same statistics view contains 867 rate-limit calls averaging 0.93 ms and 205 snapshot calls averaging 42.38 ms with a 775.89 ms maximum. Those are cumulative samples across requests, distinct from the timed blocks. The slow snapshot tail still warrants investigation.

Each block had 32 search POSTs and 32 catalog snapshot RPCs. Post-release median spans for the rate check and catalog were 281.9 and 329.4 ms. Local commit `fce3a5b7` puts both in a single service-only transaction for ordinary category-filtered queries. It preserves the existing 40-per-minute caller bucket and ranking routine. Invalid, browse, long and punctuation-only requests keep the original gate. A missing RPC uses the legacy path. An ambiguous reservation fails closed. A confirmed admission with no snapshot retries only the read. The input reader keeps the 16 KiB cap. The combined operation holds the caller's rate row through the catalog read, so test contention and cancellation before wider rollout.

Two local blocks each alternated old and candidate order across ten queries, reversing order on pass two. Deno loaded the actual request handlers with network access restricted to the loopback PostgREST stack and 244,670 works. Across **40 pairs**, all full response digests matched, 37 candidate requests were faster and RPCs fell from 80 to 40. Median elapsed time was **14.5 → 13.6 ms**. The median paired saving was 1.3 ms. These numbers measure local handler execution and loopback transport. Hosted search has yet to run this change.

[First block](raw/local-search-pairs.ndjson) · [Repeat](raw/local-search-repeat.ndjson) · [Interrupted exploratory block](raw/local-search-partial.ndjson). The exploratory block stopped when BWV 846 needed live MediaWiki. Its partial result is excluded from the catalog-only comparison. An earlier setup attempt stopped before any measurements because Deno lacked read access to the disposable source directory.

## Release decision and rollback

- Dev release tests passed build, lint, bundle budget, 6,713 Vitest tests (411 skipped), 45 Deno tests and 28 SQL checks. Two different UI layout cases hit five-second CI timeouts on separate attempts. Both passed on the same head without changing timeouts or assertions. [PR CI](https://github.com/maxharris1/Cleffy/actions/runs/50154387135) and post-merge CI passed.
- The separate local search change passed lint, all function entry-point type checks, 49 Deno tests, 33 SQL checks, 12 ordered replay checks and 6,713 Vitest tests (411 skipped). The first run flagged the new test double's uncapped RPC reader. It now uses the standard capped reader. No guard was relaxed.
- Keep the dev PDF release under observation. Repeat signed-in imports in interleaved build windows and measure PDF user timing directly before claiming an improvement. Recheck the slow Bessel raster, cold or blocked files, page turns, offline reopen, mobile and multi-user contention. This run covers a two-score Library and cache hits.
- The next dev experiment should ship only the search change via a new PR after rechecking migration order. Check deployment region and gateway-to-database placement before proposing infrastructure changes. Compare rate and catalog time, 429s, error rates, sorted results and slow queries. The estimated operating benefit is one fewer API request per eligible search, with the same two underlying SQL operations and no new persistent data. No billing savings have been measured.
- To revert the PDF release, use a dev PR restoring viewer and download paths from `bff34964` while retaining subsequent unrelated work. Leave the additive service-only routine and applied migration history in place. Verify old versions and imports before considering a separate retirement migration. The search prototype has no hosted state to unwind. Neither a rollback nor a production release was run.
