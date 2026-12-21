"""Loopback-only static preview. Run from repo root after a local production build."""

import json
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from itertools import cycle
from pathlib import Path

build, log, *alternate = map(Path, sys.argv[1:])
if len(alternate) > 1:
    raise ValueError("Expected build, log and optionally a second local build")

origin = "http://127.0.0.1:5173"
for root in (build, *alternate):
    assert (root / "index.html").is_file() and (root / "assets").is_dir()
    assert any("http://127.0.0.1:54421" in f.read_text() for f in root.glob("assets/*.js"))

observer = (
    Path(__file__).with_name("observe.js").read_text()
    + "\n"
    + Path(__file__).with_name("controls.js").read_text()
)


def instrument(root):
    return (
        (root / "index.html")
        .read_text()
        .replace("</head>", "<script>" + observer + "</script></head>")
        .encode()
    )


# Alternate in ABBA order on full document requests. Each observation
# uses performance.timeOrigin to join its corresponding boot and bundle.
a = instrument(build)
b = instrument(alternate[0]) if alternate else a
documents = cycle([a, b, b, a])


class Preview(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kw):
        super().__init__(*args, directory=str(build), **kw)

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.headers.get("Host") != "127.0.0.1:5173":
            return self.send_error(400)
        path = self.path.split("?")[0]
        # Do not leave a benchmarking service worker in the developer profile.
        if path == "/sw.js":
            return self.send_error(404)
        if path == "/index.html" or "." not in path:
            html = next(documents)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(html)
            return
        # Fingerprinted assets can be requested after a new navigation.
        if alternate and path.startswith("/assets/") and not Path(self.translate_path(path)).is_file():
            self.directory = str(alternate[0])
        super().do_GET()

    def do_POST(self):
        if self.path != "/observations" or self.headers.get("Origin") != origin:
            return self.send_error(403)
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size < 60000:
            return self.send_error(400)
        events = json.loads(self.rfile.read(size))
        with log.open("a") as f:
            f.write("".join(json.dumps(e) + "\n" for e in events))
        self.send_response(204)
        self.end_headers()


ThreadingHTTPServer(("127.0.0.1", 5173), Preview).serve_forever()
