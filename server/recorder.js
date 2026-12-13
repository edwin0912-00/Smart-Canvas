/* Smart Canvas dev recorder.
   Injected by server/serve.py into the self-hosted page; it is not part of page/.
   Asks for a name once, then batches what the visitor does on the board to POST /e every 2 s.
   Records: start, pointer moves (max 10/s), clicks, wheel, board transform, panel, node drag,
   resize, tab visibility and window focus. It never records key presses or text typed into notes. */
(function () {
  "use strict";
  if (window.__scRecorder) return;
  window.__scRecorder = true;

  var NAME_KEY = "smart-canvas.rec.name", MAX_NAME = 40;
  var FLUSH_MS = 2000, MOVE_MS = 100, VIEW_MS = 100, WHEEL_MS = 100, RESIZE_MS = 200;
  var CHUNK = 250, MAX_QUEUE = 3000;

  var memName = "";
  function cleanName(v) {
    return String(v || "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
  }
  function readName() { try { return cleanName(localStorage.getItem(NAME_KEY)); } catch (e) { return memName; } }
  function saveName(n) { memName = n; try { localStorage.setItem(NAME_KEY, n); } catch (e) { /* private mode: the name lives until reload */ } }

  /* ---------- name gate ---------- */
  var CSS =
    "#sc-name{box-sizing:border-box;width:min(360px,calc(100vw - 32px));padding:24px;border:1px solid var(--line2,#3A3D43);border-radius:var(--r3,12px);" +
    "background:var(--panel,#121417);color:var(--ink,#EBEDEF);font:400 14px/20px var(--sans,'IBM Plex Sans',system-ui,sans-serif);box-shadow:0 8px 32px rgba(0,0,0,.4);" +
    "-webkit-user-select:text;user-select:text;touch-action:manipulation}" +
    "#sc-name::backdrop{background:rgba(11,12,15,.72);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}" +
    "#sc-name h2{margin:0 0 16px;font:600 18px/24px var(--sans,'IBM Plex Sans',system-ui,sans-serif);letter-spacing:-.01em}" +
    "#sc-name input{display:block;width:100%;box-sizing:border-box;height:40px;padding:0 12px;border:1px solid var(--line2,#3A3D43);border-radius:var(--r2,8px);" +
    "background:var(--surface,#15171B);color:inherit;font:400 14px/20px var(--sans,'IBM Plex Sans',system-ui,sans-serif);-webkit-user-select:text;user-select:text}" +
    "#sc-name input:focus-visible{outline:2px solid var(--accent,#6DA7FD);outline-offset:1px}" +
    "#sc-name .sc-err{margin:8px 0 0;font:400 12px/16px var(--sans,'IBM Plex Sans',system-ui,sans-serif);color:var(--bad,#ED756E)}" +
    "#sc-name .sc-row{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:16px}" +
    "#sc-name .sc-note{margin:0;font:400 12px/16px var(--sans,'IBM Plex Sans',system-ui,sans-serif);color:var(--muted,#A3A6AD)}" +
    "#sc-name button{flex:none;height:32px;padding:0 16px;border:1px solid var(--accent,#6DA7FD);border-radius:var(--r2,8px);background:var(--accent,#6DA7FD);color:#0B0C0F;" +
    "font:500 12px/16px var(--sans,'IBM Plex Sans',system-ui,sans-serif);cursor:pointer}" +
    "#sc-name button:hover{filter:brightness(1.1)}" +
    "#sc-name button:focus-visible{outline:2px solid var(--accent,#6DA7FD);outline-offset:2px}" +
    "@media (pointer:coarse){#sc-name input{font-size:16px}#sc-name button{height:40px}}";

  function askName() {
    return new Promise(function (resolve) {
      var style = document.createElement("style");
      style.textContent = CSS;
      document.head.appendChild(style);
      var dlg = document.createElement("dialog");
      dlg.id = "sc-name";
      dlg.setAttribute("aria-labelledby", "sc-name-h");
      dlg.innerHTML =
        '<form novalidate><h2 id="sc-name-h">Ваше ім\'я</h2>' +
        '<input id="sc-name-in" type="text" maxlength="' + MAX_NAME + '" required autocomplete="name" aria-labelledby="sc-name-h">' +
        '<p class="sc-err" id="sc-name-err" role="alert" hidden>Вкажіть ім\'я.</p>' +
        '<div class="sc-row"><p class="sc-note">Дії на дошці записуються для розробки.</p><button type="submit">Далі</button></div></form>';
      document.body.appendChild(dlg);
      var input = dlg.querySelector("input"), err = dlg.querySelector(".sc-err");
      dlg.addEventListener("cancel", function (ev) { ev.preventDefault(); });   // the gate has no way around
      dlg.querySelector("form").addEventListener("submit", function (ev) {
        ev.preventDefault();
        var name = cleanName(input.value);
        if (!name) { err.hidden = false; input.focus(); return; }
        saveName(name);
        if (dlg.close) dlg.close();
        dlg.remove();
        style.remove();
        resolve(name);
      });
      if (dlg.showModal) dlg.showModal(); else dlg.setAttribute("open", "");
      input.focus();
    });
  }

  /* ---------- recording ---------- */
  function randomId() {
    var a = new Uint8Array(12), i;
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(a, function (b) { return (b < 16 ? "0" : "") + b.toString(16); }).join("");
  }
  function clip(s, n) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, n); }
  function rnd(n, d) { var m = Math.pow(10, d || 0); return Math.round(n * m) / m; }
  function safe(fn) { return function () { try { return fn.apply(this, arguments); } catch (e) { /* the recorder must never break the page */ } }; }

  function begin(name) {
    var sid = randomId(), t0 = performance.now(), queue = [], inflight = false, dead = false;
    window.__scRecorder = { sid: sid };

    var board = document.getElementById("board"), panel = document.getElementById("panel"), pbody = document.getElementById("pbody");
    var now = function () { return Math.round(performance.now() - t0); };

    function trim() {   // an offline tab must not grow without bound: the oldest events go, the start line stays
      if (queue.length > MAX_QUEUE) queue.splice(queue[0] && queue[0].type === "start" ? 1 : 0, queue.length - MAX_QUEUE);
    }
    function push(ev) {
      if (dead) return;
      ev.t = now();
      queue.push(ev);
      trim();
    }

    function stop() { dead = true; queue = []; clearInterval(timer); }
    function requeue(batch) { queue = batch.concat(queue); trim(); }

    function flush(final) {
      if (dead || !queue.length || (inflight && !final)) return;
      var batch = queue.splice(0, CHUNK), body = JSON.stringify({ sid: sid, events: batch });
      if (final && navigator.sendBeacon) {
        try {
          if (navigator.sendBeacon("/e", new Blob([body], { type: "text/plain;charset=UTF-8" }))) { if (queue.length) flush(true); return; }
        } catch (e) { /* fall through to fetch */ }
      }
      inflight = true;
      fetch("/e", { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: body, keepalive: !!final && body.length < 60000 }).then(function (r) {
        inflight = false;
        if (r.status >= 500) return requeue(batch);
        if (r.ok) return r.json().then(function (j) { if (j && (j.capped || j.full)) stop(); }, function () {});
        // other 4xx: the server will never take this batch, so it is dropped
      }, function () { inflight = false; requeue(batch); });
    }

    /* the board transform lives in #board's inline style: translate(Xpx, Ypx) scale(K) */
    var VIEW_RE = /translate\(\s*(-?[\d.e+-]+)px\s*,\s*(-?[\d.e+-]+)px\s*\)\s*scale\(\s*(-?[\d.e+-]+)\s*\)/;
    function viewNow() {
      var m = board && VIEW_RE.exec(board.style.transform || "");
      return m ? { bx: rnd(+m[1], 1), by: rnd(+m[2], 1), k: rnd(+m[3], 3) } : {};
    }

    /* which point is this card? the page keeps its cards in byId (id -> {n, el}) */
    function idOf(el) {
      try { if (typeof byId === "object" && byId) for (var id in byId) if (byId[id].el === el) return id; } catch (e) { /* page without byId */ }
      return undefined;
    }
    function titleOf(card) {
      var t = card.querySelector(".nt");
      return clip(t ? t.textContent : card.getAttribute("aria-label"), 80);
    }
    function describe(el) {
      if (!el || !el.closest) return { kind: "other" };
      var btn = el.closest("button, [role=button]"), node = el.closest(".node"), note = el.closest(".note"), ghost = el.closest(".gh");
      var out = { kind: "other" };
      if (btn) {
        out.kind = "button";
        out.text = clip(btn.getAttribute("aria-label") || btn.textContent || btn.title, 60);
        if (btn.id) out.bid = btn.id;
        out["in"] = node ? "node" : note ? "note" : ghost ? "ghost" : btn.closest("#panel") ? "panel" : btn.closest("#top") ? "header" : "page";
      } else if (node) out.kind = "node";
      else if (note) out.kind = "note";
      else if (ghost) out.kind = "ghost";
      else if (el.closest("#panel")) out.kind = "panel";
      else if (el.closest("#top")) out.kind = "header";
      else if (el.closest("#view")) out.kind = "canvas";
      if (node) { out.id = idOf(node); out.title = titleOf(node); }
      else if (ghost) out.title = titleOf(ghost);
      else if (note && !btn) { var ta = note.querySelector("textarea"); out.text = clip(ta ? ta.value : "", 60); }
      return out;
    }

    /* start */
    var v0 = viewNow();
    push({
      type: "start", sid: sid, name: name, ua: navigator.userAgent, lang: navigator.language || "",
      screen: { w: screen.width, h: screen.height, dpr: window.devicePixelRatio || 1 },
      vw: window.innerWidth, vh: window.innerHeight, bx: v0.bx, by: v0.by, k: v0.k,
      ref: document.referrer || "", url: location.href
    });

    var opts = { capture: true, passive: true };

    /* pointer moves: at most one every MOVE_MS, the last position always lands */
    var px = null, py = null, lastMv = -1e9, mvTimer = 0, lastMvKey = "";
    var flushMove = safe(function () {
      mvTimer = 0;
      if (px === null) return;
      var wait = lastMv + MOVE_MS - performance.now();
      if (wait > 0.5) { mvTimer = setTimeout(flushMove, wait); return; }   // never more than 10 per second
      var key = px + "," + py;
      if (key !== lastMvKey) {
        lastMvKey = key; lastMv = performance.now();
        var v = viewNow();
        push({ type: "move", x: rnd(px), y: rnd(py), vw: window.innerWidth, vh: window.innerHeight, bx: v.bx, by: v.by, k: v.k });
      }
      px = null;
    });
    window.addEventListener("pointermove", safe(function (ev) {
      px = ev.clientX; py = ev.clientY;
      var wait = lastMv + MOVE_MS - performance.now();
      if (wait <= 0) flushMove(); else if (!mvTimer) mvTimer = setTimeout(flushMove, wait);
    }), opts);

    /* clicks. A click with detail 0 came from the keyboard or from script (the page clicks its own buttons for + - 0): it is placed on the target */
    var downX = 0, downY = 0;
    window.addEventListener("pointerdown", safe(function (ev) { downX = ev.clientX; downY = ev.clientY; }), opts);
    function clickEvent(type, ev) {
      var x = ev.clientX, y = ev.clientY, kb = !ev.detail;
      if (!kb && Math.hypot(x - downX, y - downY) > 5) return;   // a press that travelled is a drag or a pan: the page ignores that click too
      if (kb && ev.target && ev.target.getBoundingClientRect) {
        var r = ev.target.getBoundingClientRect();
        x = r.left + r.width / 2; y = r.top + r.height / 2;
      }
      var e = { type: type, x: rnd(x), y: rnd(y), target: describe(ev.target) };
      if (kb) e.kb = 1;
      push(e);
    }
    window.addEventListener("click", safe(function (ev) { clickEvent("click", ev); }), true);   // capture: the cards stop click propagation
    window.addEventListener("dblclick", safe(function (ev) { clickEvent("dblclick", ev); }), true);

    /* wheel: summed over WHEEL_MS */
    var wAcc = 0, wx = null, wy = 0, wCtrl = false, wTimer = 0;
    var flushWheel = safe(function () {
      wTimer = 0;
      if (wx === null) return;
      push({ type: "wheel", x: rnd(wx), y: rnd(wy), dy: rnd(wAcc), ctrl: wCtrl });
      wAcc = 0; wx = null;
    });
    window.addEventListener("wheel", safe(function (ev) {
      wAcc += ev.deltaY * (ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? window.innerHeight : 1);
      wx = ev.clientX; wy = ev.clientY; wCtrl = ev.ctrlKey;
      if (!wTimer) wTimer = setTimeout(flushWheel, WHEEL_MS);
    }), opts);

    /* board transform: whatever changed it (pan, wheel, pinch, buttons, centerOn) */
    var lastView = (v0.k == null ? "" : v0.bx + "," + v0.by + "," + v0.k), lastViewAt = -1e9, viewTimer = 0;
    var flushView = safe(function () {
      viewTimer = 0;
      var v = viewNow();
      if (v.k == null) return;
      var key = v.bx + "," + v.by + "," + v.k;
      if (key === lastView) return;
      lastView = key; lastViewAt = performance.now();
      push({ type: "view", bx: v.bx, by: v.by, k: v.k });
    });
    if (board && window.MutationObserver) {
      new MutationObserver(function () {
        var wait = lastViewAt + VIEW_MS - performance.now();
        if (wait <= 0) flushView(); else if (!viewTimer) viewTimer = setTimeout(flushView, wait);
      }).observe(board, { attributes: true, attributeFilter: ["style"] });
    }

    /* side panel: a point (kind node) or the order-check report (kind report) */
    var lastPanel = "0";
    var flushPanel = safe(function () {
      var e = { type: "panel", open: !!(panel && !panel.hidden) }, key = "0";
      if (e.open) {
        e.kind = pbody && pbody.querySelector(".nh") ? "node" : "report";
        var h = pbody && pbody.querySelector("h2");
        e.title = clip(h ? h.textContent : "", 80);
        if (e.kind === "node") { var sel = document.querySelector(".node.sel"); if (sel) e.id = idOf(sel); }
        key = [e.kind, e.id || "", e.title].join("|");
      }
      if (key === lastPanel) return;
      lastPanel = key;
      push(e);
    });
    if (panel && window.MutationObserver) {
      var po = new MutationObserver(flushPanel);
      po.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
      if (pbody) po.observe(pbody, { childList: true, subtree: true });
    }

    /* node drag: the page adds .moving to a card once a press moved it past 5 px, and only where it lets the person write */
    var cand = null;
    window.addEventListener("pointerdown", safe(function (ev) {
      var card = ev.button === 0 && ev.target.closest ? ev.target.closest(".node") : null;
      cand = card ? { el: card, pid: ev.pointerId, at: now(), x0: parseFloat(card.style.left), y0: parseFloat(card.style.top) } : null;
    }), opts);
    var endDrag = safe(function (ev) {
      var d = cand;
      if (!d || d.pid !== ev.pointerId) return;
      cand = null;
      if (!d.el.classList.contains("moving")) return;   // still set here: the page's own pointerup runs after this capture listener
      var dur = now() - d.at;
      setTimeout(safe(function () {   // after the page rounded and settled the final spot
        push({ type: "drag", id: idOf(d.el), title: titleOf(d.el), x0: d.x0, y0: d.y0, x: parseFloat(d.el.style.left), y: parseFloat(d.el.style.top), dur: dur });
      }), 0);
    });
    window.addEventListener("pointerup", endDrag, opts);
    window.addEventListener("pointercancel", endDrag, opts);

    /* window: size, tab visibility, focus */
    var rsTimer = 0;
    window.addEventListener("resize", safe(function () {
      clearTimeout(rsTimer);
      rsTimer = setTimeout(function () { push({ type: "resize", vw: window.innerWidth, vh: window.innerHeight }); }, RESIZE_MS);
    }));
    document.addEventListener("visibilitychange", safe(function () {
      push({ type: "vis", hidden: document.hidden });
      if (document.hidden) flush(true);
    }));
    window.addEventListener("focus", safe(function () { push({ type: "focus", on: true }); }));
    window.addEventListener("blur", safe(function () { push({ type: "focus", on: false }); }));
    window.addEventListener("pagehide", safe(function () { flush(true); }));

    var timer = setInterval(function () { flush(false); }, FLUSH_MS);
    flush(false);
  }

  var saved = readName();
  if (saved) begin(saved);
  else askName().then(begin);
})();
