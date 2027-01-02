"""Offline replay of signed-in dev comparisons. Run with assertions enabled."""

import csv
import json
from collections import Counter
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median

root = Path(__file__).resolve().parents[3] / "docs/performance/raw/score-trials"


def read(name):
    return json.loads((root / f"{name}.json").read_text())


def write(name, rows):
    with (root / f"{name}.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def at(value):
    return datetime.fromisoformat(value).replace(tzinfo=None)


def ms(x, y):
    return round((at(x) - at(y)).total_seconds() * 1000)


def window(records, row, key="timestamp"):
    return [x for x in records if at(row["at"]) < at(x[key]) < at(row["backAt"])]


def describe(arm, name, values):
    v = sorted(values)
    n = len(v)
    if not n:
        return
    summaries.append(
        {
            "arm": arm,
            "metric": name,
            "n": n,
            "median": round(median(v), 3),
            "p75": v[ceil(0.75 * n) - 1] if n >= 10 else "",
            "p95": v[ceil(0.95 * n) - 1] if n >= 20 else "",
            "maximum": max(v),
        }
    )


def pdf_result(row, group, api, posted, handlers):
    marks = dict(
        reversed(row["marks"])
    )  # first occurrence wins, including after a remount
    kind = row["kind"]
    adding = kind == "add"
    start = marks["imslp-add-click" if adding else "viewer-mount"]
    confirmed = marks["viewer-confirmed"] - marks["confirm-start"]
    reads = [x for x in window(api, row) if x["method"] == "GET"]
    counts = Counter(x["endpoint"].split("/")[-1] for x in reads)
    assert all(x["status"] == "200" for x in reads)
    assert counts["documents"] == 1 and counts["document_members"] == int(
        row["arm"] != "join"
    ), (
        row["at"],
        counts,
    )
    assert ("joined" in marks) == (
        row["arm"] == "join"
    ) and "join-fallback" not in marks
    assert row["geometry"] == ref_geometry[row["i"]]
    shots = row["shots"]
    assert shots and all(x[3] for x in shots)
    result = {
        "group": group,
        "arm": row["arm"],
        "kind": kind,
        "scan": scans[row["i"]],
        "at": row["at"],
        "id": row["id"],
        "command": row["action"],
        "ready": max(marks["pdf-page1-painted"], marks["viewer-confirmed"]) - start,
        "postEdge": marks["pdf-sizes-ready"] - marks["imslp-edge-done"]
        if adding
        else "",
        "edgeBrowser": marks["imslp-edge-done"] - marks["imslp-edge-start"]
        if adding
        else "",
        "paint": marks["pdf-page1-painted"] - start,
        "sizes": marks["pdf-sizes-ready"] - start,
        "raster": marks["raster-done"] - marks["raster-start"]
        if "raster-done" in marks
        else "",
        "confirmed": confirmed,
        "metadataGets": len(reads),
        "empty": sum(k == "viewport-empty" for k, _ in row["marks"]),
        "detached": sum(k == "canvas-detach" for k, _ in row["marks"]),
        "restored": "page-restored" in marks,
        "verifiedCopy": "verified-copy" in marks,
        "matched": sum(bool(x[3]) for x in shots),
        "samples": len(shots),
        "edge": "",
        "handler": "",
        "checks": "",
        "transfer": "",
        "headers": "",
        "ranges": "",
        "created": "",
        "back": row["back"],
    }
    if adding:
        (edge,) = window(posted, row)
        (handler,) = window(handlers, row, "time")
        assert (
            handler["cache"]
            and handler["license"]
            and handler["bytes"] == docs[row["id"]]["size"]
        )
        assert edge["region"] == "us-west-2" and edge["status"] == "200"
        spans = handler["spans"]
        result.update(
            edge=int(edge["ms"]),
            handler=handler["ms"],
            checks=round(spans.get("elig_rl_del", 0) + spans["import_preflight"], 2),
            ranges=sum(k == "range" for k, _ in row["marks"]),
            created=ms(docs[row["id"]]["created_at"], row["at"]),
        )
        if "get-start" in marks:
            result.update(
                transfer=marks["get-stream"] - marks["get-start"],
                headers=marks["get-headers"] - marks["get-start"],
            )
    return result


def validate(prefix, rows):
    ledger = read(prefix + "ledger")
    (clean,) = read(prefix + "cleanup")
    assert clean["remaining_docs"] == clean["remaining_objects"] == 0
    adds = [r for r in rows if r["kind"] == "add"]
    assert clean["checked"] == len(ledger) == len(adds)
    for r, d in zip(adds, ledger, strict=True):
        assert d["id"] == r["id"] and d["id"] not in docs
        assert (
            d["original_owner"]
            and d["active"]
            and d["source_license"] == "Public Domain"
        )
        assert d["annotation_rows"] == d["content_rev"] == d["thumb_rev"] == 0
        ref = reference[r["i"]]
        assert all(
            d[k] == ref[k] for k in ("sha256", "size", "source_filename", "page_count")
        )
        assert at(r["at"]) < at(d["created_at"]) < at(r["backAt"])
        docs[d["id"]] = d
    for r in rows:
        if r["kind"] in ("probe", "reopen"):
            assert docs[r["id"]]["sha256"] == reference[r["i"]]["sha256"]


if not __debug__:
    raise SystemExit("Run without -O to enable verification")
rows = read("browser")
release = read("release")
assert release["project"] == "qdbnlrgylelelvwbkvnm"
assert [x["number"] for x in release["releases"]] == [910, 913, 914, 936, 937]
for build in release["releases"]:
    assert build["base"] == "dev" and build["provider"]["state"] == "success"
    assert build["sha"] == build["devRun"]["headSha"]
    assert build["devRun"]["conclusion"] == (
        "cancelled" if build["number"] == 936 else "success"
    )
    assert any(
        x["name"] == "checks" and x["state"] == "SUCCESS" for x in build["checks"]
    )
(admission,) = release["admission"]
assert admission["service"] and not any(
    admission[k] for k in ("anon", "authenticated", "definer")
)
scans = ["Ullstein", "Bessel", "Fromont"]
reference = read("ledger")[1:4]
ref_geometry = [[998, 1412, 355, 560], [1625, 2113, 356, 526], [1125, 1493, 356, 533]]
docs, summaries, trials = {}, [], []
validate("", rows)
assert len(docs) == 26
api, posted, handlers = read("api"), read("edge"), read("handlers")
assert len(posted) == len(handlers) == 26 and all(x["version"] == "169" for x in posted)
assert sum(not x["cache"] for x in handlers) == 1
for r in rows:
    if r["kind"] == "probe":
        print(
            "Probe",
            r["sample"],
            len(r["samples"]),
            "samples,",
            sum(k == "canvas-detach" for k, _ in r["marks"]),
            "detachments",
        )
    if r["kind"] not in ("add", "reopen") or r.get("setup"):
        continue
    if r.get("cold"):
        assert not window(handlers, r, "time")[0]["cache"]
        continue
    trials.append(pdf_result(r, "initial", api, posted, handlers))
assert len(trials) == 48
for arm in ["control", "transfer", "raster", "join"]:
    for kind in ["add", "reopen"]:
        assert Counter(
            t["scan"] for t in trials if t["arm"] == arm and t["kind"] == kind
        ) == {s: 2 for s in scans}
for arm in ("prior", "control", "library"):
    reloads = [r for r in rows if r.get("arm") == arm and r["kind"] == "reload"]
    returns = [r for r in rows if r.get("arm") == arm and r["kind"] == "return"]
    for key in ["titles", "covers", "action"]:
        describe(arm, "reload " + key, [x[key] for x in reloads])
        describe(arm, "return " + key, [x[key] for x in returns])
    if arm != "prior":
        assert len(reloads) == len(returns) == 12
        for key in ["session-known", "library-cache-paint"]:
            describe(arm, key, [dict(x["marks"])[key] for x in reloads])
# Browser bundle and backend were rolled independently. A single shared
# control (blocks 11 and 14) is used for both the byte and admission trials.
second = read("viewer-browser")
validate("reuse-", second)
requests = read("import-requests")
api, posted, handlers, storage = (
    read("reuse-" + name) for name in ("api", "edge", "handlers", "pdf")
)
assert len(posted) == len(handlers) == sum(r["kind"] == "add" for r in second)
for r in second:
    if r["kind"] not in ("add", "reopen"):
        continue
    b = r["block"]
    if b == 10:
        continue
    if b in (11, 12, 13, 14):
        group = "pre-fix"
    elif b in (15, 16, 17, 18):
        group = "immediate" if r["pass"] == 2 else "first"
    elif b in (19, 20):
        group = "batched"
    elif b in (24, 25, 26, 27):
        group = "fresh"
    else:
        assert 28 <= b <= 35
        group = "before resize" if b < 32 else "after resize"
    t = pdf_result(r, group, api, posted, handlers)
    if r["kind"] == "add":
        (edge,) = window(posted, r)
        assert edge["version"] == ("169" if b < 19 else "170")
        gets = window(storage, r)
        assert all(g["status"] == "200" for g in gets)
        assert len(gets) == int(not t["verifiedCopy"]), (b, r["i"], len(gets))
        if b in (11, 14, 19, 20):
            calls = window(api, r)
            rpcs = [
                x["endpoint"].split("/")[-1]
                for x in calls
                if x["endpoint"].endswith(
                    (
                        "can_import_imslp",
                        "imslp_import_preflight",
                        "imslp_import_admission",
                    )
                )
            ]
            assert rpcs == (
                ["can_import_imslp", "imslp_import_preflight"]
                if b < 19
                else ["imslp_import_admission"]
            )
            stages = window(requests, r)
            assert [x["stage"] for x in stages] == ["ip", "auth", "sign"]
            assert all(x["status"] == "200" for x in stages)
            writes = [
                x["method"]
                for x in calls
                if x["endpoint"].endswith("documents")
                and at(stages[1]["timestamp"])
                < at(x["timestamp"])
                < at(stages[-1]["timestamp"])
            ]
            # Background thumbnail PATCHes can interleave with the provenance PATCH.
            assert (
                writes.count("POST") == 1
                and "PATCH" in writes[writes.index("POST") + 1 :]
            )
            assert ("elig_rl_del" in window(handlers, r, "time")[0]["spans"]) == (
                b < 19
            )
    assert t["verifiedCopy"] == (group == "fresh" and r["arm"] == "bytes")
    assert t["restored"] == (group == "immediate" and r["arm"] == "page")
    trials.append(t)
for b in (21, 23):
    reloads = [r for r in second if r.get("block") == b and r["kind"] == "shelf"]
    assert len(reloads) == 8
    for r in reloads:
        assert r["expected"] == 23 and r["observations"][-1][1:] == [23, 2, 21, 0]
        assert r["observations"][0][1:] == ([2, 2, 0, 0] if b == 21 else [23, 2, 21, 0])
    name = "before refresh" if b == 21 else "after refresh"
    describe(
        name, "cache paint", [dict(r["marks"])["library-cache-paint"] for r in reloads]
    )
    describe(name, "all titles", [r["observations"][-1][0] for r in reloads])
    describe(
        name,
        "first test titles",
        [next(x[0] for x in r["observations"] if x[3]) for r in reloads],
    )
    describe(
        name,
        "stale first snapshot",
        [int(r["observations"][0][1:] == [2, 2, 0, 0]) for r in reloads],
    )

assert len(docs) == 59 and len(trials) == 150
assert sum(docs[x["id"]]["size"] for x in trials if x["verifiedCopy"]) == 9_725_328
assert sum(x["restored"] for x in trials) == 6
assert sum(x["detached"] for x in trials if x["group"] == "before resize") == 1
assert not any(
    x["detached"] or x["empty"] for x in trials if x["group"] == "after resize"
)
probes = [s for r in rows if r["kind"] == "probe" for s in r["samples"]]
assert len(probes) == 760 and all(
    s[2] and s[3] == "visible" and (s[4] is None or s[5]) for s in probes
)
assert sum(s[5] for s in probes) == 160
shots = [s for r in rows + second for s in r.get("shots", [])]
assert len(shots) == 763 and all(s[3] for s in shots)
for r in rows + second:
    if r["kind"] == "manifest":
        assert (r["width"], r["height"], r["dpr"]) == (2056, 1142, 2)
for group, arm, kind in sorted({(x["group"], x["arm"], x["kind"]) for x in trials}):
    sample = [
        x for x in trials if (x["group"], x["arm"], x["kind"]) == (group, arm, kind)
    ]
    repeats = 8 if group.endswith("resize") else 2
    assert Counter(x["scan"] for x in sample) == {s: repeats for s in scans}
    for k in [
        "paint",
        "ready",
        "postEdge",
        "edgeBrowser",
        "detached",
        "empty",
        "sizes",
        "raster",
        "confirmed",
        "metadataGets",
        "edge",
        "handler",
        "checks",
        "transfer",
        "headers",
        "created",
        "back",
    ]:
        describe(
            group + " " + arm, kind + " " + k, [x[k] for x in sample if x[k] != ""]
        )
write("pdf", trials)
write("summary", summaries)
print("Verified", len(docs), "new IDs and", len(trials), "timed PDF actions")
index = {(r["arm"], r["metric"]): r for r in summaries}
comparisons = []


def compare(label, left, right, metrics):
    for metric in metrics:
        a, b = index[left, metric], index[right, metric]
        comparison = {
            "trial": label,
            "metric": metric,
            "before": left,
            "after": right,
            "nBefore": a["n"],
            "nAfter": b["n"],
            "baseline": a["median"],
            "candidate": b["median"],
            "saved": round(a["median"] - b["median"], 2),
            "ratio": round(a["median"] / b["median"], 3) if b["median"] else "",
        }
        comparisons.append(comparison)


compare(
    "Early database open",
    "control",
    "library",
    ["reload titles", "reload covers", "return covers", "library-cache-paint"],
)
compare(
    "Prioritize GET",
    "initial control",
    "initial transfer",
    ["add transfer", "add headers", "add paint"],
)
compare(
    "Opaque canvas",
    "initial control",
    "initial raster",
    ["add raster", "add paint", "reopen raster", "reopen paint"],
)
compare(
    "Join membership",
    "initial control",
    "initial join",
    [
        "add metadataGets",
        "add confirmed",
        "add paint",
        "reopen confirmed",
        "reopen paint",
    ],
)
compare(
    "Admission",
    "pre-fix control",
    "batched control",
    ["add checks", "add handler", "add edge", "add created", "add paint"],
)
compare(
    "Refresh",
    "before refresh",
    "after refresh",
    ["first test titles", "all titles", "stale first snapshot"],
)
for group in ("first", "immediate"):
    compare(
        group,
        group + " control",
        group + " page",
        ["reopen paint", "reopen ready", "reopen confirmed"],
    )
for group in ("pre-fix", "fresh"):
    compare(
        group,
        group + " control",
        group + " bytes",
        ["add sizes", "add postEdge", "add paint", "add edge"],
    )
compare(
    "Resize",
    "before resize control",
    "after resize control",
    ["reopen paint", "reopen ready"],
)
write("comparisons", comparisons)
