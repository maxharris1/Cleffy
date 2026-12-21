"""Offline checks and comparisons for dev PR 897 and two local viewer trials."""
import csv
import json
from collections import Counter
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median, mean

RAW = Path(__file__).resolve().parents[3] / "docs/performance/raw"
NAMES = ["Ullstein", "Bessel", "Fromont"]
ids = set()


def read(name):
    return json.loads((RAW / (name + ".json")).read_text())


def stream(name):
    return [json.loads(s) for s in (RAW / (name + ".ndjson")).read_text().splitlines()]


def ms(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000


def stats(label, values):
    v = sorted(values)
    n = len(v)
    assert n
    out = [median(v)]
    if n >= 10:
        out.append(v[ceil(n * .75) - 1])
    if n >= 20:
        out.append(v[ceil(n * .95) - 1])
    print(f"{label:22} n={n:2}", " / ".join(str(round(x, 2)) for x in out), "max", round(v[-1], 2))


def check_doc(doc, i):
    reference = scans[i]
    assert doc["id"] not in ids and doc.get("owner_ok", doc.get("original_owner"))
    ids.add(doc["id"])
    assert doc["active"] and doc["source_license"] == "Public Domain"
    assert doc["annotation_rows"] == doc["content_rev"] == doc["thumb_rev"] == 0
    for key in ("sha256", "source_filename", "size", "page_count"):
        assert doc[key] == reference[key]


def save(name, rows):
    with (RAW / (name + ".csv")).open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0], lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def hosted(phase, version):
    def data(name):
        return read("search-" + phase + "-" + name)

    rows = read("search-" + phase)
    matched = rows[:213]
    meta = matched[0]
    assert meta["originals"] and (meta["width"], meta["height"]) == (2056, 1198)
    assert meta["b"] == "/assets/index-BfcUYozO.js"
    assert all(not r.get("error") and r["bounds"] for r in matched[1:])
    assert all(x["partial"] for x in rows[213:])
    assert len(rows) == (218 if phase == "after" else 213)
    if rows[213:]:
        assert rows[-1]["tag"] == "clear" and rows[-1]["error"]
    assert sum("done" in r.get("bounds", {}) for r in matched) == 66
    assert sum("add" in r.get("bounds", {}) for r in matched) == 27
    print("\nDEV", phase, "additional interrupted rows", len(rows) - len(matched))

    first, second = matched[14:48:2], matched[178:212:2]
    assert [x["tag"] for x in first] == [x["tag"] for x in second]
    for block, group in enumerate([first, second]):
        for x in group:
            lo, hi = x["bounds"]["done"]
            mixed.append(dict(phase=phase, block=block + 1, query=x["tag"][5:], at=x["at"],
                              lower=lo, upper=hi, action=x["action"], count=x["info"][0],
                              first=x["info"][1], ordered_hash=x["info"][2]))
    for j in [0, 1]:
        stats("mixed " + ["lower", "upper"][j], [r["bounds"]["done"][j] for r in first + second])
    for label, key in (("idle Find", "editable"), ("idle Library", "actual"), ("reload Library", "actual"),
                       ("reload Library", "titles"), ("clear", "popular"), ("filter", "done"),
                       ("pick", "panel"), ("pick", "add"), ("type", "done")):
        stats(label + " " + key, [r["bounds"][key][1] for r in matched if r["tag"].startswith(label)])
    for k in [0, 650]:
        stats("repeat edition " + str(k), [x["bounds"]["add"][1] for x in matched[87:146:3] if x["thinkMs"] == k])
    stats("repeat target", [x["bounds"]["target"][1] for x in matched[86:146:3]])
    stats("repeat full", [x["bounds"]["done"][1] for x in matched[86:146:3]])

    edge, handlers, path = data("refreshed"), data("handler"), data("path")
    regions = data("regions")
    for service in ("postgres_logs", "auth_logs", "storage_logs"):
        assert {r["region"] for r in regions if r["source"] == service} == {"us-west-2"}
    search = [x for x in edge if x["method"] == "POST" and x["path"].endswith("imslp-search")]
    assert all(x["status"] == "200" and x["region"] == "us-east-1" for x in edge)
    assert len(search) == 46 and all(x["version"] == version for x in search)
    assert all(x["version"] == "168" for x in edge if x["path"].endswith("imslp-download"))
    spans = [x for x in handlers if x["fn"] == "imslp-search" and x["spans"]]
    assert all(x["status"] == 200 and x.get("missingCategories") == 0 for x in spans)
    print("live searches", sum("mw_search" in x["spans"] for x in spans), "cold", sum(x["coldStart"] for x in spans))
    stats("all search gateway", [int(x["ms"]) for x in search])
    stats("all search handler", [x["totalMs"] for x in spans])
    start = matched[177]["at"].rstrip("Z")
    last = [x for x in path if x["timestamp"] > start]
    active = [x for x in spans if x["time"] > start]
    assert len(active) == 17
    isolated = [x for x in data("isolated") if x["path"].endswith("search") and x["method"] == "POST"]
    assert isolated == [x for x in search if x["timestamp"] > start]
    assert len(isolated) == 17 and all(x["status"] == "200" and x["version"] == version for x in isolated)
    stats("isolated gateway", [int(x["ms"]) for x in isolated])
    stats("isolated handler", [x["totalMs"] for x in active])
    calls = ["check_edge_rate_limit", "imslp_search_snapshot"] if phase == "before" else ["imslp_search_preflight"]
    assert [x["endpoint"].split("/")[-1] for x in last] == calls * 17
    assert all(x["status"] == "200" and x["colo"] == "IAD" for x in last)
    pg = {k: {x["rpc"]: x for x in data(k + "-stats")} for k in ("start", "end")}
    expected = {"rate_limit", "search_snapshot"} if phase == "before" else {"search_preflight"}
    sql_ms = 0
    for name, end in pg["end"].items():
        begin = pg["start"][name]
        n = int(end["calls"]) - int(begin["calls"])
        assert n == (17 if name in expected else 0)
        sql_ms += end["exec_sum_ms"] - begin["exec_sum_ms"]
    print("calls, mean SQL / origin", len(last), round(sql_ms / 17, 2), round(sum(int(x["ms"]) for x in last) / 17, 2))
    print("mean handler database spans", round(mean(sum(v for k, v in x["spans"].items() if k != "mw_search") for x in active), 2))

    imports = [x for x in matched if x["tag"].startswith("add ")]
    saves = [x for x in handlers if x["fn"] == "imslp-download" and x["spans"]]
    pdf = [x for x in data("api") if x["endpoint"] == "PDF"]
    assert len(imports) == len(saves) == len(pdf) == len(data("ledger")) == 3
    assert all(x["status"] == "200" for x in pdf)
    for i, (x, d, save_row) in enumerate(zip(imports, data("ledger"), saves)):
        check_doc(d, i)
        assert x["id"] == d["id"] and x["i"] == i
        assert save_row["status"] == 200 and save_row["cacheHit"] and save_row["licenseHit"]
        assert save_row["byteLength"] == d["size"]
        assert phase == "before" or x["sameFirstImage"]
        checks = [h for h in path if x["at"][:-1] < h["timestamp"] < x["back"]["at"][:-1]]
        assert [h["endpoint"].split("/")[-1] for h in checks] == [
            "check_edge_rate_limit", "user", "can_import_imslp", "imslp_import_preflight",
            "documents", "documents", "storage-sign"]
        assert checks[4]["status"] == "201" and checks[5]["method"] == "PATCH"
        j = x["content"].index(1)
        lo = x["shots"][j - 1][0] if j else 0
        hi = x["shots"][j][1]
        adds.append(dict(phase=phase, scan=NAMES[i], handler=save_row["totalMs"],
                         created=round(ms(d["created_at"]) - ms(x["at"])), sign=int(checks[-1]["ms"]),
                         viewerLo=x["bounds"]["viewer"][0], viewerHi=x["bounds"]["viewer"][1],
                         pdfOrigin=int(pdf[i]["ms"]), canvasHi=x["bounds"]["canvas"][1], visibleLo=lo,
                         visibleHi=hi, back=x["back"]["visibleUpper"], reload=x["reload"]["visibleUpper"]))
    for k in list(adds[-1])[2:]:
        stats("add " + k, [x[k] for x in adds[-3:]])
    clean, = data("cleanup")
    assert clean["remaining_docs"] == clean["remaining_objects"] == 0
    return [(x["tag"], x.get("info"), x.get("publisher"), x.get("edition"), x.get("thinkMs")) for x in matched]


def placement(phase, version):
    name = "placement-" + phase
    rows = stream(name)
    logs = read(name + "-edge")
    handlers = read(name + "-handler")
    assert len(rows) == len(logs) == len(handlers) == 20
    assert all(x["status"] == 200 and x["fn"] == "imslp-search" for x in handlers)
    assert handlers[1]["coldStart"]
    assert all(r["version"] == version and r["status"] == "200" for r in logs)
    assert Counter(r["region"] for r in rows) == Counter(r["region"] for r in logs)
    for client, edge, handler in zip(rows, logs, handlers):
        assert client["region"] == edge["region"] == ("us-east-1" if client["route"] == "auto" else "us-west-2")
        assert abs(handler["totalMs"] - float(client["timing"].split("total;dur=")[1])) < 3
    for a, b in zip(rows[::2], rows[1::2]):
        assert (a["sha"], a["q"]) == (b["sha"], b["q"])
        assert a["status"] == b["status"] == 200 and a["route"] != b["route"]
    for region in ("us-east-1", "us-west-2"):
        items = [r for r in rows if r["region"] == region]
        assert len(items) == 10
        stats(phase + " " + region, [x["clientMs"] for x in items])
        stats("handler", [float(x["timing"].split("total;dur=")[1]) for x in items])
    return [(x["q"], x["sha"]) for x in rows]


def local(version, candidate):
    blocks = {}
    for r in stream("paired" + version):
        blocks.setdefault(r["start"], []).append(r)
    pages = list(blocks.values())
    offset = 4 if version == "14" else 0
    order = [[1, 0, 2], [2, 1, 0], [0, 2, 1], [2, 0, 1]]
    control = "index-DtSHTsra.js"
    for j, events in enumerate(pages):
        boot, = [r for r in events if r.get("event") == "boot"]
        assert boot["size"] == [1869, 1038] and not boot["sw"]
        arm = "ABBA"[j % 4]
        assert boot["bundle"] == (candidate if arm == "B" else control)
        marks = {}
        for x in events:
            if "mark" in x:
                marks.setdefault(x["mark"], []).append(x["at"])
        if offset <= j < offset + 16:
            assert len(marks["viewer-mount"]) == len(marks["pdf-page1-painted"]) == 3
            for k, i in enumerate(order[(j-offset)//4]):
                begin = marks["viewer-mount"][k]
                paint = marks["pdf-page1-painted"][k]
                assert begin < paint < (marks["viewer-mount"] + [float("inf")])[k+1]
                opens.append(dict(version=version, arm=arm, block=j, position=k+1, scan=NAMES[i],
                                  mountToPaint=round(paint-begin, 1), raster=round(paint-marks["pdf-sizes-ready"][k], 1)))
        if "imslp-add-click" in marks:
            doc = ledger[len(created)]
            i = ([0, 1, 2] + [1]*4 + [0]*4 + [2]*4)[len(created)]
            check_doc(doc, i)
            begin, = marks["imslp-add-click"]
            assert abs(ms(doc["created_at"])-boot["start"]-begin) < 3000
            times = [marks[m][0] for m in ("imslp-fetch-doc-done", "viewer-mount", "pdf-sizes-ready", "pdf-page1-painted")]
            assert begin <= times[0] <= times[1] <= times[2] <= times[3]
            created.append(dict(version=version, arm=arm, block=j, scan=NAMES[i], confirmed=round(times[0]-begin, 1),
                                mountToPaint=round(times[3]-times[1], 1), raster=round(times[3]-times[2], 1),
                                addToPaint=round(times[3]-begin, 1)))
    for arm in "AB":
        print("\nLOCAL", version, arm)
        a = [r for r in opens if r["version"] == version and r["arm"] == arm]
        assert len(a) == 24
        for name in ["all", *NAMES]:
            stats(name, [r["mountToPaint"] for r in a if name == "all" or r["scan"] == name])
        if version == "15":
            b = [r for r in created if r["version"] == version and r["arm"] == arm]
            assert len(b) == 6
            for key in ("confirmed", "mountToPaint", "raster", "addToPaint"):
                stats(key, [r[key] for r in b])
            stats("omit first pair", [r["addToPaint"] for r in b[1:]])


if __name__ == "__main__":
    release = read("search-release")
    routine, = release["sql"]
    assert routine["version"] == "20261229120100" and routine["service_role"]
    assert not any(routine[key] for key in ("anon", "authenticated", "security_definer"))
    assert all(release["localVisual"]["sameBytes"])
    scans = read("search-before-ledger")
    mixed, adds, opens, created = [], [], [], []
    before = hosted("before", "156")
    after = hosted("after", "157")
    assert before == after
    baseline = placement("control", "156")
    current = placement("new", "157")
    print("same response across builds", sum(a == b for a, b in zip(baseline, current)), "of 20")
    ledger = read("canvas-ledger")
    local("14", "index-D9LcPn-a.js")
    local("15", "index-CTU1OJ4j.js")
    clean = read("canvas-cleanup")
    assert clean["remaining_docs"] == clean["remaining_objects"] == 0
    assert clean["fixture_docs"] == 112 and clean["shared_originals"] == 3
    assert len(ids) == 21 and len(ledger) == len(created) == clean["verified"] == 15
    for name, entries in (("search-mixed", mixed), ("search-adds", adds), ("canvas-opens", opens), ("canvas-imports", created)):
        save(name, entries)
