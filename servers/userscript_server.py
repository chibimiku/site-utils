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
import html
import re
import sys
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent / "scripts"
META_RE = re.compile(r"^//\s*@(name|version|description)\s+(.+?)\s*$")


def read_metadata(script):
    metadata = {}
    with script.open("r", encoding="utf-8", errors="replace") as handle:
        for _ in range(60):
            line = handle.readline()
            if not line:
                break
            match = META_RE.match(line)
            if match and match.group(1) not in metadata:
                metadata[match.group(1)] = match.group(2)
    return metadata


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if urlsplit(self.path).path in ("/", "/userscripts", "/userscripts/"):
            self._send_index()
            return
        super().do_GET()

    def _send_index(self):
        cards = []
        for script in sorted(ROOT.glob("*.user.js"), key=lambda path: path.name.lower()):
            metadata = read_metadata(script)
            name = metadata.get("name", script.name)
            version = metadata.get("version", "")
            description = metadata.get("description", "")
            href = "/userscripts/" + quote(script.name, safe="")
            meta = [f"<code>{html.escape(script.name)}</code>"]
            if version:
                meta.insert(0, f"版本 {html.escape(version)}")
            cards.append(
                '  <article class="card"><div>'
                f'<h2>{html.escape(name)}</h2>'
                f'<p class="meta">{" · ".join(meta)}</p>'
                f'<p class="desc">{html.escape(description)}</p>'
                '</div>'
                f'<a class="btn" href="{html.escape(href)}" target="_blank" '
                'rel="noreferrer">安装</a></article>'
            )

        body = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>site-utils · Firefox 安装</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, "Microsoft YaHei", sans-serif; }
  body { max-width: 920px; margin: 0 auto; padding: 32px 20px 56px; line-height: 1.55; }
  h1 { margin-bottom: 4px; }
  .lead { opacity: .78; margin-top: 0; }
  .notice { padding: 12px 14px; border: 1px solid #8886; border-radius: 10px; margin: 20px 0 24px; }
  .card { display: flex; gap: 18px; align-items: center; justify-content: space-between; padding: 14px 0; border-top: 1px solid #8884; }
  .card h2 { font-size: 1.05rem; margin: 0 0 3px; }
  .meta { margin: 0; font-size: .85rem; opacity: .72; }
  .desc { margin: 5px 0 0; font-size: .9rem; }
  .btn { flex: 0 0 auto; text-decoration: none; border: 1px solid #8888; border-radius: 8px; padding: 8px 18px; font-weight: 600; }
  .btn:hover { background: #8882; }
  code { font-size: .85em; }
</style>
</head>
<body>
<h1>site-utils · Firefox 安装页</h1>
<p class="lead">本地安装服务：<code>127.0.0.1:3080</code> · 脚本目录：<code>scripts/</code></p>
<div class="notice">先确认 Firefox 已启用 <strong>Tampermonkey</strong>。点击每个脚本的“安装”，在 Tampermonkey 页面确认即可。已安装同名脚本时，按页面提示更新。</div>
""" + "\n".join(cards) + "\n</body>\n</html>\n"
        payload = body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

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
