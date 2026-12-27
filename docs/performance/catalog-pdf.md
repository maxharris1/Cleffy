# Dev catalog recovery and local PDF latency

17 December 2026 · Connected Chrome on macOS · [Dashboard](dashboard.html) · [Reproduction](../../scripts/qa/latency/README.md#catalog-and-pdf-follow-up) · [Earlier dev release](dev-release.md)

**Dev now has all 244,670 works.** The final signed-in median for 17 mixed searches fell from 1,023–1,072 ms to 830–868 ms. Live IMSLP lookups fell from 23 of 23 search POSTs to 6 of 23. The local viewer and import changes reduced the median from Add to first full PDF raster from 389 to 329 ms. The three editions responded very differently.

At the time of this follow-up, only catalog data had changed on dev. The viewer, Edge handler and SQL routine subsequently shipped in [dev PR #896](dev-imports.md). Production was untouched. No 10× claim is supported for these paths.

## Dev catalog

The five missing categories blocked indexed Piano searches even when the requested work was already present. Dev and the tracked snapshot had the same completion timestamp, 2026-09-10 18:18:08.609 UTC. Before writing I checked for staged work, in-progress generations, conflicting memberships and drift in the 244,202-work, 59-category mirror. I used the matching snapshot to avoid another upstream crawl.

| Category              | Works | Sync progress |
| --------------------- | ----: | ------------: |
| For clavichord        |   542 |           584 |
| For harpsichord       | 3,283 |         4,566 |
| For harpsichord (arr) |   242 |           242 |
| For keyboard          | 3,851 |         5,202 |
| For keyboard (arr)    |   694 |           888 |

The guarded transaction at 15:40 UTC added 468 works and extended the category arrays of 6,885 existing works. It checked the 7,353 distinct rows, 8,612 memberships, ordered ID digests and Piano readiness before commit. Sync progress counts source pages traversed. A work can have several memberships. [Coverage and inserted IDs](raw/catalog-coverage.json)

The [first broader audit](raw/catalog-initial-audit.json) uncovered four absent secondary tags on three newly inserted rows. At 16:06 I matched the exact new IDs, titles and original category arrays and added Modern, Sonatas, A minor and Baroque. The [three corrected rows](raw/catalog-tags.json) and [final audit](raw/catalog-audit.json) reconcile all 64 categories with the checked-in snapshot by membership count, ordered page-ID digest and sync progress. Etudes is empty in both. This checks the snapshot, not the freshness of today's upstream catalog.

## Authenticated dev search

Same Teacher session, original two Library links, 2056 × 1198, dev project `qdbnlrgylelelvwbkvnm`, shell `index-B8X4H2uU.js`, search version 156 and work version 160. The [control](raw/catalog-before.json) at 15:38–15:40 and [final repeat](raw/catalog-final.json) at 16:07 each contain 53 actions. The [intermediate run](raw/catalog-after.json) at 15:43–15:44 includes 137 actions with more navigation, repeat queries and reloads. Fresh page loads separate the runs.

Times in milliseconds. Chrome's hosted timing uses the interval from the last negative read to the first positive read, allowing for action dispatch. A zero lower bound means the first read passed. The columns show median bounds, then nearest-rank p75 of upper bounds at n ≥ 10 and p95 at n ≥ 20. Savings and speedups use upper medians and include automation uncertainty. Small differences inside overlapping intervals are inconclusive.

| Action                                 | n each |              Before |             Final | Saved | Ratio |
| -------------------------------------- | -----: | ------------------: | ----------------: | ----: | ----: |
| Intended popular work visible          |      4 |              0–29.5 |              0–24 |   5.5 | 1.23× |
| Popular complete                       |      4 |       1,265.5–1,357 |           926–953 |   404 | 1.42× |
| Mixed complete                         |     17 | 1,023–1,072 / 1,256 |     830–868 / 960 |   204 | 1.24× |
| Sequential typing                      |      2 |             0–532.5 |           0–510.5 |    22 | 1.04× |
| Selection to enabled Add after reading |      4 |                0–59 |              0–41 |    18 | 1.44× |
| Clear by click                         |     23 |   0–286 / 294 / 307 | 0–284 / 289 / 295 |     2 | 1.01× |
| Filter changes                         |      2 |         906.5–950.5 |         903–938.5 |    12 | 1.01× |

The intermediate mixed median was 875–922 ms. Its first Bach read had an unusually wide 984–4,145 ms interval. The first and final indexed runs matched on ordered text, top label and count for all 26 settled searches and filters. The four selections preserved work, publisher and edition count after a deliberate 500 ms reading pause. The Clair de lune target is its parent Suite bergamasque. The partial query moonli leads with Jack Shi's Moonlight, so it earns no Beethoven target credit. [Per-query rows](raw/catalog-queries.csv)

Changing the source changed the result set. Well-Tempered Clavier now returns two catalog works in place of 84 live results, and the Baroque and Violin filter steps each showed 10 results in place of 35. This exercise checks rank stability and known targets. A full recall evaluation against live IMSLP remains open. No category or licensing check was relaxed.

| Broad query | Stable visible rows | Ordered candidate IDs checked |
| ----------- | ------------------: | ----------------------------: |
| sonata      |                  48 |                           200 |
| Bach        |                  50 |                           200 |
| Beethoven   |                  91 |                           200 |
| nocturne    |                 100 |                           200 |
| piano       |                  91 |                           200 |

All [15 broad queries across three page loads](raw/catalog-ranks.json) matched the [local replay](raw/stable-cutoff.ndjson) by ordered button-text hash and count. [Before](raw/catalog-cutoff.json) and [after the secondary tags](raw/catalog-final-cutoff.json), both database paths returned 200 distinct IDs per query with the same ordered digest as local. Browser hashes cover the rendered page and database digests cover the candidate list. The last UI matrix repeated four broad queries and the SQL verification repeated all five.

In the intermediate run the upper medians were 59.5 ms for Find after idle, 43 ms for a repeated edition open, 50 ms for keyboard clear, 43 ms for a Library revisit (10 each) and 149 ms for a reload with both real covers (11). Neither original document was changed.

### Where dev search time goes

The [control gateway](raw/catalog-before-edge.json) and [final gateway](raw/catalog-final-edge.json) each reported 23 search POSTs and 6 work POSTs plus two preflights, all HTTP 200 in us-east-1. [Control spans](raw/catalog-before-handler.json) and [final spans](raw/catalog-final-handler.json) include server calls for background work. Use the windows as groups. Browser, gateway and handler times overlap.

| Search stage            | n before / final | Before median / p75 / p95 | Final median / p75 / p95 |  Saved | Ratio |
| ----------------------- | ---------------: | ------------------------: | -----------------------: | -----: | ----: |
| Gateway                 |          23 / 23 |     1,090 / 1,190 / 1,502 |          810 / 879 / 997 |    280 | 1.35× |
| Handler                 |          23 / 23 | 915.4 / 1,029.7 / 1,209.8 |      695.7 / 766 / 889.2 |  219.7 | 1.32× |
| Rate check              |          23 / 23 |     177.6 / 321.6 / 363.7 |    284.7 / 318.5 / 395.5 | −107.1 | 0.62× |
| Catalog                 |          23 / 23 |     286.8 / 348.3 / 389.5 |    303.5 / 397.6 / 486.7 |  −16.7 | 0.94× |
| Live lookup when needed |           23 / 6 |       208 / 517.5 / 771.7 |                    219.1 |  −11.1 | 0.95× |

**Seventeen fewer live requests** explain the main gain. The intermediate [handler sample](raw/catalog-after-handler.json) also had six live calls in 24 searches. Variability and the live results themselves limit causal estimates. A 10× target from 1,072 ms requires about 107 ms. Either the current rate or catalog call alone exceeds that. Measuring function-to-database placement and a single ordered rate-and-search RPC on a separate approved test deployment would help distinguish network cost from SQL time.

## Local imports and rendering

Node 22.24 production-mode builds on 127.0.0.1:5173, local Supabase on 54421, signed-in seeded Personal QA user, 112 synthetic Library items initially and the same three eligible public-domain PDF originals. No controlling service worker. The matched import blocks used 1869 × 1038. These loopback times do not predict the hosted Teacher account's save or paint time.

- Control [b75da005](raw/v8control.ndjson) matched dev application code at 4c8a0409. Browser shell `index-Dahb0PUz.js`.
- The [first probe](raw/v7probe.ndjson) deferred rendering the next offscreen row. [Intermediate](raw/v8candidate.ndjson) `index-C9pr1Vue.js` used the initial fit to choose visible pages and combined the three database calls. Warm Add to paint was 354.6 ms.
- [Final](raw/v9candidate.ndjson) `index-Cc1yP_V7.js` also synchronized the fitted view immediately, waited for viewport dimensions and shared the exact load's page count. Bytes enter the offline cache immediately. A failed or cancelled load can still fall back to counting the complete bytes. Visible spreads, page jumps and stand mode retain their own layout. The two local commits are `f72dbe82` and `86551578`.

Each block ran the same ten imports. The opening Moonlight request is shown separately to balance the remaining nine (three per edition). Only the first requests of the two candidate blocks had cold handler starts. All 30 requests had warm PDF and license caches. [Joined trials](raw/pdf-imports.csv) · [Server spans](raw/pdf-telemetry.ndjson) · [Earlier instrumented smoke test](raw/v7base.ndjson)

| Warm milestone in ms                        | Control | Final | Saved | Ratio |
| ------------------------------------------- | ------: | ----: | ----: | ----: |
| Add to verified row creation                |    59.1 |  51.0 |   8.1 | 1.16× |
| Add to successful response headers          |    68.9 |  63.3 |   5.6 | 1.09× |
| Handler                                     |    54.3 |  47.6 |   6.7 | 1.14× |
| Auth                                        |    28.9 |  28.3 |   0.6 | 1.02× |
| Eligibility, rate, deletion and cache reads |     8.6 |   5.7 |   2.9 | 1.51× |
| Document write and provenance               |     6.3 |   5.6 |   0.7 | 1.12× |
| Storage GET duration                        |    32.3 |  30.4 |   1.9 | 1.06× |
| Add to storage GET completion               |   113.7 |  93.9 |  19.8 | 1.21× |
| Add to viewer mount                         |      87 |  74.1 |  12.9 | 1.17× |
| Add to first layout                         |   117.7 |  99.1 |  18.6 | 1.19× |
| Layout to first raster frame                |   247.1 | 181.8 |  65.3 | 1.36× |
| Add to first raster frame                   |   388.7 |   329 |  59.7 | 1.18× |
| Back to first five titles                   |      18 |    16 |     2 | 1.12× |
| Back to first five covers                   |    18.3 |  31.9 | −13.6 | 0.57× |

Creation uses the database timestamp of a later independently verified row and spans clocks. Confirmation uses the browser mark for the successful response after provenance. Storage uses the full HTTP 200 resource, excluding cancelled tail requests. The viewer may mount before the GET completes. First paint is the frame callback after PDF.js finishes the first full raster. It is distinct from an allocated canvas, a thumbnail or a compositor timestamp. Return starts with Back, excluding deliberate reading time. All new links were independently checked by exact ID after return and reload.

The first response regressed from 80.5 ms to 215.8 ms on a cold candidate invocation. Its first paint improved from 575 to 399 ms. Including the first request, the median / p75 Add to paint was 411.8 / 724.1 ms before and 329.8 / 399.0 ms after. Nine warm trials cannot establish p95. The median response alone exceeds the 38.9 ms target for 10× faster end-to-end import.

| Edition                         | Pages |     Bytes | Warm Add to paint, 3 each | Saved | Ratio | Saved copy mount to paint, 6 each |
| ------------------------------- | ----: | --------: | ------------------------: | ----: | ----: | --------------------------------: |
| Moonlight · Ullstein 1918       |    15 | 1,790,109 |             348.9 → 188.2 | 160.7 | 1.85× |                     205.6 → 116.8 |
| Für Elise · Bessel              |     4 | 1,091,745 |           1,112.3 → 449.6 | 662.7 | 2.47× |                     543.4 → 294.6 |
| Clair de lune · E. Fromont 1905 |     8 | 7,245,648 |             352.3 → 329.0 |  23.3 | 1.07× |                     206.1 → 205.3 |

The [alternating builds](raw/pdf-abba.ndjson) reopened identical saved copies in rotated order. Across 18 opens per build the aggregate median barely moved, from 209.3 to 205.3 ms, while p75 fell from 515.1 to 290.7 ms. The Fromont scan limits aggregate gains. [Per-open timings](raw/pdf-opens.csv) include the separate exploratory comparison. Visual checks showed the Moonlight notation, Bessel contents and Fromont title page. One early screenshot following an immediate turn was blank. Repeating the turn confirmed page two's notation after 1.5 seconds. This is not a bound on every page turn.

### Library follow-up

The sequential blocks added more real scores over time. To check the 13.6 ms cover slowdown I restarted with the original 112 fixtures and ran [12 additional imports](raw/pdf-covers.ndjson) using the same [candidate server](raw/pdf-cover-telemetry.ndjson) for both frontends, alternating control, candidate, candidate, control per edition. Both builds used 1869 × 1089. Five covers took 16.80 → 15.95 ms, five titles 16.80 → 15.85 ms, 100 links 60.1 → 57.2 ms and Add to first paint 446.45 → 318.25 ms. The regression did not repeat here. Six samples per arm and a different window height leave uncertainty for larger Libraries.

### Verification and deployment boundaries

- All 49 new IDs were matched by owner, public-domain provenance, expected scan hash, file size, page count and zero annotations. Each copy was removed using its exact card in Cleffy. New database connections found zero matching documents and thumbnails. The 112 synthetic fixtures and three shared originals remain. [37-ID ledger](raw/pdf-ledger.json) · [Cleanup](raw/pdf-cleanup.json) · [12-ID ledger](raw/pdf-cover-ledger.json) · [Cleanup](raw/pdf-cover-cleanup.json). The isolated project was stopped with its backup.
- The production-mode build and bundle budget, type check, lint, 6,597 Vitest tests (406 skipped), 45 selected Deno tests, all function entry-point checks and [28 SQL checks](raw/pdf-sql-checks.txt) passed. Initial failures included handler mocks without the new RPC, a count resolver declaration and a misplaced assertion on an abandoned stream. All were corrected before the final suite.
- The new [service-only function](../../supabase/migrations/20261228120300_imslp_import_preflight.sql) reuses the existing rate bucket after IP, Auth and caller eligibility. After eligibility, the handler parses the capped 16 KiB control body to choose the path. Invalid and legacy inputs retain the caller limit. A denied request stops before cache access. An ambiguous transport error fails closed. Only an undispatched missing routine uses the separate legacy checks. Document writes, license checks, quota, takedowns and user-scoped URL signing remain in force.
- A future approved rollout would install the additive routine first, check grants, deploy the handler, then the frontend. Verify a cold cache, a blocked edition, rate refusal, offline re-entry, page turns and mobile spread layout. Measure hosted timings before extrapolating savings. To roll back, restore the previous frontend and handler, leave the unused routine until callers drain, then remove only that function under separate review.
- The catalog now occupies 468 more rows plus array and index entries. Fewer live lookups trade upstream work for indexed database queries. The import routine removes two request round trips but holds the caller bucket lock through the deletion and snapshot checks. Monitor contention and cold starts. No new service, paid capacity, stored-vector rewrite or file prefetch was introduced.
- For a dev data rollback, first check that no sync generation or affected row has advanced. Use the recorded 468 IDs, original snapshot and category memberships to restore only the five prior gaps in a reviewed transaction. Remove only still-unchanged new rows with no subsequent dependencies, including the three rows with corrected tags. Reconcile all category digests and readiness before commit. If data has advanced, reconcile against the newer source instead. No rollback was executed.
