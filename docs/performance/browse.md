# Browsing the score catalog with filters alone

21 December 2026 UTC · [Dashboard](dashboard.html) · [Paired results](raw/browse/pairs.csv) · [All measurements](raw/browse/measurements.csv) · [Summary](raw/browse/summary.csv) · [Reproduce](../../scripts/qa/latency/README.md#filter-only-browsing)

**Keep the indexed browse function on dev.** Across 20 paired actions, the median server request fell from 699 to 443.5 ms. The browse step improved on every pair. Counts, visible rows, checksums of ordered results and pagination matched throughout. The largest gain came from Piano and Romantic, where the same 38,672 matches took 547 ms at the gateway, down from 5,754 ms. That single 10.52× result does not generalize to all browsing.

## What changed

[PR #1358](https://github.com/maxharris1/Cleffy/pull/1358) replaces the body of [imslp_browse_works](../../supabase/migrations/20270107120000_imslp_indexed_filter_browse.sql). A request with filters and fewer than two query characters takes this path. The Edge Function checks the rate limit and whether the required categories are ready. The database returns matching works, exact totals and a sorted page. Typed ranking uses a separate path.

The old query scanned the whole live catalog and rejected a work when a group failed to overlap. It also compared each matching title against the entire list of popular works. The new query gives the existing GIN index two positive overlaps to intersect. It prioritizes groups with fewer alternatives, then checks remaining groups on the candidates. A single group uses the same probe twice. If every group is empty, the query returns no rows. The popular-title lookup uses set membership. Both changes are part of one database function replacement, with the same arguments, result columns, sorting, caller access and title filters. No new indexes, background jobs or infrastructure are required.

### Plan checks

The [read-only dev plans](raw/browse/plans.json) use Piano and Romantic, relevance order, 100 results and the app's actual list of popular titles. Each is a single diagnostic observation on the SQL body. These timings exclude the browser, authentication, category readiness and HTTP. They do not predict whole-request speedups.

| SQL body                              | Rows read from work table |    Execution |
| ------------------------------------- | ------------------------: | -----------: |
| Original scan                         |                   244,670 | 4,884.379 ms |
| One indexed group and set membership  |                   105,448 |   367.069 ms |
| Two indexed groups and set membership |                    38,672 |   202.875 ms |

The intermediate plan changed both how the first group was matched and how popularity was checked. Its timing cannot identify the separate contribution of either change.

## Signed-in dev

We used the same connected Chrome tab on macOS, signed-in Teacher account, dev project, frontend entry `index-CNmVNRB7.js` and 2,056 × 1,142 viewport at device pixel ratio 2. Each run started on Piano with an empty query. We selected Baroque, loaded the second page and switched to A–Z and New. We reset to Piano and Popular between the remaining four eras, four forms and eight composers. A separate Chopin selection warmed each session. The baseline warm-up hit a browser automation timeout before the result could be checked and was verified separately. Neither warm-up counts toward the 20 pairs.

The browser timer starts when the click is issued. The first accessibility sample with a changed result list, correct row count and visible total gives an upper bound. A prior negative observation gives a conservative lower bound, sometimes zero. Probes can lag or miss a frame. The browser observations include command overhead and delays on a shared machine. They cannot establish the instant of paint. A short checksum of ordered button labels helps detect changes. The independent local comparison checks full rows.

The [before](raw/browse/before.json) and [after](raw/browse/after.json) captures use UTC. Each completed action matched one successful search POST and one handler browse span on dev. The search function stayed at version 160 in `us-west-2`. We matched server events by disjoint time windows and checked that each timestamp fell within the observed action plus 200 ms of clock tolerance. The full gateway duration includes the handler, which includes the browse step. That step includes category readiness and the works query. These measures overlap. The works RPC records origin time, including database API overhead. It differs from the SQL execution time above.

Medians and nearest-rank p95 are in milliseconds. Savings and ratios compare medians. Each filter or action contributed one observation per build. The percentiles describe this mix of actions, with only the second slowest measurement determining p95. We omit p95 below 20 pairs.

| Measure                          | Pairs |  Before |   After |  Saved | Ratio | p95 before | p95 after |
| -------------------------------- | ----: | ------: | ------: | -----: | ----: | ---------: | --------: |
| Search request at the gateway    |    20 |     699 |   443.5 |  255.5 | 1.58× |      1,310 |       756 |
| Handler                          |    20 |   581.3 |  315.65 | 265.65 | 1.84× |      827.5 |     428.1 |
| Browse step                      |    20 |   466.3 |  215.05 | 251.25 | 2.17× |      745.2 |     277.6 |
| Works RPC                        |    19 |     333 |     102 |    231 | 3.26× |          — |         — |
| Readiness RPC                    |    19 |      66 |      67 |     −1 | 0.99× |          — |         — |
| Browser observation, upper bound |    20 | 2,507.5 | 1,242.5 |  1,265 | 2.02× |     19,327 |     3,391 |

The gateway improved for 19 of 20 actions. Debussy rose from 523 to 572 ms on a cold handler, although its browse step fell from 325.2 to 179.7 ms. There were two cold handlers before and three after. The baseline logs lacked the Modern works RPC and Fugue readiness RPC. Their handler and gateway timings were present. All 19 paired works RPCs improved. For Piano and Romantic the works RPC dropped from 5,259 to 225 ms and the browse step from 5,387.7 to 341.5 ms. Rate limiting barely moved at the median (87.8 to 87.65 ms). Even eliminating the entire browse step on the new Romantic request would leave about 206 ms at the gateway.

### Interpreting browser waits

Fifteen result lists finished observably earlier. Three intervals overlapped (Baroque New, Classical and Sonata). Two finished later. Nocturne took 3,195–3,594 ms after the change, up from 2,096–2,411 ms. Fugue took 3,021–3,391 ms, up from 1,736–2,101 ms. Their gateway times **fell** to 420 and 501 ms respectively. A repeat on a quiet machine with in-page render marks would be needed to separate network, browser and observer delays.

The median browser interval shifted from 2,089–2,507.5 ms to 281–1,242.5 ms. Median click command time rose from 43.5 to 51 ms. The baseline Schubert, Brahms and Liszt upper bounds were 15,645, 19,327 and 40,804 ms even though each request spent less than 600 ms at the gateway. The Liszt lower bound was 23,058 ms. We kept these observations and do not attribute the long browser tail to database work.

The baseline ran from 19:47:14 to 19:51:25 UTC. The repeat ran from 20:12:34 to 20:16:09 UTC. Chrome lost focus during the first post-deploy Sonata selection. The [separate interrupted record](raw/browse/interrupted.json) preserves its successful 555 ms request and 4,539 results. No reliable browser timing survived, so we reloaded the same dev build to clear the in-memory cache before recording the four form filters. Only the complete 20 pairs enter the tables. The runs were sequential, with different pauses between blocks and a shared browser. They establish a dev improvement for this workload. Production performance, physical mobile devices, sustained concurrency and per-filter tail latency remain unverified.

### Verification and rollout

The [dev integration checks](https://github.com/maxharris1/Cleffy/actions/runs/50887859432) passed. Vercel and Supabase reported successful deployments on dev. No production operations were performed for this release.

The before run started from dev `9f3647a7`. Only QA documentation and a fixture test changed before the fix landed. [PR checks](https://github.com/maxharris1/Cleffy/actions/runs/50885866194/attempts/2) passed after retrying a layout test that timed out opening the account menu. The head commit stayed the same. The merge [7867ece5](https://github.com/maxharris1/Cleffy/commit/7867ece5ef0615d8909df5f4d2f69aea17b33922) deployed migration `20270107120000` on dev. The [release evidence](raw/browse/release.json) shows one migration entry and a function body matching the local test. Before and after, dev had 244,670 works with distinct titles, including 69,159 tagged Piano and 105,448 tagged Romantic. The search path now lists the system schema first and the temporary schema last.

The [local comparison](raw/browse/local-equivalence.txt) used the 244,202 works in the repository snapshot. All 72 comparisons matched. The [new SQL regression test](../../tests/sql/imslp_filter_browse.sql) passed all ten checks. The original failed only the index check. The function stayed inaccessible to anonymous and signed-in client roles. The pre-existing server role still executes it. Local application and migration tests passed 156/156 on a serial rerun after five timeouts in a parallel run. A further 46 filter and catalog tests passed. The local container was disposable and had no network access.

This is a read-only user workflow. No test documents, accounts or uploads were created. The database replacement uses existing storage. Any savings on database compute depend on traffic. There is no extra catalog copy or paid service. To roll back on dev, restore only the previous function definition and its grants from [the original migration](../../supabase/migrations/20260909153000_imslp_works_snapshot_isolation.sql) in a reviewed forward migration and repeat the permission and result checks. Avoid replaying the entire historical migration.

## Archive decision

Close the broad optimization effort after this release. The historical comparisons cover different builds and workloads. The strongest repeated-PDF results depend on opt-in experiments, and mobile testing used desktop Chrome at mobile dimensions. Keep those experiments disabled by default. Reopen targeted work if monitored dev traffic shows a repeatable regression, if the catalog or query changes substantially, or if physical-device testing supports promoting a PDF optimization. A production release or production benchmark requires a separate decision.
