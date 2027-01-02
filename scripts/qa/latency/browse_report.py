"""Offline verification of the signed-in dev filter-only browse comparison."""

import csv
import json
from datetime import datetime
from math import ceil
from pathlib import Path
from statistics import median

if not __debug__:
    raise SystemExit("Run with assertions enabled")

ROOT = Path(__file__).resolve().parents[3] / "docs/performance/raw/browse"


def read(name):
    return json.loads((ROOT / f"{name}.json").read_text())


def write(name, rows):
    with (ROOT / f"{name}.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def parse(phase):
    data = read(phase)
    assert data["project"] == "qdbnlrgylelelvwbkvnm"
    assert data["viewport"] == [2056, 1142, 2]
    assert data["entry"].startswith("/assets/index-")
    rows = []
    # Disjoint UTC windows, one completed app action per request.
    start = [datetime.fromisoformat(data["date"] + "T" + r[1]) for r in data["browser"]]
    assert len(set(start)) == len(start) == 20 and start == sorted(start)
    for i, raw in enumerate(data["browser"]):
        row = dict(zip(data["columns"], raw, strict=True))
        assert 0 < row["command"] <= row["upper"] and row["total"] > 0
        assert 0 <= row["lower"] < row["upper"]
        assert row["listed"] == min(
            row["total"], 200 if row["case"] == "Baroque page 2" else 100
        )
        assert bool(row["more"]) == (row["listed"] < row["total"])

        def events(key, case=i, upper=row["upper"]):
            result = []
            for event in data[key]:
                ts = datetime.fromisoformat(event["timestamp"])
                if start[case] <= ts and (
                    case + 1 == len(start) or ts < start[case + 1]
                ):
                    assert (ts - start[case]).total_seconds() * 1000 <= upper + 200, (
                        case,
                        key,
                        ts,
                    )
                    result.append(event)
            return result

        (gateway,) = events("gateway")
        (handler,) = events("handler")
        assert gateway["status"] == "200" and gateway["region"] == "us-west-2"
        assert gateway["version"] == "160" and int(gateway["ms"]) > 0
        assert handler["ms"] >= handler["browse"] > 0
        rpc = events("rpc")
        assert all(e["status"] == "200" for e in rpc)
        rpc_ms = {e["path"].split("/")[-1]: int(e["ms"]) for e in rpc}
        assert len(rpc_ms) == len(rpc)
        rows.append(
            {
                "phase": phase,
                **row,
                "version": gateway["version"],
                "gateway": int(gateway["ms"]),
                "cold": handler["cold"],
                "handler": handler["ms"],
                "rate": handler["rate"],
                "browse": handler["browse"],
                "readiness": rpc_ms.get("imslp_index_ready", ""),
                "works": rpc_ms.get("imslp_browse_works", ""),
            }
        )
    assert len(rows) == len(data["gateway"]) == len(data["handler"])
    assert sum(
        int(row[k] != "") for row in rows for k in ("readiness", "works")
    ) == len(data["rpc"])
    return rows


def distribution(xs):
    ordered = sorted(xs)
    n = len(xs)
    return [
        median(xs),
        ordered[ceil(0.75 * n) - 1] if n >= 10 else None,
        ordered[ceil(0.95 * n) - 1] if n >= 20 else None,
        max(xs),
    ]


def main():
    before, after = parse("before"), parse("after")
    assert len({x["case"] for x in before}) == 20
    pairs = []
    for a, b in zip(before, after, strict=True):
        for key in ("case", "version", "order", "listed", "total", "more"):
            assert a[key] == b[key], (a["case"], key, a[key], b[key])
        pairs.append(
            {
                "case": a["case"],
                "listed": a["listed"],
                "total": a["total"],
                "order": a["order"],
                "earlier": b["upper"] < a["lower"],
                "later": b["lower"] > a["upper"],
                **{
                    p + k.title(): r[k]
                    for p, r in (("before", a), ("after", b))
                    for k in ("lower", "upper", "gateway", "browse", "works")
                },
            }
        )
    summary = []
    for metric in (
        "lower",
        "upper",
        "command",
        "gateway",
        "handler",
        "browse",
        "readiness",
        "works",
        "rate",
    ):
        matched = [
            (a[metric], b[metric])
            for a, b in zip(before, after, strict=True)
            if a[metric] != "" and b[metric] != ""
        ]
        left, right = zip(*matched, strict=True)
        for stat, a, b in zip(
            ("median", "p75", "p95", "max"),
            distribution(left),
            distribution(right),
            strict=True,
        ):
            if a is None:
                continue
            summary.append(
                {
                    "metric": metric,
                    "stat": stat,
                    "n": len(left),
                    "before": round(a, 3),
                    "after": round(b, 3),
                    "saved": round(a - b, 3),
                    "ratio": round(a / b, 3) if b else "",
                }
            )
    proof = (ROOT / "local-equivalence.txt").read_text().splitlines()
    assert len(proof) == 73 and all(s.endswith("|t") for s in proof[1:])
    release = read("release")
    assert release["base"] == "dev" and release["project"] == read("before")["project"]
    assert release["after"]["recorded"] == 1 and release["before"]["recorded"] == 0
    assert release["after"]["body_md5"] == proof[0] != release["before"]["body_md5"]
    for phase in ("before", "after"):
        state = release[phase]
        assert state["body_md5"] == release["catalog" + phase.title()]["body_md5"]
        assert state["service_access"] and state["definer"]
        assert not state["anon_access"] and not state["authenticated_access"]
    for key in ("works", "titles", "piano", "romantic"):
        assert release["catalogBefore"][key] == release["catalogAfter"][key]
    assert read("after")["entry"] == read("before")["entry"]
    write("measurements", before + after)
    write("pairs", pairs)
    write("summary", summary)
    dashboard = ROOT.parents[1] / "dashboard.html"
    marker = '<script type="application/json" id="browse-data">'
    head, fragment = dashboard.read_text().split(marker)
    _, tail = fragment.split("</script>", 1)
    payload = json.dumps(pairs, ensure_ascii=False).replace("<", "\\u003c")
    dashboard.write_text(head + marker + payload + "</script>" + tail)
    print(
        "Verified 20 pairs.",
        sum(r["earlier"] for r in pairs),
        "earlier,",
        sum(r["later"] for r in pairs),
        "later.",
    )
    print(
        "Cold handlers", sum(x["cold"] for x in before), sum(x["cold"] for x in after)
    )


if __name__ == "__main__":
    main()
