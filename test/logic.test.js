import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CODES, STATE_KEYS, flatten, nest, diffFacts, isPath, domainOf, withVariant,
  simulate, checkVariant, previewVariant, replaceVariant, fixLogic, applyFix,
} from "../src/logic.js";

// A tiny scene with English ids: a hero in a parked car at night, rain, a knock on the window.
// Shot b is followed by junction j (what the hero does); shot c is the next shot.
const rules = () => [
  { id: "exit", kind: "requires", text: "exit needs an unlocked door",
    when: { "before.who_where.hero": "in", "after.who_where.hero": "out" },
    then: { "before.door.left": ["unlocked", "open"] } },
  { id: "sealed", kind: "forbids", text: "nobody enters through a locked door",
    when: { "after.who_where.guest": "in" },
    then: { "after.door.left": "locked" } },
  { id: "rain", kind: "continuity", text: "outside in heavy rain the coat is wet",
    when: { "after.who_where.hero": "out", "after.props.rain": "heavy" },
    then: { "after.props.coat": "wet" } },
];
const scene = () => ({
  shots: [
    { id: "a", order: 1, state: { who_where: { hero: "in" }, door: { left: "locked" }, light: "night", props: { rain: "heavy", coat: "dry", engine: "off" } } },
    { id: "b", order: 2, state: { sound: "knock" } },
    { id: "c", order: 3, state: { who_where: { hero: "in" } } },
    { id: "d", order: 4, state: { sound: "rain" } },
  ],
  junctions: [
    { id: "j", after: "b", question: "what does the hero do", variants: [
      { id: "wait", title: "Wait", effects: { "emotion.hero": "still" } },
      { id: "out", title: "Step out", effects: { "who_where.hero": "out", "door.left": "open", "props.coat": "wet" } },
    ] },
  ],
  rules: rules(),
});

test("flatten: nested state -> dotted paths; unknown keys and non-strings are dropped", () => {
  const flat = flatten({ who_where: { hero: "in", n: 3 }, door: {}, light: "night", sound: 5, props: { coat: "dry" }, extra: { x: "y" } });
  assert.deepEqual(flat, { "who_where.hero": "in", light: "night", "props.coat": "dry" });
  assert.deepEqual(flatten(null), {});
  assert.deepEqual(STATE_KEYS, ["who_where", "door", "window", "light", "sound", "emotion", "props"]);
});

test("nest: dotted paths -> nested state, the inverse of flatten", () => {
  const state = { who_where: { hero: "in" }, door: { left: "locked" }, light: "night", props: { coat: "dry" } };
  assert.deepEqual(nest(flatten(state)), state);
  assert.deepEqual(nest({ "x.y": "1", "door.left": "open" }), { door: { left: "open" } });
});

test("diffFacts: changed, added and removed facts, in a stable order", () => {
  const a = { "door.left": "locked", light: "night", "props.coat": "dry" };
  const b = { "door.left": "open", light: "night", "who_where.hero": "out" };
  assert.deepEqual(diffFacts(a, b), [
    { path: "who_where.hero", from: null, to: "out" },
    { path: "door.left", from: "locked", to: "open" },
    { path: "props.coat", from: "dry", to: null },
  ]);
  assert.deepEqual(diffFacts(a, a), []);
});

test("simulate: a clean chain has no errors; partial shot states accumulate", () => {
  const sim = simulate(scene());
  assert.deepEqual(sim.errors, []);
  assert.deepEqual(sim.frames.map(f => f.kind + ":" + f.id), ["shot:a", "shot:b", "junction:j", "shot:c", "shot:d"]);
  const b = sim.frames[1];
  assert.equal(b.before["door.left"], "locked");          // a fact set by an earlier shot lives on
  assert.equal(b.after.sound, "knock");
  assert.deepEqual(b.changes, [{ path: "sound", from: null, to: "knock" }]);
  assert.deepEqual(sim.frames[0].before, {});
});

test("simulate: shots play in `order`, not in array order", () => {
  const sb = scene(); sb.shots.reverse();
  assert.deepEqual(simulate(sb).frames.filter(f => f.kind === "shot").map(f => f.id), ["a", "b", "c", "d"]);
});

test("simulate: the chosen variant's effects flow into the next shot; no choice leaves the state alone", () => {
  const sb = scene();
  const none = simulate(sb).frames[2];
  assert.equal(none.variant, null);
  assert.deepEqual(none.before, none.after);
  const sim = simulate(sb, { j: "wait" });
  const j = sim.frames[2];
  assert.equal(j.variant, "wait");
  assert.deepEqual(j.changes, [{ path: "emotion.hero", from: null, to: "still" }]);
  assert.equal(sim.frames[3].before["emotion.hero"], "still");
  assert.deepEqual(simulate(sb, { j: "nope", zz: "wait" }).frames[2].variant, null);   // unknown ids are ignored
});

test("simulate: a shot that breaks a rule is reported with the code of that rule kind", () => {
  const exit = scene(); exit.shots[3].state = { who_where: { hero: "out" }, props: { coat: "wet" } };           // leaves while the door is locked
  assert.deepEqual(simulate(exit).errors, [{ code: "rule_requires", rule: "exit", at: { shot: "d" } }]);
  const sealed = scene(); sealed.shots[3].state = { who_where: { guest: "in" } };                              // a guest inside a locked car
  assert.deepEqual(simulate(sealed).errors, [{ code: "rule_forbids", rule: "sealed", at: { shot: "d" } }]);
  const rain = scene(); rain.shots[2].state = { door: { left: "unlocked" } };                                   // the door is no longer in the way
  rain.shots[3].state = { who_where: { hero: "out" } };                                                        // outside in heavy rain, coat still dry
  assert.deepEqual(simulate(rain).errors, [{ code: "rule_continuity", rule: "rain", at: { shot: "d" } }]);
});

test("simulate: a malformed rule fails loudly instead of passing silently", () => {
  const kind = scene(); kind.rules[0].kind = "maybe";
  assert.throws(() => simulate(kind), /unknown kind/);
  const scope = scene(); scope.rules[0].when = { "during.door.left": "locked" };
  assert.throws(() => simulate(scope), /bad scope/);
  const matcher = scene(); matcher.rules[0].when = { "before.door.left": 5 };
  assert.throws(() => simulate(matcher), /bad matcher/);
});

/* ---------- checkVariant ---------- */

const check = (sb, vid, choice) => checkVariant(sb, "j", vid, choice);
const codes = r => r.reasons.map(x => x.code);

test("checkVariant: a variant that fits is ok", () => {
  assert.deepEqual(check(scene(), "wait"), { ok: true, reasons: [] });
});

test("checkVariant: `requires` is read on the state before the junction", () => {
  const sb = scene();
  sb.junctions[0].variants.push({ id: "wipers", title: "Wipers", requires: { "props.engine": "on" }, effects: { "props.wipers": "on" } });
  assert.deepEqual(check(sb, "wipers"), { ok: false, reasons: [{ code: "requires_unmet", path: "props.engine", want: ["on"], have: "off" }] });
  sb.shots[1].state = { sound: "knock", props: { engine: "on" } };            // the engine runs by the time of the junction
  assert.equal(check(sb, "wipers").ok, true);
  sb.junctions[0].variants[2].requires = { "door.left": ["unlocked", "open"], "window.left": "shut" };   // lists mean "any of"; a fact nobody set is `have: null`
  assert.deepEqual(check(sb, "wipers").reasons, [
    { code: "requires_unmet", path: "door.left", want: ["unlocked", "open"], have: "locked" },
    { code: "requires_unmet", path: "window.left", want: ["shut"], have: null },
  ]);
});

test("checkVariant: an effect that breaks a rule is blocked with that rule", () => {
  const sb = scene();
  assert.deepEqual(check(sb, "out").reasons.filter(r => r.code === "rule_requires"), [{ code: "rule_requires", rule: "exit", step: "junction" }]);   // the door is locked
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  assert.equal(check(sb, "out").reasons.some(r => r.code === "rule_requires"), false);
  const guest = scene();
  guest.junctions[0].variants.push({ id: "guest", title: "A guest sits in", effects: { "who_where.guest": "in" } });
  assert.deepEqual(check(guest, "guest").reasons, [{ code: "rule_forbids", rule: "sealed", step: "junction" }]);
  guest.shots[1].state = { sound: "knock", door: { left: "open" } };
  assert.equal(check(guest, "guest").ok, true);
});

test("checkVariant: dry clothes after standing in the rain break continuity; wet ones pass", () => {
  const sb = scene();
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  sb.shots[2].state = {};                                                          // the next shot no longer says the hero is inside
  const out = sb.junctions[0].variants[1];
  assert.equal(check(sb, "out").ok, true);                                         // the variant brings a wet coat
  delete out.effects["props.coat"];
  assert.deepEqual(check(sb, "out").reasons, [{ code: "rule_continuity", rule: "rain", step: "junction" }]);
});

test("checkVariant: an effect that disagrees with the next shot's state contradicts it", () => {
  const sb = scene();
  assert.deepEqual(check(sb, "out").reasons.filter(r => r.code === "contradicts_next"),
    [{ code: "contradicts_next", path: "who_where.hero", effect: "out", next: "in", shot: "c" }]);
  sb.shots[2].state = { who_where: { hero: "out" } };                              // the next shot agrees with the variant
  assert.equal(check(sb, "out").reasons.some(r => r.code === "contradicts_next"), false);
});

test("checkVariant: rules are also read on the step into the next shot", () => {
  const sb = scene();
  sb.shots[0].state.props.rain = "light";                                          // the rain starts light ...
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  sb.shots[2].state = { props: { rain: "heavy" } };                                // ... and the next shot turns it heavy
  sb.junctions[0].variants.push({ id: "dry_out", title: "Out, dry", effects: { "who_where.hero": "out" } });
  assert.deepEqual(check(sb, "dry_out").reasons, [{ code: "rule_continuity", rule: "rain", step: "next" }]);
});

test("checkVariant: a break that is already in the chain without the variant is not the variant's fault", () => {
  const sb = scene();
  sb.shots[2].state = { who_where: { guest: "in" } };                              // shot c lets a guest into the locked car on its own
  assert.deepEqual(check(sb, "wait"), { ok: true, reasons: [] });
  assert.deepEqual(simulate(sb).errors, [{ code: "rule_forbids", rule: "sealed", at: { shot: "c" } }]);   // the chain still reports it
});

test("checkVariant: the choice at an earlier junction changes the state before this one", () => {
  const sb = scene();
  sb.junctions.unshift({ id: "i", after: "a", question: "earlier", variants: [{ id: "unlock", title: "Unlock", effects: { "door.left": "unlocked" } }, { id: "stay", title: "Stay", effects: {} }] });
  sb.shots[2].state = {};                                                           // keep the next shot out of the way
  assert.equal(checkVariant(sb, "j", "out", {}).reasons.some(r => r.code === "rule_requires"), true);
  assert.equal(checkVariant(sb, "j", "out", { i: "stay" }).reasons.some(r => r.code === "rule_requires"), true);
  assert.equal(checkVariant(sb, "j", "out", { i: "unlock" }).ok, true);
  assert.equal(checkVariant(sb, "j", "out", { i: "unlock", j: "wait" }).ok, true);   // its own and later choices do not count
});

test("two junctions after one shot: the second reads the first's pick, and later picks never count", () => {
  const sb = scene();
  sb.junctions.unshift({ id: "i", after: "b", question: "first", variants: [{ id: "unlock", title: "Unlock", effects: { "door.left": "unlocked" } }, { id: "stay", title: "Stay", effects: {} }] });
  sb.junctions.push({ id: "k", after: "b", question: "last", variants: [{ id: "needs_unlock", title: "Needs the door", requires: { "door.left": "unlocked" }, effects: { "emotion.hero": "calm" } }] });
  assert.deepEqual(simulate(sb).frames.map(f => f.kind[0] + ":" + f.id), ["s:a", "s:b", "j:i", "j:j", "j:k", "s:c", "s:d"]);
  assert.equal(checkVariant(sb, "k", "needs_unlock", {}).ok, false);
  assert.equal(checkVariant(sb, "k", "needs_unlock", { i: "stay" }).ok, false);
  assert.equal(checkVariant(sb, "k", "needs_unlock", { i: "unlock" }).ok, true);
  assert.equal(checkVariant(sb, "i", "unlock", { k: "needs_unlock" }).ok, true);        // a pick after it does not matter
  assert.deepEqual(simulate(sb, { i: "unlock", k: "needs_unlock" }).errors, []);
  assert.equal(checkVariant(sb, "k", "needs_unlock", { i: "unlock" }).reasons.some(r => r.code === "contradicts_next"), false);   // both read the same next shot
});

test("checkVariant: a junction after the last shot has no next shot to check", () => {
  const sb = scene();
  sb.junctions[0].after = "d";
  assert.equal(check(sb, "out").reasons.some(r => r.code === "contradicts_next"), false);
  assert.deepEqual(codes(check(sb, "out")), ["rule_requires"]);
});

test("checkVariant: reasons come in the order of CODES", () => {
  assert.deepEqual(CODES, ["requires_unmet", "rule_requires", "rule_forbids", "rule_continuity", "contradicts_next"]);
  const sb = scene();
  sb.junctions[0].variants[1].requires = { "props.engine": "on" };
  delete sb.junctions[0].variants[1].effects["props.coat"];
  const got = codes(check(sb, "out"));
  assert.deepEqual(got, [...got].sort((a, b) => CODES.indexOf(a) - CODES.indexOf(b)));
  assert.deepEqual(got, ["requires_unmet", "rule_requires", "rule_continuity", "contradicts_next"]);
});

test("checkVariant: an unknown junction or variant throws", () => {
  assert.throws(() => checkVariant(scene(), "j", "nope"), /unknown variant/);
  assert.throws(() => checkVariant(scene(), "zz", "wait"), /unknown variant/);
  const sb = scene(); sb.junctions[0].after = "ghost";
  assert.throws(() => checkVariant(sb, "j", "wait"), /unknown shot/);
});

test("previewVariant: the state before the junction, after the variant, and the difference", () => {
  const p = previewVariant(scene(), "j", "out");
  assert.equal(p.before["door.left"], "locked");
  assert.equal(p.after["door.left"], "open");
  assert.deepEqual(p.changes.map(c => c.path), ["who_where.hero", "door.left", "props.coat"]);
});

test("simulate: a chosen variant that is blocked puts its reasons into errors; a fitting one keeps the chain clean", () => {
  const sb = scene();
  assert.deepEqual(simulate(sb, { j: "wait" }).errors, []);
  const errs = simulate(sb, { j: "out" }).errors;
  assert.deepEqual(errs.map(e => e.code), ["rule_requires", "contradicts_next"]);
  assert.deepEqual(errs[0], { code: "rule_requires", rule: "exit", step: "junction", at: { junction: "j", variant: "out" } });
  assert.deepEqual(errs[1].at, { junction: "j", variant: "out" });
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  sb.shots[2].state = { who_where: { hero: "out" } };
  assert.deepEqual(simulate(sb, { j: "out" }).errors, []);
});

test("simulate: a break on the step into the next shot is reported once, at that shot", () => {
  const sb = scene();
  sb.shots[0].state.props.rain = "light";
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  sb.shots[2].state = { props: { rain: "heavy" } };
  sb.junctions[0].variants.push({ id: "dry_out", title: "Out, dry", effects: { "who_where.hero": "out" } });
  assert.deepEqual(simulate(sb, { j: "dry_out" }).errors, [{ code: "rule_continuity", rule: "rain", at: { shot: "c" } }]);
});

/* ---------- replaceVariant ---------- */

test("replaceVariant: the nearest variant that fits, by how few effect facts differ", () => {
  const sb = scene();
  assert.equal(replaceVariant(sb, "j", "out"), "wait");                          // "out" is blocked; "wait" is the only one that fits
  sb.junctions[0].variants.push(
    { id: "far", title: "Far", effects: { "emotion.hero": "calm", sound: "hum" } },
    { id: "near", title: "Near", effects: { "props.coat": "wet", "emotion.hero": "calm" } },   // shares the wet coat with "out"
  );
  assert.equal(replaceVariant(sb, "j", "out"), "near");                          // nearer than "wait" and "far", though listed last
});

test("replaceVariant: a tie goes to the variant listed first; the variant itself is never the answer", () => {
  const sb = scene();
  sb.junctions[0].variants.push({ id: "wait2", title: "Wait again", effects: { "emotion.hero": "still" } });
  assert.equal(replaceVariant(sb, "j", "wait"), "wait2");                        // "wait" fits, but the answer is another one
  assert.equal(replaceVariant(sb, "j", "wait2"), "wait");
  assert.equal(replaceVariant(sb, "j", "out"), "wait");
});

test("replaceVariant: null when no other variant fits", () => {
  const sb = scene();
  sb.junctions[0].variants = [sb.junctions[0].variants[1]];
  assert.equal(replaceVariant(sb, "j", "out"), null);
  sb.junctions[0].variants.push({ id: "bad", title: "Bad", requires: { "props.engine": "on" }, effects: {} });
  assert.equal(replaceVariant(sb, "j", "out"), null);
});

test("replaceVariant: the answer fits given the earlier junctions' choices", () => {
  const sb = scene();
  sb.junctions.unshift({ id: "i", after: "a", question: "earlier", variants: [{ id: "lock", title: "Lock", effects: { "door.left": "locked" } }, { id: "unlock", title: "Unlock", effects: { "door.left": "unlocked" } }] });
  sb.shots[2].state = {};
  sb.junctions[1].variants.push({ id: "near", title: "Near", requires: { "door.left": ["unlocked", "open"] }, effects: { "door.left": "open", "props.coat": "wet" } });
  assert.equal(replaceVariant(sb, "j", "out", { i: "lock" }), "wait");           // "near" needs an unlocked door
  assert.equal(replaceVariant(sb, "j", "out", { i: "unlock" }), "near");         // now it fits, and it is the nearest
  for (const c of [{ i: "lock" }, { i: "unlock" }]) assert.equal(checkVariant(sb, "j", replaceVariant(sb, "j", "out", c), c).ok, true);
});

/* ---------- fixLogic ---------- */

const subsetsOf = list => list.map((_, i) => list.filter((__, k) => k !== i));   // every list with one item left out

test("isPath: 'light', 'sound' and '<group>.<name>' are paths", () => {
  for (const p of ["light", "sound", "door.left", "who_where.hero", "props.coat rack"]) assert.equal(isPath(p), true, p);
  for (const p of ["door", "who_where", "door.", "colour.red", "light.x", "", "__proto__.x", 5, null]) assert.equal(isPath(p), false, String(p));
});

test("domainOf: every value a path takes anywhere in the storyboard", () => {
  const dom = domainOf(scene());
  assert.deepEqual([...dom["door.left"]].sort(), ["locked", "open", "unlocked"]);   // shots, effects and rule conditions all count
  assert.deepEqual([...dom["who_where.hero"]].sort(), ["in", "out"]);
  assert.deepEqual([...dom["props.coat"]].sort(), ["dry", "wet"]);
  assert.equal(Object.hasOwn(dom, "window.left"), false);
});

test("withVariant: a copy with one more variant; the original is untouched", () => {
  const sb = scene(), v = { id: "x", title: "X", effects: {} };
  const copy = withVariant(sb, "j", v);
  assert.deepEqual(copy.junctions[0].variants.map(x => x.id), ["wait", "out", "x"]);
  assert.deepEqual(sb.junctions[0].variants.map(x => x.id), ["wait", "out"]);
});

test("applyFix: writes the edits into the shots' states of a copy", () => {
  const sb = scene();
  const out = applyFix(sb, [{ shot: "b", path: "door.left", to: "open" }, { shot: "c", path: "light", to: "dawn" }]);
  assert.equal(out.shots[1].state.door.left, "open");
  assert.equal(out.shots[2].state.light, "dawn");
  assert.deepEqual(out.shots[2].state.who_where, { hero: "in" });                  // the rest of the state stays
  assert.equal(sb.shots[1].state.door, undefined);                                 // the original is not changed
  assert.throws(() => applyFix(sb, [{ shot: "zz", path: "light", to: "x" }]), /unknown shot/);
  assert.throws(() => applyFix(sb, [{ shot: "b", path: "colour.red", to: "x" }]), /bad path/);
});

test("fixLogic: the fewest fact changes in the neighbour shots, each one needed", () => {
  const sb = scene();
  const fix = fixLogic(sb, "j", "out");
  assert.deepEqual(fix, { edits: [
    { shot: "b", path: "door.left", from: "locked", to: "unlocked" },            // the shot before the junction: the door is not locked
    { shot: "c", path: "who_where.hero", from: "in", to: "out" },                // the shot after it: the hero is outside
  ] });
  const after = applyFix(sb, fix.edits);
  assert.deepEqual(checkVariant(after, "j", "out"), { ok: true, reasons: [] });
  assert.deepEqual(simulate(after, { j: "out" }).errors, []);
  for (const part of subsetsOf(fix.edits)) assert.equal(checkVariant(applyFix(sb, part), "j", "out").ok, false);   // drop any edit and it is blocked again
  assert.equal(sb.shots[1].state.door, undefined);                                 // fixLogic itself changes nothing
});

test("fixLogic: one change is enough when one fact is in the way", () => {
  const sb = scene();
  sb.junctions[0].variants.push({ id: "wipers", title: "Wipers", requires: { "props.engine": "on" }, effects: { "props.wipers": "on" } });
  assert.deepEqual(fixLogic(sb, "j", "wipers"), { edits: [{ shot: "b", path: "props.engine", from: "off", to: "on" }] });
});

test("fixLogic: a fitting variant needs no change", () => {
  assert.deepEqual(fixLogic(scene(), "j", "wait"), { edits: [] });
});

test("fixLogic: only the `then` side of a rule is changed, never the action or the premise", () => {
  const sb = scene();
  sb.shots[1].state = { sound: "knock", door: { left: "unlocked" } };
  sb.shots[2].state = {};
  sb.junctions[0].variants.push({ id: "dry_out", title: "Out, dry", effects: { "who_where.hero": "out" } });
  const fix = fixLogic(sb, "j", "dry_out");
  assert.deepEqual(fix, { edits: [{ shot: "b", path: "props.coat", from: "dry", to: "wet" }] });   // the coat is wet; the rain stays heavy
});

test("fixLogic: a candidate that breaks something else is skipped", () => {
  const sb = scene();
  sb.rules[0].then = { "before.door.left": ["open", "unlocked"] };                 // "open" is listed first ...
  sb.rules.push({ id: "quiet", kind: "forbids", text: "no open door during the knock", when: { "after.sound": "knock" }, then: { "after.door.left": "open" } });   // ... but shot b knocks
  sb.shots[2].state = {};
  sb.junctions[0].variants.push({ id: "slip", title: "Slip out", effects: { "who_where.hero": "out", "props.coat": "wet" } });
  const fix = fixLogic(sb, "j", "slip");
  assert.deepEqual(fix, { edits: [{ shot: "b", path: "door.left", from: "locked", to: "unlocked" }] });
  assert.equal(simulate(applyFix(sb, fix.edits), { j: "slip" }).errors.length, 0);
});

test("fixLogic: null when the neighbours cannot help", () => {
  const sb = scene();
  sb.rules.push({ id: "night", kind: "continuity", text: "night stays night", when: { "before.light": "night" }, then: { "after.light": "night" } });
  sb.junctions[0].variants.push({ id: "dawn", title: "Dawn", effects: { light: "day" } });
  assert.deepEqual(codes(check(sb, "dawn")), ["rule_continuity"]);
  assert.equal(fixLogic(sb, "j", "dawn"), null);                                   // the variant's own effect sets the light; no neighbour edit changes that
});

test("fixLogic: null when more than three changes would be needed", () => {
  const sb = scene();
  sb.junctions[0].variants.push({ id: "many", title: "Many", requires: { "props.a": "1", "props.b": "1", "props.c": "1", "props.d": "1" }, effects: {} });
  assert.equal(fixLogic(sb, "j", "many"), null);
  sb.junctions[0].variants[2].requires = { "props.a": "1", "props.b": "1", "props.c": "1" };
  assert.equal(fixLogic(sb, "j", "many").edits.length, 3);
});

test("fixLogic: reads the earlier junctions' choices and never breaks a variant already chosen", () => {
  const sb = scene();
  sb.junctions.unshift({ id: "i", after: "a", question: "earlier", variants: [
    { id: "lock", title: "Lock", effects: { "door.left": "locked" } },
    { id: "calm", title: "Calm", effects: { "emotion.hero": "calm" } },
  ] });
  assert.equal(fixLogic(sb, "j", "out", { i: "lock" }), null);                     // an unlocked door at shot b would contradict the chosen "lock"
  const fix = fixLogic(sb, "j", "out", { i: "calm" });
  assert.deepEqual(fix.edits.map(e => e.path), ["door.left", "who_where.hero"]);
  assert.deepEqual(simulate(applyFix(sb, fix.edits), { i: "calm", j: "out" }).errors, []);
});

/* ---------- the pilot: fixtures/seven_rain/storyboard.json ---------- */

const PILOT = new URL("../fixtures/seven_rain/storyboard.json", import.meta.url);
const pilot = () => JSON.parse(readFileSync(PILOT, "utf8"));
const verdict = (sb, jid, vid, choice) => checkVariant(sb, jid, vid, choice).reasons.map(r => r.code);

test("pilot: 6-8 shots, 2 junctions with 3-4 variants each, 6-10 rules, our own beats", () => {
  const sb = pilot();
  assert.ok(sb.shots.length >= 6 && sb.shots.length <= 8);
  assert.deepEqual(sb.shots.map(s => s.order), sb.shots.map((_, i) => i + 1));
  assert.equal(new Set(sb.shots.map(s => s.id)).size, sb.shots.length);
  assert.equal(sb.junctions.length, 2);
  for (const j of sb.junctions) {
    assert.ok(sb.shots.some(s => s.id === j.after), j.id);
    assert.ok(j.variants.length >= 3 && j.variants.length <= 4, j.id);
    assert.equal(new Set(j.variants.map(v => v.id)).size, j.variants.length);
    for (const v of j.variants) {
      assert.ok(v.title.length <= 40, v.id);
      assert.ok(Object.keys(v.effects).length > 0 && Object.keys(v.effects).every(isPath), v.id);
      assert.ok(Object.keys(v.requires || {}).every(isPath), v.id);
    }
  }
  assert.ok(sb.rules.length >= 6 && sb.rules.length <= 10);
  assert.deepEqual([...new Set(sb.rules.map(r => r.kind))].sort(), ["continuity", "forbids", "requires"]);
  for (const r of sb.rules) assert.ok(r.text && r.text.length <= 60, r.id);
  for (const s of sb.shots) {
    assert.ok(s.title && s.beat && s.camera, s.id);
    assert.ok(s.beat.length <= 120, s.id);
    assert.equal(typeof s.line, "string");
    assert.ok(Object.keys(flatten(s.state)).length > 0, s.id);
  }
  assert.ok(sb.shots.some(s => s.assumed === true), "guesses are marked assumed");
  assert.equal(new RegExp("[" + String.fromCharCode(0x2013, 0x2014, 0x2212) + "]").test(readFileSync(PILOT, "utf8")), false, "short hyphens only");   // en dash, em dash, minus sign
});

test("pilot: the chain without any variant is clean, and so is every combination of fitting variants", () => {
  const sb = pilot();
  assert.deepEqual(simulate(sb).errors, []);
  for (const a of ["wait", "window"]) for (const b of ["black", "gone"]) {
    assert.deepEqual(checkVariant(sb, "j1", a, { j2: b }).reasons, [], a);
    assert.deepEqual(checkVariant(sb, "j2", b, { j1: a }).reasons, [], b);
    assert.deepEqual(simulate(sb, { j1: a, j2: b }).errors, [], a + "+" + b);
  }
});

test("pilot: four variants are blocked, each with the right code; every code shows up", () => {
  const sb = pilot();
  assert.deepEqual(verdict(sb, "j1", "wait"), []);
  assert.deepEqual(verdict(sb, "j1", "window"), []);
  assert.deepEqual(verdict(sb, "j1", "wipers"), ["requires_unmet"]);                      // the engine is off
  assert.deepEqual(verdict(sb, "j1", "step_out"), ["rule_requires", "contradicts_next"]); // the door is locked, and shot 5 keeps him inside
  assert.deepEqual(verdict(sb, "j2", "black"), []);
  assert.deepEqual(verdict(sb, "j2", "gone"), []);
  assert.deepEqual(verdict(sb, "j2", "dawn"), ["rule_continuity"]);                       // night does not turn to day
  assert.deepEqual(verdict(sb, "j2", "inside"), ["rule_requires", "rule_forbids"]);       // a stranger in a sealed car
  const all = new Set(sb.junctions.flatMap(j => j.variants.flatMap(v => verdict(sb, j.id, v.id))));
  assert.deepEqual([...all].sort(), [...CODES].sort());
  assert.deepEqual(checkVariant(sb, "j1", "wipers").reasons, [{ code: "requires_unmet", path: "props.двигун", want: ["увімкнено"], have: "вимкнено" }]);
  assert.deepEqual(checkVariant(sb, "j1", "step_out").reasons[0], { code: "rule_requires", rule: "r_exit_door", step: "junction" });
});

test("pilot: Замінити gives a variant that fits, the nearest one", () => {
  const sb = pilot();
  const expected = { "j1/wipers": "wait", "j1/step_out": "wait", "j2/dawn": "black", "j2/inside": "gone" };
  for (const [key, want] of Object.entries(expected)) {
    const [j, v] = key.split("/"), got = replaceVariant(sb, j, v);
    assert.equal(got, want, key);
    assert.equal(checkVariant(sb, j, got).ok, true, key);
  }
});

test("pilot: Виправити логіку makes a variant fit with the fewest changes, and changes nothing else", () => {
  const sb = pilot();
  const expected = {
    "j1/wipers": [{ shot: "s4", path: "props.двигун", from: "вимкнено", to: "увімкнено" }],
    "j1/step_out": [{ shot: "s4", path: "door.водія", from: "замкнено", to: "відімкнено" }, { shot: "s5", path: "who_where.Детектив", from: "в машині", to: "надворі" }],
    "j2/inside": [{ shot: "s6", path: "door.водія", from: "замкнено", to: "відчинено" }],
  };
  for (const [key, edits] of Object.entries(expected)) {
    const [j, v] = key.split("/"), fix = fixLogic(sb, j, v);
    assert.deepEqual(fix, { edits }, key);
    const fixed = applyFix(sb, fix.edits);
    assert.deepEqual(checkVariant(fixed, j, v), { ok: true, reasons: [] }, key);
    assert.deepEqual(simulate(fixed, { [j]: v }).errors, [], key);
    for (const part of subsetsOf(fix.edits)) assert.equal(checkVariant(applyFix(sb, part), j, v).ok, false, key + " without one edit");
    assert.deepEqual(diffFacts(flatten(sb.shots[0].state), flatten(fixed.shots[0].state)), []);   // shots other than the neighbours are untouched
  }
  assert.equal(fixLogic(sb, "j2", "dawn"), null);                                          // its own effect sets the light; the neighbours cannot change that
});

test("pilot: a fixed variant fits the whole sequence, and unlocks the choices after it", () => {
  const sb = pilot();
  assert.equal(checkVariant(sb, "j2", "inside").ok, false);                                // alone, the car is sealed
  const fixed = applyFix(sb, fixLogic(sb, "j1", "step_out").edits);
  assert.deepEqual(simulate(fixed, { j1: "step_out" }).errors, []);
  assert.equal(checkVariant(fixed, "j2", "inside", { j1: "step_out" }).ok, true);          // he left the door open
  assert.equal(checkVariant(fixed, "j2", "inside", { j1: "wait" }).ok, false);
  assert.deepEqual(verdict(fixed, "j2", "dawn", { j1: "step_out" }), ["rule_continuity"]);
  assert.equal(simulate(fixed, { j1: "step_out" }).frames.at(-1).after["props.одяг Детектива"], "мокрий");
});

test("pilot: a variant that forgets the wet coat after standing in the rain is caught", () => {
  const sb = pilot();
  const fixed = applyFix(sb, fixLogic(sb, "j1", "step_out").edits);
  delete fixed.junctions[0].variants[3].effects["props.одяг Детектива"];
  assert.deepEqual(verdict(fixed, "j1", "step_out"), ["rule_continuity"]);                 // r_rain_wets
  const dry = withVariant(fixed, "j2", { id: "back", title: "Back inside, dry", effects: { "who_where.Детектив": "в машині", "props.одяг Детектива": "сухий" } });
  assert.deepEqual(verdict(dry, "j2", "back", { j1: "wait" }), []);                         // no rain happened to him in this branch
  const wet = applyFix(sb, fixLogic(sb, "j1", "step_out").edits);
  assert.ok(verdict(withVariant(wet, "j2", { id: "back", title: "Back inside, dry", effects: { "props.одяг Детектива": "сухий" } }), "j2", "back", { j1: "step_out" }).includes("rule_continuity"));   // r_wet_stays
});
