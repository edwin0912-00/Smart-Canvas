/* Pure replay logic for the Smart Canvas dev recorder.
   parse(text)        JSONL of one session -> events sorted by time
   index(events)      per-kind tracks, so any moment can be looked up fast
   stateAt(ix, t)     everything the player must show at time t (ms from the start of the session)
   Loaded by server/player.html in the browser and by test/replay_core.test.js in Node. */
(function (root) {
  "use strict";

  var RIPPLE_MS = 700, CAPTION_MS = 1600, LERP_GAP_MS = 400;

  function finite(v) { return typeof v === "number" && isFinite(v); }
  function num(v, d) { return finite(v) ? v : d; }

  function parse(text) {
    var out = [];
    String(text).split("\n").forEach(function (line, i) {
      line = line.trim();
      if (!line) return;
      try {
        var e = JSON.parse(line);
        if (e && typeof e === "object" && typeof e.type === "string") {
          if (!finite(e.t) || e.t < 0) e.t = 0;
          out.push({ e: e, i: i });
        }
      } catch (err) { /* a damaged line is skipped */ }
    });
    out.sort(function (a, b) { return a.e.t - b.e.t || a.i - b.i; });
    return out.map(function (o) { return o.e; });
  }

  function index(events) {
    var ix = { start: null, ptr: [], views: [], panels: [], reports: [], clears: [], drags: [], sizes: [], vis: [], focus: [], clicks: [], duration: 0 };
    events.forEach(function (e) {
      if (e.t > ix.duration) ix.duration = e.t;
      switch (e.type) {
        case "start":
          if (!ix.start) ix.start = e;
          break;
        case "move":
          if (finite(e.x) && finite(e.y)) ix.ptr.push({ t: e.t, x: e.x, y: e.y });
          if (finite(e.bx) && finite(e.by) && finite(e.k)) ix.views.push({ t: e.t, x: e.bx, y: e.by, k: e.k });   // a move also carries the transform
          break;
        case "click":
        case "dblclick":
          if (finite(e.x) && finite(e.y)) {
            ix.clicks.push(e);
            if (e.target && e.target.bid === "clearbad") ix.clears.push(e);   // "Зняти підсвітку" in the report
            if (!e.kb) ix.ptr.push({ t: e.t, x: e.x, y: e.y });   // a keyboard click did not move the pointer
          }
          break;
        case "view":
          if (finite(e.bx) && finite(e.by) && finite(e.k)) ix.views.push({ t: e.t, x: e.bx, y: e.by, k: e.k });
          break;
        case "panel":
          ix.panels.push(e);
          if (e.open && e.kind === "report") ix.reports.push(e);   // the order check paints the cards it found
          break;
        case "drag": if (e.id && finite(e.x) && finite(e.y)) ix.drags.push(e); break;
        case "resize": if (finite(e.vw) && finite(e.vh)) ix.sizes.push({ t: e.t, vw: e.vw, vh: e.vh }); break;
        case "vis": ix.vis.push({ t: e.t, hidden: !!e.hidden }); break;
        case "focus": ix.focus.push({ t: e.t, on: !!e.on }); break;
      }
    });
    return ix;
  }

  /* index of the last item with item.t <= t, or -1 */
  function lastLE(arr, t) {
    var lo = 0, hi = arr.length - 1, r = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid].t <= t) { r = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return r;
  }

  function q(s) { return "\u00ab" + s + "\u00bb"; }
  function label(e) {
    var t = e.target || {}, title = t.title || "", pre = e.type === "dblclick" ? "Подвійний клік: " : "Клік: ";   // titles often hold \u00ab \u00bb themselves: no extra quotes
    switch (t.kind) {
      case "node": return pre + "точка " + title;
      case "button": return pre + "кнопка " + q(t.text || t.bid || "?") + (title ? " на точці " + title : "");
      case "note": return pre + "нотатка" + (t.text ? " " + q(t.text) : "");
      case "ghost": return pre + "варіант " + title;
      case "panel": return pre + "панель";
      case "header": return pre + "шапка";
      case "canvas": return pre + "полотно";
      default: return pre.replace(": ", "");
    }
  }

  function stateAt(ix, t) {
    var st = ix.start || {};
    var s = {
      t: t, vw: num(st.vw, 1280), vh: num(st.vh, 800), view: null, pointer: null,
      ripples: [], panel: null, marks: false, nodes: {}, caption: "", hidden: false, focused: true
    };
    var i = lastLE(ix.sizes, t);
    if (i >= 0) { s.vw = ix.sizes[i].vw; s.vh = ix.sizes[i].vh; }

    i = lastLE(ix.views, t);
    if (i >= 0) s.view = { x: ix.views[i].x, y: ix.views[i].y, k: ix.views[i].k };
    else if (finite(st.bx) && finite(st.by) && finite(st.k)) s.view = { x: st.bx, y: st.by, k: st.k };

    i = lastLE(ix.ptr, t);
    if (i >= 0) {
      var a = ix.ptr[i], b = ix.ptr[i + 1];
      if (b && b.t > a.t && b.t - a.t <= LERP_GAP_MS) {   // samples are 100 ms apart: glide between them
        var f = (t - a.t) / (b.t - a.t);
        s.pointer = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
      } else s.pointer = { x: a.x, y: a.y };
    }

    for (var j = lastLE(ix.clicks, t); j >= 0; j--) {
      var c = ix.clicks[j], age = t - c.t;
      if (age > RIPPLE_MS) break;
      s.ripples.push({ x: c.x, y: c.y, p: age / RIPPLE_MS, dbl: c.type === "dblclick" });
      if (!s.caption && age <= CAPTION_MS) s.caption = label(c);
    }
    if (!s.caption) {
      j = lastLE(ix.clicks, t);
      if (j >= 0 && t - ix.clicks[j].t <= CAPTION_MS) s.caption = label(ix.clicks[j]);
    }

    i = lastLE(ix.panels, t);
    if (i >= 0) {
      var p = ix.panels[i];
      s.panel = { open: !!p.open, kind: p.kind || null, id: p.id || null, title: p.title || "" };
    }

    i = lastLE(ix.reports, t);   // painted from the first report on, until "Зняти підсвітку" is clicked; closing the panel does not clear it
    var k = lastLE(ix.clears, t);
    s.marks = i >= 0 && (k < 0 || ix.reports[i].t > ix.clears[k].t);

    ix.drags.forEach(function (d) {   // sorted by time: a later drag of the same point wins
      var t1 = d.t, t0 = t1 - num(d.dur, 0);
      if (t < t0) return;
      if (t >= t1 || t1 <= t0 || !finite(d.x0) || !finite(d.y0)) s.nodes[d.id] = { x: d.x, y: d.y };
      else {
        var g = (t - t0) / (t1 - t0);
        s.nodes[d.id] = { x: d.x0 + (d.x - d.x0) * g, y: d.y0 + (d.y - d.y0) * g };
      }
    });

    i = lastLE(ix.vis, t);
    s.hidden = i >= 0 && ix.vis[i].hidden;
    i = lastLE(ix.focus, t);
    s.focused = i < 0 || ix.focus[i].on;
    return s;
  }

  function fmt(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
  }

  root.SCReplayCore = { parse: parse, index: index, stateAt: stateAt, lastLE: lastLE, label: label, fmt: fmt };
})(typeof window !== "undefined" ? window : globalThis);
