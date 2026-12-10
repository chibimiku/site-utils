#!/usr/bin/env python3
"""Local debug collector for the "Pixiv Auto Like" userscript.

The userscript POSTs structured diagnostic events here (via GM_xmlhttpRequest,
so the HTTPS pixiv page can still reach a plain http://127.0.0.1 endpoint).
Everything is written as plain files under:

    debug/pixiv-live-like/collector/
        events.jsonl        append-only event stream (one JSON per line, easy to tail/grep)
        latest.json         rolling per-session snapshot (last N events per session)
        sheets/*.jpg        contact sheets the model was shown (so you can look at them)

Why files: an AI assistant (or you) can just read them from disk, no browser needed.

Usage:
    python servers/pixiv_debug_server.py                 # default http://127.0.0.1:8799
    python servers/pixiv_debug_server.py --port 8801

Endpoints:
    GET  /                 tiny status page (sessions, event count, sheets)
    GET  /health           {"ok": true, ...}
    GET  /latest           the rolling snapshot (same bytes as latest.json)
    GET  /events?lines=N   tail of events.jsonl (default 200)
    POST /debug            {"session": "...", "tab": "...", "events": [ ... ]}
    POST /sheet            {"session": "...", "name": "p1-1", "dataUrl": "data:image/jpeg;base64,..."}
    POST /clear            wipe events.jsonl + latest.json (sheets are kept)
"""
import argparse
import base64
import json
import re
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

ROOT = Path(__file__).resolve().parent.parent / "debug" / "pixiv-live-like" / "collector"
EVENTS_PATH = ROOT / "events.jsonl"
LATEST_PATH = ROOT / "latest.json"
SHEETS_DIR = ROOT / "sheets"

MAX_EVENTS_PER_SESSION = 500
MAX_SESSIONS = 8
MAX_EVENT_BYTES = 24 * 1024      # single event payload cap
MAX_BODY_BYTES = 32 * 1024 * 1024

_lock = threading.Lock()


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def ensure_dirs():
    ROOT.mkdir(parents=True, exist_ok=True)
    SHEETS_DIR.mkdir(parents=True, exist_ok=True)


def load_latest():
    try:
        with LATEST_PATH.open("r", encoding="utf-8") as f:
            obj = json.load(f)
            if isinstance(obj, dict):
                obj.setdefault("sessions", {})
                obj.setdefault("sheets", [])
                return obj
    except Exception:
        pass
    return {"createdAt": now_iso(), "updatedAt": None, "sessions": {}, "sheets": []}


def save_latest(obj):
    tmp = LATEST_PATH.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    tmp.replace(LATEST_PATH)


def append_events(session, tab, events):
    """Append raw events to events.jsonl and fold them into latest.json."""
    lines = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        rec = dict(ev)
        rec.setdefault("session", session)
        rec.setdefault("tab", tab)
        rec["receivedAt"] = now_iso()
        blob = json.dumps(rec, ensure_ascii=False)
        if len(blob) > MAX_EVENT_BYTES:
            rec["data"] = {"_truncated": "事件超过 %d KB，已丢弃 data" % (MAX_EVENT_BYTES // 1024)}
            blob = json.dumps(rec, ensure_ascii=False)
        lines.append(blob + "\n")
    if not lines:
        return 0
    with EVENTS_PATH.open("a", encoding="utf-8") as f:
        f.writelines(lines)

    latest = load_latest()
    sess = latest["sessions"].setdefault(session or "unknown", {
        "firstSeen": now_iso(), "count": 0, "events": [],
    })
    sess["tab"] = tab or sess.get("tab")
    sess["lastSeen"] = now_iso()
    sess["count"] = sess.get("count", 0) + len(lines)
    sess["events"].extend(json.loads(x) for x in lines)
    if len(sess["events"]) > MAX_EVENTS_PER_SESSION:
        sess["events"] = sess["events"][-MAX_EVENTS_PER_SESSION:]
    # 只保留最近的若干会话
    if len(latest["sessions"]) > MAX_SESSIONS:
        order = sorted(latest["sessions"].items(), key=lambda kv: kv[1].get("lastSeen") or "")
        for k, _ in order[: len(latest["sessions"]) - MAX_SESSIONS]:
            latest["sessions"].pop(k, None)
    latest["updatedAt"] = now_iso()
    save_latest(latest)
    return len(lines)


DATA_URL_RE = re.compile(r"^data:(image/[a-z+]+);base64,(.+)$", re.S)


def save_sheet(session, name, data_url):
    m = DATA_URL_RE.match((data_url or "").strip())
    if not m:
        raise ValueError("dataUrl 不是 base64 图片")
    mime, b64 = m.group(1), m.group(2)
    ext = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}.get(mime, ".bin")
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(name or "sheet"))[:60]
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = SHEETS_DIR / ("%s_%s%s" % (stamp, safe, ext))
    data = base64.b64decode(b64)
    path.write_bytes(data)

    latest = load_latest()
    latest["sheets"].append({
        "file": "sheets/%s" % path.name,
        "name": name,
        "session": session,
        "bytes": len(data),
        "at": now_iso(),
    })
    latest["sheets"] = latest["sheets"][-40:]
    latest["updatedAt"] = now_iso()
    save_latest(latest)
    return path, len(data)


def clear_all():
    with _lock:
        if EVENTS_PATH.exists():
            EVENTS_PATH.write_text("", encoding="utf-8")
        save_latest({"createdAt": now_iso(), "updatedAt": now_iso(), "sessions": {}, "sheets": []})


def count_events():
    try:
        with EVENTS_PATH.open("r", encoding="utf-8", errors="replace") as f:
            return sum(1 for _ in f)
    except Exception:
        return 0


def tail_events(n):
    try:
        with EVENTS_PATH.open("r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
        return "".join(lines[-n:])
    except Exception:
        return ""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PixivDebugCollector/1.0"

    # ---------- helpers ----------
    def _send(self, code, body: bytes, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _read_body(self):
        """支持 Content-Length 和 chunked 两种请求体；读不干净就关连接，避免 keep-alive 串包。"""
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        try:
            if "chunked" in te:
                chunks = []
                total = 0
                while True:
                    line = self.rfile.readline(65536).strip()
                    if not line:
                        break
                    try:
                        size = int(line.split(b";")[0], 16)
                    except ValueError:
                        raise ValueError("chunked 长度解析失败")
                    if size == 0:
                        while True:                     # 吃掉 trailer
                            trailer = self.rfile.readline(65536)
                            if trailer in (b"\r\n", b"\n", b""):
                                break
                        break
                    total += size
                    if total > MAX_BODY_BYTES:
                        raise ValueError("body 太大")
                    chunks.append(self.rfile.read(size))
                    self.rfile.read(2)                  # chunk 后的 CRLF
                return b"".join(chunks)
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return b""
            if length > MAX_BODY_BYTES:
                raise ValueError("body 太大")
            return self.rfile.read(length)
        except Exception:
            self.close_connection = True
            raise

    def log_message(self, fmt, *args):
        sys.stdout.write("[collector] %s %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()

    def handle(self):
        # 客户端拔线是常态（脚本 8 秒超时、浏览器切页），别刷一堆 traceback 把日志淹了
        try:
            super().handle()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, TimeoutError):
            pass

    # ---------- routes ----------
    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/health":
            self._json({"ok": True, "dir": str(ROOT), "events": count_events(), "time": now_iso()})
        elif url.path == "/latest":
            self._send(200, LATEST_PATH.read_bytes() if LATEST_PATH.exists() else b"{}",
                       "application/json; charset=utf-8")
        elif url.path == "/events":
            n = int((parse_qs(url.query).get("lines") or ["200"])[0])
            self._send(200, tail_events(max(1, min(n, 5000))).encode("utf-8"), "text/plain; charset=utf-8")
        elif url.path.startswith("/sheets/"):
            name = Path(url.path[len("/sheets/"):]).name      # 只取文件名，防目录穿越
            path = SHEETS_DIR / name
            if path.is_file():
                ctype = "image/png" if name.endswith(".png") else ("image/webp" if name.endswith(".webp") else "image/jpeg")
                self._send(200, path.read_bytes(), ctype)
            else:
                self._json({"error": "sheet not found"}, 404)
        elif url.path in ("/", "/index.html"):
            self._send(200, self._index_html().encode("utf-8"), "text/html; charset=utf-8")
        else:
            self._json({"error": "not found"}, 404)

    def do_POST(self):
        url = urlparse(self.path)
        try:
            body = self._read_body()
        except ValueError as e:
            self._json({"error": str(e)}, 413)
            return
        try:
            if url.path == "/debug":
                payload = json.loads(body.decode("utf-8") or "{}")
                events = payload.get("events") or []
                with _lock:
                    n = append_events(payload.get("session"), payload.get("tab"), events)
                sys.stdout.write("[collector] +%d events from %s (total %d)\n"
                                 % (n, payload.get("session"), count_events()))
                sys.stdout.flush()
                self._json({"ok": True, "accepted": n})
            elif url.path == "/sheet":
                payload = json.loads(body.decode("utf-8") or "{}")
                with _lock:
                    path, size = save_sheet(payload.get("session"), payload.get("name"), payload.get("dataUrl"))
                sys.stdout.write("[collector] sheet saved: %s (%d bytes)\n" % (path.name, size))
                sys.stdout.flush()
                self._json({"ok": True, "file": "sheets/%s" % path.name, "bytes": size})
            elif url.path == "/clear":
                clear_all()
                sys.stdout.write("[collector] cleared\n")
                sys.stdout.flush()
                self._json({"ok": True})
            else:
                self._json({"error": "not found"}, 404)
        except Exception as e:  # 永远不要让收集端把请求挂死
            self._json({"error": "%s: %s" % (type(e).__name__, e)}, 400)

    def _index_html(self):
        latest = load_latest()
        rows = []
        for sid, s in sorted(latest["sessions"].items(), key=lambda kv: kv[1].get("lastSeen") or "", reverse=True):
            rows.append("<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>"
                        % (sid, s.get("tab") or "-", s.get("count"), s.get("lastSeen") or "-"))
        sheets = latest.get("sheets") or []
        sheet_html = "".join(
            '<li><a href="/sheets/%s">%s</a> · %s KB · %s</li>'
            % (Path(x["file"]).name, Path(x["file"]).name, round((x.get("bytes") or 0) / 1024), x.get("at"))
            for x in reversed(sheets[-20:])
        ) or "<li>（还没有拼图）</li>"
        return """<!doctype html><meta charset="utf-8"><title>Pixiv 活人感活动 · 诊断</title>
<style>body{font:14px/1.6 -apple-system,"Microsoft YaHei",sans-serif;max-width:900px;margin:32px auto;padding:0 16px;color:#222}
code{background:#f3f3f6;padding:1px 5px;border-radius:4px}table{border-collapse:collapse;width:100%}
td,th{border-bottom:1px solid #e6e6ec;padding:6px 8px;text-align:left;font-size:13px}h2{margin-top:28px}</style>
<h1>Pixiv 活人感活动 · 本地诊断收集</h1>
<p>事件总量 <b>%d</b> · 数据目录 <code>%s</code> · 更新时间 %s</p>
<p>JSON 接口：<a href="/latest">/latest</a> · <a href="/events?lines=200">/events?lines=200</a> · <a href="/health">/health</a></p>
<h2>会话</h2><table><tr><th>session</th><th>tab</th><th>事件数</th><th>最后活动</th></tr>%s</table>
<h2>拼图（模型看到的图）</h2><ul>%s</ul>
</body>""" % (count_events(), ROOT, latest.get("updatedAt") or "-", "".join(rows), sheet_html)


def main():
    try:
        sys.stdout.reconfigure(line_buffering=True)   # 后台跑时日志要能实时看到
        sys.stderr.reconfigure(line_buffering=True)
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="Pixiv Auto Like - local debug collector")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8799)
    args = parser.parse_args()

    ensure_dirs()
    if not LATEST_PATH.exists():
        save_latest({"createdAt": now_iso(), "updatedAt": None, "sessions": {}, "sheets": []})

    print("  Pixiv live-like debug collector")
    print("  data dir  : %s" % ROOT)
    print("  status    : http://%s:%d/" % (args.host, args.port))
    print("  script cfg: http://%s:%d" % (args.host, args.port))
    print("  (Ctrl+C to stop)")
    print()

    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as e:
        print("  failed to start: %s" % e)
        print("  port %d is probably taken (stale instance? check: netstat -ano | findstr %d)"
              % (args.port, args.port))
        sys.exit(1)
    server.daemon_threads = True
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    except Exception as e:
        print("  服务异常退出：%r" % (e,))
        raise
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
