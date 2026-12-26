"""Offline replay of the bounded-memory and authorized page trials. Use Python 3.11+."""

import csv
import json
from collections import Counter
from datetime import datetime, timedelta
from math import ceil
from pathlib import Path
from statistics import median

if not __debug__:
    raise SystemExit("Enable assertions to verify the captures")
root = Path(__file__).resolve().parents[3] / "docs/performance/raw/mobile"


def read(s):
    return json.loads((root / (s + ".json")).read_text())


def write(s, rows):
    with (root / (s + ".csv")).open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def at(s):
    return datetime.fromisoformat(s).replace(tzinfo=None)


def window(rows, r, key="timestamp", skew_ms=0):
    lower = at(r["at"]) - timedelta(milliseconds=skew_ms)
    return [x for x in rows if lower < at(x[key]) < at(r["backAt"])]


def validate(name, rows):
    adds = [r for r in rows if r["kind"] == "add"]
    ledger = read(name + "-ledger")
    (clean,) = read(name + "-cleanup")
    assert len(ledger) == len(adds) == clean["checked"]
    assert clean["remaining_docs"] == clean["remaining_objects"] == 0
    for r, x in zip(adds, ledger, strict=True):
        assert r["id"] == x["id"] and x["id"] not in docs
        assert (
            x["original_owner"]
            and x["active"]
            and x["source_license"] == "Public Domain"
        )
        assert x["annotation_rows"] == x["content_rev"] == x["thumb_rev"] == 0
        assert at(r["at"]) < at(x["created_at"]) < at(r["backAt"])
        ref = reference[r["i"]]
        assert all(
            x[k] == ref[k] for k in ["source_filename", "sha256", "page_count", "size"]
        )
        docs[x["id"]] = x


def action(row, group):
    kind = row["kind"]
    arm = row["arm"]
    marks = dict(reversed(row["marks"]))
    start = marks["imslp-add-click" if kind == "add" else "viewer-mount"]
    painted = marks["pdf-page1-painted"]
    confirmed = marks["viewer-confirmed"]
    early = marks.get("preview-frame")
    verified = "verified-copy" in marks
    restored = "page-restored" in marks
    skipped = "memory-skip" in marks
    published = arm in ("remote", "cover")
    assert docs[row["id"]]["sha256"] == reference[row["i"]]["sha256"]
    assert row["geometry"][:2] == geometry[row["width"], row["i"]]
    aligned = any(x[3] for x in row["shots"])
    assert aligned or any(x[3] for x in row.get("extra", []))
    if row["block"] != 0:
        assert row["entry"] == manifests[group]
    if group == "reuse":
        available = row["mem"] != "exhausted"
        assert verified == (available and arm == "bytes")
        assert restored == (available and arm == "page" and row.get("pass") == 2)
        assert skipped == (not available)
    if published:
        assert "viewer-cache-paint" not in marks
        if arm == "cover":
            assert confirmed <= marks["cover-start"] <= marks["cover-ready"]
    assert ("draft-start" in marks) == (arm == "draft")
    if arm == "draft":
        assert confirmed <= marks["draft-start"] <= marks["draft-ready"]
    if early is not None:
        assert arm in ("cover", "draft") and confirmed <= early < painted
    # These blocks repeat the same private thumbnails, including their paired controls.
    repeat_cover = row["block"] in (25, 26, 35, 36)
    image_gets = window(images, row)
    assert len(image_gets) == int(arm == "cover" and not repeat_cover), row["at"]
    assert all(x["status"] == "200" for x in image_gets)
    got = window(storage, row)
    assert all(x["status"] == "200" for x in got)
    assert len(got) == int((kind == "add" and not verified) or published), (
        row["at"],
        arm,
        len(got),
    )
    posts = window(edge, row)
    spans = window(handlers, row, "time")
    assert len(posts) == len(spans) == int(kind == "add")
    if posts:
        assert posts[0]["region"] == "us-west-2" and posts[0]["status"] == "200"
        assert posts[0]["version"] == "171"
        assert spans[0]["bytes"] == docs[row["id"]]["size"]
        assert spans[0]["license"] and spans[0]["cache"]
    if kind == "add":
        segment = "initial"
    elif published:
        segment = "repeat-cover" if repeat_cover else "remote"
    else:
        segment = "repeat" if row["pass"] == 2 else "first"
    # Distinct clocks. Some metadata GETs were logged 1–11 ms before the
    # client action. Only these GETs receive leeway, with unique matching.
    reads = window(metadata, row, skew_ms=20)
    assert all(x["status"] == "200" for x in reads)
    assert len(reads) == len({x["endpoint"] for x in reads})
    assert len(reads) == (1 if row["at"] == "2026-12-18T01:01:35.845Z" else 2)
    return {
        "group": group,
        "view": row["width"],
        "setting": row["mem"],
        "arm": arm,
        "stage": segment,
        "block": row["block"],
        "utc": row["at"],
        "id": row["id"],
        "scan": scans[row["i"]],
        "paint": painted - start,
        "confirmed": confirmed - start,
        "ready": max(painted, confirmed) - start,
        "firstImage": min(painted, early if early is not None else painted) - start,
        "preview": early - start if early is not None else "",
        "lead": max(0, painted - early) if early is not None else 0,
        "draftLead": painted - marks["draft-ready"] if arm == "draft" else "",
        "coverGets": len(image_gets),
        "coverGateway": int(image_gets[0]["ms"]) if image_gets else "",
        "pdfGateway": int(got[0]["ms"]) if got else "",
        "raster": marks["raster-done"] - marks["raster-start"]
        if "raster-done" in marks
        else "",
        "afterEdge": marks["pdf-sizes-ready"] - marks["imslp-edge-done"]
        if kind == "add"
        else "",
        "transfer": marks["get-stream"] - marks["get-start"]
        if "get-stream" in marks
        else "",
        "command": row["action"],
        "handler": spans[0]["ms"] if spans else "",
        "cold": spans[0]["cold"] if spans else "",
        "version": posts[0]["version"] if posts else "",
        "metadataGets": len(reads),
        "metadataBeforeClick": sum(at(x["timestamp"]) < at(row["at"]) for x in reads),
        "pdfGets": len(got),
        "usedBytes": verified,
        "usedPage": restored,
        "skip": skipped,
        "detached": sum(key == "canvas-detach" for key, _ in row["marks"]),
        "initialMismatch": not row["shots"][0][3],
    }


def distribution(xs):
    v = sorted(xs)
    n = len(v)
    return {
        "n": n,
        "median": round(median(v), 3),
        "p75": v[ceil(0.75 * n) - 1] if n >= 10 else "",
        "p95": v[ceil(0.95 * n) - 1] if n >= 20 else "",
        "max": max(v),
    }


def describe(actions):
    summary = []
    for width in ("both", 390, 768):
        sets = {}
        for t in actions:
            if width != "both" and t["view"] != width:
                continue
            key = (t["group"], t["setting"], t["arm"], t["stage"])
            sets.setdefault(key, []).append(t)
        for key, rows in sorted(sets.items()):
            group, setting, arm, stage = key
            for metric in [
                "paint",
                "confirmed",
                "ready",
                "firstImage",
                "preview",
                "lead",
                "draftLead",
                "coverGets",
                "coverGateway",
                "pdfGateway",
                "raster",
                "afterEdge",
                "transfer",
                "handler",
                "pdfGets",
                "command",
            ]:
                values = [x[metric] for x in rows if x[metric] != ""]
                if values:
                    summary.append(
                        {
                            "group": group,
                            "width": width,
                            "setting": setting,
                            "arm": arm,
                            "stage": stage,
                            "metric": metric,
                            **distribution(values),
                        }
                    )
    return summary


# RUN
docs = {}
scans = ["Ullstein", "Bessel", "Fromont"]
reference = read("reuse-ledger")[:3]
geometry = {
    (x["width"], x["i"]): x["geometry"][:2]
    for x in read("reuse-browser")
    if x["block"] == 0
}
assert len(geometry) == 6
manifests = {}
actions = []
images = read("preview-images")
release = read("release")
assert release["project"] == "qdbnlrgylelelvwbkvnm"
assert [r["number"] for r in release["releases"]] == [947, 948]
for r in release["releases"]:
    assert r["base"] == "dev" and r["provider"]["state"] == "success"
    assert r["sha"] == r["devRun"]["headSha"]
    assert any(c["name"] == "checks" and c["state"] == "SUCCESS" for c in r["checks"])
for group in ["reuse", "preview"]:
    rows = read(group + "-browser")
    validate(group, rows)
    (manifests[group],) = {x["entry"] for x in rows if x["block"]}
    assert manifests[group] == release["releases"][int(group == "preview")]["entry"]
    sources = (
        ["seed", "regular", "phone", "tablet"] if group == "reuse" else ["preview"]
    )
    api, storage, edge, handlers = (
        [record for source in sources for record in read(source + "-" + suffix)]
        for suffix in ["api", "pdf", "edge", "handlers"]
    )
    assert len(handlers) == len(edge) == sum(x["kind"] == "add" for x in rows)
    metadata = [x for x in api if x["method"] == "GET"]
    for record in metadata:
        assert (
            sum(
                bool(window([record], row, skew_ms=20))
                for row in rows
                if row["kind"] != "start"
            )
            == 1
        )
    for r in rows:
        if r["kind"] == "start":
            assert (r["width"], r["height"], r["dpr"]) in (
                (390, 844, 1),
                (768, 1024, 1),
            )
            if r["mem"] != "regular":
                assert r["m"][0][1] == "memory-" + r["mem"]
            continue
        t = action(r, group)
        if r["block"] != 0:
            actions.append(t)
    assert sum(t["pdfGets"] for t in actions if t["group"] == group) == len(storage) - (
        3 if group == "reuse" else 0
    )

seen_covers = set()
for t in actions:
    if t["arm"] == "cover":
        assert (t["id"] in seen_covers) == (t["stage"] == "repeat-cover")
        seen_covers.add(t["id"])
assert len(seen_covers) == 12


def compare(actions, group, setting, stage, before, after):
    results = []
    for width in ("both", 390, 768):

        def select(arm, width=width):
            return [
                r
                for r in actions
                if r["group"] == group
                and r["setting"] == setting
                and r["stage"] == stage
                and r["arm"] == arm
                and (width == "both" or r["view"] == width)
            ]

        a, b = select(before), select(after)
        if not a and not b:
            continue
        assert (
            a
            and b
            and Counter((x["view"], x["scan"]) for x in a)
            == Counter((x["view"], x["scan"]) for x in b)
        )
        if stage != "initial":
            assert Counter(x["id"] for x in a) == Counter(x["id"] for x in b)
        for k in ["paint", "ready", "firstImage", "afterEdge", "pdfGets"]:
            if a[0][k] == "":
                continue
            left = median(r[k] for r in a)
            right = median(r[k] for r in b)
            # Reopens can be matched by document. Each Add creates a distinct ID.
            deltas = []
            if stage != "initial":
                baseline = {(x["view"], x["id"]): x[k] for x in a}
                assert len(baseline) == len(a)
                deltas = [baseline[x["view"], x["id"]] - x[k] for x in b]
            results.append(
                {
                    "group": group,
                    "width": width,
                    "setting": setting,
                    "stage": stage,
                    "before": before,
                    "after": after,
                    "nEach": len(a),
                    "metric": k,
                    "baseline": left,
                    "candidate": right,
                    "saved": left - right,
                    "ratio": round(left / right, 3) if right else "",
                    "medianPairedSaved": median(deltas) if deltas else "",
                    "fasterPairs": sum(d > 0 for d in deltas) if deltas else "",
                }
            )
    return results


comparisons = []
for mode in ["regular", "pressure"]:
    for stage, arm in [("initial", "bytes"), ("first", "page"), ("repeat", "page")]:
        comparisons.extend(compare(actions, "reuse", mode, stage, "control", arm))
comparisons.extend(
    compare(actions, "preview", "regular", "initial", "control", "draft")
)
for stage in ("remote", "repeat-cover"):
    comparisons.extend(compare(actions, "preview", "regular", stage, "remote", "cover"))
assert len(docs) == 45 and len(actions) == 138
assert len(images) == sum(x["coverGets"] for x in actions) == 12
assert Counter((x["arm"], x["stage"]) for x in actions if x["preview"] != "") == {
    ("cover", "remote"): 11,
    ("cover", "repeat-cover"): 6,
}
assert sum(x["usedBytes"] for x in actions) == 12
assert sum(x["usedPage"] for x in actions) == 12
assert sum(x["skip"] for x in actions) == 18
write("measurements", actions)
write("summary", describe(actions))
write("comparisons", comparisons)
print("Verified", len(docs), "imports and", len(actions), "timed actions.")
