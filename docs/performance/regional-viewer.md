# Dev routing, storage signing and PDF viewing

17 December 2026 UTC · [Dashboard](dashboard.html) · [Reproduce](../../scripts/qa/latency/README.md#dev-releases-905-and-908) · [Summary](raw/live-summary.csv) · [Pairs](raw/live-pairs.csv) · [Search](raw/live-search.csv) · [PDFs](raw/live-pdf.csv)

**Keep Oregon routing on dev.** The median import request fell by 966 ms (2.59× faster) and 26 of 34 matched searches finished measurably sooner. The separate viewer trial showed a smaller gain. Its six paired import intervals all overlapped. The evidence supports a further viewer test before any broader release. Production was untouched.

## Release journal

Connected Chrome on the same Mac, signed in to the designated Teacher account at dev.cleffy.io. The preconnect, dev request logs and function inventory identified project `qdbnlrgylelelvwbkvnm`. Each timed run used a verified frontend bundle. [Release record](raw/live-releases.json).

| Authenticated run                         | UTC               | Dev commit                                                                                       | Verification                                                                                                                                                                                                                                |
| ----------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Fresh baseline](raw/live-east.json)      | 22:18:45–22:23:12 | [ebb7d4e5](https://github.com/maxharris1/Cleffy/commit/ebb7d4e5b064687dd830cb6c8f54a8d73404b0bd) | Search v157, work v160, download v168 in Virginia                                                                                                                                                                                           |
| [Routing and signing](raw/live-west.json) | 22:31:39–22:34:49 | [#905 · f1886afa](https://github.com/maxharris1/Cleffy/pull/905)                                 | [PR CI](https://github.com/maxharris1/Cleffy/actions/runs/50171220242), [dev CI](https://github.com/maxharris1/Cleffy/actions/runs/50172660372), [deployment](https://vercel.com/maxs-projectsd/cleffy/85Cjefpc2wDgMW528tb84QYMErby) passed |
| [Plus viewer](raw/live-viewer.json)       | 22:38:11–22:41:08 | [#908 · 10882b27](https://github.com/maxharris1/Cleffy/pull/908)                                 | [PR CI](https://github.com/maxharris1/Cleffy/actions/runs/50172832240), [dev CI](https://github.com/maxharris1/Cleffy/actions/runs/50174640422), [deployment](https://vercel.com/maxs-projectsd/cleffy/4FVewFxsDKNG2a2L91yADtvmNyjg) passed |

1. The first PR selects Oregon for search and import on this dev project. Download v169 times caller-authorized Storage signing. The permission checks, expiry and shared file remain unchanged. Search v157 moved regions without a function change. Work metadata stayed in Virginia. The intervening #883 changed only CI and QA files. The merged app and functions matched the tested tree.
2. After completing the routing run and cleanup, the second PR enabled PDF.js hardware acceleration for interactive viewer canvases. Only the provider and its tests changed. The viewer bundle changed, the search bundle and backend versions were stable. The final dev tree matched the reviewed change. Local checks included 49 Deno checks and 89 focused Vitest tests. Both release pipelines passed.
3. An old cached entry still sent requests east. Those probes and a separate 1× pixel-density pilot are retained in [the probe](raw/live-first-probe.json) and [pilot](raw/live-pilot.json). The pilot changed canvas geometry, so I restored the native viewport and repeated the full run. The baseline was 2056 × 1198 CSS pixels. Both later runs were 2056 × 1142 at 2×. All three had the same measured page geometry and crop coordinates. The viewport difference limits comparisons with baseline.

## Search, selection and Library

Times in ms. Each column is a separate run. Browser intervals span the last negative to first positive observation, including input and sampling uncertainty. A single browser value is the median upper bound unless specified. Server rows use measured durations. Counts are per build. Percentiles use nearest rank with at least 10 observations for p75 and 20 for p95. These repeated trials describe one user and machine.

| Milestone                                       |            n |    Baseline |   Routing | Plus viewer |
| ----------------------------------------------- | -----------: | ----------: | --------: | ----------: |
| Idle Find editable                              |           10 |        71.5 |      52.5 |        56.5 |
| Intended Popular work visible                   |            4 |        27.5 |      40.5 |          25 |
| Complete mixed search                           |           34 |     537–605 | 344–373.5 |   337.5–370 |
| Complete mixed p75                              |           34 |     738–780 |   552–584 |     527–588 |
| Complete mixed p95                              |           34 | 1,143–1,177 |   894–948 |     784–818 |
| Typed through last result, including keystrokes |            2 |         552 |       605 |         507 |
| Filter settled                                  |            2 |       588.5 |       560 |         555 |
| Clear to Popular                                |           40 |          41 |      41.5 |          39 |
| Pick to enabled Add after 500 ms reading        |           11 |          43 |        54 |          44 |
| Library return with loaded covers               |           10 |        33.5 |        37 |        39.5 |
| Library reload titles                           |           10 |       114.5 |       122 |       126.5 |
| Library reload covers                           |           10 |         131 |       134 |         139 |
| Search gateway median / p95                     |           47 | 507 / 1,019 | 266 / 766 |   250 / 689 |
| Search handler                                  |           47 |       387.5 |     154.5 |       141.2 |
| Search preflight HTTP origin                    |           47 |         310 |        83 |          80 |
| Work gateway                                    | 18 / 18 / 17 |         422 |       386 |         387 |

Routing reduced the search upper median by 231.5 ms (1.62×) and p95 by 229 ms (1.24×). The gateway saved 241 ms (1.91×). Warm handler medians fell from 385.45 to 150.7 ms even after excluding five and four cold invocations. Each run used 47 preflight calls and 12 MediaWiki search reads. The HTTP duration includes travel and service overhead. It cannot isolate SQL execution time.

Across all 154 actions per build, the recorded result summaries, ordering hashes, counts, selected publisher, edition counts and geometry matched wherever measured. This includes 50 completed result or filter observations and 11 picks per run. No missing categories appeared in search telemetry. Of the 34 matched search pairs after routing, 26 were faster, four overlapped and four were slower. The slower observations involved clementi sonatina, sonata, Well-Tempered Clavier and the no-result query. The comparison covers the sampled queries only.

**Regressions to recheck.** The final Library reload upper medians rose by 12 ms for titles and 8 ms for covers. Returning covers rose by 6 ms. One final idle Find took up to 2,888 ms, including 2,862 ms in the automation action itself. That observation remains in the sample. The test cannot separate input delay from app work. Larger libraries, tablets and cold sign-ins were outside these trials.

## Import and signing

All seven imports per run hit both caches. Each generated one 201 document insert and a 200 PDF read. The handler still made seven sequential service calls, covering IP rate, identity, eligibility, import preflight, two document operations and signing. These timings are nested. Adding their medians would double count work.

| Server median in ms · n = 7  |    Baseline | Routing | Plus viewer |
| ---------------------------- | ----------: | ------: | ----------: |
| Import gateway               |       1,572 |     606 |         544 |
| Download handler             |       1,464 |   483.2 |       426.3 |
| IP rate check                |       313.6 |      87 |        83.4 |
| Authentication               |         283 |      53 |        46.9 |
| Eligibility and limit checks |       163.6 |    46.4 |        32.4 |
| User preflight               |         160 |   101.8 |        79.2 |
| Document writes              |       424.1 |   125.8 |       126.7 |
| Caller signing span          | Unavailable |    67.1 |        47.7 |
| Signing HTTP origin          |         118 |      37 |          28 |

The import gateway fell 61% with routing and the handler median fell 980.8 ms (3.03×). Cold download counts were 0, 1 and 1. The independent signing HTTP measure uses IAD or PDX requests from the function, excluding direct browser requests. The new span includes client overhead. With the same Oregon backend it varied by 19.4 ms between runs. Removing even the entire 47.7 ms median signing span would leave most of the visible wait. Keep caller authorization intact.

## PDF and persistence

Each run included a setup import with variable capture delay. That request contributes to server timings only. The balanced browser comparison used two copies each of Ullstein, Bessel and Fromont, then four reopens per edition. The creation timestamp is a cross-clock proxy. The ledger, PDF hashes and Library reload confirm persistence independently.

| Milestone in ms               |   n |      Baseline |       Routing |   Plus viewer |
| ----------------------------- | --: | ------------: | ------------: | ------------: |
| Add to database creation      |   6 |         1,209 |         507.5 |         416.5 |
| PDF GET origin                |   6 |         379.5 |           450 |           363 |
| Viewer controls               |   6 | 1,308.5–1,613 |       407–727 |     310–636.5 |
| Sized canvas                  |   6 |         2,700 |         1,677 |       1,634.5 |
| First visible music after Add |   6 |   2,594–3,719 | 1,889.5–2,567 | 1,350–2,220.5 |
| Back to imported Library card |   6 |           272 |         251.5 |         255.5 |
| Imported card after reload    |   6 |         248.5 |         253.5 |         254.5 |
| Saved score to visible music  |  12 |      99.5–246 |       109–269 |       101–239 |
| Saved score p75 upper         |  12 |           713 |         1,013 |           653 |
| Saved Bessel upper            |   4 |           963 |         1,233 |           690 |

Routing reduced the median upper bound after Add by 1,152 ms (1.45×). The viewer run reduced it by another 346.5 ms (1.16×). Overall the upper bound fell 1,498.5 ms (1.67×). Five of six final imports were visibly earlier than baseline even allowing for observation uncertainty.

**Viewer attribution is uncertain.** All six routing-to-viewer Add pairs overlapped. Eleven of twelve reopen pairs overlapped and one was faster. The saved-score upper median fell by 30 ms (1.13×) and p75 fell by 360 ms (1.55×). The balanced download handler also fell from 478.85 to 418 ms and the PDF GET origin fell by 87 ms without a backend change. Series order, cache warmth, screenshot overhead and network variation all affect these differences.

Each first positive sample matched the reference bytes for the same 320 × 130 crop of page zero. This establishes visible music in that region. It cannot establish uninterrupted full-page readiness or GPU use. Late blank samples after content appeared numbered 0 / 2 / 1 for Adds and 4 / 3 / 1 for reopens. Both final instances were Fromont and recovered on the next sample. Two additional checks of 24 frames each on Fromont and Bessel found no repeat after initial white frames. The distinction between capture artifacts and real flicker remains unresolved.

## Decision and rollback

- **Next measurement.** Instrument the interval from the PDF request through first page render and consecutive visible frames, then alternate acceleration on and off on the same device. Include tablets, Bessel and Fromont. Recheck Library in alternating order at fixed dimensions. Cold cache misses and other geographies remain untested.
- **10× gap.** A tenth of the baseline upper medians is 60.5 ms for mixed search and 371.9 ms for Add. The final gateway medians alone were 250 and 544 ms on the broader request sets. Prioritize avoiding repeated search work where cache freshness and ranking permit, then overlapping authorized PDF transfer and rendering. Signing alone cannot close the gap.
- **Cost.** No migration, new service, plan change or extra service call. Routing changed where the work ran. The new timing adds a field to existing telemetry. Device graphics memory, power and actual regional transfer charges were not measured.
- **Rollback on dev.** Revert #908 alone through a dev PR for visual regressions and verify the viewer bundle. For routing, the existing dev region override supports `auto` on rebuild. Alternatively revert #905 through a dev PR, redeploy the prior download handler if removing its timer, and verify placement and version in gateway logs. Neither change requires a database rollback.

## Cleanup

All **25 distinct** test IDs were reconciled against the owner, public-domain file, size, page count, hash, revisions and annotation count before removal through the dev UI. The two original Library entries remained. Fresh checks found zero remaining test documents and zero matching temporary objects, including thumbnails. Shared catalog originals were preserved. [Baseline](raw/live-east-cleanup.json) · [Pilot](raw/live-pilot-cleanup.json) · [Routing](raw/live-west-cleanup.json) · [Viewer](raw/live-viewer-cleanup.json).
