"""Tests for server/serve.py. pytest is not needed: python3 test/test_serve.py

Each test starts the real server on a free port in a thread, posts events like the recorder does,
and reads what landed in a temporary data dir.
"""
import contextlib
import http.client
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
import serve  # noqa: E402

SID = "a1b2c3d4e5f60718293a4b5c"
SID2 = "00112233445566778899aabb"


def start(t=0, name="Олена", **extra):
    return dict({"type": "start", "t": t, "sid": SID, "name": name, "ua": "Mozilla/5.0 (Macintosh) Chrome/155", "lang": "uk",
                 "screen": {"w": 1440, "h": 900}, "vw": 1200, "vh": 800, "ref": "", "url": "http://x/"}, **extra)


@contextlib.contextmanager
def running(quiet=True, **cfg_args):
    """A server on a free port with its own data dir. -> (cfg, port, request function)."""
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
        if quiet:
            stack.enter_context(mock.patch.object(serve.Handler, "log_message", lambda self, *a: None))
        data = Path(tmp) / "data"
        token, _ = serve.load_token(data)
        cfg = serve.Config(data, token=token, **cfg_args)
        srv = serve.make_server(0, cfg)
        port = srv.server_address[1]
        th = threading.Thread(target=lambda: srv.serve_forever(poll_interval=0.02), daemon=True)   # a short poll keeps shutdown fast
        th.start()

        def req(method, path, body=None, headers=None):
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                c.request(method, path, body=body, headers=headers or {})
                r = c.getresponse()
                return r.status, r, r.read()
            finally:
                c.close()

        try:
            yield cfg, port, req
        finally:
            srv.shutdown()
            srv.server_close()
            th.join(5)


def post(req, sid, events, headers=None):
    body = json.dumps({"sid": sid, "events": events}).encode("utf-8")
    return req("POST", "/e", body, dict({"Content-Type": "text/plain;charset=UTF-8"}, **(headers or {})))


def lines(cfg, sid):
    p = cfg.data_dir / f"{sid}.jsonl"
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines()] if p.exists() else []


class Pages(unittest.TestCase):
    def test_root_is_a_full_document_with_the_recorder(self):
        with running() as (cfg, port, req):
            status, r, body = req("GET", "/")
            text = body.decode("utf-8")
            self.assertEqual(status, 200)
            self.assertIn("text/html", r.getheader("Content-Type"))
            self.assertTrue(text.startswith("<!doctype html>"))
            self.assertIn('name="viewport"', text)
            self.assertIn('lang="uk"', text)
            self.assertIn('<script src="/_sc/recorder.js"></script>', text)
            self.assertNotIn("replay.js", text)
            self.assertIn(cfg.page.read_text(encoding="utf-8"), text)   # the built canvas, byte for byte
            self.assertIn('id="board"', text)

    def test_storyboard_is_its_own_full_document_with_the_recorder(self):
        with running() as (cfg, port, req):
            status, r, body = req("GET", "/storyboard")
            text = body.decode("utf-8")
            self.assertEqual(status, 200)
            self.assertIn("text/html", r.getheader("Content-Type"))
            self.assertTrue(text.startswith("<!doctype html>"))
            self.assertIn('name="viewport"', text)
            self.assertIn('lang="uk"', text)
            self.assertIn('<script src="/_sc/recorder.js"></script>', text)
            self.assertNotIn("replay.js", text)
            self.assertIn(cfg.storyboard.read_text(encoding="utf-8"), text)   # the built storyboard page, byte for byte
            self.assertIn('id="row"', text)
            self.assertNotEqual(body, req("GET", "/")[2])                     # not the canvas
            self.assertEqual(req("GET", "/storyboard/")[0], 200)

    def test_storyboard_head_has_no_body(self):
        with running() as (cfg, port, req):
            status, r, body = req("HEAD", "/storyboard")
            self.assertEqual((status, body), (200, b""))
            self.assertGreater(int(r.getheader("Content-Length")), 1000)

    def test_missing_storyboard_build_is_a_clear_503_and_the_canvas_still_works(self):
        with running(storyboard="/nonexistent/storyboard.html") as (cfg, port, req):
            status, _, body = req("GET", "/storyboard")
            self.assertEqual(status, 503)
            self.assertIn("page/dist/storyboard.html", body.decode("utf-8"))
            self.assertIn("page/build.py", body.decode("utf-8"))
            self.assertEqual(req("GET", "/")[0], 200)

    def test_head_has_no_body(self):
        with running() as (cfg, port, req):
            status, r, body = req("HEAD", "/")
            self.assertEqual((status, body), (200, b""))
            self.assertGreater(int(r.getheader("Content-Length")), 1000)

    def test_missing_build_is_a_clear_503(self):
        with running(page="/nonexistent/index.html") as (cfg, port, req):
            status, _, body = req("GET", "/")
            self.assertEqual(status, 503)
            self.assertIn("page/build.py", body.decode("utf-8"))

    def test_assets_whitelist(self):
        with running() as (cfg, port, req):
            for name in ("recorder.js", "replay.js", "replay_core.js"):
                status, r, body = req("GET", "/_sc/" + name)
                self.assertEqual(status, 200, name)
                self.assertIn("javascript", r.getheader("Content-Type"))
                self.assertEqual(body, (ROOT / "server" / name).read_bytes())
            for bad in ("/_sc/serve.py", "/_sc/../serve.py", "/_sc/", "/serve.py", "/page/index.html", "/server/data/.admin_token"):
                self.assertEqual(req("GET", bad)[0], 404, bad)

    def test_unknown_routes(self):
        with running() as (cfg, port, req):
            self.assertEqual(req("GET", "/nope")[0], 404)
            self.assertEqual(req("GET", "/e")[0], 404)
            self.assertEqual(req("POST", "/nope", b"{}")[0], 404)
            self.assertEqual(req("GET", "/favicon.ico")[0], 204)
            for bad in ("/storyboard/x", "/storyboard.html", "/page/dist/storyboard.html", "/fixtures/seven_rain/storyboard.json"):
                self.assertEqual(req("GET", bad)[0], 404, bad)


class Recording(unittest.TestCase):
    def test_events_are_appended_as_jsonl_with_geo_from_headers(self):
        cf = {"CF-IPCountry": "UA", "CF-IPCity": "Київ".encode("utf-8").decode("latin-1"), "CF-Connecting-IP": "203.0.113.77"}
        with running() as (cfg, port, req):
            status, _, body = post(req, SID, [start(), {"type": "move", "t": 120, "x": 5, "y": 6, "bx": 1, "by": 2, "k": 0.5}], cf)
            self.assertEqual((status, json.loads(body)), (200, {"ok": True}))
            self.assertEqual(post(req, SID, [{"type": "click", "t": 900, "x": 7, "y": 8, "target": {"kind": "node", "id": "n1", "title": "Точка"}}], cf)[0], 200)
            rows = lines(cfg, SID)
            self.assertEqual([r["type"] for r in rows], ["start", "move", "click"])   # appended, not replaced
            self.assertEqual(rows[0]["name"], "Олена")
            self.assertEqual(rows[0]["geo"], {"country": "UA", "city": "Київ", "ip": "203.0.113.0/24"})
            self.assertIsInstance(rows[0]["srv"], int)
            self.assertNotIn("geo", rows[1])   # geo is stored once, on the start line
            raw = (cfg.data_dir / f"{SID}.jsonl").read_text(encoding="utf-8")
            self.assertNotIn("203.0.113.77", raw)   # the full address is never written
            self.assertEqual(rows[2]["target"]["title"], "Точка")
            self.assertEqual(oct((cfg.data_dir / f"{SID}.jsonl").stat().st_mode & 0o777), oct(0o600))

    def test_geo_without_cloudflare_headers(self):
        with running() as (cfg, port, req):
            post(req, SID, [start()])
            self.assertEqual(lines(cfg, SID)[0]["geo"], {"ip": "127.0.0.0/24"})

    def test_ipv6_is_cut_to_a_48_prefix(self):
        with running() as (cfg, port, req):
            post(req, SID, [start()], {"CF-Connecting-IP": "2001:db8:abcd:1234::1"})
            self.assertEqual(lines(cfg, SID)[0]["geo"]["ip"], "2001:db8:abcd::/48")

    def test_city_percent_encoded_by_the_edge(self):
        with running() as (cfg, port, req):
            post(req, SID, [start()], {"CF-IPCity": "S%C3%A3o%20Paulo", "CF-IPCountry": "BR"})
            self.assertEqual(lines(cfg, SID)[0]["geo"]["city"], "São Paulo")

    def test_a_session_without_start_gets_one(self):
        with running() as (cfg, port, req):
            post(req, SID, [{"type": "move", "t": 5, "x": 1, "y": 2}])
            rows = lines(cfg, SID)
            self.assertEqual([r["type"] for r in rows], ["start", "move"])
            self.assertTrue(rows[0]["synthetic"])
            self.assertIn("ip", rows[0]["geo"])

    def test_nothing_acceptable_makes_no_file(self):
        with running() as (cfg, port, req):
            self.assertEqual(post(req, SID, [{"type": "evil", "t": 1}, {"type": "move"}, "x", 5, None])[0], 200)
            self.assertEqual(post(req, SID, [])[0], 200)
            self.assertEqual(list(cfg.data_dir.glob("*.jsonl")), [])

    def test_events_are_cleaned(self):
        with running() as (cfg, port, req):
            events = [
                '{"type":"start","t":0,"name":"  ' + "N" * 80 + '\\u0007x  ","ua":"' + "u" * 500 + '"}',
                '{"type":"click","t":1,"x":1,"y":1,"target":{"kind":"note","text":"a\\nb\\u2028c\\ud800"}}',
                '{"type":"move","t":NaN,"x":1,"y":1}', '{"type":"move","t":-5,"x":1,"y":1}', '{"type":"move","t":true,"x":1,"y":1}',
                '{"type":"move","t":2,"x":1e999,"y":1}', '{"type":"move","t":3,"x":1,"y":1,"deep":[[[[1]]]]}',
                '{"type":"click","t":4,"x":1,"y":1,"target":{"title":"' + "T" * 5000 + '"}}',
                '{"type":"click","t":6,"x":1,"y":1,"target":{' + ",".join('"k%d":"%s"' % (i, "w" * 290) for i in range(30)) + "}}",   # about 9 KB: over the line limit
                '{"type":"view","t":5,"bx":1,"by":2,"k":1}',
            ]
            body = ('{"sid":"' + SID + '","events":[' + ",".join(events) + "]}").encode("utf-8")
            self.assertEqual(req("POST", "/e", body)[0], 200)
            rows = lines(cfg, SID)
            self.assertEqual([r["type"] for r in rows], ["start", "click", "click", "view"])
            self.assertEqual(len(rows[2]["target"]["title"]), 300)   # long text is cut, the event stays
            self.assertEqual(len(rows[0]["name"]), 40)
            self.assertNotIn("\x07", rows[0]["name"])
            self.assertEqual(len(rows[0]["ua"]), 300)
            self.assertNotIn("\n", rows[1]["target"]["text"])
            self.assertEqual(rows[1]["target"]["text"][:3], "a b")
            raw = (cfg.data_dir / f"{SID}.jsonl").read_bytes()
            raw.decode("utf-8")   # valid UTF-8, also for the lone surrogate that came in
            self.assertEqual(raw.count(b"\n"), 4)   # one event, one line

    def test_session_cap_stops_a_session_and_tells_the_client(self):
        with running(session_cap=3000) as (cfg, port, req):
            batch = [{"type": "move", "t": i, "x": i, "y": i, "vw": 1440, "vh": 900, "bx": 1.5, "by": 2.5, "k": 0.5} for i in range(10)]
            first = post(req, SID, [start()] + batch)
            self.assertEqual(json.loads(first[2]), {"ok": True})
            capped = None
            for _ in range(20):
                out = json.loads(post(req, SID, batch)[2])
                if out.get("capped"):
                    capped = out
                    break
            self.assertEqual(capped, {"ok": False, "capped": True})
            path = cfg.data_dir / f"{SID}.jsonl"
            size = path.stat().st_size
            self.assertLessEqual(size, 3000)
            post(req, SID, batch)
            self.assertEqual(path.stat().st_size, size)   # nothing more after the cap
            self.assertEqual(len(path.read_bytes().splitlines()), len(lines(cfg, SID)))   # no half lines

    def test_data_dir_limits(self):
        with running(max_sessions=2) as (cfg, port, req):
            ids = ["%024x" % n for n in (1, 2, 3)]
            outs = [json.loads(post(req, i, [start()])[2]) for i in ids]
            self.assertEqual(outs, [{"ok": True}, {"ok": True}, {"ok": False, "full": True}])
            self.assertEqual(sorted(p.stem for p in cfg.data_dir.glob("*.jsonl")), ids[:2])
            self.assertEqual(json.loads(post(req, ids[0], [{"type": "view", "t": 9, "bx": 1, "by": 1, "k": 1}])[2]), {"ok": True})   # known sessions still grow
        with running(total_cap=1) as (cfg, port, req):
            self.assertEqual(json.loads(post(req, SID, [start()])[2]), {"ok": True})   # the first one lands, then the dir counts as full
            self.assertEqual(json.loads(post(req, SID2, [start()])[2]), {"ok": False, "full": True})

    def test_oversized_body_is_refused_unread(self):
        with running(max_body=1000) as (cfg, port, req):
            status, _, _ = post(req, SID, [start(name="x" * 30)] * 40)   # a few KB
            self.assertEqual(status, 413)
            self.assertEqual(list(cfg.data_dir.glob("*.jsonl")), [])
            self.assertEqual(post(req, SID, [start()])[0], 200)   # a normal batch still works

    def test_bad_requests(self):
        with running() as (cfg, port, req):
            self.assertEqual(req("POST", "/e", b"not json")[0], 400)
            self.assertEqual(req("POST", "/e", b"[]")[0], 400)
            self.assertEqual(req("POST", "/e", b"[" * 100000)[0], 400)   # deep nesting must not crash the handler
            for sid in ("../../etc/passwd", "../x", "SHORT", "A1B2C3D4E5F60718293A4B5C", "a" * 33, "", 5, None):
                self.assertEqual(post(req, sid, [start()])[0], 400, repr(sid))
            self.assertEqual(req("POST", "/e", json.dumps({"sid": SID, "events": {"a": 1}}).encode())[0], 400)
            self.assertEqual(list(cfg.data_dir.glob("*.jsonl")), [])
            self.assertEqual([p.name for p in cfg.data_dir.parent.iterdir()], ["data"])   # nothing written next to the data dir
            # no Content-Length at all
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            c.putrequest("POST", "/e")
            c.endheaders()
            self.assertEqual(c.getresponse().status, 411)
            c.close()

    def test_a_session_file_deleted_by_hand_starts_again(self):
        with running() as (cfg, port, req):
            post(req, SID, [start()])
            (cfg.data_dir / f"{SID}.jsonl").unlink()
            self.assertEqual(post(req, SID, [{"type": "move", "t": 5, "x": 1, "y": 2}])[0], 200)
            self.assertEqual([r["type"] for r in lines(cfg, SID)], ["move"])

    def test_parallel_posts_never_mix_lines(self):
        with running() as (cfg, port, req):
            post(req, SID, [start()])
            def worker(n):
                for j in range(10):
                    post(req, SID, [{"type": "move", "t": n * 100 + j, "x": n, "y": j, "pad": "p" * 200}])
            threads = [threading.Thread(target=worker, args=(n,)) for n in range(16)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            rows = lines(cfg, SID)   # every line parses: no two writes were mixed
            self.assertEqual(len(rows), 1 + 16 * 10)


class Admin(unittest.TestCase):
    def seed(self, cfg, req):
        post(req, SID, [start(name="<b>Олена</b>"), {"type": "click", "t": 3500, "x": 1, "y": 2, "target": {"kind": "canvas"}}], {"CF-IPCountry": "UA", "CF-IPCity": "Lviv"})

    def test_wrong_or_missing_token_is_rejected_everywhere(self):
        with running() as (cfg, port, req):
            self.seed(cfg, req)
            paths = ["/admin", "/admin/", f"/admin/replay/{SID}", f"/admin/data/{SID}.jsonl", "/admin/canvas", "/admin/nope"]
            for path in paths:
                for q in ("", "?k=wrong", "?k=", "?k=" + cfg.token[:-1], "?k=" + cfg.token + "x", "?K=" + cfg.token):
                    status, _, body = req("GET", path + q)
                    self.assertEqual(status, 403, path + q)
                    self.assertNotIn(cfg.token.encode(), body)
            self.assertEqual(req("GET", f"/admin/replay/{SID}?k=a&k={cfg.token}")[0], 403)   # the first value counts

    def test_empty_token_never_matches(self):
        with running() as (cfg, port, req):
            cfg.token = ""
            self.assertEqual(req("GET", "/admin?k=")[0], 403)

    def test_list_replay_and_raw_data_with_the_token(self):
        with running() as (cfg, port, req):
            self.seed(cfg, req)
            k = "?k=" + cfg.token
            status, r, body = req("GET", "/admin" + k)
            text = body.decode("utf-8")
            self.assertEqual(status, 200)
            self.assertEqual(r.getheader("Referrer-Policy"), "no-referrer")
            self.assertIn("&lt;b&gt;Олена&lt;/b&gt;", text)   # names are escaped
            self.assertNotIn("<b>Олена", text)
            for want in ("UA, Lviv", "0:03", ">2<", "Chrome · macOS · комп&#x27;ютер", f"/admin/replay/{SID}?k={cfg.token}"):
                self.assertIn(want, text)
            status, r, body = req("GET", f"/admin/replay/{SID}{k}")
            self.assertEqual(status, 200)
            self.assertIn("SCReplayCore", body.decode("utf-8"))
            self.assertEqual(req("GET", f"/admin/replay/{SID2}{k}")[0], 404)   # no such session
            self.assertEqual(req("GET", f"/admin/replay/not-a-session{k}")[0], 404)
            status, r, body = req("GET", f"/admin/data/{SID}.jsonl{k}")
            self.assertEqual(status, 200)
            self.assertEqual(body, (cfg.data_dir / f"{SID}.jsonl").read_bytes())
            self.assertEqual(req("GET", f"/admin/data/{SID2}.jsonl{k}")[0], 404)
            self.assertEqual(req("GET", f"/admin/data/..%2F.admin_token{k}")[0], 404)   # no way to the token file

    def test_a_damaged_session_file_is_still_listed(self):
        with running() as (cfg, port, req):
            (cfg.data_dir / f"{SID}.jsonl").write_text("{broken\n" + json.dumps({"type": "move", "t": 61000, "x": 1, "y": 1}) + "\n", encoding="utf-8")
            status, _, body = req("GET", "/admin?k=" + cfg.token)
            self.assertEqual(status, 200)
            text = body.decode("utf-8")
            self.assertIn("(без імені)", text)
            self.assertIn("1:01", text)   # the last good line still gives the length

    def test_empty_list(self):
        with running() as (cfg, port, req):
            status, _, body = req("GET", "/admin?k=" + cfg.token)
            self.assertEqual(status, 200)
            self.assertIn("Сесій ще нема", body.decode("utf-8"))

    def test_replay_canvas_has_replay_and_no_recorder(self):
        with running() as (cfg, port, req):
            status, r, body = req("GET", "/admin/canvas?k=" + cfg.token)
            text = body.decode("utf-8")
            self.assertEqual(status, 200)
            self.assertIn('<script src="/_sc/replay.js"></script>', text)
            self.assertNotIn("recorder.js", text)
            self.assertIn("localStorage", text.split('id="board"')[0])   # the in-memory storage comes before the page scripts
            self.assertIn("frame-ancestors 'self'", r.getheader("Content-Security-Policy"))

    def test_the_token_never_reaches_a_log(self):
        buf = io.StringIO()
        with running(quiet=False) as (cfg, port, req), mock.patch.object(sys, "stderr", buf):
            req("GET", "/admin?k=" + cfg.token)
            req("GET", "/admin?k=wrong&x=1")
            req("GET", f"/admin/replay/{SID}?x=1&k={cfg.token}")
        out = buf.getvalue()
        self.assertIn("GET /admin", out)   # requests are logged...
        self.assertNotIn(cfg.token, out)   # ...without the query string
        self.assertNotIn("k=wrong", out)


class Scripts(unittest.TestCase):
    def jpost(self, req, path, obj):
        st, _, body = req("POST", path, json.dumps(obj).encode("utf-8"), {"Content-Type": "application/json"})
        return st, json.loads(body)

    def test_round_trip_over_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            page = Path(tmp) / "script.html"
            page.write_text("<main id=script></main>", encoding="utf-8")
            with running(script=page) as (cfg, port, req):
                st, _, body = req("GET", "/script")
                self.assertEqual(st, 200)
                self.assertIn(b"<main id=script>", body)
                self.assertIn(b"/_sc/recorder.js", body)
                st, out = self.jpost(req, "/api/scripts", {"name": "Олена", "title": "Дощ", "text": "СЦЕНА 1\n\nСтук у вікно."})
                self.assertEqual(st, 201)
                sid, h1 = out["id"], out["head"]
                self.assertEqual(req("GET", f"/script/{sid}")[0], 200)
                self.assertEqual([b["kind"] for b in out["state"]["blocks"]], ["scene", "action"])
                self.assertEqual(len(out["state"]["blocks"][1]["hash"]), 12)
                ops = f"/api/scripts/{sid}/ops"
                st, out = self.jpost(req, ops, {"name": "Олена", "base": h1, "op": {"type": "edit", "block": "b2", "text": "Тиша."}})
                self.assertEqual((st, out["log"][-1]["who"], out["log"][-1]["after"]), (200, "Олена", "Тиша."))
                h2 = out["head"]
                st, out = self.jpost(req, ops, {"name": "Б", "base": h1, "op": {"type": "edit", "block": "b2", "text": "x"}})
                self.assertEqual((st, out["code"], out["head"]), (409, "stale", h2))   # fresh state comes back
                st, out = self.jpost(req, ops, {"base": h2, "op": {"type": "edit", "block": "b9", "text": "x"}})
                self.assertEqual((st, out["code"]), (400, "no_block"))
                st, out = self.jpost(req, ops, {"base": h2, "op": {"type": "restore", "hash": h1}})
                self.assertEqual((st, out["head"], out["log"][-1]["who"]), (200, h1, "гість"))
                st, r, body = req("GET", f"/api/scripts/{sid}/export?v={h2}")
                self.assertEqual((st, body.decode("utf-8")), (200, "СЦЕНА 1\n\nТиша.\n"))
                self.assertIn("attachment", r.getheader("Content-Disposition"))
                st, _, body = req("GET", f"/api/scripts/{sid}")
                self.assertEqual((st, json.loads(body)["head"]), (200, h1))
                self.assertEqual(req("GET", f"/api/scripts/{sid}/export?v={'0' * 64}")[0], 404)
                self.assertEqual(req("GET", "/api/scripts/0123456789abcdef")[0], 404)
                self.assertEqual(req("GET", "/script/../etc")[0], 404)
                st, out = self.jpost(req, "/api/scripts", {"text": 5})
                self.assertEqual((st, out["code"]), (400, "bad_op"))
                self.assertEqual(self.jpost(req, "/api/scripts/zz/ops", {})[0], 404)


class Units(unittest.TestCase):
    def test_token_is_made_once_and_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp) / "data"
            tok, fresh = serve.load_token(d)
            self.assertTrue(fresh)
            self.assertGreaterEqual(len(tok), 40)
            self.assertEqual(oct((d / ".admin_token").stat().st_mode & 0o777), oct(0o600))
            self.assertEqual(serve.load_token(d), (tok, False))
            (d / ".admin_token").write_text("short\n")   # a damaged file is replaced
            tok2, fresh2 = serve.load_token(d)
            self.assertTrue(fresh2)
            self.assertNotEqual(tok2, tok)

    def test_main_prints_the_token_only_the_first_time(self):
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            outs = []
            for _ in range(2):
                p = subprocess.Popen([sys.executable, "-u", str(ROOT / "server" / "serve.py"), "--port", "0", "--data-dir", tmp],
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", env=env)
                try:
                    outs.append([p.stdout.readline() for _ in range(3)])
                finally:
                    p.terminate()
                    p.wait(10)
                    p.stdout.close()
            tok = (Path(tmp) / ".admin_token").read_text().strip()
            self.assertIn("http://127.0.0.1:", outs[0][0])
            self.assertIn(f"/admin?k={tok}", outs[0][1])   # first run: shown once
            self.assertNotIn(tok, "".join(outs[1]))        # later runs: only where it is stored
            self.assertIn(".admin_token", outs[1][1])

    def test_truncate_ip(self):
        t = serve.truncate_ip
        self.assertEqual(t("203.0.113.77"), "203.0.113.0/24")
        self.assertEqual(t(" 203.0.113.77 , 10.0.0.1"), "203.0.113.0/24")
        self.assertEqual(t("::ffff:198.51.100.9"), "198.51.100.0/24")
        self.assertEqual(t("2001:db8:1:2:3:4:5:6"), "2001:db8:1::/48")
        for bad in ("", None, "nope", "999.1.1.1"):
            self.assertIsNone(t(bad))

    def test_header_text(self):
        h = serve.header_text
        self.assertEqual(h("Київ".encode("utf-8").decode("latin-1"), 64), "Київ")
        self.assertEqual(h("Madrid", 64), "Madrid")
        self.assertEqual(h("S%C3%A3o", 64), "São")
        self.assertEqual(h("a\x00b", 64), "a b")
        self.assertEqual(h("x" * 100, 10), "x" * 10)
        self.assertEqual(h(None, 10), "")

    def test_device_label(self):
        d = serve.device_label
        self.assertEqual(d("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/155.0.0.0 Safari/537.36"), "Chrome · macOS · комп'ютер")
        self.assertEqual(d("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), "Safari · iOS · телефон")
        self.assertEqual(d("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/150 Mobile Safari/537.36"), "Chrome · Android · телефон")
        self.assertEqual(d("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150 Safari/537.36 Edg/150.0"), "Edge · Windows · комп'ютер")
        self.assertEqual(d("Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0"), "Firefox · Linux · комп'ютер")
        self.assertEqual(d(""), "? · ? · ?")

    def test_duration_format(self):
        self.assertEqual([serve.fmt_duration(x) for x in (0, 999, 61000, 3725000)], ["0:00", "0:00", "1:01", "62:05"])

    def test_wrap_page(self):
        out = serve.wrap_page("<p>x</p>", ["a.js", "b.js"], "<style></style>\n")
        self.assertTrue(out.startswith("<!doctype html>"))
        self.assertLess(out.index("<style>"), out.index("<p>x</p>"))
        self.assertLess(out.index("<p>x</p>"), out.index('src="/_sc/a.js"'))
        self.assertTrue(out.rstrip().endswith("</html>"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
