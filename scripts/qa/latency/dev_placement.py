"""Read-only public dev search comparison. Run only in an authorized dev window."""

import hashlib
import json
import sys
import time
from datetime import datetime, timezone
from urllib.request import HTTPRedirectHandler, Request, build_opener

HOST = "https://qdbnlrgylelelvwbkvnm.supabase.co/functions/v1/imslp-search"
QUERIES = [
    "sonata", "Bach", "Chopin", "Beethoven", "nocturne", "Mozart",
    "Schumann", "Brahms", "Liszt", "Chopin nocturne",
]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("Unexpected redirect")


def compare(key):
    if not key:
        raise SystemExit("Missing dev public client key on stdin")
    opener = build_opener(NoRedirect)
    headers = {"apikey": key, "Authorization": "Bearer " + key, "Content-Type": "application/json"}
    for i, q in enumerate(QUERIES):
        digest = None
        routes = ["auto", "us-west-2"]
        for route in (routes if i % 2 == 0 else routes[::-1]):
            body = json.dumps(dict(q=q, filters={"instruments": ["piano"]}, limit=100, offset=0)).encode()
            url = HOST + ("?forceFunctionRegion=us-west-2" if route != "auto" else "")
            req = Request(url, data=body, headers=headers)
            when = datetime.now(timezone.utc).isoformat()
            start = time.perf_counter()
            with opener.open(req, timeout=15) as res:
                data = json.load(res)
                elapsed = round((time.perf_counter() - start) * 1000, 1)
                sha = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
                row = dict(at=when, q=q, route=route, region=res.headers.get("x-sb-edge-region"),
                           status=res.status, timing=res.headers.get("Server-Timing"),
                           clientMs=elapsed, n=len(data["results"]), sha=sha)
                print(json.dumps(row), flush=True)
                if digest and sha != digest:
                    raise SystemExit("Comparison changed")
                digest = sha
            time.sleep(1.4)


if __name__ == "__main__":
    compare(sys.stdin.readline().strip())
