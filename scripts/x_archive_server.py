"""Local archive for the X timeline userscript. Python 3.9+."""

import argparse
import errno
import html
import http.client
import json
import re
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copyfileobj
from urllib.parse import parse_qs, urlsplit


SCHEMA = """
CREATE TABLE IF NOT EXISTS feed (
    name TEXT PRIMARY KEY, anchor TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS post (
    id TEXT PRIMARY KEY, author TEXT, body TEXT, posted TEXT,
    tech INTEGER, video INTEGER, seen TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS asset (
    id INTEGER PRIMARY KEY, post_id TEXT, url TEXT, kind TEXT,
    state TEXT DEFAULT 'queued', filename TEXT, error TEXT, UNIQUE(post_id,url));
CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY, feed TEXT, message TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS media_rating (
    asset_id INTEGER PRIMARY KEY, adult REAL, suggestive REAL, illustration REAL, error TEXT,
    sampled_frames INTEGER);
CREATE TABLE IF NOT EXISTS manual_rating (
    post_id TEXT PRIMARY KEY, rating TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_html (
    post_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS preferences (
    name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS asset_post_id ON asset(post_id);
"""
FORMATS = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
           "image/gif": ".gif", "video/mp4": ".mp4"}
RATINGS = {"adult": "成人", "suggestive": "擦边", "general": "普通"}
FILTERS = {
    "all": ("全部", "1"),
    "adult": ("成人", "rating='adult'"),
    "suggestive": ("擦边", "rating='suggestive'"),
    "illustration": ("插画", "illustration >= 0.72"),
    "tech": ("科技", "tech"),
    "video": ("视频", "video"),
    "pending": ("待识别", "pending > 0"),
    "review": ("识别失败", "errors > 0"),
}
ADULT_TAG = re.compile(r"[#＃](?:r[- ]?18|nsfw|成人向|成人限定|成人内容)(?![a-z0-9_])", re.I)
POSTS_WITH_RATINGS = """
WITH signals AS (
    SELECT asset.post_id, max(media_rating.adult) AS adult, max(media_rating.suggestive) AS suggestive,
           max(media_rating.illustration) AS illustration,
           sum(asset.state='saved' AND (media_rating.asset_id IS NULL
               OR (asset.kind='video' AND media_rating.sampled_frames IS NULL))) AS pending,
           sum(media_rating.error IS NOT NULL) AS errors
    FROM asset LEFT JOIN media_rating ON media_rating.asset_id=asset.id
    {asset_filter} GROUP BY asset.post_id
), rated AS (
    SELECT post.*, post.rowid AS archive_order, signals.illustration, signals.pending, signals.errors,
           coalesce(manual_rating.rating, CASE
               WHEN signals.adult >= 0.72 OR adult_tag(post.body) THEN 'adult'
               WHEN signals.suggestive >= 0.72 THEN 'suggestive'
               ELSE 'general' END) AS rating,
           manual_rating.rating AS manual
    FROM post LEFT JOIN signals ON signals.post_id=post.id
    LEFT JOIN manual_rating ON manual_rating.post_id=post.id
)
"""
REPORT_POSTS = POSTS_WITH_RATINGS.format(asset_filter="")
SINGLE_POST = POSTS_WITH_RATINGS.format(asset_filter="WHERE asset.post_id=?") + "SELECT * FROM rated WHERE id=?"
PAGE_STYLE = (
    "body{font:16px/1.6 system-ui;max-width:56rem;margin:2rem auto;padding:0 1rem}"
    "article{border-top:1px solid #bbb;padding:1rem 0}p{white-space:pre-wrap;overflow-wrap:anywhere}"
    "img,video{max-width:100%;max-height:22rem;vertical-align:middle;margin:4px}"
    "small{color:#555}"
)


def post_url(post):
    return f"https://x.com/{post['author']}/status/{post['id']}"


def post_tags(post):
    tags = [RATINGS[post["rating"]]] if post["rating"] != "general" or post["manual"] else []
    if (post["illustration"] or 0) >= 0.72:
        tags.append("插画")
    if post["tech"]:
        tags.append("科技")
    if post["video"]:
        tags.append("视频")
    if post["pending"]:
        tags.append(f"{post['pending']} 个文件待识别")
    if post["errors"]:
        tags.append(f"{post['errors']} 个文件识别失败")
    return " · ".join(tags)


def render_media(post, assets, local_url, show_source=False):
    if post["video"] and not any(a["kind"] == "video" for a in assets):
        yield "<p>视频未取得直链，可回原帖查看。</p>"
    poster = next((a for a in assets if a["kind"] == "poster" and a["state"] == "saved"), None)
    for asset in assets:
        label = {"image": "图片", "poster": "视频封面", "video": "视频"}[asset["kind"]]
        if asset["state"] == "saved":
            src = html.escape(local_url(asset))
            if asset["kind"] == "video":
                cover = f" poster='{html.escape(local_url(poster))}'" if poster else ""
                yield f"<video controls preload='none'{cover} src='{src}'></video> <a href='{src}'>打开视频</a>"
            else:
                yield f"<a href='{src}'><img loading='lazy' src='{src}' alt='{label}'></a>"
        else:
            yield f" {label} · {html.escape(asset['error'] or '等待下载')} "
        if show_source:
            yield f" <small><a href='{html.escape(asset['url'])}'>原始{label}</a></small> "


def field(value, limit):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError("字段无效或过长")
    return value


def tweet_id(value):
    if not re.fullmatch(r"[0-9]{1,22}", field(value, 22)):
        raise ValueError("帖子 ID 无效")
    return value


def asset_url(url, kind):
    parts = urlsplit(field(url, 4096))
    host = "video.twimg.com" if kind == "video" else "pbs.twimg.com"
    if (kind not in ("image", "video", "poster") or parts.scheme != "https"
            or parts.netloc != host or not parts.path.startswith("/")):
        raise ValueError("媒体来源无效")
    return url


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Conflict(Exception):
    pass


class Collector:
    # Edge can throttle timers in background tabs to one wakeup per minute.
    TIMEOUT = 100

    def __init__(self, archive):
        self.archive = archive
        self.lock = threading.RLock()
        self.owner = ""
        self.feed = ""
        self.phase = ""
        self.last_seen = 0
        self.open_until = 0
        with archive.db() as db:
            rows = dict(db.execute("SELECT name,value FROM preferences WHERE name IN ('paused','auto_open')"))
            self.paused = bool(rows.get("paused", 0))
            self.auto_open = bool(rows.get("auto_open", 1))

    def expire(self, now):
        if self.owner and now - self.last_seen >= self.TIMEOUT:
            self.owner = self.feed = self.phase = ""

    def info(self):
        with self.lock:
            now = time.monotonic()
            self.expire(now)
            return dict(worker=self.owner[:8], feed=self.feed, paused=self.paused,
                        autoOpen=self.auto_open, phase=self.phase, opening=self.open_until > now,
                        age=int(now - self.last_seen) if self.owner else None)

    def pause(self, paused):
        if not isinstance(paused, bool):
            raise ValueError("暂停状态无效")
        with self.lock:
            with self.archive.db() as db:
                db.execute("INSERT OR REPLACE INTO preferences VALUES('paused',?)", (int(paused),))
            self.paused = paused
            if paused:
                self.open_until = 0
            return self.info()

    def set_auto_open(self, enabled):
        if not isinstance(enabled, bool):
            raise ValueError("挂机页自动重开状态无效")
        with self.lock:
            with self.archive.db() as db:
                db.execute("INSERT OR REPLACE INTO preferences VALUES('auto_open',?)", (int(enabled),))
            self.auto_open = enabled
            if not enabled:
                self.open_until = 0
            return self.info()

    def pulse(self, data):
        tab = field(data["tab"], 32)
        if not re.fullmatch("[0-9a-f]{32}", tab):
            raise ValueError("页面编号无效")
        feed = field(data.get("feed", ""), 180)
        phase = field(data.get("phase", ""), 100)
        with self.lock:
            now = time.monotonic()
            self.expire(now)
            launch = False
            if data.get("worker") is True and self.owner in ("", tab):
                self.owner, self.last_seen = tab, now
                self.feed, self.phase = feed, phase
                self.open_until = 0
            elif self.owner == tab:
                self.owner = self.feed = self.phase = ""
            if (not self.paused and self.auto_open and not self.owner
                    and data.get("canOpen") is True and now >= self.open_until):
                self.open_until = now + self.TIMEOUT
                launch = True
            return dict(self.info(), mine=self.owner == tab, launch=launch)

    def submit(self, data):
        with self.lock:
            self.expire(time.monotonic())
            if self.paused:
                raise Conflict("自动采集已暂停")
            if "tab" in data:
                if not self.owner or self.owner != data["tab"] or self.feed != data.get("feed"):
                    raise Conflict("挂机页已切换")
            elif self.owner:
                raise Conflict("已有挂机页，请更新油猴脚本")
            return self.archive.batch(data)


class Archive:
    def __init__(self, folder, classifier=None, classifier_status=""):
        self.folder = folder
        self.media = folder / "media"
        self.media.mkdir(parents=True, exist_ok=True)
        self.posts = folder / "posts"
        self.posts.mkdir(exist_ok=True)
        self.wake = threading.Event()
        self.rating_wake = threading.Event()
        self.html_wake = threading.Event()
        self.classifier = classifier
        self.classifier_status = classifier_status
        with self.db() as db:
            db.executescript(SCHEMA)
            db.execute("BEGIN IMMEDIATE")
            columns = {column["name"] for column in db.execute("PRAGMA table_info(media_rating)")}
            if "sampled_frames" not in columns:
                db.execute("ALTER TABLE media_rating ADD COLUMN sampled_frames INTEGER")
            existing = {path.stem for path in self.posts.glob("*.html") if path.is_file()}
            db.executemany("INSERT OR IGNORE INTO pending_html(post_id) VALUES(?)",
                           ((row["id"],) for row in db.execute("SELECT id FROM post") if row["id"] not in existing))
        self.collector = Collector(self)

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.folder / "archive.sqlite3", timeout=15)
        db.row_factory = sqlite3.Row
        db.create_function("adult_tag", 1, lambda text: int(bool(ADULT_TAG.search(text or ""))), deterministic=True)
        try:
            with db:
                yield db
        finally:
            db.close()

    def state(self, name):
        with self.db() as db:
            row = db.execute("SELECT anchor, revision FROM feed WHERE name=?", (name,)).fetchone()
            counts = dict(db.execute("SELECT state, count(*) FROM asset GROUP BY state"))
            return dict(anchor=row["anchor"] if row else "", revision=row["revision"] if row else 0,
                        posts=db.execute("SELECT count(*) FROM post").fetchone()[0], assets=counts)

    def batch(self, data):
        name = field(data["feed"], 180)
        anchor = tweet_id(data["anchor"])
        items = data["posts"]
        if not isinstance(items, list) or len(items) > 100:
            raise ValueError("批次大小无效")
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT revision FROM feed WHERE name=?", (name,)).fetchone()
            revision = row[0] if row else 0
            if revision != data["revision"]:
                raise Conflict("另一批次已更新断点，请重新开始")
            for p in items:
                pid = tweet_id(p["id"])
                author = field(p["author"], 32)
                if not re.fullmatch(r"[A-Za-z0-9_]+", author):
                    raise ValueError("账号无效")
                db.execute("""INSERT INTO post(id,author,body,posted,tech,video) VALUES(?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET tech=max(tech,excluded.tech),
                    video=max(video,excluded.video), body=CASE WHEN length(excluded.body)>length(body)
                    THEN excluded.body ELSE body END""",
                           (pid, author, field(p["text"], 50000), field(p["posted"], 64),
                            int(bool(p["tech"])), int(bool(p["video"]))))
                for a in p["assets"]:
                    db.execute("INSERT OR IGNORE INTO asset(post_id,url,kind) VALUES(?,?,?)",
                               (pid, asset_url(a["url"], a["kind"]), a["kind"]))
                db.execute("INSERT OR IGNORE INTO pending_html(post_id) VALUES(?)", (pid,))
            if data.get("keepAnchor") is True:
                saved = db.execute("SELECT anchor FROM feed WHERE name=?", (name,)).fetchone()
                if saved:
                    anchor = saved[0]
            db.execute("INSERT OR REPLACE INTO feed VALUES(?,?,?)", (name, anchor, revision + 1))
            db.execute("INSERT INTO log(feed,message) VALUES(?,?)",
                       (name, f"断点 {anchor} · 本批匹配 {len(items)} 条"))
        self.wake.set()
        self.html_wake.set()
        return {"revision": revision + 1}

    def download(self, row):
        tmp = self.media / f"{row['id']}.part"
        try:
            opener = urllib.request.build_opener(NoRedirect)
            with opener.open(row["url"], timeout=30) as response:
                mime = response.headers.get_content_type()
                if mime not in FORMATS or (mime == "video/mp4") != (row["kind"] == "video"):
                    raise ValueError(f"媒体类型异常 {mime}")
                size = 0
                with tmp.open("wb") as out:
                    while chunk := response.read(256 * 1024):
                        size += len(chunk)
                        if size > 512 * 1024 * 1024:
                            raise ValueError("单文件超过 512 MiB")
                        out.write(chunk)
                length = response.headers.get("Content-Length")
                if size == 0 or (length and int(length) != size):
                    raise ValueError("媒体数据不完整")
            filename = f"{row['post_id']}-{row['id']}{FORMATS[mime]}"
            tmp.replace(self.media / filename)
            state, error = "saved", None
        except (OSError, ValueError, EOFError, http.client.HTTPException) as exc:
            filename, state, error = None, "failed", str(exc)[:300]
        finally:
            tmp.unlink(missing_ok=True)
        with self.db() as db:
            db.execute("UPDATE asset SET filename=?,state=?,error=? WHERE id=?",
                       (filename, state, error, row["id"]))
            db.execute("INSERT OR IGNORE INTO pending_html(post_id) VALUES(?)", (row["post_id"],))
        self.html_wake.set()
        if state == "saved":
            self.rating_wake.set()

    def worker(self):
        while True:
            self.wake.clear()
            with self.db() as db:
                row = db.execute("SELECT * FROM asset WHERE state='queued' ORDER BY id LIMIT 1").fetchone()
            if row:
                self.download(row)
            else:
                self.wake.wait(30)

    def classify_next_media(self):
        with self.db() as db:
            row = db.execute("""SELECT asset.id,asset.filename,asset.kind,asset.post_id
                FROM asset LEFT JOIN media_rating ON media_rating.asset_id=asset.id
                WHERE asset.state='saved' AND (media_rating.asset_id IS NULL
                    OR (asset.kind='video' AND media_rating.sampled_frames IS NULL))
                ORDER BY asset.id LIMIT 1""").fetchone()
        if row is None:
            return False
        error = None
        try:
            scores = self.classifier.score(self.media / row["filename"], row["kind"])
        except Exception as exc:
            scores = (None, None, None, 0)
            error = str(exc)[:300] or "无法识别媒体"
        with self.db() as db:
            db.execute("""INSERT OR REPLACE INTO media_rating
                (asset_id,adult,suggestive,illustration,sampled_frames,error) VALUES(?,?,?,?,?,?)""",
                       (row["id"], *scores, error))
            db.execute("INSERT OR IGNORE INTO pending_html(post_id) VALUES(?)", (row["post_id"],))
        self.html_wake.set()
        return True

    def rating_worker(self):
        while True:
            self.rating_wake.clear()
            if not self.classify_next_media():
                self.rating_wake.wait(30)

    def set_rating(self, post_id, rating):
        if rating not in RATINGS and rating != "auto":
            raise ValueError("分类无效")
        with self.db() as db:
            if not db.execute("SELECT 1 FROM post WHERE id=?", (tweet_id(post_id),)).fetchone():
                return False
            if rating == "auto":
                db.execute("DELETE FROM manual_rating WHERE post_id=?", (post_id,))
            else:
                db.execute("INSERT OR REPLACE INTO manual_rating VALUES(?,?)", (post_id, rating))
            db.execute("INSERT OR IGNORE INTO pending_html(post_id) VALUES(?)", (post_id,))
        self.html_wake.set()
        return True

    def post_document(self, db, post_id):
        post = db.execute(SINGLE_POST, (post_id, post_id)).fetchone()
        if post is None:
            return None
        assets = list(db.execute("SELECT * FROM asset WHERE post_id=? ORDER BY id", (post_id,)))
        author = html.escape(post["author"])
        body = html.escape(post["body"])
        posted = html.escape(post["posted"]) or "未知"
        seen = html.escape(post["seen"])
        media = "".join(render_media(post, assets, lambda asset: f"../media/{asset['filename']}", show_source=True))
        tags = post_tags(post)
        return (
            "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            "<meta name='referrer' content='no-referrer'>"
            f"<title>@{author} · X 帖子归档</title><style>{PAGE_STYLE}</style></head>"
            f"<body><main><h1>@{author}</h1><p>发布时间 {posted}<br>归档时间 {seen} UTC<br>"
            f"帖子 ID {post_id}<br><a href='{html.escape(post_url(post))}'>打开 X 原帖</a></p>"
            f"<small>{tags}</small><article><p>{body}</p>{media}</article></main></body></html>"
        ).encode("utf-8")

    def export_next_post(self):
        # Hold the write transaction so concurrent updates queue another export after this snapshot.
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT post_id FROM pending_html ORDER BY rowid LIMIT 1").fetchone()
            if row is None:
                return False
            post_id = tweet_id(row["post_id"])
            content = self.post_document(db, post_id)
            if content is not None:
                path = self.posts / f"{post_id}.html"
                tmp = path.with_suffix(".tmp")
                tmp.write_bytes(content)
                tmp.replace(path)
            db.execute("DELETE FROM pending_html WHERE post_id=?", (post_id,))
        return True

    def html_worker(self):
        while True:
            self.html_wake.clear()
            try:
                if self.export_next_post():
                    continue
            except (OSError, sqlite3.Error) as exc:
                print(f"HTML 导出失败，将重试 · {exc}", file=sys.stderr, flush=True)
            self.html_wake.wait(10)

    def report(self, page, category="all"):
        esc = lambda s: html.escape(str(s))
        label, condition = FILTERS[category]
        runner = self.collector.info()
        if runner["paused"]:
            status = "全局已暂停"
        elif runner["worker"]:
            status = (f"挂机页 {runner['worker']} · {runner['feed']} · {runner['phase']} "
                      f"· {runner['age']} 秒前在线")
        elif not runner["autoOpen"]:
            status = "挂机页自动重开已关闭"
        else:
            status = "正在打开挂机页" if runner["opening"] else "等待 X 页面连接"
        with self.db() as db:
            total = db.execute(REPORT_POSTS + f"SELECT count(*) FROM rated WHERE {condition}").fetchone()[0]
            page = min(max(page, 1), max(1, (total + 49) // 50))
            result = ["<!doctype html><html lang=zh-CN><meta charset=utf-8><title>X 本地归档</title>",
                      f"<style>{PAGE_STYLE}nav{{display:flex;flex-wrap:wrap;gap:0.9rem;margin-bottom:0.5rem}}"
                      "form{display:inline}select,button{font:inherit}</style><h1>X 本地归档</h1><nav aria-label='分类'>",
                      " ".join(f"<strong>{name}</strong>" if key == category else f"<a href='/?category={key}'>{name}</a>"
                               for key, (name, _) in FILTERS.items()),
                      "</nav>", f"<p>{esc(status)} · <a href='/archive.user.js'>安装或更新油猴脚本</a></p>",
                      f"<p>{label} · 共 {total} 条帖子 · 每页 50 条</p>",
                      "<details><summary>最近 100 条采集记录（UTC）</summary><ul>"]
            for row in db.execute("SELECT * FROM log ORDER BY id DESC LIMIT 100"):
                result.append(f"<li>{esc(row['at'])} · {esc(row['feed'])} · {esc(row['message'])}</li>")
            result.append("</ul></details>")
            if self.classifier_status:
                result.append(f"<p>{esc(self.classifier_status)}</p>")
            for p in db.execute(REPORT_POSTS + f"SELECT * FROM rated WHERE {condition} "
                                "ORDER BY seen DESC,archive_order DESC LIMIT 50 OFFSET ?",
                                ((page - 1) * 50,)):
                result.append(f"<article><a href='{esc(post_url(p))}'>@{esc(p['author'])} · 原帖</a> "
                              f"<a href='/posts/{p['id']}.html'>归档 HTML</a> "
                              f"<small>{esc(p['posted'])} {post_tags(p)}</small>"
                              f"<p>{esc(p['body'])}</p>")
                assets = list(db.execute("SELECT * FROM asset WHERE post_id=? ORDER BY id", (p["id"],)))
                result.extend(render_media(p, assets, lambda asset: f"/media/{asset['id']}"))
                current = p["manual"] or "auto"
                options = "".join(f"<option value='{key}' {'selected' if current == key else ''}>{name}</option>"
                                  for key, name in [("auto", "自动"), *RATINGS.items()])
                result.append(f"<div><form method='post' action='/rating'>"
                              f"<input type='hidden' name='id' value='{p['id']}'>"
                              f"<input type='hidden' name='category' value='{category}'>"
                              f"<input type='hidden' name='page' value='{page}'>"
                              f"<label>内容分级 <select name='rating'>{options}</select></label> "
                              "<button>保存</button></form></div></article>")
            if page > 1:
                result.append(f"<a href='/?category={category}&amp;page={page-1}'>上一页</a> ")
            if page * 50 < total:
                result.append(f"<a href='/?category={category}&amp;page={page+1}'>下一页</a>")
            return "".join(result).encode()


class Handler(BaseHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if str(code) not in ("200", "303"):
            super().log_request(code, size)

    def send(self, code, body, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; "
                         "img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def local_host(self):
        if self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}":
            return True
        self.send_error(403)
        return False

    def do_GET(self):
        if not self.local_host():
            return
        parts = urlsplit(self.path)
        archive = self.server.archive
        if parts.path == "/":
            params = parse_qs(parts.query)
            try:
                page = int(params.get("page", ["1"])[0])
            except ValueError:
                page = 1
            category = params.get("category", ["all"])[0]
            self.send(200, archive.report(page, category if category in FILTERS else "all"), "text/html; charset=utf-8")
        elif parts.path == "/archive.user.js":
            script = Path(__file__).with_name("X-时间线归档.user.js")
            self.send(200, script.read_bytes(), "application/javascript; charset=utf-8")
        elif match := re.fullmatch(r"/posts/([0-9]{1,22})\.html", parts.path):
            with archive.db() as db:
                document = archive.post_document(db, match[1])
            if document is None:
                return self.send_error(404)
            self.send(200, document, "text/html; charset=utf-8")
        elif match := re.fullmatch(r"/media/(?:[0-9]{1,22}-)?([0-9]{1,18})(?:\.(?:jpg|png|webp|gif|mp4))?",
                                   parts.path):
            with archive.db() as db:
                row = db.execute("SELECT filename FROM asset WHERE id=? AND state='saved'", (match[1],)).fetchone()
            requested = parts.path.rsplit("/", 1)[1]
            if not row or requested not in (match[1], row["filename"]):
                return self.send_error(404)
            path = archive.media / row[0]
            if not path.is_file():
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", next(k for k, v in FORMATS.items() if v == path.suffix))
            self.send_header("Content-Length", str(path.stat().st_size))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            with path.open("rb") as src:
                copyfileobj(src, self.wfile)
        else:
            self.send_error(404)

    def do_POST(self):
        if not self.local_host():
            return
        if self.path == "/rating":
            return self.set_rating()
        if self.headers.get("X-Archive-Client") != "userscript" or self.headers.get_content_type() != "application/json":
            return self.send_error(403)
        archive = self.server.archive
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 2_000_000:
                return self.send_error(413)
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError("请求格式无效")
            if self.path == "/batch":
                result = archive.collector.submit(data)
            elif self.path == "/pulse":
                result = archive.collector.pulse(data)
            elif self.path == "/control":
                if "autoOpen" in data:
                    result = archive.collector.set_auto_open(data["autoOpen"])
                else:
                    result = archive.collector.pause(data["paused"])
                if hasattr(self.server, "refresh_tray"):
                    self.server.refresh_tray()
            elif self.path == "/state":
                result = archive.state(field(data["feed"], 180))
            elif self.path == "/retry":
                with archive.db() as db:
                    db.execute("""INSERT OR IGNORE INTO pending_html(post_id)
                        SELECT post_id FROM asset WHERE state='failed'""")
                    n = db.execute("UPDATE asset SET state='queued',error=NULL WHERE state='failed'").rowcount
                archive.wake.set()
                archive.html_wake.set()
                result = {"count": n}
            else:
                return self.send_error(404)
            code = 200
        except Conflict as exc:
            code, result = 409, {"error": str(exc)}
        except (KeyError, ValueError, TypeError) as exc:
            code, result = 400, {"error": str(exc)}
        except sqlite3.Error as exc:
            code, result = 503, {"error": str(exc)}
        self.send(code, json.dumps(result).encode(), "application/json")

    def set_rating(self):
        origin = f"http://127.0.0.1:{self.server.server_port}"
        if (self.headers.get("Origin") != origin
                or self.headers.get_content_type() != "application/x-www-form-urlencoded"):
            return self.send_error(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 2048:
                return self.send_error(413)
            form = parse_qs(self.rfile.read(length).decode())
            category = form["category"][0]
            page = int(form["page"][0])
            if category not in FILTERS or page < 1:
                raise ValueError("分类或页码无效")
            if not self.server.archive.set_rating(form["id"][0], form["rating"][0]):
                return self.send_error(404)
        except (KeyError, ValueError):
            return self.send_error(400)
        except sqlite3.Error:
            return self.send_error(503)
        self.send_response(303)
        self.send_header("Location", f"/?category={category}&page={page}")
        self.send_header("Content-Length", "0")
        self.end_headers()


DEFAULT_FOLDER = Path(__file__).resolve().parent / "data" / "x-archive"


class ArchiveServer(ThreadingHTTPServer):
    allow_reuse_address = False

    def server_bind(self):
        if sys.platform == "win32":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def start_server(folder=DEFAULT_FOLDER, model=None):
    # Claim the port before loading the model or touching the download queue.
    try:
        server = ArchiveServer(("127.0.0.1", 8765), Handler)
    except OSError as exc:
        if exc.errno == errno.EADDRINUSE or getattr(exc, "winerror", None) in (10048, 10013):
            return None
        raise
    model = model or folder / "nsfw-model.onnx"
    classifier = None
    status = "视觉分类未启动。将模型放入归档目录并重启后，会补分类已保存的媒体。"
    if model.is_file():
        try:
            deps = Path(__file__).resolve().parent / "data" / "x-classifier-deps"
            if deps.is_dir():
                sys.path.append(str(deps))
            from x_archive_classifier import MediaClassifier
            classifier = MediaClassifier(model.resolve())
            status = ""
        except Exception as exc:
            status = f"视觉分类器启动失败 · {exc}"
    try:
        server.archive = Archive(folder.resolve(), classifier, status)
        threading.Thread(target=server.archive.worker, daemon=True).start()
        threading.Thread(target=server.archive.html_worker, daemon=True).start()
        if classifier:
            threading.Thread(target=server.archive.rating_worker, daemon=True).start()
        return server
    except Exception:
        server.server_close()
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=DEFAULT_FOLDER)
    parser.add_argument("--model", type=Path, help="ONNX 分类模型路径，默认查找归档目录内的 nsfw-model.onnx")
    args = parser.parse_args()
    server = start_server(args.dir, args.model)
    if server is None:
        print("端口 8765 已被占用，跳过重复启动。")
        sys.exit(0)
    with server:
        print(f"X archive: http://127.0.0.1:8765/  ->  {server.archive.folder}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
