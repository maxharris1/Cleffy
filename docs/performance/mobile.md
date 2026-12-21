# PDF reuse and authorized previews on signed-in dev

18 December 2026 UTC · [Dashboard](dashboard.html) · [Measurements](raw/mobile/measurements.csv) · [Comparisons](raw/mobile/comparisons.csv) · [Distributions](raw/mobile/summary.csv) · [Replay](../../scripts/qa/latency/README.md#mobile-reuse-and-preview-trials)

**Keep the four experiments opt-in.** Verified PDF bytes saved one download on every eligible duplicate Add. A recent page was visible almost immediately on reopening, with access confirmation still taking time. The published thumbnail helped someone recognize an existing score sooner, but the full page often finished later. On a new import, a smaller render never appeared early enough to count.

These are 138 timed actions and six setup actions on remote dev. The browser used the signed-in Teacher account on dev.cleffy.io and project `qdbnlrgylelelvwbkvnm`. Production was untouched. Local work covered builds and correctness tests. The [earlier desktop trials](score-trials.md) used other builds and are kept separate.

## What shipped to dev

| Change                                                                                          | Merged dev commit | Connected Chrome entry | Local tests |
| ----------------------------------------------------------------------------------------------- | ----------------- | ---------------------- | ----------: |
| [#947 · bounded reuse, account and context loss](https://github.com/maxharris1/Cleffy/pull/947) | `831314a1`        | `index-BkFGc7gV.js`    |  394 passed |
| [#948 · authorized first-page previews](https://github.com/maxharris1/Cleffy/pull/948)          | `94f94f48`        | `index-DtxvZqJZ.js`    |  473 passed |

Both PRs passed required checks and Vercel deployed each build. Entry scripts were recorded per block. Both used imslp-download v171 in us-west-2. The builds passed local lint and bundle checks. No changes to Edge Functions, policies, database or hosting configuration were needed. The [release record](raw/mobile/release.json) includes commit, deployment and CI IDs.

[Dev CI for #947](https://github.com/maxharris1/Cleffy/actions/runs/50197227187) passed. The next push to dev superseded the [post-merge #948 run](https://github.com/maxharris1/Cleffy/actions/runs/50199448581) during viewer tests. The [successor](https://github.com/maxharris1/Cleffy/actions/runs/50199995628) preserved the measured code and passed the viewer job. Its layout job hit two five-second test timeouts and a ten-second setup timeout, followed by a teardown error. The layout job and aggregate check passed on [attempt two](https://github.com/maxharris1/Cleffy/actions/runs/50199995628/attempts/2) with no code changes.

## Mobile validation

The same signed-in Chrome session on the Mac used a 390 × 844 phone viewport and a 768 × 1,024 tablet viewport. Both reported a pixel ratio of 1. Each comparison below pools three scans per size with equal weight. There were six observations per setting. Times are median milliseconds. [Per-size distributions](raw/mobile/summary.csv) give each three-scan group separately. These are small, matched samples with different network conditions.

| Scenario                                            | Control |   Reuse |   Saved | Speedup |
| --------------------------------------------------- | ------: | ------: | ------: | ------: |
| Duplicate Add to paint, normal memory               |   2,336 | 1,266.5 | 1,069.5 |   1.84× |
| Duplicate Add to paint, competing memory            | 1,989.5 |   1,487 |   502.5 |   1.34× |
| Immediate reopen, mount to paint, normal            |     703 |      30 |     673 |  23.43× |
| Immediate reopen, mount to paint, competing         |   729.5 |      25 |   704.5 |  29.18× |
| Immediate reopen, paint and confirmation, normal    |     703 |   130.5 |   572.5 |   5.39× |
| Immediate reopen, paint and confirmation, competing |   729.5 |   146.5 |     583 |   4.98× |

The byte and page trials never ran together. All 12 eligible imports verified the previously downloaded PDF with SHA-256. None needed a completed PDF GET. The gap from the Edge response to PDF dimensions fell from 938.5 to 26.5 ms normally and from 768 to 23 ms with competing memory. The full Add includes the server request, which varied between settings. All 12 eligible second opens restored the exact page. The first open in each pair still paid for the PDF render. With the page setting, median time until paint and confirmation on the first open moved from 685.5 to 882.5 ms normally and 876 to 844 ms with competing memory. The 3,558 ms tablet first paint is included.

**Memory limits.** An explicit dev-only setting holds a touched 16 MiB typed array in both controls and candidates. The simulated 24 MiB budget leaves 8 MiB for the optional cached object. A second setting gives it no headroom. The latter ran six duplicate Adds and 12 opens. Every attempt declined reuse. Each Add made one normal PDF GET and each open rasterized. Medians were 2,051 ms to paint after Add and 697.5 ms to paint on the immediate repeat. These are fallback checks. The budget covers only optional copies. This setup cannot measure a physical iPhone or Android device, high-density mobile compositor behavior, OS eviction, thermal throttling or process termination. No system-wide memory stress was applied.

**Correctness.** The page cache now retires an entry on 2D context loss and checks both contexts around a blit. The byte lookup drops a pending result if account identity changes. Local tests simulate those failures. Five timed actions had an initial crop mismatch. In four phone observations the same content realigned after the page moved up 23 CSS pixels. One early poll saw a blank before the current full render completed, prompting stricter action matching for later runs. All actions eventually matched a reference region. A crop match verifies only that region. Five empty viewport readings and no mid-view canvas detachments were logged across these trials and setup. One document metadata GET is absent from the gateway trace at 01:01:35.845 UTC. The browser recorded confirmation, and the matching record was verified independently.

The matched times to both paint and confirmation improved in five of six immediate reopens per memory setting. For example, with competing memory the phone median fell from 580 to 329 ms and the tablet median from 884 to 145 ms. Paint alone improved in all pairs. First-open costs warrant a separate check on real devices. The page experiment retains one unannotated base page for up to 45 seconds and caps it at four million pixels, about 16 MB before browser overhead. Duplicate import checks a prior account, path and revision match before hashing at most 8 MiB, with a 65 ms deadline and normal signed download on a miss.

## First-time opens

The two cases have different prerequisites. A newly added score can lack a published image. An existing score may already have an authorized page-one JPEG when opened on another device. Both trials require a confirmed online owner, an active document and an exact match between the signed immutable source and the current owner, document, path and revision. No shared, provisional or offline preview is enabled. Tests include access loss, switching accounts, mismatched revisions, malformed data and cancellation. The full viewer remains responsible for access and rendering.

| Matched scenario and milestone                   | Runs each | Control ms | Candidate ms | Saved ms | Ratio |
| ------------------------------------------------ | --------: | ---------: | -----------: | -------: | ----: |
| New Add, concurrent draft, full paint            |         6 |    2,282.5 |        2,118 |    164.5 | 1.08× |
| First private image request, first image visible |        12 |      1,802 |      1,070.5 |    731.5 | 1.68× |
| First private image request, full paint          |        12 |      1,802 |      1,885.5 |    −83.5 | 0.96× |
| Repeated private image, first image visible      |         6 |    1,628.5 |          292 |  1,336.5 | 5.58× |
| Repeated private image, full paint               |         6 |    1,628.5 |        1,931 |   −302.5 | 0.84× |

**New Add.** PDF.js rendered a parallel draft with a 320 px long edge using the same authorized document and worker. It completed 2–12 ms before full paint, with no qualifying preview frame in six attempts. The transfer median also varied from 828.5 to 732 ms. The phone median improved 254 ms and the tablet median worsened 209 ms. There is no convincing evidence that the extra render helped. Skip it.

**Existing score, uncached viewer.** Both settings deliberately skipped local PDF and in-memory preview lookups without deleting any data. All 36 opens made real, successful PDF GETs. The candidate used the existing caller-authorized Storage read for the published thumbnail only after viewer confirmation. It accepts a nonempty JPEG up to 512 KiB at the current revision and releases temporary object URLs on cleanup. There were 12 successful first image GETs for 12 different document IDs. Six repeated requests emitted no additional image GET, consistent with a browser cache hit. Those samples are reported separately. This models opening a synced score on a new device. It cannot establish upstream cache state.

**First image versus full page.** A preview must load, be in the visible viewport and remain present through two animation callbacks. We count the earliest qualifying observation, falling back to full paint on a miss. These marks approximate visibility and cannot prove compositor output or readability. A preview is never counted as an editable page. Eleven of 12 first previews qualified. One Bessel image took 2,011 ms at the gateway and arrived 89 ms after full paint. It stays in the denominator. Median preview lead over full paint within the same action was 622.5 ms including this zero. In nine of 12 pairs the image beat the corresponding control. The median paired saving was 454.5 ms. Full paint was faster in only four pairs, with a median paired loss of 155 ms. The table shows differences between group medians, which can differ from the median of paired differences.

On the phone, median first image went from 1,579.5 to 1,070.5 ms, with full paint at 1,736.5 ms. On the tablet it went from 2,029.5 to 1,099 ms, with full paint at 1,893.5 ms. Pooled p75 for first image went from 2,044 to 1,282 ms and p75 for full paint went from 2,044 to 2,072 ms. The slowest tablet control took 9,270 ms, including 8,244 ms of browser transfer and 848 ms of rasterization. All final crop checks matched. There were no canvas detachments during preview measurements.

## Remaining bottlenecks and next decision

- Browser PDF transfer rose from 829.5 to 979 ms during the first private image trial. Rasterization moved from 652.5 to 664.5 ms. The thumbnail itself took a median 668 ms at the gateway. Extra requests can compete for bandwidth. Timing variability and the small sample prevent causal attribution. Each uncached preview adds a private read, egress and decode work. Verified byte reuse avoids the PDF transfer while preserving normal import admission, signing and persistence.
- A tenfold reduction of 1,802 ms would require full paint within 180.2 ms. Median control access confirmation took 172.5 ms, and either transfer or rasterization alone exceeded that target. These phases can overlap. Adding their medians would overstate the critical path. Prioritize reducing full PDF transfer and overlapping decoding. For a new Add, test only a precomputed, revision-bound first page returned after the same entitlement checks if one is available. Avoid adding another competing fetch or making original files public.
- Before considering a default, repeat reuse on physical high-density iOS and Android devices, larger files and real low-memory recovery. Test first-open cost separately from repeat benefit. Validate account switching, zoom, backgrounding, offline reopening, annotations and access revocation. Keep previews off until full-paint behavior improves in a larger paired trial.
- To stop an experiment, reload dev without the trial parameters. To remove the code, revert #948 and then #947 via reviewed dev PRs, preserving subsequent unrelated changes. Verify the new entry, normal import, offline open and Library return. There is no data rollback or production action.

## Evidence and cleanup

All Adds used three eligible public-domain scans. Moonlight Sonata (Ullstein) was 15 pages and 1,790,109 bytes, Für Elise (Bessel) was four pages and 1,091,745 bytes, and Clair de lune (Fromont) was ten pages and 1,980,810 bytes. The server reported cached originals and license results throughout. Four timed import handlers reported cold starts. A new document ID is a first open for that document, even when the upstream file is cached.

Milestones use browser-relative times, beginning at the Add click or viewer mount. The command duration is separate. Full readiness is the later of first-page paint and server confirmation. P75 uses nearest rank at ten observations and p95 requires twenty. No individual group supported p95. The replay matches UTC server events within action windows. It allows 20 ms of clock skew only for metadata GETs, checking unique assignment. Seventeen preview-phase metadata events preceded client timestamps by 1–11 ms. PDF and image requests use the strict window.

Only the new IDs listed in the [reuse ledger](raw/mobile/reuse-ledger.json) and [preview ledger](raw/mobile/preview-ledger.json) were removed via their Library cards. The checks covered ownership, creation time, public-domain source, digest, size, revision, page count and absence of annotations. Dev queries found zero matching document rows and zero objects in scores or thumbnails for the [first 33](raw/mobile/reuse-cleanup.json) and [last 12](raw/mobile/preview-cleanup.json). The two pre-existing Library links were present after a signed-in reload. The temporary viewport was reset.
