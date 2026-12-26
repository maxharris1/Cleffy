"""Validate the December 17 dev-only release and reproduce the matched comparisons."""

import json
from collections import defaultdict
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median

root = Path(__file__).resolve().parents[3] / "docs/performance"
raw = root / "raw"


def read(name):
    return json.loads((raw / f"{name}.json").read_text())


def stream(name):
    return [json.loads(s) for s in (raw / f"{name}.ndjson").read_text().splitlines()]


def fmt(n):
    return f"{n:,.1f}"


def stats(values):
    result = [fmt(median(values))]
    for threshold, fraction in [(10, 0.75), (20, 0.95)]:
        if len(values) >= threshold:
            result.append(fmt(sorted(values)[ceil(fraction * len(values)) - 1]))
    return " / ".join(result)


def row(label, x, y, lo=None):
    before, after = median(x), median(y)
    cells = [label, f"{len(x)} / {len(y)}"]
    if lo:
        cells += [f"{fmt(median(l))}–{fmt(median(h))}" for l, h in zip(lo, [x, y])]
        cells += [stats(x), stats(y)]
    else:
        cells += [stats(x), stats(y)]
    cells += [fmt(before - after), f"{before / after:.2f}×"]
    return "| " + " | ".join(cells) + " |"


base, release = [read("dev-" + x) for x in ("pre", "post")]
info = read("dev-verification")
grants = read("dev-grants")
assert len(grants) == 4 and all(
    g["service_role"] and not any(g[k] for k in ("anon", "authenticated", "stored_vector")) for g in grants
)
assert all(not g["definer"] for g in grants if g["proname"].endswith("_snapshot"))
assert all(x["candidate_tiebreak"] and x["final_tiebreak"] for x in info["catalog"])
assert len(base) == len(release) == 137
assert [x["tag"] for x in base] == [x["tag"] for x in release]
for r in base + release:
    assert not r.get("error") and "failure" not in r["bounds"] and "hidden" not in r["info"]
    if "covers" in r["bounds"]:
        assert r["bounds"]["actual"] == r["bounds"]["covers"] and r["info"] == [2, 2, "visible", 2]
results = [i for i, r in enumerate(base) if "done" in r["bounds"]]
assert len(results) == 36 and all(base[i]["info"] == release[i]["info"] for i in results)
picks = [2, 5, 8, 11]
popular = [i - 1 for i in picks]
mixed = list(range(13, 47, 2))
assert base[mixed[-1]]["tag"] == "fill zxqvklmnost"
assert [i for i in range(77, 107, 3) if release[i]["tag"] == "fill moonlight"] == list(range(77, 107, 3))


def bounds(dataset, indices, field):
    indices = (
        [i for i, r in enumerate(dataset) if r["tag"] == indices] if isinstance(indices, str) else indices
    )
    return [dataset[i]["bounds"][field] for i in indices]


def hosted(label, inds, key):
    b, a = [bounds(dataset, inds, key) for dataset in [base, release]]
    return row(label, [v[1] for v in b], [v[1] for v in a], [[v[0] for v in vs] for vs in [b, a]])


columns = "| Milestone | n before / after | Before | After | Saved | Ratio |\n|---|---:|---:|---:|---:|---:|"
table = [
    """# Cleffy on dev · 17 December 2026

[PR #858](https://github.com/maxharris1/Cleffy/pull/858) merged into dev as [8a9f476d](https://github.com/maxharris1/Cleffy/commit/8a9f476dba08f736bcb22e3f28b58ce97bfc66cd). Production was untouched. [Dashboard](dashboard.html) · [Earlier trials](results.md) · [Reproduce](../../scripts/qa/latency/README.md#dev-release-replay)

**The ranking cutoff is stable. All 36 matched searches and filters agreed on row count and ordered text.** Opening Find and selecting a score after reading were much faster. Live ranking still took about a second. An immediate click on an early match still had to wait for edition data. Library search improved substantially on the large local fixture. On dev's two-score account the cover and reload changes were small.

## Authenticated dev

Connected Chrome on macOS, 2056 × 1142, same Teacher session and original two scores. [Before](raw/dev-pre.json) ran 14:40–14:43 UTC on `index-OXwVPI_R.js`. [After](raw/dev-post.json) ran 14:46–14:48 on `index-CeYd1yxx.js`. Both used project `qdbnlrgylelelvwbkvnm`. All 137 actions per run completed with the tab visible. The baseline includes a longer manual pause on the first score. Other deliberate reading pauses were 500 ms after settlement. The idle tests waited 1,450 ms after covers loaded.

**Read these as observation bounds in milliseconds.** Hosted Chrome exposes the rendered DOM through the connector. Each lower estimate starts at the end of input and stops just before the last negative check. The upper estimate starts before input and ends after the first positive check. A zero lower bound means the first check already passed. Typing includes character entry in the upper estimate. The two upper timing columns show median / p75 / p95 of upper estimates. Savings and ratios compare these endpoints only. They include browser-control and sampling delay, so they cannot certify exact speedups. Nearest-rank p75 starts at ten samples and p95 at twenty. Rows with different queries describe this workload, not repeated samples from one query.

| Dev milestone | n before / after | Before median interval | After median interval | Before upper | After upper | Upper saved | Upper ratio |
|---|---:|---:|---:|---:|---:|---:|---:|"""
]
for args in [
    ("First Find", "find-first", "editable"),
    ("Find after idle", "find-idle", "editable"),
    ("Find by click", "find", "editable"),
    ("Find by keyboard", "find-key", "editable"),
    ("Intended Popular target", popular, "target"),
    ("Complete Popular ranking", popular, "done"),
    ("Complete mixed ranking", mixed, "done"),
    ("Sequential typing", [47, 49], "done"),
    ("Baroque and Violin filters", [52, 53], "done"),
    ("Clear by click", "clear", "popular"),
    ("Clear by keyboard", "clear-key", "popular"),
    ("Repeated Moonlight", range(77, 107, 3), "done"),
    ("Picker heading after reading", picks, "panel"),
    ("Edition options after reading", picks, "editions"),
    ("Enabled Add after reading", picks, "add"),
    ("Repeated immediate Add readiness", "work-key", "add"),
    ("Return by click, covers", "library", "actual"),
    ("Return by keyboard, covers", "library-key", "actual"),
    ("Return before reload, titles", "library-revisit", "titles"),
    ("Return before reload, covers", "library-revisit", "actual"),
    ("Reload, titles", "library-reload", "titles"),
    ("Reload, covers", "library-reload", "actual"),
]:
    table.append(hosted(*args))
early = read("dev-early")
table.append("""
### Do the early matches work?

[Four additional activations](raw/dev-early.json) occurred while the results panel still reported busy. Each opened the same work, publisher and edition count as the settled control. The picker heading, edition control and enabled Add were observed together after reading. The selection of Suite bergamasque is the parent-work path to Clair de lune. The click to open a work is separate from Add to Library.

| Work | Editions | Publisher displayed | Early selection to enabled Add | After reading to enabled Add |
|---|---:|---|---:|---:|""")
for i, ix in enumerate(picks):
    target, pick = early[i * 2 : i * 2 + 2]
    assert target["preview"]["busy"] == "true" and target["preview"]["enabled"]
    for k in ("edition", "publisher", "info"):
        assert base[ix][k] == release[ix][k] == pick[k]

    def interval(v):
        return "–".join(map(str, v["bounds"]["add"]))

    table.append(
        f"| {pick['info'][0]} | {pick['edition']} | {pick['publisher']} | {interval(pick)} | {interval(release[ix])} |"
    )
table.append(
    """
The 17 mixed fills include broad terms, catalog numbers, long-tail titles, partial text, a misspelling, accents and no results. The two typed trials are sequential key inputs, not a human typing distribution. One public Chopin snippet displays “at” in the export in place of an at-sign. The hash uses the original text. The mixed comparison checks full ordered button text with a rolling hash. Hashes include snippets, so the independent ID checks below are important.

### Dev network and handler times

The [before gateway](raw/dev-pre-edge.json) and [after gateway](raw/dev-post-edge.json) windows contain 24 search POSTs each. Work POSTs increased from 5 to 7. OPTIONS requests fell from 15 to 2 with the new preflight lifetime. Every response was HTTP 200. Gateway samples are window-level observations, including speculative reads. The route remained automatic in us-east-1. Browser, gateway and handler measurements overlap.

"""
    + columns
)
edge = [read(f"dev-{k}-edge") for k in ["pre", "post"]]
for fn in ["search", "work", "OPTIONS"]:
    groups = [
        [
            int(r["ms"])
            for r in g
            if (
                r["method"] == "OPTIONS"
                if fn == "OPTIONS"
                else r["method"] == "POST" and r["path"].endswith(fn)
            )
        ]
        for g in edge
    ]
    assert all(r["status"] == "200" and r["region"] == "us-east-1" for g in edge for r in g)
    table.append(row(fn + " gateway", *groups))
handlers = read("dev-handler")
live = [
    x
    for x in handlers
    if x["fn"] == "imslp-search" and x["time"][11:19] < "14:48:11" and "mw_search" in x["spans"]
]
assert len(live) == 24 and all(r["missingCategories"] == 5 and r["catalogCandidates"] == 0 for r in live)
table.append("""
The new search [handler records](raw/dev-handler.json) show 5 missing categories on every matched POST. All 24 took the live route. There were no comparable earlier search spans in the captured logs. The component spans overlap and cannot be added.

| Candidate duration | n | Median / p75 / p95 |
|---|---:|---:|""")
for k, label in [
    ("rl", "Rate limit"),
    ("catalog", "Catalog check"),
    ("mw_search", "Live search"),
    ("totalMs", "Handler"),
]:
    table.append(
        f"| {label} | {len(live)} | {stats([x[k] if k == 'totalMs' else x['spans'][k] for x in live])} |"
    )

table.append("""
## Ranking and Library on the local production-mode builds

The database previously truncated a tied group before applying a unique order. The [tie-break migration](../../supabase/migrations/20261228120100_imslp_stable_cutoff.sql) uses ascending page ID after all existing relevance keys, before the candidate limit and after alias union. This specifies a winner only among tied candidates and can change the earlier arbitrary membership. The [deployed grants](raw/dev-grants.json) allow service-role execution and exclude anonymous and authenticated clients. No stored-vector rewrite ran on dev.

[Original replay](raw/cutoff.ndjson) and [fixed replay](raw/stable-cutoff.ndjson) each contain 160 local requests across four planner configurations. All 80 fixed direct/snapshot pairs agreed. Five fresh local pages also matched the replay by ordered result text on all 25 searches. The integrated local ranking run used build 4. Later local experiments changed Library rendering only.

| Query | Distinct local first pages before → after | Fixed local rows | Dev live rows in five runs | Deployed database ID comparison |
|---|---:|---:|---:|---|""")
old = stream("cutoff")
stable = stream("stable-cutoff")
fixed = {x["query"]: x for x in stable if "query" in x}
pairs = defaultdict(list)
for x in stable:
    if "fixture" in x:
        pairs[(x["cfg"], x["trial"], x["fixture"])].append(x["method"])
assert len(pairs) == 80 and all(sorted(v) == ["original", "snapshot"] for v in pairs.values())
assert info["original"] == info["snapshotUsingReadyPianoCategory"]
combined = read("dev-id-check")
assert len(combined) == 10
for rec in info["original"]:
    assert {x["source"] for x in combined if rec.items() <= x.items()} == {"snapshot", "direct"}
assert all(x["unique_count"] == x["n"] == 200 for x in info["original"])
follow = read("dev-followup")
assert len(follow) == 68 and all(not r.get("error") for r in follow[:65])
local_rank = [x for x in stream("v4112") if x.get("event") == "search"][-25:]
assert len({r["start"] for r in local_rank}) == 5
for q, fixture in fixed.items():
    prior = {tuple(x["page"]) for x in old if x.get("query") == q}
    visible = [x for x in local_rank if x["q"] == q]
    remote = [x["info"] for x in follow[:65] if x["tag"] == "fill " + q]
    assert len(visible) == len(remote) == 5 and all(v == remote[0] for v in remote)
    assert all(x["count"] == len(fixture["page"]) and x["hash"] == fixture["textHash"] for x in visible)
    assert sum(x.get("query") == q for x in stable) == 1
    table.append(f"| {q} | {len(prior)} → 1 | {len(fixture['page'])} | {remote[0][0]} | 200 / 200 |")
table.append(
    """
[Dev checks](raw/dev-verification.json) compared ordered ID digests of the direct function and the new snapshot using the ready Piano category. The [combined read-only replay](raw/dev-id-check.json) also matched every digest. The full group lacks keyboard, harpsichord, their arrangement categories and clavichord. The UI therefore took the live route on these requests. The [25 search POSTs](raw/dev-rank-edge.json) are evidence of repeated live results, separate from the database comparison. Catalog counts were 244,670 locally and 244,202 on dev.

### 112 synthetic scores

The [final alternating run](raw/abba6b.ndjson) compared current dev source `988b7d90` with the candidate in connected Chrome at 1869 × 1089. The loopback account has repeated demo images and real catalog titles. The instrumented shell disables the local service worker. Both builds used the same local backend, indexed data and session. ABBA alternation reduced sensitivity to changing load. Each complete sequence reloaded, visited Find, returned, pasted Beethoven, cleared, sorted A–Z and restored Recent. Each of the 38 sequences returned the same 38 matches, 100 first-page links and ordered ID hashes at every control.

Local numbers are in-page milliseconds. Reload starts at the observer's boot mark. Return starts at navigation activation. A cover must have actual loaded pixels and be within the viewport at ≥90% opacity. All rows means links mounted. The 40 requested navigations yielded 39 recorded reloads and 38 completed control sequences. The last candidate reload reached 112 scores before controls and its 239.9 ms cover observation is included. There is no timing for the missing navigation. Raw records include intermediate results and outliers.

"""
    + columns
)


def split(name):
    data = stream(name)
    boots = {r["start"]: r["bundle"] for r in data if r.get("event") == "boot"}
    return [
        [r for r in data if r["start"] in boots and (boots[r["start"]] == "index-4vCwMrYx.js") == baseline]
        for baseline in (True, False)
    ]


def samples(group, event, metric):
    if event in ("libraryEdit", "librarySort", "scroll"):
        return [r["ms"] for r in group if r.get("event") == event and r["label"] == metric and "ms" in r]
    return [r[metric] for r in group if r.get("event") == event and metric in r]


separate = [stream(x) for x in ["devbase112", "v4112", "v5112"]]
ab = split("abba6b")
prior_ab = split("abba5")
for group in [*separate, *ab, *prior_ab]:
    for key, count, h in [
        ("Beethoven", 38, -1217516165),
        ("reset", 100, 1724618901),
        ("A–Z", 100, 196392185),
        ("Recent", 100, 1724618901),
    ]:
        actions = [r for r in group if r.get("label") == key]
        assert actions and all((r["count"], r["hash"]) == (count, h) for r in actions)
for label, event, k in [
    ("Reload five titles", "reload", "titles"),
    ("Reload five covers", "reload", "covers"),
    ("Reload 100 links", "reload", "allRows"),
    ("Find editable", "find", "editable"),
    ("Return five titles", "library", "titles"),
    ("Return five covers", "library", "covers"),
    ("Return 100 links", "library", "allRows"),
    ("Beethoven filter", "libraryEdit", "Beethoven"),
    ("Clear filter", "libraryEdit", "reset"),
    ("A–Z", "librarySort", "A–Z"),
    ("Recent", "librarySort", "Recent"),
]:
    table.append(row(label, *[samples(g, event, k) for g in ab]))
for label in ["End", "Home"]:
    table.append(row("Scroll " + label, *[samples(g, "scroll", label)[-10:] for g in [separate[0], ab[1]]]))
table.append("""
The final clear and reload-cover medians beat the matched control. Reloading five titles took 0.7 ms longer and scrolling to the end took 3.2 ms longer. Treat these small differences as inconclusive. A few first navigations still incurred roughly 300 ms. Scrolling is a separate ten-pair comparison after paging, measured until the destination card and its image were visible. A logged-out baseline reload timed out, as did the initial Home during baseline paging and one End on build 4. All raw measurements remain available. The login comparison was not repeated on the held session.

| Iteration | Reload covers | Return covers | Filter | Clear | A–Z | Recent |
|---|---:|---:|---:|---:|---:|---:|""")
for name, group in zip(
    [
        "[Baseline](raw/devbase112.ndjson)",
        "[4](raw/v4112.ndjson)",
        "[5](raw/v5112.ndjson)",
        "[Alternating baseline for 5](raw/abba5.ndjson)",
        "Alternating 5",
        "Alternating baseline for 6",
        "Release 6",
    ],
    [*separate, *prior_ab, *ab],
):
    table.append(
        "| "
        + name
        + " | "
        + " | ".join(
            fmt(median(samples(group, e, k)))
            for e, k in [
                ("reload", "covers"),
                ("library", "covers"),
                ("libraryEdit", "Beethoven"),
                ("libraryEdit", "reset"),
                ("librarySort", "A–Z"),
                ("librarySort", "Recent"),
            ]
        )
        + " |"
    )
table.append("""
Build 4 removed an extra clear timer and batched eight local thumbnail reads. Build 5 started those reads from the synchronous per-account list, before waiting on the full snapshot. A paired repeat confirmed a reset delay. Build 6 moved reads into the visibility callback, isolated cover state from menus and titles, and let a fast hit skip constructing the placeholder. A miss or read over 48 ms still displays the typeset cover. No speculative PDF fetch is needed.

## Three authenticated dev imports

The comparison is against the [earlier dev import run](raw/development-imports.json) at 13:12 UTC. The new [ledger](raw/dev-post-ledger.json) and [UI observations](raw/dev-followup.json) record the exact created IDs and file hashes. All three were server cache hits this time. Only Moonlight was a hit in both runs. Two earlier misses populated the shared cache. There is one observation per edition, so this cannot attribute the change to code alone.

Each timing pair is earlier → deployed, in ms. Saved here means the time from starting Add to the database creation timestamp of a subsequently verified row. This crosses clocks. HTTP 201 and later row reads verify persistence independently. Viewer and canvas use upper observation bounds. Page content is the first positive screenshot sample, which can be much later than paint. Back and reload require the new document's exact link.

| Edition | Pages | Bytes | Saved | Viewer | Sized canvas | Nonblank page by | Back to link | Reload to link |
|---|---:|---:|---:|---:|---:|---:|---:|---:|""")
docs = read("dev-post-ledger")
previous = read("development-ledger")
imports = follow[-3:]
earlier = read("development-imports")[:3]


def saved(i, d):
    return (
        datetime.fromisoformat(d["created_at"]) - datetime.fromisoformat(i["trial"]["at"])
    ).total_seconds() * 1000


def compare(x, y):
    return f"{x:,.0f} → {y:,.0f}"


for old_doc, doc, x, y in zip(previous, docs, earlier, imports, strict=True):
    assert x["id"] == old_doc["id"] and y["id"] == doc["id"] and x["id"] != y["id"]
    assert y["beforeReload"] == y["afterReload"] and y["originalsPresent"] and y["removedAt"]
    assert doc["original_owner"] and doc["source_license"] == "Public Domain" and doc["annotation_rows"] == 0
    assert all(old_doc[k] == doc[k] for k in ["size", "page_count", "source_filename", "sha256"])
    values = [compare(saved(x, old_doc), saved(y, doc))]
    values.extend(
        compare(x["trial"]["bounds"][k][1], y["trial"]["bounds"][k][1]) for k in ["viewer", "canvas"]
    )
    values.append(compare(x["visibleBy"], y["screens"][y["observedBlank"]]))
    values.extend(compare(x[k], y[k]) for k in ["returnBy", "reloadBy"])
    table.append(f"| {y['publisher']} | {doc['page_count']} | {doc['size']:,} | " + " | ".join(values) + " |")
assert info["cleanup"]["remaining"] == 0 and info["cleanup"]["sameOriginalLinks"]
assert sum(x["object"] == "documents" and x["status"] == "201" for x in info["storage"]) == 3
assert sum(x["method"] == "GET" and x["status"] == "200" for x in info["storage"]) == 3
table.append("""
The first Moonlight screenshot and first three Für Elise samples were blank. The eventual pages showed notation, a printed contents page and a title page respectively. There were long gaps between samples. The last viewer observation interval spanned over three seconds. Return and reload upper observations worsened on these three imports and the two smaller PDFs cannot establish a general paint improvement. See the [gateway](raw/dev-import-edge.json) for the matching requests.

| Edition | Handler | IP + auth + eligibility spans | Cache lookup | Document write | Storage GET origin |
|---|---:|---:|---:|---:|---:|""")
downloads = [r for r in handlers if r["fn"] == "imslp-download" and r.get("byteLength")]
for doc, h, imp, g in zip(
    docs, downloads, imports, [x for x in info["storage"] if x["method"] == "GET"], strict=True
):
    assert h["cacheHit"] and h["licenseHit"] and h["byteLength"] == doc["size"]
    spans = h["spans"]
    checks = sum(spans[k] for k in ["rl_ip", "auth", "elig_rl_del"])
    table.append(
        f"| {imp['publisher']} | {fmt(h['totalMs'])} | {fmt(checks)} | {fmt(spans['cache_read_claim'])} | {fmt(spans['db_doc_write'])} | {g['origin_ms']} |"
    )
table.append("""
**Cleanup verified.** Every new copy belonged to the signed-in dev owner, had a Public Domain source and zero annotations. All three were removed individually in Cleffy. A fresh database read at 14:53 UTC found zero of the recorded IDs. The two original Library links were identical after reload. No shared PDFs were removed. The isolated local stack was stopped with synthetic fixtures retained in its local backup.

## Release checks, costs and rollback

- Local Node 22.24 ran 6,584 passing tests and 406 skips. The production-mode build, type check, lint, 42 selected Deno tests and [23 SQL checks](raw/dev-sql-checks.txt) passed. The first integrated test attempts needed the boot tests' process inspection permission and a navigation mock update. One intermediate hook failed lint and was replaced before deployment.
- [PR checks](https://github.com/maxharris1/Cleffy/actions/runs/50078198822) passed before the squash merge. The Vercel and Supabase dev deployments succeeded. The normal integrations ran in parallel, with fallback to the earlier RPCs during rollout. Both RPC migrations were visible by 14:45:30 UTC. The search, work and download function versions changed from 155 / 159 / 165 to 156 / 160 / 166. The Supabase check targeted the dev project.
- Two ordinary reloads initially kept the previous service worker shell. Leaving the origin and reopening Library activated the new bundle. [The following sync merge](https://github.com/maxharris1/Cleffy/pull/857) cancelled [the duplicate push CI](https://github.com/maxharris1/Cleffy/actions/runs/50079348763). The [replacement CI](https://github.com/maxharris1/Cleffy/actions/runs/50079757691) passed. The newer deployment finished at 14:47:08 UTC, after candidate timing began. Chrome continued to report the measured entry bundle at the end, during imports and at cleanup. A bundle filename identifies the shell and is not independent proof of every chunk's commit.
- The extra warm lookups trade a bounded number of server cache reads for faster selection. Across five isolated reloads, 25 searches also issued 15 work POSTs. Reload resets in-memory budgets. The [four early clicks](raw/dev-early-edge.json) had four work POSTs and no completed search POSTs in that window. There were no 429 responses. Keep monitoring wasted reads, cold starts and eligibility failures. No infrastructure, regional settings, subscription, catalog data or service quotas were changed.
- Even eliminating the entire local input delay cannot bring a roughly one-second live search down to 100 ms. Re-evaluate the index path with complete categories before proposing any hosted catalog backfill. On import the gateway, eligibility checks, row write, storage and PDF decoding still matter. A credible end-to-end 10× claim needs matched cold misses, page-paint instrumentation, larger real libraries and mobile field trials. The dev session was already signed in. It does not measure fresh authentication.
- Roll back through a new dev PR reverting only the application and Edge changes in `8a9f476d`, preserving later commits and migration history. Restore the earlier function body from `20261207120000_imslp_perf_cache_and_search.sql` through a forward migration if necessary. Remove the three snapshot functions only after their callers have drained. Recheck grants, result sets, viewer, imports and offline clients. No production rollout is authorized.
""")
(root / "dev-release.md").write_text("\n".join(table) + "\n")


def range_text(dataset, indices, k):
    values = bounds(dataset, indices, k)
    return "–".join(fmt(median(part)) for part in zip(*values))


summary = []
for label, indices, k in [
    ("Find after idle", "find-idle", "editable"),
    ("Intended Popular target", popular, "target"),
    ("Complete mixed search", mixed, "done"),
    ("Edition ready after reading", picks, "add"),
    ("Clear by keyboard", "clear-key", "popular"),
    ("Both covers on reload", "library-reload", "actual"),
]:
    summary.append(
        f'<tr><th scope="row">{label}</th><td class="samples">{len(bounds(base, indices, k))}</td><td>{range_text(base, indices, k)}</td><td>{range_text(release, indices, k)}</td></tr>'
    )
dashboard = root / "dashboard.html"
start, end = "<!-- dev-release -->", "<!-- end-dev-release -->"
head, body = dashboard.read_text().split(start)
_, tail = body.split(end)
block = f"""
<section class="hosted" aria-labelledby="dev-heading">
<div class="controls"><h2 id="dev-heading">Dev release · PR #858</h2><a href="dev-release.md">Full comparison and rollback</a></div>
<p class="note">137 actions per build in the same signed-in Chrome session. Median observation intervals in milliseconds include input and polling uncertainty. Zero means the first check passed.</p>
<table><thead><tr><th>Milestone</th><th class="samples">Trials each</th><th>Before</th><th>Deployed</th></tr></thead>
<tbody>{"".join(summary)}</tbody></table>
<small>All 36 settled searches and filters matched. Five broad terms stayed stable on five fresh page loads. All three new imports were verified and removed.</small>
<details><summary>Large local Library · 112 synthetic scores</summary>
<p>Median in-page time for filtering went from {fmt(median(samples(ab[0], "libraryEdit", "Beethoven")))} to {fmt(median(samples(ab[1], "libraryEdit", "Beethoven")))} ms. Clearing went from 15.6 to 14.6 ms. Five covers returned in 14.6 ms, down from 33 ms. Reload titles took 0.7 ms longer.</p></details>
</section>
"""
dashboard.write_text(head + start + block + end + tail)
