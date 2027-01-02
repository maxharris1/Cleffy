"""Regenerate Markdown from the frozen Chrome and Supabase observations. Python 3.11+."""

import csv
import json
from collections import Counter, defaultdict
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median
from subprocess import run

root = Path(__file__).resolve().parents[3] / "docs/performance"
raw = root / "raw"


def read(name):
    return [json.loads(line) for line in (raw / (name + ".ndjson")).read_text().splitlines() if line]


def display(x):
    return f"{x:,.1f}"


def stats(values):
    x = sorted(values)
    if not x:
        return "—"
    result = [display(median(x))]
    for cutoff, pct in [(10, 0.75), (20, 0.95)]:
        if len(x) >= cutoff:
            result.append(display(x[ceil(len(x) * pct) - 1]))
    return " / ".join(result) + f" ({len(x)})"


lines = []


def put(*text):
    lines.extend(text)


def table(headers):
    put("| " + " | ".join(headers) + " |", "|" + "---|" * len(headers))


def row(*cells):
    put("| " + " | ".join(map(str, cells)) + " |")


versions = ["base", "v1", "v2", "v3"]
popular = ["moonlight", "fur elise", "clair de lune", "gymnopedies"]
groups = {v: defaultdict(list) for v in versions}
searches = {}
failures = {}
imports = []
focus = {}
local = read("local-edge")


def utc_ms(timestamp):
    # Supabase's ClickHouse UTC timestamps do not include a zone suffix.
    value = datetime.fromisoformat(timestamp)
    if value.tzinfo is None:
        value = datetime.fromisoformat(timestamp + "+00:00")
    return value.timestamp() * 1000


work_times = {utc_ms(r["time"]): r for r in local if r["fn"] == "imslp-work"}
seen_times = set()

for version in versions:
    g = groups[version]
    events = read(version)
    boots = defaultdict(list)
    for r in events:
        boots[r["start"]].append(r)
    failures[version] = Counter(
        (r["event"], r.get("label", ""), r.get("q", ""))
        for r in events
        if r.get("error") or r.get("reason") == "timeout"
    )
    focus[version] = Counter(r["focus"] for r in events if r.get("event") == "find" and "focus" in r)
    # The last sign-in in both complete captures starts the matched follow-up.
    # Ten reloads between the jump experiment and the paired navigation loop.
    if version in ("base", "v3"):
        last_login = max(r["start"] + r["at"] for r in events if r.get("event") == "login")
        after = [b for t, b in sorted(boots.items()) if t > last_login]
        jumps = [r for r in after[0] if r.get("event") == "scroll"][-20:]
        assert len(jumps) == 20 and all(r.get("count") == 100 for r in jumps)
        for r in jumps:
            g["Fixed · " + r["label"]].append(r["ms"])
        for block in after[1:11]:
            (r,) = [x for x in block if x.get("event") == "reload"]
            for k in ("titles", "covers", "allRows"):
                g["Fixed · reload " + k].append(r["at"] + r[k])
        rounds = [x for x in after[10] if x.get("event") == "library"]
        assert len(rounds) == 10
        for r in rounds:
            for k in ("titles", "covers", "allRows"):
                g["Fixed · return " + k].append(r[k])
        g["Fixed · jump long tasks"].append(sum(1 for r in after[0] if r.get("event") == "longtask"))
    for start, block in boots.items():
        block.sort(key=lambda r: r.get("at", -1))
        boot = next(r for r in block if r.get("event") == "boot")
        assert not boot["sw"] and boot["size"] == [1869, 1038]
        lookups = []
        for resource in [r for r in block if r.get("endpoint") == "imslp-work"]:
            end = start + resource["at"] + resource["ms"]
            closest = min(work_times, key=lambda t: abs(t - end))
            assert closest not in seen_times and abs(closest - end) < 20
            seen_times.add(closest)
            request = work_times[closest]
            lookups.append((resource["at"], request["workCacheHit"]))
            if request["workCacheHit"]:
                g["Warm work · resource"].append(resource["ms"])
                g["Warm work · handler"].append(request["totalMs"])
                g["Warm work · metadata and licenses"].append(
                    sum(request["spans"].get(k, 0) for k in ("work_cache", "lic_db"))
                )

        def rows(name, block=block):
            return [r for r in block if r.get("event") == name]

        def add(key, record, field, shift=0, g=g):
            if field in record and not record.get("error") and not record.get("hidden"):
                g[key].append(record[field] + shift)

        for i, r in enumerate(rows("find")):
            if i:
                add("Find again in same page", r, "editable")
            elif 1400 <= r["at"] <= 3500:
                add("First Find after idle", r, "editable")
            elif r["at"] < 1000:
                add("First Find within first second", r, "editable")
        for r in rows("library"):
            add("Return · five titles", r, "titles")
            add("Return · five covers", r, "covers")
            add("Return · 100 links mounted", r, "allRows")
            for key in ("cache", "network"):
                marks = [
                    x["at"] - r["at"]
                    for x in block
                    if x.get("mark") == f"library-{key}-paint"
                    and r["at"] <= x["at"] <= r["at"] + r.get("allRows", 0)
                ]
                if marks:
                    g["Return · " + key + " mark before 100 rows"].append(marks[0])
        for x in block:
            if x.get("endpoint") == "token":
                add("Login · token request", x, "ms")
            if x.get("mark") == "session-known" and rows("reload"):
                add("Reload · session known", x, "at")
        for name in ("login", "reload"):
            for r in rows(name):
                for k in ["title", "titles", "covers", "allRows"]:
                    add(name + " · " + k, r, k, r["at"] if name == "reload" else 0)
        for r in rows("clear"):
            add("Clear to Popular", r, "popular")
        # A single controls block per build, excluding the recorder calibration.
        if len(rows("librarySort")) >= 20:
            for name in ("libraryEdit", "librarySort", "facet"):
                for r in rows(name):
                    add(name + " · " + r["label"], r, "ms")
            for label in ("Home", "End"):
                for r in [x for x in rows("scroll") if x["label"] == label][-5:]:
                    add("Scroll · " + label, r, "ms")
        inputs, picks = rows("search"), rows("work")
        if len(inputs) > 50:
            # The first 14 inputs are four fresh fills, then ten repetitions.
            # Typed events follow. Preserve terminal inputs missing a frame.
            assert [r["q"] for r in inputs[:14]] == popular + ["moonlight"] * 10
            mixed = next(i for i, r in enumerate(inputs) if r["q"] == "Bach")
            matrix = inputs[mixed : mixed + 17]
            assert len(matrix) == 17 and matrix[-1]["q"] == "zxqvklmnost"
            searches[version] = inputs[:4] + matrix
            for r in matrix:
                add("Mixed fills · ranked or empty", r, "complete")
                (resource,) = [
                    x
                    for x in block
                    if x.get("endpoint") == "imslp-search" and r["at"] <= x["at"] <= r["at"] + r["complete"]
                ]
                lead = resource["at"] - r["at"]
                g["Mixed · input to request"].append(lead)
                g["Mixed · request"].append(resource["ms"])
                g["Mixed · response to frame"].append(r["complete"] - lead - resource["ms"])
            for r in inputs[4:14]:
                add("Repeat Moonlight · complete", r, "complete")
            for r in picks[4:14]:
                add("Repeat Moonlight · enabled", r, "enabled")
            for r in inputs[14:mixed]:
                if r["q"] in popular:
                    add("Typed · last edit to ranked", r, "complete")
            pairs = list(zip(inputs[:4], picks[:4]))
        elif [r["q"] for r in inputs] == popular and len(picks) == 4:
            pairs = list(zip(inputs, picks))
        elif version == "v1" and len(inputs) == 10:
            pairs = list(zip(inputs[:4], picks[:4]))
        else:
            pairs = []
        for query, pick in pairs:
            add("Popular · usable target", query, "target")
            if query["q"] != "clair de lune":
                add("Popular · excluding Suite", query, "target")
            add("Popular · ranked page", query, "complete")
            if "complete" in query:
                wait = pick["at"] - query["at"] - query["complete"]
                label = "Read 500 ms" if wait >= 450 else "Immediate"
                add(label + " · panel", pick, "panel")
                add(label + " · enabled", pick, "enabled")
                matched = [hit for at, hit in lookups if query["at"] <= at <= pick["at"] + pick["enabled"]]
                if matched == [True]:
                    add(label + " · metadata hit", pick, "enabled")
        for r in rows("add"):
            m = {x["mark"]: x["at"] for x in block if "mark" in x and x["at"] >= r["at"]}
            a = m["imslp-add-click"]
            # The driver waits for the new document's own href before reload.
            # This gives an upper bound that includes deliberate viewer dwell.
            next_boot = min(t for t in boots if t > start)
            imports.append((start + a, version, m, next_boot - start - a))
            assert len(rows("add")) == 1

ledger = list(csv.DictReader((raw / "local-ledger.csv").open()))
downloads = [r for r in local if r["fn"] == "imslp-download"]
assert len(imports) == len(ledger) == len(downloads) == len({r["id"] for r in ledger})
cleanup = json.loads((raw / "cleanup.json").read_text())
assert cleanup["ledgerIdsChecked"] == len(ledger) and cleanup["remaining"] == 0
import_table = []
for (time, ver, m, library_bound), doc, edge in zip(sorted(imports), ledger, downloads, strict=True):
    a = m["imslp-add-click"]
    saved = m["imslp-fetch-doc-done"]
    created = datetime.fromisoformat(doc["created_at"]).timestamp() * 1000
    assert time - 100 <= created <= time + saved - a + 150 and int(doc["size"]) == edge["byteLength"]
    assert doc["source_license"] == "Public Domain" and edge["status"] == 200
    resources = [
        x
        for x in read(ver)
        if x.get("endpoint") == "scores"
        and x.get("status") == 200
        and time <= x["start"] + x["at"] < time + m["pdf-page1-painted"] - a
    ]
    assert len(resources) == 1
    assert abs(utc_ms(edge["time"]) - time - (m["imslp-edge-done"] - a)) < 200
    steps = {
        "Add to request": m["imslp-edge-start"] - a,
        "Edge request": m["imslp-edge-done"] - m["imslp-edge-start"],
        "Edge handler": edge["totalMs"],
        "Authentication": edge["spans"]["auth"],
        "Cache read and claim": edge["spans"]["cache_read_claim"],
        "Database write span": edge["spans"]["db_doc_write"],
        "Add to confirmed row": saved - a,
        "Navigate to viewer": m["viewer-mount"] - m["imslp-navigate"],
        "Add to PDF open start": m["pdf-doc-open"] - a,
        "Storage stream · HTTP 200": resources[0]["ms"],
        "PDF open to sizes": m["pdf-sizes-ready"] - m["pdf-doc-open"],
        "Sizes to page one": m["pdf-page1-painted"] - m["pdf-sizes-ready"],
        "Add to page one": m["pdf-page1-painted"] - a,
    }
    for k, v in steps.items():
        groups[ver][("Hit · " if edge["cacheHit"] else "Miss · ") + k].append(v)
    import_table.append(
        [
            ver,
            doc["id"][:8],
            doc["page_count"],
            doc["size"],
            "hit" if edge["cacheHit"] else "miss",
            *[
                display(steps[x])
                for x in (
                    "Add to confirmed row",
                    "Navigate to viewer",
                    "Sizes to page one",
                    "Add to page one",
                )
            ],
            display(library_bound),
        ]
    )

put(
    "# Measured performance",
    "",
    "Generated by [report.py](../../scripts/qa/latency/report.py). Times are milliseconds. "
    "Cells show median, then nearest-rank p75 for at least 10 samples and p95 for at least 20. Parentheses give the count. "
    "Savings compare medians. Negative values mean a slowdown. A dash means no observation.",
    "",
    "## Local Chrome, production builds",
    "",
    "[Method, interpretation and restrictions](README.md) · [Raw captures](raw)",
    "",
)


def comparison(keys):
    table(["Milestone", "Baseline", "Candidate 1", "Candidate 2", "Candidate 3", "Saved", "Speedup"])
    for k in keys:
        a, b = groups["base"][k], groups["v3"][k]
        row(
            k,
            *[stats(groups[v][k]) for v in versions],
            display(median(a) - median(b)) if a and b else "—",
            f"{median(a) / median(b):.2f}×" if a and b and median(b) > 0 else "—",
        )
    put("")


comparison(
    [
        "First Find after idle",
        "First Find within first second",
        "Find again in same page",
        "Popular · usable target",
        "Popular · excluding Suite",
        "Popular · ranked page",
        "Mixed fills · ranked or empty",
        "Mixed · input to request",
        "Mixed · request",
        "Mixed · response to frame",
        "Repeat Moonlight · complete",
        "Typed · last edit to ranked",
        "Clear to Popular",
        "facet · Baroque on",
        "facet · Violin on",
        "Immediate · panel",
        "Immediate · enabled",
        "Immediate · metadata hit",
        "Read 500 ms · panel",
        "Read 500 ms · enabled",
        "Read 500 ms · metadata hit",
        "Repeat Moonlight · enabled",
    ]
)
put(
    "The four targets include Suite bergamasque for Clair de lune. The second target row excludes that parent work. Metadata hit rows require a single server-confirmed warm lookup starting between input and enabled Add. Chrome Resource Timing matches unique server records within 20 ms by completion time. The next table covers all matched warm requests. Metadata and license time sums the separate database calls or the combined lookup.",
    "",
)
comparison(["Warm work · resource", "Warm work · handler", "Warm work · metadata and licenses"])
put(
    "### Library",
    "",
    "Title means one title, titles means the first five. Covers require five loaded images. "
    "AllRows is the first 100 links mounted. Login starts at form submit. Reload starts at navigation. "
    "Return marks are internal notifications recorded during mounting. Later marks are excluded, so these rows only describe early notifications.",
    "",
)
comparison(
    ["Login · token request", "Reload · session known"]
    + [name + " · " + k for name in ("login", "reload") for k in ("title", "titles", "covers", "allRows")]
    + [
        "Return · cache mark before 100 rows",
        "Return · network mark before 100 rows",
        "Return · five titles",
        "Return · five covers",
        "Return · 100 links mounted",
        "libraryEdit · Beethoven",
        "libraryEdit · reset",
        "librarySort · A–Z",
        "librarySort · Recent",
        "Scroll · End",
        "Scroll · Home",
    ]
)
put(
    "### Matched Library follow-up",
    "",
    "After cleanup both builds used the same 100 fixtures. Each had ten jump pairs on the settled list, ten reloads, then ten within-page returns. The jump session including warm-up had "
    + str(groups["base"]["Fixed · jump long tasks"][0])
    + " long tasks before and "
    + str(groups["v3"]["Fixed · jump long tasks"][0])
    + " after. Session lengths differ.",
    "",
)
comparison(
    [
        "Fixed · " + key
        for key in (
            "End",
            "Home",
            "reload titles",
            "reload covers",
            "reload allRows",
            "return titles",
            "return covers",
            "return allRows",
        )
    ]
)
put(
    "### Import",
    "",
    "Hit and miss refer to the shared PDF cache reported by the handler. All document IDs were verified in PostgreSQL.",
    "",
)
comparison([prefix + " · " + k for prefix in ("Hit", "Miss") for k in steps])
put(
    "The last column bounds Add to the exact new Library link using the start of the verification reload. It includes viewer dwell and automation. Use it only as a persistence check.",
    "",
)
table(
    [
        "Build",
        "ID prefix",
        "Pages",
        "Bytes",
        "PDF",
        "Confirmed",
        "Route",
        "Sizes to paint",
        "Add to paint",
        "In Library by",
    ]
)
for record in import_table:
    row(*record)

put(
    "",
    "## Production, authenticated Chrome",
    "",
    "Intervals give lower and upper bounds on each quantile. "
    "Click automation can dominate the upper bound. The separately measured gateway times below exclude UI work.",
    "",
)
prod = json.loads((raw / "production.json").read_text())
gateway = json.loads((raw / "production-edge.json").read_text())
mixed = prod[16:49:2]
assert [r["tag"][5:] for r in mixed] == [x["q"] for x in searches["base"][4:]]
table(["Observed UI", "Lower", "Upper"])
for label, actions, field in [
    ("Mixed fills", mixed, "done"),
    ("Typed popular titles", [x for x in prod if x["tag"].startswith("type ")], "done"),
    ("Bach · violin and Baroque", [x for x in prod if x["tag"] == "filter Bach"], "done"),
    ("Initial Moonlight selection", [prod[0]], "add"),
    ("Initial Für Elise selection", [prod[2]], "add"),
    ("Initial Gymnopédies selection", [prod[14]], "add"),
    (
        "Repeated Moonlight after first fill",
        [x for x in prod[75:] if x["tag"] == "fill moonlight"][1:],
        "done",
    ),
    ("Repeated edition", [x for x in prod if x["tag"] == "work-key"], "add"),
    ("Keyboard clear", [x for x in prod if x["tag"] == "clear-key"], "popular"),
    ("Find", [x for x in prod if x["tag"].startswith("find")], "editable"),
    ("Return · titles", [x for x in prod if x["tag"].startswith("library")], "titles"),
    ("Return · covers", [x for x in prod if x["tag"].startswith("library")], "covers"),
    ("Find · keyboard only", [x for x in prod if x["tag"] == "find-key"], "editable"),
    ("Return · covers, keyboard only", [x for x in prod if x["tag"] == "library-key"], "covers"),
]:
    ranges = [r["bounds"][field] for r in actions if field in r["bounds"] and not r.get("error")]
    row(label, *[stats([p[i] for p in ranges]) for i in (0, 1)])
put("")
table(["Gateway", "Duration"])
for name in ("search", "work"):
    for method in ("OPTIONS", "POST"):
        row(
            name + " " + method,
            stats(
                [
                    float(r["ms"])
                    for r in gateway["gateway"]
                    if r["path"].endswith(name) and r["method"] == method
                ]
            ),
        )
dev = json.loads((raw / "development.json").read_text())
dev_edge = json.loads((raw / "development-edge.json").read_text())
dev_docs = json.loads((raw / "development-ledger.json").read_text())
*dev_trials, restored = json.loads((raw / "development-imports.json").read_text())
verified = json.loads((raw / "development-verification.json").read_text())
environment = json.loads((raw / "environments.json").read_text())
assert environment["production"]["createdIds"] == []
assert environment["development"]["createdIds"] == [doc["id"] for doc in dev_docs]
assert environment["development"]["cleanup"] == verified["cleanup"]
assert restored["sameOriginals"] and restored["originalCount"] == restored["finalCount"] == 2
assert not restored["testIdsLeft"] and verified["cleanup"]["remaining"] == 0
followup = json.loads((raw / "production-followup.json").read_text())
followup_edge = json.loads((raw / "production-followup-edge.json").read_text())
for capture in (dev, followup):
    assert len(capture) == 137
    assert all("visible" in r["info"] or r["tag"].startswith("clear") for r in capture)
    assert all(not r.get("error") and not r["bounds"].get("failure") for r in capture)
    assert all(r["info"] == [2, 2, "visible"] for r in capture if r["tag"].startswith("library"))
    assert [r["tag"] for r in capture[13:47:2]] == [r["tag"] for r in mixed]
    assert [r["tag"] for r in capture[1:13:3]] == ["fill " + q for q in popular]
    assert [int(r["edition"]) for r in capture[2:13:3]] == [123, 44, 145, 63]
    assert len([r for r in capture if r["tag"] == "work-key"]) == 10
    assert len([r for r in capture if r["tag"] == "fill moonlight"]) == 11


def observed(actions, field):
    return [stats([r["bounds"][field][i] for r in actions]) for i in (0, 1)]


def interval(record, field="done"):
    return "–".join(map(str, record["bounds"][field]))


def ui_range(actions, signal):
    return "–".join(f"{median(r['bounds'][signal][i] for r in actions):,g}" for i in (0, 1))


dev_mixed = dev[13:47:2]
prod_mixed = followup[13:47:2]


def hosted_groups(capture):
    def tagged(tag):
        return [r for r in capture if r["tag"] == tag]

    repeated = tagged("fill moonlight")[1:]
    picks = capture[2:13:3]
    return [
        ("First observed Find", tagged("find-first"), "editable"),
        ("First Find after 1.45 s idle", tagged("find-idle"), "editable"),
        ("First Find immediately after reload", tagged("find-reload"), "editable"),
        ("Find again", tagged("find") + tagged("find-key"), "editable"),
        ("Find again · keyboard", tagged("find-key"), "editable"),
        ("Mixed fills", capture[13:47:2], "done"),
        ("Popular fills", capture[1:13:3], "done"),
        ("Typed popular titles", [r for r in capture if r["tag"].startswith("type ")], "done"),
        ("Baroque · Bach", tagged("filter Baroque"), "done"),
        ("Violin and Baroque · Bach", tagged("filter Violin"), "done"),
        ("First edition · panel", picks, "panel"),
        ("First edition · enabled", picks, "add"),
        ("After reload · Moonlight", repeated[:1], "done"),
        ("Repeated Moonlight", repeated[1:], "done"),
        ("After reload · edition enabled", tagged("work-key")[:1], "add"),
        ("Repeated edition enabled", tagged("work-key")[1:], "add"),
        ("Keyboard clear", tagged("clear-key"), "popular"),
        ("Return · titles", tagged("library") + tagged("library-key"), "titles"),
        ("Return · covers", tagged("library") + tagged("library-key"), "covers"),
        ("Return · covers, keyboard only", tagged("library-key"), "covers"),
        ("Reload · titles", tagged("library-reload"), "titles"),
        ("Reload · covers", tagged("library-reload"), "covers"),
    ]


put(
    "",
    "## Matched production and remote development, authenticated Chrome",
    "",
    "Each run includes 137 actions from the same 2056 × 1142 viewport. The dev run started at 13:06 UTC and the production repeat at 13:21. "
    "After four Popular picks and the mixed queries came typing, facets, ten round trips, a reload and ten Moonlight queries. "
    "The first four edition lookups were metadata hits on production and misses on dev. Both first post-reload edition lookups were server hits. "
    "Both runs saw 22 editable Find fields without focus.",
    "",
)
assert all(
    sum(r["tag"].startswith("find") and not r["info"][0] for r in capture) == 22
    for capture in (dev, followup)
)
table(["Observed UI", "Production lower", "Production upper", "Dev lower", "Dev upper"])
hosted_rows = []
for (label, p_actions, field), (other, d_actions, d_field) in zip(
    hosted_groups(followup), hosted_groups(dev), strict=True
):
    assert label == other and field == d_field and len(p_actions) == len(d_actions)
    row(label, *observed(p_actions, field), *observed(d_actions, field))
    if label in (
        "First Find after 1.45 s idle",
        "Mixed fills",
        "First edition · enabled",
        "Repeated Moonlight",
        "Return · covers",
    ):
        hosted_rows.append([label, len(p_actions), ui_range(p_actions, field), ui_range(d_actions, field)])

put(
    "",
    "### Hosted gateway comparison",
    "",
    "The two production runs used the same build. The dev environment differs in build, cache state and catalog. "
    "The last two rows cover only the three development imports in the later 13:12 UTC window.",
    "",
)
table(["Gateway", "Production 04:02", "Production 13:21", "Dev 13:06"])


def durations(dataset, name, method):
    records = dataset.get("importGateway", []) if name == "download" else dataset["gateway"]
    return [int(r["ms"]) for r in records if r["path"].endswith(name) and r["method"] == method]


for name in ("search", "work", "download"):
    for method in ("OPTIONS", "POST"):
        row(
            name + " " + method,
            *[stats(durations(d, name, method)) for d in (gateway, followup_edge, dev_edge)],
        )

put(
    "",
    "### Matched edition picks",
    "",
    "Read time is the gap from the successful results probe to starting the activation. The first dev work was inspected manually. "
    "The last three dev rows belong to the separate import session. Cache indicates the metadata handler result.",
    "",
)
table(["Build", "Query", "Full results", "Read time", "Enabled Add", "Choices", "Handler", "Cache"])
for build, capture, edge in [("Production", followup, followup_edge), ("Dev", dev, dev_edge)]:
    work_logs = [s for s in edge["work"] + edge.get("importHandlers", []) if s.get("pdfTitles")]
    assert [s["workCacheHit"] for s in work_logs[:4]] == [build == "Production"] * 4
    assert work_logs[4]["workCacheHit"]
    query_pairs = list(zip(capture[1:13:3], capture[2:13:3], strict=True)) + [(capture[77], capture[78])]
    assert capture[77]["tag"] == "fill moonlight" and capture[78]["tag"] == "work-key"
    if build == "Dev":
        query_pairs += [(t["search"], t["selection"]) for t in dev_trials]
    for (query, pick), server in zip(query_pairs, work_logs, strict=True):
        wait = utc_ms(pick["at"]) - utc_ms(query["at"]) - query["bounds"]["done"][1]
        assert (
            utc_ms(pick["at"])
            <= utc_ms(server["time"])
            <= utc_ms(pick["at"]) + pick["bounds"]["add"][1] + 100
        )
        row(
            build,
            query["tag"][5:],
            interval(query),
            round(wait),
            interval(pick, "add"),
            pick.get("edition", "—"),
            display(server["totalMs"]),
            "hit" if server["workCacheHit"] else "miss",
        )

put(
    "",
    "### Development imports",
    "",
    "All three rows matched the local PDF hashes and persisted across reload. HTTP 201 and the exact database IDs confirm creation. "
    "The Edge POST and write columns measure server durations. Viewer and canvas columns are browser bounds from Add. "
    "The viewer link provides an upper bound for the UI acknowledging a saved document. "
    "The browser and database clocks were not synchronized for precise commit timing. These are individual trials.",
    "",
)
table(
    [
        "Test ID",
        "File",
        "Shared PDF",
        "Edge POST",
        "DB write",
        "Viewer",
        "Canvas",
    ]
)
handlers = [h for h in dev_edge["importHandlers"] if h.get("byteLength")]
posts = [g for g in dev_edge["importGateway"] if g["method"] == "POST" and g["path"].endswith("download")]
assert len({doc["id"] for doc in dev_docs}) == 3
writes = [x for x in verified["storage"] if x["object"] == "documents"]
for t, doc, handler, post, write in zip(dev_trials, dev_docs, handlers, posts, writes, strict=True):
    trial = t["trial"]
    assert t["id"] == doc["id"] and t["beforeReload"] == t["afterReload"] and t["originalsPresent"]
    assert doc["original_owner"] and doc["annotation_rows"] == 0 and doc["source_license"] == "Public Domain"
    assert write["method"] == "POST" and write["status"] == "201"
    assert abs(utc_ms(doc["created_at"]) - utc_ms(write["timestamp"])) < 200
    assert abs(utc_ms(post["timestamp"]) - utc_ms(handler["time"])) < 200
    assert (
        utc_ms(trial["at"]) < utc_ms(doc["created_at"]) < utc_ms(post["timestamp"]) < utc_ms(t["removedAt"])
    )
    assert utc_ms(t["removedAt"]) < utc_ms(restored["at"]) < utc_ms(verified["cleanup"]["verified_at"])
    assert doc["size"] == handler["byteLength"] and handler["status"] == 200 and post["status"] == "200"
    assert any(
        r["sha256"] == doc["sha256"]
        and int(r["page_count"]) == doc["page_count"]
        and int(r["size"]) == doc["size"]
        for r in ledger
    )
    row(
        doc["id"][:8],
        t["publisher"],
        "hit" if handler["cacheHit"] else "miss",
        post["ms"],
        handler["spans"]["db_doc_write"],
        interval(trial, "viewer"),
        interval(trial, "canvas"),
    )
put(
    "",
    "Screenshot times bound when page content was visible. A canvas can still be blank. "
    "Add to link includes viewing and manual checks. Return starts at Back to library. "
    "Reload starts with the Library open. All three checks require the new document's exact link.",
    "",
)
table(["ID prefix", "Page one", "Visible by", "Add to link by", "Return by", "Reload by"])
for t in dev_trials:
    row(t["id"][:8], t["pageOne"], t["visibleBy"], t["inLibraryBy"], t["returnBy"], t["reloadBy"])
put(
    "",
    "Origin GET is the storage gateway's origin time for the exact PDF hash. All three GETs returned HTTP 200. "
    "The total browser transfer duration is unknown. Some phases may overlap.",
    "",
)
table(
    [
        "ID prefix",
        "IP rate check",
        "Auth",
        "Eligibility, rate and deletion checks",
        "Cache read / claim",
        "License",
        "Precheck, pacing and quota",
        "Upstream CDN",
        "Hash, upload, publish",
        "Origin GET",
    ]
)
for i, (doc, handler) in enumerate(zip(dev_docs, handlers, strict=True), 1):
    (get,) = [v for v in verified["storage"] if v["object"] == f"pdf{i}" and v["method"] == "GET"]
    assert get["status"] == "200"
    row(
        doc["id"][:8],
        *[
            handler["spans"].get(k, "—")
            for k in [
                "rl_ip",
                "auth",
                "elig_rl_del",
                "cache_read_claim",
                "lic_cache",
                "precheck_pace_quota",
                "imslp_cdn",
                "hash_upload_pub",
            ]
        ],
        get["origin_ms"],
    )
put(
    "",
    "### Same queries across deployed builds",
    "",
    "In the matched runs the result count differs on "
    + str(sum(p["info"][0] != d["info"][0] for p, d in zip(prod_mixed, dev_mixed, strict=True)))
    + " of 17 mixed fills. The hash also reflects text snippets. Backend coverage differs. "
    "These historical runs preceded the [dev release](dev-release.md).",
    "",
)
table(
    [
        "Query",
        "Prod 04:02 rows",
        "Prod 13:21 rows",
        "Dev rows",
        "Stable prod text",
        "Prod repeat = dev text",
        "Prod repeat UI",
        "Dev UI",
    ]
)
for earlier, p, d in zip(mixed, prod_mixed, dev_mixed, strict=True):
    row(
        d["tag"][5:],
        earlier["info"][0],
        p["info"][0],
        d["info"][0],
        "yes" if earlier["info"][2] == p["info"][2] else "no",
        "yes" if p["info"][2] == d["info"][2] else "no",
        interval(p),
        interval(d),
    )
put(
    "",
    "## Query reconciliation",
    "",
    "The first four rows cover openable Popular targets. Others are single fills. "
    "Equality uses the row count and a rolling hash of ordered, displayed button text. The production column uses the original 04:02 window.",
    "",
)
table(["Query", "Production", "Base rows", "V3 rows", "Same order", "Base full", "V3 full", "V3 target"])
for i, (a, b) in enumerate(zip(searches["base"], searches["v3"], strict=True)):
    assert a["q"] == b["q"]
    row(
        a["q"],
        "–".join(map(str, mixed[i - 4]["bounds"]["done"])) if i >= 4 else "—",
        a.get("count"),
        b.get("count"),
        "yes" if (a.get("count"), a.get("hash")) == (b.get("count"), b.get("hash")) else "**no**",
        a.get("complete"),
        b.get("complete"),
        b.get("target", "—"),
    )
put(
    "",
    "## Local SQL experiment",
    "",
    "Ten samples per cell. Fingerprints cover 200 ordered candidate IDs at most. "
    "The snapshot includes JSON conversion. The two rightmost variants use the same explicit tie-breaker.",
    "",
)
meta, *catalog = read("catalog")
table(
    [
        "Tokens",
        "Original",
        "Snapshot",
        "Tie only",
        "Tie + stored",
        "Stored vs tie",
        "Distinct original orders",
    ]
)
for q in dict.fromkeys(r["query"] for r in catalog):

    def trials(v, q=q):
        return [r for r in catalog if r["variant"] == v and r["query"] == q]

    def ids(v):
        return {x["fingerprint"] for x in trials(v)}

    row(
        q,
        *[stats([r["ms"] for r in trials(v)]) for v in ["original", "snapshot", "tie", "stored"]],
        "same" if ids("stored") == ids("tie") else "different",
        len(ids("original")),
    )
put(
    "",
    f"Rewrite took {meta['rewriteMs']} ms. Total relation size went from {meta['oldBytes']:,} to {meta['newBytes']:,} bytes inside the transaction. The test rolled back.",
    "",
    "### Cutoff and ranking replay",
    "",
    "One read-only transaction, 200 candidates per call. Each cell in the four plan columns counts matching "
    "ordered IDs in four pairs of original and batched lookups. Both custom and generic plans allowed up to two "
    "parallel workers. Serial used a custom plan with none. Page counts come from the application ranker with the "
    "Piano filter. They are independent of browser timings.",
    "",
)
cutoff = read("cutoff")
fixtures = {r["id"]: r for r in cutoff if "ids" in r}
tie_keys = {r["query"]: r for r in read("cutoff-ties")}
pairs = defaultdict(dict)
for r in cutoff:
    if "fixture" in r:
        f = fixtures[r["fixture"]]
        assert len(set(f["ids"])) == 200 and set(f["page"]) <= set(f["ids"])
        pairs[f["query"], r["cfg"], r["trial"]][r["method"]] = f["id"]
assert len(pairs) == 80 and all(set(p) == {"original", "snapshot"} for p in pairs.values())
table(
    [
        "Query",
        "Default",
        "Custom",
        "Generic",
        "Serial",
        "Distinct pages",
        "Page size",
        "IDs on every page",
        "Variable candidate IDs",
    ]
)
for q in dict.fromkeys(f["query"] for f in fixtures.values()):
    concordance = [
        sum(len(set(pairs[q, plan, i].values())) == 1 for i in range(1, 5))
        for plan in ("default", "custom", "generic", "serial")
    ]
    variants = [f for f in fixtures.values() if f["query"] == q]
    groups_of_ids = [set(f["ids"]) for f in variants]
    variable = set.union(*groups_of_ids) - set.intersection(*groups_of_ids)
    if variable:
        key = tie_keys[q]
        assert (key["length"], key["rank"]) == (29, 0.1) and variable <= set(key["ids"])
    pages = {tuple(f["page"]) for f in variants}
    sizes = sorted({len(p) for p in pages})
    row(
        q,
        *concordance,
        len(pages),
        str(sizes[0]) if len(sizes) == 1 else f"{sizes[0]}–{sizes[-1]}",
        len(set.intersection(*map(set, pages))),
        len(variable),
    )
put(
    "",
    "Every candidate that entered or left a set was tied at rank 0.1 and title length 29. The first sort keys "
    "do not determine which of those works reach the ranker. Position also contributes to the final score. "
    "This reproduces count variation on unchanged data. It does not recover missing IDs from earlier Chrome observations.",
    "",
    "## Observation quality",
    "",
)
for version in versions:
    put(
        f"- {version} had focus in {focus[version][True]}/{sum(focus[version].values())} editable samples. "
        + (
            "Recorded timeouts included "
            + ", ".join(f"{n} × {' '.join(key).strip()}" for key, n in failures[version].items())
            + "."
            if failures[version]
            else "No timeouts recorded."
        )
    )
put(
    "",
    "The original production automation flagged four stale actions. Two typed final inputs lacked a completed observer frame in both v2 and v3. "
    "Raw events also retain interrupted prefixes. The main comparison includes timings for completed milestones. The raw files include failures. See [the journal](README.md) for the recovery steps and sampling rules.",
    "",
)
(root / "results.md").write_text("\n".join(lines))
# Match the repository's Markdown table style when npm ci has been run.
formatter = root.parents[1] / "node_modules/.bin/prettier"
if formatter.is_file():
    run([str(formatter), "--write", str(root / "results.md")], check=True)


# Embed aggregate numbers in the checked-in page so the dashboard works offline.
def series(values):
    ordered = sorted(values)
    n = len(ordered)
    return [
        n,
        median(ordered) if n else None,
        ordered[ceil(n * 0.75) - 1] if n >= 10 else None,
        ordered[ceil(n * 0.95) - 1] if n >= 20 else None,
    ]


chart = [
    ("Find after idle", "First Find after idle"),
    ("Find again", "Find again in same page"),
    ("Popular work visible", "Popular · usable target"),
    ("Popular results complete", "Popular · ranked page"),
    ("17 mixed queries", "Mixed fills · ranked or empty"),
    ("Repeat Moonlight", "Repeat Moonlight · complete"),
    ("Clear search", "Clear to Popular"),
    ("Add enabled, immediate pick", "Immediate · enabled"),
    ("Add enabled, 0.5 s reading", "Read 500 ms · enabled"),
    ("Return to five covers", "Return · five covers"),
    ("Library title search", "libraryEdit · Beethoven"),
    ("Clear Library search", "libraryEdit · reset"),
    ("Reload five covers, 100 scores", "Fixed · reload covers"),
    ("Scroll to end, 100 scores", "Fixed · End"),
    ("Cached import, confirmed save", "Hit · Add to confirmed row"),
    ("Viewer navigation to mount", "Hit · Navigate to viewer"),
    ("Cached import, page one", "Hit · Add to page one"),
]
bounds = [median(r["bounds"]["done"][k] for r in mixed) for k in (0, 1)]
hosted = f"At 04:02 UTC, the same production build returned the 17 mixed queries in a median {bounds[0]:.0f}–{bounds[1]:.0f} ms. The later run was slower. Both windows preceded the dev release."


def chart_row(name, key):
    results = {v: series(groups[v][key]) for v in versions}
    # Format both outputs with the same rounding, especially at half tenths.
    comparisons = {}
    for version in versions[1:]:
        comparisons[version] = []
        for before, after in zip(results["base"][1:], results[version][1:], strict=True):
            ratio = before / after if before and after else None
            comparisons[version].append(
                {
                    "before": display(before) if before is not None else "—",
                    "after": display(after) if after is not None else "—",
                    "saved": display(before - after) if ratio else "—",
                    "ratio": ratio,
                    "runs": f"{results['base'][0]} / {results[version][0]}",
                }
            )
    return {"name": name, "comparisons": comparisons}


payload = {
    "hosted": hosted,
    "matched": hosted_rows,
    "imports": [
        [
            t["publisher"],
            doc["page_count"],
            "Hit" if handler["cacheHit"] else "Miss",
            f"{int(post['ms']):,}",
            interval(t["trial"], "viewer"),
        ]
        for t, doc, handler, post in zip(dev_trials, dev_docs, handlers, posts, strict=True)
    ],
    "rows": [chart_row(name, key) for name, key in chart],
}
dashboard = root / "dashboard.html"
head, fragment = dashboard.read_text().split('<script type="application/json" id="evidence">')
_, tail = fragment.split("</script>", 1)
dashboard.write_text(
    head
    + '<script type="application/json" id="evidence">'
    + json.dumps(payload, ensure_ascii=False).replace("<", "\\u003c")
    + "</script>"
    + tail
)
