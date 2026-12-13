import { test } from "node:test"; import assert from "node:assert";
import fs from "node:fs"; import vm from "node:vm";

// server/replay_core.js is a plain browser script: run it in a sandbox that has a `window`
const sandbox = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL("../server/replay_core.js", import.meta.url), "utf8"), sandbox);
const C = sandbox.window.SCReplayCore;
const st = (events, t) => C.stateAt(C.index(C.parse(events.map(e => JSON.stringify(e)).join("\n"))), t);
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not near ${b}`);

const START = { type: "start", t: 0, vw: 1200, vh: 800, bx: 10, by: 20, k: 0.5, name: "Олена" };

test("parse: skips damaged lines, sorts by time, keeps file order for equal times", () => {
  const text = [
    JSON.stringify({ type: "move", t: 300, x: 3, y: 3 }),
    "{broken",
    "",
    JSON.stringify({ type: "move", t: 100, x: 1, y: 1 }),
    JSON.stringify({ type: "click", t: 100, x: 2, y: 2 }),
    JSON.stringify({ notype: true, t: 5 }),
    JSON.stringify({ type: "move", t: -4, x: 0, y: 0 }),
    JSON.stringify({ type: "move", t: "soon", x: 0, y: 0 }),
  ].join("\r\n");
  const ev = C.parse(text);
  assert.deepEqual(ev.map(e => [e.type, e.t]), [["move", 0], ["move", 0], ["move", 100], ["click", 100], ["move", 300]]);
});

test("index: duration is the last event time, a session with no events is empty", () => {
  assert.equal(C.index(C.parse("")).duration, 0);
  assert.equal(C.index(C.parse([START, { type: "move", t: 4200, x: 1, y: 1 }].map(e => JSON.stringify(e)).join("\n"))).duration, 4200);
  const s = C.stateAt(C.index([]), 500);
  assert.deepEqual([s.vw, s.vh, s.view, s.pointer, s.panel, s.marks, s.hidden, s.focused], [1280, 800, null, null, null, false, false, true]);
});

test("view: the start transform first, then the latest view event; moves carry it too", () => {
  const ev = [START, { type: "view", t: 1000, bx: -5, by: 6, k: 2 }, { type: "move", t: 2000, x: 1, y: 1, bx: -50, by: 60, k: 3 }];
  assert.deepEqual(st(ev, 0).view, { x: 10, y: 20, k: 0.5 });
  assert.deepEqual(st(ev, 999).view, { x: 10, y: 20, k: 0.5 });
  assert.deepEqual(st(ev, 1000).view, { x: -5, y: 6, k: 2 });
  assert.deepEqual(st(ev, 2500).view, { x: -50, y: 60, k: 3 });
  assert.equal(st([{ type: "start", t: 0 }], 10).view, null);   // a start without a transform: the page's own
});

test("pointer: glides between 100 ms samples, holds across a long pause", () => {
  const ev = [START, { type: "move", t: 1000, x: 100, y: 200 }, { type: "move", t: 1100, x: 200, y: 400 }, { type: "move", t: 5000, x: 0, y: 0 }];
  assert.equal(st(ev, 900).pointer, null);
  assert.deepEqual(st(ev, 1000).pointer, { x: 100, y: 200 });
  const mid = st(ev, 1050).pointer; near(mid.x, 150); near(mid.y, 300);
  assert.deepEqual(st(ev, 1100).pointer, { x: 200, y: 400 });
  assert.deepEqual(st(ev, 3000).pointer, { x: 200, y: 400 });   // 3.9 s gap: it stayed put, it did not slide
  assert.deepEqual(st(ev, 6000).pointer, { x: 0, y: 0 });
});

test("clicks: ripple for 700 ms, a keyboard click does not move the pointer", () => {
  const ev = [START, { type: "move", t: 900, x: 10, y: 10 },
    { type: "click", t: 1000, x: 50, y: 60, target: { kind: "button", text: "Усе полотно", bid: "fit" } },
    { type: "dblclick", t: 3000, x: 70, y: 80, target: { kind: "canvas" } },
    { type: "click", t: 4000, x: 5, y: 5, kb: 1, target: { kind: "button", text: "Збільшити" } }];
  assert.equal(st(ev, 999).ripples.length, 0);
  let s = st(ev, 1350);
  assert.equal(s.ripples.length, 1); near(s.ripples[0].p, 0.5); assert.equal(s.ripples[0].dbl, false);
  assert.deepEqual(s.pointer, { x: 50, y: 60 });
  assert.equal(st(ev, 1701).ripples.length, 0);
  s = st(ev, 3100);
  assert.deepEqual([s.ripples.length, s.ripples[0].dbl], [1, true]);
  s = st(ev, 4100);
  assert.equal(s.ripples.length, 1);
  assert.deepEqual(s.pointer, { x: 70, y: 80 });   // the keyboard click at (5,5) left the pointer where it was
});

test("caption: the last click for 1.6 s, titles are not quoted twice", () => {
  const ev = [START,
    { type: "click", t: 1000, x: 1, y: 1, target: { kind: "node", id: "a", title: "«Що мало бути?» · хук" } },
    { type: "click", t: 2000, x: 1, y: 1, target: { kind: "button", text: "Перевірити порядок", bid: "check", in: "header" } },
    { type: "click", t: 3000, x: 1, y: 1, target: { kind: "button", text: "+ нотатка", in: "node", id: "a", title: "Хук" } },
    { type: "dblclick", t: 4000, x: 1, y: 1, target: { kind: "canvas" } },
    { type: "click", t: 5000, x: 1, y: 1, target: { kind: "note", text: "купити" } },
    { type: "click", t: 6000, x: 1, y: 1, target: {} }];
  assert.equal(st(ev, 900).caption, "");
  assert.equal(st(ev, 1100).caption, "Клік: точка «Що мало бути?» · хук");
  assert.equal(st(ev, 2100).caption, "Клік: кнопка «Перевірити порядок»");
  assert.equal(st(ev, 3100).caption, "Клік: кнопка «+ нотатка» на точці Хук");
  assert.equal(st(ev, 4100).caption, "Подвійний клік: полотно");
  assert.equal(st(ev, 5100).caption, "Клік: нотатка «купити»");
  assert.equal(st(ev, 6100).caption, "Клік");
  assert.equal(st(ev, 6000 + 1500).caption, "Клік");
  assert.equal(st(ev, 6000 + 1700).caption, "");   // gone 1.6 s after the last click
});

test("panel: the latest panel event; close is a state of its own", () => {
  const ev = [START,
    { type: "panel", t: 1000, open: true, kind: "node", id: "a", title: "Хук" },
    { type: "panel", t: 2000, open: true, kind: "report", title: "Перевірка порядку" },
    { type: "panel", t: 3000, open: false }];
  assert.equal(st(ev, 500).panel, null);
  assert.deepEqual(st(ev, 1500).panel, { open: true, kind: "node", id: "a", title: "Хук" });
  assert.deepEqual(st(ev, 2500).panel, { open: true, kind: "report", id: null, title: "Перевірка порядку" });
  assert.equal(st(ev, 3500).panel.open, false);
});

test("marks: painted from the first report until clearbad, closing the panel keeps them", () => {
  const ev = [START,
    { type: "panel", t: 1000, open: true, kind: "report", title: "Перевірка порядку" },
    { type: "panel", t: 2000, open: false },
    { type: "panel", t: 3000, open: true, kind: "report", title: "Перевірка порядку" },
    { type: "click", t: 3500, x: 1, y: 1, target: { kind: "button", bid: "clearbad", text: "Зняти підсвітку", in: "panel" } },
    { type: "panel", t: 3501, open: false },
    { type: "panel", t: 4000, open: true, kind: "report", title: "Перевірка порядку" }];
  assert.deepEqual([500, 1500, 2500, 3200, 3600, 3900, 4100].map(t => st(ev, t).marks), [false, true, true, true, false, false, true]);
});

test("drag: glides from the start spot to the end spot, later drags of a point win, no id means no replay", () => {
  const ev = [START,
    { type: "drag", t: 2000, id: "a", x0: 100, y0: 100, x: 200, y: 300, dur: 1000 },
    { type: "drag", t: 5000, id: "a", x0: 200, y0: 300, x: 0, y: 0, dur: 500 },
    { type: "drag", t: 6000, id: null, x0: 1, y0: 1, x: 2, y: 2, dur: 100 },
    { type: "drag", t: 7000, id: "b", x: 9, y: 9 }];
  assert.deepEqual(st(ev, 900).nodes, {});
  assert.deepEqual(st(ev, 1000).nodes, { a: { x: 100, y: 100 } });
  const half = st(ev, 1500).nodes.a; near(half.x, 150); near(half.y, 200);
  assert.deepEqual(st(ev, 2000).nodes.a, { x: 200, y: 300 });
  assert.deepEqual(st(ev, 4000).nodes.a, { x: 200, y: 300 });
  assert.deepEqual(st(ev, 5000).nodes.a, { x: 0, y: 0 });
  assert.deepEqual(Object.keys(st(ev, 8000).nodes), ["a", "b"]);   // b had no duration: it simply is there
});

test("window: viewport size, hidden tab and lost focus", () => {
  const ev = [START, { type: "resize", t: 1000, vw: 390, vh: 844 },
    { type: "vis", t: 2000, hidden: true }, { type: "vis", t: 3000, hidden: false },
    { type: "focus", t: 4000, on: false }, { type: "focus", t: 5000, on: true }];
  assert.deepEqual([st(ev, 0).vw, st(ev, 0).vh], [1200, 800]);
  assert.deepEqual([st(ev, 1500).vw, st(ev, 1500).vh], [390, 844]);
  assert.deepEqual([2500, 3500].map(t => st(ev, t).hidden), [true, false]);
  assert.deepEqual([3500, 4500, 5500].map(t => st(ev, t).focused), [true, false, true]);
});

test("lastLE and fmt", () => {
  const a = [{ t: 1 }, { t: 5 }, { t: 5 }, { t: 9 }];
  assert.deepEqual([0, 1, 4, 5, 8, 9, 100].map(t => C.lastLE(a, t)), [-1, 0, 0, 2, 2, 3, 3]);
  assert.equal(C.lastLE([], 5), -1);
  assert.deepEqual([0, 999, 1000, 61000, 3725000, -5].map(C.fmt), ["0:00", "0:00", "0:01", "1:01", "62:05", "0:00"]);
});
