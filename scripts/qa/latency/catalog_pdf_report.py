"""Reproduce dev coverage, rank and timing checks plus local PDF measurements. Offline only."""

import csv
import gzip
import json
from collections import defaultdict
from datetime import datetime
from hashlib import md5
from math import ceil
from pathlib import Path
from statistics import median

repo = Path(__file__).resolve().parents[3]
raw = repo / "docs/performance/raw"


def read(name):
    return json.loads((raw / (name + ".json")).read_text())


def events(name):
    return [json.loads(line) for line in (raw / (name + ".ndjson")).read_text().splitlines()]


def fingerprint(ids):
    return md5(",".join(map(str, ids)).encode()).hexdigest()


def coverage():
    proof, audit = read("catalog-coverage"), read("catalog-audit")
    assert proof["dev"] == "qdbnlrgylelelvwbkvnm"
    assert len(proof["before"]) == 5 and all(not r["state"] and not r["member_count"] and not r["staged"]
                                             for r in proof["before"])
    assert not proof["applied"][0]["missing_categories"]
    assert all(r["state"] == "ok" and not r["staged"] for r in proof["after"])
    targets = {r["cat"] for r in proof["before"]}
    ids = defaultdict(list)
    data = repo / "scripts/data"
    progress = {r["category"]: r["pages_done"] for r in json.loads((data / "imslp-works-sync.json").read_text())["categories"]}
    new = set()
    with gzip.open(data / "imslp-works-catalog.jsonl.gz", "rt") as f:
        for n, line in enumerate(f, 1):
            r = json.loads(line)
            for category in r["categories"]:
                ids[category].append(r["page_id"])
            if r["categories"] and set(r["categories"]) <= targets:
                new.add(r["page_id"])
    assert n == proof["applied"][0]["works"] == 244670
    assert set(progress) - set(ids) == {"Etudes"}
    assert len(progress) == len(audit) == proof["applied"][0]["categories"] == 64
    assert len(new) == 465 and len(proof["newIds"]) == 468
    assert set(proof["newIds"]) - new == {r["page_id"] for r in read("catalog-tags")}
    touched = {v for c in targets for v in ids[c]}
    assert len(touched) == 7353
    for r in audit:
        cat = r["cat"]
        assert r["state"] == "ok" and r["pages"] == progress[cat], cat
        assert len(ids[cat]) == r["n"] and (fingerprint(sorted(ids[cat])) if ids[cat] else None) == r["digest"], cat
    print(f"All {len(ids)} ordered membership digests agree. {sum(len(ids[c]) for c in targets)} memberships restored.")


def rankings():
    fixed = {r["query"].lower(): r for r in events("stable-cutoff")[:5]}
    checks = read("catalog-cutoff")
    assert len(checks) == 10 and checks == read("catalog-final-cutoff")
    for term, record in fixed.items():
        pair = [r for r in checks if r["term"] == term]
        assert {r["source"] for r in pair} == {"direct", "snapshot"}
        assert all(r["n"] == r["unique_count"] == 200 and r["id_digest"] == fingerprint(record["ids"]) for r in pair)
        samples = [r for r in read("catalog-ranks") if r["tag"].lower() == "fill " + term]
        assert len(samples) == 3
        assert all(r["info"][2] == record["textHash"] and r["info"][0] == len(record["page"])
                   and r["info"][3] == "visible" for r in samples)


def summary(values):
    fields = [f"{median(values):.1f}"]
    for fraction, min_n in [(0.75, 10), (0.95, 20)]:
        if len(values) >= min_n:
            fields.append(f"{sorted(values)[ceil(len(values) * fraction)-1]:.1f}")
    return " / ".join(fields)


def compare(label, a, b, bounds=False):
    def value(x):
        return median(z[1] for z in x) if bounds else median(x)

    def display(x):
        if bounds:
            return f"{median(z[0] for z in x):.1f}–" + summary([z[1] for z in x])
        return summary(x)
    print(f"| {label} | {len(a)} / {len(b)} | {display(a)} | {display(b)} | {value(a)-value(b):.1f} | {value(a)/value(b):.2f}× |")


def search():
    before, after = read("catalog-before"), read("catalog-after")
    assert len(before) == 53 and len(after) == 137
    final = read("catalog-final")
    assert len(final) == 53
    assert all(b["info"][:3] == c["info"][:3] for b,c in zip(after[1:54],final) if "done" in b["bounds"])
    def key(r):
        return r["info"][0] if r["tag"].startswith("pick ") else r["tag"]
    assert list(map(key, before)) == list(map(key, after[1:54]))
    assert list(map(key, before)) == list(map(key, final))
    for x, y in zip(before, final):
        if x["tag"].startswith("pick "):
            assert (x["publisher"], x["edition"]) == (y["publisher"], y["edition"])
    for label, prefix, subset, signal in [
        ("Popular target", "fill ", slice(4), "target"), ("Popular settled", "fill ", slice(4), "done"),
        ("Mixed settled", "fill ", slice(4, 21), "done"), ("Typed", "type ", slice(None), "done"),
        ("Open to Add", "pick ", slice(None), "add"), ("Clear", "clear", slice(None), "popular"),
        ("Filters", "filter ", slice(None), "done"),
    ]:
        compare(label, *[[r["bounds"][signal] for r in [v for v in group if v["tag"].startswith(prefix)][subset]]
                          for group in [before, final]], bounds=True)
    first = [r for r in read("catalog-after-handler") if r["fn"]=="imslp-search" and r["spans"]]
    assert len(first)==24 and sum("mw_search" in r["spans"] for r in first)==6
    compare("Mixed (initial backfill)", *[[r["bounds"]["done"] for r in group if r["tag"].startswith("fill ")][4:21]
                                           for group in (before,after)], bounds=True)
    edges, handlers = [], []
    for side, missing, calls, fallbacks in [("before", 5, 23, 23), ("final", 0, 23, 6)]:
        edge = read(f"catalog-{side}-edge")
        assert all(int(r["status"]) == 200 and r["region"] == "us-east-1" for r in edge)
        edges.append([int(r["ms"]) for r in edge if r["method"] == "POST" and r["path"].endswith("imslp-search")])
        handler = [r for r in read(f"catalog-{side}-handler") if r["fn"] == "imslp-search" and r["spans"]]
        assert len(handler) == calls == len(edges[-1])
        assert all(r["missingCategories"] == missing and r["status"] == 200 for r in handler)
        assert sum("mw_search" in r["spans"] for r in handler) == fallbacks
        handlers.append(handler)
    compare("Gateway POST", *edges)
    compare("Handler", *[[r["totalMs"] for r in rows] for rows in handlers])
    for phase in ("rl", "catalog", "mw_search"):
        compare(phase, *[[r["spans"][phase] for r in rows if phase in r["spans"]] for rows in handlers])
    for tag, signal in [("find-idle", "editable"), ("work-key", "add"), ("clear-key", "popular"),
                        ("library-reload", "actual"), ("library-revisit", "actual")]:
        samples = [r["bounds"][signal] for r in after if r["tag"] == tag]
        print(tag, len(samples), summary([s[1] for s in samples]))
    with (raw / "catalog-queries.csv").open("w", newline="") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(["action", "before_n", "after_n", "before_low", "before_high", "after_low", "after_high",
                         "after_first", "same_ordered_text"])
        for a, b in zip(before, final):
            if "done" in a["bounds"]:
                writer.writerow([a["tag"], a["info"][0], b["info"][0], *a["bounds"]["done"], *b["bounds"]["done"],
                                 b["info"][1], a["info"][2] == b["info"][2]])


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()*1000


def boots(name, height=1038):
    groups = defaultdict(list)
    for e in events(name):
        groups[e["start"]].append(e)
    for batch in groups.values():
        assert batch[0]["event"] == "boot" and not batch[0]["sw"] and batch[0]["size"] == [1869, height]
        assert all(not r.get("hidden") for r in batch)
    return list(groups.values())


def marks(group):
    return {r["mark"]:r["at"] for r in group if "mark" in r}


def imports():
    ledger, telemetry, cleanup = read("pdf-ledger"), events("pdf-telemetry"), read("pdf-cleanup")
    assert len(ledger) == len(telemetry) == len({r["id"] for r in ledger}) == cleanup["tracked"] == 37
    assert not cleanup["documents"] and not cleanup["thumbnails"] and cleanup["remaining_qa"] == 112 and cleanup["shared"]==3
    for i,(doc,log) in enumerate(zip(ledger,telemetry)):
        reference = read("dev-post-ledger")[doc["i"]]
        assert all(doc[k]==reference[k] for k in ["page_count","size","source_filename","sha256","source_license"])
        assert doc["ord"] == i+1 and doc["owner_ok"] and doc["active"] and not doc["annotation_rows"]
        assert not doc["content_rev"] and not doc["thumb_rev"] and doc["source_license"] == "Public Domain"
        assert log["cacheHit"] and log["licenseHit"] and log["byteLength"] == doc["size"] and log["status"]==200
        assert 0 < instant(log["time"])-instant(doc["created_at"]) < 500
        assert ("import_preflight" in log["spans"]) == (i>=17)
    series = []
    for n,name in enumerate(["v8control","v8candidate","v9candidate"]):
        run=[]
        for g in boots(name):
            clicks = [r for r in g if r.get("event")=="add"]
            if not clicks:
                continue
            assert len(clicks)==1
            click=clicks[0]["at"]
            i=7+10*n+len(run)
            doc,log=ledger[i],telemetry[i]
            assert doc["i"] == [0,1,2,0,2,0,1,0,1,2][len(run)]
            assert g[0]["bundle"]==["index-Dahb0PUz.js","index-C9pr1Vue.js","index-Cc1yP_V7.js"][n]
            m=marks(g)
            f=next(r for r in g if r.get("endpoint")=="imslp-download")
            assert f["status"]==200 and abs(f["at"]+f["ms"]+f["start"]-instant(log["time"])) < 50
            storage=next(r for r in g if r.get("endpoint")=="scores" and r["status"]==200 and r["at"]>=click)
            back=next(r for r in g if r.get("event")=="library" and r["at"]>click)
            assert back["at"]>m["pdf-page1-painted"] and m["imslp-edge-done"] < m["viewer-mount"] < m["pdf-page1-painted"]
            t=log["spans"]
            record=dict(run=name, id=doc["id"], edition=doc["i"], first=not run, cold=log["coldStart"],
                        row=instant(doc["created_at"])-click-f["start"],confirmed=m["imslp-edge-done"]-click,
                        handler=log["totalMs"],auth=t["auth"],checks=t["elig_rl_del"]+t.get("cache_read_claim",0)+t.get("import_preflight",0),
                        write=t["db_doc_write"], storage=storage["ms"], storage_done=storage["ms"]+storage["at"]-click,
                        viewer=m["viewer-mount"]-click,sized=m["pdf-sizes-ready"]-click,
                        raster=m["pdf-page1-painted"]-m["pdf-sizes-ready"],paint=m["pdf-page1-painted"]-click,
                        return_titles=back["titles"],return_covers=back["covers"])
            assert 0 < record["row"] < record["confirmed"]
            run.append({k:round(v,1) if isinstance(v,float) else v for k,v in record.items()})
        assert len(run)==10 and not any(r["cold"] for r in run[1:])
        series.append(run)
    with (raw/"pdf-imports.csv").open("w",newline="") as f:
        writer=csv.DictWriter(f,fieldnames=series[0][0],lineterminator="\n")
        writer.writeheader()
        for run in series:
            writer.writerows(run)
    for k in ["row","confirmed","handler","auth","checks","write","storage","storage_done","viewer","sized","raster","paint","return_titles","return_covers"]:
        compare(k,*[[r[k] for r in series[i][1:]] for i in [0,2]])
    for i in range(3):
        compare(f"Edition {i}",*[[r["paint"] for r in series[j][1:] if r["edition"]==i] for j in (0,2)])
    for r in series:
        print(r[0]["run"],"all", summary([e["paint"] for e in r]), "warm",summary([e["paint"] for e in r[1:]]))


def opens():
    trials=[]
    for name in ["v7probe","pdf-abba"]:
        rows=boots(name)[:12]
        by_edition=defaultdict(list)
        for j,g in enumerate(rows):
            b = int(j%4 in (1,2))
            assert g[0]["bundle"] == (("index-JEm9Ri0o.js" if name=="v7probe" else "index-Cc1yP_V7.js") if b else "index-Dahb0PUz.js")
            mounted=[r["at"] for r in g if r.get("mark")=="viewer-mount"]
            paint=[r["at"] for r in g if r.get("mark")=="pdf-page1-painted"]
            assert len(mounted)==len(paint)==3
            for i,start,end in zip(((1,0,2),(2,1,0),(0,2,1))[j//4],mounted,paint):
                assert start<end
                by_edition[b,i].append(round(end-start,1))
                trials.append([name,j+1,b,i,g[0]["bundle"],g[0]["start"],start,end,round(end-start,1)])
        for i in range(3):
            compare(f"{name} {i}",by_edition[0,i],by_edition[1,i])
        compare(f"{name} combined", *[sum([by_edition[b,i] for i in range(3)],[]) for b in (0,1)])
    with (raw/"pdf-opens.csv").open("w",newline="") as f:
        writer=csv.writer(f,lineterminator="\n")
        writer.writerow(["run","boot","candidate","edition","bundle","time_origin","mount","paint","elapsed"])
        writer.writerows(trials)


def cover_check():
    ledger = read("pdf-cover-ledger")
    server = events("pdf-cover-telemetry")
    cleanup = read("pdf-cover-cleanup")
    assert cleanup["tracked"] == len(ledger) == len(server) == 12
    assert cleanup["remaining_qa"] == 112 and cleanup["shared"] == 3
    assert not cleanup["documents"] and not cleanup["thumbnails"]
    assert len({d["id"] for d in ledger + read("pdf-ledger")}) == 49
    groups = [g for g in boots("pdf-covers", 1089) if any(r.get("event") == "add" for r in g)]
    assert len(groups) == 12
    measurements = defaultdict(list)
    for j, (d, log, g) in enumerate(zip(ledger, server, groups)):
        arm = int(j % 4 in (1, 2))
        ref = read("dev-post-ledger")[j // 4]
        assert d["owner_ok"] and not d["annotation_rows"] and d["i"] == j // 4 and d["active"]
        assert all(d[k] == ref[k] for k in ["sha256", "source_filename", "source_license", "size", "page_count"])
        assert log["byteLength"] == d["size"] and "import_preflight" in log["spans"] and log["licenseHit"] and log["cacheHit"]
        assert 0 < instant(log["time"]) - instant(d["created_at"]) < 500
        assert d["bundle"] == g[0]["bundle"] == ["index-Dahb0PUz.js", "index-Cc1yP_V7.js"][arm]
        add = next(r["at"] for r in g if r.get("event") == "add")
        back = next(r for r in g if r.get("event") == "library")
        for key in ["titles", "covers", "allRows"]:
            measurements[arm, key].append(back[key])
        measurements[arm, "paint"].append(round(marks(g)["pdf-page1-painted"] - add, 1))
    for key in ["titles", "covers", "allRows", "paint"]:
        compare("Paired " + key, measurements[0, key], measurements[1, key])


if __name__ == "__main__":
    coverage()
    rankings()
    search()
    imports()
    opens()
    cover_check()
