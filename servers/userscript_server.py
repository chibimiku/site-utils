#!/usr/bin/env python3
"""Local static file server for Tampermonkey userscripts.

Serves top-level .user.js files from scripts/ over HTTP for Tampermonkey:

    Install : http://127.0.0.1:8766/goofish-bought-collector.user.js

Usage:
    python servers/userscript_server.py            # default port 8766
    python servers/userscript_server.py --port 3080  # existing metadata URLs

Both /<filename> and /userscripts/<filename> are supported.
"""
import argparse
import sys
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent / "scripts"


class Handler(SimpleHTTPRequestHandler):
    def send_head(self):
        path = urlsplit(self.path).path.removeprefix("/userscripts/")
        filename = unquote(path.removeprefix("/"))
        if not filename.endswith(".user.js") or any(c in filename for c in "/\\:\x00"):
            self.send_error(404)
            return None

        script = ROOT / filename
        if script.resolve().parent != ROOT or not script.is_file():
            self.send_error(404)
            return None

        self.path = "/" + path.removeprefix("/")
        return super().send_head()

    def end_headers(self):
        # no caching: Tampermonkey must always fetch the latest version
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def guess_type(self, path):
        if path.endswith(".user.js"):
            return "application/javascript; charset=utf-8"
        return super().guess_type(path)

    def log_message(self, fmt, *args):
        sys.stdout.write("[userscript-server] %s - %s\n" % (self.address_string(), fmt % args))


def main():
    parser = argparse.ArgumentParser(description="Serve scripts/ for Tampermonkey install/update")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()

    print("  Serving : %s" % ROOT)
    print("  URL     : http://%s:%d/" % (args.host, args.port))
    print("  Install : http://%s:%d/userscripts/goofish-bought-collector.user.js" % (args.host, args.port))
    print("  (Ctrl+C to stop)")
    print()

    # Browsers may open idle speculative connections. One idle socket must not
    # block Tampermonkey installs and updates in other tabs.
    server = ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=str(ROOT)))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
