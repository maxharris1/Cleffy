"""Reproduce the dev release summary without network access (Python 3.10+)."""

import csv
import json
from datetime import datetime
from pathlib import Path
from statistics import median

RAW = Path(__file__).resolve().parents[3] / "docs/performance/raw"


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000


def dev(phase):
    def read(suffix):
        return json.loads((RAW / f"release-{phase}{suffix}.json").read_text())

    rows = read("") + read("-repeat")
    handlers = read("-handler") + read("-repeat-handler")
    gateway = read("-edge") + read("-repeat-edge")
    api = read("-api")
    ledger = read("-ledger")
    cleanup = read("-cleanup")[0]
    assert cleanup["remaining_docs"] == cleanup["remaining_objects"] == 0
    assert len(rows) == 186 and not any(r.get("error") or "hidden" in r.get("info", []) for r in rows)
    assert all(r["status"] == "200" for r in gateway)
    assert all(r["status"] == "201" if r["endpoint"].endswith("documents") else r["status"] == "200" for r in api)
    print(phase, rows[0]["js"], rows[0]["at"], rows[-1]["at"])
    for fn in ("imslp-search", "imslp-work", "imslp-download"):
        posts = [r for r in gateway if r["method"] == "POST" and r["path"].endswith(fn)]
        data = [r for r in handlers if r["fn"] == fn and r["spans"]]
        assert len(posts) == len(data)
        print(fn, len(posts), "gateway", median(int(r["ms"]) for r in posts),
              "handler", median(r["totalMs"] for r in data))
        for span in sorted(set().union(*(r["spans"] for r in data))):
            values = [r["spans"][span] for r in data if span in r["spans"]]
            print(" ", span, len(values), round(median(values), 2))

    adds = [r for r in rows if r["tag"].startswith("add ")]
    docs = [r for r in api if r["endpoint"].endswith("documents")]
    pdfs = [r for r in api if r["endpoint"] == "PDF"]
    downloads = [r for r in handlers if r["fn"] == "imslp-download" and "auth" in r["spans"]]
    assert len(adds) == len(docs) == len(pdfs) == len(downloads) == len(ledger) == 6
    trials = []
    for row, doc, handler, write, storage in zip(adds, ledger, downloads, docs, pdfs):
        assert row["id"] == doc["id"] and handler["byteLength"] == doc["size"]
        assert doc["active"] and doc["original_owner"] and doc["source_license"] == "Public Domain"
        assert doc["annotation_rows"] == doc["thumb_rev"] == doc["content_rev"] == 0
        assert handler["cacheHit"] and handler["licenseHit"]
        assert row["reload"]["js"] == row["back"]["js"] == rows[0]["js"]
        assert phase == "before" or row["sameFinalImage"]
        start = timestamp(row["at"])
        assert all(0 < timestamp(r["timestamp"] + "+00:00") - start < 10000 for r in (write, storage))
        first = row["content"].index(1)
        assert first > 0  # Every trial has at least one blank sample.
        spans = handler["spans"]
        gate = sum(spans.get(k, 0) for k in ("elig_rl_del", "import_preflight", "cache_read_claim"))
        trials.append(dict(
            phase=phase, work=["Moonlight", "Bessel", "Fromont"][row["i"]],
            created=round(timestamp(doc["created_at"]) - start),
            handler=handler["totalMs"], gate=round(gate, 1), write=spans["db_doc_write"],
            origin201=int(write["ms"]), pdfOrigin=int(storage["ms"]),
            viewerLo=row["bounds"]["viewer"][0], viewer=row["bounds"]["viewer"][1],
            canvas=row["bounds"]["canvas"][1], visibleLo=row["shots"][first - 1][0],
            visible=row["shots"][first][1], back=row["back"]["visibleUpper"], reload=row["reload"]["visibleUpper"],
        ))
    print("import medians", {k: round(median(t[k] for t in trials), 2) for k in list(trials[0])[2:]})

    groups = [
        ("mixed", rows[14:48:2], "done"),
        ("first picks", [r for r in rows[:55] if r["tag"].startswith("pick ")], "add"),
        ("immediate", [r for r in rows[94:] if r.get("thinkMs") == 0], "add"),
        ("reading", [r for r in rows[94:] if r.get("thinkMs") == 650], "add"),
        ("repeat", [r for r in rows[94:] if r["tag"].startswith("fill ")], "done"),
        ("target", [r for r in rows[94:] if r["tag"].startswith("fill ")], "target"),
        ("idle Find", [r for r in rows if r["tag"] == "idle Find"], "editable"),
        ("reload Library", [r for r in rows if r["tag"] == "reload Library"], "actual"),
        ("idle Library", [r for r in rows if r["tag"] == "idle Library"], "actual"),
        ("return Library", [r for r in rows if r["tag"] in ("click Library", "key Library")], "actual"),
    ]
    for label, subset, signal in groups:
        intervals = [r["bounds"][signal] for r in subset]
        print(label, len(intervals), [median(x) for x in zip(*intervals)])
    return rows, trials, [r["sha256"] for r in ledger]


def local():
    pairs = []
    for name in ("local-search-pairs", "local-search-repeat"):
        rows = [json.loads(s) for s in (RAW / (name + ".ndjson")).read_text().splitlines()]
        assert len(rows) == 40
        for i in range(0, len(rows), 2):
            pair = {r["phase"]: r for r in rows[i:i+2]}
            a, b = pair["dev-code"], pair["candidate"]
            assert a["sha"] == b["sha"] and a["q"] == b["q"] and a["catalogOnly"] and b["catalogOnly"]
            assert a["calls"] == ["check_edge_rate_limit", "imslp_search_snapshot"]
            assert b["calls"] == ["imslp_search_preflight"]
            pairs.append((a["elapsedMs"], b["elapsedMs"]))
        print(name, [median(x) for x in zip(*pairs[-20:])])
    print("local", len(pairs), [median(x) for x in zip(*pairs)],
          "paired delta", round(median(a-b for a,b in pairs), 2), "wins", sum(a>b for a,b in pairs))


if __name__ == "__main__":
    old, a, hashes_a = dev("before")
    new, b, hashes_b = dev("after")
    assert hashes_a == hashes_b
    for r, t in zip(old, new):
        assert r["tag"] == t["tag"]
        if r["tag"].startswith(("fill ", "type ", "filter ", "pick ")):
            for key in ("info", "publisher", "edition"):
                assert r.get(key) == t.get(key), (r["tag"], key)
    with (RAW / "release-comparison.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, list(a[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(a+b)
    local()
