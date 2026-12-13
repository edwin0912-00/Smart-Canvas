// Storyboard logic: facts, rules and the checks the canvas runs on them. Pure functions over plain data.
// No imports: page/build.py strips "export" and inlines this file as a plain script, like src/graph.js.
//
// A state is a set of facts. A fact is a string at a path: "light", "sound" or "<group>.<name>" ("door.left").
// A shot's `state` adds its facts to the running state; a junction variant's `effects` ({path: value}) do the same.

export const STATE_KEYS = ["who_where", "door", "window", "light", "sound", "emotion", "props"];
export const CODES = ["requires_unmet", "rule_requires", "rule_forbids", "rule_continuity", "contradicts_next"];   // the only reasons a variant can be blocked for
const SCALARS = ["light", "sound"];
const RULE_CODE = { requires: "rule_requires", forbids: "rule_forbids", continuity: "rule_continuity" };

const rank = path => { const i = STATE_KEYS.indexOf(path.split(".")[0]); return i < 0 ? STATE_KEYS.length : i; };
const byPath = (a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);

export function flatten(state) {   // nested shot state -> {path: value}; unknown keys and non-strings are dropped
  const out = {};
  if (!state || typeof state !== "object") return out;
  for (const k of STATE_KEYS) {
    const v = state[k];
    if (SCALARS.includes(k)) { if (typeof v === "string") out[k] = v; }
    else if (v && typeof v === "object") for (const n of Object.keys(v)) if (n && typeof v[n] === "string") out[k + "." + n] = v[n];
  }
  return out;
}

export function nest(flat) {   // {path: value} -> nested state, the inverse of flatten
  const out = {};
  for (const p of Object.keys(flat)) {
    const i = p.indexOf("."), g = i < 0 ? p : p.slice(0, i);
    if (!STATE_KEYS.includes(g)) continue;
    if (i < 0) out[g] = flat[p]; else (out[g] = out[g] || {})[p.slice(i + 1)] = flat[p];
  }
  return out;
}

export function diffFacts(a, b) {   // what changed from a to b: [{path, from, to}], null for a fact that is absent
  const out = [];
  for (const path of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byPath)) {
    const from = Object.hasOwn(a, path) ? a[path] : null, to = Object.hasOwn(b, path) ? b[path] : null;
    if (from !== to) out.push({ path, from, to });
  }
  return out;
}

/* ---------- rules ---------- */

const splitKey = key => { const i = key.indexOf("."); return [key.slice(0, i), key.slice(i + 1)]; };   // "before.door.left" -> ["before", "door.left"]

function matches(m, v) {   // m: a string, a list (any of) or {not: m}; v: a fact value or undefined
  if (typeof m === "string") return v === m;
  if (Array.isArray(m)) return m.includes(v);
  if (m && typeof m === "object" && Object.keys(m).length === 1 && Object.hasOwn(m, "not")) return !matches(m.not, v);
  throw new Error("bad matcher: " + JSON.stringify(m));
}

function holds(cond, before, after, ruleId) {   // every entry of the condition is true for the pair of states
  return Object.keys(cond || {}).every(key => {
    const [scope, path] = splitKey(key);
    if (scope !== "before" && scope !== "after") throw new Error(`rule ${ruleId}: bad scope in "${key}"`);
    return matches(cond[key], (scope === "before" ? before : after)[path]);
  });
}

function ruleHits(rules, before, after) {   // the rules this step breaks: requires and continuity (when -> then), forbids (when and then together)
  const out = [];
  for (const r of rules || []) {
    if (!Object.hasOwn(RULE_CODE, r.kind)) throw new Error(`rule ${r.id}: unknown kind "${r.kind}"`);
    if (!holds(r.when, before, after, r.id)) continue;
    const then = holds(r.then, before, after, r.id);
    if (r.kind === "forbids" ? then : !then) out.push({ code: RULE_CODE[r.kind], rule: r.id });
  }
  return out;
}

function fresh(rules, before, after) {   // the breaks that are new at this step: a rule already broken by `before` alone is carried over, not committed here
  const carried = new Set(ruleHits(rules, before, before).map(h => h.rule));
  return ruleHits(rules, before, after).filter(h => !carried.has(h.rule));
}

/* ---------- the chain ---------- */

export function shotsOf(sb) {   // shots in play order
  return sb.shots.map((s, i) => [s, i]).sort((a, b) => a[0].order - b[0].order || a[1] - b[1]).map(x => x[0]);
}

function chain(sb) {   // the steps in play order: a shot, then the junctions that follow it
  const out = [];
  for (const s of shotsOf(sb)) {
    out.push({ shot: s });
    for (const j of sb.junctions || []) if (j.after === s.id) out.push({ junction: j });
  }
  return out;
}

const chosen = (j, choice) => (choice && Object.hasOwn(choice, j.id) && j.variants.find(v => v.id === choice[j.id])) || null;

function walk(sb, choice, stop) {   // the running state along the chain, with the chosen variants applied; `stop`: a junction id to halt before
  const frames = [];
  let state = {};
  for (const step of chain(sb)) {
    const before = state;
    if (step.junction && step.junction.id === stop) break;
    if (step.shot) {
      state = { ...before, ...flatten(step.shot.state) };
      frames.push({ kind: "shot", id: step.shot.id, before, after: state, changes: diffFacts(before, state) });
    } else {
      const v = chosen(step.junction, choice);
      state = v ? { ...before, ...v.effects } : before;
      frames.push({ kind: "junction", id: step.junction.id, variant: v ? v.id : null, before, after: state, changes: diffFacts(before, state) });
    }
  }
  return { frames, state };
}

export function simulate(sb, choice = {}) {   // -> {frames, errors}; errors is empty for a clean chain
  const { frames } = walk(sb, choice);
  const errors = [];
  for (const f of frames) {
    if (f.kind === "shot") for (const h of fresh(sb.rules, f.before, f.after)) errors.push({ ...h, at: { shot: f.id } });
    else if (f.variant) {
      // a break on the step into the next shot is reported by that shot's own frame
      for (const r of checkVariant(sb, f.id, f.variant, choice).reasons) if (r.step !== "next") errors.push({ ...r, at: { junction: f.id, variant: f.variant } });
    }
  }
  return { frames, errors };
}

/* ---------- one variant at one junction ---------- */

function context(sb, jid, vid, choice) {
  const j = (sb.junctions || []).find(x => x.id === jid), v = j && j.variants.find(x => x.id === vid);
  if (!v) throw new Error(`unknown variant ${jid}/${vid}`);
  const order = shotsOf(sb), at = order.findIndex(s => s.id === j.after);
  if (at < 0) throw new Error(`junction ${jid} comes after an unknown shot`);
  const before = walk(sb, choice, jid).state, effects = v.effects || {};
  return { j, v, before, after: { ...before, ...effects }, next: order[at + 1] || null, effects };
}

export function previewVariant(sb, jid, vid, choice = {}) {   // the state before the junction, after the variant, and the difference
  const c = context(sb, jid, vid, choice);
  return { before: c.before, after: c.after, changes: diffFacts(c.before, c.after) };
}

export function checkVariant(sb, jid, vid, choice = {}) {
  // -> {ok, reasons}. The variant answers for: its own `requires` against the state before the junction,
  // the rules newly broken on the step into the junction and on the step into the next shot (not those the next shot breaks anyway),
  // and any effect that disagrees with the next shot's own facts. `choice` holds the earlier junctions' picks.
  const { v, before, after, next, effects } = context(sb, jid, vid, choice);
  const reasons = [];
  for (const path of Object.keys(v.requires || {})) {
    const want = [].concat(v.requires[path]);
    if (!want.includes(before[path])) reasons.push({ code: "requires_unmet", path, want, have: Object.hasOwn(before, path) ? before[path] : null });
  }
  const nextFacts = next ? flatten(next.state) : {};
  const mine = [...fresh(sb.rules, before, after).map(h => ({ ...h, step: "junction" })),
    ...(next ? fresh(sb.rules, after, { ...after, ...nextFacts }).map(h => ({ ...h, step: "next" })) : [])];
  const theirs = new Set(next ? fresh(sb.rules, before, { ...before, ...nextFacts }).map(h => h.rule) : []);   // what the next shot breaks with or without this variant
  for (const h of mine) if (!(h.step === "next" && theirs.has(h.rule))) reasons.push(h);
  if (next) for (const path of Object.keys(effects)) if (Object.hasOwn(nextFacts, path) && nextFacts[path] !== effects[path]) reasons.push({ code: "contradicts_next", path, effect: effects[path], next: nextFacts[path], shot: next.id });
  reasons.sort((a, b) => CODES.indexOf(a.code) - CODES.indexOf(b.code));
  return { ok: !reasons.length, reasons };
}

const effectGap = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(p => a[p] !== b[p]).length;   // effect paths two variants set differently

export function replaceVariant(sb, jid, vid, choice = {}) {   // the id of the nearest variant at this junction that fits, or null
  const { j, effects } = context(sb, jid, vid, choice);
  let best = null, gap = Infinity;
  for (const w of j.variants) {
    if (w.id === vid || !checkVariant(sb, jid, w.id, choice).ok) continue;
    const d = effectGap(effects, w.effects || {});
    if (d < gap) { best = w.id; gap = d; }   // a tie keeps the variant listed first
  }
  return best;
}

/* ---------- the fix: the smallest change to the neighbour shots that lets a variant in ---------- */

const MAX_EDITS = 3;
const stringsIn = m => typeof m === "string" ? [m] : Array.isArray(m) ? m.flatMap(stringsIn) : m && typeof m === "object" ? stringsIn(m.not) : [];

export function isPath(p) {   // "light", "sound" or "<group>.<name>"
  if (typeof p !== "string") return false;
  const i = p.indexOf("."), g = i < 0 ? p : p.slice(0, i);
  return i < 0 ? SCALARS.includes(g) : STATE_KEYS.includes(g) && !SCALARS.includes(g) && i < p.length - 1;
}

export function domainOf(sb) {   // every value a path takes anywhere in the storyboard: {path: [values]}
  const dom = {};
  const add = (path, v) => { if (isPath(path) && typeof v === "string") { dom[path] = dom[path] || []; if (!dom[path].includes(v)) dom[path].push(v); } };
  for (const s of sb.shots) for (const [p, v] of Object.entries(flatten(s.state))) add(p, v);
  for (const j of sb.junctions || []) for (const v of j.variants) {
    for (const [p, x] of Object.entries(v.effects || {})) add(p, x);
    for (const [p, m] of Object.entries(v.requires || {})) stringsIn(m).forEach(x => add(p, x));
  }
  for (const r of sb.rules || []) for (const c of [r.when, r.then]) for (const [k, m] of Object.entries(c || {})) stringsIn(m).forEach(x => add(splitKey(k)[1], x));
  return dom;
}

export function withVariant(sb, jid, variant) {   // a copy of the storyboard with one more variant at the junction
  return { ...sb, junctions: sb.junctions.map(j => j.id === jid ? { ...j, variants: [...j.variants, variant] } : j) };
}

export function applyFix(sb, edits) {   // a copy of the storyboard with the edits ({shot, path, to}) written into the shots' states
  const out = JSON.parse(JSON.stringify(sb));
  for (const e of edits) {
    const shot = out.shots.find(s => s.id === e.shot);
    if (!shot) throw new Error(`unknown shot ${e.shot}`);
    if (!isPath(e.path) || typeof e.to !== "string") throw new Error(`bad path ${e.path}`);
    const i = e.path.indexOf("."), st = shot.state = shot.state || {};
    if (i < 0) st[e.path] = e.to; else (st[e.path.slice(0, i)] = st[e.path.slice(0, i)] || {})[e.path.slice(i + 1)] = e.to;
  }
  return out;
}

function valuesFor(m, known, negate) {   // values that make the matcher true (false when negate): the strings it names first, then the others known for the path
  return [...new Set([...stringsIn(m), ...known])].filter(v => matches(m, v) !== negate);
}

function candidates(sb, ctx, reasons) {   // single fact changes that answer a reason: [{shot, path, to}]
  const dom = domainOf(sb), before = ctx.j.after, after = ctx.next && ctx.next.id, out = [], seen = new Set();
  const add = (shot, path, to) => { const k = [shot, path, to].join("|"); if (shot && typeof to === "string" && !seen.has(k)) { seen.add(k); out.push({ shot, path, to }); } };
  for (const r of reasons) {
    if (r.code === "requires_unmet") r.want.forEach(v => add(before, r.path, v));
    else if (r.code === "contradicts_next") add(after, r.path, r.effect);
    else {
      const rule = sb.rules.find(x => x.id === r.rule);
      for (const key of Object.keys(rule.then)) {   // the `then` side only: the `when` side is the action itself or the premise
        const [scope, path] = splitKey(key);
        for (const v of valuesFor(rule.then[key], dom[path] || [], rule.kind === "forbids")) add(scope === "after" && r.step === "next" ? after : before, path, v);
      }
    }
  }
  return out;
}

function* subsets(items, k, from = 0, acc = []) {
  if (acc.length === k) { yield acc; return; }
  for (let i = from; i < items.length; i++) {
    if (acc.some(e => e.shot === items[i].shot && e.path === items[i].path)) continue;   // one value per fact
    yield* subsets(items, k, i + 1, [...acc, items[i]]);
  }
}

const errorKey = e => [e.code, e.rule || "", e.path || "", e.at.shot || e.at.junction].join("|");

export function fixLogic(sb, jid, vid, choice = {}) {
  // -> {edits: [{shot, path, from, to}]} or null. The fewest fact changes (at most three) in the shot before the junction and the shot after it
  // that make the variant fit without a new break anywhere in the chain. Nothing is changed here: applyFix writes the edits.
  const now = checkVariant(sb, jid, vid, choice);
  if (now.ok) return { edits: [] };
  const ctx = context(sb, jid, vid, choice), pick = { ...choice, [jid]: vid };
  const frames = simulate(sb, pick).frames, order = shotsOf(sb).map(s => s.id);
  const fromOf = (shot, path) => { const f = frames.find(x => x.kind === "shot" && x.id === shot); return f && Object.hasOwn(f.after, path) ? f.after[path] : null; };
  const options = candidates(sb, ctx, now.reasons).map(c => ({ ...c, from: fromOf(c.shot, c.path) })).filter(c => c.from !== c.to).slice(0, 24);   // 24 keeps the search small
  const { [jid]: _, ...others } = choice;
  const known = new Set(simulate(sb, others).errors.map(errorKey));   // what is already wrong without this variant
  for (let k = 1; k <= MAX_EDITS; k++) {
    for (const edits of subsets(options, k)) {
      const fixed = applyFix(sb, edits);
      if (!checkVariant(fixed, jid, vid, choice).ok) continue;
      if (!simulate(fixed, pick).errors.every(e => known.has(errorKey(e)))) continue;
      return { edits: edits.map(e => ({ shot: e.shot, path: e.path, from: e.from, to: e.to })).sort((a, b) => order.indexOf(a.shot) - order.indexOf(b.shot) || byPath(a.path, b.path)) };
    }
  }
  return null;
}
