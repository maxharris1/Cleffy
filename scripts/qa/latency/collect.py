"""One local, write-once export of reviewed, sanitized Chrome observations."""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs

target = Path(sys.argv[1])
if target.exists() or target.suffix != ".json":
    raise SystemExit("Choose a new .json path")
host = "127.0.0.1:58129"


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Host") != host or self.path != "/trials":
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header(
            "Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'"
        )
        self.end_headers()
        self.wfile.write(
            b'<title>Cleffy local evidence</title><form method="post"><label>Trial rows '
            b'<textarea name="rows"></textarea></label><button>Save local copy</button></form>'
        )

    def do_POST(self):
        if (
            self.path != "/trials"
            or self.headers.get("Origin") != "http://" + host
            or self.headers.get("Host") != host
        ):
            return self.send_error(403)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 1500000:
                return self.send_error(413)
            payload = parse_qs(self.rfile.read(size).decode())["rows"][0]
            rows = json.loads(payload)
            if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
                return self.send_error(400)
            if any(field in payload.lower() for field in ("token=", "authorization", "bearer ", "://")):
                return self.send_error(400)
        except (ValueError, KeyError, IndexError):
            return self.send_error(400)
        try:
            with target.open("x", encoding="utf-8") as f:
                json.dump(rows, f, ensure_ascii=False, indent=4)
                f.write("\n")
        except FileExistsError:
            return self.send_error(409)
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.end_headers()
        self.wfile.write(f"Saved {len(rows)} rows".encode())


with HTTPServer(("127.0.0.1", 58129), Handler) as server:
    server.serve_forever()
