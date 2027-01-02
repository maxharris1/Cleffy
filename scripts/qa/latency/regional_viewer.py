"""Validate saved regional and viewer measurements and rebuild the comparison CSVs offline."""
import csv
import json
from collections import Counter
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median

RAW = Path(__file__).resolve().parents[3] / "docs/performance/raw"
SCANS = ["Ullstein", "Bessel", "Fromont"]
DOCS = set()
metrics, pdf, queries = [], [], []


def read(phase, key=""):
    return json.loads((RAW / f"live-{phase}{key}.json").read_text())


def timestamp(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000


def stat(phase, metric, values):
    vals = sorted(values)
    n = len(vals)
    assert n
    metrics.append(dict(phase=phase, metric=metric, n=n, median=round(median(vals), 2),
                        p75=vals[ceil(.75*n)-1] if n >= 10 else "",
                        p95=vals[ceil(.95*n)-1] if n >= 20 else "", maximum=vals[-1]))


def write(name, rows):
    with (RAW / f"live-{name}.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def compare():
    """Pair the same query or scan in run order, retaining overlapping observations."""
    pairs = []
    for label, rows, low, high in [
        ("mixed", queries, "low", "high"),
        ("series", pdf, "visibleLow", "visibleHigh"),
        ("reopen", pdf, "visibleLow", "visibleHigh"),
    ]:
        groups = {p: [r for r in rows if r["phase"] == p and r.get("mode", "mixed") == label] for p in phases}
        for first, second in [("east", "west"), ("west", "viewer"), ("east", "viewer")]:
            differences = []
            for a, b in zip(groups[first], groups[second], strict=True):
                assert all(a.get(k) == b.get(k) for k in ("scan", "query", "block", "ordered_hash"))
                differences.append((a[low] - b[high], a[high] - b[low]))
            faster = sum(lo > 0 for lo, _ in differences)
            slower = sum(hi < 0 for _, hi in differences)
            pairs.append(dict(workflow=label, before=first, after=second, n=len(differences),
                              faster=faster, overlap=len(differences)-faster-slower, slower=slower,
                              medianSavedLow=median(lo for lo, _ in differences),
                              medianSavedHigh=median(hi for _, hi in differences)))
    write("pairs", pairs)


def check_ledger(phase, rows):
    docs = read(phase, "-ledger")
    adds = [x for x in rows if x["tag"].startswith("add ")]
    clean, = read(phase, "-cleanup")
    assert clean["checked"] == len(adds) == len(docs) == (4 if phase == "pilot" else 7)
    assert clean["remaining_docs"] == clean["remaining_objects"] == 0
    reference = json.loads((RAW / "search-before-ledger.json").read_text())
    for x, doc in zip(adds, docs):
        assert x["id"] == doc["id"] and doc["id"] not in DOCS
        DOCS.add(doc["id"])
        assert doc["active"] and doc["original_owner"] and doc["source_license"] == "Public Domain"
        assert doc["annotation_rows"] == doc["content_rev"] == doc["thumb_rev"] == 0
        for k in ("sha256", "size", "source_filename", "page_count"):
            assert doc[k] == reference[x["i"]][k]
        assert timestamp(x["at"]) < timestamp(doc["created_at"]) < timestamp(x["back"]["at"])
    return docs


def browser(phase, rows):
    assert len(rows) == 155 and rows[0]["originals"] and rows[0]["width"] == 2056
    assert rows[0]["b"] == release[phase]["entry"]
    if phase != "east":
        assert (rows[0]["height"], rows[0]["dpr"]) == (1142, 2)
        assert release[phase]["viewer"] in rows[0]["viewerModules"]
        assert "imslpApi-C5unNgra.js" in rows[0]["searchModules"]
    assert not any(x.get("error") for x in rows)
    assert sum("done" in x.get("bounds", {}) for x in rows) == 50
    assert sum("add" in x.get("bounds", {}) for x in rows) == 11
    assert sum(bool(x.get("edition") and x.get("publisher")) for x in rows) == 11
    for index, x in enumerate(rows):
        old = baseline[index]
        for key in ("tag", "info", "edition", "publisher", "thinkMs", "mode", "i", "clip"):
            assert x.get(key) == old.get(key), (phase, index, key)
        if "mode" in x:
            assert len(x["shots"]) == len(x["sizes"]) == len(x["identical"]) == len(x["content"])
            assert all(lo <= hi for lo, hi in x["shots"])
    assert rows[124]["mode"] == "setup"
    imported = [x["id"] for x in rows if x.get("mode") == "series"]
    orders = [(1, 0, 2), (2, 1, 0), (0, 2, 1), (2, 0, 1)]
    expected = [imported[3 * (group % 2) + i] for group, order in enumerate(orders) for i in order]
    assert [x["id"] for x in rows[143:]] == expected
    block1, block2 = rows[14:48:2], rows[87:121:2]
    assert len(block1) == len(block2) == 17
    for i, group in enumerate([block1, block2]):
        for r in group:
            lo, hi = r["bounds"]["done"]
            queries.append(dict(phase=phase, block=i+1, query=r["tag"][5:], at=r["at"], low=lo, high=hi,
                                action=r["action"], count=r["info"][0], first=r["info"][1], ordered_hash=r["info"][2]))
    for j, label in enumerate(("lower", "upper")):
        stat(phase, "mixed " + label, [x["bounds"]["done"][j] for x in block1 + block2])
    for tag, key in [("idle Find", "editable"), ("idle Library", "actual"), ("reload", "titles"),
                     ("reload", "actual"), ("pick", "add"), ("filter", "done"), ("clear", "popular"),
                     ("type", "done")]:
        stat(phase, tag + " " + key, [r["bounds"][key][1] for r in rows if r["tag"].startswith(tag)])
    stat(phase, "popular target", [x["bounds"]["target"][1] for x in rows[2:14:3]])


def analyse(phase):
    rows = read(phase)
    docs = check_ledger(phase, rows)
    browser(phase, rows)
    edge, handlers, path, api = [read(phase, "-" + suffix) for suffix in ["edge", "handler", "path", "api"]]
    expected = "us-east-1" if phase == "east" else "us-west-2"
    assert all(x["status"] == "200" for x in edge)
    assert all(x["status"] in ("200", "201", "204") for x in path)
    for name, version in (("search", "157"), ("work", "160"), ("download", "168" if phase == "east" else "169")):
        region = "us-east-1" if name == "work" else expected
        subset = [x for x in edge if x["path"].endswith("-" + name) and x["method"] == "POST"]
        assert all(x["region"] == region and x["version"] == version for x in subset)
        if name in ("download", "search"):
            assert len(subset) == (7 if name == "download" else 47)
        stat(phase, name + " gateway", [int(x["ms"]) for x in subset])
        calls = [x for x in handlers if x["fn"] == "imslp-" + name and x["spans"]]
        assert len(calls) == len(subset)
        assert all(x["status"] == 200 and not x.get("missingCategories") for x in calls)
        if name == "search":
            assert sum("mw_search" in x["spans"] for x in calls) == 12
            assert all(x["missingCategories"] == 0 for x in calls)
        stat(phase, name + " handler", [x["totalMs"] for x in calls])
        stat(phase, name + " warm handler", [x["totalMs"] for x in calls if not x["coldStart"]])
        print(phase, name, "posts", len(subset), "timed", len(calls), "cold", sum(x["coldStart"] for x in calls))
    downloads = [x for x in handlers if x["fn"] == "imslp-download" and x["spans"]]
    pdfs = [x for x in api if x["endpoint"] == "PDF" and x["status"] == "200"]
    assert len(downloads) == len(pdfs) == len(docs)
    assert len([x for x in api if x["endpoint"] == "/rest/v1/documents" and x["status"] == "201"]) == 7
    assert all(x["licenseHit"] and x["cacheHit"] for x in downloads)
    times = [x["spans"] for x in downloads]
    assert all(("url_sign" in t) == (phase != "east") for t in times)
    for key in ["rl_ip", "auth", "elig_rl_del", "import_preflight", "db_doc_write", "url_sign"]:
        if key in times[0]:
            stat(phase, key, [t[key] for t in times])
    colo = "IAD" if phase == "east" else "PDX"
    for endpoint in ["imslp_search_preflight", "storage-sign", "can_import_imslp", "imslp_import_preflight"]:
        selected = [int(x["ms"]) for x in path if x["colo"] == colo and x["endpoint"].endswith(endpoint)]
        assert len(selected) == (47 if endpoint == "imslp_search_preflight" else 7)
        stat(phase, endpoint + " origin", selected)

    trial = 0
    for x in rows:
        if "mode" not in x:
            continue
        i = x["i"]
        assert x["id"] in [doc["id"] for doc in docs if doc["sha256"] == docs[1+i]["sha256"]]
        assert x["info"][1:3] == [[998, 1412], [1625, 2113], [1124, 1543]][i]
        assert x["content"] == [int(v) for v in x["identical"]] and 1 in x["content"]
        j = x["content"].index(1)
        low = x["shots"][j-1][0] if j else 0
        high = x["shots"][j][1]
        canvas_lo, canvas_hi = x["bounds"]["canvas"]
        item = dict(phase=phase, mode=x["mode"], scan=SCANS[i], at=x["at"], id=x["id"],
                    canvasLow=canvas_lo, canvasHigh=canvas_hi, visibleLow=low, visibleHigh=high,
                    firstSampleMs=x["shots"][j][1]-canvas_hi, lateBlank=x["content"][j:].count(0),
                    back=x["back"]["visibleUpper"], viewerLow="", viewerHigh="", reload="", created="",
                    handler="", signing="", pdfOrigin="")
        if x["mode"] != "reopen":
            d, h = docs[trial], downloads[trial]
            assert d["size"] == h["byteLength"]
            assert x["at"][:-1] < h["time"] < x["back"]["at"][:-1]
            assert x["at"][:-1] < pdfs[trial]["timestamp"] < x["back"]["at"][:-1]
            endpoints = [r["endpoint"].split("/")[-1] for r in path if r["colo"] == colo
                         and x["at"][:-1] < r["timestamp"] < x["back"]["at"][:-1]]
            assert endpoints == ["check_edge_rate_limit", "user", "can_import_imslp", "imslp_import_preflight",
                                 "documents", "documents", "storage-sign"], endpoints
            item.update(viewerLow=x["bounds"]["viewer"][0], viewerHigh=x["bounds"]["viewer"][1],
                        reload=x["reload"]["visibleUpper"], created=round(timestamp(d["created_at"])-timestamp(x["at"])),
                        handler=h["totalMs"], signing=h["spans"].get("url_sign", ""), pdfOrigin=int(pdfs[trial]["ms"]))
            trial += 1
        pdf.append(item)
    for mode in ("series", "reopen"):
        group = [r for r in pdf if r["phase"] == phase and r["mode"] == mode]
        count = 2 if mode == "series" else 4
        assert Counter(x["scan"] for x in group) == {n: count for n in SCANS}
        print(phase, mode, "late blanks", sum(x["lateBlank"] for x in group))
        for k in ("created", "handler", "pdfOrigin", "viewerLow", "viewerHigh", "canvasHigh", "visibleLow",
                  "visibleHigh", "firstSampleMs", "back", "reload"):
            if group[0][k] != "":
                stat(phase, mode+" "+k, [x[k] for x in group])
        for scan in SCANS:
            stat(phase, mode+" "+scan, [x["visibleHigh"] for x in group if x["scan"] == scan])


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Replay requires Python assertions. Run without -O.")
    release = read("releases")
    assert release["dev"] == "qdbnlrgylelelvwbkvnm"
    for phase in ("west", "viewer"):
        assert release[phase]["base"] == "dev" and release[phase]["status"] == release[phase]["ci"] == "success"
        versions = {row["slug"]: row["version"] for row in release[phase]["versions"] if row["status"] == "ACTIVE"}
        assert versions == {"imslp-search": 157, "imslp-work": 160, "imslp-download": 169}
        print(phase, "dev workflow", release[phase]["mergeRun"], release[phase]["ci"])
    assert release["west"]["viewer"] != release["viewer"]["viewer"]
    pilot = read("pilot")
    assert pilot[0]["dpr"] == 1 and sum(bool(r.get("stale")) for r in pilot) == 15
    check_ledger("pilot", pilot)
    baseline = read("east")
    phases = ["east", "west", "viewer"]
    for phase in phases:
        analyse(phase)
    assert len(DOCS) == 25
    compare()
    write("search", queries)
    write("pdf", pdf)
    write("summary", metrics)
    for key in dict.fromkeys(m["metric"] for m in metrics):
        print(key, *(m["median"] for m in metrics if m["metric"] == key))
