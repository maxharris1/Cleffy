# Cleffy on dev · 17 December 2026

[PR #858](https://github.com/maxharris1/Cleffy/pull/858) merged into dev as [8a9f476d](https://github.com/maxharris1/Cleffy/commit/8a9f476dba08f736bcb22e3f28b58ce97bfc66cd). Production was untouched. [Dashboard](dashboard.html) · [Earlier trials](results.md) · [Reproduce](../../scripts/qa/latency/README.md#dev-release-replay)

**The ranking cutoff is stable. All 36 matched searches and filters agreed on row count and ordered text.** Opening Find and selecting a score after reading were much faster. Live ranking still took about a second. An immediate click on an early match still had to wait for edition data. Library search improved substantially on the large local fixture. On dev's two-score account the cover and reload changes were small.

## Authenticated dev

Connected Chrome on macOS, 2056 × 1142, same Teacher session and original two scores. [Before](raw/dev-pre.json) ran 14:40–14:43 UTC on `index-OXwVPI_R.js`. [After](raw/dev-post.json) ran 14:46–14:48 on `index-CeYd1yxx.js`. Both used project `qdbnlrgylelelvwbkvnm`. All 137 actions per run completed with the tab visible. The baseline includes a longer manual pause on the first score. Other deliberate reading pauses were 500 ms after settlement. The idle tests waited 1,450 ms after covers loaded.

**Read these as observation bounds in milliseconds.** Hosted Chrome exposes the rendered DOM through the connector. Each lower estimate starts at the end of input and stops just before the last negative check. The upper estimate starts before input and ends after the first positive check. A zero lower bound means the first check already passed. Typing includes character entry in the upper estimate. The two upper timing columns show median / p75 / p95 of upper estimates. Savings and ratios compare these endpoints only. They include browser-control and sampling delay, so they cannot certify exact speedups. Nearest-rank p75 starts at ten samples and p95 at twenty. Rows with different queries describe this workload, not repeated samples from one query.

| Dev milestone                    | n before / after | Before median interval | After median interval |          Before upper |           After upper | Upper saved | Upper ratio |
| -------------------------------- | ---------------: | ---------------------: | --------------------: | --------------------: | --------------------: | ----------: | ----------: |
| First Find                       |            1 / 1 |            290.0–341.0 |              0.0–60.0 |                 341.0 |                  60.0 |       281.0 |       5.68× |
| Find after idle                  |          10 / 10 |            285.0–346.0 |              0.0–53.0 |         346.0 / 350.0 |           53.0 / 55.0 |       293.0 |       6.53× |
| Find by click                    |            5 / 5 |               0.0–51.0 |              0.0–56.0 |                  51.0 |                  56.0 |        -5.0 |       0.91× |
| Find by keyboard                 |            5 / 5 |               0.0–38.0 |              0.0–37.0 |                  38.0 |                  37.0 |         1.0 |       1.03× |
| Intended Popular target          |            4 / 4 |        1,698.0–1,736.0 |              0.0–25.0 |               1,736.0 |                  25.0 |     1,711.0 |      69.44× |
| Complete Popular ranking         |            4 / 4 |        1,698.0–1,736.0 |       1,434.5–1,469.0 |               1,736.0 |               1,469.0 |       267.0 |       1.18× |
| Complete mixed ranking           |          17 / 17 |        1,208.0–1,253.0 |           952.0–987.0 |     1,253.0 / 1,518.0 |       987.0 / 1,014.0 |       266.0 |       1.27× |
| Sequential typing                |            2 / 2 |            114.5–614.0 |             0.0–504.0 |                 614.0 |                 504.0 |       110.0 |       1.22× |
| Baroque and Violin filters       |            2 / 2 |          987.0–1,024.0 |           903.0–941.5 |               1,024.0 |                 941.5 |        82.5 |       1.09× |
| Clear by click                   |          23 / 23 |             58.0–350.0 |             0.0–283.0 | 350.0 / 365.0 / 433.0 | 283.0 / 286.0 / 296.0 |        67.0 |       1.24× |
| Clear by keyboard                |          10 / 10 |            271.0–308.5 |              0.0–33.0 |         308.5 / 322.0 |           33.0 / 35.0 |       275.5 |       9.35× |
| Repeated Moonlight               |          10 / 10 |            126.0–154.0 |              0.0–31.5 |         154.0 / 159.0 |           31.5 / 36.0 |       122.5 |       4.89× |
| Picker heading after reading     |            4 / 4 |          978.5–1,022.5 |              0.0–41.5 |               1,022.5 |                  41.5 |       981.0 |      24.64× |
| Edition options after reading    |            4 / 4 |          978.5–1,022.5 |              0.0–41.5 |               1,022.5 |                  41.5 |       981.0 |      24.64× |
| Enabled Add after reading        |            4 / 4 |          978.5–1,022.5 |              0.0–41.5 |               1,022.5 |                  41.5 |       981.0 |      24.64× |
| Repeated immediate Add readiness |          10 / 10 |               0.0–29.0 |              0.0–34.0 |           29.0 / 33.0 |           34.0 / 35.0 |        -5.0 |       0.85× |
| Return by click, covers          |            5 / 5 |               0.0–61.0 |              0.0–53.0 |                  61.0 |                  53.0 |         8.0 |       1.15× |
| Return by keyboard, covers       |            5 / 5 |               0.0–47.0 |              0.0–48.0 |                  47.0 |                  48.0 |        -1.0 |       0.98× |
| Return before reload, titles     |          10 / 10 |               0.0–34.0 |              0.0–39.5 |           34.0 / 42.0 |           39.5 / 42.0 |        -5.5 |       0.86× |
| Return before reload, covers     |          10 / 10 |               0.0–41.5 |              0.0–39.5 |           41.5 / 44.0 |           39.5 / 42.0 |         2.0 |       1.05× |
| Reload, titles                   |          11 / 11 |              0.0–132.0 |             0.0–132.0 |         132.0 / 139.0 |         132.0 / 137.0 |         0.0 |       1.00× |
| Reload, covers                   |          11 / 11 |              0.0–146.0 |             0.0–144.0 |         146.0 / 167.0 |         144.0 / 152.0 |         2.0 |       1.01× |

### Do the early matches work?

[Four additional activations](raw/dev-early.json) occurred while the results panel still reported busy. Each opened the same work, publisher and edition count as the settled control. The picker heading, edition control and enabled Add were observed together after reading. The selection of Suite bergamasque is the parent-work path to Clair de lune. The click to open a work is separate from Add to Library.

| Work                           | Editions | Publisher displayed | Early selection to enabled Add | After reading to enabled Add |
| ------------------------------ | -------: | ------------------- | -----------------------------: | ---------------------------: |
| Piano Sonata No.14, Op.27 No.2 |      123 | Ullstein, 1918      |                       945–1043 |                         0–43 |
| Für Elise, WoO 59              |       44 | Bessel              |                        405–449 |                         0–41 |
| Suite bergamasque, CD 82       |      145 | E. Fromont, 1905    |                        384–425 |                         0–42 |
| 3 Gymnopédies                  |       63 | Unknown publisher   |                        360–397 |                         0–37 |

The 17 mixed fills include broad terms, catalog numbers, long-tail titles, partial text, a misspelling, accents and no results. The two typed trials are sequential key inputs, not a human typing distribution. One public Chopin snippet displays “at” in the export in place of an at-sign. The hash uses the original text. The mixed comparison checks full ordered button text with a rolling hash. Hashes include snippets, so the independent ID checks below are important.

### Dev network and handler times

The [before gateway](raw/dev-pre-edge.json) and [after gateway](raw/dev-post-edge.json) windows contain 24 search POSTs each. Work POSTs increased from 5 to 7. OPTIONS requests fell from 15 to 2 with the new preflight lifetime. Every response was HTTP 200. Gateway samples are window-level observations, including speculative reads. The route remained automatic in us-east-1. Browser, gateway and handler measurements overlap.

| Milestone       | n before / after |                    Before |                     After |  Saved | Ratio |
| --------------- | ---------------: | ------------------------: | ------------------------: | -----: | ----: |
| search gateway  |          24 / 24 | 974.0 / 1,186.0 / 1,430.0 | 938.0 / 1,031.0 / 1,431.0 |   36.0 | 1.04× |
| work gateway    |            5 / 7 |                     809.0 |                     396.0 |  413.0 | 2.04× |
| OPTIONS gateway |           15 / 2 |             109.0 / 178.0 |                     250.0 | -141.0 | 0.44× |

The new search [handler records](raw/dev-handler.json) show 5 missing categories on every matched POST. All 24 took the live route. There were no comparable earlier search spans in the captured logs. The component spans overlap and cannot be added.

| Candidate duration |   n |      Median / p75 / p95 |
| ------------------ | --: | ----------------------: |
| Rate limit         |  24 |   161.8 / 310.2 / 360.7 |
| Catalog check      |  24 |   158.1 / 181.6 / 328.1 |
| Live search        |  24 |   229.6 / 476.9 / 776.3 |
| Handler            |  24 | 785.2 / 901.4 / 1,299.0 |

## Ranking and Library on the local production-mode builds

The database previously truncated a tied group before applying a unique order. The [tie-break migration](../../supabase/migrations/20261228120100_imslp_stable_cutoff.sql) uses ascending page ID after all existing relevance keys, before the candidate limit and after alias union. This specifies a winner only among tied candidates and can change the earlier arbitrary membership. The [deployed grants](raw/dev-grants.json) allow service-role execution and exclude anonymous and authenticated clients. No stored-vector rewrite ran on dev.

[Original replay](raw/cutoff.ndjson) and [fixed replay](raw/stable-cutoff.ndjson) each contain 160 local requests across four planner configurations. All 80 fixed direct/snapshot pairs agreed. Five fresh local pages also matched the replay by ordered result text on all 25 searches. The integrated local ranking run used build 4. Later local experiments changed Library rendering only.

| Query     | Distinct local first pages before → after | Fixed local rows | Dev live rows in five runs | Deployed database ID comparison |
| --------- | ----------------------------------------: | ---------------: | -------------------------: | ------------------------------- |
| sonata    |                                    11 → 1 |               48 |                         45 | 200 / 200                       |
| Bach      |                                     1 → 1 |               50 |                         48 | 200 / 200                       |
| Beethoven |                                     1 → 1 |               91 |                         49 | 200 / 200                       |
| nocturne  |                                     1 → 1 |              100 |                         37 | 200 / 200                       |
| piano     |                                     9 → 1 |               91 |                         22 | 200 / 200                       |

[Dev checks](raw/dev-verification.json) compared ordered ID digests of the direct function and the new snapshot using the ready Piano category. The [combined read-only replay](raw/dev-id-check.json) also matched every digest. The full group lacks keyboard, harpsichord, their arrangement categories and clavichord. The UI therefore took the live route on these requests. The [25 search POSTs](raw/dev-rank-edge.json) are evidence of repeated live results, separate from the database comparison. Catalog counts were 244,670 locally and 244,202 on dev.

### 112 synthetic scores

The [final alternating run](raw/abba6b.ndjson) compared current dev source `988b7d90` with the candidate in connected Chrome at 1869 × 1089. The loopback account has repeated demo images and real catalog titles. The instrumented shell disables the local service worker. Both builds used the same local backend, indexed data and session. ABBA alternation reduced sensitivity to changing load. Each complete sequence reloaded, visited Find, returned, pasted Beethoven, cleared, sorted A–Z and restored Recent. Each of the 38 sequences returned the same 38 matches, 100 first-page links and ordered ID hashes at every control.

Local numbers are in-page milliseconds. Reload starts at the observer's boot mark. Return starts at navigation activation. A cover must have actual loaded pixels and be within the viewport at ≥90% opacity. All rows means links mounted. The 40 requested navigations yielded 39 recorded reloads and 38 completed control sequences. The last candidate reload reached 112 scores before controls and its 239.9 ms cover observation is included. There is no timing for the missing navigation. Raw records include intermediate results and outliers.

| Milestone          | n before / after |        Before |                 After | Saved |  Ratio |
| ------------------ | ---------------: | ------------: | --------------------: | ----: | -----: |
| Reload five titles |          19 / 20 |   15.8 / 18.6 |    16.5 / 18.1 / 28.7 |  -0.7 |  0.95× |
| Reload five covers |          19 / 20 | 124.8 / 129.6 | 115.2 / 118.0 / 123.2 |   9.5 |  1.08× |
| Reload 100 links   |          19 / 20 | 168.6 / 174.8 | 149.2 / 154.6 / 170.7 |  19.4 |  1.13× |
| Find editable      |          19 / 19 | 335.5 / 338.2 |           13.8 / 17.2 | 321.7 | 24.31× |
| Return five titles |          19 / 19 |   16.1 / 17.5 |           14.5 / 16.2 |   1.6 |  1.11× |
| Return five covers |          19 / 19 |   33.0 / 34.1 |           14.6 / 16.2 |  18.4 |  2.26× |
| Return 100 links   |          19 / 19 |   65.3 / 69.5 |           47.0 / 49.8 |  18.3 |  1.39× |
| Beethoven filter   |          19 / 19 | 323.6 / 326.9 |           15.6 / 20.9 | 308.0 | 20.74× |
| Clear filter       |          19 / 19 |   15.6 / 16.5 |           14.6 / 16.7 |   1.0 |  1.07× |
| A–Z                |          19 / 19 |   45.7 / 52.7 |           27.2 / 34.4 |  18.5 |  1.68× |
| Recent             |          19 / 19 |     9.2 / 9.8 |             8.5 / 9.2 |   0.7 |  1.08× |
| Scroll End         |          10 / 10 | 141.0 / 143.7 |         144.2 / 146.3 |  -3.2 |  0.98× |
| Scroll Home        |          10 / 10 | 122.2 / 124.9 |         121.4 / 123.8 |   0.9 |  1.01× |

The final clear and reload-cover medians beat the matched control. Reloading five titles took 0.7 ms longer and scrolling to the end took 3.2 ms longer. Treat these small differences as inconclusive. A few first navigations still incurred roughly 300 ms. Scrolling is a separate ten-pair comparison after paging, measured until the destination card and its image were visible. A logged-out baseline reload timed out, as did the initial Home during baseline paging and one End on build 4. All raw measurements remain available. The login comparison was not repeated on the held session.

| Iteration                                      | Reload covers | Return covers | Filter | Clear |  A–Z | Recent |
| ---------------------------------------------- | ------------: | ------------: | -----: | ----: | ---: | -----: |
| [Baseline](raw/devbase112.ndjson)              |         120.8 |          30.1 |  320.4 |  13.0 | 39.5 |    8.6 |
| [4](raw/v4112.ndjson)                          |         122.1 |          13.9 |   22.9 |  13.4 | 29.9 |    7.7 |
| [5](raw/v5112.ndjson)                          |         117.5 |          14.8 |   30.8 |  24.2 | 39.0 |    7.8 |
| [Alternating baseline for 5](raw/abba5.ndjson) |         127.1 |          33.8 |  325.4 |  15.6 | 44.5 |    9.4 |
| Alternating 5                                  |         119.9 |          14.4 |   33.8 |  20.2 | 43.2 |    8.3 |
| Alternating baseline for 6                     |         124.8 |          33.0 |  323.6 |  15.6 | 45.7 |    9.2 |
| Release 6                                      |         115.2 |          14.6 |   15.6 |  14.6 | 27.2 |    8.5 |

Build 4 removed an extra clear timer and batched eight local thumbnail reads. Build 5 started those reads from the synchronous per-account list, before waiting on the full snapshot. A paired repeat confirmed a reset delay. Build 6 moved reads into the visibility callback, isolated cover state from menus and titles, and let a fast hit skip constructing the placeholder. A miss or read over 48 ms still displays the typeset cover. No speculative PDF fetch is needed.

## Three authenticated dev imports

The comparison is against the [earlier dev import run](raw/development-imports.json) at 13:12 UTC. The new [ledger](raw/dev-post-ledger.json) and [UI observations](raw/dev-followup.json) record the exact created IDs and file hashes. All three were server cache hits this time. Only Moonlight was a hit in both runs. Two earlier misses populated the shared cache. There is one observation per edition, so this cannot attribute the change to code alone.

Each timing pair is earlier → deployed, in ms. Saved here means the time from starting Add to the database creation timestamp of a subsequently verified row. This crosses clocks. HTTP 201 and later row reads verify persistence independently. Viewer and canvas use upper observation bounds. Page content is the first positive screenshot sample, which can be much later than paint. Back and reload require the new document's exact link.

| Edition          | Pages |     Bytes |         Saved |        Viewer |   Sized canvas | Nonblank page by | Back to link | Reload to link |
| ---------------- | ----: | --------: | ------------: | ------------: | -------------: | ---------------: | -----------: | -------------: |
| Ullstein, 1918   |    15 | 1,790,109 | 3,339 → 2,650 | 4,404 → 3,035 |  4,835 → 4,279 |  15,140 → 10,660 |    135 → 332 |      233 → 281 |
| Bessel           |     4 | 1,091,745 | 5,400 → 1,787 | 6,431 → 2,192 |  7,144 → 3,383 |   8,771 → 12,715 |     39 → 187 |      150 → 417 |
| E. Fromont, 1905 |     8 | 7,245,648 | 8,269 → 1,814 | 9,407 → 5,729 | 10,185 → 5,729 |   18,865 → 5,827 |     43 → 271 |      145 → 276 |

The first Moonlight screenshot and first three Für Elise samples were blank. The eventual pages showed notation, a printed contents page and a title page respectively. There were long gaps between samples. The last viewer observation interval spanned over three seconds. Return and reload upper observations worsened on these three imports and the two smaller PDFs cannot establish a general paint improvement. See the [gateway](raw/dev-import-edge.json) for the matching requests.

| Edition          | Handler | IP + auth + eligibility spans | Cache lookup | Document write | Storage GET origin |
| ---------------- | ------: | ----------------------------: | -----------: | -------------: | -----------------: |
| Ullstein, 1918   | 2,691.9 |                       1,739.8 |        359.2 |          450.9 |                632 |
| Bessel           | 1,955.4 |                       1,391.3 |        152.4 |          275.2 |                641 |
| E. Fromont, 1905 | 2,605.8 |                       1,165.4 |        186.9 |          462.0 |                581 |

**Cleanup verified.** Every new copy belonged to the signed-in dev owner, had a Public Domain source and zero annotations. All three were removed individually in Cleffy. A fresh database read at 14:53 UTC found zero of the recorded IDs. The two original Library links were identical after reload. No shared PDFs were removed. The isolated local stack was stopped with synthetic fixtures retained in its local backup.

## Release checks, costs and rollback

- Local Node 22.24 ran 6,584 passing tests and 406 skips. The production-mode build, type check, lint, 42 selected Deno tests and [23 SQL checks](raw/dev-sql-checks.txt) passed. The first integrated test attempts needed the boot tests' process inspection permission and a navigation mock update. One intermediate hook failed lint and was replaced before deployment.
- [PR checks](https://github.com/maxharris1/Cleffy/actions/runs/50078198822) passed before the squash merge. The Vercel and Supabase dev deployments succeeded. The normal integrations ran in parallel, with fallback to the earlier RPCs during rollout. Both RPC migrations were visible by 14:45:30 UTC. The search, work and download function versions changed from 155 / 159 / 165 to 156 / 160 / 166. The Supabase check targeted the dev project.
- Two ordinary reloads initially kept the previous service worker shell. Leaving the origin and reopening Library activated the new bundle. [The following sync merge](https://github.com/maxharris1/Cleffy/pull/857) cancelled [the duplicate push CI](https://github.com/maxharris1/Cleffy/actions/runs/50079348763). The [replacement CI](https://github.com/maxharris1/Cleffy/actions/runs/50079757691) passed. The newer deployment finished at 14:47:08 UTC, after candidate timing began. Chrome continued to report the measured entry bundle at the end, during imports and at cleanup. A bundle filename identifies the shell and is not independent proof of every chunk's commit.
- The extra warm lookups trade a bounded number of server cache reads for faster selection. Across five isolated reloads, 25 searches also issued 15 work POSTs. Reload resets in-memory budgets. The [four early clicks](raw/dev-early-edge.json) had four work POSTs and no completed search POSTs in that window. There were no 429 responses. Keep monitoring wasted reads, cold starts and eligibility failures. No infrastructure, regional settings, subscription, catalog data or service quotas were changed.
- Even eliminating the entire local input delay cannot bring a roughly one-second live search down to 100 ms. Re-evaluate the index path with complete categories before proposing any hosted catalog backfill. On import the gateway, eligibility checks, row write, storage and PDF decoding still matter. A credible end-to-end 10× claim needs matched cold misses, page-paint instrumentation, larger real libraries and mobile field trials. The dev session was already signed in. It does not measure fresh authentication.
- Roll back through a new dev PR reverting only the application and Edge changes in `8a9f476d`, preserving later commits and migration history. Restore the earlier function body from `20261207120000_imslp_perf_cache_and_search.sql` through a forward migration if necessary. Remove the three snapshot functions only after their callers have drained. Recheck grants, result sets, viewer, imports and offline clients. No production rollout is authorized.
