/* Smart Canvas replay screen.
   Injected by server/serve.py into /admin/canvas (the canvas page with in-memory storage and no recorder).
   server/player.html loads that page in an iframe and calls SCReplay.render(state) with the state of the
   recording at one moment (see replay_core.js). This script only shows that state: the board transform,
   the side panel, dragged points, the pointer and click ripples. It never writes anything. */
(function () {
  "use strict";
  if (window.SCReplay) return;

  var board = document.getElementById("board"), view = document.getElementById("view");
  var want = null, movedFrom = Object.create(null);

  /* ---------- overlay: swallows real input, draws the recorded pointer ---------- */
  var style = document.createElement("style");
  style.textContent =
    "#sc-shield{position:fixed;inset:0;z-index:2147483000;background:transparent;cursor:default;touch-action:none}" +
    "#sc-cursor{position:fixed;left:0;top:0;width:26px;height:26px;margin:-2px 0 0 -3px;pointer-events:none;z-index:2147483001;will-change:transform;" +
    "filter:drop-shadow(0 0 3px rgba(111,168,255,.95)) drop-shadow(0 1px 2px rgba(0,0,0,.7))}" +
    ".sc-rip{position:fixed;width:56px;height:56px;margin:-28px 0 0 -28px;border:2px solid #6FA8FF;border-radius:50%;pointer-events:none;z-index:2147483001;" +
    "background:rgba(111,168,255,.18)}";
  document.head.appendChild(style);
  var shield = document.createElement("div");
  shield.id = "sc-shield";
  shield.setAttribute("aria-hidden", "true");
  document.body.appendChild(shield);
  var cursor = document.createElement("div");
  cursor.id = "sc-cursor";
  cursor.hidden = true;
  cursor.innerHTML = '<svg width="26" height="26" viewBox="0 0 22 22" aria-hidden="true"><path d="M3 2l14 8-6 1.6L8.4 18z" fill="#fff" stroke="#0B0E13" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  document.body.appendChild(cursor);
  var rips = [];

  /* ---------- board transform ---------- */
  var RE = /translate\(\s*(-?[\d.e+-]+)px\s*,\s*(-?[\d.e+-]+)px\s*\)\s*scale\(\s*(-?[\d.e+-]+)\s*\)/;
  function readTransform() {
    var m = board && RE.exec(board.style.transform || "");
    return m ? { x: +m[1], y: +m[2], k: +m[3] } : null;
  }
  function same(a, b) { return !!a && !!b && Math.abs(a.x - b.x) < .05 && Math.abs(a.y - b.y) < .05 && Math.abs(a.k - b.k) < .0005; }
  function domView(v) {   // the same four things the page's own apply() does
    board.style.transform = "translate(" + v.x + "px," + v.y + "px) scale(" + v.k + ")";
    var g = 24 * v.k;
    while (g < 18) g *= 4;
    view.style.backgroundSize = g + "px " + g + "px";
    view.style.backgroundPosition = v.x + "px " + v.y + "px";
    board.classList.toggle("far", v.k < .45);
    board.style.setProperty("--inv", Math.min(1 / v.k, 24).toFixed(3));
  }
  function setView(v) {
    if (!v) return;
    want = v;
    try { s.x = v.x; s.y = v.y; s.k = v.k; touched = true; apply(); } catch (e) { /* not the page we know: the fallback below */ }
    if (!same(readTransform(), v)) domView(v);
  }
  /* the page may fit() the board later (fonts, resize): the recorded transform wins */
  if (board && window.MutationObserver) {
    new MutationObserver(function () { if (want && !same(readTransform(), want)) domView(want); }).observe(board, { attributes: true, attributeFilter: ["style"] });
  }

  /* ---------- points, panel ---------- */
  function card(id) {
    try { if (byId[id]) return byId[id].el; } catch (e) { /* page without byId */ }
    return null;
  }
  function putNode(id, p) {
    try {
      var o = byId[id];
      o.sx = p.x; o.sy = p.y; settle(o); routeOf(id); notesOf(id);
      return;
    } catch (e) { /* fall back to the card alone */ }
    var el = card(id);
    if (el) { el.style.left = p.x + "px"; el.style.top = p.y + "px"; }
  }
  function applyNodes(map) {
    Object.keys(movedFrom).forEach(function (id) {   // a point that is back where it started (scrubbed earlier than its drag)
      if (!map[id]) { putNode(id, movedFrom[id]); delete movedFrom[id]; }
    });
    Object.keys(map).forEach(function (id) {
      var el = card(id);
      if (!el) return;
      if (!movedFrom[id]) movedFrom[id] = { x: parseFloat(el.style.left), y: parseFloat(el.style.top) };
      putNode(id, map[id]);
    });
  }

  /* the cards the order check painted: on from the first report until "Зняти підсвітку" */
  var marksOn = false;
  function applyMarks(on) {
    if (on === marksOn) return;
    marksOn = on;
    var el;
    if (on) { el = document.getElementById("check"); if (el) el.click(); panelKey = "?"; }   // runCheck paints, and opens the report: applyPanel then settles the panel
    else {
      try { problems = []; paintBad(); } catch (e) { /* page without these: clear by hand */ }
      document.querySelectorAll(".node.bad").forEach(function (n) { n.classList.remove("bad"); });
    }
  }

  var panelKey = "0";
  function applyPanel(p) {
    var key = p && p.open ? [p.kind, p.id || "", p.title].join("|") : "0";
    if (key === panelKey) return;
    panelKey = key;
    var panel = document.getElementById("panel"), isOpen = panel && !panel.hidden, el;
    if (p && p.open) {
      if (p.kind === "node") { el = p.id && card(p.id); if (el) el.click(); }
      else { el = document.getElementById("check"); if (el) el.click(); }   // the order-check report: same data, same result
    } else if (isOpen) {
      el = document.getElementById("close");
      if (el) el.click();
    }
  }

  /* ---------- pointer and ripples ---------- */
  function applyPointer(pt) {
    cursor.hidden = !pt;
    if (pt) cursor.style.transform = "translate(" + pt.x + "px," + pt.y + "px)";
  }
  function applyRipples(list) {
    while (rips.length < list.length) {
      var d = document.createElement("div");
      d.className = "sc-rip";
      document.body.appendChild(d);
      rips.push(d);
    }
    rips.forEach(function (d, i) {
      var r = list[i];
      d.hidden = !r;
      if (!r) return;
      var p = r.p;
      d.style.left = r.x + "px";
      d.style.top = r.y + "px";
      d.style.opacity = String(Math.max(0, 1 - p));
      d.style.transform = "scale(" + (0.25 + 0.75 * p) + ")";
    });
  }

  function render(st) {
    if (!st) return;
    setView(st.view);
    applyNodes(st.nodes || {});
    applyMarks(!!st.marks);
    applyPanel(st.panel);
    applyPointer(st.pointer);
    applyRipples(st.ripples || []);
  }

  /* ready: the page has laid the board out (its boot() runs after the fonts, at most ~2 s) */
  var ready = new Promise(function (resolve) {
    var tries = 0;
    (function wait() {
      var done = false;
      try { done = typeof booted === "undefined" ? tries > 40 : !!booted; } catch (e) { done = true; }   // no such global: do not wait for ever
      if (done || ++tries > 80) resolve(true); else setTimeout(wait, 100);
    })();
  });

  window.SCReplay = { ready: ready, render: render };
})();
