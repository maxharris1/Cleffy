"""Extract only allowed server timing fields from the loopback function log."""

import json
import sys
from pathlib import Path

fields = {
    "licenseSource",
    "imageinfoBatches",
    "pdfTitles",
    "workCacheHit",
    "fn",
    "status",
    "totalMs",
    "coldStart",
    "missingCategories",
    "catalogCandidates",
    "catalogOnly",
    "cacheHit",
    "licenseHit",
    "tier",
    "byteLength",
}
for line in Path(sys.argv[1]).read_text().splitlines():
    at, marker, payload = line.partition(" [Info] ")
    if not marker or not payload.startswith("{"):
        continue
    record = json.loads(payload)
    if record.get("fn") in ("imslp-search", "imslp-work", "imslp-download"):
        values = {k: v for k, v in record.items() if k in fields}
        spans = {k: v for k, v in record.get("spans", {}).items() if isinstance(v, (int, float))}
        print(json.dumps(dict(time=at, **values, spans=spans)))
