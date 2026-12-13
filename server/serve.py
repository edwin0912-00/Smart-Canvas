#!/usr/bin/env python3
"""Self-host server for the Smart Canvas page, with a dev-only visitor recorder.

    python3 server/serve.py [--port 4190] [--data-dir server/data]

Python standard library only. Binds 127.0.0.1: put a tunnel (Cloudflare) in front of it.

Routes
    GET  /                          the built canvas (page/dist/index.html in a full document) + recorder.js
    GET  /storyboard                the storyboard view (page/dist/storyboard.html in a full document) + recorder.js
    POST /e                         event batches from the recorder -> <data>/<session>.jsonl
    GET  /admin?k=TOKEN             session list
    GET  /admin/replay/<sid>?k=     replay player
    GET  /admin/data/<sid>.jsonl?k= raw session
    GET  /admin/canvas?k=           the canvas prepared for replay (in-memory storage, replay.js, no recorder)
    GET  /_sc/<file>                recorder.js, replay.js, replay_core.js
    GET  /script, /script/<id>      script -> cards -> script (page/script.html) + recorder.js
    POST /api/scripts               {name, title, text} -> new script
    GET  /api/scripts/<id>          head, state, log
    POST /api/scripts/<id>/ops      {name, base, op} -> head, state, log (409 when base is stale)
    GET  /api/scripts/<id>/export?v=<hash>   the script text of that version
    POST /api/ai/idea               {name, title, idea} -> 202 {job}: Opus writes a script, then it is parsed
    POST /api/scripts/<id>/ai       {name, task: variants|drama, block} -> 202 {job}
    GET  /api/jobs/<job>            {state: running|done|error, code, result}
"""
from __future__ import annotations

import argparse
import hmac
import html
import ipaddress
import json
import math
import os
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import scripts as sc  # noqa: E402
import ai  # noqa: E402

SID_RE = re.compile(r"^[0-9a-f]{16,32}$")
CTRL_RE = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029]")
EVENT_TYPES = frozenset({"start", "move", "click", "dblclick", "wheel", "view", "panel", "drag", "resize", "vis", "focus"})
ASSETS = {"recorder.js": "recorder.js", "replay.js": "replay.js", "replay_core.js": "replay_core.js"}

MAX_BODY = 256 * 1024            # one POST /e; larger bodies are refused unread
MAX_EVENTS = 500                 # events taken from one POST
MAX_EVENT_BYTES = 4096           # one stored line
SESSION_CAP = 5 * 1024 * 1024    # one session file
MAX_SESSIONS = 2000              # session files in the data dir
TOTAL_CAP = 1024 * 1024 * 1024   # all session files together

# the replay canvas must not read or write the admin's own board in localStorage
STORAGE_SHIM = (
    "<script>(function(){var m={};var s={getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null},"
    "setItem:function(k,v){m[k]=String(v)},removeItem:function(k){delete m[k]},clear:function(){m={}},"
    "key:function(i){return Object.keys(m)[i]||null}};Object.defineProperty(s,'length',{get:function(){return Object.keys(m).length}});"
    "try{Object.defineProperty(window,'localStorage',{value:s,configurable:true})}catch(e){}})();</script>\n"
)


class Config:
    def __init__(self, data_dir, page=None, token="", max_body=MAX_BODY, session_cap=SESSION_CAP,
                 max_sessions=MAX_SESSIONS, total_cap=TOTAL_CAP, storyboard=None, script=None, claude=None):
        self.data_dir = Path(data_dir)
        self.page = Path(page) if page else ROOT / "page" / "dist" / "index.html"
        self.storyboard = Path(storyboard) if storyboard else ROOT / "page" / "dist" / "storyboard.html"
        self.script = Path(script) if script else ROOT / "page" / "script.html"
        self.claude = claude   # None: ai.find_claude()
        self.token = token
        self.max_body = max_body
        self.session_cap = session_cap
        self.max_sessions = max_sessions
        self.total_cap = total_cap


# ---------- token ----------

def load_token(data_dir):
    """-> (token, fresh). The token lives in <data>/.admin_token (mode 600); fresh is True only when it was just made."""
    data_dir = Path(data_dir)
    os.makedirs(data_dir, mode=0o700, exist_ok=True)
    path = data_dir / ".admin_token"
    try:
        tok = path.read_text(encoding="utf-8").strip()
        if len(tok) >= 20:
            return tok, False
    except OSError:
        pass
    tok = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(tok + "\n")
    return tok, True


# ---------- geo and events ----------

def truncate_ip(raw):
    """IPv4 -> its /24, IPv6 -> its /48. Anything else -> None. The full address is never kept."""
    try:
        ip = ipaddress.ip_address(str(raw or "").split(",")[0].strip())
        if ip.version == 6 and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        return str(ipaddress.ip_network(f"{ip}/{24 if ip.version == 4 else 48}", strict=False))
    except ValueError:
        return None


def header_text(value, limit):
    """Header text for people: http.server reads headers as latin-1, Cloudflare sends UTF-8 (sometimes percent-encoded)."""
    if not value:
        return ""
    try:
        value = value.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        pass
    if re.search(r"%[0-9A-Fa-f]{2}", value):
        value = unquote(value)
    return CTRL_RE.sub(" ", value).strip()[:limit]


def geo_from(headers, client_ip):
    geo = {}
    country = header_text(headers.get("CF-IPCountry"), 8)
    city = header_text(headers.get("CF-IPCity"), 64)
    ip = truncate_ip(headers.get("CF-Connecting-IP") or client_ip)
    if country:
        geo["country"] = country
    if city:
        geo["city"] = city
    if ip:
        geo["ip"] = ip
    return geo


def clean(v, depth=0):
    """A bounded, JSON-safe copy of a client value. Raises ValueError for anything else."""
    if v is None or isinstance(v, bool):
        return v
    if isinstance(v, int):
        if abs(v) > 10 ** 15:
            raise ValueError("int")
        return v
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError("float")
        return v
    if isinstance(v, str):
        return CTRL_RE.sub(" ", v)[:300]
    if depth >= 3:
        raise ValueError("depth")
    if isinstance(v, list):
        return [clean(x, depth + 1) for x in v[:40]]
    if isinstance(v, dict):
        return {str(k)[:40]: clean(x, depth + 1) for k, x in list(v.items())[:40]}
    raise ValueError("type")


def event_line(ev, geo=None):
    """One event dict from a client -> (type, one JSONL line as bytes), or None when it is not acceptable."""
    if not isinstance(ev, dict) or ev.get("type") not in EVENT_TYPES:
        return None
    try:
        out = clean(ev)
    except (ValueError, RecursionError):
        return None
    t = out.pop("t", None)
    if isinstance(t, bool) or not isinstance(t, (int, float)) or t < 0 or t > 10 ** 10:
        return None
    typ = out.pop("type")
    out = {"type": typ, "t": t, **out}
    if typ == "start":
        out["name"] = CTRL_RE.sub(" ", str(out.get("name") or "")).strip()[:40]
        out["srv"] = int(time.time() * 1000)
        out["geo"] = geo or {}
    line = (json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8", "replace")
    return (typ, line) if len(line) <= MAX_EVENT_BYTES else None


# ---------- sessions on disk ----------

class Store:
    """Appends JSONL lines under per-session, per-total and per-count limits."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.lock = threading.Lock()
        os.makedirs(cfg.data_dir, mode=0o700, exist_ok=True)
        files = [p for p in cfg.data_dir.glob("*.jsonl") if SID_RE.match(p.stem)]
        self.sids = {p.stem for p in files}
        self.total = sum(p.stat().st_size for p in files)

    def path(self, sid):
        return self.cfg.data_dir / f"{sid}.jsonl"

    def append(self, sid, items, geo):
        """items: (type, line) pairs from event_line. -> 'ok', 'capped' (this session is full) or 'full' (the data dir is full)."""
        if not items:   # nothing acceptable in the batch: no file, no session
            return "ok"
        with self.lock:
            path = self.path(sid)
            new = sid not in self.sids
            if new:
                if len(self.sids) >= self.cfg.max_sessions or self.total >= self.cfg.total_cap:
                    return "full"
                if not any(typ == "start" for typ, _ in items):   # a session file always opens with a start line
                    items = [event_line({"type": "start", "t": 0, "synthetic": True}, geo)] + items
            data = b"".join(line for _, line in items)
            try:
                size = 0 if new else path.stat().st_size
            except OSError:   # deleted by hand while the server runs: it starts again
                size = 0
            if size + len(data) > self.cfg.session_cap:
                return "capped"
            fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                view = memoryview(data)
                while view:
                    view = view[os.write(fd, view):]
            finally:
                os.close(fd)
            self.sids.add(sid)
            self.total += len(data)
            return "ok"


def last_json_line(chunk):
    for raw in reversed(chunk.split(b"\n")):
        if raw.strip():
            try:
                return json.loads(raw)
            except ValueError:
                continue
    return None


def summarize(path):
    """Start line, last time and line count of one session file, without parsing all of it."""
    try:
        size = path.stat().st_size
        with open(path, "rb") as f:
            first = f.readline(65536)
            f.seek(0)
            count = 0
            while True:
                chunk = f.read(1 << 20)
                if not chunk:
                    break
                count += chunk.count(b"\n")
            f.seek(max(0, size - 8192))
            tail = f.read()
        try:
            start = json.loads(first) if first.strip() else {}
        except ValueError:
            start = {}
        if not isinstance(start, dict):
            start = {}
        last = last_json_line(tail)
        last_t = last.get("t") if isinstance(last, dict) else 0
        return {
            "sid": path.stem, "start": start, "events": count,
            "duration": int(last_t) if isinstance(last_t, (int, float)) else 0,
            "mtime": path.stat().st_mtime, "size": size,
        }
    except (OSError, ValueError):
        return None


def device_label(ua):
    ua = ua or ""
    if re.search(r"iPhone|iPod", ua):
        os_, kind = "iOS", "телефон"
    elif "iPad" in ua:
        os_, kind = "iPadOS", "планшет"
    elif "Android" in ua:
        os_, kind = "Android", "телефон" if "Mobile" in ua else "планшет"
    elif "Windows" in ua:
        os_, kind = "Windows", "комп'ютер"
    elif "Macintosh" in ua or "Mac OS X" in ua:
        os_, kind = "macOS", "комп'ютер"
    elif "CrOS" in ua:
        os_, kind = "ChromeOS", "комп'ютер"
    elif "Linux" in ua:
        os_, kind = "Linux", "комп'ютер"
    else:
        os_, kind = "?", "?"
    for pat, name in ((r"Edg(?:e|A|iOS)?/", "Edge"), (r"OPR/|Opera", "Opera"), (r"FxiOS/|Firefox/", "Firefox"),
                      (r"CriOS/|Chrome/", "Chrome"), (r"Version/[\d.]+.*Safari/", "Safari")):
        if re.search(pat, ua):
            browser = name
            break
    else:
        browser = "?"
    return f"{browser} · {os_} · {kind}"


def fmt_duration(ms):
    s = max(0, int(ms // 1000))
    return f"{s // 60}:{s % 60:02d}"


# ---------- pages ----------

def wrap_page(fragment, scripts=(), head=""):
    """page/dist/index.html is a fragment for the artifact host; here it needs a document around it."""
    tags = "".join(f'<script src="/_sc/{name}"></script>\n' for name in scripts)
    return (
        '<!doctype html>\n<html lang="uk">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
        f"{head}</head>\n<body>\n{fragment}\n{tags}</body>\n</html>\n"
    )


ADMIN_CSS = """
:root{color-scheme:dark;--bg:#0B0C0F;--surface:#15171B;--raise:#1B1D22;--line:#26292E;--line2:#3A3D43;--ink:#EBEDEF;--muted:#A3A6AD;--dim:#80838A;--accent:#6DA7FD;--accent-soft:rgba(109,167,253,.14);--ok:#7BC495;
--fs1:11px;--fs2:12px;--fs3:14px;--fs4:18px;--r2:8px;--r3:12px;
--sans:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"IBM Plex Mono",ui-monospace,"SF Mono",Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:400 var(--fs3)/20px var(--sans);-webkit-font-smoothing:antialiased}
main{max-width:1100px;margin:0 auto;padding:32px 16px 48px}
header{display:flex;align-items:baseline;gap:12px;margin:0 0 16px}
h1{margin:0;font:600 var(--fs4)/24px var(--sans);letter-spacing:-.01em}
.count{font:400 var(--fs2)/16px var(--mono);color:var(--dim)}
.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:var(--r3);background:var(--surface)}
table{width:100%;border-collapse:collapse;min-width:720px}
th,td{padding:8px 16px;text-align:left;border-bottom:1px solid var(--line);white-space:nowrap;font:400 var(--fs2)/16px var(--sans);vertical-align:middle}
th{padding-top:12px;padding-bottom:12px;font-size:var(--fs1);font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
th:first-child{padding-left:32px}
tbody tr:hover{background:var(--raise)}
tr:last-child td{border-bottom:0}
td.who{position:relative;padding-left:32px;font-size:var(--fs3);line-height:20px;font-weight:500}
td.num,th.num{text-align:right;font-family:var(--mono)}
td.when,td.place{color:var(--muted)}
td.dev{font:400 var(--fs1)/16px var(--mono);color:var(--dim)}
td.act,th.act{width:1%;text-align:right}
a.go{display:inline-grid;place-items:center;width:32px;height:32px;border:1px solid transparent;border-radius:var(--r2);color:var(--muted);transition:background .12s,color .12s,border-color .12s}
tbody tr:hover a.go{border-color:var(--line2);color:var(--ink)}
a.go:hover,tbody tr:hover a.go:hover{border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
a.go:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
a.go svg{width:16px;height:16px;fill:currentColor}
.live{position:absolute;left:16px;top:50%;width:6px;height:6px;margin-top:-3px;border-radius:50%;background:var(--ok)}
.empty{margin:0;padding:24px 16px;color:var(--muted);font-size:var(--fs2)}
@media (max-width:640px){
main{padding:20px 12px 32px}
.wrap{overflow:visible}
table,tbody{display:block;min-width:0}
thead{display:none}
tr{display:flex;flex-wrap:wrap;align-items:center;gap:0 12px;padding:12px 16px;border-bottom:1px solid var(--line)}
tr::after{content:"";order:2;flex:0 0 100%;height:0}
tr:last-child{border-bottom:0}
td{padding:0;border:0;white-space:normal}
td.who{order:1;flex:1 1 0;min-width:0;padding-left:0}
a.go{border-color:var(--line)}
.live{position:static;display:inline-block;margin:0 8px 2px 0}
td.act{order:2;width:auto}
td.place,td.when,td.num,td.dev{order:3;margin-top:4px;font:400 var(--fs1)/16px var(--mono);color:var(--dim)}
}
@media (pointer:coarse){a.go{width:36px;height:36px}}
"""


PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4.5 2.8v10.4a.6.6 0 0 0 .92.5l8.1-5.2a.6.6 0 0 0 0-1L5.42 2.3a.6.6 0 0 0-.92.5z"/></svg>'
FONT_LINKS = (
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap">'
)


def render_admin(cfg):
    rows = []
    for p in cfg.data_dir.glob("*.jsonl"):
        if SID_RE.match(p.stem):
            s = summarize(p)
            if s:
                rows.append(s)
    rows.sort(key=lambda s: s["start"].get("srv") or s["mtime"] * 1000, reverse=True)
    now = time.time()
    body = []
    for s in rows:
        st, geo = s["start"], s["start"].get("geo") or {}
        place = ", ".join(x for x in (geo.get("country"), geo.get("city")) if x) or "-"
        srv = st.get("srv") if isinstance(st.get("srv"), (int, float)) and not isinstance(st.get("srv"), bool) else s["mtime"] * 1000
        try:
            iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(srv / 1000))
        except (OverflowError, OSError, ValueError):
            iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(s["mtime"]))
        scr = st.get("screen") if isinstance(st.get("screen"), dict) else {}
        size = f"{scr.get('w')}x{scr.get('h')}" if scr.get("w") and scr.get("h") else ""
        dev = device_label(str(st.get("ua") or "")) + (f" · {size}" if size else "")
        live = '<span class="live" role="img" aria-label="зараз на дошці" title="зараз на дошці"></span>' if now - s["mtime"] < 15 else ""
        name = html.escape(str(st.get("name") or "(без імені)"))
        link = f"/admin/replay/{s['sid']}?k={quote(cfg.token)}"
        body.append(
            f'<tr><td class="who">{live}{name}</td><td class="place" title="{html.escape(str(geo.get("ip", "")))}">{html.escape(place)}</td>'
            f'<td class="when"><time datetime="{iso}">{iso.replace("T", " ").replace("Z", " UTC")}</time></td>'
            f'<td class="num">{fmt_duration(s["duration"])}</td><td class="num">{s["events"]}</td>'
            f'<td class="dev">{html.escape(dev)}</td><td class="act"><a class="go" href="{html.escape(link)}" aria-label="Відтворити" title="Відтворити">{PLAY_ICON}</a></td></tr>'
        )
    table = (
        '<div class="wrap"><table><thead><tr><th>Ім\'я</th><th>Звідки</th><th>Початок</th><th class="num">Тривалість</th>'
        '<th class="num">Подій</th><th>Пристрій</th><th class="act"></th></tr></thead><tbody>' + "".join(body) + "</tbody></table></div>"
        if body else '<div class="wrap"><p class="empty">Сесій ще нема.</p></div>'
    )
    script = (
        "<script>document.querySelectorAll('time[datetime]').forEach(function(t){var d=new Date(t.getAttribute('datetime'));"
        "if(!isNaN(d))t.textContent=d.toLocaleString('uk-UA',{dateStyle:'short',timeStyle:'medium'})});</script>"
    )
    count = f'<span class="count">{len(rows)}</span>' if rows else ""
    return (
        '<!doctype html>\n<html lang="uk"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">'
        f"<title>Сесії - Smart Canvas</title>{FONT_LINKS}<style>{ADMIN_CSS}</style></head><body><main>"
        f'<header><h1>Сесії</h1>{count}</header>{table}</main>{script}</body></html>\n'
    )


# ---------- http ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "SmartCanvas"
    sys_version = ""
    timeout = 30   # a stalled client frees its thread

    # ----- logging: a token in ?k= must never reach a log -----
    def log_message(self, fmt, *args):
        line = fmt % args
        line = re.sub(r"([?&]k=)[^&\s\"']+", r"\1***", line)
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), line))

    def log_request(self, code="-", size="-"):
        self.log_message('"%s %s" %s %s', self.command, self.path.split("?", 1)[0], code, size)

    # ----- helpers -----
    @property
    def cfg(self):
        return self.server.cfg

    def reply(self, status, body=b"", ctype="text/plain; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        headers = {"Content-Type": ctype, "Content-Length": str(len(body)), "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"}
        headers.update(extra or {})
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_html(self, text, admin=False):
        extra = {"Referrer-Policy": "no-referrer", "Content-Security-Policy": "frame-ancestors 'self'"} if admin else {}
        self.reply(200, text, "text/html; charset=utf-8", extra)

    def authed(self, qs):
        k = (qs.get("k") or [""])[0]
        return bool(self.cfg.token) and hmac.compare_digest(k.encode("utf-8", "ignore"), self.cfg.token.encode("utf-8"))

    def fragment(self, which="page"):
        path = getattr(self.cfg, which)
        try:
            return path.read_text(encoding="utf-8")
        except OSError:
            self.reply(503, f"Нема page/dist/{path.name}. Спершу: python3 page/build.py")
            return None

    # ----- GET -----
    def do_GET(self):
        parts = urlsplit(self.path)
        path, qs = parts.path, parse_qs(parts.query)
        if path == "/":
            frag = self.fragment()
            if frag is not None:
                self.send_html(wrap_page(frag, ["recorder.js"]))
            return
        if path in ("/storyboard", "/storyboard/"):
            frag = self.fragment("storyboard")
            if frag is not None:
                self.send_html(wrap_page(frag, ["recorder.js"]))
            return
        if path in ("/script", "/script/") or re.fullmatch(r"/script/[0-9a-f]{16}", path):
            frag = self.fragment("script")
            if frag is not None:
                self.send_html(wrap_page(frag, ["recorder.js"]))
            return
        if path.startswith("/api/scripts/"):
            return self.script_get(path, qs)
        if path.startswith("/api/jobs/"):
            job = self.server.jobs.get(path[len("/api/jobs/"):])
            if not job:
                return self.send_json(404, {"code": "no_job"})
            return self.send_json(200, {k: job[k] for k in ("id", "task", "state", "code", "result")})
        if path == "/favicon.ico":
            return self.reply(204)
        if path.startswith("/_sc/"):
            name = ASSETS.get(path[len("/_sc/"):])
            if not name:
                return self.reply(404, "Нема такого файлу.")
            try:
                data = (HERE / name).read_bytes()
            except OSError:
                return self.reply(404, "Нема такого файлу.")
            return self.reply(200, data, "application/javascript; charset=utf-8", {"Cache-Control": "no-cache"})
        if path == "/admin" or path.startswith("/admin/"):
            return self.admin(path, qs)
        self.reply(404, "Нема такої сторінки.")

    do_HEAD = do_GET

    def admin(self, path, qs):
        if not self.authed(qs):
            return self.reply(403, "Немає доступу.", extra={"Referrer-Policy": "no-referrer"})
        if path in ("/admin", "/admin/"):
            return self.send_html(render_admin(self.cfg), admin=True)
        if path == "/admin/canvas":
            frag = self.fragment()
            if frag is not None:
                self.send_html(wrap_page(frag, ["replay.js"], STORAGE_SHIM), admin=True)
            return
        m = re.fullmatch(r"/admin/replay/([0-9a-f]{16,32})", path)
        if m and self.server.store.path(m.group(1)).exists():
            try:
                return self.send_html((HERE / "player.html").read_text(encoding="utf-8"), admin=True)
            except OSError:
                return self.reply(404, "Нема player.html.")
        m = re.fullmatch(r"/admin/data/([0-9a-f]{16,32})\.jsonl", path)
        if m:
            try:
                data = self.server.store.path(m.group(1)).read_bytes()
            except OSError:
                return self.reply(404, "Нема такої сесії.")
            return self.reply(200, data, "application/x-ndjson; charset=utf-8", {"Referrer-Policy": "no-referrer"})
        self.reply(404, "Нема такої сторінки.")

    # ----- scripts -----
    def send_json(self, status, obj):
        self.reply(status, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8")

    def script_out(self, sid, head, state, log, status=200, code=None):
        out = {"id": sid, "head": head, "state": sc.view(state), "log": log}
        if code:
            out["code"] = code
        self.send_json(status, out)

    def script_get(self, path, qs):
        m = re.fullmatch(r"/api/scripts/([0-9a-f]{16})(/export)?", path)
        if not m:
            return self.send_json(404, {"code": "no_script"})
        sid = m.group(1)
        store = self.server.scripts
        try:
            head, state, log = store.head(sid)
        except sc.OpError as e:
            return self.send_json(404, {"code": e.code})
        if not m.group(2):
            return self.script_out(sid, head, state, log)
        v = (qs.get("v") or [head])[0]
        state = state if v == head else (store.snap(sid, v) if sc.HASH_RE.match(v) else None)
        if state is None:
            return self.send_json(404, {"code": "no_version"})
        name = f"script-{sid}-{v[:12]}.txt"
        self.reply(200, sc.export(state) + "\n", "text/plain; charset=utf-8",
                   {"Content-Disposition": f'attachment; filename="{name}"'})

    def script_post(self, path, doc):
        store = self.server.scripts
        if not isinstance(doc, dict):
            return self.send_json(400, {"code": "bad_op"})
        who = CTRL_RE.sub(" ", str(doc.get("name") or "")).strip()[:40] or "гість"
        if path == "/api/ai/idea" or path.endswith("/ai"):
            return self.ai_post(path, doc, who)
        if path == "/api/scripts":
            text, title = doc.get("text"), doc.get("title", "")
            if not isinstance(text, str) or not isinstance(title, str):
                return self.send_json(400, {"code": "bad_op"})
            try:
                sid, head, state = store.create(who, title, text)
            except sc.OpError as e:
                return self.send_json(507 if e.code == "full" else 400, {"code": e.code})
            return self.script_out(sid, head, state, store.log(sid), 201)
        m = re.fullmatch(r"/api/scripts/([0-9a-f]{16})/ops", path)
        if not m:
            return self.send_json(404, {"code": "no_script"})
        sid = m.group(1)
        try:
            head, state, log = store.apply(sid, who, doc.get("base"), doc.get("op"))
        except sc.OpError as e:
            if e.code == "no_script":
                return self.send_json(404, {"code": e.code})
            if e.code == "stale":
                return self.script_out(sid, *store.head(sid), status=409, code="stale")
            return self.send_json(400, {"code": e.code})
        self.script_out(sid, head, state, log)

    def ai_post(self, path, doc, who):
        jobs = self.server.jobs
        try:
            if path == "/api/ai/idea":
                title = doc.get("title", "")
                jid = jobs.idea(who, title if isinstance(title, str) else "", doc.get("idea"))
            else:
                m = re.fullmatch(r"/api/scripts/([0-9a-f]{16})/ai", path)
                if not m:
                    return self.send_json(404, {"code": "no_script"})
                task = doc.get("task")
                if task == "variants":
                    jid = jobs.variants(who, m.group(1), doc.get("block"))
                elif task == "drama":
                    jid = jobs.drama(who, m.group(1))
                else:
                    return self.send_json(400, {"code": "bad_op"})
        except (ai.AIError, sc.OpError) as e:
            status = {"no_script": 404, "ai_busy": 429, "ai_quota": 429}.get(e.code, 400)
            return self.send_json(status, {"code": e.code})
        self.send_json(202, {"job": jid})

    # ----- POST /e and /api/scripts -----
    def do_POST(self):
        path = urlsplit(self.path).path
        if path != "/e" and not path.startswith("/api/scripts") and path != "/api/ai/idea":
            return self.reply(404, "Нема такої сторінки.")
        length = self.headers.get("Content-Length", "")
        if not length.isdigit():
            return self.reply(411, "Потрібен Content-Length.")
        n = int(length)
        if n > self.cfg.max_body:
            self.close_connection = True
            return self.reply(413, "Завелике тіло.", extra={"Connection": "close"})
        raw = self.rfile.read(n)
        if len(raw) != n:
            return self.reply(400, "Тіло обірване.")
        try:
            doc = json.loads(raw)
        except (ValueError, RecursionError):
            return self.reply(400, "Це не JSON.")
        if path != "/e":
            return self.script_post(path, doc)
        sid = doc.get("sid") if isinstance(doc, dict) else None
        events = doc.get("events") if isinstance(doc, dict) else None
        if not (isinstance(sid, str) and SID_RE.match(sid) and isinstance(events, list)):
            return self.reply(400, "Потрібні sid і events.")
        geo = geo_from(self.headers, self.client_address[0])
        items = [i for i in (event_line(e, geo) for e in events[:MAX_EVENTS]) if i]
        status = self.server.store.append(sid, items, geo)
        out = {"ok": status == "ok"}
        if status != "ok":
            out["capped" if status == "capped" else "full"] = True
        self.reply(200, json.dumps(out), "application/json")


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, addr, cfg):
        super().__init__(addr, Handler)
        self.cfg = cfg
        self.store = Store(cfg)
        self.scripts = sc.ScriptStore(cfg.data_dir)
        workdir = Path(cfg.data_dir) / "ai"   # an empty cwd: no project files reach the model
        workdir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.jobs = ai.Jobs(self.scripts, binary=cfg.claude, workdir=str(workdir))


def make_server(port, cfg):
    """A server on 127.0.0.1 (port 0 = any free port). The caller runs serve_forever()."""
    return Server(("127.0.0.1", port), cfg)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Smart Canvas self-host server with a dev-only visitor recorder.")
    ap.add_argument("--port", type=int, default=4190, help="port on 127.0.0.1 (default 4190)")
    ap.add_argument("--data-dir", default=str(HERE / "data"), help="where sessions and the admin token live (default server/data)")
    args = ap.parse_args(argv)
    data_dir = Path(args.data_dir).expanduser().resolve()
    token, fresh = load_token(data_dir)
    try:
        srv = make_server(args.port, Config(data_dir, token=token))
    except OSError as e:
        sys.exit(f"Не вдалося відкрити порт {args.port}: {e}")
    port = srv.server_address[1]
    print(f"Smart Canvas: http://127.0.0.1:{port}/", flush=True)
    if fresh:
        print(f"Адмінка (токен показано лише зараз): http://127.0.0.1:{port}/admin?k={token}", flush=True)
    else:
        print(f"Адмінка: http://127.0.0.1:{port}/admin?k=<токен із {data_dir / '.admin_token'}>", flush=True)
    print(f"Дані: {data_dir}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
